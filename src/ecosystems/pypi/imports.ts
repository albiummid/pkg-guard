// Import warnings of Python: `import` and `from ... import` statements, matched to distributions by the modules their installed
// metadata lists. With no metadata nothing is matched: an import name is not guessed from a project name.
import type { ImportSupport } from '../adapter';
import { DepEntry, ImportRef } from '../../types';

/** The code with comments and strings blanked out, every other character at its place. */
const code = (text: string): string =>
  text.replace(/("""|''')[\s\S]*?(\1|$)|#[^\n]*|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'/g, (m) => m.replace(/[^\r\n]/g, ' '));

export function locateImports(text: string, declared: DepEntry[] = []): ImportRef[] {
  const modules = new Map(declared.flatMap((e) => (e.importPrefixes ?? []).map((m) => [m, e.name] as const)));
  if (!modules.size) return [];
  const out: ImportRef[] = [];
  code(text).split('\n').forEach((line, i) => {
    const add = (module: string, start: number) => {
      const name = modules.get(module.split('.')[0]);
      if (name) out.push({ name, line: i, start, end: start + module.length });
    };
    const from = /^(\s*from\s+)([A-Za-z_][\w.]*)\s+import\b/.exec(line);
    if (from) return add(from[2], from[1].length);
    const plain = /^(\s*import\s+)([^;\r]+)/.exec(line);
    if (!plain) return;
    for (const part of plain[2].matchAll(/(?:^|,)\s*([A-Za-z_][\w.]*)/g)) add(part[1], plain[1].length + part.index! + part[0].indexOf(part[1]));
  });
  return out;
}

export const pypiImports: ImportSupport = {
  locate: locateImports,
  sourceExtensions: new Set(['.py']),
};
