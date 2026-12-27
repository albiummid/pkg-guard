// What the Cargo adapter works out of a Cargo.toml, the workspace it belongs to and its Cargo.lock, before any network call.
import * as fs from 'fs';
import * as path from 'path';
import type { ResolvedProject, ScanOptions, SyncProblem } from '../adapter';
import { CargoDep, declaredDeps, isRegistryRange, toEntry } from './manifest';
import { floorVersion, order, satisfies } from './version';
import { parseToml } from '../../tomlManifest';
import { stripBom } from '../../text';
import { DepEntry, GNode, Graph, ScanResult, Settings } from '../../types';

const read = (file: string): string | undefined => {
  try {
    return stripBom(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

const toml = (text: string | undefined): any => {
  try {
    return text === undefined ? undefined : parseToml(text);
  } catch {
    return undefined;
  }
};

export interface Workspace {
  dir: string;
  text: string;
}

/** The manifest itself or the nearest one above it with a `[workspace]` table. */
export function workspaceOf(text: string, pkgFile: string, stopAt?: string): Workspace | undefined {
  let dir = path.dirname(pkgFile);
  if (toml(text)?.workspace) return { dir, text };
  while (dir !== stopAt && path.dirname(dir) !== dir) {
    dir = path.dirname(dir);
    const parent = read(path.join(dir, 'Cargo.toml'));
    if (parent !== undefined && toml(parent)?.workspace) return { dir, text: parent };
  }
  return undefined;
}

/** The declared dependencies, with what `workspace = true` inherits filled in from the workspace root. */
export function resolvedDeps(text: string, workspace: Workspace | undefined): CargoDep[] {
  const shared = workspace ? declaredDeps(workspace.text).filter((d) => d.table === 'workspace') : [];
  return declaredDeps(text).map((d) => {
    const from = d.inherited ? shared.find((s) => s.alias === d.alias) : undefined;
    if (!from) return d;
    // the renamed crate is named in the root too
    return { ...d, name: from.name, range: from.range };
  });
}

interface Locked {
  name: string;
  version: string;
  source?: string;
  dependencies: string[];
}

const fromCratesIo = (source: string | undefined) => !!source && /^(registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index|sparse\+https:\/\/index\.crates\.io\/)/.test(source);

/** The packages of a Cargo.lock; throws when the text is not one. */
export function readLock(text: string): Locked[] {
  const lock = parseToml(text) as any;
  if (!Array.isArray(lock.package)) throw new Error('it has no [[package]] entries');
  return lock.package
    .filter((p: any) => typeof p?.name === 'string' && typeof p?.version === 'string')
    .map((p: any) => ({ name: p.name, version: p.version, source: p.source, dependencies: Array.isArray(p.dependencies) ? p.dependencies : [] }));
}

const idOf = (p: Locked) => `${p.name}@${p.version.replace(/\+.*$/, '')}`;

/** A dependency of a locked package: `name`, `name version` or `name version (source)`. */
function dependency(spec: string, byName: Map<string, Locked[]>): Locked | undefined {
  const [name, version] = spec.split(' ');
  const all = byName.get(name) ?? [];
  return version ? all.find((p) => p.version === version) : all[0];
}

/**
 * The graph of the packages that come from crates.io. A path or git package is not one of them, so an edge through it goes
 * on to what it depends on.
 */
function buildGraph(lock: Locked[], byName: Map<string, Locked[]>): Map<string, GNode> {
  const published = (p: Locked, seen: Set<Locked>): string[] =>
    p.dependencies.flatMap((spec) => {
      const d = dependency(spec, byName);
      if (!d || seen.has(d)) return [];
      if (fromCratesIo(d.source)) return [idOf(d)];
      seen.add(d);
      return published(d, seen);
    });
  const nodes = new Map<string, GNode>();
  for (const p of lock) {
    if (!fromCratesIo(p.source)) continue;
    nodes.set(idOf(p), { id: idOf(p), name: p.name, version: p.version.replace(/\+.*$/, ''), deps: [...new Set(published(p, new Set([p])))] });
  }
  return nodes;
}

const count = (n: number) => `${n} ${n === 1 ? 'dependency' : 'dependencies'}`;

export async function resolveCargoProject(text: string, pkgFile: string, s: Settings, opts: ScanOptions): Promise<ResolvedProject> {
  const dir = path.dirname(pkgFile);
  const notes: string[] = [];
  const result: ScanResult = {
    ecosystem: 'crates.io', entries: [], installed: new Map(), hits: [], info: new Map(), lock: 'none',
    pm: { name: 'cargo', installCmd: 'cargo fetch', overrideSection: '', root: dir },
    source: 'none', notes,
  };
  const gap = (why: string) => (result.vulnGaps ??= []).push(why);
  const report = (why: string) => {
    notes.push(why);
    gap(why);
  };
  try {
    parseToml(stripBom(text));
  } catch {
    report('Cargo.toml is not valid TOML yet, so some of its dependencies may not have been checked');
  }

  const workspace = workspaceOf(stripBom(text), pkgFile, opts.stopAt);
  const deps = resolvedDeps(stripBom(text), workspace);
  result.entries = deps.map(toEntry);

  // the lockfile of a workspace member is the workspace's
  let lockDir: string | undefined;
  let lock: Locked[] | undefined;
  for (const candidate of [dir, workspace?.dir]) {
    if (!candidate) continue;
    const lockText = read(path.join(candidate, 'Cargo.lock'));
    if (lockText === undefined) continue;
    lockDir = candidate;
    try {
      lock = readLock(lockText);
    } catch (e) {
      notes.push(`Cargo.lock could not be read (${(e as Error).message}); transitive vulnerability checks are off`);
      if (s.checkTransitive) gap('Cargo.lock could not be read, so transitive dependencies were not checked for vulnerabilities');
    }
    break;
  }
  if (lockDir) result.pm.root = lockDir;

  const byName = new Map<string, Locked[]>();
  for (const p of lock ?? []) byName.set(p.name, [...(byName.get(p.name) ?? []), p]);
  const nodes = lock ? buildGraph(lock, byName) : new Map<string, GNode>();
  const g: Graph = { kind: lock ? 'cargo' : 'none', nodes, roots: new Map() };
  result.lock = g.kind;
  result.copies = new Map();
  for (const n of nodes.values()) result.copies.set(n.name, [...(result.copies.get(n.name) ?? []), n.version]);

  // which of several locked copies this manifest's package depends on
  const own = toml(stripBom(text))?.package?.name;
  const linked = new Set(
    (typeof own === 'string' ? byName.get(own)?.find((p) => !p.source)?.dependencies ?? [] : []).map((spec) => dependency(spec, byName)).filter(Boolean),
  );

  const from = (result.installedFrom = new Map());
  const floorRanges = new Map<string, string>();
  const elsewhere: string[] = [];
  const unknown: string[] = [];
  const twice: string[] = [];
  for (const d of deps) {
    if (/^(path|git|registry):/.test(d.range)) {
      elsewhere.push(d.name);
      continue;
    }
    const all = (byName.get(d.name) ?? []).filter((p) => fromCratesIo(p.source)).sort((a, b) => order.compare(b.version, a.version));
    const mine = all.filter((p) => linked.has(p));
    const fitting = (list: Locked[]) => list.find((p) => satisfies(p.version, d.range));
    // nothing satisfies the requirement: the lockfile is stale, and its copy is still the one that is built
    const locked = fitting(mine) ?? fitting(all) ?? mine[0] ?? all[0];
    const version = locked?.version.replace(/\+.*$/, '') ?? (isRegistryRange(d.range) ? (floorVersion(d.range) ?? undefined) : undefined);
    if (!version) {
      unknown.push(d.name);
      continue;
    }
    const known = result.installed.get(d.name);
    if (known !== undefined) {
      // results are kept by crate name, so a second version of the same crate (a renamed one) cannot be told apart
      if (!satisfies(known, d.range) && isRegistryRange(d.range)) twice.push(`${d.name} ${d.range}`);
      continue;
    }
    result.installed.set(d.name, version);
    from.set(d.name, locked ? 'lock' : 'floor');
    const id = `${d.name}@${version}`;
    if (!nodes.has(id)) nodes.set(id, { id, name: d.name, version, deps: [] });
    g.roots.set(d.name, id);
    if (!locked) floorRanges.set(d.name, d.range);
  }
  if (elsewhere.length) report(`${count(elsewhere.length)} from a path, git or another registry ${elsewhere.length === 1 ? 'is' : 'are'} not checked, nor what only they depend on: ${elsewhere.join(', ')}`);
  if (unknown.length) report(`no version is known for ${count(unknown.length)} (nothing locked, and no lowest version or workspace requirement): ${unknown.join(', ')}`);
  if (twice.length) report(`declared at a second version, which is not checked: ${twice.join(', ')}`);
  return { result, graph: g, floorRanges, lockDir: lock ? lockDir : undefined };
}

/** The lockfile no longer fits the requirement: `cargo fetch` resolves it again. Cargo keeps no installed copy per project. */
export function cargoOutOfSync(e: DepEntry, r: ScanResult): SyncProblem | undefined {
  const locked = r.installedFrom?.get(e.name) === 'lock' ? r.installed.get(e.name) : undefined;
  // a second declaration of the crate at another version is reported by a scan note instead
  if (!locked || !isRegistryRange(e.range) || satisfies(locked, e.range)) return undefined;
  if (r.entries.some((x) => x.name === e.name && x !== e && isRegistryRange(x.range) && satisfies(locked, x.range))) return undefined;
  return { message: `${e.name} is locked at ${locked}, which doesn't satisfy ${e.range}. Run ${r.pm.installCmd} to update Cargo.lock.`, inline: `⟳ ${locked} locked` };
}
