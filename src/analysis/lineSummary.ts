import { DepEntry, Finding, LineSummary, VulnerablePackage } from '../types';

const LEVEL_RANK: Record<Finding['level'], number> = { info: 0, warning: 1, error: 2 };

const isVuln = (f: Finding): boolean => f.kind === 'vuln' || f.kind === 'transitive';
const isMajor = (f: Finding): boolean => f.inline.endsWith(' major');
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The vulnerable packages behind a dependency line, most vulnerabilities first, one row for each installed copy. */
function vulnerablePackages(fs: Finding[]): VulnerablePackage[] {
  return fs.flatMap((f) => (f.vulnerable ? [f.vulnerable] : [])).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * The version the line names. The fix of the dependency's own vulnerabilities comes first, then the newest version in the installed
 * major. A newer major is named (and marked) only when it is the only version there is to move to.
 */
function targetOf(fs: Finding[]): { version: string; major: boolean } | undefined {
  const fix = fs.find((f) => f.kind === 'vuln' && f.target);
  if (fix?.target) return { version: fix.target, major: false };
  const updates = fs.filter((f) => f.kind === 'outdated' && f.target);
  const update = updates.find((f) => !isMajor(f)) ?? updates[0];
  return update?.target ? { version: update.target, major: isMajor(update) } : undefined;
}

/** The line's text in words (editor) and in symbols (sidebar rows, which are narrow). Never claims that the version fixes everything. */
function lineTexts(fs: Finding[], count: number): { text: string; short: string } {
  const target = targetOf(fs);
  // what the deprecation Finding says at the end of its line: `deprecated`, or `end of life` for a framework release
  const deprecated = fs.find((f) => f.kind === 'deprecated')?.inline.replace(/^⚠ /, '');
  const unsynced = fs.find((f) => f.kind === 'unsynced')?.inline;
  if (count) {
    const noFix = !target && !deprecated && fs.filter(isVuln).every((f) => f.unfixed);
    const major = target?.major ? ' (major)' : '';
    return {
      text: [`⚠ ${plural(count, 'vulnerability', 'vulnerabilities')}`, deprecated, target && `update to ${target.version}${major}`, noFix && 'no fix yet'].filter(Boolean).join(', '),
      short: [`⚠ ${count}${target ? ` → ${target.version}${major}` : ''}`, deprecated, noFix && 'no fix'].filter(Boolean).join(' | '),
    };
  }
  const words = [deprecated && `⚠ ${deprecated}`, unsynced, target && `${target.major ? 'major update' : 'update'} available: ${target.version}`].filter(Boolean);
  const symbols = [deprecated && `⚠ ${deprecated}`, unsynced, target && (target.major ? `⇡ ${target.version} major` : `↑ ${target.version}`)].filter(Boolean);
  return { text: words.join(', ') || fs[0].inline, short: symbols.join(' | ') || fs[0].inline };
}

function summarize(entry: DepEntry, fs: Finding[]): LineSummary {
  const packages = vulnerablePackages(fs);
  const total = packages.reduce((n, p) => n + p.count, 0);
  const direct = fs.filter((f) => f.kind === 'vuln').reduce((n, f) => n + (f.vulnerable?.count ?? 0), 0);
  const split = [direct ? `${direct} direct` : '', total - direct ? `${total - direct} transitive` : ''].filter(Boolean).join(', ');
  return {
    line: entry.line,
    name: entry.name,
    level: fs.reduce((a, b) => (LEVEL_RANK[b.level] > LEVEL_RANK[a.level] ? b : a)).level,
    ...lineTexts(fs, total),
    ...(total ? { headline: `${plural(total, 'vulnerability', 'vulnerabilities')} (${split})` } : {}),
    packages,
    notes: fs.filter((f) => !isVuln(f)).map((f) => f.message.split('\n')[0]),
  };
}

/**
 * What each dependency line shows: one short text at its end, and the details for its hover. Built here so every editor shows the same.
 * A line without Findings has no summary.
 */
export function lineSummaries(findings: Finding[]): LineSummary[] {
  const byEntry = new Map<string, Finding[]>();
  for (const f of findings) {
    const key = `${f.entry.line}:${f.entry.nameStart}`;
    byEntry.set(key, [...(byEntry.get(key) ?? []), f]);
  }
  return [...byEntry.values()].map((fs) => summarize(fs[0].entry, fs));
}
