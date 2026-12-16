import type { DepEntry, PackageManager } from './manifest';
import type { RegistryInfo } from './registry';
import type { Suppression } from './suppression';
import type { DuplicateGroup, Hit, Graph } from './vulnerability';

export interface Settings {
  enableVulnerabilities: boolean;
  checkTransitive: boolean;
  enableOutdated: boolean;
  showMajorUpdates: boolean;
  /** compare node_modules / lockfile against the declared ranges */
  checkSync: boolean;
  minSeverity: 'low' | 'moderate' | 'high' | 'critical';
  auditFallback: boolean;
  registry: string;
  /** The host trusts the workspace: only then is the project's .npmrc read (the user's always is). Absent means untrusted. */
  trusted?: boolean;
  ignoredAdvisories: string[];
  ignoredPackages: string[];
  /** Suppressions with a reason and optional expiry, added from the Findings. The legacy lists above never expire. */
  suppressions?: Suppression[];
}

export interface ScanResult {
  /** The id of the Ecosystem adapter that read the manifest (see src/ecosystems/registry.ts). Absent means the default ecosystem. */
  ecosystem?: string;
  entries: DepEntry[];
  installed: Map<string, string>;
  /** where each installed version came from; floor = guessed from the range */
  installedFrom?: Map<string, 'lock' | 'node_modules' | 'floor'>;
  /** version actually present in node_modules */
  onDisk?: Map<string, string>;
  /** a node_modules folder exists next to package.json or in a parent */
  hasNodeModules?: boolean;
  hits: Hit[];
  /** every version of each package found in the lockfile graph, to tell whether a Pin would hit several copies */
  copies?: Map<string, string[]>;
  /** Packages the lockfile installs more than once (see duplicateGroups). Absent when no lockfile graph was read. */
  duplicates?: DuplicateGroup[];
  /** Names declared as dependencies by the workspace root manifest a Pin is written to, when that is not the scanned manifest. */
  rootDeclared?: Set<string>;
  info: Map<string, RegistryInfo>;
  lock: Graph['kind'];
  pm: PackageManager;
  source: 'osv' | 'audit' | 'none';
  notes: string[];
  /** Why the vulnerability check is incomplete (an outage, or Advisories whose details did not load). Empty when every Advisory was checked. */
  vulnGaps?: string[];
  /** `engines.node` of the scanned manifest, if any */
  projectNode?: string;
}
