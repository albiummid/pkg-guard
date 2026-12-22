//! Last scan result per manifest, in memory and in the plugin's persistent key-value store (`host::storage`).
//!
//! The platform reclaims an idle instance after 5 minutes and drops everything in `self`, but diagnostics,
//! decorations and the status item are what the user looks at, and the editor providers answer only from
//! cache. So every result is also persisted, and a new instance publishes from it again on activation without
//! waiting for a scan.
//!
//! Each manifest has two storage entries, so that activation can list and filter without parsing a result:
//!
//! - `scanidx:<hash>`: a small index entry (path, project root, [`Stamp`], `scanned_at`, `last_seen`);
//! - `scan:<hash>`: the [`ScanResponse`] itself.
//!
//! Differences from the spec's `scans/<hash>.json`: the SDK can write plugin files but can neither create a
//! directory nor delete a file, so files could only ever be emptied and would pile up. Storage has
//! `keys(prefix)` and `delete`, which makes eviction real.
//!
//! A result is valid for the exact inputs it was computed from ([`Stamp`]): the manifest text, the settings sent
//! to the sidecar, and the adjacent lockfile(s) and `pkg-guard.json` (a `git pull` that changes only the lockfile
//! or removes a policy Suppression must not keep showing the old Findings). It also expires after
//! `pkgGuard.refreshIntervalHours`, because new advisories appear without any file changing.
//!
//! A mismatch never *forgets* anything: the entry stays until a scan replaces it, or a failed scan or a
//! deleted manifest removes it (together with what the host shows for it).

use crate::paths;
use crate::protocol::ScanResponse;
use openidea_plugin::{LogLevel, host};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const INDEX_PREFIX: &str = "scanidx:";
const RESULT_PREFIX: &str = "scan:";

/// A manifest not seen (found on disk, scanned or answered from the store) for this long is evicted.
pub const EVICT_AFTER_SECS: u64 = 30 * 24 * 3600;
/// `last_seen` is rewritten at most this often, so reading a manifest again does not write storage each time.
const TOUCH_EVERY_SECS: u64 = 24 * 3600;

/// What a result is valid for.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stamp {
    pub manifest_hash: String,
    pub settings_hash: String,
    /// The adjacent lockfile(s) and `pkg-guard.json` (see `scan::inputs_hash`).
    pub inputs_hash: String,
}

impl Stamp {
    /// The plugin's own version is part of the settings hash: a new plugin (new scanner, new rules, new result
    /// shape) must not keep showing what the old one computed.
    pub fn new(text: &str, settings: &str, inputs: &str) -> Self {
        Self {
            manifest_hash: hash(text),
            settings_hash: hash(&format!("{}\n{settings}", env!("CARGO_PKG_VERSION"))),
            inputs_hash: hash(inputs),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Index {
    /// As the host last reported it (what host calls need); the key is `paths::key` of it.
    path: String,
    root: String,
    #[serde(flatten)]
    stamp: Stamp,
    scanned_at: u64,
    last_seen: u64,
}

#[derive(Clone, Debug)]
struct Cached {
    index: Index,
    result: ScanResponse,
}

/// Stable 64-bit FNV-1a over bytes, as 16 hex digits. It names a storage entry and notices a changed file; it
/// protects nothing, and `DefaultHasher` is not stable across Rust versions, which the entries outlive.
pub fn hash_bytes(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

pub fn hash(text: &str) -> String {
    hash_bytes(text.as_bytes())
}

/// One persisted manifest, as activation sees it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Restored {
    pub path: String,
    pub root: String,
    pub manifest_hash: String,
}

pub struct ScanStore {
    memory: BTreeMap<String, Cached>,
    clock: Box<dyn Fn() -> u64>,
}

fn system_clock() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

impl Default for ScanStore {
    fn default() -> Self {
        Self::open()
    }
}

impl ScanStore {
    pub fn open() -> Self {
        Self {
            memory: BTreeMap::new(),
            clock: Box::new(system_clock),
        }
    }

    /// Seconds since the epoch come from `clock` (tests move it).
    pub fn with_clock(mut self, clock: impl Fn() -> u64 + 'static) -> Self {
        self.clock = Box::new(clock);
        self
    }

    /// Seconds since the epoch.
    pub fn now(&self) -> u64 {
        (self.clock)()
    }

    fn suffix(path: &str) -> String {
        hash(&paths::key(path))
    }

    fn index_key(path: &str) -> String {
        format!("{INDEX_PREFIX}{}", Self::suffix(path))
    }

    fn result_key(path: &str) -> String {
        format!("{RESULT_PREFIX}{}", Self::suffix(path))
    }

    fn read_index(path: &str) -> Option<Index> {
        let data = host::storage::get(&Self::index_key(path)).ok()??;
        let index: Index = serde_json::from_str(&data).ok()?;
        // Two paths with the same hash share an entry; the one the entry names is the one it belongs to.
        (paths::key(&index.path) == paths::key(path)).then_some(index)
    }

    fn read_result(path: &str) -> Option<ScanResponse> {
        let data = host::storage::get(&Self::result_key(path)).ok()??;
        serde_json::from_str(&data).ok()
    }

    /// The stored result of `path` when it was computed from `stamp`'s inputs and is younger than `max_age_secs`
    /// (`None`: never expires). Anything else is a miss, and the entry stays where it is.
    pub fn get(
        &mut self,
        path: &str,
        stamp: &Stamp,
        max_age_secs: Option<u64>,
    ) -> Option<ScanResponse> {
        let key = paths::key(path);
        let now = self.now();
        if !self.memory.contains_key(&key) {
            let index = Self::read_index(path)?;
            let result = Self::read_result(path)?;
            self.memory.insert(key.clone(), Cached { index, result });
        }
        let cached = self.memory.get_mut(&key)?;
        if cached.index.stamp != *stamp {
            return None;
        }
        if max_age_secs.is_some_and(|max| now.saturating_sub(cached.index.scanned_at) > max) {
            return None;
        }
        cached.path_seen(path);
        if now.saturating_sub(cached.index.last_seen) >= TOUCH_EVERY_SECS {
            cached.index.last_seen = now;
            let index = cached.index.clone();
            Self::write_index(&index);
        }
        Some(cached.result.clone())
    }

    /// The stored result of `path` and the hash of the text it was computed from, whatever its age: what the
    /// editor providers answer from. Loads it from storage when this instance has not yet.
    pub fn cached(&mut self, path: &str) -> Option<(String, &ScanResponse)> {
        let key = paths::key(path);
        if !self.memory.contains_key(&key) {
            let index = Self::read_index(path)?;
            let result = Self::read_result(path)?;
            self.memory.insert(key.clone(), Cached { index, result });
        }
        self.memory
            .get(&key)
            .map(|c| (c.index.stamp.manifest_hash.clone(), &c.result))
    }

    /// When each manifest below `root` was last scanned.
    pub fn scan_times(&self, root: &str) -> Vec<u64> {
        let mut found: BTreeMap<String, u64> = Self::persisted_indexes()
            .into_iter()
            .filter(|i| paths::is_within(&i.path, root))
            .map(|i| (paths::key(&i.path), i.scanned_at))
            .collect();
        for (key, cached) in &self.memory {
            if paths::is_within(&cached.index.path, root) {
                found.insert(key.clone(), cached.index.scanned_at);
            }
        }
        found.into_values().collect()
    }

    /// True when `path` has a stored result older than `max_age_secs`: what a rescan has to treat as a stale
    /// scanner cache too, since new advisories appear without any file changing. Call after a [`get`](Self::get)
    /// miss (which loads the entry).
    pub fn is_expired(&self, path: &str, max_age_secs: Option<u64>) -> bool {
        let Some(max) = max_age_secs else {
            return false;
        };
        self.memory
            .get(&paths::key(path))
            .is_some_and(|c| self.now().saturating_sub(c.index.scanned_at) > max)
    }

    fn write_index(index: &Index) {
        match serde_json::to_string(index) {
            Ok(data) => {
                if let Err(error) = host::storage::set(&Self::index_key(&index.path), &data) {
                    host::log(
                        LogLevel::Warn,
                        &format!("could not persist the scan of {}: {error}", index.path),
                    );
                }
            }
            Err(error) => host::log(
                LogLevel::Warn,
                &format!("could not encode the scan of {}: {error}", index.path),
            ),
        }
    }

    pub fn put(&mut self, path: &str, root: &str, stamp: Stamp, result: ScanResponse) {
        let now = self.now();
        let index = Index {
            path: path.to_owned(),
            root: root.to_owned(),
            stamp,
            scanned_at: now,
            last_seen: now,
        };
        match serde_json::to_string(&result) {
            Ok(data) => {
                if let Err(error) = host::storage::set(&Self::result_key(path), &data) {
                    host::log(
                        LogLevel::Warn,
                        &format!("could not persist the scan of {path}: {error}"),
                    );
                } else {
                    Self::write_index(&index);
                }
            }
            Err(error) => host::log(
                LogLevel::Warn,
                &format!("could not encode the scan of {path}: {error}"),
            ),
        }
        self.memory
            .insert(paths::key(path), Cached { index, result });
    }

    /// Forgets `path` in memory and in storage. True when something was stored for it.
    pub fn remove(&mut self, path: &str) -> bool {
        let had = self.memory.remove(&paths::key(path)).is_some()
            || host::storage::get(&Self::index_key(path))
                .ok()
                .flatten()
                .is_some();
        let _ = host::storage::delete(&Self::index_key(path));
        let _ = host::storage::delete(&Self::result_key(path));
        had
    }

    /// The manifests with a result in memory (as the host spelled them).
    pub fn paths(&self) -> Vec<String> {
        self.memory.values().map(|c| c.index.path.clone()).collect()
    }

    /// The results in memory of the manifests below `root`.
    pub fn results_in<'a>(&'a self, root: &'a str) -> impl Iterator<Item = &'a ScanResponse> {
        self.memory
            .values()
            .filter(move |c| paths::is_within(&c.index.path, root))
            .map(|c| &c.result)
    }

    /// Every manifest below `root` the store knows, in memory or persisted: where a settings change has to look,
    /// since a new instance has nothing in memory.
    pub fn known_paths(&self, root: &str) -> Vec<String> {
        let mut found: BTreeMap<String, String> = self
            .memory
            .iter()
            .filter(|(_, c)| paths::is_within(&c.index.path, root))
            .map(|(k, c)| (k.clone(), c.index.path.clone()))
            .collect();
        for index in Self::persisted_indexes() {
            if paths::is_within(&index.path, root) {
                found.entry(paths::key(&index.path)).or_insert(index.path);
            }
        }
        found.into_values().collect()
    }

    fn persisted_indexes() -> Vec<Index> {
        let keys = host::storage::keys(INDEX_PREFIX).unwrap_or_default();
        keys.into_iter()
            .filter_map(|key| {
                let data = host::storage::get(&key).ok()??;
                match serde_json::from_str::<Index>(&data) {
                    Ok(index) => Some(index),
                    Err(_) => {
                        // Unreadable: nothing can ever use it.
                        let _ = host::storage::delete(&key);
                        None
                    }
                }
            })
            .collect()
    }

    /// Loads what a new instance publishes again: the persisted manifests below one of `roots`, newest scan first,
    /// at most `limit` of them. Entries not seen for [`EVICT_AFTER_SECS`] are deleted. The filter by open project
    /// comes *before* the limit, and each result is parsed once, here, into memory.
    ///
    /// `deadline` bounds the parsing (activation has 5 s): once it has passed, the rest is left in storage, where
    /// the first event for a manifest finds it again.
    pub fn restore(
        &mut self,
        roots: &[String],
        limit: usize,
        deadline: std::time::Instant,
    ) -> Vec<Restored> {
        let now = self.now();
        let mut candidates = Vec::new();
        for index in Self::persisted_indexes() {
            if now.saturating_sub(index.last_seen) > EVICT_AFTER_SECS {
                self.remove(&index.path);
                continue;
            }
            if roots.iter().any(|root| paths::is_within(&index.path, root)) {
                candidates.push(index);
            }
        }
        candidates.sort_by(|a, b| b.scanned_at.cmp(&a.scanned_at).then(a.path.cmp(&b.path)));
        let mut restored = Vec::new();
        for index in candidates {
            if restored.len() >= limit || std::time::Instant::now() >= deadline {
                break;
            }
            let Some(result) = Self::read_result(&index.path) else {
                // An index without a readable result is half an entry: drop it.
                self.remove(&index.path);
                continue;
            };
            restored.push(Restored {
                path: index.path.clone(),
                root: index.root.clone(),
                manifest_hash: index.stamp.manifest_hash.clone(),
            });
            self.memory
                .insert(paths::key(&index.path), Cached { index, result });
        }
        restored
    }

    /// The result of `path` in memory, whatever it was computed from (restore publishes it as it is).
    pub fn peek(&self, path: &str) -> Option<&ScanResponse> {
        self.memory.get(&paths::key(path)).map(|c| &c.result)
    }
}

impl Cached {
    /// Keeps the spelling the host used last, so host calls are made with the path it knows.
    fn path_seen(&mut self, path: &str) {
        if self.index.path != path {
            self.index.path = path.to_owned();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Pm;
    use openidea_plugin::mock::MockHost;
    use std::cell::Cell;
    use std::rc::Rc;

    fn response(source: &str) -> ScanResponse {
        ScanResponse {
            ecosystem: "npm".into(),
            lock: "none".into(),
            pm: Pm {
                name: "npm".into(),
                install_cmd: "npm install".into(),
                override_section: "overrides".into(),
                root: None,
            },
            source: source.into(),
            ..Default::default()
        }
    }

    const PATH: &str = "/project/package.json";
    const ROOT: &str = "/project";

    fn stamp(text: &str) -> Stamp {
        Stamp::new(text, "s", "")
    }

    #[test]
    fn hash_is_stable() {
        assert_eq!(hash(""), "cbf29ce484222325");
        assert_eq!(hash("a"), "af63dc4c8601ec8c");
        assert_ne!(hash("{\"a\":1}"), hash("{\"a\":2}"));
    }

    #[test]
    fn a_result_is_valid_only_for_the_inputs_it_was_computed_from_and_a_miss_forgets_nothing() {
        let _host = MockHost::install();
        let mut store = ScanStore::open();
        store.put(PATH, ROOT, stamp("{\"a\":1}"), response("osv"));
        assert_eq!(
            store.get(PATH, &stamp("{\"a\":1}"), None).unwrap().source,
            "osv"
        );
        assert!(store.get(PATH, &stamp("{\"a\":2}"), None).is_none());
        let lock_changed = Stamp::new("{\"a\":1}", "s", "yarn.lock:2");
        assert!(store.get(PATH, &lock_changed, None).is_none());
        let settings_changed = Stamp::new("{\"a\":1}", "other", "");
        assert!(store.get(PATH, &settings_changed, None).is_none());
        // the entry is still there for whoever needs to clear what it published
        assert_eq!(store.paths(), [PATH]);
        assert!(store.get(PATH, &stamp("{\"a\":1}"), None).is_some());
    }

    #[test]
    fn a_result_expires_after_the_refresh_interval() {
        let _host = MockHost::install();
        let now = Rc::new(Cell::new(1_000));
        let clock = now.clone();
        let mut store = ScanStore::open().with_clock(move || clock.get());
        store.put(PATH, ROOT, stamp("m"), response("osv"));
        now.set(1_000 + 3_600);
        assert!(store.get(PATH, &stamp("m"), Some(2 * 3_600)).is_some());
        now.set(1_000 + 3 * 3_600);
        assert!(store.get(PATH, &stamp("m"), Some(2 * 3_600)).is_none());
        assert!(
            store.get(PATH, &stamp("m"), None).is_some(),
            "0 hours turns expiry off"
        );
    }

    #[test]
    fn a_new_instance_reads_the_stored_result_and_checks_the_stamp_there_too() {
        let _host = MockHost::install();
        ScanStore::open().put(PATH, ROOT, stamp("manifest"), response("audit"));
        let mut reopened = ScanStore::open();
        assert_eq!(
            reopened.get(PATH, &stamp("manifest"), None).unwrap().source,
            "audit"
        );
        assert!(
            ScanStore::open()
                .get(PATH, &stamp("different"), None)
                .is_none()
        );
    }

    #[test]
    fn remove_deletes_both_storage_entries() {
        let host = MockHost::install();
        let mut store = ScanStore::open();
        store.put(PATH, ROOT, stamp("m"), response("osv"));
        assert_eq!(host.storage().len(), 2);
        assert!(store.remove(PATH));
        assert!(!store.remove(PATH));
        assert!(host.storage().is_empty(), "nothing is left behind");
        assert!(ScanStore::open().get(PATH, &stamp("m"), None).is_none());
    }

    #[test]
    fn spellings_of_one_path_are_one_entry() {
        let host = MockHost::install();
        let mut store = ScanStore::open();
        store.put("C:\\p\\package.json", "C:\\p", stamp("m"), response("osv"));
        assert!(store.get("c:/p/package.json", &stamp("m"), None).is_some());
        store.put("c:/p/package.json", "c:/p", stamp("m"), response("osv"));
        assert_eq!(store.paths().len(), 1);
        assert_eq!(host.storage().len(), 2);
        assert_eq!(store.known_paths("c:/p/"), ["c:/p/package.json"]);
    }

    #[test]
    fn restore_filters_by_open_root_before_it_limits_newest_first_and_evicts_the_old() {
        let _host = MockHost::install();
        let now = Rc::new(Cell::new(10_000_000));
        let clock = now.clone();
        let mut store = ScanStore::open().with_clock({
            let clock = clock.clone();
            move || clock.get()
        });
        // 5 manifests of a project that is not open, scanned later than the two that are
        now.set(10_000_100);
        for n in 0..2 {
            store.put(
                &format!("/open/p{n}/package.json"),
                "/open",
                stamp("m"),
                response("osv"),
            );
        }
        now.set(10_000_200);
        for n in 0..5 {
            store.put(
                &format!("/closed/p{n}/package.json"),
                "/closed",
                stamp("m"),
                response("osv"),
            );
        }
        // and one nobody has seen for longer than the eviction age
        now.set(10_000_000 - EVICT_AFTER_SECS - 10);
        store.put(
            "/open/old/package.json",
            "/open",
            stamp("m"),
            response("osv"),
        );
        now.set(10_000_300);

        let mut fresh = ScanStore::open().with_clock(move || clock.get());
        let restored = fresh.restore(&["/open".to_owned()], 2, far());
        let paths: Vec<_> = restored.iter().map(|r| r.path.as_str()).collect();
        assert_eq!(paths, ["/open/p0/package.json", "/open/p1/package.json"]);
        assert!(fresh.peek("/open/p0/package.json").is_some());
        assert!(
            fresh.peek("/closed/p0/package.json").is_none(),
            "other projects are not loaded"
        );
        assert!(
            ScanStore::open()
                .with_clock(|| 10_000_300)
                .known_paths("/open")
                .iter()
                .all(|p| !p.contains("old")),
            "the entry nobody saw for a month is deleted"
        );
    }

    fn far() -> std::time::Instant {
        std::time::Instant::now() + std::time::Duration::from_secs(3600)
    }

    #[test]
    fn restore_stops_at_its_deadline_and_leaves_the_rest_in_storage() {
        let host = MockHost::install();
        let mut store = ScanStore::open();
        for n in 0..3 {
            store.put(
                &format!("/open/p{n}/package.json"),
                "/open",
                stamp("m"),
                response("osv"),
            );
        }
        let mut fresh = ScanStore::open();
        let past = std::time::Instant::now();
        assert!(fresh.restore(&["/open".to_owned()], 10, past).is_empty());
        assert!(fresh.peek("/open/p0/package.json").is_none());
        // not lost: a read of the entry still finds it
        let found = fresh.get("/open/p0/package.json", &stamp("m"), None);
        assert!(found.is_some());
        drop(host);
    }

    #[test]
    fn a_result_stored_by_another_plugin_version_is_not_valid() {
        let _host = MockHost::install();
        let ours = Stamp::new("text", "settings", "inputs");
        let mut theirs = ours.clone();
        theirs.settings_hash = hash("settings");
        assert_ne!(ours, theirs, "the stamp carries the plugin version");
        assert_eq!(
            ours.settings_hash,
            hash(&format!("{}\nsettings", env!("CARGO_PKG_VERSION")))
        );
        let mut store = ScanStore::open();
        store.put(PATH, ROOT, theirs, response("osv"));
        assert!(store.get(PATH, &ours, None).is_none());
    }

    #[test]
    fn a_result_past_its_age_is_expired_even_when_the_inputs_match() {
        let _host = MockHost::install();
        let now = std::rc::Rc::new(std::cell::Cell::new(1_000u64));
        let clock = now.clone();
        let mut store = ScanStore::open().with_clock(move || clock.get());
        store.put(PATH, ROOT, stamp("m"), response("osv"));
        assert!(!store.is_expired(PATH, Some(100)));
        now.set(1_200);
        assert!(store.is_expired(PATH, Some(100)));
        assert!(!store.is_expired(PATH, None), "zero turns the refresh off");
        assert!(!store.is_expired("/nothing/package.json", Some(100)));
    }

    #[test]
    fn a_corrupt_entry_is_a_miss_and_is_dropped_by_restore() {
        let host = MockHost::install();
        let mut store = ScanStore::open();
        store.put(PATH, ROOT, stamp("m"), response("osv"));
        let result_key = ScanStore::result_key(PATH);
        host::storage::set(&result_key, "{not json").unwrap();
        assert!(ScanStore::open().get(PATH, &stamp("m"), None).is_none());
        assert!(
            ScanStore::open()
                .restore(&[ROOT.to_owned()], 10, far())
                .is_empty()
        );
        assert!(host.storage().is_empty());
    }
}
