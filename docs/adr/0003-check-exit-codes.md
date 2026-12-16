# 0003: Exit codes and --fail-on for the check command

Status: accepted (issue #63)

## Context

The `check` command (#63) lets CI run the same scan as the editors. CI needs two things from it: a way to fail the build on
findings of a chosen seriousness, and an exit status that tells a findings failure apart from a broken setup. Without the second, a
typo in `pkg-guard.json` would look the same as a vulnerable dependency, or worse, a passing run. A gate must also not pass when
some vulnerabilities could not be checked at all.

## Decision

- **`--fail-on <severity>`** takes a Severity (`low`, `moderate`, `high`, `critical`), the same vocabulary as `minSeverity`. It is a
  Severity threshold, not a Level threshold: the Level of a Finding is derived from its worst Vulnerability, and two Severities can
  share a Level (`high` and `critical` are both an error), so a Level threshold could not express `--fail-on critical`.
- A Finding **meets** the threshold when one of its Vulnerabilities (the Advisory matched by the Finding's code, on the same
  dependency and of the same direct or transitive kind) is at or above it. An unrated Advisory meets every threshold, as the core
  never hides an unrated Advisory by its minimum Severity.
- **Only vulnerability and Transitive vulnerability Findings have a Severity.** Updates, deprecations, Stale ranges, Duplicate
  versions and Out-of-sync installs never meet `--fail-on`. They are printed, so they are visible, but they do not fail a build.
- **Without `--fail-on`, Findings never change the exit code.** The command is then a report. Choosing a default threshold would
  make a CI step fail for teams that never asked for it.
- **Exit codes**: `0` nothing meets the threshold, `1` a Finding meets it, `2` bad arguments, no project at the path, workspaces that
  match no `package.json`, or an internal failure (the core is not compiled, or an unexpected error), `3` an invalid or unreadable
  `pkg-guard.json`, `4` the vulnerability check is incomplete under `--fail-on` (below). Each code is distinct, so a script can tell a
  findings failure from a setup failure. An invalid policy file is checked for every package before any scan, so nothing is reported
  under a policy the team did not write. An internal failure is `2` rather than `1`, so it never reads as "a Finding met the threshold".
- **Incomplete vulnerability checks are not a pass.** The scan records each reason it could not check every vulnerability in
  `ScanResult.vulnGaps`. The reasons are structured strings, never matched from the notes. A gap is one of:
  - the advisory service is unreachable (no audit fallback, or the audit fallback failed too);
  - advisory details did not load, or an advisory list was cut off at the page limit (`MAX_PAGES`);
  - a dependency is not on one line of `package.json`, or has no known version while nothing is installed;
  - a lockfile belongs to another package manager, is unsupported, or cannot be read, while transitive checks are on;
  - later versions of a range were not checked because the registry could not be read (a registry that lists no version the range
    allows is not a gap: nothing else exists to check);
  - `package.json` is not valid JSON, for the root or a workspace member.
  With `--fail-on` and gaps, and no Finding meeting the threshold, the exit code is `4`. A Finding over the threshold still exits `1`.
  The reasons go to stderr. Without `--fail-on` the run stays `0` and prints the same warning, since nothing was asked to gate.
- **Not gaps, by decision.** A project with no lockfile is not a gap: its direct dependencies are checked at the installed or lowest
  version of their range, and no resolved tree exists to check transitively. Updates and deprecations are not gaps either: they come
  from the registry, and their absence cannot hide a vulnerability.
- **Editors are unchanged.** `vulnGaps` is an optional field the VS Code and JetBrains hosts do not read. Every existing note keeps its
  text, and the sidecar builds its response field by field, so the field is not sent to the plugin. Editors do not show gaps yet.
- **Scan boundary.** The check always passes `stopAt` as the located project root (the workspace root for a member). A stray lockfile
  or `node_modules` in a parent folder is never read, so it cannot change the versions checked.
- The output is a model (`CheckReport` in `src/cli/check.ts`) rendered by a formatter. Text is the only formatter so far. The Markdown
  and SARIF output of #64 adds a renderer and leaves the exit codes unchanged.

## Consequences

- A CI run that should fail on critical findings needs `--fail-on critical`. A run with no `--fail-on` only reports.
- Unrated Advisories fail any threshold. That is the safe direction, at the cost of a noisy run when OSV has no rating for an
  advisory.
- A run that cannot check everything fails with `4` when `--fail-on` is given. A team that gates on the exit code should always pass
  `--fail-on`; without it the warning is the only signal.
- Deprecations and out-of-sync installs cannot fail CI through this command. A team that wants them to fail needs a later option,
  which this decision does not rule out.
- Some dependencies are still not checked and are not reported as gaps: `git`, `http` and `file:` ranges are skipped by the core
  (`SKIP_RANGE`). Whether they should be gaps is an open question; counting them would make any project with such a dependency exit
  `4` under `--fail-on`.

## Alternatives considered

- **Threshold on Level** (`--fail-on error|warning|info`). Rejected: it cannot separate `high` from `critical`, and the GLOSSARY
  keeps Level as a presentation attribute (see docs/adr/0001).
- **Exit 1 on any Finding by default.** Rejected: it would break every project that only has an available update on its first run.
- **One exit code for every failure.** Rejected: CI could not tell a vulnerable dependency from a broken policy file.
- **Exit 0 with a warning when advisories were not checked, even with `--fail-on`.** Rejected: a gate would pass on an outage, which is
  a false pass. The warning alone is not enough for a gate.
- **Reporting gaps from the notes text.** Rejected: notes are for people and change wording; a structured field is what a gate can
  rely on.
