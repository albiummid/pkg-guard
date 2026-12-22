//! The commands of the tool window's context menus: they get the row's key as their argument (see [`Node`]).

use crate::fixes::{ActionData, Operation, RangeUpdate};
use crate::protocol::{CompatResponse, ScanResponse, TextEdit};
use crate::scan::{Backend, PkgGuard, is_manifest};
use crate::store::hash;
use crate::view::{Node, VIEW_ID, levels, read_manifest, scripts};
use crate::{install, paths, settings, suppressions};
use openidea_plugin::host::{Project, Task};
use openidea_plugin::{ContentTab, Error, Invocation, PickItem, TextEditor, host};
use serde_json::{Value, json};

pub const SHOW: &str = "pkgguard.show";
pub const RUN_SCRIPT: &str = "pkgguard.run-script";
pub const REVEAL: &str = "pkgguard.reveal";
pub const OPEN_MANIFEST: &str = "pkgguard.open-manifest";
pub const RESCAN_MANIFEST: &str = "pkgguard.rescan-manifest";
pub const ADD_DEPENDENCY: &str = "pkgguard.add-dependency";
pub const REMOVE_DEPENDENCY: &str = "pkgguard.remove-dependency";
pub const UPDATE_ALL_PATCH: &str = "pkgguard.update-all-patch";
pub const UPDATE_ALL_MINOR: &str = "pkgguard.update-all-minor";
pub const UPDATE_ALL_MAJOR: &str = "pkgguard.update-all-major";
pub const UPGRADE_REPORT: &str = "pkgguard.upgrade-report";
pub const UPDATE_PATCH: &str = "pkgguard.update-patch";
pub const UPDATE_MINOR: &str = "pkgguard.update-minor";
pub const UPDATE_MAJOR: &str = "pkgguard.update-major";
pub const UPDATE_LATEST: &str = "pkgguard.update-latest";
pub const UPDATE_VERSION: &str = "pkgguard.update-version";
pub const UPDATE_TO: &str = "pkgguard.update-to";
pub const CHECK_COMPAT: &str = "pkgguard.check-compat";
pub const CHANGELOG: &str = "pkgguard.changelog";
pub const VERSION_CHANGELOG: &str = "pkgguard.version-changelog";
pub const VERSION_CHANGELOG_ONLY: &str = "pkgguard.version-changelog-only";
pub const OPEN_NPM: &str = "pkgguard.open-npm";
pub const OPEN_REPO: &str = "pkgguard.open-repo";
pub const COPY_NAME: &str = "pkgguard.copy-name";

pub const ALL: [&str; 26] = [
    SHOW,
    RUN_SCRIPT,
    REVEAL,
    OPEN_MANIFEST,
    RESCAN_MANIFEST,
    ADD_DEPENDENCY,
    REMOVE_DEPENDENCY,
    UPDATE_ALL_PATCH,
    UPDATE_ALL_MINOR,
    UPDATE_ALL_MAJOR,
    UPGRADE_REPORT,
    UPDATE_PATCH,
    UPDATE_MINOR,
    UPDATE_MAJOR,
    UPDATE_LATEST,
    UPDATE_VERSION,
    UPDATE_TO,
    CHECK_COMPAT,
    CHANGELOG,
    VERSION_CHANGELOG,
    VERSION_CHANGELOG_ONLY,
    OPEN_NPM,
    OPEN_REPO,
    COPY_NAME,
    install::INSTALL_COMMAND,
    install::GRANT_COMMAND,
];

const NEEDS_ROW: &str = "Right-click a row in the Pkg Guard tool window to use this.";

fn failed(message: impl Into<String>) -> Error {
    Error::Failed(message.into())
}

fn content_tab(key: &str, title: &str, file_name: &str, content: String) -> Result<(), Error> {
    host::open_content_tab(&ContentTab {
        // the host takes keys of at most 128 characters and titles of 256
        key: hash(key),
        title: title.chars().take(128).collect(),
        file_name: Some(file_name.to_owned()),
        language: Some("markdown".into()),
        content,
        read_only: true,
        actions: Vec::new(),
    })
}

fn npm_url(name: &str) -> String {
    format!("https://www.npmjs.com/package/{name}")
}

/// The version before `version` in `newer` (newest first), else the installed one.
fn previous<'a>(newer: &'a [String], version: &str, installed: &'a str) -> &'a str {
    newer
        .iter()
        .position(|v| v == version)
        .and_then(|at| newer.get(at + 1))
        .map_or(installed, String::as_str)
}

impl<B: Backend + 'static> PkgGuard<B> {
    /// Runs one of [`ALL`]. A cancelled dialog is not an error to tell the user about.
    pub(crate) fn action(
        &mut self,
        id: &str,
        ctx: &Invocation,
        project: &Project,
        arg: Option<&str>,
    ) -> Result<Option<String>, Error> {
        match self.action_inner(id, ctx, project, arg) {
            Err(Error::Cancelled) => Ok(None),
            other => other,
        }
    }

    fn action_inner(
        &mut self,
        id: &str,
        ctx: &Invocation,
        project: &Project,
        arg: Option<&str>,
    ) -> Result<Option<String>, Error> {
        let root = project.root()?;
        let node = arg.and_then(Node::parse);
        // The row's manifest, else the one in the editor, else the project's.
        let manifest = node
            .as_ref()
            .map(|n| n.m.clone())
            .filter(|m| !m.is_empty())
            .or_else(|| ctx.editor().map(|e| e.path()).filter(|p| is_manifest(p)))
            .unwrap_or_else(|| install::root_manifest(&root));
        // Its edits are undoable; see `fixes`.
        let editor = ctx.editor();
        let editor = editor.as_ref();
        // What a package command is about.
        let package = node
            .as_ref()
            .filter(|n| matches!(n.kind.as_str(), "dep" | "version"));
        match id {
            SHOW => host::reveal_view(VIEW_ID).map(|()| None),
            install::GRANT_COMMAND => host::open_permissions().map(|()| None),
            install::INSTALL_COMMAND => self.install(project, &manifest),
            RUN_SCRIPT => {
                let script = match node.as_ref().filter(|n| n.kind == "script") {
                    Some(n) => n.n.clone(),
                    None => {
                        let (text, value) = read_manifest(project, &manifest)
                            .ok_or_else(|| failed("Could not read package.json."))?;
                        let items: Vec<PickItem> = scripts(&text, &value)
                            .iter()
                            .map(|(name, command, _)| {
                                let mut item = PickItem::new(name, name);
                                item.description = Some(command.clone());
                                item
                            })
                            .collect();
                        if items.is_empty() {
                            return Ok(Some("package.json has no scripts.".into()));
                        }
                        host::pick("Run which script?", &items)?.ok_or(Error::Cancelled)?
                    }
                };
                self.run_script(project, &manifest, &script).map(|()| None)
            }
            OPEN_MANIFEST => host::open_location(&manifest, 0, 0).map(|()| None),
            REVEAL => {
                let Some(node) = node else {
                    return Ok(Some(NEEDS_ROW.into()));
                };
                let line = if node.kind == "script" {
                    read_manifest(project, &manifest).and_then(|(text, value)| {
                        scripts(&text, &value)
                            .into_iter()
                            .find(|s| s.0 == node.n)
                            .map(|s| s.2)
                    })
                } else {
                    let result = self.current(&root, &manifest)?;
                    result
                        .entries
                        .iter()
                        .find(|e| e.section == node.s && e.name == node.n)
                        .map(|e| e.line)
                };
                host::open_location(&manifest, line.unwrap_or(0), 0).map(|()| None)
            }
            RESCAN_MANIFEST => {
                self.rescan_one(&manifest)?;
                Ok(None)
            }
            ADD_DEPENDENCY => self.add_dependency(project, editor, &manifest),
            UPDATE_ALL_PATCH => self.update_all(project, editor, &manifest, "patch"),
            UPDATE_ALL_MINOR => self.update_all(project, editor, &manifest, "minor"),
            UPDATE_ALL_MAJOR => self.update_all(project, editor, &manifest, "major"),
            UPGRADE_REPORT => self.upgrade_report(project, &manifest),
            _ => {
                let Some(node) = package else {
                    return Ok(Some(NEEDS_ROW.into()));
                };
                self.package_action(id, project, editor, node)
            }
        }
    }

    fn package_action(
        &mut self,
        id: &str,
        project: &Project,
        editor: Option<&TextEditor>,
        node: &Node,
    ) -> Result<Option<String>, Error> {
        let root = project.root()?;
        let (manifest, name) = (node.m.as_str(), node.n.as_str());
        match id {
            COPY_NAME => {
                return Ok(match host::copy_to_clipboard(name) {
                    Ok(()) => None,
                    Err(_) => Some(format!("Pkg Guard may not use the clipboard. Name: {name}")),
                });
            }
            OPEN_NPM => return host::open_url(&npm_url(name)).map(|()| None),
            REMOVE_DEPENDENCY => return self.remove_dependency(project, editor, node),
            _ => {}
        }
        let task = host::begin_task(&format!("Pkg Guard: {name}"), true);
        if id == OPEN_REPO {
            let reply: Value = self.sidecar(
                &root,
                "repoUrl",
                json!({"name": name, "pkgFile": manifest, "registry": settings::read()["registry"]}),
                &task,
            )?;
            let Some(url) = reply["url"].as_str() else {
                return Ok(Some(format!("{name} does not declare a repository.")));
            };
            return host::open_url(url).map(|()| None);
        }
        let result = self.current(&root, manifest)?;
        let installed = result.installed.get(name).cloned();
        let target = match id {
            UPDATE_PATCH | UPDATE_MINOR | UPDATE_MAJOR => {
                let level = match id {
                    UPDATE_PATCH => "Patch",
                    UPDATE_MINOR => "Minor",
                    _ => "Major",
                };
                let found = levels(result.bumps.get(name))
                    .into_iter()
                    .find(|(l, _)| *l == level)
                    .map(|(_, v)| v.clone());
                match found {
                    Some(v) => v,
                    None => {
                        return Ok(Some(format!(
                            "No {} update available for {name}.",
                            level.to_lowercase()
                        )));
                    }
                }
            }
            UPDATE_LATEST => match result.info.get(name).and_then(|i| i.latest.clone()) {
                Some(v) => v,
                None => return Err(failed(format!("Could not read {name} from the registry."))),
            },
            UPDATE_VERSION if !node.v.is_empty() => node.v.clone(),
            UPDATE_TO | CHECK_COMPAT | UPDATE_VERSION => pick_version(name, &result)?,
            CHANGELOG | VERSION_CHANGELOG | VERSION_CHANGELOG_ONLY => {
                return self.changelog(id, &root, node, &result, &task);
            }
            _ => return Ok(Some(NEEDS_ROW.into())),
        };
        if installed.as_deref() == Some(target.as_str()) {
            return Ok(Some(format!("{name} is already at {target}.")));
        }
        if id == CHECK_COMPAT {
            let text = project.read_file(manifest)?;
            let report: CompatResponse = self.sidecar(
                &root,
                "compat",
                json!({"text": text, "pkgFile": manifest, "name": name, "target": target,
                    "registry": settings::read()["registry"], "installed": result.installed}),
                &task,
            )?;
            content_tab(
                &format!("compat:{name}@{target}"),
                &format!("{name} {target} compatibility"),
                "compatibility.md",
                format!("```text\n{}\n```\n", report.text),
            )?;
            return Ok(None);
        }
        drop(task);
        let data = ActionData {
            section: node.s.clone(),
            name: name.to_owned(),
            operation: Operation::Update { version: target },
        };
        self.run_command_action(editor, manifest, &data)?;
        Ok(None)
    }

    fn changelog(
        &mut self,
        id: &str,
        root: &str,
        node: &Node,
        result: &ScanResponse,
        task: &Task,
    ) -> Result<Option<String>, Error> {
        let (manifest, name) = (node.m.as_str(), node.n.as_str());
        let registry = settings::read()["registry"].clone();
        let newer = result.newer.get(name).cloned().unwrap_or_default();
        let installed = result.installed.get(name).cloned();
        let range = match (&installed, id) {
            (Some(installed), VERSION_CHANGELOG) if !node.v.is_empty() => {
                Some((installed.clone(), node.v.clone()))
            }
            (Some(installed), VERSION_CHANGELOG_ONLY) if !node.v.is_empty() => Some((
                previous(&newer, &node.v, installed).to_owned(),
                node.v.clone(),
            )),
            (Some(installed), _) if !newer.is_empty() => {
                let latest = &newer[0];
                let mut items = vec![PickItem::new(
                    "all",
                    &format!("Everything since {installed}"),
                )];
                items[0].description = Some(format!("up to {latest}"));
                items.extend(newer.iter().take(60).map(|v| PickItem::new(v, v)));
                let picked =
                    host::pick(&format!("Changelog of {name}"), &items)?.ok_or(Error::Cancelled)?;
                Some(if picked == "all" {
                    (installed.clone(), latest.clone())
                } else {
                    (previous(&newer, &picked, installed).to_owned(), picked)
                })
            }
            _ => None,
        };
        let Some((from, to)) = range else {
            return host::open_url(&npm_url(name)).map(|()| None);
        };
        let reply: Value = self.sidecar(
            root,
            "changelog",
            json!({"name": name, "from": from, "to": to, "pkgFile": manifest, "registry": registry}),
            task,
        )?;
        let title = format!("{name} {from} → {to}");
        if let Some(markdown) = reply["markdown"].as_str() {
            let source = reply["source"].as_str().unwrap_or("");
            content_tab(
                &format!("changelog:{name}:{from}:{to}"),
                &title,
                "CHANGELOG.md",
                format!("# {title}\n\n_Source: {source}_\n\n{markdown}\n"),
            )
            .map(|()| None)
        } else {
            let url = reply["url"]
                .as_str()
                .map_or_else(|| npm_url(name), str::to_owned);
            host::open_url(&url)?;
            Ok(Some(format!(
                "No release notes found for {title}; opened {url}."
            )))
        }
    }

    fn add_dependency(
        &mut self,
        project: &Project,
        editor: Option<&TextEditor>,
        manifest: &str,
    ) -> Result<Option<String>, Error> {
        let root = project.root()?;
        let name =
            host::input("Package to add (for example zod)", None)?.ok_or(Error::Cancelled)?;
        let name = name.trim().to_owned();
        if name.is_empty() {
            return Err(Error::Cancelled);
        }
        let task = host::begin_task(&format!("Pkg Guard: adding {name}"), true);
        let reply: Value = self.sidecar(
            &root,
            "versions",
            json!({"name": name, "pkgFile": manifest, "registry": settings::read()["registry"]}),
            &task,
        )?;
        let Some(latest) = reply["latest"].as_str().map(str::to_owned) else {
            return Err(failed(format!(
                "Package \"{name}\" was not found in the registry."
            )));
        };
        let items = [
            PickItem::new("dependencies", "dependencies"),
            PickItem::new("devDependencies", "devDependencies"),
        ];
        let section =
            host::pick(&format!("Add {name}@^{latest} to…"), &items)?.ok_or(Error::Cancelled)?;
        self.edit_manifest(project, editor, manifest, &task, |text| {
            (
                "addDependencyEdits",
                json!({"text": text, "pkgFile": manifest, "section": section, "name": name, "range": format!("^{latest}")}),
            )
        })?;
        Ok(None)
    }

    fn remove_dependency(
        &mut self,
        project: &Project,
        editor: Option<&TextEditor>,
        node: &Node,
    ) -> Result<Option<String>, Error> {
        let (manifest, name) = (node.m.as_str(), node.n.as_str());
        if !host::confirm(&format!("Remove {name} from package.json?"), &node.s)? {
            return Err(Error::Cancelled);
        }
        let task = host::begin_task(&format!("Pkg Guard: removing {name}"), true);
        self.edit_manifest(project, editor, manifest, &task, |text| {
            (
                "removeDependencyEdits",
                json!({"text": text, "pkgFile": manifest, "name": name, "section": node.s}),
            )
        })?;
        Ok(None)
    }

    fn update_all(
        &mut self,
        project: &Project,
        editor: Option<&TextEditor>,
        manifest: &str,
        level: &str,
    ) -> Result<Option<String>, Error> {
        let root = project.root()?;
        let task = host::begin_task("Pkg Guard: preparing the updates", true);
        let result = self.current(&root, manifest)?;
        let mut updates: Vec<RangeUpdate> = Vec::new();
        let mut lines = Vec::new();
        for entry in &result.entries {
            let (Some(installed), Some(bumps)) = (
                result.installed.get(&entry.name),
                result.bumps.get(&entry.name),
            ) else {
                continue;
            };
            let target = match level {
                "patch" => bumps.patch.as_ref(),
                "minor" => bumps.minor.as_ref().or(bumps.patch.as_ref()),
                _ => bumps
                    .major
                    .as_ref()
                    .or(bumps.minor.as_ref())
                    .or(bumps.patch.as_ref()),
            };
            let Some(target) = target else { continue };
            let update = RangeUpdate {
                name: entry.name.clone(),
                version: target.clone(),
                section: Some(entry.section.clone()),
            };
            if !updates.contains(&update) {
                lines.push(format!("• {}  {installed} → {target}", entry.name));
                updates.push(update);
            }
        }
        if updates.is_empty() {
            return Ok(Some(format!("No {level} updates available.")));
        }
        let mut body = lines.join("\n");
        if level == "major" {
            body.push_str("\n\nMajor updates can contain breaking changes. Check single packages first with \"Check compatibility\".");
        }
        let title = format!("Update {} dependencies ({level})?", updates.len());
        if !host::confirm(&title, &body)? {
            return Err(Error::Cancelled);
        }
        self.edit_manifest(project, editor, manifest, &task, |text| {
            (
                "rangeEdits",
                json!({"text": text, "pkgFile": manifest, "updates": updates}),
            )
        })?;
        Ok(None)
    }

    /// Asks the sidecar for edits of the manifest's current text, applies them, offers the install and scans.
    fn edit_manifest(
        &mut self,
        project: &Project,
        editor: Option<&TextEditor>,
        manifest: &str,
        task: &Task,
        request: impl FnOnce(&str) -> (&'static str, Value),
    ) -> Result<(), Error> {
        let root = project.root()?;
        let (text, version) = self.open_document(project, manifest)?;
        let (method, params) = request(&text);
        let edits: Vec<TextEdit> = self.sidecar(&root, method, params, task)?;
        if edits.is_empty() {
            return Err(failed("Nothing to change in package.json."));
        }
        let before = install::disk_hash(project, manifest);
        self.apply_to_document(project, editor, manifest, version, &edits)?;
        self.rescan_paths([manifest.to_owned()]);
        self.after_fix(manifest, vec![(manifest.to_owned(), before)], true);
        Ok(())
    }

    fn upgrade_report(
        &mut self,
        project: &Project,
        manifest: &str,
    ) -> Result<Option<String>, Error> {
        let root = project.root()?;
        let task = host::begin_task("Pkg Guard: building the upgrade report", true);
        let settings = settings::with_trust(
            crate::scan::with_confirmed_audit(
                suppressions::merge(settings::read(), &root),
                project,
            ),
            true,
        );
        let text = project.read_file(manifest)?;
        let reply: Value = self.sidecar(
            &root,
            "upgradeReport",
            json!({"text": text, "pkgFile": manifest, "settings": settings}),
            &task,
        )?;
        let markdown = reply["markdown"]
            .as_str()
            .ok_or_else(|| failed("The scanner returned no report."))?;
        content_tab(
            &format!("report:{}", paths::relative(manifest, &root)),
            "Upgrade report",
            "UPGRADE_REPORT.md",
            markdown.to_owned(),
        )?;
        Ok(None)
    }
}

fn pick_version(name: &str, result: &ScanResponse) -> Result<String, Error> {
    let info = result
        .info
        .get(name)
        .ok_or_else(|| failed(format!("Could not read {name} from the registry.")))?;
    let installed = result.installed.get(name);
    let items: Vec<PickItem> = info
        .versions
        .iter()
        .map(|v| {
            let tags: Vec<&str> = [
                (info.latest.as_ref() == Some(v), "latest"),
                (installed == Some(v), "installed"),
                (info.deprecated.contains_key(v), "deprecated"),
            ]
            .into_iter()
            .filter_map(|(on, tag)| on.then_some(tag))
            .collect();
            let mut item = PickItem::new(v, v);
            item.description = (!tags.is_empty()).then(|| tags.join(" · "));
            item
        })
        .collect();
    let title = format!(
        "Version of {name} (installed {})",
        installed.map_or("?", String::as_str)
    );
    host::pick(&title, &items)?.ok_or(Error::Cancelled)
}
