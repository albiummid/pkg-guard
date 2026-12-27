// Import warnings of Dart: the `package:<name>/…` URIs of import and export directives.
import type { ImportSupport } from '../adapter';
import { ImportRef } from '../../types';

export function locateImports(text: string): ImportRef[] {
  // comments are blanked, every other character stays at its place
  const source = text.replace(/\/\*[\s\S]*?(\*\/|$)|(?<![:\w])\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, ' '));
  const out: ImportRef[] = [];
  for (const m of source.matchAll(/^[ \t]*(?:import|export)\s+(['"])(package:([A-Za-z_]\w*)\/[^'"\n]*)\1/gm)) {
    const offset = m.index! + m[0].indexOf(m[2]);
    const before = source.slice(0, offset).split('\n');
    const start = before[before.length - 1].length;
    out.push({ name: m[3], line: before.length - 1, start, end: start + m[2].length });
  }
  return out;
}

export const pubImports: ImportSupport = {
  locate: locateImports,
  sourceExtensions: new Set(['.dart']),
};
