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
- **`--output <file>` keeps stdout empty.** The report goes to the file; the stderr warnings of ADR-0003 stay on stderr. Parent folders are
  created. The report is written to a temporary file in the same folder and renamed over the target, so a reader never sees a partial
  report. A file that cannot be written exits `2` (usage), so a gate never passes on a report that was not written.
- **An early exit leaves `--output` untouched.** Bad arguments (`2`), no `package.json` (`2`) and an invalid `pkg-guard.json` (`3`) stop the
  run before anything is scanned or written. A report from an earlier run stays on disk as it was, and the README says so. Pipelines that
  upload the file should delete it before the check.
- **Markdown is cut to fit a comment.** GitHub rejects a comment over 65,536 characters. When the report is longer, the fewest rows that
  fit are kept (found by binary search), and a line counts the findings left out.
- **Markdown escaping is for syntax, not for reading.** Text from the package and the advisory has `\ ` * _ { } [ ] ( ) # ! | < > ~ & @ :`
  backslash-escaped, and `www.` is escaped so GitHub does not autolink it. That keeps links, HTML, mentions and `:shortcode:` emoji from
  rendering, and bare URLs from autolinking. `.` and `-` are not escaped, so versions and advisory ids can be copied. A link target is only
  made for http(s) URLs, with spaces, parentheses, brackets, angle brackets and backslashes percent-encoded.
- **SARIF has one rule per kind of Finding** (`pkg-guard/vulnerability`, `pkg-guard/transitive-vulnerability` and so on), so code scanning
  groups alerts by what they are, and one result per Finding. Each rule has `help.text` and `help.markdown`.
- **SARIF locations are relative to the repository root.** The base is the git top-level of the checked project (the folder itself outside
  git), named by `%SRCROOT%` in `originalUriBaseIds` without a URI, so no absolute path or `file:` URI is written. A manifest outside the base
  gets no location rather than a `..` path. Paths are compared after native realpath, which expands Windows short names.
- **SARIF level follows the Severity of a vulnerability**: critical and high are `error`, moderate and unrated are `warning`, low is `note`.
  The other kinds take their Finding level (`error`, `warning` or `note` for an error, warning or info). This differs from the editors for a
  transitive vulnerability: the editors show it as a warning, SARIF shows a critical or high one as an error, because code scanning has
  no separate Finding level to carry it.
- **`security-severity` is set per vulnerability result** (a string, 0.0 to 10.0, which GitHub code scanning reads): critical `9.5`, high
  `8.0`, moderate `5.5`, low `2.0`, and unrated `5.0`, so an unrated advisory is neither ranked as harmless nor as critical.
- **Fingerprints say which alert a result is.** `partialFingerprints` is a SHA-256 of the Finding kind, the repository-relative manifest path,
  the dependency section (`dependencies`, `devDependencies`, ...), the dependency name and the sorted Advisory ids. It does not include the
  version, so the same advisory keeps its alert when the package is updated. The section is included, so a package in both sections gives
  two alerts. **A changed Advisory set on a package closes the old alert and opens a new one**, because the key is different; the old alert
  is then reported as fixed by code scanning, which is accurate for the old set.
- **Incomplete checks are reported in the output too.** The Markdown has a "Vulnerability check incomplete" section and the SARIF log has a
  tool execution notification and a run-level `vulnGaps` property, so a reader of either format sees the same gap as the stderr warning.

## Consequences

- A new format needs only a renderer and a test; the scan and the exit codes stay as they are.
- SARIF consumers see critical transitive vulnerabilities as errors. A team that wants the editor's view can filter by the `transitive` rule.
- A package whose advisories change gets a new alert, so the alert history shows an advisory set change as a fix followed by a new finding.
- The tests check the SARIF output structurally (the required fields, enums and allowed keys of the 2.1.0 schema). The official schema was
  also checked once with a throwaway validator outside the repository. CI does not run a JSON Schema validator, because the repository adds
  no such dependency.

## Alternatives considered

- **One rule per Advisory.** Rejected: a repository with many advisories would get many rules, and most would be the same kind of issue.
- **Level from the editor's Finding level for transitive findings.** Rejected for SARIF: it would hide a critical transitive advisory
  behind a warning in code scanning, the place a team looks for it.
- **Truncate the Markdown by character count alone.** Rejected: it could cut a table row in the middle; the cut is by whole rows.
- **Delete `--output` on an early exit.** Rejected for now: the file is left as it was, which keeps the run free of side effects before the
  scan. The README tells pipelines to delete the file before the check if a stale report would be a problem.
