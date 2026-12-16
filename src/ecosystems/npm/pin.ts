// The Pin capability of npm: `resolutions` (yarn), `overrides` (npm, bun) and `pnpm.overrides`, in the workspace root's package.json.
import * as fs from 'fs';
import * as path from 'path';
import type { PinCapability } from '../adapter';
import { auditOverrides } from '../../analysis/overrides';
import { addToSection } from '../../manifest/packageJson';
import { detectPm } from '../../manifest/packageManager';
import { replaceAll, stripBom } from '../../text';
import { FixEffect, Hit, PinRequest, ScanResult } from '../../types';

/**
 * The manifest a Pin must be written to. yarn `resolutions`, npm `overrides` and pnpm `pnpm.overrides` only take effect in the
 * workspace root's package.json, so a Pin found while scanning a workspace member goes there. Undefined = the scanned manifest.
 * `text` is the scanned manifest: its `packageManager` field decides the package manager the same way the scan does, so the Pin
 * goes where the scan's override section applies. detectPm only reports a root that covers the member (see coversFolder).
 */
export function pinTarget(pkgFile: string | undefined, text?: string): string | undefined {
  if (!pkgFile) return undefined;
  let pkg: any;
  try {
    pkg = text === undefined ? undefined : JSON.parse(stripBom(text));
  } catch {
    /* keep going without the packageManager field */
  }
  const root = detectPm(path.dirname(pkgFile), pkg).root;
  if (!root) return undefined;
  const manifest = path.join(root, 'package.json');
  return path.resolve(manifest) !== path.resolve(pkgFile) && fs.existsSync(manifest) ? manifest : undefined;
}

/** Writes several Pins at once: one whole-document edit of the manifest the Pins belong to (`file` when that is not the scanned one). */
export function pinsEffect(text: string, pins: PinRequest[], pkgFile?: string): FixEffect {
  const file = pinTarget(pkgFile, text);
  const source = stripBom(file ? fs.readFileSync(file, 'utf8') : text);
  const out = pins.reduce((t, p) => addToSection(t, p.section, p.name, p.range), source);
  const edits = [replaceAll(source, out)];
  return file ? { type: 'edit', edits, file } : { type: 'edit', edits };
}

export const npmPin: PinCapability = {
  target: pinTarget,
  effect: (text, fix, pkgFile) => pinsEffect(text, [{ section: fix.section, name: fix.name, range: fix.range }], pkgFile),
  effects: pinsEffect,
  audit: auditOverrides,
  hint(r: ScanResult, row: { name: string; fixedIn?: string }, hits: Hit[]): string | undefined {
    // yarn: a resolution scoped to the parent is the way to fix one parent's copy when no global Pin is offered
    if (r.pm.name !== 'yarn' || !row.fixedIn) return undefined;
    const requesters = [...new Set(hits.map((h) => h.path[h.path.length - 2]))].sort();
    return `scope a resolution to the parent, e.g. ${requesters.map((p) => `"**/${p}/${row.name}": "^${row.fixedIn}"`).join(', ')}`;
  },
};
