//! How a scan result looks in the editor: Problems entries, the end-of-line text, the status counts.
//! Pure functions of a `ScanResponse`, so what the user sees is unit-tested without a host.

use crate::protocol::{LineSummary, ScanResponse};
use openidea_plugin::{Decoration, Diagnostic, Position, Range, Severity};
use std::collections::BTreeMap;

/// The decoration set that holds the end-of-line text; replaced as a whole on every publish.
pub const DECORATION_SET: &str = "pkg-guard";

/// The `source` shown beside every Problem, as in the other two editors.
pub const SOURCE: &str = "pkg-guard";

/// A Finding's Level as a Severity (GLOSSARY "Level", ADR-0001): error, warning, info map one to one.
/// An Unfixed Finding is not demoted: fixability changes the text, never the Level.
pub fn severity_for(level: &str) -> Severity {
    match level {
        "error" => Severity::Error,
        "warning" => Severity::Warning,
        _ => Severity::Info,
    }
}

/// Orders Levels for "the worst on this line". An unknown Level ranks as info.
fn rank(level: &str) -> u8 {
    match level {
        "error" => 3,
        "warning" => 2,
        _ => 1,
    }
}

/// The decoration style (a theme token) that matches a Level, as the VS Code colours do.
fn style_for(level: &str) -> &'static str {
    match level {
        "error" => "error",
        "warning" => "warning",
        _ => "info",
    }
}

/// UTF-16 length of line `line` of `text` (the editors, the sidecar and the host all count UTF-16 units).
pub fn line_len_utf16(text: &str, line: u32) -> u32 {
    text.split('\n').nth(line as usize).map_or(0, |l| {
        l.trim_end_matches('\r').encode_utf16().count() as u32
    })
}

/// The scanner's end-of-line text with the Duplicate versions marker (U+29C9, a box in most monospace fonts on
/// Linux) swapped for an arrow pair that they all have.
pub fn inline_text(inline: &str) -> String {
    inline.replace('\u{29c9}', "\u{21c4}")
}

/// One Problem per dependency with a Finding, on its name-to-end span, plus each scan note as an Info Problem on the
/// first line of the manifest (the spec's "line 1"; lines are 0-based in the SDK, so that is line 0). The host stacks
/// every Problem of a line in its hover, so one per Finding would bury the summary.
pub fn diagnostics_for(result: &ScanResponse, text: &str) -> Vec<Diagnostic> {
    let mut out = Vec::with_capacity(result.summaries.len() + result.notes.len());
    for summary in &result.summaries {
        let mine = || {
            result
                .findings
                .iter()
                .filter(|f| f.entry.line == summary.line && f.entry.name == summary.name)
        };
        let Some(first) = mine().next() else { continue };
        let range = Range::new(
            Position::new(summary.line, first.entry.name_start),
            Position::new(summary.line, first.entry.end),
        );
        let mut diagnostic =
            Diagnostic::new(range, severity_for(&summary.level), hover_text(summary));
        diagnostic.source = Some(SOURCE.into());
        diagnostic.code = mine()
            .find(|f| f.level == summary.level && f.code.is_some())
            .and_then(|f| f.code.clone());
        out.push(diagnostic);
    }
    let first_line_end = line_len_utf16(text, 0).max(1);
    for note in &result.notes {
        let range = Range::new(Position::new(0, 0), Position::new(0, first_line_end));
        let mut diagnostic = Diagnostic::new(range, Severity::Info, note.clone());
        diagnostic.source = Some(SOURCE.into());
        out.push(diagnostic);
    }
    out
}

/// The hover of a dependency line as plain text: vulnerable packages, then the other Findings.
fn hover_text(summary: &LineSummary) -> String {
    const MAX_PACKAGES: usize = 5;
    let text = summary.text.trim_start_matches("⚠ ");
    let mut out = vec![format!("{}: {text}", summary.name)];
    if summary.headline.is_some() {
        for p in summary.packages.iter().take(MAX_PACKAGES) {
            let fix = match &p.fixed_in {
                Some(fixed) => format!("{} → {fixed}", p.version),
                None => format!("{}, no fix", p.version),
            };
            out.push(format!("• {} ×{}: {fix}", p.name, p.count));
        }
        if summary.packages.len() > MAX_PACKAGES {
            out.push(format!("+{} more", summary.packages.len() - MAX_PACKAGES));
        }
    }
    out.extend(summary.notes.iter().cloned());
    out.join("\n")
}

/// End-of-line text, one decoration per line with a Finding. The text comes from the sidecar (`lineSummaries` in
/// `src/analysis/lineSummary.ts`), so every editor shows the same.
pub fn decorations_for(result: &ScanResponse, text: &str) -> Vec<Decoration> {
    let mut by_line: BTreeMap<u32, Vec<&LineSummary>> = BTreeMap::new();
    for summary in &result.summaries {
        by_line.entry(summary.line).or_default().push(summary);
    }
    by_line
        .into_iter()
        .map(|(line, mut summaries)| {
            summaries.sort_by_key(|s| std::cmp::Reverse(rank(&s.level)));
            let end = line_len_utf16(text, line);
            let after: Vec<String> = summaries.iter().map(|s| inline_text(&s.text)).collect();
            let after = after.join("  ");
            let hover: Vec<String> = summaries.iter().map(|s| hover_text(s)).collect();
            let hover = hover.join("\n\n");
            Decoration {
                range: Range::new(Position::new(line, end), Position::new(line, end)),
                style: style_for(&summaries[0].level).into(),
                hover: Some(hover),
                after: (!after.is_empty()).then(|| format!("   {after}")),
            }
        })
        .collect()
}

/// What the status bar counts, summed over the scanned manifests (the way the JetBrains widget does: it has no
/// "open manifest"). Vulnerable is vulnerability plus Transitive vulnerability Findings; updates is outdated ones.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Counts {
    pub vulnerable: usize,
    pub updates: usize,
    pub sources: Vec<&'static str>,
}

impl Counts {
    pub fn of<'a>(results: impl IntoIterator<Item = &'a ScanResponse>) -> Option<Self> {
        let mut counts = Self::default();
        let mut any = false;
        for result in results {
            any = true;
            counts.vulnerable += result
                .findings
                .iter()
                .filter(|f| f.kind == "vuln" || f.kind == "transitive")
                .count();
            counts.updates += result
                .findings
                .iter()
                .filter(|f| f.kind == "outdated")
                .count();
            let label = source_label(&result.source);
            if !counts.sources.contains(&label) {
                counts.sources.push(label);
            }
        }
        any.then_some(counts)
    }

    pub fn text(&self) -> String {
        format!(
            "Pkg Guard: {} vulnerable · {} updates",
            self.vulnerable, self.updates
        )
    }

    pub fn tooltip(&self) -> String {
        format!("Pkg Guard ({}) — click to open", self.sources.join(", "))
    }
}

pub fn source_label(source: &str) -> &'static str {
    match source {
        "osv" => "OSV.dev",
        "audit" => "audit CLI",
        _ => "no vulnerability data",
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::protocol::{Entry, Finding, Pm, VulnerablePackage};

    pub fn finding(kind: &str, level: &str, line: u32, inline: &str) -> Finding {
        Finding {
            kind: kind.into(),
            entry: Entry {
                name: "react".into(),
                range: "^1.0.0".into(),
                section: "dependencies".into(),
                line,
                name_start: 4,
                end: 20,
                version_start: 11,
                version_end: 18,
            },
            level: level.into(),
            message: format!("message {kind}"),
            code: Some("GHSA-1".into()),
            url: None,
            inline: inline.into(),
            fixes: vec![],
            unfixed: None,
            vulnerable: None,
            target: None,
        }
    }

    pub fn response(findings: Vec<Finding>, notes: Vec<&str>) -> ScanResponse {
        // one summary a line, as the sidecar answers: its text is the first Finding's here
        let mut summaries: Vec<LineSummary> = Vec::new();
        for f in &findings {
            if !summaries.iter().any(|s| s.line == f.entry.line) {
                summaries.push(LineSummary {
                    line: f.entry.line,
                    name: f.entry.name.clone(),
                    level: f.level.clone(),
                    text: f.inline.clone(),
                    short: f.inline.clone(),
                    ..Default::default()
                });
            }
        }
        ScanResponse {
            ecosystem: "npm".into(),
            lock: "none".into(),
            pm: Pm {
                name: "npm".into(),
                install_cmd: "npm install".into(),
                override_section: "overrides".into(),
                root: None,
            },
            findings,
            summaries,
            notes: notes.into_iter().map(str::to_owned).collect(),
            source: "osv".into(),
            ..Default::default()
        }
    }

    #[test]
    fn levels_map_one_to_one_onto_severities_and_unfixed_is_not_demoted() {
        assert_eq!(severity_for("error"), Severity::Error);
        assert_eq!(severity_for("warning"), Severity::Warning);
        assert_eq!(severity_for("info"), Severity::Info);
        assert_eq!(severity_for("something new"), Severity::Info);
        // ADR-0001: a critical Advisory with no fix is still an error
        let mut unfixed = finding("vuln", "error", 2, "⚠ 1 vuln · no fix");
        unfixed.unfixed = Some(true);
        let diagnostics = diagnostics_for(&response(vec![unfixed], vec![]), "{\n}");
        assert_eq!(diagnostics[0].severity, Severity::Error);
    }

    #[test]
    fn a_finding_becomes_a_problem_on_its_dependency_span() {
        let diagnostics = diagnostics_for(
            &response(vec![finding("vuln", "warning", 7, "x")], vec![]),
            "",
        );
        let d = &diagnostics[0];
        assert_eq!(
            d.range,
            Range::new(Position::new(7, 4), Position::new(7, 20))
        );
        assert_eq!(d.message, "react: x");
        assert_eq!(d.code.as_deref(), Some("GHSA-1"));
        assert_eq!(d.source.as_deref(), Some("pkg-guard"));
    }

    #[test]
    fn notes_are_info_problems_on_the_first_line() {
        let text = "{ \"name\": \"é\" }\n  \"dependencies\": {}\n";
        let diagnostics =
            diagnostics_for(&response(vec![], vec!["policy: minSeverity high"]), text);
        assert_eq!(diagnostics.len(), 1);
        assert_eq!(diagnostics[0].severity, Severity::Info);
        assert_eq!(
            diagnostics[0].range,
            Range::new(Position::new(0, 0), Position::new(0, 15))
        );
        // an empty file still gets a non-empty range
        let empty = diagnostics_for(&response(vec![], vec!["n"]), "");
        assert_eq!(empty[0].range.end, Position::new(0, 1));
    }

    #[test]
    fn a_line_shows_its_summary_and_lists_the_packages_on_hover() {
        let mut result = response(vec![], vec![]);
        result.summaries = vec![LineSummary {
            line: 2,
            name: "react".into(),
            level: "error".into(),
            text: "⚠ 3 vulnerabilities, update to 1.5.0".into(),
            short: "⚠ 3 → 1.5.0".into(),
            headline: Some("3 vulnerabilities (2 direct, 1 transitive)".into()),
            packages: vec![
                VulnerablePackage {
                    name: "react".into(),
                    version: "1.4.2".into(),
                    count: 2,
                    fixed_in: Some("1.5.0".into()),
                    url: None,
                },
                VulnerablePackage {
                    name: "qs".into(),
                    version: "6.5.2".into(),
                    count: 1,
                    ..Default::default()
                },
            ],
            notes: vec!["react: major update available".into()],
        }];
        let text = "{\n  \"dependencies\": {\n    \"é😀\": \"^1.0.0\",\r\n  }\n}\n";
        let decorations = decorations_for(&result, text);
        assert_eq!(decorations.len(), 1);
        let first = &decorations[0];
        assert_eq!(
            first.after.as_deref(),
            Some("   ⚠ 3 vulnerabilities, update to 1.5.0")
        );
        assert_eq!(first.style, "error");
        assert_eq!(
            first.range,
            Range::new(Position::new(2, 20), Position::new(2, 20)),
            "UTF-16 columns (the emoji counts 2), and \\r is not part of the line"
        );
        assert_eq!(
            first.hover.as_deref(),
            Some(
                "react: 3 vulnerabilities, update to 1.5.0\n• react ×2: 1.4.2 → 1.5.0\n• qs ×1: 6.5.2, no fix\nreact: major update available"
            )
        );
    }

    #[test]
    fn the_duplicate_versions_marker_is_one_a_monospace_font_has() {
        assert_eq!(inline_text("⧉ lodash ×2"), "⇄ lodash ×2");
        assert_eq!(inline_text("↑ 1.2.0"), "↑ 1.2.0");
    }

    #[test]
    fn counts_sum_over_manifests() {
        let a = response(
            vec![
                finding("vuln", "error", 1, ""),
                finding("transitive", "warning", 1, ""),
                finding("outdated", "info", 1, ""),
            ],
            vec![],
        );
        let mut b = response(
            vec![
                finding("outdated", "info", 1, ""),
                finding("deprecated", "warning", 1, ""),
            ],
            vec![],
        );
        b.source = "audit".into();
        let counts = Counts::of([&a, &b]).unwrap();
        assert_eq!((counts.vulnerable, counts.updates), (2, 2));
        assert_eq!(counts.text(), "Pkg Guard: 2 vulnerable · 2 updates");
        assert_eq!(
            counts.tooltip(),
            "Pkg Guard (OSV.dev, audit CLI) — click to open"
        );
        assert_eq!(Counts::of(std::iter::empty()), None);
    }
}
