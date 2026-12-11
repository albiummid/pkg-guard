// The seam between the ecosystem-neutral core (src/core) and an Ecosystem adapter (src/ecosystems/<id>). Core modules reach an
// ecosystem only through this interface and the ecosystem registry (./index.ts). Every member except `status` is used by the core
// or the sidecar today; an ecosystem that lacks a capability leaves the optional member out. `status` records each adapter's
// maturity (#74) but nothing reads it yet: no setting turns preview ecosystems on or off until a second adapter exists.
import type {
  BumpKind,
  BumpTargets,
  CompatContext,
  CompatReport,
  DepEntry,
  EcosystemId,
  Fix,
  FixEffect,
  Graph,
  Hit,
  ImportRef,
  KeyLoc,
  PackageManager,
  PackageMeta,
  PinRequest,
  RangeUpdate,
  RegistryInfo,
  RepoRef,
  ReportRow,
  ScanResult,
  Section,
  Settings,
  Suggestion,
  TextEdit,
} from '../types';
import type { OverrideAudit } from '../types/overrides';

/** How an ecosystem writes, orders and matches versions and Declared ranges. Pure, no I/O. */
export interface VersionScheme {
  /** <0, 0, >0; versions the scheme cannot read compare equal */
  compare(a: string, b: string): number;
  /** a release, not a prerelease */
  isStable(v: string): boolean;
  major(v: string): number | null;
  /** the kind of bump from one version to a newer one; null when `to` is not newer */
  diffKind(from: string, to: string): BumpKind | null;
  /** the Floor version of a simple Declared range; null for tags, unions and anything with no single lowest version */
  floor(range: string): string | null;
  /** the lowest version a range allows, also across alternatives; null when it can't be told */
  lowest(range: string): string | null;
  satisfies(version: string, range: string): boolean;
  /** the text is a range the scheme can evaluate */
  isRange(range: string): boolean;
  /** a named tag used as a range (`next`, `latest`): no floor and no fixed meaning */
  isTag(range: string): boolean;
  /** the operator an Update keeps when it rewrites the range (`^`, `~`, ...); the Update's range is this plus the version */
  prefixOf(range: string): string;
  bumpTargets(installed: string, versions: string[]): BumpTargets;
  /** stable versions newer than `installed`, newest first */
  newerVersions(installed: string | undefined, versions: string[]): string[];
  /** the available Updates of an Installed version */
  suggest(installed: string, info: RegistryInfo): Suggestion;
  /** the version a Fix moves to: the newest stable one at or above `min` */
  pickAtLeast(min: string, installed: string, info: RegistryInfo | null): string;
  latestStable(info: RegistryInfo): string | undefined;
}

/** Where a registry lookup comes from: the configured default registry, and the manifest's folder for project registry settings. */
export interface RegistryScope {
  registry: string;
  /** folder of the manifest, where the ecosystem's project registry settings are looked up (npm: the project .npmrc) */
  dir?: string;
  /** project registry settings are only read when this is true; the user's own settings always are */
  trusted?: boolean;
}

/** What an adapter reads from a manifest and the files around it, before the core looks anything up. */
export interface ProjectState {
  entries: DepEntry[];
  pm: PackageManager;
  /** scan notes, in the order they were found */
  notes: string[];
  /** false when the manifest can't be parsed yet: the scan stops with the notes so far */
  readable: boolean;
  /** the dependency graph of the lockfile; null when there is none or it can't be read */
  graph: Graph | null;
  /** folder of the lockfile, where the package manager runs */
  lockDir?: string;
  /** Installed versions found in the install folder (node_modules for npm) */
  onDisk: Map<string, string>;
  /** an install folder exists, so Out-of-sync installs can be told */
  hasInstallFolder: boolean;
  rootDeclared?: Set<string>;
  projectNode?: string;
}

/** The Pin Fix, for ecosystems with a manifest-level way to force a transitive version. */
export interface PinSupport {
  /** the range a Pin to the fixed version writes */
  range(fixed: string): string;
  /** the edit that writes several Pins at once */
  effect(text: string, pins: PinRequest[], manifestFile?: string): FixEffect;
  /** a narrower Pin to suggest in the upgrade report when no global one is offered */
  hint?(name: string, fixed: string, requesters: string[], pm: PackageManager): string | undefined;
  /** judges the Pins already in the manifest (network); undefined when there are none */
  audit(text: string, manifestFile: string, r: ScanResult, s: Settings): Promise<OverrideAudit | undefined>;
  /** the upgrade report's Markdown section for that audit */
  formatAudit(a: OverrideAudit): string[];
}

export interface EcosystemAdapter {
  /** also the ecosystem's name in OSV */
  readonly id: EcosystemId;
  /** the adapter's maturity; meant to keep preview ecosystems off unless the user enables them, which nothing does yet */
  readonly status: 'preview' | 'stable';
  /** manifest file names this adapter handles */
  readonly manifests: readonly string[];
  readonly versions: VersionScheme;

  /** the range names a registry version (not a workspace, file, git or alias source), so it can be checked */
  checkable(range: string): boolean;
  readProject(text: string, manifestFile: string, s: Settings, opts: { stopAt?: string }): Promise<ProjectState>;
  /** the project's own name in its manifest, for report titles */
  projectName(text: string): string | undefined;

  fetchInfo(name: string, scope: RegistryScope): Promise<RegistryInfo | null>;
  fetchMeta(name: string, scope: RegistryScope): Promise<PackageMeta | null>;
  /** the package's page on the public registry */
  packageUrl(name: string): string;
  changelogBetween(name: string, repo: RepoRef, from: string, to: string): Promise<{ markdown: string; source: string } | null>;
  /** forgets cached registry replies */
  clearCache(): void;
  /** the package manager's own audit, used when OSV is unreachable; undefined when it can't audit this project */
  auditFallback?(project: ProjectState, graph: Graph): { tool: string; run(): Promise<Hit[]> } | undefined;

  /** the Compatibility check of one Update */
  compat(c: CompatContext): Promise<CompatReport>;
  /** notes the upgrade report adds to a row; a note moves a non-major row to caution */
  upgradeNotes?(name: string, target: string, r: ScanResult): string[];
  /** the commands that apply a group of upgrade report rows */
  installCommands(pm: PackageManager['name'], rows: ReportRow[]): string[];

  rangeEdits(text: string, updates: RangeUpdate[]): TextEdit[];
  fixEffect(text: string, entry: DepEntry, fix: Fix, manifestFile?: string): FixEffect;
  addDependency(text: string, section: Section, name: string, range: string): TextEdit[];
  removeDependency(text: string, name: string): TextEdit[];
  /** lines of the manifest's runnable scripts */
  scriptLocations?(text: string): KeyLoc[];
  pin?: PinSupport;

  /** package imports in a source file of the ecosystem's language */
  locateImports(text: string): ImportRef[];
}
