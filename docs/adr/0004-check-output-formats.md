# 0004: Output formats of the check command

Status: accepted (issue #64)

## Context

The `check` command (#63) printed plain text only. A PR comment needs a short Markdown summary, and code scanning needs a SARIF 2.1.0 log.
Both must come from the same run as the text output, so a team sees one set of Findings whichever format it reads.

## Decision

- **Renderers take the CheckReport.** `renderMarkdown` and `renderSarif` read the same model as `formatText` (`src/cli/check.ts`). A format
  never runs its own scan and never changes what a Finding is.
- **The exit code does not depend on the format.** It is computed from the Findings and the incomplete checks before anything is written,
  as ADR-0003 defines it. `--output` changes only where the report goes.
- **`--output <file>` keeps stdout empty.** The report goes to the file; the stderr warnings of ADR-0003 stay on stderr. A file that cannot
  be written exits `2` (usage), so a gate never passes on a report that was not written.
- **Markdown is cut to fit a comment.** GitHub rejects a comment over 65,536 characters. When the report is longer, the fewest rows that
  fit are kept (found by binary search), and a line counts the findings left out. Every interpolated value is escaped for Markdown, and
  advisory links are only made for http(s) URLs.
- **SARIF has one rule per kind of Finding** (`pkg-guard/vulnerability`, `pkg-guard/transitive-vulnerability` and so on), so code scanning
  groups alerts by what they are, and one result per Finding. A result points at the dependency's line in its package.json.
- **SARIF level follows the Severity of a vulnerability**: critical and high are `error`, moderate and unrated are `warning`, low is `note`.
  The other kinds take their Finding level (`error`, `warning` or `note` for an error, warning or info). This differs from the editors for a
  transitive vulnerability: the editors show it as a warning, SARIF shows a critical or high one as an error, because code scanning has
  no separate Finding level to carry it.
- **Fingerprints are stable.** `partialFingerprints` is a SHA-256 of the Finding kind, the manifest path, the dependency name and the sorted
  Advisory ids. It does not include the version, so the alert stays the same when the version is updated.
- **Incomplete checks are reported in the output too.** The Markdown has a "Vulnerability check incomplete" section and the SARIF log has a
  tool execution notification and a run-level `vulnGaps` property, so a reader of either format sees the same gap as the stderr warning.

## Consequences

- A new format needs only a renderer and a test; the scan and the exit codes stay as they are.
- SARIF consumers see critical transitive vulnerabilities as errors. A team that wants the editor's view can filter by the `transitive` rule.
- The tests check the SARIF output structurally (the required fields, enums and allowed keys of the 2.1.0 schema). The official schema was
  also checked once with a throwaway validator outside the repository. CI does not run a JSON Schema validator, because the repository adds
  no such dependency.

## Alternatives considered

- **One rule per Advisory.** Rejected: a repository with many advisories would get many rules, and most would be the same kind of issue.
- **Level from the editor's Finding level for transitive findings.** Rejected for SARIF: it would hide a critical transitive advisory
  behind a warning in code scanning, the place a team looks for it.
- **Truncate the Markdown by character count alone.** Rejected: it could cut a table row in the middle; the cut is by whole rows.
