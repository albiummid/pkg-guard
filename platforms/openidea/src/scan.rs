//! The plugin itself: when a manifest is scanned, and what happens with the result.
//!
//! Providers never call the sidecar (their budget is 50 ms), so everything the user sees is *published* from
//! here: Problems with `publish_diagnostics`, end-of-line text with `set_decorations`, the window's status bar item.
//! The host keeps all three across an idle reclaim; the scan results are also kept in storage (see `store.rs`)
//! and published again on activation.
//!
//! Scheduling follows `ScanCoordinator.kt` as far as a synchronous, single-threaded instance allows:
//!
//! - One scan per manifest per batch (a manifest named by several events is scanned once, forced if any
//!   of them forces).
//! - Asking again for text that was just scanned returns the stored result, unless forced (the Rescan commands,
//!   a changed lockfile or policy file). A stored result is also only good for the same lockfile(s), policy file
//!   and settings, and for `refreshIntervalHours`.
//! - A result is published only for the text it was computed from: if the manifest changed while the scan
//!   ran, the result is dropped and the event that announces the new text scans again. An older result never
//!   replaces a newer one.
//! - The user is told about a failure once per project; after the next success the next failure is told again.
//!
//! While nothing happens, `refreshIntervalHours` (and the next Suppression expiry) is honoured with a
//! `host::schedule` timer per project. It is set only from a call that has a window, since a timer set without
//! one fires without a project, where no process can be started. So the limit is: the timer belongs to the window
//! that set it last and ends when that window closes, and a window has none until its first event or command.
//!
//! Projects stay apart: every call is made for the invoking window's project. Settings are read there (project
//! over global), a sidecar is started with that project (so the host's trust check applies to it) and used only for
//! that project's manifests, and the status item, failure state and Restricted Mode notice are per project root.

use crate::actions;
use crate::fixes::{FIX_VULNERABILITIES_COMMAND, REMOVE_SUPPRESSION_COMMAND, follow_up_id};
use crate::imports;
use crate::paths;
use crate::present::{self, Counts};
use crate::protocol::ScanResponse;
use crate::settings;
use crate::sidecar::{self, ChildTransport, FailureKind, Pool, Progress, SidecarError};
use crate::store::{ScanStore, Stamp, hash};
use crate::suppressions;
use crate::view::{VIEW_ID, ViewState, view_timer_id};
use openidea_plugin::host::Project;
use openidea_plugin::{
    Context, Error, Event, EventKind, Invocation, NotificationLevel, Plugin, StatusItem, host,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

/// Scans every package.json of the project, ignoring stored results.
pub const RESCAN_COMMAND: &str = "pkgguard.rescan-project";
/// `clearCache` on the sidecar, then the same scan. What the status bar item runs.
pub const REFRESH_COMMAND: &str = "pkgguard.refresh";
pub const STATUS_ID: &str = "pkgguard.status";
pub const RESTRICTED_NOTICE: &str = "Trust this project to scan dependencies.";

const LOCKFILES: [&str; 6] = [
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lock",
    "bun.lockb",
];
const POLICY_FILE: &str = "pkg-guard.json";
/// More than this many results are not restored on activation.
const RESTORE_LIMIT: usize = 100;
/// Activation has 5 s: parsing stored results and reading manifests stops after this long.
const RESTORE_BUDGET: Duration = Duration::from_millis(2000);
/// A batch of more than this many manifests opens its task before the first one, since checking them against the
/// store (a manifest and lockfile read each) can take longer than a call's 5 s even when nothing is scanned.
const EARLY_TASK_AT: usize = 3;
/// A lockfile up to this size is hashed by content; a bigger one is stamped by size and modification time.
const HASH_CONTENT_LIMIT: u64 = 1 << 20;
const FIND_LIMIT: u32 = 500;
/// The longest a timer can be set for; a longer interval is reached by setting it again.
const MAX_TIMER_SECS: u64 = 24 * 3600;
/// How soon results found overdue (but not scanned by the call that noticed) are looked at.
const OVERDUE_RETRY_SECS: u64 = 60;

/// Something that can scan a manifest. Production is the Node sidecars; tests script one.
pub trait Backend {
    /// Scans `text` of `path`, a manifest of the project at `root`, with `settings` (no trust fields: the
    /// backend adds what the host's trust check allowed).
    fn scan(
        &mut self,
        root: &str,
        path: &str,
        text: &str,
        settings: Value,
        progress: &dyn Progress,
    ) -> Result<ScanResponse, SidecarError>;
    /// Empties the scanner's caches of the project at `root` (only that project's: another window's sidecar is
    /// none of this call's business).
    fn clear_cache(&mut self, root: &str, progress: &dyn Progress) -> Result<(), SidecarError>;
    /// Any other sidecar method, for the project at `root`. The backend adds `trusted` to the params.
    fn request(
        &mut self,
        _root: &str,
        method: &str,
        _params: Value,
        _progress: &dyn Progress,
    ) -> Result<Value, SidecarError> {
        Err(SidecarError::new(
            FailureKind::Request,
            format!("{method} is not supported by this backend"),
        ))
    }
    /// The project at `root` was closed: whatever runs for it can go.
    fn project_closed(&mut self, _root: &str) {}
}

pub struct ProductionBackend {
    pool: Pool<ChildTransport>,
}

impl Default for ProductionBackend {
    fn default() -> Self {
        // `assets/server.js` is copied there by the build (`pnpm cli openidea build`); it is never committed.
        Self {
            pool: Pool::new(Box::new(|root| {
                sidecar::production(
                    root,
                    env!("CARGO_PKG_VERSION"),
                    include_str!("../assets/server.js"),
                )
            })),
        }
    }
}

impl Backend for ProductionBackend {
    fn scan(
        &mut self,
        root: &str,
        path: &str,
        text: &str,
        settings: Value,
        progress: &dyn Progress,
    ) -> Result<ScanResponse, SidecarError> {
        // This root's own child: a path is never scanned through the sidecar of another project.
        let sidecar = self.pool.sidecar(root);
        let params = |trusted: bool| json!({"text": text, "pkgFile": path, "settings": settings::with_trust(settings.clone(), trusted)});
        let value = sidecar.call_with("scan", &params, progress)?;
        serde_json::from_value(value).map_err(|e| {
            SidecarError::new(
                FailureKind::Request,
                format!("The Pkg Guard scanner returned a scan this plugin cannot read: {e}"),
            )
        })
    }

    fn clear_cache(&mut self, root: &str, progress: &dyn Progress) -> Result<(), SidecarError> {
        // A sidecar that is not running has empty caches already (the platform kills it when idle).
        self.pool.with_running(root, |sidecar| {
            sidecar.call("clearCache", json!({}), progress).map(|_| ())
        })
    }

    fn request(
        &mut self,
        root: &str,
        method: &str,
        params: Value,
        progress: &dyn Progress,
    ) -> Result<Value, SidecarError> {
        let with_trust = |trusted: bool| {
            let mut params = params.clone();
            params["trusted"] = json!(trusted);
            params
        };
        self.pool
            .sidecar(root)
            .call_with(method, &with_trust, progress)
    }

    fn project_closed(&mut self, root: &str) {
        self.pool.discard(root);
    }
}

/// A manifest a batch wants, as the host spelled it, and whether it must not be answered from the store.
#[derive(Clone, Debug)]
pub(crate) struct Want {
    pub(crate) path: String,
    force: bool,
}

/// Which manifests a batch wants, by path key.
pub(crate) type Wanted = BTreeMap<String, Want>;

pub(crate) fn want(wanted: &mut Wanted, path: &str, force: bool) {
    let entry = wanted.entry(paths::key(path)).or_insert(Want {
        path: path.to_owned(),
        force: false,
    });
    entry.path = path.to_owned();
    entry.force |= force;
}

pub struct PkgGuard<B: Backend = ProductionBackend> {
    pub(crate) backend: B,
    pub(crate) store: ScanStore,
    /// Project roots (path keys) that refused a process in this instance. Events skip them (no process, no
    /// Problems); the Rescan commands try again, since the user may have trusted the project in the meantime.
    pub(crate) untrusted: BTreeSet<String>,
    /// The last failure per project root, shown by that window's status item until a scan succeeds there.
    pub(crate) failures: BTreeMap<String, String>,
    failure_notified: BTreeSet<String>,
    /// Roots told about Restricted Mode in this instance. Memory only: kept in storage the notice would never be
    /// shown again, and a user who opens the project in a later session would get no scan and no explanation.
    restricted_noticed: BTreeSet<String>,
    /// Manifests restored on activation (windowless, so nothing could be checked or scanned then). The next call
    /// of their window checks each against its stamp and scans the ones that no longer match.
    pending: BTreeMap<String, String>,
    pub(crate) view: ViewState,
}

impl<B: Backend + Default> Default for PkgGuard<B> {
    fn default() -> Self {
        Self::new(B::default(), ScanStore::open())
    }
}

impl<B: Backend> PkgGuard<B> {
    pub fn new(backend: B, store: ScanStore) -> Self {
        Self {
            backend,
            store,
            untrusted: BTreeSet::new(),
            failures: BTreeMap::new(),
            failure_notified: BTreeSet::new(),
            restricted_noticed: BTreeSet::new(),
            pending: BTreeMap::new(),
            view: ViewState::default(),
        }
    }

    // -- scanning ---------------------------------------------------------------------------------

    /// Scans (or answers from the store) every wanted manifest of the invoking window's project inside one task,
    /// so the whole batch has the task's budget instead of the 5 s of an event, and the user can cancel it.
    /// A manifest of another project is left to that project's own window.
    ///
    /// `explicit` is a user command: it retries projects that refused to run processes.
    pub(crate) fn scan_manifests(&mut self, wanted: &Wanted, explicit: bool) -> Result<(), Error> {
        if wanted.is_empty() {
            return Ok(());
        }
        let invoking_root = host::invoking_project().and_then(|p| p.root().ok());
        // Read in this call, so these are the invoking window's settings (project over global).
        let base_settings = settings::read();
        let max_age = settings::refresh_interval_secs();
        let title = match wanted.values().next().filter(|_| wanted.len() == 1) {
            Some(want) => format!("Pkg Guard: scanning {}", folder_name(&want.path)),
            None => format!("Pkg Guard: scanning {} manifests", wanted.len()),
        };
        // Many manifests: the task opens before the first, so the whole batch has 60 s and not the call's 5.
        let mut task = (wanted.len() > EARLY_TASK_AT).then(|| host::begin_task(&title, true));
        let mut outcome = Ok(());
        let mut roots = BTreeSet::new();
        // Per batch: a lockfile is hashed once however many manifests it belongs to, a project's grants are probed
        // once, and the scanner's caches are cleared at most once per project.
        let mut inputs = InputsMemo::default();
        let mut effective: BTreeMap<String, (Value, String)> = BTreeMap::new();
        let mut retried = BTreeSet::new();
        let mut cleared = BTreeSet::new();
        for (index, want) in wanted.values().enumerate() {
            let path = want.path.as_str();
            let Some(project) = host::project_of(path) else {
                continue;
            };
            let root = project.root().unwrap_or_default();
            let root_key = paths::key(&root);
            if invoking_root
                .as_ref()
                .is_some_and(|invoking| paths::key(invoking) != root_key)
            {
                continue;
            }
            roots.insert(root.clone());
            // An explicit rescan tries a refusing project again, once per batch and not once per manifest.
            if explicit && retried.insert(root_key.clone()) {
                self.untrusted.remove(&root_key);
            } else if self.untrusted.contains(&root_key) {
                continue;
            }
            let text = match project.read_file(path) {
                Ok(text) => text,
                Err(Error::NotFound(_)) => {
                    self.forget(path);
                    continue;
                }
                Err(error) => {
                    host::log(
                        openidea_plugin::LogLevel::Warn,
                        &format!("could not read {path}: {error}"),
                    );
                    continue;
                }
            };
            let (settings, settings_key) = effective
                .entry(root_key.clone())
                .or_insert_with(|| {
                    let settings = suppressions::merge(base_settings.clone(), &root);
                    let settings = with_confirmed_audit(settings, &project);
                    // A lapsed Suppression changes what a scan shows without changing what it is sent.
                    let key = format!(
                        "{settings}{}",
                        suppressions::lapsed(&settings, self.store.now())
                    );
                    (settings, key)
                })
                .clone();
            let stamp = Stamp::new(&text, &settings_key, &inputs.hash(&project, path, &root));
            if !want.force
                && let Some(stored) = self.store.get(path, &stamp, max_age)
            {
                self.publish(path, &text, &stored);
                if let Some(task) = &task {
                    task.report(
                        index as u32,
                        Some(wanted.len() as u32),
                        Some(&format!("Checking {}", folder_name(path))),
                    );
                }
                continue;
            }
            let task = task.get_or_insert_with(|| host::begin_task(&title, true));
            task.report(
                index as u32,
                Some(wanted.len() as u32),
                Some(&format!("Scanning {}", folder_name(path))),
            );
            // A result that expired is rescanned because new advisories may exist: the scanner's own caches
            // (advisories, registry answers) must not answer from before.
            if !want.force
                && self.store.is_expired(path, max_age)
                && cleared.insert(root_key.clone())
            {
                match self.backend.clear_cache(&root, &*task) {
                    Ok(()) => {}
                    Err(error) if error.kind == FailureKind::Cancelled => {
                        outcome = Err(Error::Cancelled);
                        break;
                    }
                    Err(error) => host::log(
                        openidea_plugin::LogLevel::Warn,
                        &format!("could not clear the scanner's caches: {}", error.message),
                    ),
                }
            }
            self.set_scanning_status();
            match self
                .backend
                .scan(&root, path, &text, settings.clone(), &*task)
            {
                Ok(result) => {
                    // The manifest may have been edited while the scan ran; its result then describes text that is
                    // gone, at line numbers that no longer fit. The save that changed it scans again.
                    if project.read_file(path).ok().as_deref() != Some(text.as_str()) {
                        continue;
                    }
                    self.store.put(path, &root, stamp, result.clone());
                    self.publish(path, &text, &result);
                    self.succeeded(&root);
                }
                Err(error) => match error.kind {
                    FailureKind::Cancelled => {
                        outcome = Err(Error::Cancelled);
                        break;
                    }
                    FailureKind::Untrusted => self.restricted(&root, path),
                    // This manifest is the problem (it does not parse, say): the others may be fine. What the
                    // editor shows for it was computed from older text, so it goes.
                    FailureKind::Request => {
                        self.drop_entry(path);
                        self.failed(&root, &format!("{}: {}", folder_name(path), error.message));
                    }
                    // Nothing will scan until something outside the plugin changes; do not repeat the error per manifest.
                    FailureKind::Denied | FailureKind::Unavailable => {
                        self.failed(&root, &error.message);
                        break;
                    }
                },
            }
        }
        for root in roots {
            self.update_status(&root);
        }
        outcome
    }

    /// A project was closed: its scanner child goes, and so does what is remembered per project in memory (the
    /// stored results stay, for when it is opened again).
    fn forget_project(&mut self, root: &str) {
        let key = paths::key(root);
        self.backend.project_closed(root);
        host::cancel_schedule(&refresh_timer_id(root));
        self.untrusted.remove(&key);
        self.failures.remove(&key);
        self.failure_notified.remove(&key);
        self.restricted_noticed.remove(&key);
        self.pending.retain(|_, path| !paths::is_within(path, root));
        self.view.forget(root);
        host::cancel_schedule(&view_timer_id(root));
    }

    fn succeeded(&mut self, root: &str) {
        let key = paths::key(root);
        self.failures.remove(&key);
        self.failure_notified.remove(&key);
        self.restricted_noticed.remove(&key);
    }

    fn failed(&mut self, root: &str, message: &str) {
        let key = paths::key(root);
        self.failures.insert(key.clone(), message.to_owned());
        if self.failure_notified.insert(key) {
            host::notify(
                NotificationLevel::Error,
                "Pkg Guard",
                &format!("Scan failed: {message}"),
            );
        }
    }

    /// Restricted Mode: no processes, so no scan. Say so once per project and instance, and show nothing else.
    fn restricted(&mut self, root: &str, path: &str) {
        let key = paths::key(root);
        self.untrusted.insert(key.clone());
        self.drop_entry(path);
        if self.restricted_noticed.insert(key) {
            host::notify(NotificationLevel::Warning, "Pkg Guard", RESTRICTED_NOTICE);
        }
    }

    /// Drops what is known about a manifest, and what the host shows for it.
    fn drop_entry(&mut self, path: &str) {
        self.store.remove(path);
        self.pending.remove(&paths::key(path));
        self.clear_presentation(path);
    }

    /// Drops what is known about a manifest that is gone.
    fn forget(&mut self, path: &str) {
        self.drop_entry(path);
    }

    // -- the timed refresh ------------------------------------------------------------------------

    /// Sets (or cancels) the timer that wakes the plugin when a stored result of `root` expires or a
    /// Suppression lapses. Only to be called from a command or event of a window. `tried` says this call was
    /// the timer's own scan: what is still overdue then failed, and waits a whole interval.
    fn arm_refresh(&self, root: &str, tried: bool) {
        let id = refresh_timer_id(root);
        let interval = settings::refresh_interval_secs();
        let scanned = self.store.scan_times(root);
        let mut delays = Vec::new();
        if !scanned.is_empty() && !self.untrusted.contains(&paths::key(root)) {
            let now = self.store.now();
            if let Some(interval) = interval {
                for at in scanned {
                    let due = at.saturating_add(interval + 1);
                    delays.push(if due > now {
                        due - now
                    } else if tried {
                        interval
                    } else {
                        OVERDUE_RETRY_SECS
                    });
                }
            }
            let settings = suppressions::merge(settings::read(), root);
            delays.extend(suppressions::next_expiry(&settings, now).map(|at| at - now));
        }
        match delays.into_iter().min() {
            Some(secs) => {
                let ms = secs.clamp(1, MAX_TIMER_SECS) * 1000;
                if let Err(error) = host::schedule(&id, ms as u32) {
                    host::log(
                        openidea_plugin::LogLevel::Warn,
                        &format!("could not schedule the refresh: {error}"),
                    );
                }
            }
            None => host::cancel_schedule(&id),
        }
    }

    // -- presentation -----------------------------------------------------------------------------

    fn publish(&self, path: &str, text: &str, result: &ScanResponse) {
        let _ = host::publish_diagnostics(path, &present::diagnostics_for(result, text));
        let _ = host::set_decorations(
            path,
            present::DECORATION_SET,
            &present::decorations_for(result, text),
        );
    }

    fn clear_presentation(&self, path: &str) {
        let _ = host::publish_diagnostics(path, &[]);
        let _ = host::set_decorations(path, present::DECORATION_SET, &[]);
    }

    /// The status item is the invoking window's (`set_window_status_item`), so two windows never overwrite each other.
    fn set_scanning_status(&self) {
        let _ = host::set_window_status_item(
            STATUS_ID,
            &StatusItem {
                text: "Pkg Guard: scanning…".into(),
                tooltip: Some("Pkg Guard is scanning dependencies".into()),
                command: Some(REFRESH_COMMAND.into()),
            },
        );
    }

    /// Counts over the scanned manifests of `root`; blank (removed) until one has been scanned, as in JetBrains,
    /// which counts per project too.
    fn update_status(&self, root: &str) {
        host::refresh_view(VIEW_ID);
        let item = if let Some(message) = self.failures.get(&paths::key(root)) {
            Some(StatusItem {
                text: "Pkg Guard: scan failed".into(),
                tooltip: Some(format!("{message} — click to try again")),
                command: Some(REFRESH_COMMAND.into()),
            })
        } else {
            Counts::of(self.store.results_in(root)).map(|counts| StatusItem {
                text: counts.text(),
                tooltip: Some(counts.tooltip()),
                command: Some(actions::SHOW.into()),
            })
        };
        let _ = match item {
            Some(item) => host::set_window_status_item(STATUS_ID, &item),
            None => host::remove_window_status_item(STATUS_ID),
        };
    }

    /// Publishes what the previous instance stored, for the manifests of the open projects whose text is still the
    /// one that was scanned. Settings are not looked at here: activation has no window, so `settings.get` would
    /// return the global values and discard every result a project's own overrides produced. What cannot be
    /// judged here (settings, lockfiles, age) is checked by the first call of the project's window (`pending`).
    ///
    /// A manifest whose text changed has its old Problems cleared, never left on text they do not fit.
    fn restore(&mut self) {
        let roots: Vec<String> = host::projects()
            .unwrap_or_default()
            .iter()
            .filter_map(|p| p.root().ok())
            .collect();
        let deadline = Instant::now() + RESTORE_BUDGET;
        for restored in self.store.restore(&roots, RESTORE_LIMIT, deadline) {
            let path = restored.path;
            if !is_manifest(&path) {
                continue;
            }
            self.pending.insert(paths::key(&path), path.clone());
            if Instant::now() >= deadline {
                // Out of time: the first call of the project's window checks it and publishes the stored result.
                continue;
            }
            let Some(project) = host::project_of(&path) else {
                continue;
            };
            match project.read_file(&path) {
                Ok(text) if hash(&text) == restored.manifest_hash => {
                    if let Some(stored) = self.store.peek(&path) {
                        self.publish(&path, &text, stored);
                    }
                }
                Ok(_) => self.clear_presentation(&path),
                Err(Error::NotFound(_)) => self.forget(&path),
                Err(_) => {}
            }
        }
    }

    /// Removes and returns the restored manifests of `root` that still have to be checked.
    fn take_pending(&mut self, root: &str) -> Vec<String> {
        let due: Vec<String> = self
            .pending
            .iter()
            .filter(|(_, path)| paths::is_within(path, root))
            .map(|(key, _)| key.clone())
            .collect();
        due.iter()
            .filter_map(|key| self.pending.remove(key))
            .collect()
    }

    // -- which manifests --------------------------------------------------------------------------

    /// Every manifest of `project`: the root one, the ones found below it, and the ones open in an editor.
    pub(crate) fn project_manifests(project: &Project) -> Wanted {
        let mut found = Wanted::new();
        let root = project.root().unwrap_or_default();
        let root_manifest = sidecar::join(&root, "package.json");
        if project.exists(&root_manifest).unwrap_or(false) {
            want(&mut found, &root_manifest, true);
        }
        for path in project
            .find_files("**/package.json", FIND_LIMIT)
            .unwrap_or_default()
        {
            let absolute = if is_absolute(&path) {
                path
            } else {
                sidecar::join(&root, &path)
            };
            want(&mut found, &absolute, true);
        }
        if let Ok(editors) = host::open_editors() {
            for editor in editors {
                if host::project_of(&editor.path)
                    .and_then(|p| p.root().ok())
                    .is_some_and(|r| paths::key(&r) == paths::key(&root))
                {
                    want(&mut found, &editor.path, true);
                }
            }
        }
        found.retain(|_, w| is_manifest(&w.path));
        found
    }

    /// The manifests a changed file affects. A lockfile belongs to the manifest next to it and to every workspace
    /// member already known below it (a root lockfile decides their installed versions too), also from a previous
    /// instance; a policy file only to the manifest next to it.
    fn owners(&self, path: &str) -> Vec<String> {
        let Some((dir, separator)) = split_dir(path) else {
            return Vec::new();
        };
        let mut owners = BTreeMap::new();
        let own = format!("{dir}{separator}package.json");
        owners.insert(paths::key(&own), own);
        if is_lockfile(path) {
            for stored in self.store.known_paths(dir) {
                if is_manifest(&stored) {
                    owners.insert(paths::key(&stored), stored);
                }
            }
        }
        owners.into_values().collect()
    }

    /// Scans one manifest again, ignoring its stored result.
    pub(crate) fn rescan_one(&mut self, manifest: &str) -> Result<(), Error> {
        let mut wanted = Wanted::new();
        want(&mut wanted, manifest, true);
        self.scan_manifests(&wanted, true)
    }

    fn rescan(&mut self, project: &Project, clear_cache: bool) -> Result<(), Error> {
        if clear_cache {
            let task = host::begin_task("Pkg Guard: refreshing", true);
            // Only this window's project: a dead child of another one must not stop this refresh.
            let root = project.root().unwrap_or_default();
            match self.backend.clear_cache(&root, &task) {
                Ok(()) => {}
                Err(error) if error.kind == FailureKind::Cancelled => return Err(Error::Cancelled),
                // The caches are an optimisation; the scan below reports whatever is really wrong.
                Err(error) => host::log(
                    openidea_plugin::LogLevel::Warn,
                    &format!("could not clear the scanner's caches: {}", error.message),
                ),
            }
        }
        let mut wanted = Self::project_manifests(project);
        let root = project.root().unwrap_or_default();
        // A package.json that was deleted or moved must not keep showing Problems and counts. But one that
        // `find_files` merely did not return (an ignored folder, the 500 cap) is not gone: only a path confirmed
        // missing is forgotten, and the others are scanned along.
        for stored in self.store.known_paths(&root) {
            if wanted.contains_key(&paths::key(&stored)) {
                continue;
            }
            let missing = matches!(project.read_file(&stored), Err(Error::NotFound(_)))
                || project.exists(&stored) == Ok(false);
            if missing {
                self.forget(&stored);
            } else if is_manifest(&stored) {
                want(&mut wanted, &stored, true);
            }
        }
        self.take_pending(&root);
        self.scan_manifests(&wanted, true)
    }
}

/// The settings a scan is sent: the audit fallback runs `npm audit` / `yarn audit` as the sidecar's own child,
/// which the host never checks, so it is on only when the plugin itself has seen the optional `process:npm` and
/// `process:yarn` grants work (the sidecar picks the manager from the project, which is not known here, so both
/// have to be confirmed). A refused grant means `auditFallback: false`, whatever the user's setting says.
pub(crate) fn with_confirmed_audit(mut settings: Value, project: &Project) -> Value {
    if settings["auditFallback"].as_bool().unwrap_or(true) && !audit_managers_granted(project) {
        settings["auditFallback"] = json!(false);
    }
    settings
}

/// True when `npm` and `yarn` can be run in `project`: not refused (`Denied`, which is also what Restricted Mode
/// answers). A program that is merely not installed is not a refusal.
fn audit_managers_granted(project: &Project) -> bool {
    ["npm", "yarn"].iter().all(|manager| {
        let command = host::Command::new(manager).arg("--version");
        matches!(
            host::run_captured(&command, Some(project), None, None),
            Ok(_) | Err(Error::NotFound(_))
        )
    })
}

/// What else decides a scan, remembered for one batch so a lockfile shared by many manifests (the root one of a
/// workspace) is read and hashed once.
#[derive(Default)]
struct InputsMemo {
    files: BTreeMap<String, Option<String>>,
}

impl InputsMemo {
    /// `dir/name` as one line of the stamp, or `None` when there is no such file.
    fn file(&mut self, project: &Project, dir: &str, name: &str) -> Option<String> {
        let file = sidecar::join(dir, name);
        self.files
            .entry(paths::key(&file))
            .or_insert_with(|| stamp_file(project, &file))
            .clone()
    }

    /// Hash of what else decides a scan: the lockfile(s) next to the manifest and in the project root (a
    /// workspace member is resolved from the root's), and `pkg-guard.json` next to the manifest. The names are
    /// the ones the core looks for (`packageManager.ts`, `policy.ts`). A change in any of them makes a stored
    /// result stale.
    fn hash(&mut self, project: &Project, manifest: &str, root: &str) -> String {
        let mut dirs: Vec<String> = Vec::new();
        if let Some((dir, _)) = split_dir(manifest) {
            dirs.push(dir.to_owned());
        }
        if !dirs.iter().any(|d| paths::key(d) == paths::key(root)) {
            dirs.push(root.to_owned());
        }
        let mut parts = String::new();
        let mut note = |memo: &mut Self, dir: &str, name: &str| {
            if let Some(stamp) = memo.file(project, dir, name) {
                parts.push_str(&format!("{}/{name}:{stamp}\n", paths::key(dir)));
            }
        };
        for dir in &dirs {
            for name in LOCKFILES {
                note(self, dir, name);
            }
        }
        if let Some(dir) = dirs.first() {
            note(self, dir, POLICY_FILE);
        }
        parts
    }
}

/// How one input file is stamped: by content up to [`HASH_CONTENT_LIMIT`], above it by size and modification
/// time (hashing 16 MiB byte by byte in wasm is slow, and the file is read just for that). A file that cannot be
/// read or measured gets a stamp that never matches, so a change in it cannot go unnoticed.
fn stamp_file(project: &Project, file: &str) -> Option<String> {
    let stat = match project.stat(file) {
        Ok(stat) => stat,
        Err(Error::NotFound(_)) => return None,
        Err(_) => return Some(never_matches()),
    };
    if stat.size > HASH_CONTENT_LIMIT {
        return Some(match stat.modified {
            Some(modified) => format!("big:{}:{modified}", stat.size),
            None => never_matches(),
        });
    }
    match project.read_bytes(file) {
        Ok(bytes) => Some(crate::store::hash_bytes(&bytes)),
        Err(Error::NotFound(_)) => None,
        Err(_) => Some(never_matches()),
    }
}

fn never_matches() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    format!(
        "unreadable:{nanos}:{}",
        COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

impl<B: Backend + 'static> Plugin for PkgGuard<B> {
    fn activate(&mut self, _ctx: &Context) -> Result<(), Error> {
        // The manifest declares `on-event:file-opened|file-saved|files-changed` so the first event wakes the plugin;
        // from here the host filters before waking it again, so unrelated files never do.
        let sources = imports::source_globs();
        let mut opened: Vec<&str> = vec!["**/package.json"];
        opened.extend(sources.iter().map(String::as_str));
        host::subscribe_paths("file-opened", &opened)?;
        host::subscribe_paths("file-saved", &opened)?;
        // package.json is here too so a deleted or externally changed manifest (a branch switch) is noticed.
        let mut changed = opened;
        changed.extend([
            "**/package-lock.json",
            "**/npm-shrinkwrap.json",
            "**/yarn.lock",
            "**/pnpm-lock.yaml",
            "**/bun.lock",
            "**/bun.lockb",
            "**/pkg-guard.json",
        ]);
        host::subscribe_paths("files-changed", &changed)?;
        host::subscribe(EventKind::SettingsChanged)?;
        host::subscribe(EventKind::ProjectClosed)?;
        self.restore();
        Ok(())
    }

    fn run_command(
        &mut self,
        id: &str,
        ctx: &Invocation,
        arg: Option<&str>,
    ) -> Result<Option<String>, Error> {
        if ![
            RESCAN_COMMAND,
            REFRESH_COMMAND,
            FIX_VULNERABILITIES_COMMAND,
            REMOVE_SUPPRESSION_COMMAND,
        ]
        .contains(&id)
            && !actions::ALL.contains(&id)
        {
            return Err(Error::NotFound(format!("command {id}")));
        }
        let Some(project) = ctx.project().or_else(host::invoking_project) else {
            return Ok(Some("Open a project to scan its dependencies.".into()));
        };
        let outcome = match id {
            FIX_VULNERABILITIES_COMMAND => self.fix_vulnerabilities(ctx, &project, arg),
            REMOVE_SUPPRESSION_COMMAND => self.remove_suppression(&project, arg),
            RESCAN_COMMAND | REFRESH_COMMAND => {
                if let Ok(root) = project.root() {
                    self.view.stale_usage(&root);
                }
                let outcome = self.rescan(&project, id == REFRESH_COMMAND).map(|()| None);
                self.annotate(&imports::open_sources());
                outcome
            }
            _ => self.action(id, ctx, &project, arg),
        };
        if let Ok(root) = project.root() {
            self.arm_refresh(&root, false);
        }
        outcome
    }

    fn handle_events(&mut self, events: &[Event], ctx: &Invocation) {
        let root = ctx
            .project()
            .or_else(host::invoking_project)
            .and_then(|p| p.root().ok());
        let mut wanted = Wanted::new();
        let mut settings_changed = false;
        let mut timed = false;
        let mut view_due = false;
        let mut acted = false;
        let mut sources = Vec::new();
        let mut saved = Vec::new();
        let mut sources_changed = false;
        for event in events {
            match event {
                Event::FileOpened(path) | Event::FileSaved(path) if is_manifest(path) => {
                    want(&mut wanted, path, false);
                    if matches!(event, Event::FileSaved(_)) {
                        saved.push(path.clone());
                    }
                }
                Event::FileOpened(path) | Event::FileSaved(path) if imports::is_source(path) => {
                    sources.push(path.clone());
                    sources_changed |= matches!(event, Event::FileSaved(_));
                }
                Event::FilesChanged(batch) => {
                    for path in batch
                        .created
                        .iter()
                        .chain(&batch.modified)
                        .chain(&batch.removed)
                    {
                        sources_changed |= imports::is_source(path);
                        if is_manifest(path) {
                            want(&mut wanted, path, false);
                            saved.push(path.clone());
                        } else if is_lockfile(path) || basename(path) == POLICY_FILE {
                            for owner in self.owners(path) {
                                want(&mut wanted, &owner, true);
                            }
                        }
                    }
                }
                Event::ProjectClosed(closed) => self.forget_project(closed),
                // A timer without a window has no project, and there is nothing it could run.
                Event::Timer(id) => {
                    timed |= root.as_deref().is_some_and(|r| *id == refresh_timer_id(r));
                    acted |= root.as_deref().is_some_and(|r| *id == follow_up_id(r));
                    view_due |= root.as_deref().is_some_and(|r| *id == view_timer_id(r));
                }
                Event::Other { kind, data } if kind == "terminal-exited" => {
                    if let Some(root) = &root {
                        self.terminal_exited(data, root, &mut wanted);
                    }
                }
                Event::Other { kind, .. } if kind == "settings-changed" => settings_changed = true,
                _ => {}
            }
        }
        if let Some(root) = &root {
            // Every stored manifest is looked at: the fresh ones are answered from the store.
            if settings_changed || timed || acted {
                // The stamp holds the settings: these miss the store and scan again. They come from the persisted
                // index too, since a woken instance has nothing in memory.
                for path in self.store.known_paths(root) {
                    want(&mut wanted, &path, false);
                }
            }
            // What the last instance restored is checked now that there is a window to read settings from.
            for path in self.take_pending(root) {
                want(&mut wanted, &path, false);
            }
            if view_due && let Some(project) = host::invoking_project() {
                for path in self.listed_manifests(&project, root) {
                    want(&mut wanted, &path, false);
                }
            }
            if sources_changed && self.view.stale_usage(root) {
                host::refresh_view(VIEW_ID);
            }
        }
        // What the open source files show follows their manifests and the settings.
        if !wanted.is_empty() || settings_changed {
            sources.extend(imports::open_sources());
            sources.sort();
            sources.dedup();
        }
        self.want_import_manifests(&sources, &mut wanted);
        // Cancelling ends the batch; there is no caller to tell.
        let _ = self.scan_manifests(&wanted, false);
        self.annotate(&sources);
        self.resume_installs(&saved);
        if view_due && let Some(root) = &root {
            self.refresh_usage(root);
        }
        // A closed project keeps no timer.
        let closed = events
            .iter()
            .any(|e| matches!(e, Event::ProjectClosed(c) if Some(c) == root.as_ref()));
        if let Some(root) = &root
            && !closed
        {
            self.update_status(root);
            self.arm_refresh(root, timed);
        }
    }
}

/// One timer per project, so projects do not replace each other's.
fn refresh_timer_id(root: &str) -> String {
    format!("refresh:{}", hash(&paths::key(root)))
}

// -- paths ------------------------------------------------------------------------------------------

fn basename(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or("")
}

fn is_absolute(path: &str) -> bool {
    path.starts_with('/') || path.starts_with('\\') || path.as_bytes().get(1) == Some(&b':')
}

/// The directory of `path` and the separator it uses (hosts report native paths).
fn split_dir(path: &str) -> Option<(&str, char)> {
    let at = path.rfind(['/', '\\'])?;
    Some((&path[..at], path.as_bytes()[at] as char))
}

/// `a/b/package.json` -> `b`.
fn folder_name(path: &str) -> String {
    let mut parts = path.rsplit(['/', '\\']).skip(1);
    parts
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("project")
        .to_owned()
}

/// A package.json that is the project's own: not one inside `node_modules`.
pub fn is_manifest(path: &str) -> bool {
    basename(path) == "package.json" && !path.split(['/', '\\']).any(|part| part == "node_modules")
}

pub fn is_lockfile(path: &str) -> bool {
    LOCKFILES.contains(&basename(path))
        && !path.split(['/', '\\']).any(|part| part == "node_modules")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::actions;
    use crate::present::tests::{finding, response};
    use openidea_plugin::mock::MockHost;
    use openidea_plugin::{FilesChanged, Severity};
    use std::cell::RefCell;
    use std::rc::Rc;

    #[derive(Default)]
    struct Log {
        scans: Vec<(String, String, Value)>,
        /// The project root each scan was made for.
        roots: Vec<String>,
        cleared: usize,
        cleared_roots: Vec<String>,
        closed: Vec<String>,
    }

    /// Answers scans from a script; `edit` runs while a scan "runs" (a user typing during the scan).
    #[derive(Default)]
    struct Scripted {
        log: Rc<RefCell<Log>>,
        results: RefCell<Vec<Result<ScanResponse, SidecarError>>>,
        edit: Option<Box<dyn Fn()>>,
    }

    impl Backend for Scripted {
        fn scan(
            &mut self,
            root: &str,
            path: &str,
            text: &str,
            settings: Value,
            _progress: &dyn Progress,
        ) -> Result<ScanResponse, SidecarError> {
            self.log.borrow_mut().roots.push(root.to_owned());
            self.log
                .borrow_mut()
                .scans
                .push((path.to_owned(), text.to_owned(), settings));
            if let Some(edit) = &self.edit {
                edit();
            }
            let mut results = self.results.borrow_mut();
            if results.is_empty() {
                Err(SidecarError::new(
                    FailureKind::Request,
                    "no scripted result",
                ))
            } else {
                results.remove(0)
            }
        }

        fn clear_cache(
            &mut self,
            root: &str,
            _progress: &dyn Progress,
        ) -> Result<(), SidecarError> {
            let mut log = self.log.borrow_mut();
            log.cleared += 1;
            log.cleared_roots.push(root.to_owned());
            Ok(())
        }

        fn project_closed(&mut self, root: &str) {
            self.log.borrow_mut().closed.push(root.to_owned());
        }
    }

    fn plugin(
        results: Vec<Result<ScanResponse, SidecarError>>,
    ) -> (PkgGuard<Scripted>, Rc<RefCell<Log>>) {
        let log = Rc::new(RefCell::new(Log::default()));
        let backend = Scripted {
            log: log.clone(),
            results: RefCell::new(results),
            edit: None,
        };
        (PkgGuard::new(backend, ScanStore::open()), log)
    }

    const MANIFEST: &str = "/project/package.json";
    const TEXT: &str = "{\n  \"dependencies\": {\n    \"react\": \"^1.0.0\"\n  }\n}\n";
    const STATUS: &str = "pkgguard.status";

    fn setup() -> MockHost {
        let host = MockHost::install();
        host.set_project_root(Some("/project"));
        host.add_file(MANIFEST, TEXT);
        host
    }

    fn ok() -> Result<ScanResponse, SidecarError> {
        Ok(response(vec![], vec![]))
    }

    fn changed(modified: &[&str], removed: &[&str]) -> Event {
        Event::FilesChanged(FilesChanged {
            project: Some("/project".into()),
            generation: None,
            created: vec![],
            modified: modified.iter().map(|s| (*s).to_owned()).collect(),
            removed: removed.iter().map(|s| (*s).to_owned()).collect(),
        })
    }

    // -- the Rescan command -----------------------------------------------------------------------

    #[test]
    fn rescan_publishes_problems_decorations_status_and_passes_the_settings() {
        let host = setup();
        let findings = vec![
            finding("vuln", "error", 2, "⚠ 2 vulns → 1.5.0"),
            finding("outdated", "info", 2, "1.4.2 → 1.5.0"),
        ];
        let (mut plugin, log) = plugin(vec![Ok(response(findings, vec!["policy note"]))]);
        plugin
            .run_command(RESCAN_COMMAND, &host.invocation(), None)
            .unwrap();

        let diagnostics = host.diagnostics();
        let published = &diagnostics[MANIFEST];
        assert_eq!(
            published.len(),
            2,
            "one for the dependency, one for the note"
        );
        assert_eq!(published[0].severity, Severity::Error);
        assert_eq!(published[0].source.as_deref(), Some("pkg-guard"));
        assert_eq!(published[1].severity, Severity::Info);
        assert_eq!(published[1].range.start.line, 0);

        let decorations = host.decorations();
        let decoration = &decorations[&("pkg-guard".to_owned(), MANIFEST.to_owned())][0];
        assert_eq!(decoration.after.as_deref(), Some("   ⚠ 2 vulns → 1.5.0"));
        assert_eq!(decoration.style, "error");

        let status = &host.status_items()[STATUS];
        assert_eq!(status.text, "Pkg Guard: 1 vulnerable · 1 updates");
        assert_eq!(
            status.command.as_deref(),
            Some(actions::SHOW),
            "a click opens the tool window"
        );

        let log = log.borrow();
        assert_eq!(log.scans.len(), 1);
        let (path, text, settings) = &log.scans[0];
        assert_eq!((path.as_str(), text.as_str()), (MANIFEST, TEXT));
        assert_eq!(settings["minSeverity"], "low");
        assert!(
            settings.get("trusted").is_none(),
            "trust comes from the sidecar start, never from a literal here"
        );
        assert_eq!(log.roots, ["/project"]);
        assert_eq!(host.tasks()[0].title, "Pkg Guard: scanning project");
    }

    // -- the audit fallback needs the optional grants --------------------------------------------------

    const REQUIRED: [&str; 6] = [
        "project.read",
        "editor.read",
        "editor.write",
        "storage",
        "events",
        "process:node",
    ];

    fn granting(extra: &[&str]) -> MockHost {
        let caps: Vec<&str> = REQUIRED.iter().chain(extra).copied().collect();
        let host = MockHost::install().with_capabilities(&caps);
        host.set_project_root(Some("/project"));
        host.add_file(MANIFEST, TEXT);
        for manager in ["npm", "yarn"] {
            host.on_process(manager, |_, _| {
                Ok(openidea_plugin::ProcessOutput {
                    status: Some(0),
                    stdout: "1.0.0\n".into(),
                    stderr: String::new(),
                })
            });
        }
        host
    }

    fn audit_sent(host: &MockHost, log: &Rc<RefCell<Log>>) -> Value {
        let _ = host;
        log.borrow().scans[0].2["auditFallback"].clone()
    }

    #[test]
    fn a_refused_package_manager_grant_turns_the_audit_fallback_off_whatever_the_setting_says() {
        let host = granting(&[]);
        host.set_setting("pkgGuard.auditFallback", "true");
        let (mut plugin, log) = plugin(vec![ok()]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(audit_sent(&host, &log), json!(false));

        // one of the two managers is not enough: the sidecar picks the manager, and not this plugin
        let host = granting(&["process:npm"]);
        let (mut plugin, log) = plugin_with(vec![ok()]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(audit_sent(&host, &log), json!(false));
    }

    #[test]
    fn with_the_grants_the_audit_fallback_follows_the_setting() {
        let host = granting(&["process:npm", "process:yarn"]);
        let (mut plugin, log) = plugin(vec![ok()]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(audit_sent(&host, &log), json!(true));

        let host = granting(&["process:npm", "process:yarn"]);
        host.set_setting("pkgGuard.auditFallback", "false");
        let (mut plugin, log) = plugin_with(vec![ok()]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(audit_sent(&host, &log), json!(false));
    }

    #[test]
    fn a_grant_given_later_rescans_what_was_scanned_without_the_audit() {
        let host = granting(&[]);
        let (mut plugin, log) = plugin(vec![ok(), ok()]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        let host = granting(&["process:npm", "process:yarn"]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(
            log.borrow().scans.len(),
            2,
            "the stamp holds the settings as sent"
        );
    }

    // -- one task for a big batch, one hash per lockfile -------------------------------------------------

    #[test]
    fn a_big_batch_opens_its_task_first_even_when_every_result_is_stored() {
        let host = setup();
        for n in 0..6 {
            host.add_file(&format!("/project/p{n}/package.json"), TEXT);
        }
        let (mut plugin, log) = plugin((0..8).map(|_| ok()).collect());
        plugin
            .run_command(RESCAN_COMMAND, &host.invocation(), None)
            .unwrap();
        let scanned = log.borrow().scans.len();
        assert_eq!(scanned, 7);
        let tasks_before = host.tasks().len();

        let events: Vec<Event> = (0..6)
            .map(|n| Event::FileOpened(format!("/project/p{n}/package.json")))
            .collect();
        plugin.handle_events(&events, &host.invocation());
        assert_eq!(
            log.borrow().scans.len(),
            scanned,
            "all answered from the store"
        );
        let tasks = host.tasks();
        assert_eq!(tasks.len(), tasks_before + 1, "a task covered the checking");
        assert!(tasks.last().unwrap().ended);
        assert!(!tasks.last().unwrap().reports.is_empty());

        // a single stored manifest needs no task
        plugin.handle_events(&events[..1], &host.invocation());
        assert_eq!(host.tasks().len(), tasks_before + 1);
    }

    #[test]
    fn a_lockfile_too_big_to_hash_is_stamped_by_stat_and_never_by_a_constant() {
        let host = setup();
        host.add_file(
            "/project/package-lock.json",
            &"x".repeat((HASH_CONTENT_LIMIT + 10) as usize),
        );
        let project = host::project_of(MANIFEST).unwrap();
        let mut memo = InputsMemo::default();
        let first = memo.hash(&project, MANIFEST, "/project");
        // The mock does not track modification times, so the file cannot be stamped: it must not look unchanged.
        let second = InputsMemo::default().hash(&project, MANIFEST, "/project");
        assert!(first.contains("unreadable"), "{first}");
        assert_ne!(first, second);
        // within one batch the memo answers the same for every manifest
        assert_eq!(first, memo.hash(&project, MANIFEST, "/project"));
    }

    #[test]
    fn a_lockfile_up_to_the_limit_is_stamped_by_content() {
        let host = setup();
        host.add_file("/project/package-lock.json", "{\"v\":1}");
        let project = host::project_of(MANIFEST).unwrap();
        let one = InputsMemo::default().hash(&project, MANIFEST, "/project");
        host.add_file("/project/package-lock.json", "{\"v\":2}");
        let two = InputsMemo::default().hash(&project, MANIFEST, "/project");
        assert_ne!(one, two);
        assert_eq!(one, {
            host.add_file("/project/package-lock.json", "{\"v\":1}");
            InputsMemo::default().hash(&project, MANIFEST, "/project")
        });
    }

    // -- refresh, expiry, closing -----------------------------------------------------------------------

    #[test]
    fn refresh_clears_the_caches_of_the_invoking_project_only() {
        let host = setup();
        let (mut plugin, log) = plugin(vec![ok()]);
        plugin
            .run_command(REFRESH_COMMAND, &host.invocation(), None)
            .unwrap();
        assert_eq!(log.borrow().cleared_roots, ["/project"]);
    }

    #[test]
    fn a_rescan_because_the_result_expired_clears_the_scanner_caches_once() {
        let host = setup();
        host.add_file("/project/other/package.json", TEXT);
        let now = Rc::new(std::cell::Cell::new(1_000_000u64));
        let clock = now.clone();
        let log = Rc::new(RefCell::new(Log::default()));
        let backend = Scripted {
            log: log.clone(),
            results: RefCell::new((0..6).map(|_| ok()).collect()),
            edit: None,
        };
        let mut plugin = PkgGuard::new(backend, ScanStore::open().with_clock(move || clock.get()));
        let both = [
            Event::FileOpened(MANIFEST.into()),
            Event::FileOpened("/project/other/package.json".into()),
        ];
        plugin.handle_events(&both, &host.invocation());
        assert_eq!(
            log.borrow().cleared,
            0,
            "a first scan has nothing to bypass"
        );
        plugin.handle_events(&both, &host.invocation());
        assert_eq!(log.borrow().scans.len(), 2, "fresh results are not scanned");
        now.set(1_000_000 + 7 * 3600);
        plugin.handle_events(&both, &host.invocation());
        assert_eq!(log.borrow().scans.len(), 4);
        assert_eq!(
            log.borrow().cleared,
            1,
            "once for the batch, before its first scan"
        );
        assert_eq!(log.borrow().cleared_roots, ["/project"]);
    }

    #[test]
    fn closing_a_project_discards_its_scanner() {
        let host = setup();
        let (mut plugin, log) = plugin(vec![]);
        plugin.handle_events(
            &[Event::ProjectClosed("/project".into())],
            &host.invocation(),
        );
        assert_eq!(log.borrow().closed, ["/project"]);
    }

    #[test]
    fn an_explicit_rescan_in_restricted_mode_tries_the_project_once_not_once_per_manifest() {
        let host = setup();
        host.add_file("/project/a/package.json", TEXT);
        host.add_file("/project/b/package.json", TEXT);
        let untrusted = || {
            Err(SidecarError::new(
                FailureKind::Untrusted,
                "project is not trusted",
            ))
        };
        let (mut plugin, log) = plugin(vec![untrusted(), untrusted(), untrusted(), untrusted()]);
        plugin
            .run_command(RESCAN_COMMAND, &host.invocation(), None)
            .unwrap();
        assert_eq!(log.borrow().scans.len(), 1);
    }

    #[test]
    fn rescan_ignores_the_stored_result_but_refresh_also_clears_the_scanner_caches() {
        let host = setup();
        let (mut plugin, log) = plugin(vec![ok(), ok(), ok()]);
        plugin
            .run_command(RESCAN_COMMAND, &host.invocation(), None)
            .unwrap();
        plugin
            .run_command(RESCAN_COMMAND, &host.invocation(), None)
            .unwrap();
        assert_eq!((log.borrow().scans.len(), log.borrow().cleared), (2, 0));
        plugin
            .run_command(REFRESH_COMMAND, &host.invocation(), None)
            .unwrap();
        assert_eq!((log.borrow().scans.len(), log.borrow().cleared), (3, 1));
    }

    #[test]
    fn rescan_finds_manifests_in_the_project_and_skips_node_modules() {
        let host = setup();
        host.add_file("/project/packages/a/package.json", "{}");
        host.add_file("/project/node_modules/x/package.json", "{}");
        let (mut plugin, log) = plugin(vec![ok(), ok()]);
        plugin
            .run_command(RESCAN_COMMAND, &host.invocation(), None)
            .unwrap();
        let scanned: Vec<String> = log.borrow().scans.iter().map(|s| s.0.clone()).collect();
        assert_eq!(scanned, [MANIFEST, "/project/packages/a/package.json"]);
        assert_eq!(host.tasks().len(), 1, "one task for the whole batch");
        assert_eq!(host.tasks()[0].title, "Pkg Guard: scanning 2 manifests");
    }

    #[test]
    fn a_manifest_that_disappeared_stops_showing_problems_after_a_rescan() {
        let host = setup();
        let (mut plugin, _) = plugin(vec![ok()]);
        // a result the store holds for a package.json that no longer exists on disk
        let gone = "/project/gone/package.json";
        plugin.store.put(
            gone,
            "/project",
            Stamp::new("{}", "s", ""),
            response(vec![finding("vuln", "error", 1, "x")], vec![]),
        );
        plugin
            .run_command(RESCAN_COMMAND, &host.invocation(), None)
            .unwrap();
        assert_eq!(plugin.store.paths(), [MANIFEST]);
        assert!(host.diagnostics().get(gone).is_none_or(Vec::is_empty));
    }

    // -- events -----------------------------------------------------------------------------------

    #[test]
    fn opening_a_scanned_manifest_again_uses_the_stored_result_even_in_a_new_instance() {
        let host = setup();
        let (mut first, log) = plugin(vec![Ok(response(
            vec![finding("vuln", "error", 2, "x")],
            vec![],
        ))]);
        first.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 1);
        first.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 1);

        // the platform reclaimed the instance: a new one finds the result on disk
        let (mut second, log2) = plugin(vec![]);
        second.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert!(log2.borrow().scans.is_empty());
        assert_eq!(host.diagnostics()[MANIFEST].len(), 1);
    }

    #[test]
    fn saving_changed_text_scans_again() {
        let host = setup();
        let (mut plugin, log) = plugin(vec![ok(), ok()]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        host.add_file(MANIFEST, &format!("{TEXT} "));
        plugin.handle_events(&[Event::FileSaved(MANIFEST.into())], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 2);
    }

    #[test]
    fn a_batch_scans_each_manifest_once_and_forces_when_any_event_forces() {
        let host = setup();
        host.add_file("/project/yarn.lock", "");
        let (mut plugin, log) = plugin(vec![ok(), ok(), ok()]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        let events = [
            Event::FileSaved(MANIFEST.into()),
            Event::FileOpened(MANIFEST.into()),
            changed(&["/project/yarn.lock"], &[]),
        ];
        plugin.handle_events(&events, &host.invocation());
        assert_eq!(
            log.borrow().scans.len(),
            2,
            "one more scan for the whole batch, and it was forced"
        );
    }

    #[test]
    fn lockfile_and_policy_changes_rescan_the_owning_manifest() {
        let host = setup();
        host.add_file("/project/yarn.lock", "");
        host.add_file("/project/pkg-guard.json", "{}");
        let (mut plugin, log) = plugin(vec![ok(), ok()]);
        plugin.handle_events(&[changed(&["/project/yarn.lock"], &[])], &host.invocation());
        plugin.handle_events(
            &[changed(&["/project/pkg-guard.json"], &[])],
            &host.invocation(),
        );
        let log = log.borrow();
        assert_eq!(log.scans.len(), 2);
        assert!(log.scans.iter().all(|(path, _, _)| path == MANIFEST));
    }

    #[test]
    fn a_root_lockfile_also_rescans_the_workspace_members_already_scanned() {
        let host = setup();
        host.add_file("/project/packages/a/package.json", "{}");
        host.add_file("/project/pnpm-lock.yaml", "");
        let (mut plugin, log) = plugin(vec![ok(), ok(), ok(), ok()]);
        plugin.handle_events(
            &[
                Event::FileOpened(MANIFEST.into()),
                Event::FileOpened("/project/packages/a/package.json".into()),
            ],
            &host.invocation(),
        );
        assert_eq!(log.borrow().scans.len(), 2);
        plugin.handle_events(
            &[changed(&["/project/pnpm-lock.yaml"], &[])],
            &host.invocation(),
        );
        assert_eq!(log.borrow().scans.len(), 4);
        // a lockfile of a member does not touch the root
        host.add_file("/project/packages/a/yarn.lock", "");
        assert_eq!(
            plugin.owners("/project/packages/a/yarn.lock"),
            ["/project/packages/a/package.json"]
        );
    }

    #[test]
    fn a_removed_manifest_clears_its_problems() {
        let host = setup();
        let (mut plugin, _) = plugin(vec![]);
        let gone = "/project/gone/package.json";
        plugin.store.put(
            gone,
            "/project",
            Stamp::new("{}", "s", ""),
            response(vec![finding("vuln", "error", 2, "x")], vec![]),
        );
        plugin.handle_events(&[changed(&[], &[gone])], &host.invocation());
        assert!(host.diagnostics().get(gone).is_none_or(Vec::is_empty));
        assert!(!host.status_items().contains_key(STATUS));
        assert!(plugin.store.paths().is_empty());
    }

    #[test]
    fn unrelated_files_and_node_modules_are_ignored() {
        let host = setup();
        host.add_file("/project/node_modules/x/package.json", "{}");
        host.add_file("/project/node_modules/x/yarn.lock", "");
        let (mut plugin, log) = plugin(vec![]);
        plugin.handle_events(
            &[
                Event::FileOpened("/project/node_modules/x/package.json".into()),
                Event::FileOpened("/project/README.md".into()),
                changed(
                    &["/project/node_modules/x/yarn.lock", "/project/src/index.ts"],
                    &[],
                ),
            ],
            &host.invocation(),
        );
        assert!(log.borrow().scans.is_empty());
        assert!(host.tasks().is_empty());
    }

    #[test]
    fn a_settings_change_rescans_what_was_scanned_with_the_old_settings() {
        let host = setup();
        let (mut plugin, log) = plugin(vec![ok(), ok()]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        host.set_setting("pkgGuard.preset", "\"quiet\"");
        let event = Event::Other {
            kind: "settings-changed".into(),
            data: "{}".into(),
        };
        plugin.handle_events(&[event], &host.invocation());
        let log = log.borrow();
        assert_eq!(log.scans.len(), 2);
        assert_eq!(log.scans[1].2["minSeverity"], "high");
    }

    // -- supersession -----------------------------------------------------------------------------

    #[test]
    fn a_result_for_text_that_changed_during_the_scan_is_dropped() {
        let host = setup();
        let log = Rc::new(RefCell::new(Log::default()));
        let backend = Scripted {
            log: log.clone(),
            results: RefCell::new(vec![Ok(response(
                vec![finding("vuln", "error", 2, "x")],
                vec![],
            ))]),
            edit: Some(Box::new(|| {
                host::project_of(MANIFEST)
                    .unwrap()
                    .write_file(MANIFEST, "{\"edited\":true}")
                    .unwrap();
            })),
        };
        let mut plugin = PkgGuard::new(backend, ScanStore::open());
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert!(
            !host.diagnostics().contains_key(MANIFEST),
            "stale line numbers are never published"
        );
        assert!(plugin.store.paths().is_empty());
    }

    // -- failures ---------------------------------------------------------------------------------

    #[test]
    fn a_failure_is_notified_once_until_a_scan_succeeds() {
        let host = setup();
        host.add_file("/project/b/package.json", "{}");
        let unavailable = || Err(SidecarError::unavailable("Could not start Node.js"));
        let (mut plugin, log) = plugin(vec![unavailable(), unavailable(), ok(), unavailable()]);
        let both = [
            Event::FileOpened(MANIFEST.into()),
            Event::FileOpened("/project/b/package.json".into()),
        ];
        plugin.handle_events(&both, &host.invocation());
        assert_eq!(
            log.borrow().scans.len(),
            1,
            "an unavailable sidecar ends the batch"
        );
        plugin.handle_events(&both, &host.invocation());
        let errors = |h: &MockHost| {
            h.notifications()
                .into_iter()
                .filter(|n| n.body.starts_with("Scan failed"))
                .count()
        };
        assert_eq!(errors(&host), 1);
        assert_eq!(host.status_items()[STATUS].text, "Pkg Guard: scan failed");
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(
            host.status_items()[STATUS].text,
            "Pkg Guard: 0 vulnerable · 0 updates"
        );
        host.add_file(MANIFEST, "{\"v\":2}");
        plugin.handle_events(&[Event::FileSaved(MANIFEST.into())], &host.invocation());
        assert_eq!(errors(&host), 2, "told again after a success");
    }

    #[test]
    fn a_manifest_the_scanner_rejects_does_not_stop_the_others() {
        let host = setup();
        host.add_file("/project/b/package.json", "{}");
        let (mut plugin, log) = plugin(vec![
            Err(SidecarError::new(FailureKind::Request, "Unexpected token")),
            ok(),
        ]);
        plugin.rescan_for_test(&host);
        assert_eq!(log.borrow().scans.len(), 2);
        assert_eq!(plugin.store.paths().len(), 1);
        let note = host
            .notifications()
            .into_iter()
            .find(|n| n.body.starts_with("Scan failed"))
            .unwrap();
        assert!(note.body.contains("b: Unexpected token"), "{}", note.body);
    }

    impl PkgGuard<Scripted> {
        fn rescan_for_test(&mut self, host: &MockHost) {
            self.run_command(RESCAN_COMMAND, &host.invocation(), None)
                .unwrap();
        }
    }

    #[test]
    fn cancelling_ends_the_batch_without_an_error() {
        let host = setup();
        let (mut plugin, _) = plugin(vec![Err(SidecarError::cancelled())]);
        let result = plugin.run_command(RESCAN_COMMAND, &host.invocation(), None);
        assert_eq!(result, Err(Error::Cancelled));
        assert!(host.notifications().is_empty());
    }

    #[test]
    fn restricted_mode_shows_one_notice_no_problems_and_no_status() {
        let host = setup();
        let untrusted = || {
            Err(SidecarError::new(
                FailureKind::Untrusted,
                "project is not trusted",
            ))
        };
        let (mut plugin, log) = plugin(vec![untrusted(), untrusted(), untrusted()]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        // later events do not even try
        plugin.handle_events(&[Event::FileSaved(MANIFEST.into())], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 1);
        let notices = |h: &MockHost| {
            h.notifications()
                .into_iter()
                .filter(|n| n.body == RESTRICTED_NOTICE)
                .count()
        };
        assert_eq!(notices(&host), 1);
        assert!(host.diagnostics().get(MANIFEST).is_none_or(Vec::is_empty));
        assert!(!host.status_items().contains_key(STATUS));
        assert!(
            !host
                .notifications()
                .iter()
                .any(|n| n.body.starts_with("Scan failed"))
        );

        // the notice is per instance and kept in memory only: nothing is persisted that could silence a later
        // session, so the next instance (a later session) explains again why nothing is scanned
        let (mut again, _) = plugin_with(vec![untrusted()]);
        again.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(notices(&host), 2);
        assert!(
            host.storage()
                .keys()
                .all(|k| !k.starts_with("restricted-notice")),
            "{:?}",
            host.storage().keys().collect::<Vec<_>>()
        );

        // the user trusts the project and rescans: it works and forgets the notice
        let (mut trusted, log3) = plugin_with(vec![ok()]);
        trusted
            .run_command(RESCAN_COMMAND, &host.invocation(), None)
            .unwrap();
        assert_eq!(log3.borrow().scans.len(), 1);
        assert!(host.status_items().contains_key(STATUS));
        // and a success makes a later restriction worth a notice again
        assert!(trusted.restricted_noticed.is_empty());
    }

    fn plugin_with(
        results: Vec<Result<ScanResponse, SidecarError>>,
    ) -> (PkgGuard<Scripted>, Rc<RefCell<Log>>) {
        plugin(results)
    }

    // -- activation -------------------------------------------------------------------------------

    /// What the host keeps across a reclaim is cleared by hand, to see what activation publishes again.
    fn reset_published(host: &MockHost) {
        host::publish_diagnostics(MANIFEST, &[]).unwrap();
        host::set_decorations(MANIFEST, present::DECORATION_SET, &[]).unwrap();
        host::remove_status_item(STATUS);
        host::remove_window_status_item(STATUS).unwrap();
        assert!(host.status_items().is_empty());
    }

    #[test]
    fn activation_narrows_events_and_publishes_what_the_last_instance_stored() {
        let host = setup();
        let (mut first, _) = plugin(vec![Ok(response(
            vec![finding("vuln", "error", 2, "x")],
            vec![],
        ))]);
        first.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        reset_published(&host);

        let (mut second, log) = plugin(vec![]);
        second
            .activate(&host.context("albiummid.pkg-guard"))
            .unwrap();
        assert!(log.borrow().scans.is_empty());
        assert_eq!(host.diagnostics()[MANIFEST].len(), 1);
        assert_eq!(
            host.decorations()[&("pkg-guard".to_owned(), MANIFEST.to_owned())].len(),
            1
        );
        // the window's status item is set by the first call that has a window
        second.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert!(log.borrow().scans.is_empty(), "nothing changed: no scan");
        assert_eq!(
            host.status_items()[STATUS].text,
            "Pkg Guard: 1 vulnerable · 0 updates"
        );
    }

    #[test]
    fn activation_does_not_publish_a_result_for_a_manifest_that_changed() {
        let host = setup();
        let (mut first, _) = plugin(vec![Ok(response(
            vec![finding("vuln", "error", 2, "x")],
            vec![],
        ))]);
        first.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        reset_published(&host);
        host.add_file(MANIFEST, "{\"changed\":true}");
        let (mut second, _) = plugin(vec![]);
        second
            .activate(&host.context("albiummid.pkg-guard"))
            .unwrap();
        assert!(host.diagnostics().get(MANIFEST).is_none_or(Vec::is_empty));
        assert!(!host.status_items().contains_key(STATUS));
    }

    #[test]
    fn unknown_commands_are_not_found() {
        let host = setup();
        let (mut plugin, _) = plugin(vec![]);
        assert!(matches!(
            plugin.run_command("nope", &host.invocation(), None),
            Err(Error::NotFound(_))
        ));
    }

    // -- projects stay apart (F1, F3, F5) -------------------------------------------------------------

    const OTHER: &str = "/other/package.json";

    fn settings_changed_event() -> Event {
        Event::Other {
            kind: "settings-changed".into(),
            data: "{}".into(),
        }
    }

    #[test]
    fn a_manifest_of_another_project_is_never_scanned_by_this_windows_call() {
        let host = setup();
        host.add_project("/other");
        host.add_file(OTHER, TEXT);
        let (mut plugin, log) = plugin(vec![ok(), ok()]);
        // the window of /project is told about a manifest of /other: it is not its to scan
        plugin.handle_events(&[Event::FileOpened(OTHER.into())], &host.invocation());
        assert!(log.borrow().scans.is_empty());
        // its own manifest is scanned for its own root, and a rescan reaches nothing of /other
        plugin
            .run_command(RESCAN_COMMAND, &host.invocation(), None)
            .unwrap();
        assert_eq!(log.borrow().roots, ["/project"]);
        // the other window scans its manifest for its own root
        host.set_project_root(Some("/other"));
        plugin.handle_events(&[Event::FileOpened(OTHER.into())], &host.invocation());
        assert_eq!(log.borrow().roots, ["/project", "/other"]);
    }

    #[test]
    fn counts_and_failures_are_per_project() {
        let host = setup();
        host.add_project("/other");
        host.add_file(OTHER, TEXT);
        let (mut plugin, _) = plugin(vec![
            Ok(response(vec![finding("vuln", "error", 2, "x")], vec![])),
            Err(SidecarError::unavailable("Could not start Node.js")),
        ]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(
            host.status_items()[STATUS].text,
            "Pkg Guard: 1 vulnerable · 0 updates"
        );

        // the other project fails: its window shows the failure ...
        host.set_project_root(Some("/other"));
        plugin.handle_events(&[Event::FileOpened(OTHER.into())], &host.invocation());
        assert_eq!(host.status_items()[STATUS].text, "Pkg Guard: scan failed");

        // ... and the first project's window still shows its own counts, not a sum and not the failure
        host.set_project_root(Some("/project"));
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(
            host.status_items()[STATUS].text,
            "Pkg Guard: 1 vulnerable · 0 updates"
        );
    }

    #[test]
    fn the_status_counts_one_project_not_the_sum() {
        let host = setup();
        host.add_project("/other");
        host.add_file(OTHER, TEXT);
        let (mut plugin, _) = plugin(vec![
            Ok(response(vec![finding("vuln", "error", 2, "x")], vec![])),
            ok(),
        ]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        host.set_project_root(Some("/other"));
        plugin.handle_events(&[Event::FileOpened(OTHER.into())], &host.invocation());
        assert_eq!(
            host.status_items()[STATUS].text,
            "Pkg Guard: 0 vulnerable · 0 updates"
        );
    }

    #[test]
    fn activation_publishes_what_is_stored_without_judging_it_by_the_global_settings() {
        let host = setup();
        // stored with the settings of a project-level override; activation has no window and sees global ones
        ScanStore::open().put(
            MANIFEST,
            "/project",
            Stamp::new(TEXT, "settings-of-the-project", ""),
            response(vec![finding("vuln", "error", 2, "x")], vec![]),
        );
        let (mut plugin, log) = plugin(vec![ok()]);
        plugin
            .activate(&host.context("albiummid.pkg-guard"))
            .unwrap();
        assert_eq!(host.diagnostics()[MANIFEST].len(), 1, "published as stored");
        assert!(log.borrow().scans.is_empty(), "activation never scans");
        // the first call with a window reads that window's settings and rescans, since they differ
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 1);
        assert!(host.diagnostics().get(MANIFEST).is_none_or(Vec::is_empty));
    }

    // -- an instance woken by a settings change (F2) ----------------------------------------------------

    #[test]
    fn a_settings_change_after_an_idle_reclaim_rescans_and_replaces_the_old_findings() {
        let host = setup();
        let (mut first, _) = plugin(vec![Ok(response(
            vec![finding("vuln", "error", 2, "old")],
            vec![],
        ))]);
        first.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(host.diagnostics()[MANIFEST].len(), 1);

        // idle reclaim: a new instance is woken by the settings-changed event
        host.set_setting("pkgGuard.preset", "\"quiet\"");
        let (mut second, log) = plugin(vec![ok()]);
        second
            .activate(&host.context("albiummid.pkg-guard"))
            .unwrap();
        second.handle_events(&[settings_changed_event()], &host.invocation());

        assert_eq!(
            log.borrow().scans.len(),
            1,
            "the manifest is scanned with the new settings"
        );
        assert_eq!(log.borrow().scans[0].2["minSeverity"], "high");
        assert!(
            host.diagnostics().get(MANIFEST).is_none_or(Vec::is_empty),
            "the old Findings are gone"
        );
        assert_eq!(
            host.status_items()[STATUS].text,
            "Pkg Guard: 0 vulnerable · 0 updates"
        );
    }

    #[test]
    fn a_settings_change_reaches_a_manifest_only_the_persisted_index_knows() {
        let host = setup();
        let (mut first, _) = plugin(vec![ok()]);
        first.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        host.set_setting("pkgGuard.preset", "\"quiet\"");
        // never activated: nothing restored in memory
        let (mut second, log) = plugin(vec![ok()]);
        second.handle_events(&[settings_changed_event()], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 1);
    }

    // -- when a stored result is stale (F4) ---------------------------------------------------------------

    #[test]
    fn a_lockfile_that_changed_without_an_event_makes_the_stored_result_stale() {
        let host = setup();
        host.add_file("/project/package-lock.json", "{\"v\":1}");
        let (mut plugin, log) = plugin(vec![ok(), ok()]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 1);
        // `git pull` changes only the lockfile while the IDE is closed; a new instance opens the manifest
        host.add_file("/project/package-lock.json", "{\"v\":2}");
        let (mut reopened, log2) = plugin_with(vec![ok()]);
        reopened.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(log2.borrow().scans.len(), 1);
    }

    #[test]
    fn removing_a_policy_file_makes_the_stored_result_stale() {
        let host = setup();
        host.add_file("/project/pkg-guard.json", "{\"suppressions\":[]}");
        let (mut plugin, log) = plugin(vec![ok(), ok()]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        host.add_file("/project/pkg-guard.json", "{}");
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 2);
    }

    #[test]
    fn a_result_older_than_the_refresh_interval_is_scanned_again_and_zero_turns_it_off() {
        let host = setup();
        let now = Rc::new(std::cell::Cell::new(1_000_000u64));
        let clock = now.clone();
        let log = Rc::new(RefCell::new(Log::default()));
        let backend = Scripted {
            log: log.clone(),
            results: RefCell::new(vec![ok(), ok(), ok()]),
            edit: None,
        };
        let mut plugin = PkgGuard::new(backend, ScanStore::open().with_clock(move || clock.get()));
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        now.set(1_000_000 + 5 * 3600);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 1, "6 hours is the default");
        now.set(1_000_000 + 7 * 3600);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 2);
        host.set_setting("pkgGuard.refreshIntervalHours", "0");
        now.set(1_000_000 + 700 * 3600);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 2, "0 means never");
    }

    #[test]
    fn an_old_result_is_still_shown_on_restore_and_queued_for_a_rescan() {
        let host = setup();
        let now = Rc::new(std::cell::Cell::new(1_000_000u64));
        let clock = now.clone();
        let backend = Scripted {
            results: RefCell::new(vec![Ok(response(
                vec![finding("vuln", "error", 2, "x")],
                vec![],
            ))]),
            ..Default::default()
        };
        let mut first = PkgGuard::new(
            backend,
            ScanStore::open().with_clock({
                let c = clock.clone();
                move || c.get()
            }),
        );
        first.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        reset_published(&host);
        now.set(1_000_000 + 10 * 3600);
        let log = Rc::new(RefCell::new(Log::default()));
        let backend = Scripted {
            log: log.clone(),
            results: RefCell::new(vec![ok()]),
            edit: None,
        };
        let mut second = PkgGuard::new(backend, ScanStore::open().with_clock(move || clock.get()));
        second
            .activate(&host.context("albiummid.pkg-guard"))
            .unwrap();
        assert_eq!(
            host.diagnostics()[MANIFEST].len(),
            1,
            "shown while it is stale"
        );
        assert!(log.borrow().scans.is_empty());
        second.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 1);
    }

    // -- a failed scan leaves nothing behind (F6) ---------------------------------------------------------

    #[test]
    fn a_scan_the_sidecar_rejects_clears_the_old_problems_and_the_stored_entry() {
        let host = setup();
        let (mut plugin, _) = plugin(vec![
            Ok(response(vec![finding("vuln", "error", 2, "x")], vec![])),
            Err(SidecarError::new(FailureKind::Request, "Unexpected token")),
        ]);
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
        assert_eq!(host.diagnostics()[MANIFEST].len(), 1);
        // the user saves invalid JSON
        host.add_file(MANIFEST, "{ nope");
        plugin.handle_events(&[Event::FileSaved(MANIFEST.into())], &host.invocation());
        assert!(
            host.diagnostics().get(MANIFEST).is_none_or(Vec::is_empty),
            "no Problems at wrong lines"
        );
        assert!(
            host.decorations()
                .get(&("pkg-guard".to_owned(), MANIFEST.to_owned()))
                .is_none_or(Vec::is_empty)
        );
        assert!(plugin.store.paths().is_empty());
        assert!(host.storage().is_empty());
    }

    // -- paths (L1, L2) -----------------------------------------------------------------------------------

    #[test]
    fn one_file_in_two_spellings_is_one_wanted_manifest_and_one_owner() {
        let mut wanted = Wanted::new();
        want(&mut wanted, "C:\\p\\package.json", false);
        want(&mut wanted, "c:/p/package.json", true);
        assert_eq!(wanted.len(), 1);
        assert!(wanted.values().next().unwrap().force, "forced if any asks");

        let _host = MockHost::install();
        let (mut plugin, _) = plugin(vec![]);
        plugin.store.put(
            "C:\\p\\a\\package.json",
            "C:\\p",
            Stamp::new("m", "s", ""),
            response(vec![], vec![]),
        );
        let owners = plugin.owners("c:/p/pnpm-lock.yaml");
        assert_eq!(owners, ["C:\\p\\a\\package.json", "c:/p/package.json"]);
    }

    #[test]
    fn a_rescan_keeps_a_manifest_the_search_did_not_return_and_forgets_only_a_missing_one() {
        let host = setup();
        for n in 0..(FIND_LIMIT + 5) {
            host.add_file(&format!("/project/p{n:04}/package.json"), "{}");
        }
        let project = host::invoking_project().unwrap();
        let returned: BTreeSet<String> = project
            .find_files("**/package.json", FIND_LIMIT)
            .unwrap()
            .into_iter()
            .collect();
        let skipped = (0..(FIND_LIMIT + 5))
            .map(|n| format!("/project/p{n:04}/package.json"))
            .find(|p| !returned.contains(p))
            .expect("the cap leaves some out");
        let gone = "/project/gone/package.json";
        let results = (0..FIND_LIMIT + 10).map(|_| ok()).collect();
        let (mut plugin, log) = plugin(results);
        for path in [skipped.as_str(), gone] {
            plugin.store.put(
                path,
                "/project",
                Stamp::new("{}", "s", ""),
                response(vec![finding("vuln", "error", 1, "x")], vec![]),
            );
        }
        plugin
            .run_command(RESCAN_COMMAND, &host.invocation(), None)
            .unwrap();
        let scanned: Vec<String> = log.borrow().scans.iter().map(|s| s.0.clone()).collect();
        assert!(scanned.contains(&skipped), "it is scanned along");
        assert!(plugin.store.paths().contains(&skipped), "and not forgotten");
        assert!(
            !plugin.store.paths().iter().any(|p| p == gone),
            "a missing one is"
        );
    }

    // -- paths ------------------------------------------------------------------------------------

    // -- the timed refresh --------------------------------------------------------------------------

    fn clocked(
        results: Vec<Result<ScanResponse, SidecarError>>,
    ) -> (
        PkgGuard<Scripted>,
        Rc<RefCell<Log>>,
        Rc<std::cell::Cell<u64>>,
    ) {
        let now = Rc::new(std::cell::Cell::new(1_000_000));
        let clock = now.clone();
        let (plugin, log) = plugin(results);
        let store = ScanStore::open().with_clock(move || clock.get());
        (PkgGuard::new(plugin.backend, store), log, now)
    }

    fn open(plugin: &mut PkgGuard<Scripted>, host: &MockHost) {
        plugin.handle_events(&[Event::FileOpened(MANIFEST.into())], &host.invocation());
    }

    #[test]
    fn an_idle_project_is_rescanned_when_its_result_expires() {
        let host = setup();
        let (mut plugin, log, now) = clocked(vec![ok(), ok()]);
        open(&mut plugin, &host);
        let id = refresh_timer_id("/project");
        assert_eq!(host.timers()[&id], (6 * 3600 + 1) * 1000);

        now.set(now.get() + 6 * 3600 + 1);
        let event = host.fire_timer(&id).unwrap();
        // a new instance, as after an idle reclaim
        let (other, other_log) = self::plugin(vec![ok()]);
        let clock = now.clone();
        let store = ScanStore::open().with_clock(move || clock.get());
        let mut woken = PkgGuard::new(other.backend, store);
        woken.handle_events(&[event], &host.invocation());
        assert_eq!(other_log.borrow().scans.len(), 1);
        assert_eq!(other_log.borrow().cleared, 1);
        assert_eq!(log.borrow().scans.len(), 1);
        assert_eq!(host.timers()[&id], (6 * 3600 + 1) * 1000, "set again");
    }

    #[test]
    fn a_timer_without_a_window_runs_nothing() {
        let host = setup();
        let (mut plugin, log, now) = clocked(vec![ok(), ok()]);
        open(&mut plugin, &host);
        now.set(now.get() + 7 * 3600);
        let event = host.fire_timer(&refresh_timer_id("/project")).unwrap();
        host.set_project_root(None);
        plugin.handle_events(&[event], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 1);
        assert!(host.timers().is_empty());
    }

    #[test]
    fn a_long_interval_is_reached_in_steps_of_a_day_and_zero_sets_no_timer() {
        let host = setup();
        host.set_setting("pkgGuard.refreshIntervalHours", "48");
        let (mut plugin, log, now) = clocked(vec![ok(), ok()]);
        open(&mut plugin, &host);
        let id = refresh_timer_id("/project");
        assert_eq!(host.timers()[&id], 86_400_000);
        now.set(now.get() + 86_400);
        let event = host.fire_timer(&id).unwrap();
        plugin.handle_events(&[event], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 1, "not due yet");
        assert_eq!(host.timers()[&id], 86_400_000);

        host.set_setting("pkgGuard.refreshIntervalHours", "0");
        plugin.handle_events(&[settings_changed_event()], &host.invocation());
        assert!(host.timers().is_empty());
    }

    #[test]
    fn a_suppression_that_lapses_is_noticed_by_the_timer_even_with_refresh_off() {
        let host = setup();
        host.set_setting("pkgGuard.refreshIntervalHours", "0");
        // the clock starts at 1 000 000 s: 1970-01-12T13:46:40Z
        host.set_setting(
            "pkgGuard.suppressions",
            r#"[{"kind":"package","id":"react","expires":"1970-01-12T14:46:40Z"}]"#,
        );
        let (mut plugin, log, now) = clocked(vec![ok(), ok()]);
        open(&mut plugin, &host);
        let id = refresh_timer_id("/project");
        assert_eq!(host.timers()[&id], 3600 * 1000);
        now.set(now.get() + 3600);
        let event = host.fire_timer(&id).unwrap();
        plugin.handle_events(&[event], &host.invocation());
        assert_eq!(log.borrow().scans.len(), 2);
        assert!(host.timers().is_empty());
    }

    #[test]
    fn closing_a_project_cancels_its_timer() {
        let host = setup();
        let (mut plugin, _, _) = clocked(vec![ok()]);
        open(&mut plugin, &host);
        assert_eq!(host.timers().len(), 1);
        plugin.handle_events(
            &[Event::ProjectClosed("/project".into())],
            &host.invocation(),
        );
        assert!(host.timers().is_empty());
    }

    #[test]
    fn path_helpers_handle_both_separators() {
        assert!(is_manifest("/a/package.json"));
        assert!(is_manifest("C:\\a\\package.json"));
        assert!(!is_manifest("/a/node_modules/b/package.json"));
        assert!(!is_manifest("C:\\a\\node_modules\\b\\package.json"));
        assert!(!is_manifest("/a/package.json.bak"));
        assert!(is_lockfile("/a/pnpm-lock.yaml") && is_lockfile("C:\\a\\bun.lockb"));
        assert!(!is_lockfile("/a/node_modules/x/yarn.lock"));
        assert_eq!(split_dir("C:\\a\\yarn.lock"), Some(("C:\\a", '\\')));
        assert_eq!(folder_name("/work/app/package.json"), "app");
        assert_eq!(folder_name("package.json"), "project");
        assert!(is_absolute("C:\\x") && is_absolute("/x") && !is_absolute("a/b"));
    }
}
