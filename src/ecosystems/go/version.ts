// Go module versions: semantic versions (pseudo-versions are prereleases, `+incompatible` is build metadata) that a go.mod names
// exactly. They are held without their `v`, as OSV.dev writes them; what is written into a go.mod gets it back.
import type { VersionScheme } from '../adapter';
import { semverOrder } from '../../analysis/semverOrder';
import { versionKit } from '../../analysis/versionKit';
import { BumpKind, RegistryInfo } from '../../types';

export const order = semverOrder();
export const kit = versionKit(order);

export const bare = (v: string): string => v.trim().replace(/^v(?=\d)/, '');

/** A version as a go.mod writes it. */
export const isGoVersion = (v: string): boolean => /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.test(v);

/** Major 2 and up without a `/vN` path is only allowed with the `+incompatible` mark. */
export function written(module: string, version: string): string {
  const v = `v${bare(version)}`;
  const needs = (order.parts(v)?.major ?? 0) >= 2 && !/\/v\d+$/.test(module) && !module.startsWith('gopkg.in/');
  return needs && !v.includes('+') ? `${v}+incompatible` : v;
}

/** `+incompatible` releases are only suggested to a module already on one, as `go get` does. */
const candidates = (installed: string, versions: string[]): string[] => (installed.includes('+incompatible') ? versions : versions.filter((v) => !v.includes('+incompatible')));

export const suggest = (installed: string, info: RegistryInfo) => kit.suggest(installed, { ...info, versions: candidates(installed, info.versions) });

function diffKind(from: string, to: string): BumpKind | null {
  const a = order.parse(from);
  const b = order.parse(to);
  if (!a || !b || order.compare(from, to) === 0) return null;
  return a.major !== b.major ? 'major' : a.minor !== b.minor ? 'minor' : 'patch';
}

const exact = (range: string): string | null => (isGoVersion(range) ? bare(range) : null);

export const goVersions: VersionScheme = {
  exactVersions: true,
  compare: order.compare,
  gt: kit.gt,
  isStable: order.isStable,
  major: kit.major,
  isPrerelease: (v) => !order.isStable(v),
  series: (v) => {
    const p = order.parts(v);
    return p ? (p.major ? `${p.major}` : `0.${p.minor}`) : null;
  },
  // a new major is another module path, so a fix is never in another major of this one
  crossesMajor: () => false,
  diffKind,
  satisfies: (version, range) => order.compare(version, bare(range)) === 0,
  isRange: isGoVersion,
  floorVersion: exact,
  lowestVersion: exact,
  rangePrefix: () => 'v',
  rewriteRange: (range, version) => {
    const v = `v${bare(version)}`;
    return range.endsWith('+incompatible') && !v.includes('+') && (order.parts(v)?.major ?? 0) >= 2 ? `${v}+incompatible` : v;
  },
  isTagRange: () => false,
  bumpTargets: (installed, versions) => kit.bumpTargets(installed, candidates(installed, versions)),
  newerVersions: (installed, versions) => kit.newerVersions(installed, candidates(installed ?? '', versions)),
};
