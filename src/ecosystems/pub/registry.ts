// pub.dev, through `/api/packages/<name>`: one reply holds every version with its pubspec, the retracted ones and whether the
// package is discontinued. Only pub.dev is asked: private package servers are not supported.
import type { RegistryClient } from '../adapter';
import { isPackageName } from './manifest';
import { compare, isStable } from './version';
import { semverOrder } from '../../analysis/semverOrder';
import { versionKit } from '../../analysis/versionKit';
import { changelogBetween, normalizeRepo } from '../../sources/changelog';
import { registryOverride } from '../../sources/endpoints';
import { jsonCache } from '../../sources/jsonCache';
import { Manifest, RegistryInfo, RepoRef } from '../../types';

const PUB = 'https://pub.dev';

interface Package {
  info: RegistryInfo;
  repo: RepoRef | null;
  homepage?: string;
}

const kit = versionKit(semverOrder({ build: 'order' }));

/** The version constraints of a pubspec's map; an SDK, path or git dependency has none. */
const constraints = (map: any): Record<string, string> =>
  Object.fromEntries(
    Object.entries<any>(map ?? {}).flatMap(([name, v]) => {
      const range = typeof v === 'string' ? v : v === null ? 'any' : typeof v?.version === 'string' ? v.version : undefined;
      return range === undefined ? [] : [[name, range]];
    }),
  );

function manifestOf(pubspec: any): Manifest {
  const env = constraints(pubspec?.environment);
  // Dart 3 reads the upper bound of a null-safe package's "<3.0.0" as "<4.0.0"
  if (env.sdk && /^>=\s*(2\.1[2-9]|2\.[2-9]\d|[3-9])/.test(env.sdk)) env.sdk = env.sdk.replace(/<\s*3\.0\.0$/, '<4.0.0');
  return { dependencies: constraints(pubspec?.dependencies), platform: env };
}

const cache = jsonCache<Package>((body) => {
  if (!Array.isArray(body?.versions) || !body.versions.length) return null;
  const versions: string[] = [];
  const deprecated: Record<string, string> = {};
  const manifests: Record<string, Manifest> = {};
  const retired = body.isDiscontinued ? `the package is discontinued${typeof body.replacedBy === 'string' ? `; use ${body.replacedBy} instead` : ' and no replacement is suggested'}` : undefined;
  for (const e of body.versions) {
    if (typeof e?.version !== 'string') continue;
    manifests[e.version] = manifestOf(e.pubspec);
    // a retracted version is never suggested, only reported when it is the one in use
    if (e.retracted) deprecated[e.version] = 'this version has been retracted';
    else versions.push(e.version);
    if (retired) deprecated[e.version] = retired;
  }
  const info: RegistryInfo = { versions, deprecated, manifests };
  info.latest = kit.latestStable(info);
  const pubspec = body.latest?.pubspec;
  return { info, repo: normalizeRepo(pubspec?.repository ?? pubspec?.homepage), homepage: typeof pubspec?.homepage === 'string' ? pubspec.homepage : undefined };
});

async function fetchPackage(name: string): Promise<Package | null> {
  return isPackageName(name) ? cache.get(`${registryOverride('Pub') ?? PUB}/api/packages/${name}`) : null;
}

export const pubUrl = (name: string): string => `${PUB}/packages/${name}`;

export const pubDev: RegistryClient = {
  fetchInfo: async (name) => (await fetchPackage(name))?.info ?? null,
  suggest: kit.suggest,
  pickAtLeast: kit.pickAtLeast,
  latestStable: (info) => info.versions.filter(isStable).sort(compare).pop(),
  async changelog(name, from, to) {
    const repo = (await fetchPackage(name))?.repo;
    if (!repo) return { url: `${pubUrl(name)}/changelog` };
    const url = repo.host === 'github' ? `${repo.url}/releases` : repo.url;
    // `repository:` often points into a monorepo (…/tree/main/pkgs/http), which is where its CHANGELOG.md is
    const directory = /\/tree\/[^/]+\/(.+)$/.exec((await fetchPackage(name))?.homepage ?? '')?.[1];
    const found = await changelogBetween(name, { ...repo, directory: repo.directory ?? directory }, from, to, compare);
    return found ? { source: found.source, markdown: found.markdown, url } : { url };
  },
  async repoUrl(name) {
    const p = await fetchPackage(name);
    // the protocol's field for the registry page is named after npm
    return { url: p?.repo?.url ?? p?.homepage ?? null, npm: pubUrl(name) };
  },
  clearCache: () => cache.clear(),
};
