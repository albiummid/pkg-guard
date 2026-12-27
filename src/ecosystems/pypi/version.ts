// PEP 440 versions: epochs, release numbers of any length, pre-, post- and dev-releases and local labels.

export interface Version {
  epoch: number;
  release: number[];
  /** 0 alpha, 1 beta, 2 release candidate */
  pre?: [number, number];
  post?: number;
  dev?: number;
  local?: (string | number)[];
}

const PATTERN = /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(alpha|beta|preview|pre|rc|a|b|c)[-_.]?(\d*))?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d*))?(?:[-_.]?(dev)[-_.]?(\d*))?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/i;

export function parse(text: string): Version | null {
  const m = PATTERN.exec(text.trim());
  if (!m) return null;
  const [, epoch, release, pre, preN, implicitPost, post, postN, dev, devN, local] = m;
  const phase = pre?.toLowerCase();
  return {
    epoch: Number(epoch ?? 0),
    release: release.split('.').map(Number),
    pre: phase ? [phase === 'a' || phase === 'alpha' ? 0 : phase === 'b' || phase === 'beta' ? 1 : 2, Number(preN || 0)] : undefined,
    post: implicitPost !== undefined ? Number(implicitPost) : post ? Number(postN || 0) : undefined,
    dev: dev ? Number(devN || 0) : undefined,
    local: local?.toLowerCase().split(/[-_.]/).map((p) => (/^\d+$/.test(p) ? Number(p) : p)),
  };
}

export function compareRelease(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

function compareLocal(a: Version['local'], b: Version['local']): number {
  for (let i = 0; i < Math.max(a?.length ?? 0, b?.length ?? 0); i++) {
    const x = a?.[i];
    const y = b?.[i];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    // a numeric segment sorts after a text one
    if (typeof x !== typeof y) return typeof x === 'number' ? 1 : -1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** Where a version sits among those of one release: a bare dev release first, then pre-releases, then the release. */
const preKey = (v: Version): [number, number] => v.pre ?? (v.dev !== undefined && v.post === undefined ? [-1, 0] : [3, 0]);

export function compareParsed(a: Version, b: Version): number {
  if (a.epoch !== b.epoch) return Math.sign(a.epoch - b.epoch);
  const release = compareRelease(a.release, b.release);
  if (release) return release;
  const [pa, pb] = [preKey(a), preKey(b)];
  const d = pa[0] - pb[0] || pa[1] - pb[1] || (a.post ?? -1) - (b.post ?? -1) || (a.dev ?? Number.MAX_SAFE_INTEGER) - (b.dev ?? Number.MAX_SAFE_INTEGER);
  return d ? Math.sign(d) : compareLocal(a.local, b.local);
}

export function compare(a: string, b: string): number {
  const x = parse(a);
  const y = parse(b);
  // text that is no version sorts first, by itself
  if (!x || !y) return x ? 1 : y ? -1 : a < b ? -1 : a > b ? 1 : 0;
  return compareParsed(x, y);
}

export const isPrerelease = (version: string): boolean => {
  const v = parse(version);
  return !!v && (!!v.pre || v.dev !== undefined);
};

export const isStable = (version: string): boolean => !!parse(version) && !isPrerelease(version);

export function parts(version: string): { major: number; minor: number } | null {
  const v = parse(version);
  // an epoch starts a new numbering, so it counts as a major of its own
  return v ? { major: v.epoch * 1_000_000 + v.release[0], minor: v.release[1] ?? 0 } : null;
}
