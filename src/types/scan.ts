import type { DepEntry, PackageManager } from './manifest';
import type { RegistryInfo } from './registry';
import type { Hit, Graph } from './vulnerability';

/** The id of an Ecosystem adapter, which is also the Ecosystem's name in OSV. One member per adapter in src/ecosystems. */
export type EcosystemId = 'npm';

export interface Settings {
  enableVulnerabilities: boolean;
  checkTransitive: boolean;
  enableOutdated: boolean;
  showMajorUpdates: boolean;
  /** compare the install folder / lockfile against the declared ranges (Out-of-sync installs) */
  checkSync: boolean;
  minSeverity: 'low' | 'moderate' | 'high' | 'critical';
  auditFallback: boolean;
  registry: string;
  /** The host trusts the workspace: only then is the project's .npmrc read (the user's always is). Absent means untrusted. */
  trusted?: boolean;
  ignoredAdvisories: string[];
  ignoredPackages: string[];
}

export interface ScanResult {
  /** the Ecosystem adapter that scanned the manifest */
  ecosystem: EcosystemId;
  entries: DepEntry[];
  installed: Map<string, string>;
  /** where each installed version came from; floor = guessed from the range */
  installedFrom?: Map<string, 'lock' | 'installFolder' | 'floor'>;
  /** version actually present in the install folder (node_modules for npm) */
  onDisk?: Map<string, string>;
  /** an install folder exists next to the manifest or in a parent (node_modules for npm) */
  hasInstallFolder?: boolean;
  hits: Hit[];
  /** every version of each package found in the lockfile graph, to tell whether a Pin would hit several copies */
  copies?: Map<string, string[]>;
  /** Names declared as dependencies by the workspace root manifest a Pin is written to, when that is not the scanned manifest. */
  rootDeclared?: Set<string>;
  info: Map<string, RegistryInfo>;
  lock: Graph['kind'];
  pm: PackageManager;
  source: 'osv' | 'audit' | 'none';
  notes: string[];
  /** `engines.node` of the scanned manifest, if any */
  projectNode?: string;
}
