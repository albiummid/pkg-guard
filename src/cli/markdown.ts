// Markdown rendering of a check, for a PR comment. Vulnerabilities are tables grouped by Severity; the other Findings are a list.
// GitHub rejects a comment over 65,536 characters, so the Findings are cut to fit and the cut is stated.
import { type CheckReport, scannedFiles } from './check';
import { FindingRow, KIND_LABEL, SEVERITY_LABEL, rankOf, findingRows, isBundled, vulnerableCopy } from './findingRows';

export const GITHUB_COMMENT_LIMIT = 65_536;

/** Hidden marker, so a CI job can find and update its own comment. */
export const MARKDOWN_MARKER = '<!-- pkg-guard-check -->';

/**
 * Escapes text for a Markdown line or table cell. It neutralises the syntax that formats text, makes links, mentions people or
 * renders emoji: `:` (so `:shortcode:` and bare `https://` URLs do not render or autolink) and `www.` (autolinked by GitHub).
 * `.` and `-` are left alone so versions and advisory ids stay copyable. Line breaks are flattened so a value cannot end a table row.
 */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\`*_{}[\]()#!|<>~&@:]/g, (c) => `\\${c}`)
    .replace(/\bwww\./gi, (m) => `${m.slice(0, -1)}\\.`);
}

/** Cuts text to `max` characters (code points), with an ellipsis when it was cut. */
export function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

const length = (text: string): number => Array.from(text).length;

/** A link target that is safe inside `[text](target)`: http(s) only, with the characters that would end the link escaped. */
function linkTarget(url: string): string | undefined {
  if (!/^https?:\/\//.test(url)) return undefined;
  return url.replace(/[ ()<>[\]\\]/g, (c) => encodeURIComponent(c));
}

/** Most advisories listed in one cell: an image can have hundreds, and one row must not use up the comment. */
const MAX_ADVISORIES = 25;

function advisoryCell(row: FindingRow): string {
  const more = row.advisories.length - MAX_ADVISORIES;
  return [...row.advisories].sort((a, b) => rankOf(a.severity) - rankOf(b.severity)).slice(0, more > 0 ? MAX_ADVISORIES : undefined)
    .map((v) => {
      const target = linkTarget(v.url);
      return target ? `[${escapeMarkdown(v.id)}](${target})` : escapeMarkdown(v.id);
    })
    .join(' ') + (more > 0 ? ` and ${more} more` : '');
}

function fixedInCell(row: FindingRow): string {
  if (isBundled(row.file, row.finding)) {
    const n = row.advisories.filter((v) => v.fixedIn).length;
    return n ? `${n} of ${row.advisories.length} in newer packages` : 'no fix known';
  }
  const fixed = [...new Set(row.advisories.map((v) => v.fixedIn).filter((v): v is string => !!v))];
  return fixed.length ? escapeMarkdown(fixed.join(', ')) : 'no fix known';
}

function vulnerabilityRow(row: FindingRow): string {
  const copy = vulnerableCopy(row);
  const guessed = row.finding.kind === 'vuln' && row.file.result.installedFrom?.get(row.finding.entry.name) === 'floor';
  const pkg = copy.via ? `${copy.name} (via ${copy.via})` : copy.name;
  const version = `${copy.version || '?'}${guessed ? ' (range floor)' : ''}`;
  const worst = row.advisories.find((v) => v.severity === row.severity) ?? row.advisories[0];
  const summary = worst ? truncate(worst.summary, 140) : '';
  const location = `${row.file.file}:${row.finding.entry.line + 1}`;
  return `| ${escapeMarkdown(pkg)} | ${escapeMarkdown(version)} | ${advisoryCell(row)} | ${fixedInCell(row)} | ${escapeMarkdown(summary)} | ${escapeMarkdown(location)} |`;
}

function otherLine(row: FindingRow): string {
  const [first] = row.finding.message.split('\n');
  const location = `${row.file.file}:${row.finding.entry.line + 1}`;
  return `- **${escapeMarkdown(KIND_LABEL[row.finding.kind])}** ${escapeMarkdown(location)}: ${escapeMarkdown(truncate(first, 200))}`;
}

function summaryLines(report: CheckReport): string[] {
  const lines: string[] = [];
  const findings = report.files.flatMap((f) => f.findings);
  const scanned = scannedFiles(report.files);
  const count = (level: 'error' | 'warning' | 'info') => findings.filter((f) => f.level === level).length;
  const incomplete = report.files.some((f) => f.result.vulnGaps?.length);
  if (findings.length === 0) lines.push(incomplete ? 'No findings were reported, but the vulnerability check is incomplete.' : `No findings in ${scanned}.`);
  else {
    const n = findings.length;
    lines.push(`**${n} ${n === 1 ? 'finding' : 'findings'}** (${count('error')} error, ${count('warning')} warning, ${count('info')} info) in ${scanned}.`);
  }
  if (report.failOn) {
    const failing = [...report.failing.values()].reduce((sum, list) => sum + list.length, 0);
    lines.push(failing
      ? `**${failing} ${failing === 1 ? 'finding meets' : 'findings meet'}** --fail-on ${report.failOn}.`
      : `No finding meets --fail-on ${report.failOn}.`);
  }
  return lines;
}

/** The advisories that were not checked, with the reasons: shown above the findings so a reader cannot miss that the check is incomplete. */
function gapSection(report: CheckReport): string[] {
  const gaps = report.files.flatMap((f) => (f.result.vulnGaps ?? []).map((gap) => `${escapeMarkdown(f.file)}: ${escapeMarkdown(gap)}`));
  if (gaps.length === 0) return [];
  return ['### Vulnerability check incomplete', '', 'Some advisories were not checked, so a clean result here is not a clean project:', '', ...gaps.map((g) => `- ${g}.`)];
}

/** The whole document with the first `shown` rows. */
function document(report: CheckReport, rows: FindingRow[], shown: number): string {
  // each summary line is its own paragraph (or quote), so they are not run together
  const out: string[] = [MARKDOWN_MARKER, '## Pkg Guard check', '', summaryLines(report).join('\n\n')];
  const notice = gapSection(report);
  if (notice.length) out.push('', ...notice);
  let current: string | undefined;
  for (const row of rows.slice(0, shown)) {
    const key = row.severity ?? 'other';
    if (key !== current) {
      current = key;
      out.push('', `### ${key === 'other' ? 'Other findings' : SEVERITY_LABEL[key]}`, '');
      if (key !== 'other') out.push('| Package | Version | Advisories | Fixed in | Summary | Location |', '| --- | --- | --- | --- | --- | --- |');
    }
    out.push(key === 'other' ? otherLine(row) : vulnerabilityRow(row));
  }
  const hidden = rows.length - shown;
  if (hidden > 0) {
    out.push('', `**${hidden} more ${hidden === 1 ? 'finding' : 'findings'} not shown** to stay within GitHub's ${GITHUB_COMMENT_LIMIT.toLocaleString('en-US')}-character comment limit. Run \`pnpm cli check\` for the full list.`);
  }
  const version = report.version ? ` ${report.version}` : '';
  out.push('', '---', `_Generated by Pkg Guard${version} with \`pnpm cli check\`. Vulnerabilities are grouped by the worst severity of their advisories._`);
  return out.join('\n');
}

/**
 * Renders the check as Markdown. When the whole document would exceed `limit` characters, the fewest rows are dropped that make it fit,
 * and a line says how many findings were left out.
 */
export function renderMarkdown(report: CheckReport, limit = GITHUB_COMMENT_LIMIT): string {
  const rows = findingRows(report);
  const full = document(report, rows, rows.length);
  if (length(full) <= limit) return full;
  // The length grows with the number of rows shown, so the largest count that fits is found by binary search.
  let lo = 0;
  let hi = rows.length - 1;
  let best = document(report, rows, 0);
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const text = document(report, rows, mid);
    if (length(text) <= limit) {
      best = text;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}
