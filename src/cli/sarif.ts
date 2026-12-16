// SARIF 2.1.0 rendering of a check, for code scanning. The log is checked against the official schema by the tests (structurally,
// for the fields this writer uses). One rule per kind of Finding; one result per Finding.
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Finding } from '../types';
import type { CheckFile, CheckReport } from './check';
import { FindingRow, KIND_LABEL, findingRows, rowLevel, vulnerableCopy } from './findingRows';

export const SARIF_SCHEMA = 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json';
const REPO_URL = 'https://github.com/albiummid/pkg-guard';
/** Key of the partialFingerprints entry. Bump the version when the fingerprint's inputs change. */
export const FINGERPRINT_KEY = 'pkgGuardFinding/v1';

interface SarifRule {
  id: string;
  shortDescription: { text: string };
  helpUri: string;
  help: { text: string };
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
  vuln: 'A direct dependency has a known vulnerability (Advisory from OSV.dev). Update or pin it to a fixed version, or suppress the advisory.',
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
  help: { text: RULE_TEXT[kind] },
  ...(kind === 'vuln' || kind === 'transitive' ? { properties: { tags: ['security'] } } : {}),
}));

const isUsableInt = (value: unknown, min: number): value is number => Number.isInteger(value) && (value as number) >= min;

/**
 * The URI of the manifest a result points at: relative to the folder the check ran in (the repository root in CI) when it is inside it,
 * otherwise a file URI.
 */
export function artifactUri(file: CheckFile): string {
  if (/^([a-zA-Z]:|\/|\.\.)/.test(file.file) || path.isAbsolute(file.file)) return pathToFileURL(file.manifest).href;
  return file.file.split('/').map(encodeURIComponent).join('/');
}

function location(file: CheckFile, row: FindingRow): object {
  const { entry } = row.finding;
  const physical: { artifactLocation: { uri: string }; region?: object } = { artifactLocation: { uri: artifactUri(file) } };
  if (isUsableInt(entry.line, 0)) {
    // SARIF columns are 1-based and the end is exclusive: the dependency name's opening quote to the version's closing quote.
    const region: Record<string, number> = { startLine: entry.line + 1 };
    if (isUsableInt(entry.nameStart, 0)) region.startColumn = entry.nameStart + 1;
    if (isUsableInt(entry.end, 0)) region.endColumn = entry.end + 1;
    physical.region = region;
  }
  return { physicalLocation: physical };
}

/** Stable across runs: the same dependency with the same Advisories (or the same kind of Finding) gets the same fingerprint. */
function fingerprint(row: FindingRow): string {
  const ids = row.advisories.length ? [...new Set(row.advisories.map((v) => v.id))].sort() : [row.finding.code ?? ''];
  const key = [row.finding.kind, row.file.file, row.finding.entry.name, ...ids].join('\n');
  return createHash('sha256').update(key).digest('hex');
}

function result(row: FindingRow): object {
  const { file, finding, advisories } = row;
  const copy = vulnerableCopy(row);
  const properties: Record<string, unknown> = { package: copy.name, version: copy.version };
  if (copy.via) properties.via = copy.via;
  if (row.severity) properties.severity = row.severity;
  if (advisories.length) {
    properties.advisories = advisories.map((v) => v.id);
    properties.fixedIn = [...new Set(advisories.map((v) => v.fixedIn).filter((v): v is string => !!v))];
  }
  return {
    ruleId: RULE_ID[finding.kind],
    level: rowLevel(row),
    message: { text: finding.message },
    locations: [location(file, row)],
    partialFingerprints: { [FINGERPRINT_KEY]: fingerprint(row) },
    properties,
  };
}

/** The SARIF log of a check. */
export function sarifLog(report: CheckReport): object {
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
      // the reasons an advisory check was incomplete, for readers that do not look at invocations
      ...(gaps.length ? { properties: { vulnGaps: gaps } } : {}),
      results: findingRows(report).map(result),
    }],
  };
}

export function renderSarif(report: CheckReport): string {
  return `${JSON.stringify(sarifLog(report), null, 2)}\n`;
}
