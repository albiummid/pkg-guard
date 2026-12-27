// Composer version constraints: `^`, `~`, `*`, comparison operators, hyphen ranges, `,` / space (and), `|` / `||` (or) and
// stability flags (`@beta`). See https://getcomposer.org/doc/articles/versions.md
import { compareParsed, DEV, parseVersion, STABLE, Version } from './version';

type Op = '>' | '>=' | '<' | '<=' | '=' | '!=';
interface Comparator {
  op: Op;
  v: Version;
}
interface Group {
  all: Comparator[];
  /** the group names a prerelease or a stability flag, so it allows prereleases */
  prerelease: boolean;
}

/** `v` with the numbers after position `at` (0-based) zeroed, the one at `at` raised by one, below any of its prereleases. */
function above(v: Version, at: number): Version {
  return { nums: v.nums.map((n, i) => (i < at ? n : i === at ? n + 1 : 0)), stage: DEV, stageNum: [], segments: 4 };
}

/** A bound written without a stability includes the prereleases of its version, as Composer's `-dev` bounds do. */
const lower = (v: Version, text: string): Version => (/[a-z]/i.test(text.replace(/^v/i, '')) ? v : { ...v, stage: DEV });

/** The comparators of one term (`^1.2`, `~1.2.3`, `1.2.*`, `>=1`, `1.2.3`), or null when it cannot be read. */
function term(text: string): Comparator[] | null {
  let m: RegExpExecArray | null;
  if (/^v?\*(\.\*)*$/i.test(text) || /^x$/i.test(text)) return [];
  if ((m = /^v?(\d+(?:\.\d+){0,2})(?:\.[*x])+$/i.exec(text))) {
    const v = parseVersion(m[1])!;
    return [{ op: '>=', v: { ...v, stage: DEV } }, { op: '<', v: above(v, v.segments - 1) }];
  }
  if ((m = /^(\^|~|>=|<=|!=|<>|==|=|>|<)?\s*(.+)$/.exec(text))) {
    const op = m[1] ?? '=';
    const v = parseVersion(m[2]);
    if (!v) return null;
    if (op === '^') {
      // the first non-zero number written is the one that may not change
      const first = v.nums.findIndex((n, i) => n !== 0 && i < v.segments);
      return [{ op: '>=', v: lower(v, m[2]) }, { op: '<', v: above(v, first < 0 ? v.segments - 1 : first) }];
    }
    if (op === '~') return [{ op: '>=', v: lower(v, m[2]) }, { op: '<', v: above(v, Math.max(0, v.segments - 2)) }];
    if (op === '>=' || op === '<') return [{ op, v: lower(v, m[2]) }];
    return [{ op: op === '==' ? '=' : op === '<>' ? '!=' : (op as Op), v }];
  }
  return null;
}

function group(text: string): Group | null {
  let prerelease = false;
  // `dev-main as 1.0.x-dev` and a `#commit` reference name a branch build; neither changes which versions are allowed
  let body = text.replace(/\s+as\s+\S+/g, '').replace(/#[0-9a-f]+/gi, '').trim();
  body = body.replace(/@(dev|alpha|beta|rc|stable)\b/gi, (_, flag: string) => {
    if (flag.toLowerCase() !== 'stable') prerelease = true;
    return '';
  }).trim();
  if (!body) return { all: [], prerelease };
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(body);
  if (hyphen) {
    const from = parseVersion(hyphen[1]);
    const to = parseVersion(hyphen[2]);
    if (!from || !to) return null;
    // a partial upper end covers everything below the next value of its last number
    const top: Comparator = to.segments >= 3 || to.stage !== STABLE ? { op: '<=', v: to } : { op: '<', v: above(to, to.segments - 1) };
    return { all: [{ op: '>=', v: lower(from, hyphen[1]) }, top], prerelease: prerelease || from.stage < STABLE || to.stage < STABLE };
  }
  const terms = body.replace(/(>=|<=|!=|<>|==|=|>|<|\^|~)\s+/g, '$1').split(/[\s,]+/).filter(Boolean);
  const all: Comparator[] = [];
  for (const t of terms) {
    const c = term(t);
    if (!c) return null;
    all.push(...c);
    if (/\d[-._]?(dev|alpha|beta|rc|a|b)\d*(\.\d+)*$/i.test(t)) prerelease = true;
  }
  return { all, prerelease };
}

/** The alternatives of a constraint; null when any of them cannot be read (a branch name, `self.version`). */
function parse(constraint: string): Group[] | null {
  const groups = constraint.split(/\s*\|\|?\s*/).map((g) => group(g));
  return constraint.trim() && groups.every(Boolean) ? (groups as Group[]) : null;
}

const holds = (v: Version, c: Comparator): boolean => {
  const d = compareParsed(v, c.v);
  return c.op === '>' ? d > 0 : c.op === '>=' ? d >= 0 : c.op === '<' ? d < 0 : c.op === '<=' ? d <= 0 : c.op === '=' ? d === 0 : d !== 0;
};

export const isConstraint = (constraint: string): boolean => parse(constraint) !== null;

/** A prerelease satisfies only an alternative that names a prerelease or a stability flag. */
export function satisfies(version: string, constraint: string): boolean {
  const v = parseVersion(version);
  if (!v) return false;
  return (parse(constraint) ?? []).some((g) => (v.stage >= STABLE || g.prerelease) && g.all.every((c) => holds(v, c)));
}

function format(v: Version): string {
  const nums = v.nums[3] ? v.nums : v.nums.slice(0, 3);
  return nums.join('.');
}

/** The lowest version the constraint names as a lower bound; null when an alternative has none (`*`, `<2.0`). */
export function floorVersion(constraint: string): string | null {
  let best: Version | undefined;
  for (const g of parse(constraint) ?? []) {
    let low: Version | undefined;
    for (const c of g.all) if ((c.op === '>=' || c.op === '>' || c.op === '=') && (!low || compareParsed(c.v, low) > 0)) low = c.v;
    if (!low) return null;
    if (!best || compareParsed(low, best) < 0) best = low;
  }
  return best ? format(best) : null;
}
