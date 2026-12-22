// Image tags as versions. A tag says a version and a variant (`20.18.0-alpine3.20`), and only tags of the same variant and the same
// precision stand in for each other: `20-alpine` is followed by `22-alpine`, never by `22-slim` or `22.1.0-alpine`.
import type { VersionScheme } from '../adapter';
import type { BumpKind, BumpTargets, RegistryInfo, Suggestion } from '../../types';

export interface ParsedTag {
  prefix: string;
  /** Version numbers, a `_build` number last. */
  numbers: number[];
  prerelease?: string;
  /** Prefix, precision and suffix: equal for tags that are versions of the same variant. */
  variant: string;
}

const VERSION = /^(v?)(\d+(?:\.\d+)*)(?:_(\d+))?/i;
const PRERELEASE = /^[-._]?(?:(?:alpha|beta|rc|preview|pre|dev|nightly|canary|snapshot)(?![a-z])[-.]?\d*|[abm]\d+(?![a-z0-9]))/i;
/** From here on a lone first number is a date (`20240329`), not a version. */
const DATE_LIKE = 1000;

export function parseTag(tag: string): ParsedTag | null {
  const m = VERSION.exec(tag);
  if (!m) return null;
  let suffix = tag.slice(m[0].length);
  // `7d8e9f0` is a commit, not version 7
  if (/^[a-z0-9]/i.test(suffix) && !PRERELEASE.test(suffix)) return null;
  const prerelease = PRERELEASE.exec(suffix)?.[0];
  if (prerelease) suffix = suffix.slice(prerelease.length);
  const numbers = m[2].split('.').map(Number);
  const dated = numbers[0] >= DATE_LIKE ? 'date' : '';
  const variant = [m[1], numbers.length, m[3] === undefined ? '' : 'build', dated, suffix].join('|');
  if (m[3] !== undefined) numbers.push(Number(m[3]));
  return { prefix: m[1], numbers, prerelease, variant };
}

const text = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true });

function compare(a: string, b: string): number {
  const [x, y] = [parseTag(a), parseTag(b)];
  if (!x || !y) return x ? 1 : y ? -1 : text(a, b);
  for (let i = 0; i < Math.max(x.numbers.length, y.numbers.length); i++) {
    const d = (x.numbers[i] ?? 0) - (y.numbers[i] ?? 0);
    if (d) return d;
  }
  if (x.prerelease !== y.prerelease) return !x.prerelease ? 1 : !y.prerelease ? -1 : text(x.prerelease, y.prerelease);
  return text(a, b);
}

const gt = (a: string, b: string): boolean => compare(a, b) > 0;
const major = (v: string): number | null => parseTag(v)?.numbers[0] ?? null;
const isStable = (v: string): boolean => {
  const p = parseTag(v);
  return !!p && !p.prerelease;
};

/** The tags `versions` has of the variant of `installed`, stable and newer, newest first. */
function newerOfVariant(installed: string, versions: string[]): string[] {
  const variant = parseTag(installed)?.variant;
  if (variant === undefined) return [];
  return versions.filter((v) => isStable(v) && parseTag(v)!.variant === variant && gt(v, installed)).sort((a, b) => compare(b, a));
}

function diffKind(from: string, to: string): BumpKind | null {
  const [a, b] = [parseTag(from), parseTag(to)];
  if (!a || !b || compare(from, to) === 0) return null;
  const at = b.numbers.findIndex((n, i) => n !== (a.numbers[i] ?? 0));
  return at === 0 ? 'major' : at === 1 ? 'minor' : 'patch';
}

function bumpTargets(installed: string, versions: string[]): BumpTargets {
  const out: BumpTargets = {};
  for (const v of newerOfVariant(installed, versions)) out[diffKind(installed, v)!] ??= v;
  return out;
}

export function suggest(installed: string, info: RegistryInfo): Suggestion {
  const newer = newerOfVariant(installed, info.versions);
  return { inMajor: newer.find((v) => major(v) === major(installed)), nextMajor: newer.find((v) => major(v) !== major(installed)) };
}

/** The tag of a Declared range (`tag`, `tag@digest`, `digest` or ''). */
export const tagOf = (range: string): string => (range.startsWith('sha256:') ? '' : range.split('@')[0]);

/** A tag that is moved to new images by design: one with no version, or one that only names a major version (`20`, `20-alpine`). */
export function isFloating(tag: string): boolean {
  const p = parseTag(tag);
  return !p || (p.numbers.length === 1 && p.numbers[0] < DATE_LIKE);
}

export const dockerVersions: VersionScheme = {
  compare,
  gt,
  isStable,
  major,
  isPrerelease: (v) => !!parseTag(v)?.prerelease,
  series: (v) => major(v)?.toString() ?? null,
  crossesMajor: (version, fixed) => !!version && !!fixed && major(version) !== major(fixed),
  diffKind,
  satisfies: (version, range) => tagOf(range) === version,
  isRange: () => false,
  floorVersion: (range) => (parseTag(tagOf(range)) ? tagOf(range) : null),
  lowestVersion: (range) => (parseTag(tagOf(range)) ? tagOf(range) : null),
  rangePrefix: () => '',
  isTagRange: (range) => !parseTag(tagOf(range)),
  bumpTargets,
  newerVersions: (installed, versions) => (installed ? newerOfVariant(installed, versions) : versions.filter(isStable).sort((a, b) => compare(b, a))),
};
