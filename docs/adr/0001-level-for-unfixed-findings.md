# 0001: Level for Unfixed Findings

Status: accepted (issue #59)

## Context

A vulnerability Finding used to name a fixed version or else say "No fixed version known", with the same Fix list and the same
Level as any other. Two gaps followed:

- A user could not tell, from the sidebar, the Problems panel or the hover, that no Update or Pin would clear the warning.
- The GLOSSARY derives a Finding's Level from the Severity of its worst Vulnerability alone. An Advisory with no fixed version
  still has a Severity, so its Level was never reconsidered.

An **Unfixed Finding** is a vulnerability or Transitive vulnerability Finding whose Advisories name no fixed version. Its Level
has to be decided one way or the other.

## Decision

- The Level of an Unfixed Finding is derived from the Severity of its worst Vulnerability, exactly as for a fixable one. A
  critical Advisory with no fix is still an **error**; a low one is still **info**. Transitive vulnerabilities stay capped at
  **warning**, as before.
- Fixability is a separate attribute. `Finding.unfixed` is true when no Advisory of the Finding names a fixed version. It
  changes presentation only: the sidebar and JetBrains row say "no fix", the inline text ends in "· no fix", and the message
  gives Mitigation hints in place of an Update or Pin.
- An Unfixed Finding offers no Update and no Pin. Its only Fix is the Suppression of each Advisory. The Mitigation hints (replace
  the package or its parent, pin it to a version the Advisory does not affect, or ignore the Advisory) are text, not Fixes.
- A Finding with one fixable and one unfixable Advisory is not Unfixed: it names the fixed version it has. The Finding is not
  split per Advisory.

## Consequences

- Needs attention ordering, the Problems severity and the status counts do not change for an Unfixed Finding. A user who
  filters by Level still sees every critical Advisory.
- An Unfixed Finding looks different from a fixable one of the same Level, so it is not mistaken for something one click fixes.
- The mixed case above can still hide an unfixable Advisory behind a fixable one's message. Fixing that needs a per-Advisory
  message, which is not in scope for this decision.

## Alternatives considered

- **Demote Unfixed Findings one Level** (for example a critical with no fix shown as a warning). Rejected: the Level says how
  serious the Advisory is, which fixability does not change. Demotion would also hide the most serious items from the error
  filter, and it would make the same Advisory look less severe on the day a fix appears.
- **Add a fourth Level** such as "unfixable". Rejected: Level is `error | warning | info` across the sidecar, the platforms and
  the Compatibility checks. A new value would touch every consumer for a fact that is a presentation attribute.
