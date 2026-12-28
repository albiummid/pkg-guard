// The Pub Ecosystem adapter: pubspec.yaml, pubspec.lock and .dart_tool/, pub.dev, pub's version constraints, the Compatibility
// check, Pins through `dependency_overrides` and `package:` imports.
import type { EcosystemAdapter } from '../adapter';
import { pubCompat } from './compat';
import { pubImports } from './imports';
import { addDependencyEdits, isRegistryRange, locateDeps, rangeEdits, removeDependencyEdits } from './manifest';
import { pubPin } from './pin';
import { pubDev } from './registry';
import { pubReport } from './report';
import { pubOutOfSync, resolvePubProject } from './resolve';
import { pubVersions } from './version';

export const pubAdapter: EcosystemAdapter = {
  id: 'Pub',
  manifestNames: ['pubspec.yaml'],
  versions: pubVersions,
  registry: pubDev,
  locateDeps,
  isRegistryRange,
  resolve: resolvePubProject,
  outOfSync: pubOutOfSync,
  rangeEdits,
  addDependencyEdits,
  removeDependencyEdits,
  pin: pubPin,
  compat: pubCompat,
  imports: pubImports,
  report: pubReport,
};
