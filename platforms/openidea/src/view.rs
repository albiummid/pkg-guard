//! The "Pkg Guard" tool window: a tree per package.json with Scripts, Needs attention and the dependencies by
//! section, and the Suppressions. It is drawn from the stored scan results only; a manifest without one is
//! scanned from a timer the render sets (a render cannot take the time a scan needs).

use crate::protocol::{Bumps, Finding, ScanResponse};
use crate::scan::{Backend, PkgGuard, is_manifest};
use crate::settings::{self, Suppression};
use crate::store::hash;
use crate::{actions, install, paths, present, suppressions};
use openidea_plugin::host::Project;
use openidea_plugin::views::{Body, Button, TreeItem, View, ViewEvent, Viewport, Views};
use openidea_plugin::{Error, Invocation, NotificationLevel, host};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

pub const VIEW_ID: &str = "pkgguard.packages";
const SECTIONS: [&str; 3] = ["dependencies", "devDependencies", "optionalDependencies"];

/// A tree row. Its key (`kind:{json}`) is what a context menu command receives.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Node {
    #[serde(skip)]
    pub kind: String,
    /// The manifest.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub m: String,
    /// The section; the Suppression's kind for a Suppression.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub s: String,
    /// The package, script or Suppression id.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub n: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub v: String,
    /// The group it is listed in, so a dependency in two groups has two keys.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub g: String,
}

impl Node {
    fn new(kind: &str, manifest: &str) -> Self {
        Self {
            kind: kind.into(),
            m: manifest.into(),
            ..Default::default()
        }
    }

    pub fn project(manifest: &str) -> Self {
        Self::new("project", manifest)
    }

    pub fn key(&self) -> String {
        format!(
            "{}:{}",
            self.kind,
            serde_json::to_string(self).unwrap_or_default()
        )
    }

    pub fn parse(key: &str) -> Option<Self> {
        let (kind, data) = key.split_once(':')?;
        let mut node: Self = serde_json::from_str(data).ok()?;
        node.kind = kind.into();
        Some(node)
    }
}

/// What the tool window remembers while the instance lives.
#[derive(Default)]
pub(crate) struct ViewState {
    /// Rows the user opened (true) or closed (false); the IDE draws what we say.
    expanded: BTreeMap<String, bool>,
    /// Usage tags per project root, per manifest, per package.
    pub(crate) usage: BTreeMap<String, BTreeMap<String, BTreeMap<String, String>>>,
    /// Roots whose tool window was drawn: usage is only worth computing for those.
    pub(crate) shown: BTreeSet<String>,
    /// Roots whose background scan was asked for, so a failing one is not asked for again and again.
    requested: BTreeSet<String>,
}

impl ViewState {
    pub(crate) fn forget(&mut self, root: &str) {
        let key = paths::key(root);
        self.usage.remove(&key);
        self.shown.remove(&key);
        self.requested.remove(&key);
    }

    /// The usage tags of `root` are out of date; the next render computes them again.
    pub(crate) fn stale_usage(&mut self, root: &str) -> bool {
        let key = paths::key(root);
        self.requested.remove(&key);
        self.usage.remove(&key).is_some()
    }
}

pub(crate) fn view_timer_id(root: &str) -> String {
    format!("view:{}", hash(&paths::key(root)))
}

/// `package.json` as JSON, if it is valid.
pub(crate) fn read_manifest(project: &Project, path: &str) -> Option<(String, Value)> {
    let text = project.read_file(path).ok()?;
    let value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    Some((text, value))
}

/// The scripts of a manifest in the order they are written, with their 0-based lines.
pub(crate) fn scripts(text: &str, value: &Value) -> Vec<(String, String, u32)> {
    let Some(map) = value["scripts"].as_object() else {
        return Vec::new();
    };
    let start = text.find("\"scripts\"").unwrap_or(0);
    let mut found: Vec<(usize, String, String)> = map
        .iter()
        .map(|(name, command)| {
            let quoted = Value::String(name.clone()).to_string();
            let at = text[start..]
                .match_indices(&quoted)
                .find(|(i, m)| text[start + i + m.len()..].trim_start().starts_with(':'))
                .map_or(text.len(), |(i, _)| start + i);
            (at, name.clone(), command.as_str().unwrap_or("").to_owned())
        })
        .collect();
    found.sort();
    found
        .into_iter()
        .map(|(at, name, command)| {
            let line = text[..at].matches('\n').count() as u32;
            (name, command, line)
        })
        .collect()
}

fn level_rank(level: &str) -> u8 {
    match level {
        "error" => 3,
        "warning" => 2,
        _ => 1,
    }
}

const ATTENTION: [(&str, &str); 4] = [
    ("vuln", "vulnerable"),
    ("transitive", "transitive"),
    ("deprecated", "deprecated"),
    ("unsynced", "out of sync"),
];

/// Mirrors `needsAttention` / `attentionSummary` of `src/analysis/findings.ts`: (section, name) in order, and
/// the summary.
fn needs_attention(result: &ScanResponse) -> (Vec<(String, String)>, String) {
    let rank = |f: &Finding| {
        ATTENTION
            .iter()
            .position(|(kind, _)| *kind == f.kind)
            .map(|k| (k, std::cmp::Reverse(level_rank(&f.level))))
    };
    let mut found: Vec<_> = result
        .entries
        .iter()
        .filter_map(|e| {
            let best = result
                .findings
                .iter()
                .filter(|f| f.entry.section == e.section && f.entry.name == e.name)
                .filter_map(rank)
                .min()?;
            Some((best, e.section.clone(), e.name.clone()))
        })
        .collect();
    found.sort_by_key(|f| f.0);
    let mut parts = vec![found.len().to_string()];
    for (index, (_, label)) in ATTENTION.iter().enumerate() {
        let n = found.iter().filter(|f| f.0.0 == index).count();
        if n > 0 {
            parts.push(format!("{n} {label}"));
        }
    }
    (
        found.into_iter().map(|(_, s, n)| (s, n)).collect(),
        parts.join(" · "),
    )
}

fn triple(version: &str) -> Option<(u64, u64, u64)> {
    let mut parts = version
        .trim_start_matches(['^', '~', '>', '='])
        .split(['.', '-', '+'])
        .map(|p| p.parse().ok());
    Some((parts.next()??, parts.next()??, parts.next()??))
}

pub(crate) fn levels(bumps: Option<&Bumps>) -> Vec<(&'static str, &String)> {
    let Some(b) = bumps else { return Vec::new() };
    [
        ("Patch", &b.patch),
        ("Minor", &b.minor),
        ("Major", &b.major),
    ]
    .into_iter()
    .filter_map(|(label, v)| v.as_ref().map(|v| (label, v)))
    .collect()
}

struct Tree<'a> {
    items: Vec<TreeItem>,
    expanded: &'a BTreeMap<String, bool>,
}

impl Tree<'_> {
    fn add(&mut self, node: &Node, parent: Option<&str>, label: &str) -> &mut TreeItem {
        let key = node.key();
        let mut item = TreeItem::new(&key, label);
        item.parent = parent.map(str::to_owned);
        self.items.push(item);
        self.items.last_mut().expect("just pushed")
    }

    /// A row with children, open when the user opened it (or by `default`).
    fn branch(
        &mut self,
        node: &Node,
        parent: Option<&str>,
        label: &str,
        icon: &str,
        detail: &str,
        default: bool,
    ) -> String {
        let key = node.key();
        let open = *self.expanded.get(&key).unwrap_or(&default);
        let item = self.add(node, parent, label);
        item.icon = Some(icon.into());
        item.detail = (!detail.is_empty()).then(|| detail.to_owned());
        item.expandable = true;
        item.expanded = open;
        key
    }

    fn leaf(&mut self, node: &Node, parent: &str, label: &str, icon: &str, detail: &str) {
        let item = self.add(node, Some(parent), label);
        item.icon = Some(icon.into());
        item.detail = (!detail.is_empty()).then(|| detail.to_owned());
    }

    #[allow(clippy::too_many_arguments)]
    fn dependency(
        &mut self,
        parent: &str,
        manifest: &str,
        group: &str,
        section: &str,
        name: &str,
        result: &ScanResponse,
        tag: Option<&String>,
    ) {
        let range = result
            .entries
            .iter()
            .find(|e| e.section == section && e.name == name)
            .map_or("", |e| e.range.as_str());
        let installed = result.installed.get(name);
        let mut shown = range.to_owned();
        if let Some(i) = installed.filter(|i| range.trim_start_matches(['^', '~', '=']) != *i) {
            shown = format!("{range} ({i})");
        }
        if let Some(tag) = tag {
            shown = format!("{shown} · {tag}");
        }
        let mine: Vec<&Finding> = result
            .findings
            .iter()
            .filter(|f| f.entry.section == section && f.entry.name == name)
            .collect();
        let summary = mine.first().and_then(|f| {
            let line = f.entry.line;
            result
                .summaries
                .iter()
                .find(|s| s.line == line && s.name == name)
        });
        if let Some(summary) = summary {
            // first: a narrow tool window cuts off the end of the row
            shown = format!("{} · {shown}", present::inline_text(&summary.short));
        }
        let icon = match mine.iter().map(|f| level_rank(&f.level)).max() {
            Some(3) => "error",
            Some(2) => "warning",
            Some(_) => "arrow-up",
            None => "package",
        };
        let mut node = Node::new("dep", manifest);
        (node.s, node.n, node.g) = (section.into(), name.into(), group.into());
        let bumps = levels(result.bumps.get(name));
        let key = node.key();
        let open = *self.expanded.get(&key).unwrap_or(&false);
        let item = self.add(&node, Some(parent), name);
        item.icon = Some(icon.into());
        item.detail = Some(shown);
        item.expandable = !bumps.is_empty();
        item.expanded = open;
        let Some(installed) = installed else { return };
        // a version fixes the vulnerabilities when it reaches the fixed version of the direct ones
        let need = mine
            .iter()
            .filter(|f| f.kind == "vuln")
            .flat_map(|f| &f.fixes)
            .find_map(|fix| match fix {
                crate::protocol::Fix::SetVersion { range, .. } => triple(range),
                _ => None,
            });
        for (label, version) in bumps {
            let fixes = need.is_some_and(|need| triple(version).is_some_and(|v| v >= need));
            let mut child = node.clone();
            child.kind = "version".into();
            child.v = version.clone();
            let detail = if fixes {
                format!("from {installed} · fixes vulnerabilities")
            } else {
                format!("from {installed}")
            };
            self.leaf(
                &child,
                &key,
                &format!("{label} → {version}"),
                "arrow-up",
                &detail,
            );
        }
    }
}

impl<B: Backend + 'static> PkgGuard<B> {
    /// The manifests the tool window lists, by path key.
    pub(crate) fn listed_manifests(&self, project: &Project, root: &str) -> Vec<String> {
        let mut found: BTreeMap<String, String> = Self::project_manifests(project)
            .into_values()
            .map(|w| (paths::key(&w.path), w.path))
            .collect();
        for path in self.store.known_paths(root) {
            if is_manifest(&path) && project.exists(&path).unwrap_or(false) {
                found.entry(paths::key(&path)).or_insert(path);
            }
        }
        found.into_values().collect()
    }

    fn tree(&mut self, project: &Project, root: &str) -> Vec<TreeItem> {
        let manifests = self.listed_manifests(project, root);
        let solo = manifests.len() == 1;
        let parsed: Vec<(String, Option<(String, Value)>)> = manifests
            .into_iter()
            .map(|path| {
                let read = read_manifest(project, &path);
                (path, read)
            })
            .collect();
        let name_of = |path: &str, read: &Option<(String, Value)>| {
            read.as_ref()
                .and_then(|(_, v)| v["name"].as_str())
                .filter(|n| !n.is_empty())
                .map_or_else(
                    || {
                        let mut parts = path.rsplit(['/', '\\']).skip(1);
                        parts.next().unwrap_or("project").to_owned()
                    },
                    str::to_owned,
                )
        };
        let mut unscanned = false;
        let key = paths::key(root);
        let usage = self.view.usage.get(&key).cloned();
        let mut tree = Tree {
            items: Vec::new(),
            expanded: &self.view.expanded,
        };
        for (path, read) in &parsed {
            let name = name_of(path, read);
            let relative = paths::relative(path, root);
            let result = self.store.cached(path).map(|(_, r)| r.clone());
            unscanned |= result.is_none();
            let duplicate = parsed.iter().filter(|(p, r)| name_of(p, r) == name).count() > 1;
            let detail = match &result {
                _ if duplicate => relative.clone(),
                Some(r) => r.pm.name.clone(),
                None => "not scanned yet".into(),
            };
            let project_key =
                tree.branch(&Node::project(path), None, &name, "folder", &detail, solo);
            let Some((text, value)) = read else {
                let node = Node::new("message", path);
                tree.leaf(
                    &node,
                    &project_key,
                    "package.json is not valid JSON",
                    "error",
                    "",
                );
                continue;
            };
            let group = |id: &str| {
                let mut node = Node::new("group", path);
                node.g = id.into();
                node
            };
            let listed = scripts(text, value);
            if !listed.is_empty() {
                let parent = tree.branch(
                    &group("scripts"),
                    Some(&project_key),
                    "Scripts",
                    "terminal",
                    &listed.len().to_string(),
                    false,
                );
                for (script, command, _) in &listed {
                    let mut node = Node::new("script", path);
                    node.n = script.clone();
                    tree.leaf(&node, &parent, script, "run", command);
                }
            }
            let Some(result) = &result else { continue };
            let tags = usage.as_ref().and_then(|u| u.get(&paths::key(path)));
            let tag = |name: &str| tags.and_then(|t| t.get(name));
            let (attention, summary) = needs_attention(result);
            if !attention.is_empty() {
                let parent = tree.branch(
                    &group("attention"),
                    Some(&project_key),
                    "Needs attention",
                    "warning",
                    &summary,
                    false,
                );
                for (section, dep) in &attention {
                    tree.dependency(&parent, path, "attention", section, dep, result, tag(dep));
                }
            }
            for section in SECTIONS {
                let mut names: Vec<&str> = result
                    .entries
                    .iter()
                    .filter(|e| e.section == section)
                    .map(|e| e.name.as_str())
                    .collect();
                names.dedup();
                if names.is_empty() {
                    continue;
                }
                let parent = tree.branch(
                    &group(section),
                    Some(&project_key),
                    section,
                    "package",
                    &names.len().to_string(),
                    false,
                );
                for dep in names {
                    tree.dependency(&parent, path, section, section, dep, result, tag(dep));
                }
            }
        }
        suppression_rows(&mut tree, root, self.store.now());
        let items = tree.items;
        // The scan and the usage tags take longer than a render may: a timer of this window does them.
        if (unscanned || (usage.is_none() && !parsed.is_empty()))
            && !self.untrusted.contains(&key)
            && self.view.requested.insert(key)
            && let Err(error) = host::schedule(&view_timer_id(root), 300)
        {
            host::log(
                openidea_plugin::LogLevel::Warn,
                &format!("could not schedule the scan: {error}"),
            );
        }
        items
    }
}

fn suppression_rows(tree: &mut Tree<'_>, root: &str, now: u64) {
    let stored = suppressions::stored(root);
    let configured = settings::parse_suppressions(
        suppressions::merge(settings::read(), root).get("suppressions"),
    );
    if configured.is_empty() {
        return;
    }
    let mut node = Node::new("group", "");
    node.g = "suppressions".into();
    let parent = tree.branch(
        &node,
        None,
        "Suppressions",
        "hide",
        &configured.len().to_string(),
        false,
    );
    for s in &configured {
        let Suppression {
            kind,
            id,
            reason,
            expires,
        } = s;
        let until = expires.as_deref().map_or("no expiry".to_owned(), |e| {
            let lapsed = suppressions::parse_expiry(e).is_none_or(|at| at <= now);
            format!("{} {e}", if lapsed { "expired" } else { "until" })
        });
        let detail: Vec<String> = reason.clone().into_iter().chain([until]).collect();
        let mut node = Node::new(
            if stored.contains(s) {
                "suppression"
            } else {
                "setting"
            },
            "",
        );
        (node.s, node.n) = (kind.clone(), id.clone());
        node.v = expires.clone().unwrap_or_default();
        tree.leaf(&node, &parent, id, "hide", &detail.join(" · "));
    }
}

/// The manifest of the last selected row, per project root: what the toolbar acts on.
fn selected_key(root: &str) -> String {
    format!("selected:{}", hash(&paths::key(root)))
}

impl<B: Backend + 'static> Views for PkgGuard<B> {
    fn render(
        &mut self,
        view: &str,
        _viewport: Option<Viewport>,
        ctx: &Invocation,
    ) -> Result<View, Error> {
        if view != VIEW_ID {
            return Err(Error::NotFound(format!("view {view}")));
        }
        let Some(project) = ctx.project().or_else(host::invoking_project) else {
            return Ok(View::message("Open a project to see its dependencies."));
        };
        let root = project.root()?;
        let key = paths::key(&root);
        if self.untrusted.contains(&key) {
            return Ok(View::message(crate::scan::RESTRICTED_NOTICE)
                .button(Button::new("rescan", "Try again").icon("refresh")));
        }
        self.view.shown.insert(key.clone());
        let items = self.tree(&project, &root);
        let mut shown = if items.is_empty() {
            View::message("No package.json found in this project.")
        } else {
            View::new(Body::Tree(items))
        };
        shown = shown
            .button(Button::new("rescan", "Re-scan dependencies").icon("refresh"))
            .button(Button::new("install", "Install all dependencies").icon("download"))
            .button(Button::new("fix", "Fix all vulnerabilities").icon("bulb-fix"))
            .button(Button::new("add", "Add dependency…").icon("plugin"));
        if let Some(message) = self.failures.get(&key) {
            shown = shown.status(&format!("Scan failed: {message}"));
        }
        Ok(shown)
    }

    fn handle(&mut self, view: &str, event: ViewEvent, ctx: &Invocation) -> Result<(), Error> {
        if view != VIEW_ID {
            return Err(Error::NotFound(format!("view {view}")));
        }
        let Some(project) = ctx.project().or_else(host::invoking_project) else {
            return Ok(());
        };
        let root = project.root()?;
        let outcome = match event {
            ViewEvent::Expand(key) => {
                self.view.expanded.insert(key, true);
                host::refresh_view(VIEW_ID);
                Ok(())
            }
            ViewEvent::Collapse(key) => {
                self.view.expanded.insert(key, false);
                host::refresh_view(VIEW_ID);
                Ok(())
            }
            ViewEvent::Select(key) => {
                if let Some(node) = Node::parse(&key).filter(|n| !n.m.is_empty()) {
                    // Stored: an idle reclaim must not point the toolbar at another manifest.
                    let _ = host::storage::set(&selected_key(&root), &node.m);
                }
                Ok(())
            }
            ViewEvent::Activate(key) => self.activate_row(ctx, &key),
            ViewEvent::Button(id) => {
                let manifest = host::storage::get(&selected_key(&root))
                    .ok()
                    .flatten()
                    .filter(|m| project.exists(m).unwrap_or(false))
                    .unwrap_or_else(|| install::root_manifest(&root));
                let argument = Node::project(&manifest).key();
                let (command, argument) = match id.as_str() {
                    "rescan" => (crate::scan::REFRESH_COMMAND, None),
                    "install" => (install::INSTALL_COMMAND, Some(argument)),
                    "fix" => (crate::fixes::FIX_VULNERABILITIES_COMMAND, Some(argument)),
                    "add" => (actions::ADD_DEPENDENCY, Some(argument)),
                    _ => return Ok(()),
                };
                openidea_plugin::Plugin::run_command(self, command, ctx, argument.as_deref()).map(
                    |message| {
                        if let Some(message) = message {
                            host::notify(NotificationLevel::Info, "Pkg Guard", &message);
                        }
                    },
                )
            }
            _ => Ok(()),
        };
        match outcome {
            Ok(()) | Err(Error::Cancelled) => Ok(()),
            Err(error) => {
                // The view shows it in a banner that the next refresh clears; say it where it stays too.
                host::notify(NotificationLevel::Error, "Pkg Guard", &error.to_string());
                Err(error)
            }
        }
    }
}

impl<B: Backend + 'static> PkgGuard<B> {
    /// Double click or Enter on a row.
    fn activate_row(&mut self, ctx: &Invocation, key: &str) -> Result<(), Error> {
        let Some(node) = Node::parse(key) else {
            return Ok(());
        };
        let command = match node.kind.as_str() {
            "script" | "dep" => actions::REVEAL,
            "version" => actions::VERSION_CHANGELOG,
            "project" => actions::OPEN_MANIFEST,
            _ => return Ok(()),
        };
        openidea_plugin::Plugin::run_command(self, command, ctx, Some(key)).map(|_| ())
    }
}
