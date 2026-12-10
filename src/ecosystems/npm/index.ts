// The npm Ecosystem adapter: package.json, the npm / yarn / pnpm / bun lockfiles, node_modules, the npm registry and .npmrc, semver.
import { EcosystemAdapter, VersionScheme } from '../adapter';
import { compatFor, fixEffect, latestStable, pinsEffect, rangeEdits, replaceAll } from './fixes';
import { addSorted, locateKeys, removeDependency } from './manifest/edit';
import { formatOverrideAudit, auditOverrides } from './overrides';
import { readProject, SKIP_RANGE } from './project';
import { installCommands, pinHint, upgradeNotes } from './report';
import { runAudit } from './sources/audit';
import { changelogBetween, fetchMeta, npmUrl } from './sources/changelog';
import { clearRegistryCache, fetchInfo, pickAtLeast, suggest } from './sources/registry';
import { locateImports } from './imports/locate';
import { bumpTargets, newerVersions } from './versions/bump';
import { isRange, satisfies } from './versions/satisfies';
import { baseVersion, compare, diffKind, isStable, isTagRange, lowestOf, major, prefixOf } from './versions/semver';

export const semver: VersionScheme = {
  compare,
  isStable,
  major,
  diffKind,
  floor: baseVersion,
  lowest: lowestOf,
  satisfies,
  isRange,
  isTag: isTagRange,
  prefixOf,
  bumpTargets,
  newerVersions,
  suggest,
  pickAtLeast,
  latestStable,
};

export const npm: EcosystemAdapter = {
  id: 'npm',
  status: 'stable',
  manifests: ['package.json'],
  versions: semver,

  checkable: (range) => !SKIP_RANGE.test(range),
  readProject: (text, manifestFile, _s, opts) => readProject(text, manifestFile, opts.stopAt),
  projectName(text) {
    try {
      return JSON.parse(text).name ?? undefined;
    } catch {
      return undefined;
    }
  },

  fetchInfo: (name, scope) => fetchInfo(name, scope.registry, { dir: scope.dir, trusted: scope.trusted }),
  fetchMeta: (name, scope) => fetchMeta(name, scope.registry, { dir: scope.dir, trusted: scope.trusted }),
  packageUrl: npmUrl,
  changelogBetween,
  clearCache: clearRegistryCache,
  auditFallback(project, graph) {
    const kind = graph.kind;
    if ((kind !== 'yarn' && kind !== 'npm') || !project.lockDir) return undefined;
    const dir = project.lockDir;
    return { tool: kind, run: () => runAudit(kind, dir) };
  },

  compat: compatFor,
  upgradeNotes,
  installCommands,

  rangeEdits,
  fixEffect,
  addDependency: (text, section, name, range) => [replaceAll(text, addSorted(text, section, name, range))],
  removeDependency: (text, name) => [replaceAll(text, removeDependency(text, name))],
  scriptLocations: (text) => locateKeys(text, 'scripts'),
  pin: {
    range: (fixed) => `^${fixed}`,
    effect: pinsEffect,
    hint: pinHint,
    // overrides.ts reaches the core, which reaches this module: called through arrows so a load cycle never sees them undefined
    audit: (text, manifestFile, r, s) => auditOverrides(text, manifestFile, r, s),
    formatAudit: (a) => formatOverrideAudit(a),
  },

  locateImports,
};
