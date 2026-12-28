// The PyPI Ecosystem adapter: pyproject.toml, Pipfile and requirements files, their lockfiles and the virtual environment, PyPI,
// PEP 440 versions, the Compatibility check and Python imports. There is no Pin.
import * as path from 'path';
import type { EcosystemAdapter } from '../adapter';
import { pypiCompat } from './compat';
import { pypiImports } from './imports';
import { addDependencyEdits, locateDeps, rangeEdits, removeDependencyEdits } from './manifest';
import { normalizeName } from './names';
import { pypiRegistry } from './registry';
import { pypiReport } from './report';
import { isRegistryRange, resolvePypiProject } from './resolve';
import { pypiVersions } from './scheme';
import { pypiOutOfSync } from './sync';

export const pypiAdapter: EcosystemAdapter = {
  id: 'PyPI',
  singleCopy: true,
  manifestNames: ['pyproject.toml', 'requirements.txt', 'Pipfile'],
  // requirements-dev.txt, and any .txt of a requirements/ folder
  matchesManifest: (fileName, file) => /^requirements.*\.txt$/i.test(fileName) || (/\.txt$/i.test(fileName) && path.basename(path.dirname(file)).toLowerCase() === 'requirements'),
  versions: pypiVersions,
  registry: pypiRegistry,
  locateDeps,
  isRegistryRange,
  packageName: normalizeName,
  resolve: resolvePypiProject,
  outOfSync: pypiOutOfSync,
  rangeEdits,
  addDependencyEdits,
  removeDependencyEdits,
  compat: pypiCompat,
  imports: pypiImports,
  noPinReason: 'Pkg Guard offers no Pin for Python yet: update the package that requires the vulnerable one, or constrain the version with your tool.',
  report: pypiReport,
};
