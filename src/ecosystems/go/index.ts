// The Go Ecosystem adapter: go.mod (which is its own lockfile), the module proxy, exact semantic versions, Pins by requirement,
// the Compatibility check and import paths.
import type { EcosystemAdapter } from '../adapter';
import { goCompat } from './compat';
import { addRequirement, locateDeps, rangeEdits, removeRequirement } from './gomod';
import { goImports } from './imports';
import { goPin } from './pin';
import { goProxy } from './registry';
import { goReport } from './report';
import { resolveGoProject } from './resolve';
import { goVersions } from './version';

export const goAdapter: EcosystemAdapter = {
  id: 'Go',
  manifestNames: ['go.mod'],
  versions: goVersions,
  registry: goProxy,
  locateDeps,
  isRegistryRange: () => true,
  resolve: resolveGoProject,
  // nothing is installed into the project: modules live in a cache shared by every project
  outOfSync: () => undefined,
  rangeEdits,
  addDependencyEdits: (text, _section, name, range) => addRequirement(text, name, range.replace(/^[^v\d]+/, ''), false),
  removeDependencyEdits: (text, name) => removeRequirement(text, name),
  pin: goPin,
  compat: goCompat,
  imports: goImports,
  report: goReport,
};
