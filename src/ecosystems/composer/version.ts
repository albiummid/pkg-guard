// Composer versions: up to four numbers and a stability suffix (`11.0.0-RC1`, `v2.3.4`, `1.0.0-patch2`), ordered
// dev < alpha < beta < RC < release < patch. Branch names (`dev-main`, `2.x-dev`) are not versions.

/** Stability ranks; a release is STABLE, and anything below it is a prerelease. */
export const DEV = 0;
export const STABLE = 4;
const STAGES: Record<string, number> = { dev: DEV, alpha: 1, a: 1, beta: 2, b: 2, rc: 3, stable: STABLE, patch: 5, pl: 5, p: 5 };

export interface Version {
  nums: number[];
  stage: number;
  stageNum: number[];
  /** how many numbers the text wrote */
  segments: number;
}

const VERSION = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?(?:[-._]?(dev|stable|alpha|beta|rc|patch|pl|a|b|p)(?:[-._]?(\d+(?:\.\d+)*))?)?(?:[-.]dev)?$/i;

export function parseVersion(text: string): Version | null {
  const m = VERSION.exec(text.trim().replace(/\+.*$/, ''));
  if (!m) return null;
  const written = [m[1], m[2], m[3], m[4]].filter((x) => x !== undefined);
  return {
    nums: [0, 1, 2, 3].map((i) => Number(written[i] ?? 0)),
    stage: m[5] ? STAGES[m[5].toLowerCase()] : STABLE,
    stageNum: m[6] ? m[6].split('.').map(Number) : [],
    segments: written.length,
  };
}

export function compareParsed(a: Version, b: Version): number {
  for (let i = 0; i < 4; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i] - b.nums[i];
  if (a.stage !== b.stage) return a.stage - b.stage;
  for (let i = 0; i < Math.max(a.stageNum.length, b.stageNum.length); i++) {
    const d = (a.stageNum[i] ?? 0) - (b.stageNum[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Text that is not a version compares equal to everything. */
export function compare(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  return x && y ? compareParsed(x, y) : 0;
}

export const isStable = (v: string): boolean => (parseVersion(v)?.stage ?? DEV) >= STABLE;

export function parts(v: string): { major: number; minor: number } | null {
  const p = parseVersion(v);
  return p ? { major: p.nums[0], minor: p.nums[1] } : null;
}
