// Position-exact reading and writing of JSON manifests (package.json, composer.json), shared by the adapters whose manifest is JSON.
import { stripBom } from './text';
import { DepEntry, Section } from './types';

// ---------------------------------------------------------------------------------------------------------------- tokens

export type Kind = '{' | '}' | '[' | ']' | ':' | ',' | 'str' | 'lit';
export interface Tok {
  kind: Kind;
  start: number;
  /** offset just past the token */
  end: number;
}

/** Splits JSON text into tokens with offsets. Tolerant: never throws, so a half-typed document still yields what it can. */
export function tokenize(text: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"' && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      const end = text[j] === '"' ? j + 1 : j;
      out.push({ kind: 'str', start: i, end });
      i = end;
    } else if ('{}[]:,'.includes(c)) {
      out.push({ kind: c as Kind, start: i, end: i + 1 });
      i++;
    } else if (/\s/.test(c)) {
      i++;
    } else {
      let j = i;
      while (j < text.length && !/[\s{}[\]:,"]/.test(text[j])) j++;
      out.push({ kind: 'lit', start: i, end: Math.max(j, i + 1) });
      i = Math.max(j, i + 1);
    }
  }
  return out;
}

/** Index just past the value that starts at token `i` (a whole object / array when it opens one). */
function skipValue(t: Tok[], i: number): number {
  if (i >= t.length) return i;
  if (t[i].kind !== '{' && t[i].kind !== '[') return i + 1;
  let depth = 0;
  for (; i < t.length; i++) {
    if (t[i].kind === '{' || t[i].kind === '[') depth++;
    else if (t[i].kind === '}' || t[i].kind === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return i;
}

const decode = (text: string, tok: Tok): string => {
  const raw = text.slice(tok.start, tok.end);
  try {
    return JSON.parse(raw);
  } catch {
    return raw.replace(/^"|"$/g, '');
  }
};

export interface Member {
  key: string;
  keyTok: Tok;
  /** token index of the value, and the index just past it */
  valIdx: number;
  endIdx: number;
}

/** Members of the object whose `{` is token `open`, and the index of its closing `}` (or the end of the tokens). */
export function membersOf(text: string, t: Tok[], open: number): { list: Member[]; close: number } {
  const list: Member[] = [];
  let i = open + 1;
  while (i < t.length && t[i].kind !== '}') {
    if (t[i].kind === 'str' && t[i + 1]?.kind === ':' && i + 2 < t.length) {
      const endIdx = skipValue(t, i + 2);
      list.push({ key: decode(text, t[i]), keyTok: t[i], valIdx: i + 2, endIdx });
      i = endIdx;
    } else {
      i++;
    }
  }
  return { list, close: i };
}

export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

export function lineOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ---------------------------------------------------------------------------------------------------------------- locating

/**
 * Locates the dependency entries (line / column) of a JSON manifest so positions stay exact. `sections` maps the manifest's
 * top-level keys to the Section of their entries; `accept` leaves names out. Works on the tokens, not on lines, so a compact
 * manifest or a one-line section is found too. An entry whose name and version are not on the same line cannot be described
 * by one line and column, and is skipped.
 */
export function locateJsonDeps(source: string, sections: Record<string, Section>, accept: (name: string) => boolean = () => true): DepEntry[] {
  const text = stripBom(source);
  const t = tokenize(text);
  if (t[0]?.kind !== '{') return [];
  const starts = lineStarts(text);
  const out: DepEntry[] = [];
  for (const top of membersOf(text, t, 0).list) {
    if (!Object.hasOwn(sections, top.key) || t[top.valIdx]?.kind !== '{') continue;
    for (const m of membersOf(text, t, top.valIdx).list) {
      const val = t[m.valIdx];
      if (val?.kind !== 'str' || !accept(m.key)) continue;
      const line = lineOf(starts, m.keyTok.start);
      if (lineOf(starts, val.start) !== line || val.end - val.start < 2 || text[val.end - 1] !== '"') continue;
      const col = (o: number) => o - starts[line];
      out.push({
        name: m.key,
        range: decode(text, val),
        section: sections[top.key],
        line,
        nameStart: col(m.keyTok.start),
        end: col(val.end),
        versionStart: col(val.start) + 1,
        versionEnd: col(val.end) - 1,
      });
    }
  }
  return out;
}

export function detectIndent(text: string): string {
  const m = /^([ \t]+)"/m.exec(text);
  return m ? m[1] : '  ';
}

/** `obj` as the text of the manifest `text` came from: its indentation, line endings and final newline. */
export function rewriteJson(text: string, obj: unknown): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let out = JSON.stringify(obj, null, detectIndent(text));
  if (eol === '\r\n') out = out.replace(/\n/g, '\r\n');
  if (/\r?\n$/.test(text)) out += eol;
  return out;
}
