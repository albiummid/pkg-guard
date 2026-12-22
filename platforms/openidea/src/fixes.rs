//! Quick fixes, "Fix all vulnerabilities" and Suppressions.
//!
//! The code-action provider has 50 ms, so it answers from the store and never calls the sidecar; an action carries
//! only *what* to do ([`ActionData`]). The work happens when the user picks it (`resolve_code_action`, under the
//! command budget, with prompts): the fix is looked up again in a result for the **current** text and the sidecar
//! turns it into edits. There is no precomputed edit that could go stale (#88).
//!
//! Undo: a code action hands its edits to the IDE, which applies them as one undoable change. A command writes
//! through the invocation's [`TextEditor`] (undoable too) when that editor shows the file. A command writing any
//! other document has only the host's background edit, which Undo does not reverse.

use crate::imports;
use crate::install::{self, Written};
use crate::protocol::{CompatResponse, Entry, Finding, Fix, FixEffect, ScanResponse, TextEdit};
use crate::scan::{Backend, PkgGuard, Wanted, is_manifest, want};
use crate::settings::{self, Suppression};
use crate::sidecar::{self, FailureKind, SidecarError};
use crate::store::hash;
use crate::view::Node;
use crate::{paths, suppressions};
use openidea_plugin::NotificationLevel;
use openidea_plugin::host::{Project, Task};
use openidea_plugin::providers::{CodeAction, Document, Providers};
use openidea_plugin::{Error, Invocation, PickItem, Position, Range, TextEditor, host};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub const FIX_VULNERABILITIES_COMMAND: &str = "pkgguard.fix-vulnerabilities";
pub const REMOVE_SUPPRESSION_COMMAND: &str = "pkgguard.remove-suppression";

/// After a code action returns, the IDE applies its edits. This long after, a timer of the window looks again.
const FOLLOW_UP_MS: u32 = 500;

/// The timer of a project's follow-up to a code action.
pub(crate) fn follow_up_id(root: &str) -> String {
    format!("after-action:{}", hash(&paths::key(root)))
}

/// The snooze choices of a new Suppression (label, days; 0: until removed), as in the other hosts.
const SNOOZES: [(&str, u64); 4] = [
    ("Until I remove it", 0),
    ("7 days", 7),
    ("30 days", 30),
    ("90 days", 90),
];

/// Edits the host is to apply itself: (absolute path, edits).
type HostEdits = Vec<(String, Vec<openidea_plugin::TextEdit>)>;

/// What a picked action does.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "do", rename_all = "camelCase")]
pub enum Operation {
    /// A Fix of a Finding: an Update or a Pin.
    Fix { fix: Fix },
    /// An Update to a newer version the scan listed.
    Update { version: String },
    /// Suppress an Advisory (`advisory`) or a package (`package`).
    Suppress { kind: String, id: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionData {
    pub section: String,
    pub name: String,
    #[serde(flatten)]
    pub operation: Operation,
}

/// A Pin of the bulk fix.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Pin {
    pub section: String,
    pub name: String,
    pub range: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct RangeUpdate {
    pub name: String,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
}

/// The version of a range the core wrote; `rangeEdits` puts the manifest's own operator back.
fn bare_version(range: &str) -> &str {
    ["^", "~", ">="]
        .iter()
        .find_map(|op| range.strip_prefix(op))
        .unwrap_or(range)
}

fn major_of(version: &str) -> Option<u64> {
    bare_version(version).split('.').next()?.parse().ok()
}

/// Everything "Fix all vulnerabilities" writes: an Update per declared line and a Pin per package. Mirrors
/// `src/analysis/fixPlan.ts`: a Duplicate versions Fix only takes a slot no vulnerability Fix or Pin took.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct FixPlan {
    pub updates: Vec<RangeUpdate>,
    pub pins: Vec<Pin>,
}

impl FixPlan {
    pub fn of(findings: &[Finding]) -> Self {
        let mut updates = BTreeMap::new();
        let mut pins = BTreeMap::new();
        for finding in findings {
            let duplicate = finding.kind == "duplicate";
            for fix in &finding.fixes {
                match fix {
                    Fix::SetVersion { range, .. } => {
                        let slot = (finding.entry.section.clone(), finding.entry.name.clone());
                        if finding.kind == "vuln" || (duplicate && !updates.contains_key(&slot)) {
                            let update = RangeUpdate {
                                name: finding.entry.name.clone(),
                                version: bare_version(range).to_owned(),
                                section: Some(finding.entry.section.clone()),
                            };
                            updates.insert(slot, update);
                        }
                    }
                    Fix::AddOverride {
                        section,
                        name,
                        range,
                        ..
                    } if finding.kind == "transitive"
                        || (duplicate && !pins.contains_key(name)) =>
                    {
                        let pin = Pin {
                            section: section.clone(),
                            name: name.clone(),
                            range: range.clone(),
                        };
                        pins.insert(name.clone(), pin);
                    }
                    _ => {}
                }
            }
        }
        Self {
            updates: updates.into_values().collect(),
            pins: pins.into_values().collect(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.updates.is_empty() && self.pins.is_empty()
    }

    fn len(&self) -> usize {
        self.updates.len() + self.pins.len()
    }

    fn describe(&self, pin_file: &str) -> String {
        let mut lines: Vec<String> = self
            .updates
            .iter()
            .map(|u| format!("• update {} → {}", u.name, u.version))
            .collect();
        lines.extend(
            self.pins
                .iter()
                .map(|p| format!("• pin {} {} ({})", p.name, p.range, p.section)),
        );
        let mut text = lines.join("\n");
        if !self.pins.is_empty() {
            text.push_str(&format!(
                "\n\nPins are written to {pin_file} (the manifest the package manager reads)."
            ));
        }
        text
    }
}

// -- what is offered --------------------------------------------------------------------------------

fn offer(
    out: &mut Vec<(String, ActionData, bool)>,
    entry: &Entry,
    title: String,
    operation: Operation,
    preferred: bool,
) {
    let data = ActionData {
        section: entry.section.clone(),
        name: entry.name.clone(),
        operation,
    };
    if !out.iter().any(|(_, existing, _)| *existing == data) {
        out.push((title, data, preferred));
    }
}

/// The actions of one dependency line: (title, what it does, preferred).
fn actions_for(result: &ScanResponse, entry: &Entry) -> Vec<(String, ActionData, bool)> {
    let mut fixes = Vec::new();
    let mut ignores = Vec::new();
    let mut offered_versions = Vec::new();
    let findings = result.findings.iter().filter(|f| {
        f.entry.line == entry.line && f.entry.section == entry.section && f.entry.name == entry.name
    });
    for finding in findings {
        for fix in &finding.fixes {
            let operation = Operation::Fix { fix: fix.clone() };
            match fix {
                Fix::SetVersion { title, range, .. } => {
                    offered_versions.push(bare_version(range).to_owned());
                    let preferred = finding.kind == "vuln";
                    offer(&mut fixes, entry, title.clone(), operation, preferred);
                }
                Fix::AddOverride { title, .. } => {
                    offer(&mut fixes, entry, title.clone(), operation, false);
                }
                Fix::IgnoreAdvisory { id, .. } => offer(
                    &mut ignores,
                    entry,
                    format!("Suppress advisory {id}…"),
                    Operation::Suppress {
                        kind: "advisory".into(),
                        id: id.clone(),
                    },
                    false,
                ),
                Fix::IgnorePackage { name, .. } => offer(
                    &mut ignores,
                    entry,
                    format!("Suppress package {name} (updates and duplicates)…"),
                    Operation::Suppress {
                        kind: "package".into(),
                        id: name.clone(),
                    },
                    false,
                ),
                // installs are a later phase
                Fix::Install { .. } => {}
            }
        }
    }
    let name = &entry.name;
    let bumps = result.bumps.get(name);
    let latest = result
        .info
        .get(name)
        .and_then(|i| i.latest.as_ref())
        .filter(|v| result.newer.get(name).is_some_and(|n| n.contains(v)));
    let targets = [
        ("patch", bumps.and_then(|b| b.patch.as_ref())),
        ("minor", bumps.and_then(|b| b.minor.as_ref())),
        ("major", bumps.and_then(|b| b.major.as_ref())),
        ("latest", latest),
    ];
    for (level, target) in targets {
        let Some(version) = target else { continue };
        if offered_versions.contains(version) {
            continue;
        }
        offered_versions.push(version.clone());
        offer(
            &mut fixes,
            entry,
            format!("Update {name} to {version} ({level})"),
            Operation::Update {
                version: version.clone(),
            },
            false,
        );
    }
    fixes.extend(ignores);
    fixes
}

impl<B: Backend + 'static> Providers for PkgGuard<B> {
    /// Store only, no sidecar: nothing is offered until the current text has been scanned.
    fn code_actions(&mut self, doc: &Document, selection: Range) -> Vec<CodeAction> {
        if !is_manifest(&doc.path) {
            return Vec::new();
        }
        let Some((manifest_hash, result)) = self.store.cached(&doc.path) else {
            return Vec::new();
        };
        if manifest_hash != hash(&doc.text) {
            return Vec::new();
        }
        let lines = selection.start.line..=selection.end.line;
        result
            .entries
            .iter()
            .filter(|e| lines.contains(&e.line))
            .flat_map(|entry| actions_for(result, entry))
            .filter_map(|(title, data, preferred)| {
                Some(CodeAction {
                    title,
                    kind: Some("quickfix".into()),
                    preferred,
                    edits: Vec::new(),
                    data: Some(serde_json::to_string(&data).ok()?),
                })
            })
            .collect()
    }

    fn resolve_code_action(
        &mut self,
        doc: &Document,
        mut action: CodeAction,
    ) -> Result<CodeAction, Error> {
        let data: ActionData = action
            .data
            .take()
            .and_then(|d| serde_json::from_str(&d).ok())
            .ok_or_else(|| Error::Invalid("not a Pkg Guard action".into()))?;
        // The host drops an error from here without telling anyone, so say it ourselves.
        let outcome = self.run_action(&doc.path, &data);
        // The status item, import warnings and refresh timer cannot be set from here.
        follow_up(&doc.path);
        action.edits = outcome.inspect_err(|error| {
            if !matches!(error, Error::Cancelled) {
                let message = format!("Could not apply \"{}\": {error}", action.title);
                host::log(openidea_plugin::LogLevel::Warn, &message);
                host::notify(NotificationLevel::Error, "Pkg Guard", &message);
            }
        })?;
        Ok(action)
    }
}

// -- doing it ---------------------------------------------------------------------------------------

fn follow_up(path: &str) {
    let Some(root) = host::project_of(path).and_then(|p| p.root().ok()) else {
        return;
    };
    if let Err(error) = host::schedule(&follow_up_id(&root), FOLLOW_UP_MS) {
        host::log(
            openidea_plugin::LogLevel::Warn,
            &format!("could not schedule the refresh after the fix: {error}"),
        );
    }
}

fn failed(message: impl Into<String>) -> Error {
    Error::Failed(message.into())
}

fn sidecar_error(error: SidecarError) -> Error {
    match error.kind {
        FailureKind::Cancelled => Error::Cancelled,
        _ => failed(error.message),
    }
}

/// A manifest a fix writes, as it is right now.
struct Target {
    path: String,
    text: String,
    /// `None`: not open in an editor (only in a code action; a command opens it).
    version: Option<u64>,
}

fn to_host_edits(edits: &[TextEdit]) -> Vec<openidea_plugin::TextEdit> {
    edits
        .iter()
        .map(|e| openidea_plugin::TextEdit {
            range: Range::new(
                Position::new(e.start_line, e.start_char),
                Position::new(e.end_line, e.end_char),
            ),
            text: e.new_text.clone(),
        })
        .collect()
}

/// Where the edits of one command or action go.
struct Writer<'a> {
    project: &'a Project,
    /// A code action hands all its edits to the host; a command writes the open document itself.
    in_action: bool,
    /// The invocation's editor: what makes a command's edit undoable.
    editor: Option<&'a TextEditor>,
    host_edits: HostEdits,
    /// The manifests written, with what was on disk before: what an install waits for.
    written: Vec<Written>,
}

impl Writer<'_> {
    /// The open document at `path`; the host takes only project-relative paths here.
    fn document(&self, path: &str) -> Result<openidea_plugin::Document, Error> {
        let root = self.project.root()?;
        self.project.document(&paths::relative(path, &root))
    }

    fn target(&self, path: &str) -> Result<Target, Error> {
        if !paths::is_within(path, &self.project.root()?) {
            return Err(failed(format!(
                "The change belongs in {path}, outside the opened project, where Pkg Guard cannot write. Open that folder as a project, or edit the file yourself."
            )));
        }
        let open = match self.document(path) {
            Ok(document) => Some(document),
            Err(Error::NotFound(_)) if self.in_action => None,
            Err(Error::NotFound(_)) => {
                host::open_editor(path, None)?;
                Some(self.document(path).map_err(|_| {
                    failed(format!(
                        "Opened {path}, where the fix is written. Run the command again."
                    ))
                })?)
            }
            Err(error) => return Err(error),
        };
        Ok(match open {
            Some(document) => Target {
                path: path.to_owned(),
                text: document.text,
                version: Some(document.version),
            },
            None => Target {
                path: path.to_owned(),
                text: self.project.read_file(path)?,
                version: None,
            },
        })
    }

    fn apply(&mut self, target: &Target, edits: &[TextEdit]) -> Result<(), Error> {
        let before = install::disk_hash(self.project, &target.path);
        self.written.retain(|(path, _)| *path != target.path);
        self.written.push((target.path.clone(), before));
        let edits = to_host_edits(edits);
        if self.in_action {
            // Last look before the host gets them: it applies them without a version to check.
            if self.target(&target.path)?.text != target.text {
                return Err(changed_meanwhile(&target.path));
            }
            self.host_edits.push((target.path.clone(), edits));
            return Ok(());
        }
        let version = target
            .version
            .ok_or_else(|| failed(format!("Could not open {}.", target.path)))?;
        let editor = self
            .editor
            .filter(|e| paths::key(&e.path()) == paths::key(&target.path));
        let applied = match editor {
            Some(editor) => editor.apply_edits(version, &edits),
            // Not undoable (WIT: background edits), and the only way to any other document.
            None => {
                let relative = paths::relative(&target.path, &self.project.root()?);
                self.project
                    .apply_document_edits(&relative, version, &edits)
            }
        };
        match applied {
            Ok(_) => Ok(()),
            Err(Error::Stale) => Err(changed_meanwhile(&target.path)),
            Err(error) => Err(error),
        }
    }
}

fn changed_meanwhile(path: &str) -> Error {
    failed(format!(
        "{path} changed while the fix was prepared. Try again."
    ))
}

impl<B: Backend + 'static> PkgGuard<B> {
    pub(crate) fn sidecar<R: DeserializeOwned>(
        &mut self,
        root: &str,
        method: &str,
        params: Value,
        task: &Task,
    ) -> Result<R, Error> {
        let value = self
            .backend
            .request(root, method, params, task)
            .map_err(sidecar_error)?;
        serde_json::from_value(value).map_err(|e| {
            failed(format!(
                "The Pkg Guard scanner returned a reply this plugin cannot read: {e}"
            ))
        })
    }

    /// A scan of the manifest's current text (stored or new).
    pub(crate) fn current(&mut self, root: &str, path: &str) -> Result<ScanResponse, Error> {
        let project = host::project_of(path).ok_or_else(|| Error::NotFound(path.into()))?;
        let mut wanted = Wanted::new();
        want(&mut wanted, path, false);
        self.scan_manifests(&wanted, true)?;
        let text = project.read_file(path)?;
        match self.store.cached(path) {
            Some((manifest_hash, result)) if manifest_hash == hash(&text) => Ok(result.clone()),
            _ => Err(failed(match self.failures.get(&paths::key(root)) {
                Some(message) => format!("Scan failed: {message}"),
                None => format!("Pkg Guard could not scan {path}."),
            })),
        }
    }

    /// Scans again after something changed, so what is shown follows.
    pub(crate) fn rescan_paths(&mut self, paths: impl IntoIterator<Item = String>) {
        let mut wanted = Wanted::new();
        for path in paths.into_iter().filter(|p| is_manifest(p)) {
            want(&mut wanted, &path, false);
        }
        // The change itself is done; a failed or cancelled scan is reported by the scan.
        let _ = self.scan_manifests(&wanted, true);
        self.annotate(&imports::open_sources());
    }

    /// The text and version of the manifest, opening it in an editor when it is not.
    pub(crate) fn open_document(
        &mut self,
        project: &Project,
        path: &str,
    ) -> Result<(String, u64), Error> {
        let writer = Writer {
            project,
            in_action: false,
            editor: None,
            host_edits: Vec::new(),
            written: Vec::new(),
        };
        let target = writer.target(path)?;
        let version = target
            .version
            .ok_or_else(|| failed(format!("Could not open {path}.")))?;
        Ok((target.text, version))
    }

    /// Applies `edits` to the open manifest at the `version` they were computed from.
    pub(crate) fn apply_to_document(
        &mut self,
        project: &Project,
        editor: Option<&TextEditor>,
        path: &str,
        version: u64,
        edits: &[TextEdit],
    ) -> Result<(), Error> {
        let target = Target {
            path: path.to_owned(),
            text: String::new(),
            version: Some(version),
        };
        Writer {
            project,
            in_action: false,
            editor,
            host_edits: Vec::new(),
            written: Vec::new(),
        }
        .apply(&target, edits)
    }

    /// Runs a picked code action on `path`. Returns the edits for the host to apply.
    pub fn run_action(&mut self, path: &str, data: &ActionData) -> Result<HostEdits, Error> {
        self.perform(path, data, true, None)
    }

    /// The same from a command or view action, which opens the manifest itself.
    pub(crate) fn run_command_action(
        &mut self,
        editor: Option<&TextEditor>,
        path: &str,
        data: &ActionData,
    ) -> Result<(), Error> {
        self.perform(path, data, false, editor).map(|_| ())
    }

    fn perform(
        &mut self,
        path: &str,
        data: &ActionData,
        in_action: bool,
        editor: Option<&TextEditor>,
    ) -> Result<HostEdits, Error> {
        let project = host::project_of(path).ok_or_else(|| Error::NotFound(path.into()))?;
        let root = project.root()?;
        if let Operation::Suppress { kind, id } = &data.operation {
            self.suppress(&root, kind, id)?;
            return Ok(Vec::new());
        }
        let task = host::begin_task("Pkg Guard: preparing the fix", true);
        let result = self.current(&root, path)?;
        let gone = || failed("The dependency changed, so that fix no longer applies.");
        let entry = result
            .entries
            .iter()
            .find(|e| e.section == data.section && e.name == data.name)
            .ok_or_else(gone)?
            .clone();
        let mut writer = Writer {
            project: &project,
            in_action,
            editor,
            host_edits: Vec::new(),
            written: Vec::new(),
        };
        let manifest = writer.target(path)?;
        // The positions in the result are only good for the text it was computed from.
        if self.store.cached(path).map(|(h, _)| h) != Some(hash(&manifest.text)) {
            return Err(failed("package.json changed. Try again."));
        }
        let changed = match &data.operation {
            Operation::Fix { fix } => {
                // the Fix as the current result has it
                let offered = result
                    .findings
                    .iter()
                    .filter(|f| f.entry.section == entry.section && f.entry.name == entry.name)
                    .find(|f| f.fixes.contains(fix))
                    .ok_or_else(gone)?;
                match fix {
                    Fix::SetVersion { range, major, .. } => {
                        let version = bare_version(range);
                        let installed = result.installed.get(&entry.name);
                        if major.unwrap_or(false)
                            || installed.is_some_and(|i| major_of(version) > major_of(i))
                        {
                            self.update(
                                &root,
                                &mut writer,
                                &manifest,
                                &result,
                                &entry,
                                version,
                                &task,
                            )?;
                        } else {
                            let effect: FixEffect = self.sidecar(
                                &root,
                                "fixEffect",
                                json!({"text": manifest.text, "pkgFile": path, "entry": offered.entry, "fix": fix}),
                                &task,
                            )?;
                            let FixEffect::Edit { edits, file: None } = effect else {
                                return Err(failed("The scanner gave no edit for this fix."));
                            };
                            writer.apply(&manifest, &edits)?;
                        }
                        vec![path.to_owned()]
                    }
                    Fix::AddOverride {
                        section,
                        name,
                        range,
                        ..
                    } => {
                        let pins = [Pin {
                            section: section.clone(),
                            name: name.clone(),
                            range: range.clone(),
                        }];
                        let written = self.pin(&root, &mut writer, path, &pins, &task)?;
                        vec![path.to_owned(), written]
                    }
                    _ => return Err(Error::Invalid("not an Update or a Pin".into())),
                }
            }
            Operation::Update { version } => {
                self.update(
                    &root,
                    &mut writer,
                    &manifest,
                    &result,
                    &entry,
                    version,
                    &task,
                )?;
                vec![path.to_owned()]
            }
            Operation::Suppress { .. } => Vec::new(),
        };
        let (host_edits, written) = (writer.host_edits, writer.written);
        // A code action's edits are not in the text yet: its follow-up timer scans.
        if !in_action {
            self.rescan_paths(changed);
        }
        self.after_fix(path, written, !in_action);
        Ok(host_edits)
    }

    /// An Update to `version`. A major one is checked for Compatibility first and confirmed, with the Companion
    /// updates it needs (`UpdateFlow.kt`).
    #[allow(clippy::too_many_arguments)]
    fn update(
        &mut self,
        root: &str,
        writer: &mut Writer<'_>,
        manifest: &Target,
        result: &ScanResponse,
        entry: &Entry,
        version: &str,
        task: &Task,
    ) -> Result<(), Error> {
        let mut updates = vec![RangeUpdate {
            name: entry.name.clone(),
            version: version.to_owned(),
            section: Some(entry.section.clone()),
        }];
        let installed = result.installed.get(&entry.name);
        if installed.is_some_and(|i| major_of(version) > major_of(i)) {
            let report: CompatResponse = self.sidecar(
                root,
                "compat",
                json!({
                    "text": manifest.text,
                    "pkgFile": manifest.path,
                    "name": entry.name,
                    "target": version,
                    "registry": settings::read()["registry"],
                    "installed": result.installed,
                }),
                task,
            )?;
            if report
                .issues
                .iter()
                .any(|i| i.level == "error" || i.level == "warning")
            {
                let title = format!(
                    "{} {} → {version}: update despite these compatibility issues?",
                    entry.name,
                    installed.map_or("?", String::as_str)
                );
                if !host::confirm(&title, &report.text)? {
                    return Err(Error::Cancelled);
                }
                if !report.companions.is_empty() && with_companions(&report)? {
                    updates.extend(report.companions.iter().map(|c| RangeUpdate {
                        name: c.name.clone(),
                        version: c.to.clone(),
                        section: None,
                    }));
                }
            }
        }
        let edits: Vec<TextEdit> = self.sidecar(
            root,
            "rangeEdits",
            json!({"text": manifest.text, "pkgFile": manifest.path, "updates": updates}),
            task,
        )?;
        if edits.is_empty() {
            return Err(failed("Nothing to update in package.json."));
        }
        writer.apply(manifest, &edits)
    }

    /// The manifest the Pins of `path` belong to (a workspace keeps them in its root's).
    fn pin_file(
        &mut self,
        root: &str,
        path: &str,
        text: &str,
        pins: &[Pin],
        task: &Task,
    ) -> Result<(String, Vec<TextEdit>), Error> {
        let effect: FixEffect = self.sidecar(
            root,
            "pinsEffect",
            json!({"text": text, "pkgFile": path, "pins": pins}),
            task,
        )?;
        let FixEffect::Edit { edits, file } = effect else {
            return Err(failed("The scanner gave no edit for the pin."));
        };
        Ok((file.unwrap_or_else(|| path.to_owned()), edits))
    }

    /// Writes `pins`, computed against the current text of the manifest they belong to. Returns its path.
    fn pin(
        &mut self,
        root: &str,
        writer: &mut Writer<'_>,
        path: &str,
        pins: &[Pin],
        task: &Task,
    ) -> Result<String, Error> {
        let manifest = writer.target(path)?;
        let (file, mut edits) = self.pin_file(root, path, &manifest.text, pins, task)?;
        let target = if paths::key(&file) == paths::key(path) {
            manifest
        } else {
            // The sidecar read that file from disk; asked again with the editor's text, unsaved changes survive.
            let target = writer.target(&file)?;
            edits = self.pin_file(root, &file, &target.text, pins, task)?.1;
            target
        };
        writer.apply(&target, &edits)?;
        Ok(target.path)
    }

    // -- fix all ------------------------------------------------------------------------------------

    /// The manifest a command is about: named in `arg`, else the one in the editor, else the project's.
    fn command_manifest(ctx: &Invocation, root: &str, arg: Option<&str>) -> String {
        arg.map(|a| Node::parse(a).map_or_else(|| a.to_owned(), |n| n.m))
            .or_else(|| ctx.editor().map(|e| e.path()))
            .filter(|p| is_manifest(p))
            .unwrap_or_else(|| sidecar::join(root, "package.json"))
    }

    pub(crate) fn fix_vulnerabilities(
        &mut self,
        ctx: &Invocation,
        project: &Project,
        arg: Option<&str>,
    ) -> Result<Option<String>, Error> {
        let root = project.root()?;
        let path = Self::command_manifest(ctx, &root, arg);
        let task = host::begin_task("Pkg Guard: fixing vulnerabilities", true);
        let editor = ctx.editor();
        let mut notice = "";
        // Asked again with a new list when the file changes while the dialog is open.
        for _ in 0..3 {
            let result = self.current(&root, &path)?;
            let plan = FixPlan::of(&result.findings);
            if plan.is_empty() {
                return Ok(Some("No fixable vulnerabilities found.".into()));
            }
            let mut writer = Writer {
                project,
                in_action: false,
                editor: editor.as_ref(),
                host_edits: Vec::new(),
                written: Vec::new(),
            };
            let manifest = writer.target(&path)?;
            // Where the Pins go is settled (and opened) before anything changes, so a fix is not left half done.
            let pin_file = if plan.pins.is_empty() {
                path.clone()
            } else {
                let file = self
                    .pin_file(&root, &path, &manifest.text, &plan.pins, &task)?
                    .0;
                writer.target(&file)?;
                file
            };
            let n = plan.len();
            let title = format!("Apply {n} {}?", if n == 1 { "fix" } else { "fixes" });
            if !host::confirm(&title, &format!("{notice}{}", plan.describe(&pin_file)))? {
                return Err(Error::Cancelled);
            }
            if writer.target(&path)?.text != manifest.text {
                notice = "The file changed; the fix was recomputed. Review the new list.\n\n";
                continue;
            }
            if !plan.updates.is_empty() {
                let edits: Vec<TextEdit> = self.sidecar(
                    &root,
                    "rangeEdits",
                    json!({"text": manifest.text, "pkgFile": path, "updates": plan.updates}),
                    &task,
                )?;
                // against the version read before the sidecar was asked
                writer.apply(&manifest, &edits)?;
            }
            if !plan.pins.is_empty() {
                self.pin(&root, &mut writer, &path, &plan.pins, &task)?;
            }
            let written = writer.written;
            self.rescan_paths([path.clone(), pin_file]);
            self.after_fix(&path, written, true);
            return Ok(None);
        }
        Err(failed("package.json keeps changing. Try again."))
    }

    // -- Suppressions -------------------------------------------------------------------------------

    fn suppress(&mut self, root: &str, kind: &str, id: &str) -> Result<(), Error> {
        let reason = host::input(&format!("Why suppress {id}? (optional)"), None)?
            .ok_or(Error::Cancelled)?;
        let items: Vec<PickItem> = SNOOZES
            .iter()
            .map(|(label, days)| PickItem::new(&days.to_string(), label))
            .collect();
        let days: u64 = host::pick(&format!("How long to suppress {id}?"), &items)?
            .and_then(|key| key.parse().ok())
            .ok_or(Error::Cancelled)?;
        let reason = reason.trim();
        suppressions::add(
            root,
            Suppression {
                kind: kind.to_owned(),
                id: id.to_owned(),
                reason: (!reason.is_empty()).then(|| reason.to_owned()),
                expires: (days > 0).then(|| suppressions::iso(self.store.now() + days * 24 * 3600)),
            },
        )?;
        self.rescan_paths(self.store.known_paths(root));
        Ok(())
    }

    pub(crate) fn remove_suppression(
        &mut self,
        project: &Project,
        arg: Option<&str>,
    ) -> Result<Option<String>, Error> {
        let root = project.root()?;
        // From the tool window: the row says which.
        match arg.and_then(Node::parse) {
            Some(node) if node.kind == "suppression" => {
                suppressions::remove(&root, &node.s, &node.n)?;
                self.rescan_paths(self.store.known_paths(&root));
                return Ok(None);
            }
            Some(node) if node.kind == "setting" => {
                return Ok(Some(format!(
                    "{} is set in Settings › Pkg Guard: remove it there.",
                    node.n
                )));
            }
            _ => {}
        }
        let list = suppressions::stored(&root);
        if list.is_empty() {
            return Ok(Some(
                "No Suppressions were added from quick fixes. Others are in Settings › Pkg Guard or pkg-guard.json."
                    .into(),
            ));
        }
        let now = self.store.now();
        let items: Vec<PickItem> = list
            .iter()
            .enumerate()
            .map(|(index, s)| {
                let expiry = s.expires.as_deref().map(|e| {
                    let lapsed = suppressions::parse_expiry(e).is_none_or(|at| at <= now);
                    format!("{} {e}", if lapsed { "expired" } else { "until" })
                });
                let detail: Vec<String> =
                    [s.reason.clone(), expiry].into_iter().flatten().collect();
                let mut item = PickItem::new(&index.to_string(), &format!("{} {}", s.kind, s.id));
                item.description = (!detail.is_empty()).then(|| detail.join(" · "));
                item
            })
            .collect();
        let chosen = host::pick("Remove which Suppression?", &items)?
            .and_then(|key| key.parse::<usize>().ok())
            .and_then(|index| list.get(index))
            .ok_or(Error::Cancelled)?;
        suppressions::remove(&root, &chosen.kind, &chosen.id)?;
        self.rescan_paths(self.store.known_paths(&root));
        Ok(None)
    }
}

/// Asks whether the Companion updates go along.
fn with_companions(report: &CompatResponse) -> Result<bool, Error> {
    let n = report.companions.len();
    let list: Vec<String> = report
        .companions
        .iter()
        .map(|c| format!("{} {} → {}", c.name, c.from, c.to))
        .collect();
    let mut with = PickItem::new(
        "with",
        &format!("Update + {n} companion{}", if n > 1 { "s" } else { "" }),
    );
    with.description = Some(list.join(", "));
    let only = PickItem::new("only", "Update only this package");
    match host::pick("Companion updates", &[with, only])? {
        Some(key) => Ok(key == "with"),
        None => Err(Error::Cancelled),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::present::tests::{finding, response};
    use crate::protocol::{Bumps, VersionInfo};
    use crate::scan::REFRESH_COMMAND;
    use crate::sidecar::Progress;
    use crate::store::ScanStore;
    use openidea_plugin::Plugin;
    use openidea_plugin::mock::MockHost;
    use std::cell::RefCell;
    use std::rc::Rc;

    const MANIFEST: &str = "/project/package.json";
    const ROOT_MANIFEST: &str = "/ws/package.json";
    const TEXT: &str = "{\n  \"dependencies\": {\n    \"react\": \"^1.0.0\"\n  }\n}\n";
    const NOW: u64 = 1_700_000_000;

    type Reply = Box<dyn Fn(&str, &Value) -> Value>;

    #[derive(Default)]
    struct Log {
        /// The settings of each scan.
        scans: Vec<Value>,
        requests: Vec<(String, Value)>,
    }

    struct Fake {
        log: Rc<RefCell<Log>>,
        result: Rc<RefCell<ScanResponse>>,
        reply: Reply,
    }

    impl Backend for Fake {
        fn scan(
            &mut self,
            _root: &str,
            _path: &str,
            _text: &str,
            settings: Value,
            _progress: &dyn Progress,
        ) -> Result<ScanResponse, SidecarError> {
            self.log.borrow_mut().scans.push(settings);
            Ok(self.result.borrow().clone())
        }

        fn request(
            &mut self,
            _root: &str,
            method: &str,
            params: Value,
            _progress: &dyn Progress,
        ) -> Result<Value, SidecarError> {
            self.log
                .borrow_mut()
                .requests
                .push((method.to_owned(), params.clone()));
            Ok((self.reply)(method, &params))
        }

        fn clear_cache(
            &mut self,
            _root: &str,
            _progress: &dyn Progress,
        ) -> Result<(), SidecarError> {
            Ok(())
        }
    }

    fn set_version(range: &str, major: bool) -> Fix {
        Fix::SetVersion {
            title: format!("Update react to {range}"),
            range: range.into(),
            major: major.then_some(true),
        }
    }

    fn pin_fix() -> Fix {
        Fix::AddOverride {
            title: "Pin deep to ^1.0.1".into(),
            section: "overrides".into(),
            name: "deep".into(),
            range: "^1.0.1".into(),
        }
    }

    /// `react` 1.0.0 with a vulnerability Fix, a Pin, an ignore and newer versions.
    fn scan_result() -> ScanResponse {
        let mut vuln = finding("vuln", "error", 2, "x");
        vuln.fixes = vec![
            set_version("^1.0.5", false),
            Fix::IgnoreAdvisory {
                title: "Ignore advisory GHSA-1".into(),
                id: "GHSA-1".into(),
            },
        ];
        let mut transitive = finding("transitive", "warning", 2, "y");
        transitive.fixes = vec![pin_fix()];
        let mut result = response(vec![vuln, transitive], vec![]);
        result.entries = vec![result.findings[0].entry.clone()];
        result.installed.insert("react".into(), "1.0.0".into());
        result.bumps.insert(
            "react".into(),
            Bumps {
                patch: Some("1.0.5".into()),
                minor: Some("1.2.0".into()),
                major: Some("2.0.0".into()),
            },
        );
        result
            .newer
            .insert("react".into(), vec!["2.0.0".into(), "1.2.0".into()]);
        result.info.insert(
            "react".into(),
            VersionInfo {
                latest: Some("2.0.0".into()),
                ..Default::default()
            },
        );
        result
    }

    /// Replaces the version on line 2.
    fn edit(to: &str) -> Value {
        json!([{"startLine": 2, "startChar": 14, "endLine": 2, "endChar": 20, "newText": to}])
    }

    fn replies(method: &str, params: &Value) -> Value {
        match method {
            "fixEffect" => json!({"type": "edit", "edits": edit("^1.0.5")}),
            "rangeEdits" => {
                let version = params["updates"][0]["version"].as_str().unwrap();
                edit(&format!("^{version}"))
            }
            "compat" => json!({
                "issues": [{"level": "error", "text": "react-dom needs react 1"}],
                "companions": [{"name": "react-dom", "from": "1.0.0", "to": "2.0.0", "reason": "peer"}],
                "text": "react-dom needs react 1",
            }),
            "pinsEffect" => {
                let pin = json!([{"startLine": 0, "startChar": 0, "endLine": 0, "endChar": 1, "newText": "{\"o\":1,"}]);
                if params["pkgFile"] != ROOT_MANIFEST {
                    json!({"type": "edit", "edits": pin, "file": ROOT_MANIFEST})
                } else {
                    json!({"type": "edit", "edits": pin})
                }
            }
            other => panic!("unexpected {other}"),
        }
    }

    struct Setup {
        host: Rc<MockHost>,
        plugin: PkgGuard<Fake>,
        log: Rc<RefCell<Log>>,
        result: Rc<RefCell<ScanResponse>>,
    }

    /// The manifest open in the editor and already scanned.
    fn setup_with(reply: impl Fn(&Rc<MockHost>, &str, &Value) -> Value + 'static) -> Setup {
        let host = Rc::new(MockHost::install());
        host.set_project_root(Some("/project"));
        host.add_file(MANIFEST, TEXT);
        host.open_editor(MANIFEST, "json", TEXT, &[(2, 6, 2, 6)]);
        let log = Rc::new(RefCell::new(Log::default()));
        let result = Rc::new(RefCell::new(scan_result()));
        let handle = host.clone();
        let backend = Fake {
            log: log.clone(),
            result: result.clone(),
            reply: Box::new(move |method, params| reply(&handle, method, params)),
        };
        let store = ScanStore::open().with_clock(|| NOW);
        let mut plugin = PkgGuard::new(backend, store);
        plugin
            .run_command(REFRESH_COMMAND, &host.invocation(), None)
            .unwrap();
        Setup {
            host,
            plugin,
            log,
            result,
        }
    }

    fn setup() -> Setup {
        setup_with(|_, method, params| replies(method, params))
    }

    fn document(text: &str) -> Document {
        Document {
            path: MANIFEST.into(),
            language: "json".into(),
            version: 1,
            text: text.into(),
        }
    }

    fn offered(setup: &mut Setup, line: u32) -> Vec<CodeAction> {
        let at = Position::new(line, 0);
        setup
            .plugin
            .code_actions(&document(TEXT), Range::new(at, at))
    }

    fn pick_action(setup: &mut Setup, title: &str) -> Result<CodeAction, Error> {
        let action = offered(setup, 2)
            .into_iter()
            .find(|a| a.title.starts_with(title))
            .unwrap_or_else(|| panic!("no action {title}"));
        setup.plugin.resolve_code_action(&document(TEXT), action)
    }

    fn methods(log: &Rc<RefCell<Log>>) -> Vec<String> {
        log.borrow().requests.iter().map(|r| r.0.clone()).collect()
    }

    #[test]
    fn the_provider_answers_from_the_store_and_only_for_the_scanned_text() {
        let mut s = setup();
        let actions = offered(&mut s, 2);
        let titles: Vec<&str> = actions.iter().map(|a| a.title.as_str()).collect();
        assert_eq!(
            titles,
            [
                "Update react to ^1.0.5",
                "Pin deep to ^1.0.1",
                "Update react to 1.2.0 (minor)",
                "Update react to 2.0.0 (major)",
                "Suppress advisory GHSA-1…",
            ],
            "the patch equals the vulnerability Fix, latest equals major"
        );
        assert!(actions[0].preferred);
        assert!(
            actions
                .iter()
                .all(|a| a.edits.is_empty() && a.data.is_some())
        );
        assert!(offered(&mut s, 1).is_empty());
        let range = Range::new(Position::new(2, 0), Position::new(2, 0));
        let changed = document(&TEXT.replace("1.0.0", "1.0.1"));
        assert!(s.plugin.code_actions(&changed, range).is_empty());
        assert!(methods(&s.log).is_empty());
        assert_eq!(s.log.borrow().scans.len(), 1);
    }

    #[test]
    fn a_fix_asks_fix_effect_and_applies_to_the_open_document() {
        let mut s = setup();
        let resolved = pick_action(&mut s, "Update react to ^1.0.5").unwrap();
        assert_eq!(resolved.edits[0].0, MANIFEST);
        assert_eq!(resolved.edits[0].1[0].text, "^1.0.5");
        assert_eq!(s.host.editor_text(), TEXT, "the IDE applies it, undoably");
        assert_eq!(methods(&s.log), ["fixEffect"]);
        assert_eq!(s.log.borrow().requests[0].1["text"], TEXT);
    }

    #[test]
    fn a_timer_after_a_code_action_scans_the_applied_text() {
        let mut s = setup();
        pick_action(&mut s, "Update react to ^1.0.5").unwrap();
        assert_eq!(s.log.borrow().scans.len(), 1);
        let applied = TEXT.replace("^1.0.0", "^1.0.5");
        s.host.open_editor(MANIFEST, "json", &applied, &[]);
        s.host.add_file(MANIFEST, &applied);
        let event = s.host.fire_timer(&follow_up_id("/project")).unwrap();
        s.plugin.handle_events(&[event], &s.host.invocation());
        assert_eq!(s.log.borrow().scans.len(), 2);
    }

    #[test]
    fn a_minor_update_uses_range_edits_without_a_compatibility_check() {
        let mut s = setup();
        let resolved = pick_action(&mut s, "Update react to 1.2.0").unwrap();
        assert_eq!(methods(&s.log), ["rangeEdits"]);
        assert_eq!(resolved.edits[0].1[0].text, "^1.2.0");
    }

    #[test]
    fn a_major_update_is_checked_confirmed_and_takes_its_companions() {
        let mut s = setup();
        s.host.answer_next_prompt(Some(&["ok"]));
        s.host.answer_next_prompt(Some(&["with"]));
        pick_action(&mut s, "Update react to 2.0.0").unwrap();
        assert_eq!(methods(&s.log), ["compat", "rangeEdits"]);
        let log = s.log.borrow();
        assert_eq!(log.requests[0].1["target"], "2.0.0");
        assert_eq!(log.requests[0].1["installed"]["react"], "1.0.0");
        assert_eq!(
            log.requests[1].1["updates"],
            json!([
                {"name": "react", "version": "2.0.0", "section": "dependencies"},
                {"name": "react-dom", "version": "2.0.0"},
            ])
        );
    }

    #[test]
    fn declining_the_compatibility_report_changes_nothing() {
        let mut s = setup();
        s.host.answer_next_prompt(None);
        assert_eq!(
            pick_action(&mut s, "Update react to 2.0.0"),
            Err(Error::Cancelled)
        );
        assert_eq!(methods(&s.log), ["compat"]);
        assert_eq!(s.host.editor_text(), TEXT);
    }

    #[test]
    fn typing_while_the_edit_is_computed_leaves_the_document_alone() {
        let mut s = setup_with(|host, method, params| {
            host.type_in_editor(" ");
            replies(method, params)
        });
        let error = pick_action(&mut s, "Update react to 1.2.0").unwrap_err();
        assert!(matches!(error, Error::Failed(m) if m.contains("changed")));
        assert_eq!(s.host.editor_text(), format!("{TEXT} "));
    }

    #[test]
    fn a_fix_the_current_scan_no_longer_offers_is_refused() {
        let mut s = setup();
        let action = offered(&mut s, 2).remove(0);
        s.result.borrow_mut().findings.clear();
        // unsaved edits since the list was made: scanned again before anything is applied
        s.host.type_in_editor(" ");
        let doc = document(&format!("{TEXT} "));
        let error = s.plugin.resolve_code_action(&doc, action).unwrap_err();
        assert!(matches!(error, Error::Failed(m) if m.contains("no longer applies")));
        assert!(methods(&s.log).is_empty());
    }

    #[test]
    fn a_pin_for_a_closed_root_manifest_is_handed_to_the_host_and_computed_from_its_text() {
        let mut s = setup();
        s.host.add_project("/ws");
        s.host.add_file(ROOT_MANIFEST, "{}");
        s.host.set_project_root(Some("/ws"));
        s.host.open_editor("/ws/a/package.json", "json", TEXT, &[]);
        // the workspace member is the open one, its root's manifest is not
        let member = "/ws/a/package.json";
        s.host.add_file(member, TEXT);
        let data = ActionData {
            section: "dependencies".into(),
            name: "react".into(),
            operation: Operation::Fix { fix: pin_fix() },
        };
        let edits = s.plugin.run_action(member, &data).unwrap();
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0].0, ROOT_MANIFEST);
        assert_eq!(s.host.editor_text(), TEXT, "the member is not written");
        let log = s.log.borrow();
        assert_eq!(log.requests.len(), 2);
        assert_eq!(log.requests[1].1["text"], "{}");
        assert_eq!(log.requests[1].1["pkgFile"], ROOT_MANIFEST);
    }

    #[test]
    fn an_install_folder_above_the_project_is_named_instead_of_opened() {
        let mut s = setup();
        s.result.borrow_mut().pm.root = Some("/".into());
        let run = |s: &mut Setup, id: &str| {
            s.plugin
                .run_command(id, &s.host.invocation(), None)
                .unwrap()
        };
        run(&mut s, REFRESH_COMMAND);
        let told = run(&mut s, install::INSTALL_COMMAND).unwrap();
        assert!(told.contains("install` in /."), "{told}");
        assert!(s.host.terminals().is_empty());
    }

    #[test]
    fn a_pin_outside_the_project_is_refused_with_the_reason() {
        let mut s = setup_with(|_, method, params| match method {
            "pinsEffect" => json!({"type": "edit", "edits": [], "file": "/package.json"}),
            _ => replies(method, params),
        });
        let error = pick_action(&mut s, "Pin deep").unwrap_err();
        assert!(matches!(error, Error::Failed(m) if m.contains("outside the opened project")));
    }

    #[test]
    fn suppressing_stores_reason_and_expiry_and_the_next_scan_sends_it() {
        let mut s = setup();
        s.host.set_setting(
            "pkgGuard.suppressions",
            r#"[{"kind":"package","id":"left"}]"#,
        );
        s.host.answer_next_prompt(Some(&[" only in tests "]));
        s.host.answer_next_prompt(Some(&["7"]));
        pick_action(&mut s, "Suppress advisory").unwrap();
        let expires = suppressions::iso(NOW + 7 * 24 * 3600);
        assert_eq!(
            s.log.borrow().scans.last().unwrap()["suppressions"],
            json!([
                {"kind": "package", "id": "left"},
                {"kind": "advisory", "id": "GHSA-1", "reason": "only in tests", "expires": expires},
            ])
        );
        assert!(methods(&s.log).is_empty(), "no edit of the manifest");

        s.host.answer_next_prompt(Some(&["0"]));
        s.plugin
            .run_command(REMOVE_SUPPRESSION_COMMAND, &s.host.invocation(), None)
            .unwrap();
        assert!(suppressions::stored("/project").is_empty());
        assert_eq!(
            s.log.borrow().scans.last().unwrap()["suppressions"],
            json!([{"kind": "package", "id": "left"}])
        );
    }

    #[test]
    fn dismissing_the_reason_or_the_duration_suppresses_nothing() {
        let mut s = setup();
        s.host.answer_next_prompt(None);
        assert_eq!(
            pick_action(&mut s, "Suppress advisory"),
            Err(Error::Cancelled)
        );
        s.host.answer_next_prompt(Some(&[""]));
        s.host.answer_next_prompt(None);
        assert_eq!(
            pick_action(&mut s, "Suppress advisory"),
            Err(Error::Cancelled)
        );
        assert!(suppressions::stored("/project").is_empty());
    }

    #[test]
    fn the_fix_plan_lets_vulnerability_fixes_win_over_duplicate_ones() {
        let mut duplicate = finding("duplicate", "info", 2, "");
        duplicate.fixes = vec![set_version("^1.9.0", false), pin_fix()];
        let mut vuln = finding("vuln", "error", 2, "");
        vuln.fixes = vec![set_version(">=1.0.5", false)];
        let mut outdated = finding("outdated", "info", 2, "");
        outdated.fixes = vec![set_version("^2.0.0", true)];
        for order in [
            [duplicate.clone(), vuln.clone(), outdated.clone()],
            [vuln, outdated, duplicate],
        ] {
            let plan = FixPlan::of(&order);
            assert_eq!(plan.updates.len(), 1);
            assert_eq!(plan.updates[0].version, "1.0.5");
            assert_eq!(plan.pins.len(), 1);
        }
    }

    #[test]
    fn fix_all_confirms_then_applies_updates_and_pins() {
        let mut s = setup_with(|_, method, params| match method {
            "pinsEffect" => json!({"type": "edit", "edits": [
                {"startLine": 0, "startChar": 0, "endLine": 0, "endChar": 1, "newText": "{\"o\":1,"}
            ]}),
            _ => replies(method, params),
        });
        let run = |s: &mut Setup| {
            s.plugin
                .run_command(FIX_VULNERABILITIES_COMMAND, &s.host.invocation(), None)
        };
        s.host.answer_next_prompt(None);
        assert_eq!(run(&mut s), Err(Error::Cancelled));
        assert_eq!(s.host.editor_text(), TEXT);

        s.host.answer_next_prompt(Some(&["ok"]));
        assert_eq!(run(&mut s), Ok(None));
        let text = s.host.editor_text();
        assert!(
            text.starts_with("{\"o\":1,") && text.contains("^1.0.5"),
            "{text}"
        );

        s.result.borrow_mut().findings.clear();
        s.host.type_in_editor(" ");
        assert_eq!(
            run(&mut s),
            Ok(Some("No fixable vulnerabilities found.".into()))
        );
    }
}
