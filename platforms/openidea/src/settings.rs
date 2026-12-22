//! Plugin settings, and the `Settings` object the sidecar's `scan` expects (`src/types/scan.ts`).
//!
//! `settings.schema.json` is generated from VS Code's `contributes.configuration`, so the keys keep the
//! `pkgGuard.` prefix. OpenIDEA settings always have a default of their own type, so VS Code's "unset"
//! options (no default: follow the preset) cannot be expressed as null. The generator turns them into
//! string enums whose first value, `preset`, means unset, and booleans into `preset | on | off`. This
//! module maps them back, exactly as `Settings.kt` `forSidecar` sees them.

use serde::Serialize;
use serde_json::{Value, json};

/// A Suppression row as the sidecar takes it (`src/types/suppression.ts`).
#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
pub struct Suppression {
    pub kind: String,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires: Option<String>,
}

/// The four options a preset decides, with the user's explicit choices on top.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Resolved {
    pub min_severity: String,
    pub enable_outdated: bool,
    pub show_major_updates: bool,
    pub check_sync: bool,
}

const SEVERITIES: [&str; 4] = ["low", "moderate", "high", "critical"];

/// Mirrors `PRESET_SETTINGS` of `src/analysis/presets.ts`. An unknown preset is `strict`, the default.
pub fn resolve(
    preset: Option<&str>,
    min_severity: Option<&str>,
    enable_outdated: Option<bool>,
    show_major_updates: Option<bool>,
    check_sync: Option<bool>,
) -> Resolved {
    let (min, outdated, major, sync) = match preset {
        Some("quiet") => ("high", false, false, false),
        Some("balanced") => ("moderate", true, false, true),
        _ => ("low", true, true, true),
    };
    Resolved {
        min_severity: min_severity
            .filter(|s| SEVERITIES.contains(s))
            .unwrap_or(min)
            .to_owned(),
        enable_outdated: enable_outdated.unwrap_or(outdated),
        show_major_updates: show_major_updates.unwrap_or(major),
        check_sync: check_sync.unwrap_or(sync),
    }
}

/// `"on"` / `"off"` are explicit; `"preset"`, anything else, and a missing value are unset. A real boolean
/// is accepted too, so a settings file written by hand or by an older schema still works.
pub fn tri_state(value: Option<&Value>) -> Option<bool> {
    match value? {
        Value::String(text) => match text.as_str() {
            "on" => Some(true),
            "off" => Some(false),
            _ => None,
        },
        Value::Bool(flag) => Some(*flag),
        _ => None,
    }
}

/// `"preset"` (and anything that is not a Severity) is unset.
pub fn severity_choice(value: Option<&Value>) -> Option<String> {
    value?
        .as_str()
        .filter(|s| SEVERITIES.contains(s))
        .map(str::to_owned)
}

/// A non-empty string. Table columns default to `""`, which must mean "not set": an empty `expires`
/// is not a date, and the sidecar counts a value that is not a date as already expired.
fn non_empty(value: Option<&Value>) -> Option<String> {
    value?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Rows of the Suppressions table. A row that is not usable (no id, unknown kind) is skipped on its own;
/// one half-edited row must not drop the others.
pub fn parse_suppressions(value: Option<&Value>) -> Vec<Suppression> {
    let Some(Value::Array(rows)) = value else {
        return Vec::new();
    };
    rows.iter()
        .filter_map(|row| {
            let kind = non_empty(row.get("kind"))?;
            if kind != "advisory" && kind != "package" {
                return None;
            }
            Some(Suppression {
                kind,
                id: non_empty(row.get("id"))?,
                reason: non_empty(row.get("reason")),
                expires: non_empty(row.get("expires")),
            })
        })
        .collect()
}

fn string_list(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::Array(items)) => items.iter().filter_map(|v| non_empty(Some(v))).collect(),
        _ => Vec::new(),
    }
}

/// One setting as JSON, or `None` when the host has none. The host returns JSON text.
fn get(key: &str) -> Option<Value> {
    serde_json::from_str(&openidea_plugin::host::setting(key)?).ok()
}

/// The registry as VS Code sends it: `c.get('registry', 'https://registry.npmjs.org')` hands the configured string
/// over as it is, *including an empty one*. The core then treats an empty registry as unusable (`resolveRegistry`
/// finds no URL, so no package is looked up, unless a `.npmrc` maps its scope). Same here: an empty field is not
/// silently turned into the public registry, because that would send queries a user who cleared the field to
/// stop them did not agree to. Only a setting that is missing or not a string gets the default.
fn registry(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        _ => DEFAULT_REGISTRY.into(),
    }
}

const DEFAULT_REGISTRY: &str = "https://registry.npmjs.org";

/// `pkgGuard.refreshIntervalHours`: results older than this are stale (rescanned on the next event). `None` when
/// it is 0, which turns the refresh off, as in VS Code (capped at 168).
pub fn refresh_interval_secs() -> Option<u64> {
    let hours = get("pkgGuard.refreshIntervalHours")
        .and_then(|v| v.as_f64())
        .unwrap_or(6.0)
        .clamp(0.0, 168.0);
    (hours > 0.0).then_some((hours * 3600.0) as u64)
}

/// `pkgGuard.installAfterFix`: `ask` (the default), `auto` or `never`.
pub fn install_after_fix() -> String {
    get("pkgGuard.installAfterFix")
        .and_then(|v| v.as_str().map(str::to_owned))
        .filter(|v| v == "auto" || v == "never")
        .unwrap_or_else(|| "ask".into())
}

/// `pkgGuard.importWarnings`, on unless switched off.
pub fn import_warnings() -> bool {
    get("pkgGuard.importWarnings")
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

/// The user's settings as the invoking window sees them (project over global), as the sidecar's `Settings`
/// object, *without* the trust fields: those come from [`with_trust`], from what the host's trust check said
/// when the sidecar was started. `auditFallback` here is only the user's wish.
pub fn read() -> Value {
    let key = |name: &str| get(&format!("pkgGuard.{name}"));
    let resolved = resolve(
        key("preset").as_ref().and_then(Value::as_str),
        severity_choice(key("minSeverity").as_ref()).as_deref(),
        tri_state(key("enableOutdated").as_ref()),
        tri_state(key("showMajorUpdates").as_ref()),
        tri_state(key("checkSync").as_ref()),
    );
    let flag = |name: &str, default: bool| key(name).and_then(|v| v.as_bool()).unwrap_or(default);
    json!({
        "enableVulnerabilities": flag("enableVulnerabilities", true),
        "checkTransitive": flag("checkTransitive", true),
        "enableOutdated": resolved.enable_outdated,
        "showMajorUpdates": resolved.show_major_updates,
        "checkSync": resolved.check_sync,
        "minSeverity": resolved.min_severity,
        "auditFallback": flag("auditFallback", true),
        "registry": registry(key("registry").as_ref()),
        "ignoredAdvisories": string_list(key("ignoredAdvisories").as_ref()),
        "ignoredPackages": string_list(key("ignoredPackages").as_ref()),
        "suppressions": parse_suppressions(key("suppressions").as_ref()),
    })
}

/// Adds the trust fields. `trusted` is false when processes are forbidden: the audit fallback (`yarn audit` /
/// `npm audit` run code from the project) is then off, and the project's `.npmrc` is not read.
pub fn with_trust(mut settings: Value, trusted: bool) -> Value {
    let wanted = settings["auditFallback"].as_bool().unwrap_or(true);
    settings["auditFallback"] = json!(wanted && trusted);
    settings["trusted"] = json!(trusted);
    settings
}

/// [`read`] with trust applied.
pub fn for_sidecar(trusted: bool) -> Value {
    with_trust(read(), trusted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use openidea_plugin::mock::MockHost;

    #[test]
    fn preset_values_match_the_core_table() {
        let quiet = resolve(Some("quiet"), None, None, None, None);
        assert_eq!(
            (
                quiet.min_severity.as_str(),
                quiet.enable_outdated,
                quiet.show_major_updates,
                quiet.check_sync
            ),
            ("high", false, false, false)
        );
        let balanced = resolve(Some("balanced"), None, None, None, None);
        assert_eq!(
            (
                balanced.min_severity.as_str(),
                balanced.enable_outdated,
                balanced.show_major_updates,
                balanced.check_sync
            ),
            ("moderate", true, false, true)
        );
        for preset in [Some("strict"), None, Some("nonsense")] {
            let strict = resolve(preset, None, None, None, None);
            assert_eq!(
                (
                    strict.min_severity.as_str(),
                    strict.enable_outdated,
                    strict.show_major_updates,
                    strict.check_sync
                ),
                ("low", true, true, true)
            );
        }
    }

    #[test]
    fn explicit_options_override_the_preset_for_that_option_only() {
        let value = resolve(
            Some("quiet"),
            Some("critical"),
            Some(true),
            None,
            Some(true),
        );
        assert_eq!(value.min_severity, "critical");
        assert!(value.enable_outdated);
        assert!(!value.show_major_updates);
        assert!(value.check_sync);
    }

    #[test]
    fn tri_state_maps_on_off_and_preset() {
        assert_eq!(tri_state(Some(&json!("on"))), Some(true));
        assert_eq!(tri_state(Some(&json!("off"))), Some(false));
        assert_eq!(tri_state(Some(&json!("preset"))), None);
        assert_eq!(tri_state(Some(&json!("garbage"))), None);
        assert_eq!(tri_state(Some(&json!(true))), Some(true));
        assert_eq!(tri_state(Some(&json!(null))), None);
        assert_eq!(tri_state(None), None);
    }

    #[test]
    fn severity_preset_is_unset() {
        assert_eq!(severity_choice(Some(&json!("preset"))), None);
        assert_eq!(severity_choice(Some(&json!("high"))), Some("high".into()));
        assert_eq!(severity_choice(Some(&json!("severe"))), None);
        assert_eq!(severity_choice(None), None);
    }

    #[test]
    fn defaults_of_the_generated_schema_give_the_strict_preset() {
        let host = MockHost::install();
        for key in [
            "enableOutdated",
            "showMajorUpdates",
            "checkSync",
            "minSeverity",
        ] {
            host.set_setting(&format!("pkgGuard.{key}"), "\"preset\"");
        }
        host.set_setting("pkgGuard.preset", "\"strict\"");
        let value = for_sidecar(true);
        assert_eq!(value["minSeverity"], "low");
        assert_eq!(value["enableOutdated"], true);
        assert_eq!(value["showMajorUpdates"], true);
        assert_eq!(value["checkSync"], true);
        assert_eq!(value["registry"], "https://registry.npmjs.org");
        assert_eq!(value["trusted"], true);
    }

    #[test]
    fn sidecar_settings_apply_preset_explicit_choices_and_trust() {
        let host = MockHost::install();
        host.set_setting("pkgGuard.preset", "\"quiet\"");
        host.set_setting("pkgGuard.enableOutdated", "\"on\"");
        host.set_setting("pkgGuard.checkSync", "\"preset\"");
        host.set_setting("pkgGuard.minSeverity", "\"preset\"");
        host.set_setting("pkgGuard.checkTransitive", "false");
        host.set_setting("pkgGuard.registry", "\"https://npm.example.com\"");
        host.set_setting("pkgGuard.ignoredAdvisories", r#"["GHSA-1", ""]"#);
        host.set_setting("pkgGuard.ignoredPackages", r#"["left-pad"]"#);
        let value = for_sidecar(false);
        assert_eq!(value["minSeverity"], "high");
        assert_eq!(value["enableOutdated"], true);
        assert_eq!(value["showMajorUpdates"], false);
        assert_eq!(value["checkSync"], false);
        assert_eq!(value["checkTransitive"], false);
        assert_eq!(value["enableVulnerabilities"], true);
        assert_eq!(value["auditFallback"], false, "untrusted: no audit CLI");
        assert_eq!(value["trusted"], false);
        assert_eq!(value["registry"], "https://npm.example.com");
        assert_eq!(value["ignoredAdvisories"], json!(["GHSA-1"]));
        assert_eq!(value["ignoredPackages"], json!(["left-pad"]));
        assert_eq!(for_sidecar(true)["auditFallback"], true);
    }

    #[test]
    fn an_empty_registry_is_passed_on_as_vs_code_does_and_only_a_missing_one_defaults() {
        let host = MockHost::install();
        assert_eq!(read()["registry"], "https://registry.npmjs.org");
        host.set_setting("pkgGuard.registry", "\"\"");
        assert_eq!(read()["registry"], "");
        host.set_setting("pkgGuard.registry", "42");
        assert_eq!(read()["registry"], "https://registry.npmjs.org");
    }

    #[test]
    fn read_carries_no_trust_and_with_trust_decides_it() {
        let _host = MockHost::install();
        let base = read();
        assert!(base.get("trusted").is_none());
        assert_eq!(with_trust(base.clone(), true)["trusted"], true);
        assert_eq!(with_trust(base.clone(), true)["auditFallback"], true);
        assert_eq!(with_trust(base, false)["auditFallback"], false);
    }

    #[test]
    fn the_refresh_interval_is_in_hours_and_zero_turns_it_off() {
        let host = MockHost::install();
        assert_eq!(refresh_interval_secs(), Some(6 * 3600));
        host.set_setting("pkgGuard.refreshIntervalHours", "0");
        assert_eq!(refresh_interval_secs(), None);
        host.set_setting("pkgGuard.refreshIntervalHours", "1000");
        assert_eq!(refresh_interval_secs(), Some(168 * 3600));
    }

    #[test]
    fn suppression_rows_drop_empty_columns_and_unusable_rows() {
        let host = MockHost::install();
        host.set_setting(
            "pkgGuard.suppressions",
            r#"[
              {"kind":"advisory","id":"GHSA-1","reason":"","expires":""},
              {"kind":"package","id":" left ","reason":"vendored","expires":"2030-01-01"},
              {"kind":"","id":"GHSA-2"},
              {"kind":"advisory","id":""},
              {"kind":"other","id":"x"}
            ]"#,
        );
        let value = for_sidecar(true);
        assert_eq!(
            value["suppressions"],
            json!([
                {"kind": "advisory", "id": "GHSA-1"},
                {"kind": "package", "id": "left", "reason": "vendored", "expires": "2030-01-01"},
            ])
        );
    }

    #[test]
    fn missing_settings_fall_back_to_the_documented_defaults() {
        let _host = MockHost::install();
        let value = for_sidecar(true);
        assert_eq!(value["enableVulnerabilities"], true);
        assert_eq!(value["minSeverity"], "low");
        assert_eq!(value["suppressions"], json!([]));
    }
}
