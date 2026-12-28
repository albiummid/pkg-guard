// The crates.io Ecosystem adapter: Cargo.toml and Cargo.lock, the crates.io index, Cargo's requirements, the Compatibility check
// and Rust `use` paths. There is no Pin.
import type { EcosystemAdapter } from '../adapter';
import { cargoCompat } from './compat';
import { cargoImports } from './imports';
import { addDependencyEdits, isRegistryRange, locateDeps, rangeEdits, removeDependencyEdits } from './manifest';
import { cratesIo } from './registry';
import { cargoReport } from './report';
import { cargoOutOfSync, resolveCargoProject } from './resolve';
import { cargoVersions } from './version';

export const cargoAdapter: EcosystemAdapter = {
  id: 'crates.io',
  manifestNames: ['Cargo.toml'],
  versions: cargoVersions,
  registry: cratesIo,
  locateDeps,
  isRegistryRange,
  resolve: resolveCargoProject,
  outOfSync: cargoOutOfSync,
  rangeEdits,
  addDependencyEdits,
  removeDependencyEdits,
  compat: cargoCompat,
  imports: cargoImports,
  noPinReason: 'No Pin is offered for transitive vulnerabilities in Cargo: run cargo update -p <crate>, or update the crate that requires the vulnerable one.',
  report: cargoReport,
};
