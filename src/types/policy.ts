import type { Settings } from './scan';
import type { Suppression } from './suppression';

/**
 * The shared policy file (`pkg-guard.json` next to the scanned package.json, see docs/adr/0002-policy-file-precedence.md). Committed
 * to the repo so the editor, JetBrains and CI read the same minimum Severity and Suppressions. Only the keys below are read; any
 * other key is an error, so a typo cannot quietly weaken the policy.
 */
export interface Policy {
  /** Overrides the host's minimum Severity when set. */
  minSeverity?: Settings['minSeverity'];
  /** Suppressions of the team, with the same shape and expiry as host Suppressions. They apply alongside the host's. */
  suppressions: Suppression[];
}
