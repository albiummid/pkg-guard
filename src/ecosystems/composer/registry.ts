// Packagist, through its static metadata (`/p2/<vendor>/<package>.json`). Only packagist.org is asked: the registry setting hosts
// send is npm's, and private Composer repositories are not supported.
import type { RegistryClient } from '../adapter';
import { isPackageName } from './manifest';
import { compare, isStable, parts } from './version';
import { versionKit } from '../../analysis/versionKit';
import { changelogBetween, normalizeRepo } from '../../sources/changelog';
import { registryOverride } from '../../sources/endpoints';
import { jsonCache } from '../../sources/jsonCache';
import { Manifest, RegistryInfo, RepoRef } from '../../types';

const PACKAGIST = 'https://repo.packagist.org';

interface Package {
  info: RegistryInfo;
  repo: RepoRef | null;
  homepage?: string;
}

/**
 * The version entries of a reply. In Composer's minified form each entry lists only what differs from the one before it, and
 * "__unset" removes a key.
 */
export function expand(list: any[], minified: boolean): any[] {
  if (!minified) return list;
  let last: Record<string, unknown> = {};
  return list.map((diff) => {
    last = { ...last, ...diff };
    for (const [k, v] of Object.entries(diff)) if (v === '__unset') delete last[k];
    return last;
  });
}

function isPlatform(name: string): boolean {
  return !isPackageName(name);
}

function manifestOf(v: any): Manifest {
  const require = Object.entries<string>(v.require ?? {});
  return {
    dependencies: Object.fromEntries(require.filter(([n]) => !isPlatform(n))),
    platform: Object.fromEntries(require.filter(([n]) => isPlatform(n))),
    conflict: v.conflict,
    replaces: Object.keys(v.replace ?? {}),
  };
}

const kit = versionKit({ compare, isStable, parts });

const cache = jsonCache<Package>((body) => {
  const list = Object.values<any>(body?.packages ?? {})[0];
  if (!Array.isArray(list) || !list.length) return null;
  const entries = expand(list, body.minified === 'composer/2.0').filter((v) => typeof v.version === 'string' && !/^dev-|-dev$/i.test(v.version));
  const versions: string[] = [];
  const deprecated: Record<string, string> = {};
  const manifests: Record<string, Manifest> = {};
  // abandonment is a fact about the package: the newest entry says it for every version
  const abandoned = entries[0]?.abandoned;
  const retired = abandoned ? `the package is abandoned${typeof abandoned === 'string' ? `; use ${abandoned} instead` : ' and no replacement is suggested'}` : undefined;
  for (const e of entries) {
    const version = e.version.replace(/^v(?=\d)/i, '');
    versions.push(version);
    manifests[version] = manifestOf(e);
    if (retired) deprecated[version] = retired;
  }
  const info: RegistryInfo = { versions, deprecated, manifests };
  info.latest = kit.latestStable(info);
  return { info, repo: normalizeRepo(entries[0]?.source?.url), homepage: entries[0]?.homepage || undefined };
});

function fetchPackage(name: string): Promise<Package | null> {
  const lower = name.toLowerCase();
  // the name goes into the URL: only a plain `vendor/package` may
  if (!isPackageName(lower) || lower.split('/').some((p) => /^\.+$/.test(p))) return Promise.resolve(null);
  return cache.get(`${registryOverride('Packagist') ?? PACKAGIST}/p2/${lower}.json`);
}

export const packagistUrl = (name: string): string => `https://packagist.org/packages/${name}`;

export const packagist: RegistryClient = {
  fetchInfo: async (name) => (await fetchPackage(name))?.info ?? null,
  suggest: kit.suggest,
  pickAtLeast: kit.pickAtLeast,
  latestStable: kit.latestStable,
  async changelog(name, from, to) {
    const repo = (await fetchPackage(name))?.repo;
    if (!repo) return { url: packagistUrl(name) };
    const url = repo.host === 'github' ? `${repo.url}/releases` : repo.url;
    const found = await changelogBetween(name, repo, from, to, compare);
    return found ? { source: found.source, markdown: found.markdown, url } : { url };
  },
  async repoUrl(name) {
    const p = await fetchPackage(name);
    // the protocol's field for the registry page is named after npm
    return { url: p?.repo?.url ?? p?.homepage ?? null, npm: packagistUrl(name) };
  },
  clearCache: () => cache.clear(),
};
