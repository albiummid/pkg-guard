//! Installs and scripts: the package manager runs in a terminal of the IDE, where the user sees it.
//!
//! An install reads the manifest from disk, and a plugin cannot save a document. So an install after a fix waits
//! until the edited `package.json` is saved: it is remembered in storage ([`Pending`], it outlives a reclaim) and
//! started by the save event. When a terminal of an install ends, the project is scanned again, so the installed
//! versions follow the new lockfile. An install asked for while one still runs in that folder stays pending and
//! runs when it ends.

use crate::scan::{Backend, PkgGuard, Wanted, want};
use crate::sidecar;
use crate::store::{hash, hash_bytes};
use crate::view::Node;
use crate::{paths, settings};
use openidea_plugin::host::{Command, Project};
use openidea_plugin::{Error, NotificationAction, NotificationLevel, host};
use serde::{Deserialize, Serialize};

pub const INSTALL_COMMAND: &str = "pkgguard.install";
pub const GRANT_COMMAND: &str = "pkgguard.grant-permissions";
const PENDING_PREFIX: &str = "install:";
const TERMINAL_PREFIX: &str = "pkgguard-install:";
/// The id of the terminal an install was started in, per terminal key, until it exits.
const RUNNING_PREFIX: &str = "running:";
/// A waiting install nobody saved for this long is forgotten.
const PENDING_SECS: u64 = 3600;
const MANAGERS: [&str; 4] = ["npm", "yarn", "pnpm", "bun"];

/// A manifest a fix wrote, and the hash of what was on disk before (`None`: nothing has to change on disk).
pub(crate) type Written = (String, Option<String>);

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Pending {
    manifest: String,
    dir: String,
    pm: String,
    files: Vec<Written>,
    /// Starts by itself once the files are saved (`installAfterFix` = auto, or the user already said yes).
    auto: bool,
    at: u64,
    /// Asked for while an install ran in `dir`: run again when that one ends.
    #[serde(default)]
    rerun: bool,
}

fn normalized(bytes: &[u8]) -> String {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    let kept: Vec<u8> = bytes.iter().copied().filter(|b| *b != b'\r').collect();
    hash_bytes(&kept)
}

/// What is on disk at `path` (not the editor's unsaved text).
pub(crate) fn disk_hash(project: &Project, path: &str) -> Option<String> {
    project.read_bytes(path).ok().map(|b| normalized(&b))
}

/// The editor's text is what is on disk.
fn is_saved(project: &Project, path: &str, disk: &str) -> bool {
    project
        .read_file(path)
        .is_ok_and(|text| normalized(text.as_bytes()) == disk)
}

/// Saved, and (when a fix is waiting) no longer what it was before the fix.
fn is_ready(project: &Project, (path, before): &Written) -> bool {
    disk_hash(project, path)
        .is_some_and(|disk| before.as_ref() != Some(&disk) && is_saved(project, path, &disk))
}

/// The fix of this record was undone (or the file is gone): nothing is waiting to be saved.
fn is_dropped(project: &Project, (path, before): &Written) -> bool {
    disk_hash(project, path)
        .is_none_or(|disk| before.as_ref() == Some(&disk) && is_saved(project, path, &disk))
}

fn pending_key(dir: &str) -> String {
    format!("{PENDING_PREFIX}{}", hash(&paths::key(dir)))
}

fn store_pending(pending: &Pending) {
    if let Ok(data) = serde_json::to_string(pending) {
        let _ = host::storage::set(&pending_key(&pending.dir), &data);
    }
}

fn load_pending(key: &str) -> Option<Pending> {
    serde_json::from_str(&host::storage::get(key).ok()??).ok()
}

fn parent(path: &str) -> String {
    path.rfind(['/', '\\'])
        .map_or_else(|| path.to_owned(), |at| path[..at].to_owned())
}

/// A terminal cannot start above the opened project: the command to run there instead.
fn above_project(project: &Project, dir: &str, pm: &str) -> Option<String> {
    let root = project.root().ok()?;
    (!paths::is_within(dir, &root)).then(|| {
        format!("Pkg Guard cannot open a terminal above the opened project. Run `{pm} install` in {dir}.")
    })
}

/// `dir` as a terminal's working directory: relative to the project root, `""` for the root itself.
fn terminal_dir(dir: &str, root: &str) -> String {
    if paths::key(dir) == paths::key(root) {
        String::new()
    } else {
        paths::relative(dir, root)
    }
}

/// Runs `pm args` in `dir` in a terminal and returns its id. A refusal is explained, with the command to run by
/// hand (`None`).
pub(crate) fn run_in_terminal(
    project: &Project,
    key: &str,
    title: &str,
    dir: &str,
    pm: &str,
    args: &[&str],
) -> Result<Option<String>, Error> {
    if !MANAGERS.contains(&pm) {
        return Err(Error::Invalid(format!("unknown package manager {pm}")));
    }
    let root = project.root()?;
    let by_hand = format!("Run `{pm} {}` in {dir}.", args.join(" "));
    let mut command = Command::new(pm);
    for arg in args {
        command = command.arg(arg);
    }
    // the host takes titles of at most 256 characters
    let title: String = title.chars().take(128).collect();
    let started = host::open_terminal_session_in(key, &title, &command, &terminal_dir(dir, &root));
    let error = match started {
        Ok(id) => return Ok(Some(id)),
        Err(error) => error,
    };
    match &error {
        Error::Cancelled => return Err(Error::Cancelled),
        Error::Denied(why) if sidecar::is_untrusted_message(why) => host::notify(
            NotificationLevel::Warning,
            "Pkg Guard",
            &format!("Trust this project to run {pm}. {by_hand}"),
        ),
        Error::Denied(_) => {
            let grant = NotificationAction::new("Grant", GRANT_COMMAND);
            host::notify_with_actions(
                NotificationLevel::Warning,
                "Pkg Guard",
                &format!("Pkg Guard may not run {pm}. {by_hand}"),
                &[grant],
            )?;
        }
        other => host::notify(
            NotificationLevel::Error,
            "Pkg Guard",
            &format!("Could not start {pm}: {other}. {by_hand}"),
        ),
    }
    Ok(None)
}

impl<B: Backend + 'static> PkgGuard<B> {
    /// The package manager and the folder it installs in, as the scan of `manifest` reported them.
    pub(crate) fn package_manager(&mut self, manifest: &str) -> Option<(String, String)> {
        let (_, result) = self.store.cached(manifest)?;
        let dir = result.pm.root.clone().filter(|r| !r.is_empty());
        Some((
            result.pm.name.clone(),
            dir.unwrap_or_else(|| parent(manifest)),
        ))
    }

    /// `installAfterFix` once a fix wrote `files`. `interactive`: a command or view action of a window, which
    /// may open a terminal; a code action may not.
    pub(crate) fn after_fix(&mut self, manifest: &str, files: Vec<Written>, interactive: bool) {
        let mode = settings::install_after_fix();
        if mode == "never" || files.is_empty() {
            return;
        }
        let Some((pm, dir)) = self.package_manager(manifest) else {
            return;
        };
        let auto = mode == "auto";
        let project = host::project_of(manifest);
        if let Some(message) = project.as_ref().and_then(|p| above_project(p, &dir, &pm)) {
            host::notify(
                NotificationLevel::Info,
                "Pkg Guard",
                &format!("package.json updated: save it first. {message}"),
            );
            return;
        }
        let mut pending = Pending {
            manifest: manifest.to_owned(),
            dir,
            pm,
            files,
            auto,
            at: self.store.now(),
            rerun: false,
        };
        // One record per folder: keep what an earlier fix still waits for.
        if let (Some(project), Some(earlier)) = (&project, self.fresh_pending(&pending.dir)) {
            for file in earlier.files {
                let replaced = pending
                    .files
                    .iter()
                    .any(|(path, _)| paths::key(path) == paths::key(&file.0));
                if !replaced && !is_dropped(project, &file) {
                    pending.files.push(file);
                }
            }
            pending.auto |= earlier.auto;
            pending.rerun = earlier.rerun;
        }
        store_pending(&pending);
        let pm = &pending.pm;
        if auto {
            if interactive
                && let Some(project) = project
                && pending.files.iter().all(|f| is_ready(&project, f))
            {
                self.start_pending(&project, &pending);
                return;
            }
            host::notify(
                NotificationLevel::Info,
                "Pkg Guard",
                &format!(
                    "package.json updated. Save it and Pkg Guard runs {pm} install; until then the lockfile keeps the old versions."
                ),
            );
        } else {
            let run = NotificationAction::new(format!("Run {pm} install"), INSTALL_COMMAND)
                .argument(Node::project(manifest).key());
            if let Err(error) = host::notify_with_actions(
                NotificationLevel::Info,
                "Pkg Guard",
                &format!(
                    "package.json updated. Save it and run {pm} install to update node_modules and the lockfile."
                ),
                &[run],
            ) {
                host::log(
                    openidea_plugin::LogLevel::Warn,
                    &format!("could not offer the install: {error}"),
                );
            }
        }
    }

    /// The record of `dir` unless it expired.
    fn fresh_pending(&self, dir: &str) -> Option<Pending> {
        let now = self.store.now();
        load_pending(&pending_key(dir)).filter(|p| now.saturating_sub(p.at) <= PENDING_SECS)
    }

    fn start_pending(&mut self, project: &Project, pending: &Pending) {
        let _ = host::storage::delete(&pending_key(&pending.dir));
        let title = format!("{} install", pending.pm);
        let key = format!("{TERMINAL_PREFIX}{}", hash(&paths::key(&pending.dir)));
        let running = format!("{RUNNING_PREFIX}{key}");
        match run_in_terminal(
            project,
            &key,
            &title,
            &pending.dir,
            &pending.pm,
            &["install"],
        ) {
            // The host focused the terminal of an install that still runs: it may have read the old manifest.
            Ok(Some(id)) if host::storage::get(&running).ok().flatten() == Some(id.clone()) => {
                let mut again = pending.clone();
                again.rerun = true;
                again.at = self.store.now();
                store_pending(&again);
                host::notify(
                    NotificationLevel::Info,
                    "Pkg Guard",
                    &format!(
                        "{} install is still running; Pkg Guard runs it again when it ends.",
                        pending.pm
                    ),
                );
            }
            Ok(Some(id)) => {
                let _ = host::storage::set(&running, &id);
            }
            Ok(None) | Err(Error::Cancelled) => {}
            Err(error) => host::notify(
                NotificationLevel::Error,
                "Pkg Guard",
                &format!("Install failed to start: {error}"),
            ),
        }
    }

    /// "Install all dependencies" of `manifest`, also what the notification's button runs.
    pub(crate) fn install(
        &mut self,
        project: &Project,
        manifest: &str,
    ) -> Result<Option<String>, Error> {
        let root = project.root()?;
        if self.package_manager(manifest).is_none() {
            self.current(&root, manifest)?;
        }
        let (pm, dir) = self
            .package_manager(manifest)
            .ok_or_else(|| Error::Failed(format!("Pkg Guard could not scan {manifest}.")))?;
        if let Some(message) = above_project(project, &dir, &pm) {
            return Ok(Some(message));
        }
        let mut files = self.fresh_pending(&dir).map_or_else(Vec::new, |p| p.files);
        files.retain(|(path, _)| {
            paths::key(path) != paths::key(manifest) && disk_hash(project, path).is_some()
        });
        files.push((manifest.to_owned(), None));
        // Asked for by the user: nothing has to differ from before a fix, it only has to be saved.
        for file in &mut files {
            file.1 = None;
        }
        let pending = Pending {
            manifest: manifest.to_owned(),
            dir,
            pm,
            files,
            auto: true,
            at: self.store.now(),
            rerun: false,
        };
        if !pending.files.iter().all(|f| is_ready(project, f)) {
            store_pending(&pending);
            return Ok(Some(format!(
                "Save package.json first; {} install starts when you do.",
                pending.pm
            )));
        }
        self.start_pending(project, &pending);
        Ok(None)
    }

    /// A manifest was saved or changed on disk: a waiting install of it may start.
    pub(crate) fn resume_installs(&mut self, changed: &[String]) {
        if changed.is_empty() {
            return;
        }
        let now = self.store.now();
        for key in host::storage::keys(PENDING_PREFIX).unwrap_or_default() {
            let Some(pending) = load_pending(&key) else {
                let _ = host::storage::delete(&key);
                continue;
            };
            if now.saturating_sub(pending.at) > PENDING_SECS {
                let _ = host::storage::delete(&key);
                continue;
            }
            let touched = pending
                .files
                .iter()
                .any(|(f, _)| changed.iter().any(|c| paths::key(c) == paths::key(f)));
            if !pending.auto || !touched {
                continue;
            }
            if let Some(project) = host::project_of(&pending.manifest)
                && pending.files.iter().all(|f| is_ready(&project, f))
            {
                self.start_pending(&project, &pending);
            }
        }
    }

    /// An install's terminal ended: the lockfile is new, so scan the project's manifests again, and run the
    /// install that was asked for meanwhile.
    pub(crate) fn terminal_exited(&mut self, data: &str, root: &str, wanted: &mut Wanted) {
        let Ok(exit) = serde_json::from_str::<serde_json::Value>(data) else {
            return;
        };
        let Some(key) = exit["key"]
            .as_str()
            .filter(|k| k.starts_with(TERMINAL_PREFIX))
        else {
            return;
        };
        let _ = host::storage::delete(&format!("{RUNNING_PREFIX}{key}"));
        for path in self.store.known_paths(root) {
            want(wanted, &path, true);
        }
        let dir_hash = &key[TERMINAL_PREFIX.len()..];
        let waiting = format!("{PENDING_PREFIX}{dir_hash}");
        let Some(mut pending) = load_pending(&waiting).filter(|p| p.rerun) else {
            return;
        };
        pending.rerun = false;
        store_pending(&pending);
        // Closed by the user: they stopped it, so nothing starts by itself.
        if exit["closed"].as_bool() == Some(true) {
            return;
        }
        if let Some(project) = host::project_of(&pending.manifest)
            && pending.files.iter().all(|f| is_ready(&project, f))
        {
            self.start_pending(&project, &pending);
        }
    }

    /// Runs `<pm> run <script>` of `manifest` in a terminal.
    pub(crate) fn run_script(
        &mut self,
        project: &Project,
        manifest: &str,
        script: &str,
    ) -> Result<(), Error> {
        if !is_safe_script(script) {
            return Err(Error::Invalid(format!(
                "The script name \"{script}\" has characters Pkg Guard does not pass to a shell. Run it from a terminal."
            )));
        }
        let root = project.root()?;
        if self.package_manager(manifest).is_none() {
            self.current(&root, manifest)?;
        }
        let (pm, _) = self
            .package_manager(manifest)
            .ok_or_else(|| Error::Failed(format!("Pkg Guard could not scan {manifest}.")))?;
        let dir = parent(manifest);
        let key = format!(
            "pkgguard-script:{}",
            hash(&format!("{}\n{script}", paths::key(&dir)))
        );
        let folder = dir.rsplit(['/', '\\']).next().unwrap_or("project");
        run_in_terminal(
            project,
            &key,
            &format!("{script} · {folder}"),
            &dir,
            &pm,
            &["run", script],
        )
        .map(|_| ())
    }
}

/// The name comes from package.json and npm on Windows is a `.cmd` shim run by `cmd.exe`, so only plain
/// characters pass (`Edits.kt`'s `SAFE_SCRIPT`). A leading `-` would be read as an option.
fn is_safe_script(script: &str) -> bool {
    !script.is_empty()
        && !script.starts_with('-')
        && script
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ":._@/+-".contains(c))
}

/// The project's own manifest: what a command without a row or an editor is about.
pub(crate) fn root_manifest(root: &str) -> String {
    sidecar::join(root, "package.json")
}
