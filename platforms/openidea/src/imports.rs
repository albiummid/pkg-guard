//! Import warnings on JS / TS files (the vulnerability Findings of a dependency, repeated where it is imported)
//! and the usage tags of the tool window. The sidecar does both; this only collects what it needs.

use crate::protocol::{Entry, Finding};
use crate::scan::{Backend, PkgGuard, Wanted, want};
use crate::view::{VIEW_ID, read_manifest};
use crate::{paths, present, settings, sidecar};
use openidea_plugin::{Diagnostic, LogLevel, Position, Range, host};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub const EXTENSIONS: [&str; 11] = [
    "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "vue", "svelte", "astro",
];
/// Above this many manifests above one file the rest is ignored.
const DEPTH: usize = 32;

#[derive(Debug, Deserialize)]
struct ImportRef {
    line: u32,
    start: u32,
    end: u32,
}

#[derive(Debug, Deserialize)]
struct ImportFinding {
    #[serde(rename = "ref")]
    at: ImportRef,
    level: String,
    message: String,
    #[serde(default)]
    code: Option<String>,
}

#[derive(Serialize)]
struct ManifestFindings {
    entries: Vec<Entry>,
    findings: Vec<Finding>,
}

pub fn is_source(path: &str) -> bool {
    !path.split(['/', '\\']).any(|p| p == "node_modules")
        && path
            .rsplit_once('.')
            .is_some_and(|(_, e)| EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
}

pub(crate) fn source_globs() -> Vec<String> {
    EXTENSIONS.iter().map(|e| format!("**/*.{e}")).collect()
}

/// The source files open in this window.
pub(crate) fn open_sources() -> Vec<String> {
    host::open_editors()
        .unwrap_or_default()
        .into_iter()
        .map(|e| e.path)
        .filter(|p| is_source(p))
        .collect()
}

/// The package.json files above `file`, nearest first, up to the project root.
fn manifests_above(file: &str) -> Vec<String> {
    let Some(project) = host::project_of(file) else {
        return Vec::new();
    };
    let Ok(root) = project.root() else {
        return Vec::new();
    };
    let mut found = Vec::new();
    let mut dir = file;
    for _ in 0..DEPTH {
        let Some(at) = dir.rfind(['/', '\\']) else {
            break;
        };
        dir = &dir[..at];
        if !paths::is_within(dir, &root) {
            break;
        }
        let manifest = sidecar::join(dir, "package.json");
        if project.exists(&manifest).unwrap_or(false) {
            found.push(manifest);
        }
    }
    found
}

impl<B: Backend + 'static> PkgGuard<B> {
    /// Adds the manifests `sources` take their warnings from to a scan batch.
    pub(crate) fn want_import_manifests(&self, sources: &[String], wanted: &mut Wanted) {
        if !settings::import_warnings() {
            return;
        }
        for source in sources {
            for manifest in manifests_above(source) {
                want(wanted, &manifest, false);
            }
        }
    }

    /// Publishes (or clears) the warnings of each of `sources`. Only from a command or event of a window.
    pub(crate) fn annotate(&mut self, sources: &[String]) {
        if sources.is_empty() {
            return;
        }
        let enabled = settings::import_warnings();
        let mut task = None;
        for source in sources {
            let Some(project) = host::project_of(source) else {
                continue;
            };
            let Ok(root) = project.root() else { continue };
            if self.untrusted.contains(&paths::key(&root)) {
                continue;
            }
            let mut manifests = Vec::new();
            if enabled {
                for manifest in manifests_above(source) {
                    if let Some((_, result)) = self.store.cached(&manifest) {
                        manifests.push(ManifestFindings {
                            entries: result.entries.clone(),
                            findings: result.findings.clone(),
                        });
                    }
                }
            }
            // Nothing to warn about: no need for the sidecar.
            let vulnerable = manifests.iter().any(|m| {
                m.findings
                    .iter()
                    .any(|f| f.kind == "vuln" || f.kind == "transitive")
            });
            if !vulnerable {
                let _ = host::publish_diagnostics(source, &[]);
                continue;
            }
            let Ok(text) = project.read_file(source) else {
                continue;
            };
            let task =
                task.get_or_insert_with(|| host::begin_task("Pkg Guard: checking imports", true));
            let found: Result<Vec<ImportFinding>, _> = self.sidecar(
                &root,
                "importFindings",
                json!({"text": text, "pkgFile": sidecar::join(&root, "package.json"), "manifests": manifests}),
                task,
            );
            match found {
                Ok(found) => {
                    let items: Vec<Diagnostic> = found
                        .into_iter()
                        .map(|f| {
                            let range = Range::new(
                                Position::new(f.at.line, f.at.start),
                                Position::new(f.at.line, f.at.end),
                            );
                            let mut d =
                                Diagnostic::new(range, present::severity_for(&f.level), f.message);
                            d.source = Some(present::SOURCE.into());
                            d.code = f.code;
                            d
                        })
                        .collect();
                    let _ = host::publish_diagnostics(source, &items);
                }
                Err(error) => host::log(
                    LogLevel::Warn,
                    &format!("import warnings failed for {source}: {error}"),
                ),
            }
        }
    }

    /// Computes the usage tags of the project's dependencies and redraws the tool window.
    pub(crate) fn refresh_usage(&mut self, root: &str) {
        let key = paths::key(root);
        let Some(project) = host::invoking_project() else {
            return;
        };
        let mut manifests = Vec::new();
        for path in self.listed_manifests(&project, root) {
            let Some((_, value)) = read_manifest(&project, &path) else {
                continue;
            };
            let mut declared: Vec<String> =
                ["dependencies", "devDependencies", "optionalDependencies"]
                    .iter()
                    .filter_map(|s| value[s].as_object())
                    .flat_map(|m| m.keys().cloned())
                    .collect();
            declared.sort();
            declared.dedup();
            manifests.push(json!({"pkgFile": path, "declared": declared}));
        }
        // Stored as computed even when it fails, so a failure is not retried on every render.
        let mut usage = BTreeMap::new();
        if !manifests.is_empty() && !self.untrusted.contains(&key) {
            let overrides: BTreeMap<String, String> = host::open_editors()
                .unwrap_or_default()
                .into_iter()
                .filter(|e| e.dirty && is_source(&e.path))
                .filter_map(|e| Some((e.path.clone(), project.read_file(&e.path).ok()?)))
                .collect();
            let task = host::begin_task("Pkg Guard: reading imports", true);
            let reply: Result<Value, _> = self.sidecar(
                root,
                "importUsage",
                json!({"roots": [root], "manifests": manifests, "overrides": overrides}),
                &task,
            );
            match reply {
                Ok(reply) => {
                    for (manifest, packages) in reply["usage"].as_object().into_iter().flatten() {
                        let tags = packages
                            .as_object()
                            .into_iter()
                            .flatten()
                            .filter_map(|(name, u)| {
                                Some((name.clone(), u["tag"].as_str()?.to_owned()))
                            })
                            .collect();
                        usage.insert(paths::key(manifest), tags);
                    }
                }
                Err(error) => host::log(
                    LogLevel::Warn,
                    &format!("could not read the import usage: {error}"),
                ),
            }
        }
        self.view.usage.insert(key, usage);
        host::refresh_view(VIEW_ID);
    }
}
