// The dependency tables of a Cargo.toml, with their positions, and the edits made to them.
import { rewriteRequirement } from './version';
import { locateToml, positionOf, TomlNode } from '../../tomlManifest';
import { DepEntry, RangeUpdate, Section, TextEdit } from '../../types';

/** A source other than a crates.io version: `path:`, `git:`, `registry:` or an unresolved `workspace:` one. */
export const isRegistryRange = (range: string): boolean => !/^(path|git|registry|workspace):/.test(range);

export const isCrateName = (name: string): boolean => /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(name);

/** The name a crate is imported by. */
export const identOf = (name: string): string => name.replace(/-/g, '_');

/** build-dependencies have no section of their own in the core; they take the third one. */
const SECTIONS: Record<string, Section> = {
  dependencies: 'dependencies',
  'dev-dependencies': 'devDependencies',
  dev_dependencies: 'devDependencies',
  'build-dependencies': 'optionalDependencies',
  build_dependencies: 'optionalDependencies',
};

export interface CargoDep extends DepEntry {
  /** the key the manifest declares it under, which differs from `name` for a renamed crate */
  alias: string;
  /** `workspace = true`: the requirement is written in the workspace root */
  inherited: boolean;
  /** the node of the table the dependency belongs to */
  table: 'workspace' | 'package';
}

interface Declared {
  alias: string;
  section: Section;
  table: 'workspace' | 'package';
  /** the node of the dependency itself: a string or inline table, or a `[dependencies.x]` header */
  own?: TomlNode;
  fields: Map<string, TomlNode>;
}

/** How many path segments name the dependency table a node is in, or 0 when it is in none. */
function tableDepth(path: string[]): number {
  if (Object.hasOwn(SECTIONS, path[0])) return 1;
  if (path[0] === 'workspace' && path[1] === 'dependencies') return 2;
  return path[0] === 'target' && Object.hasOwn(SECTIONS, path[2] ?? '') ? 3 : 0;
}

function declarations(text: string): Declared[] {
  const out = new Map<string, Declared>();
  for (const node of locateToml(text)) {
    const depth = tableDepth(node.path);
    if (!depth || node.path.length <= depth || node.path.length > depth + 2) continue;
    const key = JSON.stringify(node.path.slice(0, depth + 1));
    const d = out.get(key) ?? { alias: node.path[depth], section: SECTIONS[node.path[depth - 1]] ?? 'dependencies', table: node.path[0] === 'workspace' ? 'workspace' : 'package', fields: new Map() } as Declared;
    if (node.path.length === depth + 1) d.own = node;
    else d.fields.set(node.path[depth + 1], node);
    out.set(key, d);
  }
  return [...out.values()];
}

const str = (n: TomlNode | undefined): string | undefined => (typeof n?.value === 'string' ? n.value : undefined);

function entryOf(text: string, d: Declared): CargoDep | undefined {
  const simple = str(d.own);
  // a number, a boolean or an array is not a dependency
  if (simple === undefined && d.own && (typeof d.own.value !== 'object' || Array.isArray(d.own.value))) return undefined;
  const version = simple !== undefined ? d.own : d.fields.get('version');
  const inherited = d.fields.get('workspace')?.value === true;
  const path = str(d.fields.get('path'));
  const git = str(d.fields.get('git'));
  const registry = str(d.fields.get('registry'));
  const name = str(d.fields.get('package')) ?? d.alias;
  if (!isCrateName(name) || !isCrateName(d.alias)) return undefined;

  const range = path !== undefined ? `path:${path}` : git !== undefined ? `git:${git}` : registry !== undefined ? `registry:${registry}` : inherited ? 'workspace:*' : str(version);
  if (range === undefined) return undefined;

  // a dependency written in one piece sits on its own line; one spread over several sits on its version line
  const inline = !!d.own && (simple !== undefined || text[d.own.valueStart] === '{');
  const anchor = inline ? d.own! : (version ?? d.own ?? [...d.fields.values()][0]);
  const from = positionOf(text, anchor.keyStart);
  const newline = text.indexOf('\n', anchor.keyStart);
  const lineEnd = (newline < 0 ? text.length : newline) - (text[newline - 1] === '\r' ? 1 : 0);
  const end = from.col + Math.min(anchor.valueEnd, lineEnd) - anchor.keyStart;
  let versionStart = end;
  let versionEnd = end;
  const at = version && positionOf(text, version.valueStart);
  if (isRegistryRange(range) && version && at!.line === from.line) {
    versionStart = at!.col + 1;
    versionEnd = at!.col + (version.valueEnd - version.valueStart) - 1;
  }
  const importAs = identOf(d.alias);
  return { name, alias: d.alias, inherited, table: d.table, range, section: d.section, line: from.line, nameStart: from.col, end, versionStart, versionEnd, importPrefixes: [importAs] };
}

export function declaredDeps(text: string): CargoDep[] {
  return declarations(text).flatMap((d) => entryOf(text, d) ?? []).sort((a, b) => a.line - b.line || a.nameStart - b.nameStart);
}

/** The entries the core is given: without the fields only this adapter reads. */
export const toEntry = ({ alias: _alias, inherited: _inherited, table: _table, ...entry }: CargoDep): DepEntry => entry;

export const locateDeps = (text: string): DepEntry[] => declaredDeps(text).map(toEntry);

export function rangeEdits(text: string, updates: RangeUpdate[]): TextEdit[] {
  return declaredDeps(text).flatMap((e) => {
    const update = updates.find((u) => u.name === e.name && (!u.section || u.section === e.section));
    if (!update || e.versionStart === e.versionEnd) return [];
    return [{ startLine: e.line, startChar: e.versionStart, endLine: e.line, endChar: e.versionEnd, newText: rewriteRequirement(e.range, update.version) }];
  });
}

const TABLE_OF: Record<string, string> = { dependencies: 'dependencies', devDependencies: 'dev-dependencies', optionalDependencies: 'build-dependencies' };

export function addDependencyEdits(text: string, section: string, name: string, range: string): TextEdit[] {
  if (!isCrateName(name) || /["\\\r\n]/.test(range)) return [];
  const table = TABLE_OF[section] ?? 'dependencies';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  const line = `${name} = "${range}"`;
  const header = lines.findIndex((l) => l.replace(/#.*$/, '').trim() === `[${table}]`);
  if (header < 0) {
    const last = lines.length - 1;
    const lead = lines[last] === '' ? (last > 0 && lines[last - 1] !== '' ? eol : '') : `${eol}${eol}`;
    return [{ startLine: last, startChar: lines[last].length, endLine: last, endChar: lines[last].length, newText: `${lead}[${table}]${eol}${line}${eol}` }];
  }
  let after = header;
  for (let i = header + 1; i < lines.length && !/^\s*\[\[?[\w"'.-]/.test(lines[i]); i++) if (lines[i].trim() && !lines[i].trim().startsWith('#')) after = i;
  return [{ startLine: after, startChar: lines[after].length, endLine: after, endChar: lines[after].length, newText: `${eol}${line}` }];
}

export function removeDependencyEdits(text: string, name: string, section?: Section): TextEdit[] {
  const whole = (first: number, last: number): TextEdit => ({ startLine: first, startChar: 0, endLine: last + 1, endChar: 0, newText: '' });
  const lineOf = (offset: number) => positionOf(text, offset).line;
  return declarations(text).flatMap((d) => {
    const e = entryOf(text, d);
    if (!e || e.name !== name || (section && e.section !== section)) return [];
    const fields = [...d.fields.values()];
    // a `[dependencies.x]` table goes with its header and every key in it
    if (d.own && str(d.own) === undefined && text[d.own.valueStart] !== '{') {
      const last = Math.max(lineOf(d.own.keyStart), ...fields.map((f) => lineOf(f.valueEnd)));
      return [whole(lineOf(d.own.keyStart), last)];
    }
    // dotted keys are each on a line of their own
    return d.own ? [whole(lineOf(d.own.keyStart), lineOf(d.own.valueEnd))] : fields.map((f) => whole(lineOf(f.keyStart), lineOf(f.valueEnd)));
  });
}
