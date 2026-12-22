//! The golden protocol fixtures: real sidecar replies written by the core's tests into
//! `src/test/fixtures/protocol/*.json`. Kotlin and Rust both deserialize them, so a protocol change fails
//! all three clients in the PR that makes it.
//!
//! The file stem names the type (`scan` is a `ScanResponse`). A fixture with a stem this test does not know
//! fails it, so adding a fixture forces a mirror to be written.

use pkg_guard_openidea::protocol::{CompatResponse, ScanResponse};
use std::path::PathBuf;

fn directory() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/test/fixtures/protocol")
}

fn fixtures() -> Vec<(String, String)> {
    let mut found: Vec<(String, String)> = std::fs::read_dir(directory())
        .unwrap_or_else(|e| panic!("cannot read {}: {e}", directory().display()))
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .map(|path| {
            (
                path.file_stem().unwrap().to_string_lossy().into_owned(),
                std::fs::read_to_string(&path).unwrap(),
            )
        })
        .collect();
    found.sort();
    found
}

#[test]
fn every_fixture_deserializes_into_its_type() {
    let all = fixtures();
    assert!(
        !all.is_empty(),
        "no fixtures in {}: run `pnpm test` to write them",
        directory().display()
    );
    for (stem, text) in &all {
        match stem.as_str() {
            "scan" => {
                let scan: ScanResponse =
                    serde_json::from_str(text).unwrap_or_else(|e| panic!("{stem}.json: {e}"));
                assert!(!scan.ecosystem.is_empty(), "ecosystem is required");
            }
            "compat" => {
                let _: CompatResponse =
                    serde_json::from_str(text).unwrap_or_else(|e| panic!("{stem}.json: {e}"));
            }
            other => panic!(
                "{other}.json has no type in tests/protocol_fixtures.rs: add its mirror to protocol.rs and a case here"
            ),
        }
    }
}

#[test]
fn a_scan_fixture_is_required() {
    assert!(
        fixtures().iter().any(|(stem, _)| stem == "scan"),
        "scan.json is missing"
    );
}

#[test]
fn ecosystem_is_required() {
    let (_, text) = fixtures()
        .into_iter()
        .find(|(stem, _)| stem == "scan")
        .expect("scan.json");
    let mut value: serde_json::Value = serde_json::from_str(&text).unwrap();
    value.as_object_mut().unwrap().remove("ecosystem");
    assert!(serde_json::from_value::<ScanResponse>(value).is_err());
}

#[test]
fn a_scan_survives_a_round_trip() {
    let (_, text) = fixtures()
        .into_iter()
        .find(|(stem, _)| stem == "scan")
        .expect("scan.json");
    let scan: ScanResponse = serde_json::from_str(&text).unwrap();
    let again: ScanResponse = serde_json::from_str(&serde_json::to_string(&scan).unwrap()).unwrap();
    assert_eq!(scan, again);
}
