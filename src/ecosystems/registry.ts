// The ecosystem registry: the one place that lists the adapters the engine has, with the status of each. Core modules look an adapter
// up here and never import one. Adding an ecosystem means writing an adapter and adding one entry to `listEcosystems`.
import * as path from 'path';
import type { EcosystemAdapter } from './adapter';
import { dockerAdapter } from './docker';
import { npmAdapter } from './npm';

/** `preview` ecosystems are off unless the user enables them; `stable` ones are on. */
export type EcosystemStatus = 'preview' | 'stable';

export interface RegisteredEcosystem {
  adapter: EcosystemAdapter;
  status: EcosystemStatus;
}

/** The ecosystem a request belongs to when it names none and its manifest file name is not recognised. */
export const DEFAULT_ECOSYSTEM = 'npm';

/** Every ecosystem the engine knows, in the order they are tried. A function, so adapters that import core modules load lazily. */
export function listEcosystems(): readonly RegisteredEcosystem[] {
  return [
    { adapter: npmAdapter, status: 'stable' },
    { adapter: dockerAdapter, status: 'preview' },
  ];
}

export function adapterById(id: string): EcosystemAdapter | undefined {
  return listEcosystems().find((e) => e.adapter.id === id)?.adapter;
}

/** The adapter that handles a manifest file, by its file name. */
export function adapterForManifest(file: string): EcosystemAdapter | undefined {
  const name = path.basename(file);
  const all = listEcosystems();
  return (all.find((e) => e.adapter.manifestNames.includes(name)) ?? all.find((e) => e.adapter.matchesManifest?.(name)))?.adapter;
}

export function defaultAdapter(): EcosystemAdapter {
  return adapterById(DEFAULT_ECOSYSTEM)!;
}

/** What a request says about its ecosystem: named explicitly, or implied by the manifest it is about. */
export interface EcosystemHint {
  ecosystem?: string;
  pkgFile?: string;
}

/**
 * The adapter for a request. An ecosystem named explicitly wins and must exist; otherwise the manifest's file name decides; a request
 * that says neither gets the default ecosystem, which keeps hosts that never send either working.
 */
export function resolveAdapter(hint: EcosystemHint = {}): EcosystemAdapter {
  if (hint.ecosystem !== undefined) {
    const named = adapterById(hint.ecosystem);
    if (!named) throw new Error(`unknown ecosystem: ${hint.ecosystem}`);
    return named;
  }
  return (hint.pkgFile ? adapterForManifest(hint.pkgFile) : undefined) ?? defaultAdapter();
}
