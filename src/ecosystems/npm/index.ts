// The npm Ecosystem adapter: package.json manifests, the npm, yarn, pnpm and bun lockfiles, node_modules, the npm registry with
// .npmrc, semver, Pins through resolutions / overrides, the Compatibility check, and the JS/TS import locator.
import * as path from 'path';
import type { EcosystemAdapter, RegistryClient, RegistryContext } from '../adapter';
import { npmCompat } from './compat';
import { npmAddDependencyEdits, npmRangeEdits, npmRemoveDependencyEdits, npmScriptLocations } from './adapterEdits';
import { npmPin } from './pin';
import { npmReport } from './report';
import { resolveNpmProject, SKIP_RANGE } from './resolve';
import { npmOutOfSync } from './sync';
import { npmVersions } from './scheme';
import { runAudit } from './audit';
import { changelogBetween, fetchMeta, npmUrl } from './changelog';
import { clearUsageCache, scanWorkspaceUsage, SOURCE_EXTENSIONS } from './imports/usage';
import { locateImports } from './imports/locate';
import { locateDeps } from './packageJson';
import { declaredPatterns, matchesWorkspaces } from './workspace';
import { NpmrcScope, npmrcScopeFor } from './npmrc';
import { clearRegistryCache, fetchInfo, latestStable, pickAtLeast, suggest } from './registry';
import { registrationOf } from '../registrations';

/** Where a lookup reads .npmrc from: the manifest's folder when the host names one, trusted only when the host says so. */
function scopeOf(ctx: RegistryContext): NpmrcScope {
  return ctx.pkgFile ? npmrcScopeFor(path.dirname(ctx.pkgFile), ctx.trusted === true) : { trusted: ctx.trusted === true };
}

const registry: RegistryClient = {
  fetchInfo: (name, ctx) => fetchInfo(name, ctx.registry, scopeOf(ctx)),
  suggest,
  pickAtLeast,
  latestStable,
  async changelog(name, from, to, ctx) {
    const meta = await fetchMeta(name, ctx.registry, scopeOf(ctx));
    if (!meta?.repo) return { url: npmUrl(name) };
    const releases = meta.repo.host === 'github' ? `${meta.repo.url}/releases` : meta.repo.url;
    const res = await changelogBetween(name, meta.repo, from, to);
    return res ? { source: res.source, markdown: res.markdown, url: releases } : { url: releases };
  },
  async repoUrl(name, ctx) {
    const meta = await fetchMeta(name, ctx.registry, scopeOf(ctx));
    const url = meta?.repo ? (meta.repo.directory && meta.repo.host === 'github' ? `${meta.repo.url}/tree/HEAD/${meta.repo.directory}` : meta.repo.url) : meta?.homepage;
    return { url: url ?? null, npm: npmUrl(name) };
  },
  clearCache: clearRegistryCache,
};

export const npmAdapter: EcosystemAdapter = {
  id: 'npm',
  manifestNames: registrationOf('npm')!.manifests,
  versions: npmVersions,
  registry,
  locateDeps,
  isRegistryRange: (range) => !SKIP_RANGE.test(range),
  resolve: resolveNpmProject,
  outOfSync: npmOutOfSync,
  rangeEdits: npmRangeEdits,
  addDependencyEdits: npmAddDependencyEdits,
  removeDependencyEdits: npmRemoveDependencyEdits,
  scriptLocations: npmScriptLocations,
  pin: npmPin,
  compat: npmCompat,
  imports: { locate: locateImports, sourceExtensions: SOURCE_EXTENSIONS, scanWorkspaceUsage, clearUsageCache },
  workspaces: { declaredPatterns, matches: matchesWorkspaces },
  auditFallback: { kinds: ['yarn', 'npm'], run: (kind, cwd) => runAudit(kind as 'yarn' | 'npm', cwd) },
  report: npmReport,
};
