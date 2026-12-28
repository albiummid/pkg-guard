// Version specifiers: PEP 440 (`>=2,<3`, `~=1.4`, `==1.*`, `!=`), and Poetry's `^`, `~`, bare versions and `||` unions.
import { compare, compareRelease, isPrerelease, parse, Version } from './version';

export interface Clause {
  op: string;
  version: string;
  /** `==1.4.*` */
  wildcard: boolean;
  /** the space written between the operator and the version */
  gap?: string;
}

const CLAUSE = /^(===|==|!=|~=|>=|<=|>|<|\^|~|=)?(\s*)([^\s,|]+)$/;

function clauseOf(text: string): Clause | null {
  const m = CLAUSE.exec(text.trim());
  if (!m) return null;
  let [, op = '', gap, version] = m;
  if (version === '*') return { op: '*', version: '', wildcard: true };
  const wildcard = version.endsWith('.*');
  if (wildcard) version = version.slice(0, -2);
  if (op === '' || op === '=') op = '==';
  if (op !== '===' && !parse(version)) return null;
  return { op, version, wildcard, gap };
}

/** The alternatives of a range, each a list of clauses that must all hold. Null when any part cannot be read. */
export function alternatives(range: string): Clause[][] | null {
  const out: Clause[][] = [];
  for (const alternative of range.split(/\|\|?/)) {
    const clauses = alternative.split(/,|(?<=[\d*])\s+(?=[<>=!~^])/).map((t) => t.trim()).filter(Boolean).map(clauseOf);
    if (clauses.some((c) => !c)) return null;
    out.push(clauses as Clause[]);
  }
  return out;
}

export const isRange = (range: string): boolean => alternatives(range) !== null;

const withPrefix = (v: Version, prefix: Version, length: number): boolean =>
  v.epoch === prefix.epoch && Array.from({ length }, (_, i) => (v.release[i] ?? 0) === (prefix.release[i] ?? 0)).every(Boolean);

/** The release at which a `^` or `~` clause stops. */
function ceiling(op: string, release: number[]): number[] {
  if (op === '~') return release.length === 1 ? [release[0] + 1] : [release[0], release[1] + 1];
  const i = release.findIndex((n) => n > 0);
  const at = i < 0 ? release.length - 1 : i;
  return [...release.slice(0, at), release[at] + 1];
}

function holds(text: string, v: Version, c: Clause): boolean {
  if (c.op === '*') return true;
  if (c.op === '===') return text === c.version;
  const bound = parse(c.version)!;
  // a local label of the candidate is ignored unless the specifier names one
  const own = bound.local ? text : text.split('+')[0];
  const d = compare(own, c.version);
  switch (c.op) {
    case '==': return c.wildcard ? withPrefix(v, bound, bound.release.length) : d === 0;
    case '!=': return c.wildcard ? !withPrefix(v, bound, bound.release.length) : d !== 0;
    case '>=': return d >= 0;
    case '<=': return d <= 0;
    // `>1.7` does not take 1.7.post1, and `<2.0` does not take 2.0rc1
    case '>': return d > 0 && !(v.post !== undefined && bound.post === undefined && compareRelease(v.release, bound.release) === 0);
    case '<': return d < 0 && !(isPrerelease(text) && !isPrerelease(c.version) && compareRelease(v.release, bound.release) === 0);
    case '~=': return d >= 0 && withPrefix(v, bound, Math.max(1, bound.release.length - 1));
    default: return d >= 0 && v.epoch === bound.epoch && compareRelease(v.release, ceiling(c.op, bound.release)) < 0;
  }
}

/** Whether the range accepts the version, pre-releases included. */
export function matches(version: string, range: string): boolean {
  const v = parse(version);
  const alts = alternatives(range);
  return !!v && !!alts && alts.some((clauses) => clauses.every((c) => holds(version, v, c)));
}

/** As `matches`, but a pre-release only counts when the range names one. */
export function satisfies(version: string, range: string): boolean {
  if (isPrerelease(version) && !alternatives(range)?.some((cs) => cs.some((c) => isPrerelease(c.version)))) return false;
  return matches(version, range);
}

/** The lowest version a lower bound of the range names; null when an alternative has none. */
export function floorVersion(range: string): string | null {
  const alts = alternatives(range);
  if (!alts) return null;
  const floors = alts.map((clauses) => clauses.filter((c) => ['==', '===', '>=', '>', '~=', '^', '~'].includes(c.op)).map((c) => c.version).sort(compare).pop());
  if (floors.some((f) => !f)) return null;
  return (floors as string[]).sort(compare)[0];
}

/** The exact version a range names (`==1.2.3`), so what is installed is not a guess. */
export function exactVersion(range: string): string | null {
  const alts = alternatives(range);
  const c = alts?.length === 1 && alts[0].length === 1 ? alts[0][0] : undefined;
  return c && (c.op === '==' || c.op === '===') && !c.wildcard ? c.version : null;
}

export function rangePrefix(range: string): string {
  return /^\s*(===|==|!=|~=|>=|<=|>|<|\^|~)/.exec(range)?.[1] ?? '';
}

/** `version` cut or padded to as many release numbers as `like` has. */
const shaped = (version: string, like: string): string => {
  const release = parse(version)?.release ?? [];
  return Array.from({ length: parse(like)?.release.length ?? release.length }, (_, i) => release[i] ?? 0).join('.');
};

function writeClause(c: Clause, version: string): string {
  if (c.op === '*') return `>=${version}`;
  if (c.op === '==' && c.wildcard) return `==${shaped(version, c.version)}.*`;
  if (c.op === '~=') return `~=${parse(c.version)!.release.length >= 2 ? shaped(version, c.version) : version}`;
  if (c.op === '>' || c.op === '!=') return `>=${version}`;
  if (c.op === '<' || c.op === '<=') return `<=${version}`;
  return `${c.op}${version}`;
}

const spaced = (clause: string, gap = ''): string => clause.replace(/^(===|==|!=|~=|>=|<=|>|<|\^|~)/, `$1${gap}`);
const rewriteClause = (c: Clause, version: string): string => spaced(writeClause(c, version), c.gap);

/** The range an Update to `version` writes, keeping the way `range` is written. */
export function rewriteRange(range: string, version: string): string {
  if (!range.trim()) return `>=${version}`;
  const alts = alternatives(range);
  if (!alts) return `==${version}`;
  if (alts.length > 1) return satisfies(version, range) ? range : `${range} || ^${version}`;
  // Poetry's bare version stays bare
  const bare = /^\s*v?\d/.test(range);
  const clauses = alts[0];
  if (clauses.length === 1) {
    const written = rewriteClause(clauses[0], version);
    return bare ? written.replace(/^==/, '') : written;
  }
  const out: string[] = [];
  let lower = false;
  for (const c of clauses) {
    if (['>=', '>', '~=', '==', '^', '~'].includes(c.op)) {
      lower = true;
      out.push(rewriteClause(c, version));
    } else if (c.op === '!=') {
      if (holds(version, parse(version)!, c)) out.push(spaced(`!=${c.version}${c.wildcard ? '.*' : ''}`, c.gap));
    } else if (holds(version, parse(version)!, c)) out.push(spaced(`${c.op}${c.version}`, c.gap));
    // an upper bound that shuts the target out moves to the next major, or to the target itself
    else out.push(spaced(c.op === '<' ? `<${parse(version)!.release[0] + 1}` : `<=${version}`, c.gap));
  }
  if (!lower) out.unshift(`>=${version}`);
  return out.join(/,\s/.test(range) ? ', ' : ',');
}
