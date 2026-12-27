// PyPI, through its JSON API. Only pypi.org is asked: private indexes are not supported.
import type { RegistryClient } from '../adapter';
import { versionKit } from '../../analysis/versionKit';
import { changelogBetween, normalizeRepo } from '../../sources/changelog';
import { registryOverride } from '../../sources/endpoints';
import { jsonCache } from '../../sources/jsonCache';
import { Manifest, RegistryInfo, RepoRef } from '../../types';
import { isProjectName, normalizeName } from './names';
import { parseRequirement } from './manifest';
import { compare, isStable, parse, parts } from './version';

const PYPI = 'https://pypi.org';
const kit = versionKit({ compare, isStable, parts });

interface Project {
  info: RegistryInfo;
  repo: RepoRef | null;
  homepage?: string;
}

/** The requirements of a release that apply without an extra. */
function requirements(list: unknown): Record<string, string> {
  return Object.fromEntries((Array.isArray(list) ? list : []).flatMap((text) => {
    const spec = typeof text === 'string' ? parseRequirement(text) : null;
    return spec && !spec.url && !/\bextra\s*==/.test(spec.marker ?? '') ? [[spec.name, spec.range]] : [];
  }));
}

const manifestOf = (python: unknown, requires?: unknown): Manifest => ({
  platform: typeof python === 'string' && python ? { python } : undefined,
  dependencies: requires === undefined ? undefined : requirements(requires),
});

function repositoryOf(info: any): RepoRef | null {
  const links = Object.entries<string>(info?.project_urls ?? {});
  const named = links.find(([key]) => /source|repository|code|github/i.test(key)) ?? links.find(([, url]) => /^https?:\/\/(www\.)?(github|gitlab)\.com\/[^/]+\/[^/]+\/?$/i.test(url));
  return normalizeRepo(named?.[1]);
}

const projects = jsonCache<Project>((body) => {
  if (!body?.info || !body.releases) return null;
  const versions: string[] = [];
  const deprecated: Record<string, string> = {};
  const manifests: Record<string, Manifest> = {};
  for (const [version, files] of Object.entries<any[]>(body.releases)) {
    if (!parse(version) || !files.length) continue;
    versions.push(version);
    manifests[version] = manifestOf(files.find((f) => f.requires_python)?.requires_python);
    // a release is yanked only when every file of it is
    if (files.every((f) => f.yanked)) {
      const reason = files.find((f) => f.yanked_reason)?.yanked_reason;
      deprecated[version] = `the release was yanked from PyPI${reason ? `: ${reason}` : ''}`;
    }
  }
  if (!versions.length) return null;
  // a yanked release is never suggested
  const offered = versions.filter((v) => !deprecated[v]);
  const info: RegistryInfo = { versions: offered, deprecated, manifests };
  info.latest = kit.latestStable(info);
  return { info, repo: repositoryOf(body.info), homepage: body.info.home_page || body.info.project_urls?.Homepage || undefined };
});

const releases = jsonCache<Manifest>((body) => (body?.info ? manifestOf(body.info.requires_python, body.info.requires_dist ?? []) : null));

const base = () => `${registryOverride('PyPI') ?? PYPI}/pypi`;

function fetchProject(name: string): Promise<Project | null> {
  // the name goes into the URL: only a plain project name may
  return isProjectName(name) ? projects.get(`${base()}/${normalizeName(name)}/json`) : Promise.resolve(null);
}

/** What one release requires, which the project's own document only says for its latest. */
export function fetchRelease(name: string, version: string): Promise<Manifest | null> {
  return isProjectName(name) && parse(version) ? releases.get(`${base()}/${normalizeName(name)}/${encodeURIComponent(version)}/json`) : Promise.resolve(null);
}

export const projectUrl = (name: string): string => `https://pypi.org/project/${normalizeName(name)}/`;

export const pypiRegistry: RegistryClient = {
  fetchInfo: async (name) => (await fetchProject(name))?.info ?? null,
  suggest: kit.suggest,
  pickAtLeast: kit.pickAtLeast,
  latestStable: kit.latestStable,
  async changelog(name, from, to) {
    const repo = (await fetchProject(name))?.repo;
    if (!repo) return { url: projectUrl(name) };
    const url = repo.host === 'github' ? `${repo.url}/releases` : repo.url;
    const found = await changelogBetween(name, repo, from, to, compare);
    return found ? { source: found.source, markdown: found.markdown, url } : { url };
  },
  async repoUrl(name) {
    const p = await fetchProject(name);
    // the protocol's field for the registry page is named after npm
    return { url: p?.repo?.url ?? p?.homepage ?? null, npm: projectUrl(name) };
  },
  clearCache: () => {
    projects.clear();
    releases.clear();
  },
};
