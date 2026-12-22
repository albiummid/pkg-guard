// The Findings of a check as rows for the output formats: vulnerability Findings grouped by the worst Severity of their Advisories,
// then the other kinds. Shared by the Markdown and SARIF renderers so both order and name the same things.
import { isOwnHit, reportedHits } from '../analysis/findings';
import type { Finding, Severity, Vuln } from '../types';
import type { CheckFile, CheckReport } from './check';

/** Worst first. Unrated Advisories (`unknown`) come after the rated ones. */
export const SEVERITY_ORDER: Severity[] = ['critical', 'high', 'moderate', 'low', 'unknown'];

export const SEVERITY_LABEL: Record<Severity, string> = {
  critical: 'Critical',
  high: 'High',
  moderate: 'Moderate',
  low: 'Low',
  unknown: 'Unrated',
};

/** Human names of the Finding kinds that have no Severity. */
export const KIND_LABEL: Record<Finding['kind'], string> = {
  vuln: 'Vulnerability',
  transitive: 'Transitive vulnerability',
  duplicate: 'Duplicate versions',
  outdated: 'Update available',
  deprecated: 'Deprecated',
  stale: 'Stale range',
  unsynced: 'Out-of-sync install',
};

export interface FindingRow {
  file: CheckFile;
  finding: Finding;
  /** The Advisories behind a vulnerability Finding, unique by id; empty for the other kinds. */
  advisories: Vuln[];
  /** The worst Severity among the Advisories; undefined for the other kinds. */
  severity?: Severity;
}

export const isVulnerability = (finding: Finding): boolean => finding.kind === 'vuln' || finding.kind === 'transitive';

/**
 * The Advisories a vulnerability Finding stands for, as buildFindings groups them: a direct Finding takes the direct hits of its
 * dependency, a transitive one takes every hit of the one vulnerable copy (pkg@version) its worst Advisory belongs to.
 */
export function advisoriesOf(file: CheckFile, finding: Finding): Vuln[] {
  if (!isVulnerability(finding)) return [];
  const mine = reportedHits(file.result, file.settings).filter((h) => h.root === finding.entry.name);
  let chosen = mine.filter(isOwnHit);
  if (finding.kind === 'transitive') {
    const worst = mine.find((h) => !isOwnHit(h) && h.vuln.id === finding.code);
    if (!worst) return [];
    const copy = `${worst.vuln.pkg}@${worst.vuln.version}`;
    chosen = mine.filter((h) => !isOwnHit(h) && `${h.vuln.pkg}@${h.vuln.version}` === copy);
  }
  const byId = new Map<string, Vuln>();
  for (const h of chosen) if (!byId.has(h.vuln.id)) byId.set(h.vuln.id, h.vuln);
  return [...byId.values()];
}

/** The Finding is about packages inside the dependency (an image), whose versions are not the dependency's. */
export const isBundled = (file: CheckFile, finding: Finding): boolean =>
  finding.kind === 'vuln' && file.result.hits.some((h) => h.bundled && h.root === finding.entry.name);

export const rankOf = (severity: Severity): number => SEVERITY_ORDER.indexOf(severity);

/** The worst Severity of a list of Advisories (`unknown` when the list is empty). */
export function worstSeverity(advisories: Vuln[]): Severity {
  return advisories.reduce<Severity>((worst, v) => (rankOf(v.severity) < rankOf(worst) ? v.severity : worst), 'unknown');
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Every Finding of the report, vulnerabilities first (worst Severity first), then the others, each by package and place. */
export function findingRows(report: CheckReport): FindingRow[] {
  const rows: FindingRow[] = report.files.flatMap((file) =>
    file.findings.map((finding) => {
      const advisories = advisoriesOf(file, finding);
      const severity = isVulnerability(finding) ? worstSeverity(advisories) : undefined;
      return { file, finding, advisories, severity };
    }),
  );
  const groupOf = (row: FindingRow): number => (row.severity ? rankOf(row.severity) : SEVERITY_ORDER.length);
  return rows.sort((a, b) =>
    groupOf(a) - groupOf(b)
    || compareText(a.finding.entry.name, b.finding.entry.name)
    || compareText(a.file.file, b.file.file)
    || a.finding.entry.line - b.finding.entry.line
    || compareText(a.finding.kind, b.finding.kind));
}

/** Pkg name and installed version a vulnerability row is about (a transitive row names the vulnerable copy, not the root). */
export function vulnerableCopy(row: FindingRow): { name: string; version: string; via?: string } {
  const [first] = row.advisories;
  if (row.finding.kind === 'transitive' && first) return { name: first.pkg, version: first.version, via: row.finding.entry.name };
  if (isBundled(row.file, row.finding)) return { name: row.finding.entry.name, version: row.file.result.installed.get(row.finding.entry.name) ?? '' };
  return { name: row.finding.entry.name, version: first?.version ?? '' };
}

/** The SARIF and Markdown level of a row: a vulnerability takes its worst Advisory's Severity, the others the Finding's level. */
export function rowLevel(row: FindingRow): 'error' | 'warning' | 'note' {
  if (row.severity) return row.severity === 'critical' || row.severity === 'high' ? 'error' : row.severity === 'low' ? 'note' : 'warning';
  return row.finding.level === 'error' ? 'error' : row.finding.level === 'warning' ? 'warning' : 'note';
}
