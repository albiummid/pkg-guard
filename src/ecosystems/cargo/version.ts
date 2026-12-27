// Cargo's versions (semantic versions, build metadata ignored) and its requirements: a bare version means caret, comparators are
// joined by commas, and a prerelease is only matched by a comparator that names one of the same version.
import type { VersionScheme } from '../adapter';
import { semverOrder } from '../../analysis/semverOrder';
import { versionKit } from '../../analysis/versionKit';

export const order = semverOrder();
export const kit = versionKit(order);

interface Comparator {
  /** as written; empty for a bare version */
  op: string;
  major: number;
  minor?: number;
  patch?: number;
  pre: string;
  wildcard: boolean;
}

const PART = /^(\^|~|=|>=|<=|>|<)?\s*v?(\d+)(?:\.(\d+|[*xX]))?(?:\.(\d+|[*xX]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** The comparators of a requirement; empty for `*`, null when the text is not one. */
export function parseRequirement(range: string): Comparator[] | null {
  if (range.trim() === '*') return [];
  const out: Comparator[] = [];
  for (const piece of range.split(',')) {
    const m = PART.exec(piece.trim());
    if (!m) return null;
    const num = (s: string | undefined) => (s === undefined || !/^\d+$/.test(s) ? undefined : Number(s));
    const wildcard = [m[3], m[4]].some((s) => s !== undefined && !/^\d+$/.test(s));
    out.push({ op: m[1] ?? '', major: Number(m[2]), minor: num(m[3]), patch: num(m[4]), pre: m[5] ?? '', wildcard });
  }
  return out;
}

const text = (major: number, minor = 0, patch = 0, pre = '') => `${major}.${minor}.${patch}${pre ? `-${pre}` : ''}`;
const lower = (c: Comparator) => text(c.major, c.minor, c.patch, c.pre);

/** The first version above everything that shares the parts the comparator names. */
function above(c: Comparator): string {
  if (c.minor === undefined) return text(c.major + 1);
  if (c.patch === undefined) return text(c.major, c.minor + 1);
  return text(c.major, c.minor, c.patch + 1);
}

/** The exclusive upper bound of a caret (bare) requirement: the next version that may break. */
function caretCeiling(c: Comparator): string {
  if (c.major > 0 || c.minor === undefined) return text(c.major + 1);
  if (c.minor > 0 || c.patch === undefined) return text(0, c.minor + 1);
  return text(0, 0, c.patch + 1);
}

function matches(version: string, c: Comparator): boolean {
  const at = (v: string) => order.compare(version, v);
  const full = c.patch !== undefined;
  // an upper bound is exclusive of the prereleases of the bound itself
  const below = (v: string) => at(`${v}-0`) < 0;
  if (c.wildcard) return at(lower(c)) >= 0 && below(above(c));
  switch (c.op) {
    case '=':
      return full ? at(lower(c)) === 0 : at(lower(c)) >= 0 && below(above(c));
    case '>':
      return full ? at(lower(c)) > 0 : at(above(c)) >= 0;
    case '>=':
      return at(lower(c)) >= 0;
    case '<':
      return full && c.pre ? at(lower(c)) < 0 : below(lower(c));
    case '<=':
      return full ? at(lower(c)) <= 0 : below(above(c));
    case '~':
      return at(lower(c)) >= 0 && below(c.minor === undefined ? text(c.major + 1) : text(c.major, c.minor + 1));
    default:
      return at(lower(c)) >= 0 && below(caretCeiling(c));
  }
}

export function satisfies(version: string, range: string): boolean {
  const comparators = parseRequirement(range);
  const v = order.parse(version);
  if (!comparators || !v) return false;
  if (v.pre.length && !comparators.some((c) => c.pre && c.major === v.major && c.minor === v.minor && c.patch === v.patch)) return false;
  return comparators.every((c) => matches(version, c));
}

/** The lowest version a requirement names, or null when it names no lower bound. */
export function floorVersion(range: string): string | null {
  const bounds = (parseRequirement(range) ?? [])
    .filter((c) => c.op !== '<' && c.op !== '<=')
    .map((c) => (c.op === '>' && c.patch === undefined ? above(c) : c.op === '>' ? text(c.major, c.minor, c.patch! + 1) : lower(c)));
  return bounds.sort(order.compare).pop() ?? null;
}

function rangePrefix(range: string): string {
  return /^\s*(\^|~|=|>=|<=|>|<)/.exec(range)?.[1] ?? '';
}

/** The requirement an Update to `version` writes, in the style of `range`: a bare version stays bare. */
export function rewriteRequirement(range: string, version: string): string {
  const comparators = parseRequirement(range);
  const v = order.parse(version);
  if (!comparators?.length || !v) return version;
  const cut = (parts: number) => [v.major, v.minor, v.patch].slice(0, parts).join('.');
  const width = (c: Comparator) => (c.minor === undefined ? 1 : c.patch === undefined ? 2 : 3);
  if (comparators.length > 1) {
    const pieces = range.split(',').map((p) => p.trim());
    return pieces
      .map((piece, i) => {
        const c = comparators[i];
        if (c.op !== '<' && c.op !== '<=') return `${rangePrefix(piece) === '=' ? '=' : '>='}${version}`;
        // an upper bound that would shut the version out moves past it
        return matches(version, c) ? piece : `<${width(c) === 1 ? v.major + 1 : `${v.major + 1}.0`}`;
      })
      .join(', ');
  }
  const c = comparators[0];
  if (c.wildcard) {
    const stars = c.minor === undefined ? 1 : 2;
    const same = c.major === v.major && (stars === 1 || c.minor === v.minor);
    // inside the wildcard it already allows the version: only a bare version raises the floor
    return same ? version : `${cut(stars)}.*`;
  }
  const op = rangePrefix(range);
  if (op === '<' || op === '<=' || op === '>') return `>=${version}`;
  if (v.pre.length) return op + version;
  return op + (op === '~' && width(c) < 3 ? cut(width(c)) : version);
}

/** The caret-compatible series of a version. */
function series(version: string): string | null {
  const p = order.parts(version);
  return p ? (p.major > 0 ? `${p.major}` : `0.${p.minor}`) : null;
}

export const cargoVersions: VersionScheme = {
  compare: order.compare,
  gt: kit.gt,
  isStable: order.isStable,
  major: kit.major,
  isPrerelease: (v) => !!order.parse(v)?.pre.length,
  series,
  crossesMajor: (version, fixed) => !!version && !!fixed && kit.major(version) !== kit.major(fixed),
  diffKind(from, to) {
    const a = order.parts(from);
    const b = order.parts(to);
    if (!a || !b || order.compare(from, to) === 0) return null;
    return a.major !== b.major ? 'major' : a.minor !== b.minor ? 'minor' : 'patch';
  },
  satisfies,
  isRange: (range) => parseRequirement(range) !== null,
  floorVersion,
  lowestVersion: floorVersion,
  rangePrefix,
  rewriteRange: rewriteRequirement,
  isTagRange: () => false,
  bumpTargets: kit.bumpTargets,
  newerVersions: kit.newerVersions,
};
