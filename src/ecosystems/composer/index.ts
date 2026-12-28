// The Composer Ecosystem adapter: composer.json, composer.lock and vendor/, Packagist, Composer's version constraints, the
// Compatibility check and PHP `use` statements. There is no Pin: Composer has no manifest-level way to force a transitive version.
import type { EcosystemAdapter } from '../adapter';
import { composerCompat } from './compat';
import { composerImports } from './imports';
import { addDependencyEdits, locateDeps, rangeEdits, removeDependencyEdits } from './manifest';
import { packagist } from './registry';
import { composerReport } from './report';
import { isRegistryRange, resolveComposerProject } from './resolve';
import { composerVersions } from './scheme';
import { composerOutOfSync } from './sync';

export const composerAdapter: EcosystemAdapter = {
  id: 'Packagist',
  manifestNames: ['composer.json'],
  versions: composerVersions,
  registry: packagist,
  locateDeps,
  isRegistryRange,
  resolve: resolveComposerProject,
  outOfSync: composerOutOfSync,
  rangeEdits,
  addDependencyEdits,
  removeDependencyEdits,
  compat: composerCompat,
  imports: composerImports,
  noPinReason: 'Composer has no way to pin a transitive version, so no Pin is offered for transitive vulnerabilities: update the package that requires the vulnerable one, or run composer update for it.',
  report: composerReport,
};
