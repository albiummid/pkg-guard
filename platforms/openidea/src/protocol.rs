//! Serde mirror of `src/types/protocol.ts` (and the shapes it names in `src/types/`). Keep fields and
//! optionality aligned with the TypeScript source of truth.
//!
//! The enums are deliberately strict: a `Fix` or `FixEffect` type this mirror does not know fails the
//! whole reply instead of being skipped, so the golden fixtures in `src/test/fixtures/protocol`
//! (see `tests/protocol_fixtures.rs`) break in the PR that changes the protocol, in all three clients.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TextEdit {
    pub start_line: u32,
    pub start_char: u32,
    pub end_line: u32,
    pub end_char: u32,
    pub new_text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum FixEffect {
    Edit {
        edits: Vec<TextEdit>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        file: Option<String>,
    },
    Setting {
        key: String,
        value: String,
    },
    Install,
}

/// A package and the peer range involved in a Compatibility issue.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct PeerRef {
    pub name: String,
    pub range: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub level: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer: Option<PeerRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dependent: Option<PeerRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub already_the_case: Option<bool>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Companion {
    pub name: String,
    pub from: String,
    pub to: String,
    pub reason: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompatResponse {
    pub issues: Vec<Issue>,
    pub companions: Vec<Companion>,
    pub text: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub range: String,
    pub section: String,
    pub line: u32,
    pub name_start: u32,
    pub end: u32,
    pub version_start: u32,
    pub version_end: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type")]
pub enum Fix {
    #[serde(rename = "setVersion")]
    SetVersion {
        title: String,
        range: String,
        #[serde(default)]
        major: Option<bool>,
    },
    #[serde(rename = "addOverride")]
    AddOverride {
        title: String,
        section: String,
        name: String,
        range: String,
    },
    #[serde(rename = "ignoreAdvisory")]
    IgnoreAdvisory { title: String, id: String },
    #[serde(rename = "ignorePackage")]
    IgnorePackage { title: String, name: String },
    #[serde(rename = "install")]
    Install { title: String },
}

/// One vulnerable copy of a package, as a dependency line's hover lists it.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VulnerablePackage {
    pub name: String,
    pub version: String,
    pub count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixed_in: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// What one dependency line shows: a short text at its end, and the details for its hover.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LineSummary {
    pub line: u32,
    pub name: String,
    pub level: String,
    pub text: String,
    pub short: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headline: Option<String>,
    pub packages: Vec<VulnerablePackage>,
    pub notes: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub kind: String,
    pub entry: Entry,
    pub level: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub inline: String,
    #[serde(default)]
    pub fixes: Vec<Fix>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unfixed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vulnerable: Option<VulnerablePackage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VersionInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest: Option<String>,
    #[serde(default)]
    pub versions: Vec<String>,
    #[serde(default)]
    pub deprecated: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Bumps {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub major: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Pm {
    pub name: String,
    pub install_cmd: String,
    pub override_section: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScanResponse {
    /// The Ecosystem id, which is also the OSV.dev ecosystem name (`npm`).
    pub ecosystem: String,
    pub entries: Vec<Entry>,
    pub installed: BTreeMap<String, String>,
    pub findings: Vec<Finding>,
    #[serde(default)]
    pub summaries: Vec<LineSummary>,
    pub info: BTreeMap<String, VersionInfo>,
    pub bumps: BTreeMap<String, Bumps>,
    #[serde(default)]
    pub newer: BTreeMap<String, Vec<String>>,
    pub lock: String,
    pub pm: Pm,
    pub source: String,
    /// The image scanner that ran, when `source` is `scanner` (`trivy`, `grype`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scanner: Option<String>,
    pub notes: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_minimal_scan_response() {
        let json = r#"{"ecosystem":"npm","entries":[],"installed":{},"findings":[],"info":{},"bumps":{},"lock":"none","pm":{"name":"npm","installCmd":"npm install","overrideSection":"overrides"},"source":"none","notes":[]}"#;
        let scan: ScanResponse = serde_json::from_str(json).unwrap();
        assert_eq!(scan.ecosystem, "npm");
        assert!(scan.newer.is_empty());
    }

    #[test]
    fn fix_effects_are_tagged_by_type() {
        let edit: FixEffect = serde_json::from_str(
            r#"{"type":"edit","edits":[{"startLine":1,"startChar":2,"endLine":1,"endChar":4,"newText":"x"}]}"#,
        )
        .unwrap();
        assert!(matches!(edit, FixEffect::Edit { edits, file: None } if edits.len() == 1));
        let install: FixEffect = serde_json::from_str(r#"{"type":"install"}"#).unwrap();
        assert_eq!(install, FixEffect::Install);
    }
}
