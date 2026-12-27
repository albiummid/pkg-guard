import { compare } from './semver';
import { PackageMeta, RepoRef } from '../../types';
import { NpmrcScope, resolveRegistry } from './npmrc';
import { changelogBetween as between, normalizeRepo, sliceChangelog as slice } from '../../sources/changelog';

export { isTagFor, normalizeRepo, tagVersion } from '../../sources/changelog';

/** Sections of a CHANGELOG.md whose heading names a version in (from, to]. */
export function sliceChangelog(md: string, from: string, to: string): string | null {
  return slice(md, from, to, compare);
}

/** Release notes for versions in (from, to]: GitHub Releases first, then CHANGELOG.md in the repo. */
export function changelogBetween(name: string, repo: RepoRef, from: string, to: string): Promise<{ markdown: string; source: string } | null> {
  return between(name, repo, from, to, compare);
}

export async function fetchMeta(name: string, defaultRegistry: string, scope?: NpmrcScope): Promise<PackageMeta | null> {
  try {
    const r = resolveRegistry(name, defaultRegistry, scope);
    if (!r.registry) return null;
    const res = await fetch(`${r.registry.replace(/\/$/, '')}/${name.replace('/', '%2f')}/latest`, {
      headers: r.authorization ? { authorization: r.authorization } : {},
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const j: any = await res.json();
    return { repo: normalizeRepo(j.repository), homepage: j.homepage, bugs: typeof j.bugs === 'string' ? j.bugs : j.bugs?.url };
  } catch {
    return null;
  }
}

export function npmUrl(name: string): string {
  return `https://www.npmjs.com/package/${name}`;
}
