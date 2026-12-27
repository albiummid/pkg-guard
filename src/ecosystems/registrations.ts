// The registration data of every Ecosystem (ecosystems.json next to this file): the status, the manifest names and the IDE registrations
// that the engine and the repository CLI both read. Edit the JSON, then run `pnpm cli version` to regenerate the IDE files.
import data from './ecosystems.json';

export type EcosystemStatus = 'preview' | 'stable';
/** How a manifest is written: JSON, TOML and YAML need a language plugin in an IDE; `other` is anything else (a Dockerfile). */
export type ManifestFormat = 'json' | 'toml' | 'yaml' | 'other';

export interface EcosystemRegistration {
  id: string;
  status: EcosystemStatus;
  displayName: string;
  /** Exact file names of the manifests. The adapter's manifestNames come from here. */
  manifests: string[];
  /** Glob patterns the IDEs activate on and select documents by. */
  globs: string[];
  /** Glob patterns of files the globs match that are not manifests. */
  excludes: string[];
  /** VS Code language ids the manifests are opened as. */
  languageIds: string[];
  format: ManifestFormat;
  keywords: string[];
  /** The registry the lookups use, and the setting that holds its URL. Absent when the ecosystem names its registries itself (Docker). */
  registry: { url: string; setting: string } | null;
}

export const ECOSYSTEM_REGISTRATIONS: readonly EcosystemRegistration[] = data.ecosystems as EcosystemRegistration[];

export function registrationOf(id: string): EcosystemRegistration | undefined {
  return ECOSYSTEM_REGISTRATIONS.find((r) => r.id === id);
}

/** A registration glob over a path with "/": the same reading as `globBody` in scripts/ecosystemRegistrations.js. */
export function globRegex(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith('**/', i)) {
      out += '(?:.*/)?';
      i += 2;
    } else if (glob[i] === '*') out += '[^/]*';
    else if (glob[i] === '?') out += '[^/]';
    else out += glob[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}
