// The ecosystem registry: the one place that lists the adapters the engine has, with the status of each. Core modules look an adapter
// up here and never import one. Adding an ecosystem means writing an adapter and adding one entry to `listEcosystems`.
import * as path from 'path';
import type { EcosystemAdapter } from './adapter';
import { dockerAdapter } from './docker';
import { npmAdapter } from './npm';
import { composerAdapter } from './composer';
import { laravelPack } from '../frameworks/laravel';
import { pubAdapter } from './pub';
import { cargoAdapter } from './cargo';
import { goAdapter } from './go';
import { pypiAdapter } from './pypi';
import { flutterPack } from '../frameworks/flutter';
import type { FrameworkPack } from '../frameworks/pack';
import { type EcosystemStatus, globRegex, registrationOf } from './registrations';

export type { EcosystemStatus } from './registrations';

export interface RegisteredEcosystem {
  adapter: EcosystemAdapter;
  status: EcosystemStatus;
}

/** The ecosystem a request belongs to when it names none and its manifest file name is not recognised. */
export const DEFAULT_ECOSYSTEM = 'npm';

/** The status an ecosystem has in the registry data (ecosystems.json). Every adapter must have an entry there. */
function statusOf(id: string): EcosystemStatus {
  const registration = registrationOf(id);
  if (!registration) throw new Error(`no registration for ecosystem "${id}" in src/ecosystems/ecosystems.json`);
  return registration.status;
}

/** Every ecosystem the engine knows, in the order they are tried. A function, so adapters that import core modules load lazily. */
export function listEcosystems(): readonly RegisteredEcosystem[] {
  return [
    { adapter: npmAdapter, status: statusOf(npmAdapter.id) },
    { adapter: dockerAdapter, status: statusOf(dockerAdapter.id) },
    { adapter: composerAdapter, status: statusOf(composerAdapter.id) },
    { adapter: pubAdapter, status: statusOf(pubAdapter.id) },
    { adapter: cargoAdapter, status: statusOf(cargoAdapter.id) },
    { adapter: goAdapter, status: statusOf(goAdapter.id) },
    { adapter: pypiAdapter, status: statusOf(pypiAdapter.id) },
  ];
}

/**
 * Whether an ecosystem's manifests are scanned. `flags` holds what the user set per ecosystem; without a setting a preview ecosystem is
 * off and a stable one is on.
 */
export function ecosystemEnabled(id: string, flags: Readonly<Record<string, boolean | undefined>> = {}): boolean {
  return flags[id] ?? statusOf(id) === 'stable';
}

/**
 * Whether a manifest is scanned at all: the file is one an adapter reads and its ecosystem is enabled by `flags`. A copy inside
 * node_modules never is, nor is a path the ecosystem's registration excludes (vendor, a virtual environment). The IDEs check this before they send a scan, so a disabled ecosystem gets no scan and no Findings.
 */
export function manifestEnabled(file: string, flags: Readonly<Record<string, boolean | undefined>> = {}, root?: string): boolean {
  let slashed = file.replace(/\\/g, '/');
  // only folders inside the workspace count: a project kept under a folder named build or vendor is still a project
  const base = root?.replace(/\\/g, '/').replace(/\/$/, '');
  if (base && slashed.startsWith(`${base}/`)) slashed = slashed.slice(base.length);
  if (slashed.includes('/node_modules/')) return false;
  const id = adapterForManifest(file)?.id;
  return id !== undefined && !registrationOf(id)!.excludes.some((g) => globRegex(g).test(slashed)) && ecosystemEnabled(id, flags);
}

/** The note a scan carries while its ecosystem is in preview; undefined for a stable one. */
export function previewNote(id: string): string | undefined {
  const registration = registrationOf(id);
  return registration?.status === 'preview' ? `${registration.displayName} support is in preview: its results and what it checks may still change.` : undefined;
}

/**
 * The registry URL an ecosystem's lookups use. npm keeps its `registry` setting; any other ecosystem only ever gets its own URL, never
 * npm's, and falls back to the default in its registry data. Docker names its registries in each Dockerfile, so it has none.
 */
export function registryUrlFor(id: string, s: { registry?: string; registries?: Readonly<Record<string, string | undefined>> }): string {
  if (id === DEFAULT_ECOSYSTEM) return s.registry ?? '';
  return s.registries?.[id] || registrationOf(id)?.registry?.url || '';
}

export interface RegisteredFrameworkPack {
  pack: FrameworkPack;
  status: EcosystemStatus;
}

export function listFrameworkPacks(): readonly RegisteredFrameworkPack[] {
  return [{ pack: laravelPack, status: 'preview' }, { pack: flutterPack, status: 'preview' }];
}

/** The framework pack of an ecosystem whose framework package is among the dependencies. */
export function frameworkPackFor(ecosystemId: string, entries: readonly { name: string }[]): FrameworkPack | undefined {
  return listFrameworkPacks().find(({ pack }) => pack.ecosystem === ecosystemId && entries.some((e) => e.name === pack.package))?.pack;
}

export function adapterById(id: string): EcosystemAdapter | undefined {
  return listEcosystems().find((e) => e.adapter.id === id)?.adapter;
}

/** The adapter that handles a manifest file, by its file name. */
export function adapterForManifest(file: string): EcosystemAdapter | undefined {
  const name = path.basename(file);
  const all = listEcosystems();
  return (all.find((e) => e.adapter.manifestNames.includes(name)) ?? all.find((e) => e.adapter.matchesManifest?.(name, file)))?.adapter;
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
