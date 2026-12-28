// pubspec.yaml: the dependencies it declares, where their constraints are written, and edits of them. A dependency from an SDK, a
// path, a git repository or another package server keeps that source in its `range` (`sdk: flutter`, `git:`), with nothing to edit.
import { rewriteRange } from './version';
import { child, mapOf, parseYaml, YamlNode } from './yaml';
import { stripBom } from '../../text';
import { DepEntry, RangeUpdate, Section, TextEdit } from '../../types';

export const SECTIONS: Record<string, Section> = { dependencies: 'dependencies', dev_dependencies: 'devDependencies' };

/** A package name; anything else must not reach a URL or a command. */
export const isPackageName = (name: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);

/** A Declared range that names versions on pub.dev. */
export const isRegistryRange = (range: string): boolean => !/^(sdk|path|git|hosted):/.test(range);

const PUB_HOSTS = /^https?:\/\/pub\.(dev|dartlang\.org)\/?$/;

function entryOf(node: YamlNode, section: Section): DepEntry {
  const at = (n: YamlNode, range: string, nameStart: number, editable = true): DepEntry => ({
    name: node.key, range, section, line: n.line, nameStart, end: n.end, versionStart: editable ? n.valueStart : n.end, versionEnd: editable ? n.valueEnd : n.end,
  });
  const flow = node.value.startsWith('{');
  if (!flow && !node.children.length) return at(node, node.value, node.keyStart);
  const map = mapOf(node);
  const other = (range: string) => at(node, range, node.keyStart, false);
  if ('sdk' in map) return other(`sdk: ${map.sdk}`);
  if ('path' in map) return other(`path: ${map.path}`);
  if ('git' in map) return other('git:');
  const hosted = child(node.children, 'hosted');
  const url = hosted ? (hosted.value || mapOf(hosted).url || '') : (map.hosted ?? '');
  if (url && !PUB_HOSTS.test(url) && /[:/]/.test(url)) return other(`hosted: ${url}`);
  // the constraint of the long hosted form is on its own line, and that is where the Findings go
  const version = child(node.children, 'version');
  if (version) return at(version, version.value, version.keyStart);
  return flow ? other(`hosted: ${map.version ?? ''}`) : at(node, '', node.keyStart);
}

export function locateDeps(text: string): DepEntry[] {
  return parseYaml(stripBom(text))
    .filter((s) => s.key in SECTIONS)
    .flatMap((s) => s.children.filter((n) => isPackageName(n.key)).map((n) => entryOf(n, SECTIONS[s.key])));
}

export function rangeEdits(text: string, updates: RangeUpdate[]): TextEdit[] {
  const lines = stripBom(text).split('\n');
  return locateDeps(text).flatMap((e) => {
    const u = updates.find((x) => x.name === e.name && (!x.section || x.section === e.section));
    if (!u || !isRegistryRange(e.range)) return [];
    let newText = /^\d[\w.+-]*$/.test(u.version) ? rewriteRange(e.range, u.version) : u.version;
    // YAML reads a leading ">" as a block scalar, and an empty value needs a space after the colon
    const before = lines[e.line][e.versionStart - 1];
    if (/^[<>]/.test(newText) && before !== '"' && before !== "'") newText = `"${newText}"`;
    if (before === ':') newText = ` ${newText}`;
    return [{ startLine: e.line, startChar: e.versionStart, endLine: e.line, endChar: e.versionEnd, newText }];
  });
}

const keyOf = (section: string): string => (section === 'devDependencies' || section === 'dev_dependencies' ? 'dev_dependencies' : section === 'dependency_overrides' ? section : 'dependencies');
const lineEnd = (lines: string[], i: number): number => lines[i].replace(/\r$/, '').length;
const lastLine = (n: YamlNode): number => (n.children.length ? lastLine(n.children[n.children.length - 1]) : n.line);
const quote = (range: string): string => (/^[<>*&!|]/.test(range) ? `"${range}"` : range);

/** Writes `name: range` into a section, replacing an entry of the name, and creating the section at the end when it is missing. */
export function setEdits(source: string, section: string, entries: { name: string; range: string }[]): TextEdit[] {
  const text = stripBom(source);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split('\n');
  const key = keyOf(section);
  const node = child(parseYaml(text), key);
  const edits: TextEdit[] = [];
  const added: string[] = [];
  const pad = ' '.repeat(node?.children[0]?.indent ?? 2);
  for (const { name, range } of entries) {
    const old = child(node?.children, name);
    if (old) {
      const last = lastLine(old);
      edits.push({ startLine: old.line, startChar: old.keyStart, endLine: last, endChar: lineEnd(lines, last), newText: `${name}: ${quote(range)}` });
    } else added.push(`${pad}${name}: ${quote(range)}`);
  }
  if (!added.length) return edits;
  if (node && !node.value) {
    const last = lastLine(node);
    edits.push({ startLine: last, startChar: lineEnd(lines, last), endLine: last, endChar: lineEnd(lines, last), newText: eol + added.join(eol) });
  } else if (node) {
    // `dependencies: {}`
    edits.push({ startLine: node.line, startChar: node.keyStart, endLine: node.line, endChar: lineEnd(lines, node.line), newText: `${key}:${eol}${added.join(eol)}` });
  } else {
    const line = lines.length - 1;
    const at = lineEnd(lines, line);
    edits.push({ startLine: line, startChar: at, endLine: line, endChar: at, newText: `${at ? eol : ''}${key}:${eol}${added.join(eol)}${eol}` });
  }
  return edits;
}

export const addDependencyEdits = (text: string, section: string, name: string, range: string): TextEdit[] => setEdits(text, section, [{ name, range }]);

export function removeDependencyEdits(text: string, name: string, section?: Section): TextEdit[] {
  return parseYaml(stripBom(text)).flatMap((s) => {
    if (!(s.key in SECTIONS) || (section && keyOf(section) !== s.key)) return [];
    const node = child(s.children, name);
    if (!node) return [];
    // the header goes with its only entry
    const from = s.children.length === 1 ? s : node;
    return [{ startLine: from.line, startChar: 0, endLine: lastLine(node) + 1, endChar: 0, newText: '' }];
  });
}
