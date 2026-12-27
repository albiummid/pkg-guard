// Import warnings of PHP: the `use` statements of a file, matched to packages by the namespace prefixes composer.lock records.
import type { ImportSupport } from '../adapter';
import { DepEntry, ImportRef } from '../../types';

/** The code with comments and string literals blanked out, every other character at its place. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?(\*\/|$)|(\/\/|#(?!\[))[^\n]*|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"/g, (m) => m.replace(/[^\n]/g, ' '));
}

export function locateImports(text: string, declared: DepEntry[] = []): ImportRef[] {
  const prefixes = declared.flatMap((e) => (e.importPrefixes ?? []).map((prefix) => ({ prefix, name: e.name }))).sort((a, b) => b.prefix.length - a.prefix.length);
  if (!prefixes.length) return [];
  const source = code(text);
  const out: ImportRef[] = [];
  const add = (namespace: string, offset: number) => {
    const full = namespace.replace(/^\\/, '');
    const found = prefixes.find((p) => full.startsWith(p.prefix));
    if (!found) return;
    const before = source.slice(0, offset).split('\n');
    const start = before[before.length - 1].length;
    out.push({ name: found.name, line: before.length - 1, start, end: start + namespace.length });
  };
  for (const m of source.matchAll(/(?<=(?:^|[;{}]|<\?php)\s*)use\s+(?:(?:function|const)\s+)?([^;(]+);/g)) {
    const body = m[1];
    const at = m.index! + m[0].indexOf(body);
    const group = /^(\\?[\w\\]+\\)\{/.exec(body);
    if (group) {
      // `use A\B\{C, D as E};`: each name is read with the shared start, and marked where the shared start is written
      const names = body.slice(group[0].length).split(/[,}]/).map((n) => n.trim().split(/\s+/)[0]).filter(Boolean);
      const first = names.map((n) => group[1] + n).find((n) => prefixes.some((p) => n.replace(/^\\/, '').startsWith(p.prefix)));
      if (first) add(group[1], at);
      if (first && !prefixes.some((p) => group[1].replace(/^\\/, '').startsWith(p.prefix))) add(first, at);
      continue;
    }
    for (const part of body.matchAll(/(?:^|,)\s*(\\?[\w\\]+)/g)) add(part[1], at + part.index! + part[0].indexOf(part[1]));
  }
  return out;
}

export const composerImports: ImportSupport = {
  locate: locateImports,
  sourceExtensions: new Set(['.php']),
};
