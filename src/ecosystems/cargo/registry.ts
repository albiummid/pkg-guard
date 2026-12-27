// crates.io: versions, yanked releases and the Rust version each needs from the sparse index, the repository from the web API.
// Only crates.io is asked: the registry setting hosts send is npm's, and alternative registries are not supported.
import type { RegistryClient } from '../adapter';
import { isCrateName } from './manifest';
import { kit, order } from './version';
import { changelogBetween, normalizeRepo } from '../../sources/changelog';
import { registryOverride } from '../../sources/endpoints';
import { jsonCache, textCache } from '../../sources/jsonCache';
import { Manifest, RegistryInfo, RepoRef } from '../../types';

const INDEX = 'https://index.crates.io';
const API = 'https://crates.io';

/** One JSON object per line, one line per published version. */
const index = textCache<RegistryInfo>((body) => {
  const versions: string[] = [];
  const deprecated: Record<string, string> = {};
  const manifests: Record<string, Manifest> = {};
  for (const line of body.split('\n')) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (typeof e.vers !== 'string' || !order.parse(e.vers)) continue;
    // build metadata is no part of a version's identity
    const version = e.vers.replace(/\+.*$/, '');
    manifests[version] = typeof e.rust_version === 'string' ? { platform: { rust: e.rust_version } } : {};
    // Cargo never picks a yanked release, so it is no Allowed version and no Update
    if (e.yanked) deprecated[version] = 'this release was yanked from crates.io';
    else versions.push(version);
  }
  if (!Object.keys(manifests).length) return null;
  const info: RegistryInfo = { versions, deprecated, manifests };
  info.latest = kit.latestStable(info);
  return info;
});

const crate = jsonCache<{ repo: RepoRef | null; homepage?: string }>((body) =>
  body?.crate ? { repo: normalizeRepo(body.crate.repository), homepage: body.crate.homepage || undefined } : null,
);

/** Where a crate's line is in the index. */
export function indexPath(name: string): string {
  const n = name.toLowerCase();
  return n.length < 3 ? `${n.length}/${n}` : n.length === 3 ? `3/${n[0]}/${n}` : `${n.slice(0, 2)}/${n.slice(2, 4)}/${n}`;
}

const fetchInfo = (name: string): Promise<RegistryInfo | null> =>
  // the name goes into the URL: only a plain crate name may
  isCrateName(name) ? index.get(`${registryOverride('crates.io') ?? INDEX}/${indexPath(name)}`) : Promise.resolve(null);

const fetchCrate = (name: string) => (isCrateName(name) ? crate.get(`${registryOverride('crates.io') ?? API}/api/v1/crates/${name}`) : Promise.resolve(null));

const cratePage = (name: string) => `https://crates.io/crates/${name}`;

export const cratesIo: RegistryClient = {
  fetchInfo,
  suggest: kit.suggest,
  pickAtLeast: kit.pickAtLeast,
  latestStable: kit.latestStable,
  async changelog(name, from, to) {
    const repo = (await fetchCrate(name))?.repo;
    if (!repo) return { url: cratePage(name) };
    const url = repo.host === 'github' ? `${repo.url}/releases` : repo.url;
    const found = await changelogBetween(name, repo, from, to, order.compare);
    return found ? { source: found.source, markdown: found.markdown, url } : { url };
  },
  async repoUrl(name) {
    const c = await fetchCrate(name);
    // the protocol's field for the registry page is named after npm
    return { url: c?.repo?.url ?? c?.homepage ?? null, npm: cratePage(name) };
  },
  clearCache: () => {
    index.clear();
    crate.clear();
  },
};
