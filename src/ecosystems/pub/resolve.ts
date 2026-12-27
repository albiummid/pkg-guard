// What the Pub adapter works out of a pubspec.yaml, its pubspec.lock and .dart_tool/, before any network call.
import * as fs from 'fs';
import * as path from 'path';
import type { ResolvedProject, ScanOptions, SyncProblem } from '../adapter';
import { LockedPackage, readEdges, readLock } from './lock';
import { isRegistryRange, locateDeps } from './manifest';
import { floorVersion, satisfies } from './version';
import { child, parseYaml } from './yaml';
import { stripBom } from '../../text';
import { Graph } from '../../types/index';
import { DepEntry, ScanResult, Settings } from '../../types';

const count = (n: number) => `${n} ${n === 1 ? 'dependency' : 'dependencies'}`;

export async function resolvePubProject(text: string, pkgFile: string, s: Settings, _opts: ScanOptions): Promise<ResolvedProject> {
  const dir = path.dirname(pkgFile);
  const notes: string[] = [];
  const entries = locateDeps(text);
  const flutter = entries.some((e) => e.name === 'flutter' && e.range.startsWith('sdk:'));
  const result: ScanResult = {
    ecosystem: 'Pub', entries, installed: new Map(), hits: [], info: new Map(), lock: 'none',
    pm: { name: 'pub', installCmd: flutter ? 'flutter pub get' : 'dart pub get', overrideSection: 'dependency_overrides', root: dir },
    source: 'none', notes,
  };
  const unchecked = (why: string) => {
    notes.push(why);
    (result.vulnGaps ??= []).push(why);
  };
  result.rootDeclared = new Set(child(parseYaml(stripBom(text)), 'dependency_overrides')?.children.map((c) => c.key));

  const elsewhere = entries.filter((e) => /^(path|git|hosted):/.test(e.range)).map((e) => e.name);
  if (elsewhere.length) unchecked(`${count(elsewhere.length)} from a path, a git repository or another package server ${elsewhere.length === 1 ? 'is' : 'are'} not checked: ${elsewhere.join(', ')}`);

  let lock: Map<string, LockedPackage> | undefined;
  const lockText = await fs.promises.readFile(path.join(dir, 'pubspec.lock'), 'utf8').then(stripBom, () => undefined);
  if (lockText !== undefined) {
    try {
      lock = readLock(lockText);
    } catch (e) {
      notes.push(`pubspec.lock could not be read (${(e as Error).message}); transitive vulnerability checks are off`);
      if (s.checkTransitive) (result.vulnGaps ??= []).push('pubspec.lock could not be read, so transitive dependencies were not checked for vulnerabilities');
    }
  }

  const graph: Graph = { kind: 'none', nodes: new Map(), roots: new Map() };
  const idOf = (p: LockedPackage) => `${p.name}@${p.version}`;
  if (lock) {
    graph.kind = 'pub';
    const edges = await readEdges(dir);
    const hosted = [...lock.values()].filter((p) => p.hosted);
    for (const p of hosted) {
      const deps = (edges?.get(p.name) ?? []).flatMap((n) => {
        const d = lock!.get(n);
        return d?.hosted && d !== p ? [idOf(d)] : [];
      });
      graph.nodes.set(idOf(p), { id: idOf(p), name: p.name, version: p.version, deps });
    }
    if (!edges && s.checkTransitive && hosted.some((p) => p.dependency === 'transitive')) {
      unchecked('pubspec.lock does not say which package needs which, and .dart_tool/ has no package graph, so transitive dependencies were not checked for vulnerabilities (run pub get)');
    }
  }
  result.lock = graph.kind;
  result.copies = new Map([...graph.nodes.values()].map((n) => [n.name, [n.version]]));
  result.hasNodeModules = !!lock;
  const from = (result.installedFrom = new Map());
  const floorRanges = new Map<string, string>();
  const unknown: string[] = [];
  for (const e of entries) {
    if (!isRegistryRange(e.range)) continue;
    const locked = lock?.get(e.name);
    // locked from somewhere else (a dependency_overrides path or git), so what is on pub.dev is not what is used
    if (locked && !locked.hosted) {
      unchecked(`${e.name} comes from a ${locked.source} source in pubspec.lock and is not checked`);
      continue;
    }
    const version = locked?.version ?? floorVersion(e.range) ?? undefined;
    if (!version) {
      unknown.push(e.name);
      continue;
    }
    result.installed.set(e.name, version);
    from.set(e.name, locked ? 'lock' : 'floor');
    const id = `${e.name}@${version}`;
    if (!locked) {
      floorRanges.set(e.name, e.range);
      graph.nodes.set(id, { id, name: e.name, version, deps: [] });
    }
    graph.roots.set(e.name, id);
  }
  if (unknown.length) unchecked(`no version is known for ${count(unknown.length)} (no lowest version in the constraint, and nothing locked): ${unknown.join(', ')}`);
  return { result, graph, floorRanges, lockDir: lock ? dir : undefined };
}

/** Why pubspec.lock is out of step with pubspec.yaml for a dependency. */
export function pubOutOfSync(e: DepEntry, r: ScanResult): SyncProblem | undefined {
  // an override replaces the constraint on purpose
  if (!r.hasNodeModules || !isRegistryRange(e.range) || !r.installed.has(e.name) || r.rootDeclared?.has(e.name)) return undefined;
  const locked = r.installedFrom?.get(e.name) === 'lock' ? r.installed.get(e.name) : undefined;
  if (locked && satisfies(locked, e.range)) return undefined;
  const why = locked ? `is locked at ${locked}, which doesn't satisfy ${e.range}` : 'is not in pubspec.lock';
  return { message: `${e.name} ${why}. Run ${r.pm.installCmd} to sync pubspec.lock with pubspec.yaml.`, inline: locked ? `⟳ ${locked} locked` : '⟳ not locked' };
}
