// The semantic-version order shared by the ecosystems that use it (Cargo, Pub, Go). It plugs into versionKit.
import type { VersionOrder } from './versionKit';

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
  build: string[];
}

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parse(version: string): Semver | null {
  const m = SEMVER.exec(version.trim());
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4]?.split('.') ?? [], build: m[5]?.split('.') ?? [] } : null;
}

/** Identifier by identifier: numbers as numbers and below words, a shorter list first. */
function identifiers(a: string[], b: string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y);
    } else if (nx !== ny) return nx ? -1 : 1;
    else return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

/**
 * `build: 'order'` (Pub) ranks build metadata, a version with it above the same version without; the default ignores it (Cargo, Go).
 * Text that is not a version sorts below every version, so it never compares equal to one.
 */
export function semverOrder(o: { build?: 'ignore' | 'order' } = {}): VersionOrder & { parse(version: string): Semver | null } {
  function compare(a: string, b: string): number {
    const x = parse(a);
    const y = parse(b);
    if (!x || !y) return x ? 1 : y ? -1 : a < b ? -1 : a > b ? 1 : 0;
    const core = x.major - y.major || x.minor - y.minor || x.patch - y.patch;
    if (core) return core;
    // a release is above its prereleases
    if (!x.pre.length !== !y.pre.length) return x.pre.length ? -1 : 1;
    return identifiers(x.pre, y.pre) || (o.build === 'order' ? identifiers(x.build, y.build) : 0);
  }
  return {
    parse,
    compare,
    isStable: (v) => parse(v)?.pre.length === 0,
    parts: (v) => {
      const p = parse(v);
      return p ? { major: p.major, minor: p.minor } : null;
    },
  };
}
