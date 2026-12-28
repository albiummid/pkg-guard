import type { DepEntry, PackageManager } from './manifest';
import type { RegistryInfo } from './registry';
import type { Suppression } from './suppression';
import type { DuplicateGroup, Hit, Graph } from './vulnerability';

/** How the images of a Dockerfile are checked. Everything is optional; the defaults are in src/ecosystems/docker. */
export interface DockerSettings {
  /** The installed program that looks for vulnerabilities in an image. `auto` takes trivy, else grype, from PATH. */
  scanner?: 'auto' | 'trivy' | 'grype' | 'none';
  /** Absolute path of the scanner. It is run, so a host must not take it from an untrusted workspace. */
  scannerPath?: string;
  /** Report tags that move, and pinned digests that are out of date. On unless false. */
  checkDigests?: boolean;
  /** Longest a scan of one image may take. */
  scanTimeoutMs?: number;
  /** Leave out vulnerabilities with no fixed package version. */
  ignoreUnfixed?: boolean;
}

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
  /** Registry URLs of the other ecosystems, by ecosystem id (see registryUrlFor in src/ecosystems/registry.ts). Never used for npm. */
  registries?: Record<string, string>;
  /** The host trusts the workspace: only then is the project's .npmrc read (the user's always is). Absent means untrusted. */
  trusted?: boolean;
  ignoredAdvisories: string[];
  ignoredPackages: string[];
  /** Suppressions with a reason and optional expiry, added from the Findings. The legacy lists above never expire. */
  suppressions?: Suppression[];
  docker?: DockerSettings;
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
  /** Entries the manifest lists but the project does not use directly (Go's `// indirect`). */
  indirect?: ReadonlySet<string>;
  /** Names declared as dependencies by the workspace root manifest a Pin is written to, when that is not the scanned manifest. */
  rootDeclared?: Set<string>;
  info: Map<string, RegistryInfo>;
  lock: Graph['kind'];
  pm: PackageManager;
  source: 'osv' | 'audit' | 'scanner' | 'none';
  /** The program that checked for vulnerabilities, when `source` is `scanner` (`trivy`, `grype`). */
  scanner?: string;
  notes: string[];
  /** Why the vulnerability check is incomplete (an outage, or Advisories whose details did not load). Empty when every Advisory was checked. */
  vulnGaps?: string[];
  /** `engines.node` of the scanned manifest, if any */
  projectNode?: string;
  /** The framework pack that applied, and the version of its framework. */
  framework?: FrameworkInfo & { endOfLife?: EndOfLife };
}

/** The framework a project uses, as a framework pack recognised it. */
export interface FrameworkInfo {
  /** `laravel` */
  id: string;
  /** the installed (or locked) version of the framework package */
  version?: string;
}

/** The installed release line of a framework is past its end of life. */
export interface EndOfLife {
  /** the dependency the notice sits on */
  package: string;
  /** `Laravel 10` */
  release: string;
  /** YYYY-MM-DD */
  since?: string;
}
