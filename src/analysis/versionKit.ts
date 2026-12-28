// What an ecosystem's version scheme and registry client derive from the order of its versions, so an adapter only has to say how
// its versions order, which are stable and what their numbers are.
import { BumpTargets, RegistryInfo, Suggestion } from '../types';

export interface VersionOrder {
  compare(a: string, b: string): number;
  isStable(version: string): boolean;
  /** The major and minor number, or null when the text is not a version. */
  parts(version: string): { major: number; minor: number } | null;
}

export function versionKit(o: VersionOrder) {
  const newest = (vs: string[]): string | undefined => vs.reduce<string | undefined>((a, b) => (!a || o.compare(b, a) > 0 ? b : a), undefined);
  const gt = (a: string, b: string) => o.compare(a, b) > 0;
  const major = (v: string): number | null => o.parts(v)?.major ?? null;
  const latestStable = (info: RegistryInfo): string | undefined => newest(info.versions.filter((v) => o.isStable(v)));

  return {
    gt,
    major,
    latestStable,
    /** The newest stable version reachable by each kind of bump from `installed`. */
    bumpTargets(installed: string, versions: string[]): BumpTargets {
      const cur = o.parts(installed);
      if (!cur) return {};
      const stable = versions.filter((v) => o.isStable(v) && gt(v, installed));
      const at = (v: string) => o.parts(v)!;
      const out: BumpTargets = {};
      const patch = newest(stable.filter((v) => at(v).major === cur.major && at(v).minor === cur.minor));
      const minor = newest(stable.filter((v) => at(v).major === cur.major && at(v).minor > cur.minor));
      const next = newest(stable.filter((v) => at(v).major > cur.major));
      if (patch) out.patch = patch;
      if (minor) out.minor = minor;
      if (next) out.major = next;
      return out;
    },
    /** Stable versions newer than `installed`, newest first. */
    newerVersions(installed: string | undefined, versions: string[]): string[] {
      return versions.filter((v) => o.isStable(v) && (!installed || gt(v, installed))).sort((a, b) => o.compare(b, a));
    },
    /** The newest stable version in the installed major, and in a higher one. */
    suggest(installed: string, info: RegistryInfo): Suggestion {
      const stable = info.versions.filter((v) => o.isStable(v));
      const m = major(installed);
      const top = newest(stable);
      return {
        inMajor: newest(stable.filter((v) => major(v) === m && gt(v, installed))),
        nextMajor: top && m !== null && (major(top) ?? 0) > m ? top : undefined,
      };
    },
    /** The newest stable version at or above `min`, preferring the major of `min`; `min` itself when the registry lists none. */
    pickAtLeast(min: string, _installed: string, info: RegistryInfo | null): string {
      const stable = (info?.versions ?? []).filter((v) => o.isStable(v) && o.compare(v, min) >= 0);
      const sameMajor = stable.filter((v) => major(v) === major(min));
      return newest(sameMajor.length ? sameMajor : stable) ?? min;
    },
  };
}
