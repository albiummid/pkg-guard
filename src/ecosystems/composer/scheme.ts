// The Composer version scheme the core is given.
import type { VersionScheme } from '../adapter';
import { versionKit } from '../../analysis/versionKit';
import { floorVersion, isConstraint, satisfies } from './constraint';
import { rangePrefix, rewriteConstraint } from './rewrite';
import { compare, isStable, parseVersion, parts, STABLE } from './version';

const kit = versionKit({ compare, isStable, parts });

/** The caret-compatible series of a version: its major, or below 1.0 its minor. */
function series(version: string): string | null {
  const p = parts(version);
  return p ? (p.major > 0 ? `${p.major}` : `0.${p.minor}`) : null;
}

export const composerVersions: VersionScheme = {
  compare,
  gt: kit.gt,
  isStable,
  major: kit.major,
  isPrerelease: (v) => (parseVersion(v)?.stage ?? STABLE) < STABLE,
  series,
  crossesMajor: (version, fixed) => !!version && !!fixed && kit.major(version) !== kit.major(fixed),
  diffKind(from, to) {
    const a = parts(from);
    const b = parts(to);
    if (!a || !b || compare(from, to) === 0) return null;
    return a.major !== b.major ? 'major' : a.minor !== b.minor ? 'minor' : 'patch';
  },
  satisfies,
  isRange: isConstraint,
  floorVersion,
  lowestVersion: floorVersion,
  rangePrefix,
  rewriteRange: rewriteConstraint,
  isTagRange: () => false,
  bumpTargets: kit.bumpTargets,
  newerVersions: kit.newerVersions,
};
