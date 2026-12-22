import type { Section, DepEntry, TextEdit } from './manifest';

/** One Pin: `name` forced to `range` in the manifest's `section` (resolutions / overrides / pnpm.overrides). */
export interface PinRequest {
  section: string;
  name: string;
  range: string;
}

export interface RangeUpdate {
  name: string;
  version: string;
  section?: Section;
}

export type FixEffect =
  /** `file` is set when the edits belong to another manifest than the scanned one (a Pin goes to the workspace root) */
  | { type: 'edit'; edits: TextEdit[]; file?: string }
  | { type: 'setting'; key: 'ignoredAdvisories' | 'ignoredPackages'; value: string }
  | { type: 'install' };

export type Fix =
  | { type: 'setVersion'; title: string; range: string; major?: boolean }
  | { type: 'addOverride'; title: string; section: string; name: string; range: string }
  | { type: 'ignoreAdvisory'; title: string; id: string }
  | { type: 'ignorePackage'; title: string; name: string }
  | { type: 'install'; title: string };

/** One vulnerable copy of a package, as a dependency line's hover lists it. */
export interface VulnerablePackage {
  name: string;
  version: string;
  /** how many vulnerabilities this copy has */
  count: number;
  /** the lowest version that fixes every advisory naming a fixed version; absent when none does */
  fixedIn?: string;
  /** the most severe advisory */
  url?: string;
}

/** What one dependency line shows: a short text at its end, and the details for its hover. */
export interface LineSummary {
  line: number;
  name: string;
  level: 'error' | 'warning' | 'info';
  /** the end of the editor line: `⚠ 24 vulnerabilities, update to 0.36.0` */
  text: string;
  /** the same for a narrow sidebar row: `⚠ 24 → 0.36.0` */
  short: string;
  /** `24 vulnerabilities (20 direct, 4 transitive)`; absent without vulnerabilities */
  headline?: string;
  packages: VulnerablePackage[];
  /** the other Findings of the line, one sentence each */
  notes: string[];
}

export interface Finding {
  kind: 'vuln' | 'transitive' | 'duplicate' | 'outdated' | 'deprecated' | 'stale' | 'unsynced';
  entry: DepEntry;
  level: 'error' | 'warning' | 'info';
  message: string;
  code?: string;
  url?: string;
  /** short ghost text shown at the end of the line */
  inline: string;
  fixes: Fix[];
  /**
   * Set on a vulnerability or transitive Finding when none of its Advisories names a fixed version (an Unfixed Finding). Such a
   * Finding offers no Update or Pin, only Suppression. Its level still comes from the Severity (see docs/adr/0001).
   */
  unfixed?: boolean;
  /** Set on a vulnerability or transitive Finding: the package copy it is about. */
  vulnerable?: VulnerablePackage;
  /** The version its Update moves to, without the range operator. */
  target?: string;
}
