// The seam between the ecosystem-neutral core (scan pipeline, Findings, upgrade report, OSV client, protocol) and everything that
// belongs to one package ecosystem. Core modules reach an ecosystem only through an EcosystemAdapter taken from the registry
// (src/ecosystems/registry.ts); src/test/ecosystemBoundary.test.ts fails when one imports an adapter's modules directly.
// See GLOSSARY.md (Ecosystem, Ecosystem adapter) and docs/adr/0005-ecosystem-adapter-seam.md.
import type {
  BumpKind,
  BumpTargets,
  ChangelogResponse,
  CompatContext,
  CompatReport,
  DepEntry,
  Finding,
  Fix,
  FixEffect,
  Graph,
  Hit,
  ImportRef,
  ImportUsageResponse,
  KeyLoc,
  Manifest,
  PinRequest,
  RangeUpdate,
  RegistryInfo,
  RepoUrlResponse,
  ReportRow,
  ScanResult,
  Section,
  Settings,
  Suggestion,
  TextEdit,
  UsageManifestInput,
} from '../types';
import type { OverrideAudit } from '../types/overrides';

/** Seams for tests. */
export interface ScanOptions {
  /** The highest folder searched for lockfiles and installed copies; unset searches up to the filesystem root. */
  stopAt?: string;
}

/**
 * How an ecosystem orders and matches versions. The core never compares version strings itself, because the order differs per
 * ecosystem (semver, PEP 440, Go's pseudo-versions, ...). Anything about ranges is only asked of ecosystems that have ranges.
 */
export interface VersionScheme {
  /**
   * The manifest names exact versions, not ranges (Go). The core then has no Floor version, no Allowed versions and no Stale range
   * for this ecosystem.
   */
  readonly exactVersions?: true;
  compare(a: string, b: string): number;
  gt(a: string, b: string): boolean;
  /** Not a prerelease (or the ecosystem's equivalent). */
  isStable(version: string): boolean;
  major(version: string): number | null;
  isPrerelease(version: string): boolean;
  /** The series of versions that accept each other under the ecosystem's compatible-release rule (1.x, 0.4.x), or null. */
  series(version: string): string | null;
  /** The fix is in a major the version is not in. */
  crossesMajor(version: string | undefined, fixed: string | undefined): boolean;
  diffKind(from: string, to: string): BumpKind | null;
  satisfies(version: string, range: string): boolean;
  /** The text is a version constraint this scheme can evaluate. */
  isRange(range: string): boolean;
  /** The Floor version of a Declared range, or null when it has none. */
  floorVersion(range: string): string | null;
  /** The lowest version a range allows, for the simple forms; null when it cannot be told. */
  lowestVersion(range: string): string | null;
  /** The operator an Update keeps when it rewrites a Declared range ("^", "~", ">=", ""). */
  rangePrefix(range: string): string;
  /**
   * The Declared range an Update to `version` writes, for an ecosystem where "operator plus version" (the default) would not keep
   * the range's style. Use `rewriteRange` below, never this directly.
   */
  rewriteRange?(range: string, version: string): string;
  /** A range that names a tag or channel (`latest`, `next`) rather than a version. */
  isTagRange(range: string): boolean;
  bumpTargets(installed: string, versions: string[]): BumpTargets;
  newerVersions(installed: string | undefined, versions: string[]): string[];
}

/** The Declared range an Update to `version` writes in place of `range`, keeping its style. */
export const rewriteRange = (v: VersionScheme, range: string, version: string): string => v.rewriteRange?.(range, version) ?? v.rangePrefix(range) + version;

/** Where a registry lookup reads its configuration from. */
export interface RegistryContext {
  /** The default registry URL from the settings. */
  registry: string;
  /** The manifest being scanned; project-level registry configuration is read from its folder. */
  pkgFile?: string;
  /** The host trusts the workspace: only then is project-level registry configuration read. */
  trusted?: boolean;
}

export interface RegistryClient {
  /** What the registry knows about one package: latest, versions, deprecated versions. Null when unknown or unreachable. */
  fetchInfo(name: string, ctx: RegistryContext): Promise<RegistryInfo | null>;
  /** The newest stable versions to suggest above `installed`: in its major, and in a higher one. */
  suggest(installed: string, info: RegistryInfo): Suggestion;
  /** The version an Update to at least `min` should pick. */
  pickAtLeast(min: string, installed: string, info: RegistryInfo | null): string;
  /** The newest stable version to suggest. */
  latestStable(info: RegistryInfo): string | undefined;
  changelog(name: string, from: string, to: string, ctx: RegistryContext): Promise<ChangelogResponse>;
  repoUrl(name: string, ctx: RegistryContext): Promise<RepoUrlResponse>;
  clearCache(): void;
}

/** What the adapter works out of a manifest, its lockfile and the installed copies, before any network call. */
export interface ResolvedProject {
  /** The scan result so far: entries, installed versions, notes. `info` and `hits` are still empty. */
  result: ScanResult;
  /** The dependency graph, with a root for every dependency that has a version (synthesised when there is no lockfile). */
  graph: Graph;
  /** Declared range of each dependency that is checked at its Floor version because nothing is installed. */
  floorRanges: Map<string, string>;
  /** The folder of the lockfile, where an audit tool runs. */
  lockDir?: string;
  /** The manifest cannot be read yet: the result already says so, and nothing more is checked. */
  unreadable?: boolean;
}

/** An Out-of-sync install Finding's text, decided by the ecosystem. The Fix is the Sync. */
export interface SyncProblem {
  message: string;
  inline: string;
}

/** An ecosystem audit tool the engine may fall back on when OSV.dev is unreachable. */
export interface AuditFallback {
  /** The lockfile kinds it can audit. */
  kinds: readonly string[];
  /** Throws unless it returns a complete report. */
  run(kind: string, cwd: string): Promise<Hit[]>;
}

/** The Pin capability: forcing a version of a transitive package from the manifest. Absent when the ecosystem has no way to. */
export interface PinCapability {
  /** The Declared range that forces `version`; `^version` when absent. Use `pinRange` below, never this directly. */
  range?(version: string): string;
  /** The manifest a Pin must be written to, when that is not the scanned one. */
  target(pkgFile: string | undefined, text?: string): string | undefined;
  /** The edit a single Pin Fix makes. */
  effect(text: string, fix: Extract<Fix, { type: 'addOverride' }>, pkgFile?: string): FixEffect;
  /** The edit of several Pins at once. */
  effects(text: string, pins: PinRequest[], pkgFile?: string): FixEffect;
  /** Judges each Pin the project already has against what it would get without it. */
  audit(text: string, pkgFile: string, r: ScanResult, s: Settings): Promise<OverrideAudit | undefined>;
  /** What to do when no global Pin is offered for a row of the upgrade report, if the tool has something to suggest. */
  hint(r: ScanResult, row: { name: string; fixedIn?: string }, hits: Hit[]): string | undefined;
}

/** The Declared range a Pin to `version` writes. */
export const pinRange = (pin: PinCapability | undefined, version: string): string => pin?.range?.(version) ?? `^${version}`;

/** The Compatibility check of an Update, with the rules the ecosystem has. */
export interface CompatCapability {
  check(ctx: CompatContext): Promise<CompatReport>;
  /**
   * Whether a dependent with this manifest works with `target` of `name`, for an ecosystem where that is not told by peer ranges.
   * The upgrade report uses it to tell which other upgrade resolves a Compatibility issue.
   */
  accepts?(manifest: Manifest, name: string, target: string, standsFor?: CompatContext['standsFor']): boolean;
}

/** What a vulnerability source found. Everything it could not check is in `vulnGaps`, so an incomplete check never reads as a clean one. */
export interface VulnerabilityScanOutput {
  hits: Hit[];
  source: ScanResult['source'];
  /** The program that did the check, if one did. */
  scanner?: string;
  notes: string[];
  vulnGaps: string[];
}

/** Replaces the OSV.dev lookup, for an ecosystem whose dependencies OSV.dev does not know. See docs/adr/0007-docker-image-scanning.md. */
export interface VulnerabilitySource {
  scan(resolved: ResolvedProject, s: Settings): Promise<VulnerabilityScanOutput>;
  clearCache(): void;
}

/** Declared ranges that can carry a digest next to the version, as image references do. */
export interface DigestSupport {
  /** Looks up the digests the Findings and Fixes of a scan need. Runs after the registry step. */
  prepare(r: ScanResult, s: Settings, ctx: RegistryContext): Promise<void>;
  /** What an Update to `version` writes. No `range` when the entry cannot be edited; `note` is added to the Finding's message. */
  update(e: DepEntry, version: string, info: RegistryInfo): { range?: string; note?: string };
  /** The Findings about the digest of one entry. */
  findings(e: DepEntry, r: ScanResult, s: Settings): Finding[];
}

/** Import warnings and Usage tags: mapping source files back to the packages they import. */
export interface ImportSupport {
  /**
   * The package imports of one source file. `declared` are the dependencies of the manifests above it, for an ecosystem that
   * maps an import to a package by what the package declares (DepEntry.importPrefixes).
   */
  locate(text: string, declared?: DepEntry[]): ImportRef[];
  /** File extensions of the source files that are searched. */
  sourceExtensions: ReadonlySet<string>;
  /** Usage tags; absent when the ecosystem has Import warnings only. */
  scanWorkspaceUsage?(roots: string[], manifests: UsageManifestInput[], overrides?: Map<string, string>): Promise<ImportUsageResponse>;
  clearUsageCache?(): void;
}

/** Workspaces: several manifests in one repository that share a lockfile. */
export interface WorkspaceSupport {
  /** The member patterns `root` declares. */
  declaredPatterns(root: string): string[];
  /** True when the member folder `rel` is matched by the patterns and not excluded by a later negated one. */
  matches(patterns: string[], rel: string): boolean;
}

/** Wording and commands of the upgrade report that depend on the ecosystem's tools. */
export interface UpgradeReportSupport {
  /** The commands that apply the rows, per dependency section. */
  installCommands(tool: string, rows: ReportRow[]): string[];
  /** Adds the notes an ecosystem has about one row (for example a typings package ahead of the runtime). May also raise its bucket. */
  noteRow(row: ReportRow, r: ScanResult): void;
  /** The name of the project, if the manifest has one. */
  projectName(text: string): string | undefined;
  /** Sentences of the report that name npm's concepts, for an ecosystem with others. */
  wording?: {
    /** said when no Compatibility check ran */
    unchecked: string;
    safe: string;
    caution: string;
  };
}

export interface EcosystemAdapter {
  /** The id doubles as the ecosystem name OSV.dev uses (`npm`, `Packagist`, `PyPI`, ...) and appears in scan responses. */
  readonly id: string;
  /** The manifest file names this ecosystem handles. The first is the one a project is created with. */
  readonly manifestNames: readonly string[];
  /** Further file names it handles, for manifests whose name follows a pattern (`Dockerfile.dev`). */
  matchesManifest?(fileName: string, file: string): boolean;
  readonly versions: VersionScheme;
  readonly registry: RegistryClient;

  /** The dependencies a manifest declares, with their text positions. */
  locateDeps(text: string): DepEntry[];
  /** A Declared range that names a registry version, as opposed to a workspace, file, git or alias source. */
  isRegistryRange(range: string): boolean;
  /** The package a dependency name stands for, when an entry's name can say more than that. Suppressions of a package go by it. */
  packageName?(name: string): string;
  /** Reads the manifest, its lockfile and the installed copies. Never touches the network. */
  resolve(text: string, pkgFile: string, s: Settings, opts: ScanOptions): Promise<ResolvedProject>;
  /** The Out-of-sync install problem of one dependency, if it has one. */
  outOfSync(e: DepEntry, r: ScanResult): SyncProblem | undefined;

  /** Edits that rewrite Declared ranges, keeping their operator. */
  rangeEdits(text: string, updates: RangeUpdate[]): TextEdit[];
  addDependencyEdits(text: string, section: string, name: string, range: string): TextEdit[];
  removeDependencyEdits(text: string, name: string, section?: Section): TextEdit[];
  /** The lines of the manifest's script entries, for hosts that offer to run them. */
  scriptLocations?(text: string): KeyLoc[];

  readonly pin?: PinCapability;
  /** Why there is no Pin, said in a scan note when a Transitive vulnerability with a fixed version was found. */
  readonly noPinReason?: string;
  /** One environment installs one copy of a package, whatever versions the lockfile records, so there are no Duplicate versions. */
  readonly singleCopy?: true;
  readonly compat?: CompatCapability;
  readonly imports?: ImportSupport;
  readonly vulnerabilitySource?: VulnerabilitySource;
  readonly digests?: DigestSupport;
  readonly auditFallback?: AuditFallback;
  readonly workspaces?: WorkspaceSupport;
  readonly report: UpgradeReportSupport;
}
