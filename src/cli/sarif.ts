// SARIF 2.1.0 rendering of a check, for code scanning. The log is checked against the official schema by the tests (structurally,
// for the fields this writer uses). One rule per kind of Finding; one result per Finding.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Finding, Severity } from '../types';
import type { CheckFile, CheckReport } from './check';
import { FindingRow, KIND_LABEL, findingRows, rowLevel, vulnerableCopy } from './findingRows';

export const SARIF_SCHEMA = 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json';
const REPO_URL = 'https://github.com/albiummid/pkg-guard';
/** Key of the partialFingerprints entry. Bump the version when the fingerprint's inputs change. */
export const FINGERPRINT_KEY = 'pkgGuardFinding/v1';
/** The base every result URI is relative to: the repository root (the git top-level, or the checked folder outside git). */
export const URI_BASE = '%SRCROOT%';

/**
 * The `security-severity` GitHub code scanning reads (0.0 to 10.0) for each vulnerability Severity. An unrated Advisory gets a middle
 * score, so it is shown without being ranked as harmless or as critical. See docs/adr/0004-check-output-formats.md.
 */
export const SECURITY_SEVERITY: Record<Severity, string> = { critical: '9.5', high: '8.0', moderate: '5.5', low: '2.0', unknown: '5.0' };

interface SarifRule {
  id: string;
  shortDescription: { text: string };
  helpUri: string;
  help: { text: string; markdown: string };
  properties?: { tags: string[] };
}

/** One rule per Finding kind. The rule id is the stable key code scanning groups alerts by. */
const RULE_ID: Record<Finding['kind'], string> = {
  vuln: 'pkg-guard/vulnerability',
  transitive: 'pkg-guard/transitive-vulnerability',
  duplicate: 'pkg-guard/duplicate-versions',
  outdated: 'pkg-guard/update-available',
  deprecated: 'pkg-guard/deprecated',
  stale: 'pkg-guard/stale-range',
  unsynced: 'pkg-guard/out-of-sync-install',
};

const RULE_TEXT: Record<Finding['kind'], string> = {
  vuln: 'A direct dependency has a known vulnerability (Advisory from OSV.dev, or from an image scanner for a Dockerfile). Update or pin it to a fixed version, or suppress the advisory.',
  transitive: 'A package pulled in by a direct dependency has a known vulnerability. Upgrade the parent, or pin the package to a fixed version.',
  duplicate: 'The lockfile installs more than one version of a package through this dependency.',
  outdated: 'A newer version of this dependency is available within its declared range or on the registry.',
  deprecated: 'The registry marks this dependency version as deprecated.',
  stale: 'The declared range allows a newer installed version than its floor, so the range is out of date.',
  unsynced: 'node_modules or the lockfile does not match the declared range. Run the package manager install.',
};

const RULES: SarifRule[] = (Object.keys(RULE_ID) as Finding['kind'][]).map((kind) => ({
  id: RULE_ID[kind],
  shortDescription: { text: KIND_LABEL[kind] },
  helpUri: `${REPO_URL}/blob/master/README.md#check-in-ci`,
  help: { text: RULE_TEXT[kind], markdown: RULE_TEXT[kind] },
  ...(kind === 'vuln' || kind === 'transitive' ? { properties: { tags: ['security'] } } : {}),
}));

const isUsableInt = (value: unknown, min: number): value is number => Number.isInteger(value) && (value as number) >= min;

/**
 * The manifest's path relative to the base folder, as a URI reference (`/`-separated, each segment encoded). Undefined when the
 * manifest is not inside the base: a result never points outside the repository, so it is reported without a location instead.
 */
export function relativeUri(file: CheckFile, base: string): string | undefined {
  const manifest = fs.existsSync(file.manifest) ? fs.realpathSync.native(file.manifest) : path.resolve(file.manifest);
  const rel = path.relative(base, manifest);
  if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) return undefined;
  return rel.split(path.sep).map(encodeURIComponent).join('/');
}

function location(uri: string, row: FindingRow): object {
  const { entry } = row.finding;
  const physical: { artifactLocation: { uri: string; uriBaseId: string }; region?: object } = {
    artifactLocation: { uri, uriBaseId: URI_BASE },
  };
  if (isUsableInt(entry.line, 0)) {
    // SARIF columns are 1-based and the end is exclusive: the dependency name's opening quote to the version's closing quote.
    const region: Record<string, number> = { startLine: entry.line + 1 };
    if (isUsableInt(entry.nameStart, 0)) region.startColumn = entry.nameStart + 1;
    if (isUsableInt(entry.end, 0)) region.endColumn = entry.end + 1;
    physical.region = region;
  }
  return { physicalLocation: physical };
}

/**
 * Stable across runs for the same dependency and the same Advisories. The section is part of the key, so a package listed in both
 * dependencies and devDependencies gives two alerts. A changed advisory set gives a new fingerprint: the old alert closes and a new one
 * opens, which is how code scanning treats a different finding.
 */
function fingerprint(row: FindingRow, uri: string): string {
  const ids = row.advisories.length ? [...new Set(row.advisories.map((v) => v.id))].sort() : [row.finding.code ?? ''];
  const key = [row.finding.kind, uri, row.finding.entry.section, row.finding.entry.name, ...ids].join('\n');
  return createHash('sha256').update(key).digest('hex');
}

function result(row: FindingRow, base: string): object {
  const { file, finding, advisories } = row;
  const copy = vulnerableCopy(row);
  const properties: Record<string, unknown> = { package: copy.name, version: copy.version, section: finding.entry.section };
  if (copy.via) properties.via = copy.via;
  if (row.severity) {
    properties.severity = row.severity;
    properties['security-severity'] = SECURITY_SEVERITY[row.severity];
  }
  if (advisories.length) {
    properties.advisories = advisories.map((v) => v.id);
    properties.fixedIn = [...new Set(advisories.map((v) => v.fixedIn).filter((v): v is string => !!v))];
  }
  const uri = relativeUri(file, base);
  const fingerprintKey = fingerprint(row, uri ?? file.file);
  return {
    ruleId: RULE_ID[finding.kind],
    level: rowLevel(row),
    message: { text: finding.message },
    ...(uri ? { locations: [location(uri, row)] } : {}),
    partialFingerprints: { [FINGERPRINT_KEY]: fingerprintKey },
    properties,
  };
}

/** The base folder results are relative to: the report's repository root, or the working folder when the report has none. */
const baseOf = (report: CheckReport): string => report.repoRoot ?? process.cwd();

/** The SARIF log of a check. */
export function sarifLog(report: CheckReport): object {
  const base = baseOf(report);
  const notifications = report.files.flatMap((f) =>
    (f.result.vulnGaps ?? []).map((gap) => ({ level: 'warning', message: { text: `${f.file}: vulnerability check incomplete: ${gap}.` } })));
  const gaps = report.files.flatMap((f) => (f.result.vulnGaps ?? []).map((gap) => `${f.file}: ${gap}`));
  const driver: Record<string, unknown> = { name: 'pkg-guard', informationUri: REPO_URL, rules: RULES };
  if (report.version) driver.version = report.version;
  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [{
      tool: { driver },
      invocations: [{ executionSuccessful: true, ...(notifications.length ? { toolExecutionNotifications: notifications } : {}) }],
      columnKind: 'utf16CodeUnits',
      // the base of the result URIs is named without a location, so no absolute path or file URI is written
      originalUriBaseIds: { [URI_BASE]: {} },
      // the reasons an advisory check was incomplete, for readers that do not look at invocations
      ...(gaps.length ? { properties: { vulnGaps: gaps } } : {}),
      results: findingRows(report).map((row) => result(row, base)),
    }],
  };
}

export function renderSarif(report: CheckReport): string {
  return `${JSON.stringify(sarifLog(report), null, 2)}\n`;
}
