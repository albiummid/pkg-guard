// The manifests of a Python project: pyproject.toml (PEP 621, dependency groups, Poetry, uv), Pipfile and requirements files.
// Which one a text is, is told by its tables: a requirements file has none.
import { locateToml, positionOf, TomlNode } from '../../tomlManifest';
import { DepEntry, RangeUpdate, Section, TextEdit } from '../../types';
import { isProjectName, normalizeName } from './names';
import { isRange, rewriteRange as rewrite } from './specifier';

export type ManifestKind = 'pyproject' | 'pipfile' | 'requirements';

export interface Declared {
  entries: DepEntry[];
  /** Declared but not from a registry (a URL, a path, git), so not checked. */
  skipped: string[];
  /** Files a requirements file pulls in with -r or -c. */
  includes: string[];
  /** Entries with an environment marker: they may rightly be absent from this machine. */
  conditional: WeakSet<DepEntry>;
}

/** The range of a dependency whose source is not a registry. */
export const NOT_REGISTRY = 'not from a registry';

export function kindOf(text: string): ManifestKind {
  if (!/^[ \t]*\[\[?[ \t]*["']?[A-Za-z_][^\]\n]*\]\]?[ \t]*(#.*)?$/m.test(text)) return 'requirements';
  return /^[ \t]*\[\[?[ \t]*(packages|dev-packages|source|requires)\b/m.test(text) ? 'pipfile' : 'pyproject';
}

interface Spec {
  name: string;
  range: string;
  /** offsets of the specifier inside the requirement; equal when there is none */
  from: number;
  to: number;
  marker?: string;
  url?: boolean;
}

/** One PEP 508 requirement: `name[extras] specifier ; marker`, or `name @ url`. */
export function parseRequirement(text: string): Spec | null {
  const m = /^(\s*)([A-Za-z0-9][A-Za-z0-9._-]*)(\s*\[[^\]]*\])?/.exec(text);
  if (!m || !isProjectName(m[2])) return null;
  const head = m[0].length;
  const semi = text.indexOf(';', head);
  const marker = semi < 0 ? undefined : text.slice(semi + 1).trim();
  let rest = text.slice(head, semi < 0 ? undefined : semi);
  let from = head;
  if (rest.trimStart().startsWith('@')) return { name: normalizeName(m[2]), range: NOT_REGISTRY, from: head, to: head, marker, url: true };
  const paren = /^(\s*\(\s*)([^)]*?)(\s*\)\s*)$/.exec(rest);
  if (paren) {
    from += paren[1].length;
    rest = paren[2];
  } else {
    from += rest.length - rest.trimStart().length;
    rest = rest.trim();
  }
  if (rest && (!/^[<>=!~]/.test(rest) || !isRange(rest))) return null;
  return { name: normalizeName(m[2]), range: rest, from: rest ? from : head, to: rest ? from + rest.length : head, marker };
}

const lineStartOf = (text: string, offset: number) => text.lastIndexOf('\n', offset - 1) + 1;

function parseRequirements(text: string): Declared {
  const out: Declared = { entries: [], skipped: [], includes: [], conditional: new WeakSet() };
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  for (let i = 0; i < lines.length; i++) {
    const first = i;
    let logical = lines[i];
    while (/\\\s*$/.test(logical) && i + 1 < lines.length) logical = logical.replace(/\\\s*$/, ' ') + lines[++i];
    const body = lines[first].replace(/(^|\s)#.*$/, '').replace(/\\\s*$/, '');
    const trimmed = body.trim();
    if (!trimmed) continue;
    const include = /^(?:-r|-c|--requirement|--constraint)(?:\s+|=)?(\S+)/.exec(trimmed);
    if (include) {
      out.includes.push(include[1]);
      continue;
    }
    const editable = /^(?:-e|--editable)(?:\s+|=)?(\S+)/.exec(trimmed);
    if (editable || /^(\.{0,2}[\\/]|\.$|[a-z][a-z0-9+.-]*:\/\/|git\+)/i.test(trimmed)) {
      const target = editable?.[1] ?? trimmed.split(/\s/)[0];
      // `-e .` is the project itself
      if (target !== '.') out.skipped.push(target.replace(/\/\/[^/@]*@/, '//'));
      continue;
    }
    if (trimmed.startsWith('-')) continue;
    // per-requirement options (--hash) end the requirement
    const requirement = body.split(/\s--/)[0].trimEnd();
    const spec = parseRequirement(requirement);
    if (!spec) continue;
    if (spec.url) {
      out.skipped.push(spec.name);
      continue;
    }
    const hashed = /\s--hash[=\s]/.test(logical);
    const entry: DepEntry = {
      name: spec.name,
      range: spec.range,
      section: 'dependencies',
      line: first,
      nameStart: requirement.length - requirement.trimStart().length,
      end: Math.max(spec.to, requirement.length - (spec.marker === undefined ? 0 : requirement.length - requirement.indexOf(';'))),
      versionStart: spec.from,
      // a hash-pinned line cannot be edited: its hashes would no longer match
      versionEnd: hashed ? spec.from : spec.to,
    };
    if (spec.marker !== undefined) out.conditional.add(entry);
    out.entries.push(entry);
  }
  return out;
}

const PEP508_ARRAYS: [(p: string[]) => boolean, Section][] = [
  [(p) => p.length === 3 && p[0] === 'project' && p[1] === 'dependencies', 'dependencies'],
  [(p) => p.length === 4 && p[0] === 'project' && p[1] === 'optional-dependencies', 'optionalDependencies'],
  [(p) => p.length === 3 && p[0] === 'dependency-groups', 'devDependencies'],
  [(p) => p.length === 4 && p[0] === 'tool' && p[1] === 'uv' && p[2] === 'dev-dependencies', 'devDependencies'],
];

/** The tables whose keys are package names, and where the key sits in the path. */
function keyTable(path: string[], kind: ManifestKind): { section: Section; at: number } | undefined {
  if (kind === 'pipfile') {
    if (path[0] === 'packages' || path[0] === 'dev-packages') return { section: path[0] === 'packages' ? 'dependencies' : 'devDependencies', at: 1 };
    return undefined;
  }
  if (path[0] !== 'tool' || path[1] !== 'poetry') return undefined;
  if (path[2] === 'dependencies') return { section: 'dependencies', at: 3 };
  if (path[2] === 'dev-dependencies') return { section: 'devDependencies', at: 3 };
  if (path[2] === 'group' && path[4] === 'dependencies') return { section: path[3] === 'main' ? 'dependencies' : 'devDependencies', at: 5 };
  return undefined;
}

function parseTomlManifest(text: string, kind: ManifestKind): Declared {
  const out: Declared = { entries: [], skipped: [], includes: [], conditional: new WeakSet() };
  const nodes = locateToml(text);
  const byPath = new Map<string, TomlNode>(nodes.map((n) => [JSON.stringify(n.path), n]));
  /** an entry whose specifier is the inside of the string at `n`, between `from` and `to` of it */
  const add = (name: string, range: string, section: Section, key: number, n: TomlNode, from: number, to: number, conditional: boolean) => {
    const at = positionOf(text, n.valueStart);
    const column = (offset: number) => offset - lineStartOf(text, n.valueStart);
    const entry: DepEntry = { name, range, section, line: at.line, nameStart: column(key), end: column(n.valueEnd), versionStart: column(n.valueStart + 1 + from), versionEnd: column(n.valueStart + 1 + to) };
    if (conditional) out.conditional.add(entry);
    out.entries.push(entry);
  };

  for (const n of nodes) {
    if (kind === 'pyproject' && typeof n.value === 'string' && /^\d+$/.test(n.path[n.path.length - 1] ?? '')) {
      const found = PEP508_ARRAYS.find(([is]) => is(n.path));
      const spec = found && parseRequirement(n.value);
      if (!found || !spec) continue;
      if (spec.url) out.skipped.push(spec.name);
      else add(spec.name, spec.range, found[1], n.valueStart, n, spec.from, spec.to, spec.marker !== undefined);
      continue;
    }
    const table = keyTable(n.path, kind);
    if (!table) continue;
    // `name = ...`, or an item of `name = [ {...}, {...} ]`
    const isKey = n.path.length === table.at + 1;
    const isItem = n.path.length === table.at + 2 && /^\d+$/.test(n.path[table.at + 1]);
    if (!isKey && !isItem) continue;
    const written = n.path[table.at];
    if (!isProjectName(written) || (kind === 'pyproject' && written === 'python')) continue;
    const name = normalizeName(written);
    if (Array.isArray(n.value)) continue;
    if (typeof n.value === 'string') {
      add(name, n.value.trim(), table.section, n.keyStart, n, 0, n.valueEnd - n.valueStart - 2, false);
      continue;
    }
    if (!n.value || typeof n.value !== 'object') continue;
    const value = n.value as Record<string, unknown>;
    const version = byPath.get(JSON.stringify([...n.path, 'version']));
    if (['git', 'path', 'url', 'file'].some((k) => k in value)) out.skipped.push(name);
    else if (version && typeof version.value === 'string') {
      // in a `[...dependencies.name]` table the entry sits on the version line
      const key = positionOf(text, version.valueStart).line === positionOf(text, n.keyStart).line ? n.keyStart : version.keyStart;
      add(name, version.value.trim(), table.section, key, version, 0, version.valueEnd - version.valueStart - 2, 'markers' in value || 'platform' in value || 'python' in value);
    }
  }
  return out;
}

export function parseManifest(text: string): Declared {
  const kind = kindOf(text);
  return kind === 'requirements' ? parseRequirements(text) : parseTomlManifest(text, kind);
}

export const locateDeps = (text: string): DepEntry[] => parseManifest(text).entries;

const editable = (e: DepEntry) => !(e.range && e.versionStart === e.versionEnd);

export function rangeEdits(text: string, updates: RangeUpdate[]): TextEdit[] {
  const kind = kindOf(text);
  const entries = locateDeps(text);
  return updates.flatMap((u) => entries
    .filter((e) => e.name === normalizeName(u.name) && (!u.section || e.section === u.section) && editable(e))
    .map((e) => {
      const range = rewrite(e.range, u.version);
      // an empty string in a table (`name = ""`) is a range; an empty requirement gets a space before nothing
      return { startLine: e.line, startChar: e.versionStart, endLine: e.line, endChar: e.versionEnd, newText: !e.range && kind === 'requirements' ? range.trim() : range };
    }));
}

const eolOf = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n');

/** The range as this format writes it: hosts send npm's `^x`, which only Poetry reads. */
const written = (range: string, poetry: boolean) => (!poetry && range.startsWith('^') ? `>=${range.slice(1)}` : range);

const insertAt = (text: string, offset: number, newText: string): TextEdit[] => {
  const p = positionOf(text, offset);
  return [{ startLine: p.line, startChar: p.col, endLine: p.line, endChar: p.col, newText }];
};

export function addDependencyEdits(text: string, section: string, name: string, range: string): TextEdit[] {
  if (!isProjectName(name) || /["'\r\n;]/.test(range)) return [];
  if (locateDeps(text).some((e) => e.name === normalizeName(name))) return [];
  const kind = kindOf(text);
  const eol = eolOf(text);
  const dev = section === 'devDependencies';
  if (kind === 'requirements') {
    const lead = text && !text.endsWith('\n') ? eol : '';
    return insertAt(text, text.length, `${lead}${name}${written(range, false)}${eol}`);
  }
  const nodes = locateToml(text);
  const header = (path: string[]) => nodes.find((n) => n.path.join('\0') === path.join('\0'));
  const afterLine = (offset: number) => {
    const next = text.indexOf('\n', offset);
    return next < 0 ? text.length : next + 1;
  };
  const poetry = !!header(['tool', 'poetry', 'dependencies']) && !header(['project', 'dependencies']);
  const table = kind === 'pipfile' ? [dev ? 'dev-packages' : 'packages'] : poetry ? ['tool', 'poetry', ...(dev ? ['group', 'dev', 'dependencies'] : ['dependencies'])] : undefined;
  if (table) {
    const at = header(table);
    const line = `${name} = "${written(range, poetry)}"${eol}`;
    if (at) return insertAt(text, afterLine(at.keyEnd), line);
    return insertAt(text, text.length, `${text.endsWith('\n') ? '' : eol}${eol}[${table.join('.')}]${eol}${line}`);
  }
  const array = header(dev ? ['dependency-groups', 'dev'] : ['project', 'dependencies']);
  const item = `"${name}${written(range, false)}"`;
  if (array && Array.isArray(array.value)) {
    const items = nodes.filter((n) => n.path.length === array.path.length + 1 && array.path.every((p, i) => n.path[i] === p));
    const last = items[items.length - 1];
    if (!last) return insertAt(text, array.valueStart + 1, item);
    const multiline = positionOf(text, array.valueStart).line !== positionOf(text, last.valueStart).line;
    const indent = text.slice(lineStartOf(text, last.valueStart), last.valueStart);
    return insertAt(text, last.valueEnd, multiline ? `,${eol}${indent}${item}` : `, ${item}`);
  }
  const project = header(dev ? ['dependency-groups'] : ['project']);
  const line = `${dev ? 'dev' : 'dependencies'} = [${item}]${eol}`;
  if (project) return insertAt(text, afterLine(project.keyEnd), line);
  return insertAt(text, text.length, `${text.endsWith('\n') ? '' : eol}${eol}[${dev ? 'dependency-groups' : 'project'}]${eol}${line}`);
}

export function removeDependencyEdits(text: string, name: string, section?: Section): TextEdit[] {
  const lines = text.split('\n');
  const starts = [0];
  for (const l of lines) starts.push(starts[starts.length - 1] + l.length + 1);
  const wholeLines = (from: number, to: number): TextEdit => (to + 1 < lines.length
    ? { startLine: from, startChar: 0, endLine: to + 1, endChar: 0, newText: '' }
    : { startLine: from, startChar: 0, endLine: to, endChar: lines[to].length, newText: '' });
  const targets = locateDeps(text).filter((e) => e.name === normalizeName(name) && (!section || e.section === section));
  return targets.map((e) => {
    const line = lines[e.line].replace(/\r$/, '');
    if (kindOf(text) === 'requirements') {
      let last = e.line;
      while (/\\\s*$/.test(lines[last]) && last + 1 < lines.length) last++;
      return wholeLines(e.line, last);
    }
    const before = line.slice(0, e.nameStart);
    const after = line.slice(e.end);
    // the line holds nothing but this entry: a table key, or an array item on its own line
    const keyLine = /^\s*["']?[A-Za-z0-9._-]+["']?\s*=/.test(line) && !/^\s*[A-Za-z-]+\s*=\s*\[/.test(line);
    if (keyLine || (!before.trim() && /^\s*,?\s*(#.*)?$/.test(after))) return wholeLines(e.line, e.line);
    const comma = /^\s*,\s*/.exec(after);
    const from = comma ? e.nameStart : e.nameStart - (/,\s*$/.exec(before)?.[0].length ?? 0);
    return { startLine: e.line, startChar: from, endLine: e.line, endChar: e.end + (comma?.[0].length ?? 0), newText: '' };
  });
}
