import type { VersionScheme } from '../adapter';
import { bumpTargets, newerVersions } from '../../versions/bump';
import { isRange, satisfies } from '../../versions/satisfies';
import { baseVersion, compare, crossesMajor, diffKind, gt, isStable, isTagRange, major, parse, prefixOf } from '../../versions/semver';

/** The series a caret range (`^x`) accepts: 1.x, 0.4.x, or exactly 0.0.x. A prerelease belongs to its release. */
function caretSeries(v: string): string | null {
  const p = parse(v);
  if (!p) return null;
  return p.major > 0 ? `${p.major}` : p.minor > 0 ? `0.${p.minor}` : `0.0.${p.patch}`;
}

/** Lowest version a range allows, for the simple forms ("^1.2.3", ">=1.2.3 <2", "^1 || ^2"); null when it can't be told. */
function lowestOf(range: string): string | null {
  let lo: string | null = null;
  for (const alt of range.split('||')) {
    const v = baseVersion(alt.trim().split(/\s+/)[0] ?? '');
    if (!v) return null;
    if (!lo || compare(v, lo) < 0) lo = v;
  }
  return lo;
}

/** semver, and the range syntax npm, yarn, pnpm and bun share. */
export const npmVersions: VersionScheme = {
  compare,
  gt,
  isStable,
  major,
  isPrerelease: (v) => !!parse(v)?.pre,
  series: caretSeries,
  crossesMajor,
  diffKind,
  satisfies,
  isRange,
  floorVersion: baseVersion,
  lowestVersion: lowestOf,
  rangePrefix: prefixOf,
  isTagRange,
  bumpTargets,
  newerVersions,
};
