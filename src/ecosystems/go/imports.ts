// Import warnings of Go: the import paths of a file, matched to the longest module path the manifest requires.
import type { ImportSupport } from '../adapter';
import { DepEntry, ImportRef } from '../../types';

/** The text with comments blanked out, every other character at its place. */
const uncommented = (text: string): string =>
  text.replace(/("(?:\\.|[^"\\\n])*"|`[^`]*`|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*/g, (m, literal) => (literal ? m : m.replace(/[^\n]/g, ' ')));

export function locateImports(text: string, declared: DepEntry[] = []): ImportRef[] {
  const modules = declared.map((e) => e.name).sort((a, b) => b.length - a.length);
  const all = uncommented(text);
  // imports come before every other declaration, so nothing later (a string holding Go code) is read
  const end = all.search(/^(func|type|var|const)\b/m);
  const source = end < 0 ? all : all.slice(0, end);
  const out: ImportRef[] = [];
  for (const statement of source.matchAll(/^[ \t]*import\s*(?:\([^)]*\)?|(?:[\w.]+\s+)?"[^"\n]*")/gm)) {
    for (const spec of statement[0].matchAll(/"([^"\n]*)"/g)) {
      const imported = spec[1];
      // `x/v2/...` belongs to the module `x/v2`, never to `x`
      const name = modules.find((m) => imported === m || (imported.startsWith(`${m}/`) && !/^v\d+(\/|$)/.test(imported.slice(m.length + 1))));
      if (!name) continue;
      const before = source.slice(0, statement.index! + spec.index! + 1).split('\n');
      const start = before[before.length - 1].length;
      out.push({ name, line: before.length - 1, start, end: start + imported.length });
    }
  }
  return out;
}

export const goImports: ImportSupport = {
  locate: locateImports,
  sourceExtensions: new Set(['.go']),
};
