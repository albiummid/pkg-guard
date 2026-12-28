// go.mod: its requirements with their text positions, the other directives a scan has to honour, and the edits of requirements.
// The reader is line based and never throws, so a half-typed file still gives what it can.
import { stripBom } from '../../text';
import { DepEntry, RangeUpdate, TextEdit } from '../../types';
import { isGoVersion, written } from './version';

export interface Token {
  text: string;
  start: number;
  end: number;
}

interface Line {
  tokens: Token[];
  comment: string;
}

export interface Requirement {
  path: string;
  version: string;
  indirect: boolean;
  line: number;
  name: Token;
  ver: Token;
  /** written inside a `require ( ... )` block */
  block: boolean;
}

export interface Replace {
  from: string;
  fromVersion?: string;
  to: string;
  /** absent for a folder on disk */
  toVersion?: string;
}

export interface Retraction {
  low: string;
  high: string;
  reason?: string;
}

export interface GoMod {
  module?: string;
  go?: string;
  /** the `// Deprecated:` notice of the module line */
  deprecated?: string;
  requires: Requirement[];
  replaces: Replace[];
  excludes: { path: string; version: string }[];
  retracts: Retraction[];
  /** lines of a require that could not be read, and a block that is never closed */
  problems: string[];
}

function readLine(raw: string): Line {
  const tokens: Token[] = [];
  const re = /\s+|\/\/.*|"(?:\\.|[^"\\])*"?|`[^`]*`?|=>|[()[\],]|(?:[^\s"`()[\],/]|\/(?!\/))+/g;
  let comment = '';
  for (const m of raw.matchAll(re)) {
    if (/^\s/.test(m[0])) continue;
    if (m[0].startsWith('//')) {
      comment = m[0].slice(2).trim();
      break;
    }
    const quoted = /^["`]/.test(m[0]);
    const text = quoted ? m[0].slice(1, /["`]$/.test(m[0].slice(1)) ? -1 : undefined) : m[0];
    tokens.push({ text, start: m.index!, end: m.index! + m[0].length });
  }
  return { tokens, comment };
}

export function parseGoMod(text: string): GoMod {
  const out: GoMod = { requires: [], replaces: [], excludes: [], retracts: [], problems: [] };
  let block: string | undefined;
  /** the comment lines right above the current one */
  let above: string[] = [];
  stripBom(text).split('\n').forEach((raw, line) => {
    const { tokens, comment } = readLine(raw.replace(/\r$/, ''));
    if (!tokens.length) {
      above = comment ? [...above, comment] : [];
      return;
    }
    let rest = tokens;
    let verb = block;
    if (block && rest[0].text === ')') {
      block = undefined;
    } else {
      if (!block) {
        verb = rest[0].text;
        rest = rest.slice(1);
        if (rest[0]?.text === '(') {
          if (rest[1]?.text !== ')') block = verb;
          rest = [];
        }
      }
      if (rest.length) directive(out, verb!, rest, comment, above, line, !!block);
    }
    above = [];
  });
  if (block) out.problems.push(`the ${block} block is not closed`);
  return out;
}

function directive(out: GoMod, verb: string, t: Token[], comment: string, above: string[], line: number, block: boolean): void {
  const words = t.map((x) => x.text);
  if (verb === 'module') {
    out.module = words[0];
    const notes = [...above, comment];
    const at = notes.findIndex((n) => n.startsWith('Deprecated:'));
    if (at >= 0) out.deprecated = notes.slice(at).join(' ').slice('Deprecated:'.length).trim();
  } else if (verb === 'go') {
    out.go = words[0];
  } else if (verb === 'require') {
    if (t.length === 2 && isGoVersion(words[1])) out.requires.push({ path: words[0], version: words[1], indirect: /^indirect\b/.test(comment), line, name: t[0], ver: t[1], block });
    else out.problems.push(`line ${line + 1} is not a requirement`);
  } else if (verb === 'replace') {
    const arrow = words.indexOf('=>');
    if (arrow > 0 && words[arrow + 1]) out.replaces.push({ from: words[0], fromVersion: arrow > 1 ? words[1] : undefined, to: words[arrow + 1], toVersion: words[arrow + 2] });
  } else if (verb === 'exclude' && words.length === 2) {
    out.excludes.push({ path: words[0], version: words[1] });
  } else if (verb === 'retract') {
    const range = words.filter((w) => w !== '[' && w !== ']' && w !== ',');
    const reason = comment || above.join(' ') || undefined;
    if (range[0] && isGoVersion(range[0])) out.retracts.push({ low: range[0], high: range[1] && isGoVersion(range[1]) ? range[1] : range[0], reason });
  }
}

const entryOf = (r: Requirement): DepEntry => ({
  name: r.path, range: r.version, section: 'dependencies', line: r.line,
  nameStart: r.name.start, end: r.ver.end, versionStart: r.ver.start, versionEnd: r.ver.end,
});

export const entriesOf = (mod: GoMod): DepEntry[] => mod.requires.map(entryOf);

export const locateDeps = (text: string): DepEntry[] => entriesOf(parseGoMod(text));

const replacing = (line: number, t: Token, newText: string): TextEdit => ({ startLine: line, startChar: t.start, endLine: line, endChar: t.end, newText });

export function rangeEdits(text: string, updates: RangeUpdate[]): TextEdit[] {
  return parseGoMod(text).requires.flatMap((r) => {
    const update = updates.find((u) => u.name === r.path);
    const next = update && written(r.path, update.version);
    return next && next !== r.version ? [replacing(r.line, r.ver, next)] : [];
  });
}

/** Adds a requirement to the last block that holds requirements of the same kind, else to any, else as a line of its own. */
export function addRequirement(text: string, name: string, version: string, indirect: boolean): TextEdit[] {
  const mod = parseGoMod(text);
  const found = mod.requires.find((r) => r.path === name);
  if (found) return rangeEdits(text, [{ name, version }]);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const spec = `${name} ${written(name, version)}${indirect ? ' // indirect' : ''}`;
  const blocks = mod.requires.filter((r) => r.block);
  const last = [...blocks].reverse().find((r) => r.indirect === indirect) ?? blocks.at(-1);
  const lines = text.split('\n');
  if (last) {
    const at = lines[last.line].replace(/\r$/, '').length;
    return [{ startLine: last.line, startChar: at, endLine: last.line, endChar: at, newText: `${eol}\t${spec}` }];
  }
  const end = lines.length - 1;
  const at = lines[end].length;
  return [{ startLine: end, startChar: at, endLine: end, endChar: at, newText: `${at ? eol : ''}require ${spec}${eol}` }];
}

export function removeRequirement(text: string, name: string): TextEdit[] {
  const mod = parseGoMod(text);
  const lines = text.split('\n');
  const gone = new Set(mod.requires.filter((r) => r.path === name).map((r) => r.line));
  // a block left empty goes with its last requirement
  for (const line of [...gone]) {
    let from = line - 1;
    while (from >= 0 && gone.has(from)) from--;
    let to = line + 1;
    while (gone.has(to)) to++;
    if (/^\s*require\s*\(\s*$/.test(lines[from] ?? '') && /^\s*\)\s*$/.test(lines[to] ?? '')) gone.add(from).add(to);
  }
  return [...gone].sort((a, b) => a - b).map((line) => ({ startLine: line, startChar: 0, endLine: line + 1, endChar: 0, newText: '' }));
}
