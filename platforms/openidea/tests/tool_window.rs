//! The tool window, its context commands, installs, scripts and import warnings, against the SDK's mock host
//! and a scripted sidecar.

use openidea_plugin::mock::MockHost;
use openidea_plugin::views::{Body, TreeItem, ViewEvent, Views};
use openidea_plugin::{Event, Plugin};
use pkg_guard_openidea::actions::{self, ALL};
use pkg_guard_openidea::install::INSTALL_COMMAND;
use pkg_guard_openidea::protocol::ScanResponse;
use pkg_guard_openidea::scan::{Backend, PkgGuard};
use pkg_guard_openidea::sidecar::{Progress, SidecarError};
use pkg_guard_openidea::store::{ScanStore, hash};
use pkg_guard_openidea::view::{Node, VIEW_ID};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::rc::Rc;

const MANIFEST: &str = "/project/package.json";
const SOURCE: &str = "/project/src/a.ts";
const TEXT: &str = "{\n  \"name\": \"app\",\n  \"scripts\": {\n    \"test\": \"t\",\n    \"build\": \"b\"\n  },\n  \"dependencies\": {\n    \"react\": \"^1.0.0\"\n  }\n}\n";

type Requests = Rc<RefCell<Vec<(String, Value)>>>;

struct Fake(Requests);

fn result() -> ScanResponse {
    let entry = json!({"name": "react", "range": "^1.0.0", "section": "dependencies",
        "line": 7, "nameStart": 4, "end": 19, "versionStart": 13, "versionEnd": 19});
    serde_json::from_value(json!({
        "ecosystem": "npm",
        "entries": [entry],
        "installed": {"react": "1.0.0"},
        "findings": [{"kind": "vuln", "entry": entry, "level": "error", "message": "bad", "inline": "⚠ 1 vuln",
            "fixes": []}],
        "info": {"react": {"latest": "1.2.0", "versions": ["1.2.0", "1.0.0"]}},
        "bumps": {"react": {"minor": "1.2.0"}},
        "newer": {"react": ["1.2.0"]},
        "lock": "npm",
        "pm": {"name": "npm", "installCmd": "npm install", "overrideSection": "overrides"},
        "source": "osv",
        "notes": [],
    }))
    .unwrap()
}

impl Backend for Fake {
    fn scan(
        &mut self,
        _: &str,
        _: &str,
        _: &str,
        _: Value,
        _: &dyn Progress,
    ) -> Result<ScanResponse, SidecarError> {
        Ok(result())
    }

    fn clear_cache(&mut self, _: &str, _: &dyn Progress) -> Result<(), SidecarError> {
        Ok(())
    }

    fn request(
        &mut self,
        _: &str,
        method: &str,
        params: Value,
        _: &dyn Progress,
    ) -> Result<Value, SidecarError> {
        self.0.borrow_mut().push((method.to_owned(), params));
        Ok(match method {
            "rangeEdits" => json!([{"startLine": 7, "startChar": 14, "endLine": 7, "endChar": 20,
                "newText": "^1.2.0"}]),
            "importFindings" => {
                json!([{"ref": {"name": "react", "line": 0, "start": 14, "end": 21},
                "level": "error", "message": "bad", "inline": "x"}])
            }
            "importUsage" => json!({"usage": {MANIFEST: {"react": {"tag": "imported in 1 file"}}}}),
            "changelog" => json!({"source": "github", "markdown": "notes"}),
            other => panic!("unexpected {other}"),
        })
    }
}

fn setup() -> (MockHost, PkgGuard<Fake>, Requests) {
    let host = MockHost::install().with_capabilities(&[
        "project.read",
        "editor.read",
        "editor.write",
        "storage",
        "events",
        "process:node",
        "process:npm",
    ]);
    host.set_project_root(Some("/project"));
    host.add_file(MANIFEST, TEXT);
    host.open_editor(MANIFEST, "json", TEXT, &[]);
    let requests = Requests::default();
    let plugin = PkgGuard::new(Fake(requests.clone()), ScanStore::open());
    (host, plugin, requests)
}

fn tree(host: &MockHost, plugin: &mut PkgGuard<Fake>) -> Vec<TreeItem> {
    let view = plugin.render(VIEW_ID, None, &host.invocation()).unwrap();
    match view.body {
        Body::Tree(items) => items,
        other => panic!("{other:?}"),
    }
}

fn command(
    host: &MockHost,
    plugin: &mut PkgGuard<Fake>,
    id: &str,
    arg: Option<String>,
) -> Option<String> {
    plugin
        .run_command(id, &host.invocation(), arg.as_deref())
        .unwrap()
}

fn dependency() -> String {
    Node {
        kind: "dep".into(),
        m: MANIFEST.into(),
        s: "dependencies".into(),
        n: "react".into(),
        ..Default::default()
    }
    .key()
}

fn install_terminal() -> String {
    format!("pkgguard-install:{}", hash("/project"))
}

#[test]
fn the_tree_lists_scripts_first_then_attention_then_the_sections() {
    let (host, mut plugin, _) = setup();
    // nothing scanned yet: the render asks for a timer that does it
    let before = tree(&host, &mut plugin);
    assert!(before.iter().any(|i| i.label == "Scripts"));
    let timer = host.timers().keys().next().unwrap().clone();
    let event = host.fire_timer(&timer).unwrap();
    plugin.handle_events(&[event], &host.invocation());

    let items = tree(&host, &mut plugin);
    let project = items[0].key.clone();
    let groups: Vec<&str> = items
        .iter()
        .filter(|i| i.parent.as_ref() == Some(&project))
        .map(|i| i.label.as_str())
        .collect();
    assert_eq!(groups, ["Scripts", "Needs attention", "dependencies"]);
    let scripts: Vec<&str> = items
        .iter()
        .filter(|i| i.key.starts_with("script:"))
        .map(|i| i.label.as_str())
        .collect();
    assert_eq!(scripts, ["test", "build"], "as written, not sorted");
    let dep = items.iter().find(|i| i.key.starts_with("dep:")).unwrap();
    let detail = dep.detail.as_deref().unwrap();
    assert!(detail.contains("imported in 1 file"), "{detail}");
    assert!(items.iter().any(|i| i.label == "Minor → 1.2.0"));

    // the IDE draws what we say, so a toggle has to redraw
    let scripts_key = items
        .iter()
        .find(|i| i.label == "Scripts")
        .unwrap()
        .key
        .clone();
    let refreshed = host.refreshed_views().len();
    plugin
        .handle(
            VIEW_ID,
            ViewEvent::Expand(scripts_key.clone()),
            &host.invocation(),
        )
        .unwrap();
    assert!(host.refreshed_views().len() > refreshed);
    let items = tree(&host, &mut plugin);
    assert!(
        items
            .iter()
            .find(|i| i.key == scripts_key)
            .unwrap()
            .expanded
    );
}

#[test]
fn an_automatic_install_waits_for_the_save_and_the_end_of_it_scans_again() {
    let (host, mut plugin, requests) = setup();
    host.set_setting("pkgGuard.installAfterFix", "\"auto\"");
    command(
        &host,
        &mut plugin,
        actions::UPDATE_MINOR,
        Some(dependency()),
    );
    assert!(host.editor_text().contains("^1.2.0"));
    assert!(requests.borrow().iter().any(|r| r.0 == "rangeEdits"));
    assert_eq!(
        host.terminal_cwd(&install_terminal()),
        None,
        "not saved yet"
    );

    let saved = Event::FileSaved(MANIFEST.into());
    host.add_file(MANIFEST, &host.editor_text());
    plugin.handle_events(&[saved], &host.invocation());
    assert_eq!(host.terminal_cwd(&install_terminal()).as_deref(), Some(""));

    let exited = host.finish_terminal(&install_terminal()).unwrap();
    plugin.handle_events(&[exited], &host.invocation());
}

#[test]
fn asking_offers_a_button_and_it_installs_once_saved() {
    let (host, mut plugin, _) = setup();
    command(
        &host,
        &mut plugin,
        actions::UPDATE_LATEST,
        Some(dependency()),
    );
    let offered = host.notifications_with_actions();
    let action = &offered.last().unwrap().actions[0];
    assert_eq!(action.command, INSTALL_COMMAND);
    let argument = action.argument.clone();

    let told = command(&host, &mut plugin, INSTALL_COMMAND, argument.clone()).unwrap();
    assert!(told.starts_with("Save package.json first"), "{told}");
    assert_eq!(host.terminal_cwd(&install_terminal()), None);

    host.add_file(MANIFEST, &host.editor_text());
    plugin.handle_events(&[Event::FileSaved(MANIFEST.into())], &host.invocation());
    assert!(host.terminal_cwd(&install_terminal()).is_some());
}

#[test]
fn never_offers_nothing_and_a_refused_grant_is_explained() {
    let (host, mut plugin, _) = setup();
    host.set_setting("pkgGuard.installAfterFix", "\"never\"");
    command(
        &host,
        &mut plugin,
        actions::UPDATE_MINOR,
        Some(dependency()),
    );
    assert!(host.notifications_with_actions().is_empty());

    let host = MockHost::install().with_capabilities(&[
        "project.read",
        "editor.read",
        "editor.write",
        "storage",
        "events",
        "process:node",
    ]);
    host.set_project_root(Some("/project"));
    host.add_file(MANIFEST, TEXT);
    let mut plugin = PkgGuard::new(Fake(Requests::default()), ScanStore::open());
    command(&host, &mut plugin, INSTALL_COMMAND, None);
    let notice = host.notifications_with_actions().pop().unwrap();
    assert!(notice.notification.body.contains("`npm install`"));
    assert_eq!(notice.actions[0].label, "Grant");
}

#[test]
fn a_script_runs_with_the_scanned_package_manager() {
    let (host, mut plugin, _) = setup();
    let node = Node {
        kind: "script".into(),
        m: MANIFEST.into(),
        n: "build".into(),
        ..Default::default()
    };
    command(&host, &mut plugin, actions::RUN_SCRIPT, Some(node.key()));
    let key = format!("pkgguard-script:{}", hash("/project\nbuild"));
    assert_eq!(host.terminal_cwd(&key).as_deref(), Some(""));
}

#[test]
fn imports_of_a_vulnerable_package_are_warned_about_on_open() {
    let (host, mut plugin, requests) = setup();
    host.add_file(SOURCE, "import React from 'react';\n");
    plugin.handle_events(&[Event::FileOpened(SOURCE.into())], &host.invocation());
    assert_eq!(host.diagnostics()[SOURCE].len(), 1);
    let requests = requests.borrow();
    let sent = &requests.iter().find(|r| r.0 == "importFindings").unwrap().1;
    assert_eq!(sent["manifests"][0]["entries"][0]["name"], "react");

    drop(requests);
    host.set_setting("pkgGuard.importWarnings", "false");
    plugin.handle_events(&[Event::FileOpened(SOURCE.into())], &host.invocation());
    assert!(host.diagnostics().get(SOURCE).is_none_or(Vec::is_empty));
}

#[test]
fn the_changelog_of_a_version_opens_in_a_tab_and_the_row_commands_need_a_row() {
    let (host, mut plugin, requests) = setup();
    let mut node = Node::parse(&dependency()).unwrap();
    node.kind = "version".into();
    node.v = "1.2.0".into();
    command(
        &host,
        &mut plugin,
        actions::VERSION_CHANGELOG,
        Some(node.key()),
    );
    let sent = requests.borrow()[0].1.clone();
    assert_eq!(
        (&sent["from"], &sent["to"]),
        (&json!("1.0.0"), &json!("1.2.0"))
    );
    let told = command(&host, &mut plugin, actions::UPDATE_LATEST, None).unwrap();
    assert!(told.contains("Right-click"), "{told}");
}

fn save(host: &MockHost, plugin: &mut PkgGuard<Fake>) {
    host.add_file(MANIFEST, &host.editor_text());
    plugin.handle_events(&[Event::FileSaved(MANIFEST.into())], &host.invocation());
}

#[test]
fn an_explicit_install_needs_only_a_saved_file_after_a_fix_was_undone() {
    let (host, mut plugin, _) = setup();
    command(
        &host,
        &mut plugin,
        actions::UPDATE_MINOR,
        Some(dependency()),
    );
    // undone before it was ever saved: the record waits for a change that will not come
    host.open_editor(MANIFEST, "json", TEXT, &[]);
    assert_eq!(command(&host, &mut plugin, INSTALL_COMMAND, None), None);
    assert!(host.terminal_cwd(&install_terminal()).is_some());
}

#[test]
fn an_install_asked_for_while_one_runs_follows_it() {
    let (host, mut plugin, _) = setup();
    command(&host, &mut plugin, INSTALL_COMMAND, None);
    command(&host, &mut plugin, INSTALL_COMMAND, None);
    let told = host.notifications();
    assert!(told.iter().any(|n| n.body.contains("still running")));
    let exited = host.finish_terminal(&install_terminal()).unwrap();
    plugin.handle_events(&[exited], &host.invocation());
    assert!(host.terminal_cwd(&install_terminal()).is_some(), "again");
    let exited = host.finish_terminal(&install_terminal()).unwrap();
    plugin.handle_events(&[exited], &host.invocation());
    assert_eq!(host.terminal_cwd(&install_terminal()), None, "only once");
}

#[test]
fn a_later_fix_in_the_same_folder_keeps_the_files_an_earlier_one_waits_for() {
    const MEMBER: &str = "/project/a/package.json";
    let (host, mut plugin, _) = setup();
    host.set_setting("pkgGuard.installAfterFix", "\"auto\"");
    command(
        &host,
        &mut plugin,
        actions::UPDATE_MINOR,
        Some(dependency()),
    );
    let key = format!("install:{}", hash("/project"));
    let mut record: Value = serde_json::from_str(&host.storage()[&key]).unwrap();
    record["files"] = json!([[MEMBER, "before"]]);
    host.add_file(MEMBER, TEXT);
    openidea_plugin::host::storage::set(&key, &record.to_string()).unwrap();
    host.open_editor(MANIFEST, "json", TEXT, &[]);
    command(
        &host,
        &mut plugin,
        actions::UPDATE_MINOR,
        Some(dependency()),
    );
    let record: Value = serde_json::from_str(&host.storage()[&key]).unwrap();
    assert_eq!(record["files"].as_array().unwrap().len(), 2, "{record}");
    save(&host, &mut plugin);
}

#[test]
fn a_script_name_a_shell_would_read_is_refused() {
    let (host, mut plugin, _) = setup();
    for name in ["a&calc", "a b", "-x", "a;b", "%PATH%"] {
        let node = Node {
            kind: "script".into(),
            m: MANIFEST.into(),
            n: name.into(),
            ..Default::default()
        };
        let refused =
            plugin.run_command(actions::RUN_SCRIPT, &host.invocation(), Some(&node.key()));
        assert!(refused.is_err(), "{name}");
    }
    assert!(host.terminals().is_empty());
}

#[test]
fn the_toolbar_still_acts_on_the_selected_manifest_after_a_reclaim() {
    const MEMBER: &str = "/project/a/package.json";
    let (host, mut plugin, _) = setup();
    host.add_file(MEMBER, TEXT);
    let row = Node {
        kind: "project".into(),
        m: MEMBER.into(),
        ..Default::default()
    };
    plugin
        .handle(VIEW_ID, ViewEvent::Select(row.key()), &host.invocation())
        .unwrap();
    let mut woken = PkgGuard::new(Fake(Requests::default()), ScanStore::open());
    woken
        .handle(
            VIEW_ID,
            ViewEvent::Button("install".into()),
            &host.invocation(),
        )
        .unwrap();
    let key = format!("pkgguard-install:{}", hash("/project/a"));
    assert_eq!(host.terminal_cwd(&key).as_deref(), Some("a"));
}

#[test]
fn every_command_is_declared_in_the_manifest() {
    let manifest = include_str!("../plugin.toml");
    for id in ALL {
        assert!(manifest.contains(&format!("id = \"{id}\"")), "{id}");
    }
    for line in manifest.lines() {
        if let Some(id) = line.strip_prefix("command = \"") {
            let id = id.trim_end_matches('"');
            assert!(manifest.contains(&format!("id = \"{id}\"")), "{id}");
        }
    }
}
