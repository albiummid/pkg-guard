// A framework pack: knowledge about one framework on top of an ecosystem (see GLOSSARY.md, Framework pack). The packs are listed in
// src/ecosystems/registry.ts. A pack is data the core acts on, and reaches nothing of its ecosystem's adapter but the VersionScheme.
import type { VersionScheme } from '../ecosystems/adapter';
import type { DepEntry } from '../types';

export interface FrameworkPack {
  /** Appears in scan responses (`laravel`). */
  readonly id: string;
  /** As written in messages (`Laravel`). */
  readonly name: string;
  /** The id of the ecosystem the framework belongs to. */
  readonly ecosystem: string;
  /** The package whose presence in a manifest says the project uses the framework. */
  readonly package: string;
  /**
   * Names other than `package` that companion packages may require to say which framework versions they work with. They make up
   * the update-together group: an Update of the framework proposes Updates of the dependencies whose constraints on these names
   * reject the target.
   */
  requiredAs?(name: string): boolean;
  /** A dependency the framework's SDK provides: it has no registry version or Advisory to check, so the scan leaves it out. */
  skips?(e: DepEntry): boolean;
  /** Scan notes every project of the framework gets. */
  readonly notes?: readonly string[];
  /** Where the framework's end-of-life dates come from: the product on endoflife.date, and the release line of a version. */
  readonly endOfLife?: { product: string; cycle(version: string, versions: VersionScheme): string | undefined };
}
