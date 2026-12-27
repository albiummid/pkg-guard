// The public Go module proxy (proxy.golang.org): the versions of a module, and the go.mod of one version, which says what it
// requires, which versions its authors retracted and whether they deprecated it. Private proxies (GOPROXY) are not supported.
import type { RegistryClient } from '../adapter';
import { changelogBetween, normalizeRepo } from '../../sources/changelog';
import { registryOverride } from '../../sources/endpoints';
import { textCache } from '../../sources/jsonCache';
import { RegistryInfo, RepoRef } from '../../types';
import { GoMod, parseGoMod } from './gomod';
import { bare, isGoVersion, kit, order, suggest } from './version';

const PROXY = 'https://proxy.golang.org';

/** A module path as it may appear in a URL: a domain, then plain path elements. */
export const isModulePath = (name: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9_~-]*(\.[A-Za-z0-9_~-]+)+(\/[A-Za-z0-9._~+-]+)*$/.test(name) && !name.split('/').some((p) => /^\.+$/.test(p));

/** The proxy writes a capital as "!" and the small letter. */
const escapePath = (s: string): string => s.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);
const base = (name: string): string => `${registryOverride('Go') ?? PROXY}/${escapePath(name)}`;

const lists = textCache<{ versions: string[] }>((body) => ({ versions: body.split('\n').map((l) => l.trim()).filter(isGoVersion) }));
const latests = textCache<{ version: string; repo?: string }>((body) => {
  const j = JSON.parse(body);
  return isGoVersion(j.Version) ? { version: j.Version, repo: j.Origin?.URL } : null;
});
const mods = textCache<GoMod>((body) => parseGoMod(body));

/** The go.mod of one version of a module. */
export async function fetchMod(name: string, version: string): Promise<GoMod | null> {
  const v = `v${bare(version)}`;
  if (!isModulePath(name) || !isGoVersion(v)) return null;
  return mods.get(`${base(name)}/@v/${escapePath(v)}.mod`);
}

async function fetchInfo(name: string): Promise<RegistryInfo | null> {
  if (!isModulePath(name)) return null;
  const list = await lists.get(`${base(name)}/@v/list`);
  if (!list) return null;
  let tagged = list.versions.map(bare).sort(order.compare);
  // a module with no tagged version has only the pseudo-version @latest names
  if (!tagged.length) {
    const latest = await latests.get(`${base(name)}/@latest`);
    if (!latest) return null;
    tagged = [bare(latest.version)];
  }
  // retractions and deprecation are read from the go.mod of the highest version, which may itself be retracted
  const compatible = tagged.filter((v) => !v.includes('+incompatible'));
  const pool = compatible.length ? compatible : tagged;
  const top = pool.filter(order.isStable).at(-1) ?? pool.at(-1)!;
  const mod = await fetchMod(name, top);
  const deprecated: Record<string, string> = {};
  const versions: string[] = [];
  for (const v of tagged) {
    const retracted = mod?.retracts.find((r) => order.compare(v, bare(r.low)) >= 0 && order.compare(v, bare(r.high)) <= 0);
    if (retracted) deprecated[v] = `this version was retracted by the module's authors${retracted.reason ? `: ${retracted.reason}` : ''}`;
    else versions.push(v);
    if (mod?.deprecated) deprecated[v] ??= `the module is deprecated: ${mod.deprecated}`;
  }
  const info: RegistryInfo = { versions, deprecated, manifests: {} };
  info.latest = kit.latestStable({ ...info, versions: versions.filter((v) => !v.includes('+incompatible')) }) ?? kit.latestStable(info);
  return info;
}

export const goPageUrl = (name: string): string => `https://pkg.go.dev/${name}`;

async function repoOf(name: string): Promise<RepoRef | null> {
  const github = /^github\.com\/([\w.-]+)\/([\w.-]+)/.exec(name);
  if (github) return normalizeRepo(`https://github.com/${github[1]}/${github[2]}`);
  const x = /^golang\.org\/x\/([\w-]+)/.exec(name);
  if (x) return normalizeRepo(`https://github.com/golang/${x[1]}`);
  return isModulePath(name) ? normalizeRepo((await latests.get(`${base(name)}/@latest`))?.repo) : null;
}

export const goProxy: RegistryClient = {
  fetchInfo: (name) => fetchInfo(name),
  suggest,
  pickAtLeast: (min, installed, info) =>
    kit.pickAtLeast(min, installed, info && !installed.includes('+incompatible') ? { ...info, versions: info.versions.filter((v) => !v.includes('+incompatible')) } : info),
  latestStable: (info) => info.latest ?? kit.latestStable(info),
  async changelog(name, from, to) {
    const repo = await repoOf(name);
    if (!repo) return { url: goPageUrl(name) };
    const url = repo.host === 'github' ? `${repo.url}/releases` : repo.url;
    const found = await changelogBetween(name, repo, bare(from), bare(to), order.compare);
    return found ? { source: found.source, markdown: found.markdown, url } : { url };
  },
  async repoUrl(name) {
    // the protocol's field for the registry page is named after npm
    return { url: (await repoOf(name))?.url ?? null, npm: goPageUrl(name) };
  },
  clearCache: () => {
    lists.clear();
    latests.clear();
    mods.clear();
  },
};
