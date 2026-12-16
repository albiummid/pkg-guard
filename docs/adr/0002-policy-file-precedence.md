# 0002: Policy file and its precedence over host settings

Status: accepted (issue #62)

## Context

Host settings (VS Code settings, JetBrains settings) are per user. A team that wants the editor, JetBrains and CI to report the same
Findings had no committed place to say which Advisories are accepted or what the minimum Severity is. Issue #63 (a `check` command
for CI) has to read the same rules as the editors.

## Decision

- A committed **policy file**, `pkg-guard.json`, sits in the folder of the scanned `package.json`. It holds two keys: `minSeverity`
  and `suppressions`. Its Suppressions use the Suppression type of `src/types/suppression.ts`, with the same reason and expiry.
- The core reads it (`src/analysis/policy.ts`) and applies it before any analysis. The VS Code extension, the JetBrains sidecar
  (`src/server.ts`) and the CI command all go through the same function, so no host re-implements the rule.
- Precedence, per setting:
  - **minimum Severity**: the policy file wins when it sets `minSeverity`. The host setting is used only when the file leaves it out.
    This is what makes the editor and CI agree.
  - **Suppressions**: the policy's and the host's apply together. A Suppression from either source hides its Finding while it is
    active. Each keeps its own expiry, and a host can not lift a policy Suppression (it is removed from the file, in a commit).
  - **Every other setting** (registry, checks enabled, trust, and so on) stays the host's. The policy file does not change them.
- Unknown keys, wrong types and dates that are not ISO 8601 make the whole file invalid. An invalid file applies none of its rules,
  and the scan reports a note that says why. A misspelt key therefore never quietly drops a rule. Failing a CI run on an invalid file
  is the job of the `check` command (#63), not of the scan.
- A missing file is no policy and no note.

## Consequences

- A policy Suppression is not listed in the host's Suppressions section, because the host can not edit or remove it. Showing it as
  read-only is left to the UI issues.
- When the file is invalid the scan shows more Findings, not fewer. That is the safe direction for suppressions. For `minSeverity` the
  host's value is used, which may be less strict than the team intended; the note says so.
- The file is read from the scanned manifest's folder, not from a workspace root. A monorepo that wants one policy for all packages
  has to keep a copy in each package for now.

## Alternatives considered

- **Policy wins on everything, including registry and checks.** Rejected: the registry and the trust setting are about the machine,
  not about the team's rules, and a shared file could redirect lookups.
- **Stricter of the two for `minSeverity`.** Rejected: a host could never see more than the team's floor, and the editor and CI
  could still disagree if the host lowered it. The team's value is the one that has to match in CI.
- **Ignore an invalid file silently.** Rejected: a typo would look like a passing policy.
- **Put the Suppressions in host settings and sync them.** Rejected: the file has to be committed to be shared with CI.
