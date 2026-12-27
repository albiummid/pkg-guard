// The PyPI version scheme the core is given.
import type { VersionScheme } from '../adapter';
import { versionKit } from '../../analysis/versionKit';
import { floorVersion, isRange, rangePrefix, rewriteRange, satisfies } from './specifier';
import { compare, isPrerelease, isStable, parts } from './version';

const kit = versionKit({ compare, isStable, parts });

export const pypiVersions: VersionScheme = {
  compare,
  gt: kit.gt,
  isStable,
  major: kit.major,
  isPrerelease,
  series(version) {
    const p = parts(version);
    return p ? (p.major > 0 ? `${p.major}` : `0.${p.minor}`) : null;
  },
  crossesMajor: (version, fixed) => !!version && !!fixed && kit.major(version) !== kit.major(fixed),
  diffKind(from, to) {
    const a = parts(from);
    const b = parts(to);
    if (!a || !b || compare(from, to) === 0) return null;
    return a.major !== b.major ? 'major' : a.minor !== b.minor ? 'minor' : 'patch';
  },
  satisfies,
  isRange,
  floorVersion,
  lowestVersion: floorVersion,
  rangePrefix,
  rewriteRange,
  isTagRange: () => false,
  bumpTargets: kit.bumpTargets,
  newerVersions: kit.newerVersions,
};
