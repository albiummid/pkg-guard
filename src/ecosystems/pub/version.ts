// Versions and version constraints as pub reads them (pub_semver): semantic versions whose build metadata is ordered, `any`,
// `^1.2.3` (below 1.0.0 the minor series), comparison pairs (`>=1.0.0 <2.0.0`) and exact versions.
import type { VersionScheme } from '../adapter';
import { semverOrder } from '../../analysis/semverOrder';
import { versionKit } from '../../analysis/versionKit';

const order = semverOrder({ build: 'order' });
const kit = versionKit(order);
export const { compare, isStable } = order;

interface Bounds {
  min?: { v: string; inclusive: boolean };
  max?: { v: string; inclusive: boolean };
}

/** The first version a caret constraint on `v` leaves out. */
function nextBreaking(v: string): string {
  const p = order.parse(v)!;
  return p.major > 0 ? `${p.major + 1}.0.0` : `0.${p.minor + 1}.0`;
}

/** The bounds of a constraint, or null when the text is not one. */
export function bounds(range: string): Bounds | null {
  const s = range.trim();
  if (s === '' || s === 'any') return {};
  if (s.startsWith('^')) {
    const v = s.slice(1).trim();
    return order.parse(v) ? { min: { v, inclusive: true }, max: { v: nextBreaking(v), inclusive: false } } : null;
  }
  const out: Bounds = {};
  let rest = s;
  for (const m of s.matchAll(/(>=|<=|>|<)\s*([0-9A-Za-z.+-]+)/g)) {
    if (!order.parse(m[2])) return null;
    const bound = { v: m[2], inclusive: m[1].endsWith('=') };
    if (m[1].startsWith('>')) out.min = bound;
    else out.max = bound;
    rest = rest.replace(m[0], '');
  }
  if (rest !== s) return rest.trim() ? null : out;
  return order.parse(s) ? { min: { v: s, inclusive: true }, max: { v: s, inclusive: true } } : null;
}

const coreOf = (v: string): string => v.split(/[-+]/)[0];

export function satisfies(version: string, range: string): boolean {
  const b = bounds(range);
  const p = order.parse(version);
  if (!b || !p) return false;
  if (b.min) {
    const c = compare(version, b.min.v);
    if (c < 0 || (c === 0 && !b.min.inclusive)) return false;
  }
  if (b.max) {
    const c = compare(version, b.max.v);
    if (c > 0 || (c === 0 && !b.max.inclusive)) return false;
    // `<2.0.0` also leaves out 2.0.0's prereleases, unless the bound itself is one
    if (!b.max.inclusive && p.pre.length && !b.max.v.includes('-') && coreOf(version) === coreOf(b.max.v)) return false;
  }
  return true;
}

export const floorVersion = (range: string): string | null => bounds(range)?.min?.v ?? null;

export const rangePrefix = (range: string): string => (range.trim().startsWith('^') ? '^' : range.trim().startsWith('>') ? '>=' : '');

/** The constraint an Update to `version` writes, in the style of `range`. */
export function rewriteRange(range: string, version: string): string {
  const s = range.trim();
  if (s.startsWith('^') || s === '' || s === 'any') return `^${version}`;
  const b = bounds(s);
  if (!b || order.parse(s)) return version;
  // an upper bound that still holds the new version stays as written
  const upper = /<=?\s*[0-9A-Za-z.+-]+/.exec(s)?.[0];
  if (!s.startsWith('>')) return `^${version}`;
  if (!upper) return `>=${version}`;
  return satisfies(version, upper) ? `>=${version} ${upper}` : `>=${version} <${nextBreaking(version)}`;
}

/** The caret-compatible series of a version: its major, or below 1.0 its minor. */
function series(version: string): string | null {
  const p = order.parts(version);
  return p ? (p.major > 0 ? `${p.major}` : `0.${p.minor}`) : null;
}

export const pubVersions: VersionScheme = {
  compare,
  gt: kit.gt,
  isStable,
  major: kit.major,
  isPrerelease: (v) => !!order.parse(v)?.pre.length,
  series,
  crossesMajor: (version, fixed) => !!version && !!fixed && series(version) !== series(fixed),
  diffKind(from, to) {
    const a = order.parts(from);
    const b = order.parts(to);
    if (!a || !b || compare(from, to) === 0) return null;
    return a.major !== b.major ? 'major' : a.minor !== b.minor ? 'minor' : 'patch';
  },
  satisfies,
  isRange: (r) => bounds(r) !== null,
  floorVersion,
  lowestVersion: floorVersion,
  rangePrefix,
  rewriteRange,
  isTagRange: () => false,
  bumpTargets: kit.bumpTargets,
  newerVersions: kit.newerVersions,
};
