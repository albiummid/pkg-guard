// The ecosystem registry: every Ecosystem adapter the engine has, with its status. The core finds adapters only through here.
import * as path from 'path';
import { EcosystemAdapter } from './adapter';
import { EcosystemId } from '../types';
import { npm } from './npm';

/**
 * Every Ecosystem adapter, in the order manifests are matched. A function rather than a constant: adapters reach the core, which
 * reaches this module, so the list is built on first use instead of while the modules load.
 */
export function ecosystems(): readonly EcosystemAdapter[] {
  return [npm];
}

/**
 * The ecosystem a request means when it names none: npm, the only one hosts knew before ecosystems existed. Sidecar requests that
 * carry no manifest file (rangeEdits, importFindings, ...) keep meaning npm.
 */
const DEFAULT_ECOSYSTEM: EcosystemId = 'npm';

export function ecosystemById(id: EcosystemId): EcosystemAdapter {
  const eco = ecosystems().find((e) => e.id === id);
  if (!eco) throw new Error(`unknown ecosystem: ${id}`);
  return eco;
}

/** The adapter that handles a manifest, by its file name; undefined when none does. */
export function ecosystemForFile(manifestFile: string): EcosystemAdapter | undefined {
  const name = path.basename(manifestFile);
  return ecosystems().find((e) => e.manifests.includes(name));
}

/** The adapter for a manifest file, or the default when there is none. Throws for a file no ecosystem handles. */
export function ecosystemFor(manifestFile: unknown): EcosystemAdapter {
  if (typeof manifestFile !== 'string') return ecosystemById(DEFAULT_ECOSYSTEM);
  const eco = ecosystemForFile(manifestFile);
  if (!eco) throw new Error(`no ecosystem handles ${path.basename(manifestFile)}`);
  return eco;
}
