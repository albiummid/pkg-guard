import { stripBom } from '../../text';
import { detectIndent, lineOf, lineStarts, locateJsonDeps, membersOf, rewriteJson as rewrite, tokenize } from '../../jsonManifest';
import { DepEntry, Section } from '../../types';

const SECTIONS: Record<string, Section> = { dependencies: 'dependencies', devDependencies: 'devDependencies', optionalDependencies: 'optionalDependencies' };
const STRING_RE = /"(?:[^"\\]|\\.)*"/g;
export { stripBom };

export function countBraces(line: string): number {
  const bare = line.replace(STRING_RE, '""');
  let d = 0;
  for (const c of bare) {
    if (c === '{') d++;
    else if (c === '}') d--;
  }
  return d;
}

/** Locates the dependency entries of a package.json (see locateJsonDeps). */
export function locateDeps(source: string): DepEntry[] {
  return locateJsonDeps(source, SECTIONS);
}

export { detectIndent };

// ---------------------------------------------------------------------------------------------------------------- editing

/** Whitespace at the start of the line that holds `offset`. */
function indentAt(text: string, starts: number[], offset: number): string {
  const s = starts[lineOf(starts, offset)];
  return /^[ \t]*/.exec(text.slice(s))![0];
}

/** Text for a chain of nested objects ending in `{ name: range }`, indented below `base`. */
function nested(keys: string[], i: number, name: string, range: string, base: string, unit: string, eol: string): string {
  const inner = base + unit;
  if (i === keys.length) return `{${eol}${inner}${JSON.stringify(name)}: ${JSON.stringify(range)}${eol}${base}}`;
  return `{${eol}${inner}${JSON.stringify(keys[i])}: ${nested(keys, i + 1, name, range, inner, unit, eol)}${eol}${base}}`;
}

/** Edits the manifest in place, or returns null when its shape needs the caller to fall back to re-serialising. */
function editInPlace(text: string, keys: string[], name: string, range: string): string | null {
  const t = tokenize(text);
  if (t[0]?.kind !== '{') return null;
  const starts = lineStarts(text);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const unit = detectIndent(text);
  const value = JSON.stringify(range);

  /** Appends `member` to the object opened at token `open`, matching its layout. */
  const insert = (open: number, member: string): string | null => {
    const { list, close } = membersOf(text, t, open);
    if (close >= t.length) return null;
    if (!list.length) {
      const base = indentAt(text, starts, t[open].start);
      return text.slice(0, t[open].end) + eol + base + unit + member + eol + base + text.slice(t[close].start);
    }
    const last = list[list.length - 1];
    const lastEnd = t[last.endIdx - 1].end;
    const sameLine = lineOf(starts, t[open].start) === lineOf(starts, t[last.endIdx - 1].start);
    const sep = sameLine ? ', ' : `,${eol}${indentAt(text, starts, last.keyTok.start)}`;
    return text.slice(0, lastEnd) + sep + member + text.slice(lastEnd);
  };

  let open = 0;
  for (let k = 0; k < keys.length; k++) {
    const found = membersOf(text, t, open).list.find((m) => m.key === keys[k]);
    if (!found) {
      const base = indentAt(text, starts, t[open].start);
      const { list } = membersOf(text, t, open);
      const memberIndent = list.length ? indentAt(text, starts, list[list.length - 1].keyTok.start) : base + unit;
      return insert(open, `${JSON.stringify(keys[k])}: ${nested(keys, k + 1, name, range, memberIndent, unit, eol)}`);
    }
    if (t[found.valIdx]?.kind !== '{') return null;
    open = found.valIdx;
  }

  const existing = membersOf(text, t, open).list.find((m) => m.key === name);
  if (!existing) return insert(open, `${JSON.stringify(name)}: ${value}`);
  const val = t[existing.valIdx];
  if (val.kind === 'str') return text.slice(0, val.start) + value + text.slice(val.end);
  if (val.kind === '{') {
    // a nested npm override ({ ".": "1.0.0", "child": "2.0.0" }): the package's own version lives under "."
    const own = membersOf(text, t, existing.valIdx).list.find((m) => m.key === '.');
    if (!own) return insert(existing.valIdx, `".": ${value}`);
    const ov = t[own.valIdx];
    return ov.kind === 'str' ? text.slice(0, ov.start) + value + text.slice(ov.end) : null;
  }
  return null;
}

/**
 * Sets `section[name] = range` (section may be a dotted path such as "pnpm.overrides"), touching only the entry: the rest of the
 * file stays byte for byte, and an existing nested npm override keeps its children. Falls back to re-serialising for odd shapes.
 */
export function addToSection(source: string, section: string, name: string, range: string): string {
  // Works on, and returns, document text: no BOM. Editor documents do not contain the BOM (it is encoding metadata the editor writes
  // back on save), so a BOM in the output would be a stray character in the document.
  const text = stripBom(source);
  const obj = JSON.parse(text); // throws on invalid JSON: nothing is edited in a manifest that cannot be parsed
  const keys = section.split('.');
  const edited = editInPlace(text, keys, name, range);
  if (edited !== null) {
    try {
      JSON.parse(edited);
      return edited;
    } catch {
      /* fall through to the safe path */
    }
  }
  let target = obj;
  for (const k of keys) target = target[k] = target[k] ?? {};
  target[name] = range;
  return rewrite(text, obj);
}
