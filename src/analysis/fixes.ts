// Editor-independent operations shared by the VS Code extension and the JetBrains sidecar (server.ts). No `vscode` imports here.
// What a manifest edit looks like, and how a Pin or a Compatibility check works, is the ecosystem's (see src/ecosystems/adapter.ts).
import { frameworkPackFor, resolveAdapter } from '../ecosystems/registry';
import { replaceAll, stripBom } from '../text';
import { CompatContext, CompatReport, DepEntry, Fix, FixEffect, PinRequest, RangeUpdate, TextEdit } from '../types';

export { replaceAll };

/** Edits that rewrite dependency ranges in a manifest (keeping the operator). Empty when nothing matched. */
export function rangeEdits(text: string, updates: RangeUpdate[], ecosystem?: string): TextEdit[] {
  return resolveAdapter({ ecosystem }).rangeEdits(text, updates);
}

/**
 * The text an editor holds for a file: without its BOM. Edits are computed on this text and their newText never has a BOM, because
 * an editor document does not contain one and would insert it as a stray character. The editor writes the BOM back on save.
 */
export const documentText = (text: string): string => stripBom(text);

/** What applying a finding's fix means: text edits for the manifest, or an ignore-list entry for the host's settings. */
export function fixEffect(text: string, entry: DepEntry, fx: Fix, pkgFile?: string, ecosystem?: string): FixEffect {
  switch (fx.type) {
    case 'setVersion':
      return { type: 'edit', edits: [{ startLine: entry.line, startChar: entry.versionStart, endLine: entry.line, endChar: entry.versionEnd, newText: fx.range }] };
    case 'addOverride': {
      const pin = resolveAdapter({ ecosystem, pkgFile }).pin;
      if (!pin) throw new Error('this ecosystem has no way to pin a version');
      return pin.effect(text, fx, pkgFile);
    }
    case 'ignoreAdvisory':
      return { type: 'setting', key: 'ignoredAdvisories', value: fx.id };
    case 'ignorePackage':
      return { type: 'setting', key: 'ignoredPackages', value: fx.name };
    case 'install':
      return { type: 'install' };
  }
}

/** Writes several Pins at once: one whole-document edit of the manifest the Pins belong to (`file` when that is not the scanned one). */
export function pinsEffect(text: string, pins: PinRequest[], pkgFile?: string, ecosystem?: string): FixEffect {
  const pin = resolveAdapter({ ecosystem, pkgFile }).pin;
  if (!pin) throw new Error('this ecosystem has no way to pin a version');
  return pin.effects(text, pins, pkgFile);
}

/** What else changes if `name` goes from its installed version to `target`. */
export async function compatFor(c: CompatContext, ecosystem?: string): Promise<CompatReport> {
  const adapter = resolveAdapter({ ecosystem, pkgFile: c.pkgFile });
  const compat = adapter.compat;
  if (!compat) return { issues: [], companions: [] };
  const pack = frameworkPackFor(adapter.id, adapter.locateDeps(c.text));
  return compat.check(pack?.package === c.name ? { ...c, standsFor: pack.requiredAs } : c);
}
