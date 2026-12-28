import type { DepEntry, PackageManager, Section } from './manifest';
import type { BumpTargets } from './bump';
import type { CompatReport } from './compat';
import type { Finding, LineSummary } from './findings';
import type { DepUsage } from './imports';
import type { UpgradeReport } from './report';
import type { FrameworkInfo, ScanResult } from './scan';

// Replies of the sidecar (src/server.ts) that the JetBrains plugin reads. The Kotlin model in
// platforms/jetbrains/src/main/kotlin/dev/pkgguard/Model.kt must match these and the shapes they name (Finding, Fix,
// FixEffect, TextEdit, ImportFinding, ...); src/test/protocol.test.ts fails when the two disagree.

/** What one package of the scan knows about the registry. */
export interface VersionInfo {
  latest?: string;
  /** stable versions, newest first */
  versions: string[];
  deprecated: Record<string, string>;
}

export interface ScanResponse {
  /** The Ecosystem the manifest was read as: the id of its adapter, which is also its OSV.dev ecosystem name (`npm`). */
  ecosystem: string;
  /** Present when a framework pack applied. */
  framework?: FrameworkInfo;
  entries: DepEntry[];
  installed: Record<string, string>;
  findings: Finding[];
  /** what each dependency line shows at its end and on hover */
  summaries: LineSummary[];
  info: Record<string, VersionInfo>;
  bumps: Record<string, BumpTargets>;
  /** stable versions newer than the installed one, newest first, as the core worked them out */
  newer: Record<string, string[]>;
  lock: ScanResult['lock'];
  pm: PackageManager;
  source: ScanResult['source'];
  /** The image scanner that ran, when `source` is `scanner` (`trivy`, `grype`). */
  scanner?: string;
  notes: string[];
}

export interface CompatResponse extends CompatReport {
  text: string;
}

export interface UpgradeReportResponse {
  markdown: string;
  report: UpgradeReport;
}

export interface ChangelogResponse {
  source?: string;
  markdown?: string;
  url?: string;
}

export interface RepoUrlResponse {
  url: string | null;
  npm: string;
}

/** `versions` answers null when the registry does not know the package. */
export interface VersionsResponse {
  latest?: string;
  versions: string[];
  deprecated?: Record<string, string>;
}

/** Params of `removeDependencyEdits`. */
export interface RemoveDependencyParams {
  text: string;
  name: string;
  /** The section the user removed it from. Optional: without it the package is removed from every dependency section. */
  section?: Section;
}

/** One package.json manifest passed to `importUsage`. */
export interface UsageManifestInput {
  pkgFile: string;
  declared: string[];
}

/** Params of `importUsage`. */
export interface ImportUsageParams {
  roots: string[];
  manifests: UsageManifestInput[];
  overrides?: Record<string, string>;
}

/** Reply of `importUsage`: per-manifest usage counts and whether the scan was incomplete. */
export interface ImportUsageResponse {
  usage: Record<string, Record<string, DepUsage>>;
  /** True when the workspace scan hit the file cap or skipped oversized/unreadable files. */
  incomplete?: boolean;
}
