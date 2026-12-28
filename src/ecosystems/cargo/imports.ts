// Import warnings of Rust: the first segment of a `use` path, and `extern crate`, matched to a dependency by the name it is
// declared under (hyphens written as underscores).
import type { ImportSupport } from '../adapter';
import { DepEntry, ImportRef } from '../../types';

/** The code with comments and string and character literals blanked out, every other character at its place. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?(\*\/|$)|\/\/[^\n]*|r(#*)"[\s\S]*?"\2|"(?:\\[\s\S]|[^"\\])*"|'(?:\\.|[^'\\\n])'/g, (m) => m.replace(/[^\n]/g, ' '));
}

export function locateImports(text: string, declared: DepEntry[] = []): ImportRef[] {
  const crates = new Map(declared.flatMap((e) => (e.importPrefixes ?? []).map((ident) => [ident, e.name] as const)));
  if (!crates.size) return [];
  const source = code(text);
  const out: ImportRef[] = [];
  const add = (ident: string, offset: number) => {
    const name = crates.get(ident);
    if (!name) return;
    const before = source.slice(0, offset).split('\n');
    const start = before[before.length - 1].length;
    out.push({ name, line: before.length - 1, start, end: start + ident.length });
  };
  for (const m of source.matchAll(/\bextern\s+crate\s+(\w+)/g)) add(m[1], m.index! + m[0].length - m[1].length);
  for (const m of source.matchAll(/\buse\s+([^;]+);/g)) {
    const body = m[1];
    const at = m.index! + m[0].indexOf(body);
    if (!body.startsWith('{')) {
      const head = /^(?:::)?(\w+)/.exec(body);
      if (head) add(head[1], at + head[0].length - head[1].length);
      continue;
    }
    // `use {a::b, c};`: the first segment of each item of the outermost braces
    let depth = 0;
    for (const t of body.matchAll(/[{}]|(?<=[{,]\s*(?:::)?)\w+/g)) {
      if (t[0] === '{') depth++;
      else if (t[0] === '}') depth--;
      else if (depth === 1) add(t[0], at + t.index!);
    }
  }
  return out.sort((a, b) => a.line - b.line || a.start - b.start);
}

export const cargoImports: ImportSupport = {
  locate: locateImports,
  sourceExtensions: new Set(['.rs']),
};
