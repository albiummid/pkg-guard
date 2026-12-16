# 0003: Exit codes and --fail-on for the check command

Status: accepted (issue #63)

## Context

The `check` command (#63) lets CI run the same scan as the editors. CI needs two things from it: a way to fail the build on
findings of a chosen seriousness, and an exit status that tells a findings failure apart from a broken setup. Without the second, a
typo in `pkg-guard.json` would look the same as a vulnerable dependency, or worse, a passing run.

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
- **Exit codes**: `0` nothing meets the threshold, `1` a Finding meets it, `2` bad arguments or no project, `3` an invalid or
  unreadable `pkg-guard.json`. `2` and `3` are deliberately separate from `1` so that a script can tell a findings failure from a
  setup failure. An invalid policy file is checked for every package before any scan, so nothing is reported under a policy the team
  did not write.
- **Incomplete vulnerability checks are not a pass.** The scan records why it could not check every Advisory in `vulnGaps` (OSV.dev
  unreachable, or Advisories whose details did not load); the text is not matched. When `--fail-on` is given and gaps exist, and no
  Finding meets the threshold, the exit code is `4` (could not check). A Finding that already meets the threshold still exits `1`.
  The reasons go to stderr. Without `--fail-on` the run stays `0` and prints the same warning, since nothing was asked to gate.
  Updates and deprecations are not counted as gaps: they come from the registry, and their absence cannot hide a vulnerability.
- The output is a model (`CheckReport` in `src/cli/check.ts`) rendered by a formatter. Text is the only formatter so far. The
  Markdown and SARIF output of #64 adds a renderer and leaves the exit codes unchanged.

## Consequences

- A CI run that should fail on critical findings needs `--fail-on critical`. A run with no `--fail-on` only reports.
- Unrated Advisories fail any threshold. That is the safe direction, at the cost of a noisy run when OSV has no rating for an
  advisory.
- A run that cannot reach the advisory service fails with `4` when `--fail-on` is given, so a CI outage is never mistaken for a clean
  project. A run without `--fail-on` still exits `0` with a warning; a team that gates on the exit code should pass `--fail-on`.
- Deprecations and out-of-sync installs cannot fail CI through this command. A team that wants them to fail needs a later option,
  which this decision does not rule out.

## Alternatives considered

- **Threshold on Level** (`--fail-on error|warning|info`). Rejected: it cannot separate `high` from `critical`, and the GLOSSARY
  keeps Level as a presentation attribute (see docs/adr/0001).
- **Exit 1 on any Finding by default.** Rejected: it would break every project that only has an available update on its first run.
- **One exit code for every failure.** Rejected: CI could not tell a vulnerable dependency from a broken policy file.
- **Exit 0 with a warning when advisories were not checked, even with `--fail-on`.** Rejected: a gate would pass on an outage, which is
  a false pass. The warning alone is not enough for a gate.
