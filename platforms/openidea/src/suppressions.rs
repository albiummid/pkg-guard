//! Suppressions added from a quick fix. Plugin settings are read-only, so they live in `host::storage`, one list
//! per project, and are appended to the `pkgGuard.suppressions` setting before every scan. The sidecar combines
//! them with the Policy file's (ADR-0002): a Suppression from any source hides its Finding while it is active, so
//! nothing here has to decide which one wins.
//!
//! The sidecar alone decides whether a Suppression has expired. The dates are read here only to know *when* to
//! scan again, so that a lapsed one brings its Finding back.

use crate::paths;
use crate::settings::{Suppression, parse_suppressions};
use crate::store::hash;
use openidea_plugin::{Error, host};
use serde_json::{Value, json};

const PREFIX: &str = "suppressions:";
const DAY_SECS: u64 = 24 * 3600;

fn storage_key(root: &str) -> String {
    format!("{PREFIX}{}", hash(&paths::key(root)))
}

/// What was suppressed from quick fixes in the project at `root`.
pub fn stored(root: &str) -> Vec<Suppression> {
    let value = host::storage::get(&storage_key(root))
        .ok()
        .flatten()
        .and_then(|data| serde_json::from_str::<Value>(&data).ok());
    parse_suppressions(value.as_ref())
}

fn save(root: &str, list: &[Suppression]) -> Result<(), Error> {
    if list.is_empty() {
        return host::storage::delete(&storage_key(root));
    }
    let data = serde_json::to_string(list).map_err(|e| Error::Failed(e.to_string()))?;
    host::storage::set(&storage_key(root), &data)
}

/// Adds `suppression`, replacing an earlier one for the same Advisory or package.
pub fn add(root: &str, suppression: Suppression) -> Result<(), Error> {
    let mut list = stored(root);
    list.retain(|s| (&s.kind, &s.id) != (&suppression.kind, &suppression.id));
    list.push(suppression);
    save(root, &list)
}

pub fn remove(root: &str, kind: &str, id: &str) -> Result<(), Error> {
    let mut list = stored(root);
    list.retain(|s| s.kind != kind || s.id != id);
    save(root, &list)
}

/// `settings` (from `settings::read`) with the stored Suppressions of `root` appended to the setting's.
pub fn merge(mut settings: Value, root: &str) -> Value {
    let mut all = parse_suppressions(settings.get("suppressions"));
    for own in stored(root) {
        if !all.contains(&own) {
            all.push(own);
        }
    }
    settings["suppressions"] = json!(all);
    settings
}

/// The expiry dates of `settings`' Suppressions as seconds since the epoch.
fn expiries(settings: &Value) -> impl Iterator<Item = (Suppression, u64)> {
    parse_suppressions(settings.get("suppressions"))
        .into_iter()
        .filter_map(|s| {
            let at = parse_expiry(s.expires.as_deref()?)?;
            Some((s, at))
        })
}

/// Names the Suppressions that have lapsed by `now`. Part of a stored result's stamp: when one lapses, the
/// result computed while it still applied no longer matches.
pub fn lapsed(settings: &Value, now: u64) -> String {
    expiries(settings)
        .filter(|(_, at)| *at <= now)
        .map(|(s, at)| format!("\nlapsed:{}:{}:{at}", s.kind, s.id))
        .collect()
}

/// When the next still active Suppression lapses.
pub fn next_expiry(settings: &Value, now: u64) -> Option<u64> {
    expiries(settings)
        .map(|(_, at)| at)
        .filter(|at| *at > now)
        .min()
}

/// `YYYY-MM-DD` (UTC midnight) or `YYYY-MM-DDTHH:MM[:SS[.fff]]` with `Z` or `±HH:MM`. The plugin runs without
/// a time zone, so a time without one is read as UTC here (the sidecar reads it as local time, and it is the
/// sidecar that decides what is hidden). `None` for anything else.
pub fn parse_expiry(text: &str) -> Option<u64> {
    fn number(text: &str) -> Option<i64> {
        (!text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()))
            .then(|| text.parse().ok())
            .flatten()
    }
    let (date, time) = match text.split_once('T') {
        Some((date, time)) => (date, Some(time)),
        None => (text, None),
    };
    let mut parts = date.split('-');
    let (year, month, day) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || year.len() != 4 || month.len() != 2 || day.len() != 2 {
        return None;
    }
    let (month, day) = (number(month)?, number(day)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut secs = days_from_civil(number(year)?, month, day) * DAY_SECS as i64;
    if let Some(time) = time {
        let (clock, offset) = match time.find(['Z', '+', '-']) {
            Some(at) => time.split_at(at),
            None => (time, ""),
        };
        let mut fields = clock.split(':');
        let hours = number(fields.next()?)?;
        let minutes = number(fields.next()?)?;
        let seconds = match fields.next() {
            Some(s) => number(s.split('.').next()?)?,
            None => 0,
        };
        if fields.next().is_some() || hours > 24 || minutes > 59 || seconds > 59 {
            return None;
        }
        secs += hours * 3600 + minutes * 60 + seconds;
        if !offset.is_empty() && offset != "Z" {
            let (h, m) = offset.get(1..)?.split_once(':')?;
            let delta = number(h)? * 3600 + number(m)? * 60;
            secs -= if offset.starts_with('-') {
                -delta
            } else {
                delta
            };
        }
    }
    u64::try_from(secs).ok()
}

/// Days since 1970-01-01 (Howard Hinnant's `days_from_civil`).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let of_era = year - era * 400;
    let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = of_era * 365 + of_era / 4 - of_era / 100 + of_year;
    era * 146_097 + day_of_era - 719_468
}

/// The inverse: an ISO 8601 instant in UTC.
pub fn iso(secs: u64) -> String {
    let z = (secs / DAY_SECS) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z - era * 146_097;
    let of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let of_year = day_of_era - (365 * of_era + of_era / 4 - of_era / 100);
    let mp = (5 * of_year + 2) / 153;
    let day = of_year - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = of_era + era * 400 + i64::from(month <= 2);
    let rest = secs % DAY_SECS;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rest / 3600,
        rest % 3600 / 60,
        rest % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use openidea_plugin::mock::MockHost;

    fn suppression(kind: &str, id: &str, expires: Option<&str>) -> Suppression {
        Suppression {
            kind: kind.into(),
            id: id.into(),
            reason: None,
            expires: expires.map(str::to_owned),
        }
    }

    #[test]
    fn stored_suppressions_are_per_project_and_replace_the_same_target() {
        let _host = MockHost::install();
        add("/a", suppression("advisory", "GHSA-1", None)).unwrap();
        add("/a/", suppression("advisory", "GHSA-1", Some("2030-01-01"))).unwrap();
        add("/a", suppression("package", "left", None)).unwrap();
        assert_eq!(stored("/a").len(), 2);
        assert!(stored("/b").is_empty());
        remove("/a", "advisory", "GHSA-1").unwrap();
        assert_eq!(stored("/a"), [suppression("package", "left", None)]);
        remove("/a", "package", "left").unwrap();
        assert!(host::storage::keys(PREFIX).unwrap().is_empty());
    }

    #[test]
    fn merge_keeps_both_sources_each_with_its_own_expiry() {
        let _host = MockHost::install();
        add("/a", suppression("advisory", "GHSA-1", Some("2030-01-01"))).unwrap();
        add("/a", suppression("package", "left", None)).unwrap();
        let settings = json!({"suppressions": [
            {"kind": "advisory", "id": "GHSA-1", "expires": "2020-01-01"},
            {"kind": "package", "id": "left"},
        ]});
        assert_eq!(
            merge(settings, "/a")["suppressions"],
            json!([
                {"kind": "advisory", "id": "GHSA-1", "expires": "2020-01-01"},
                {"kind": "package", "id": "left"},
                {"kind": "advisory", "id": "GHSA-1", "expires": "2030-01-01"},
            ])
        );
    }

    #[test]
    fn expiry_dates_are_read_and_written() {
        assert_eq!(parse_expiry("1970-01-02"), Some(DAY_SECS));
        assert_eq!(parse_expiry("2024-03-01T00:00:00Z"), Some(1_709_251_200));
        assert_eq!(
            parse_expiry("2024-03-01T02:00:00.500+02:00"),
            Some(1_709_251_200)
        );
        assert_eq!(parse_expiry("2024-02-29T22:00-02:00"), Some(1_709_251_200));
        for bad in ["", "soon", "2024-13-01", "2024-1-1", "2024-01-01T1"] {
            assert_eq!(parse_expiry(bad), None, "{bad}");
        }
        assert_eq!(iso(1_709_251_200), "2024-03-01T00:00:00Z");
        for secs in [0, 951_827_696, 1_800_000_000, 4_102_444_799] {
            assert_eq!(parse_expiry(&iso(secs)), Some(secs));
        }
    }

    #[test]
    fn lapsed_and_next_expiry_split_at_now() {
        let settings = json!({"suppressions": [
            {"kind": "advisory", "id": "old", "expires": "1970-01-02"},
            {"kind": "advisory", "id": "new", "expires": "1970-01-04"},
            {"kind": "package", "id": "forever"},
        ]});
        assert_eq!(lapsed(&settings, 0), "");
        assert!(lapsed(&settings, 2 * DAY_SECS).contains("old"));
        assert!(!lapsed(&settings, 2 * DAY_SECS).contains("new"));
        assert_eq!(next_expiry(&settings, 2 * DAY_SECS), Some(3 * DAY_SECS));
        assert_eq!(next_expiry(&settings, 4 * DAY_SECS), None);
    }
}
