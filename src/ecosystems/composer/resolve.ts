// What the Composer adapter works out of a composer.json, its composer.lock and vendor/, before any network call.
import * as fs from 'fs';
import * as path from 'path';
import type { ResolvedProject, ScanOptions } from '../adapter';
import { floorVersion } from './constraint';
import { buildGraph, isBranch, LockedPackage, readInstalled, readLock } from './lock';
import { isPackageName, locateDeps } from './manifest';
import { stripBom } from '../../text';
import { Graph } from '../../types/index';
import { ScanResult, Settings } from '../../types';


/** A Declared range that names published versions: not a branch, a branch alias or the version of the project itself. */
export const isRegistryRange = (range: string): boolean => !/(^|[\s|,])dev-|-dev\b|self\.version|\sas\s/i.test(range);

const read = (file: string): Promise<string | undefined> => fs.promises.readFile(file, 'utf8').then(stripBom, () => undefined);

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export async function resolveComposerProject(text: string, pkgFile: string, s: Settings, _opts: ScanOptions): Promise<ResolvedProject> {
  const dir = path.dirname(pkgFile);
  const notes: string[] = [];
  const entries = locateDeps(text);
  const result: ScanResult = {
    ecosystem: 'Packagist', entries, installed: new Map(), hits: [], info: new Map(), lock: 'none',
    pm: { name: 'composer', installCmd: 'composer install', updateCmd: 'composer update --with-dependencies', overrideSection: '', root: dir },
    source: 'none', notes,
  };
  const gap = (why: string) => (result.vulnGaps ??= []).push(why);
  const empty = (): Graph => ({ kind: 'none', nodes: new Map(), roots: new Map() });
  let manifest: any;
  try {
    manifest = JSON.parse(stripBom(text));
  } catch {
    notes.push('composer.json is not valid JSON yet');
    gap('composer.json is not valid JSON, so none of its dependencies were checked');
    return { result, graph: empty(), floorRanges: new Map(), unreadable: true };
  }

  // only packagist.org is asked: a package from another repository would be unknown there, or a different package of the same name
  const repositories = Object.values(manifest?.repositories ?? {}).filter((r: any) => r && typeof r === 'object' && typeof r.type === 'string');
  if (repositories.length) notes.push('composer.json names its own repositories; private and custom repositories are not supported for Composer yet, so packages are looked up on Packagist only.');

  const declared = ['require', 'require-dev'].flatMap((k) => Object.keys(manifest?.[k] ?? {})).filter(isPackageName).map((n) => n.toLowerCase());
  const located = new Set(entries.map((e) => e.name));
  const unlocated = declared.filter((n) => !located.has(n));
  if (unlocated.length) {
    notes.push(`${count(unlocated.length, 'dependency', 'dependencies')} could not be located on a line of composer.json and ${unlocated.length === 1 ? 'is' : 'are'} not checked: ${unlocated.join(', ')}`);
    gap(`${count(unlocated.length, 'dependency', 'dependencies')} could not be located on a line of composer.json, so not checked for vulnerabilities`);
  }

  let lock: Map<string, LockedPackage> | undefined;
  const lockText = await read(path.join(dir, 'composer.lock'));
  if (lockText !== undefined) {
    try {
      lock = readLock(lockText);
    } catch (e) {
      notes.push(`composer.lock could not be read (${(e as Error).message}); transitive vulnerability checks are off`);
      if (s.checkTransitive) gap('composer.lock could not be read, so transitive dependencies were not checked for vulnerabilities');
    }
  }
  let installed: ReturnType<typeof readInstalled> | undefined;
  const installedText = await read(path.join(dir, 'vendor', 'composer', 'installed.json'));
  if (installedText !== undefined) {
    try {
      installed = readInstalled(installedText);
    } catch {
      /* a half-written vendor folder says nothing about what is installed */
    }
  }

  const g: Graph = lock ? buildGraph(lock, entries.map((e) => e.name)) : empty();
  result.lock = g.kind;
  result.copies = new Map([...g.nodes.values()].map((n) => [n.name, [n.version]]));
  result.hasNodeModules = !!installed;
  const from = (result.installedFrom = new Map());
  const onDisk = (result.onDisk = new Map<string, string>());
  const floorRanges = new Map<string, string>();
  const replaced = new Set([...(lock?.values() ?? [])].flatMap((p) => p.replaces));
  const branches: string[] = [];
  const unknown: string[] = [];
  for (const e of entries) {
    const locked = lock?.get(e.name)?.version;
    const disk = installed?.versions.get(e.name);
    if (disk) onDisk.set(e.name, disk);
    const prefixes = lock?.get(e.name)?.namespaces;
    if (prefixes?.length) e.importPrefixes = prefixes;
    // provided by another package, which is checked in its own right
    if (!locked && !disk && replaced.has(e.name)) continue;
    const floor = isRegistryRange(e.range) ? (floorVersion(e.range) ?? undefined) : undefined;
    const version = locked || disk || floor;
    if (version && isBranch(version)) {
      branches.push(e.name);
      continue;
    }
    if (!version) {
      unknown.push(e.name);
      continue;
    }
    result.installed.set(e.name, version);
    from.set(e.name, locked ? 'lock' : disk ? 'node_modules' : 'floor');
    if (!g.roots.has(e.name)) {
      // not locked: a root of its own, so the vulnerability lookup still works
      const id = `${e.name}@${version}`;
      if (!disk) floorRanges.set(e.name, e.range);
      if (!g.nodes.has(id)) g.nodes.set(id, { id, name: e.name, version, deps: [] });
      g.roots.set(e.name, id);
    }
  }
  if (branches.length) {
    const why = `${count(branches.length, 'dependency follows', 'dependencies follow')} a branch, which has no version to check: ${branches.join(', ')}`;
    notes.push(why);
    gap(why);
  }
  if (unknown.length) {
    const why = `no version is known for ${count(unknown.length, 'dependency', 'dependencies')} (a branch or a constraint with no lowest version, and nothing locked): ${unknown.join(', ')}`;
    notes.push(why);
    gap(why);
  }
  return { result, graph: g, floorRanges, lockDir: lock ? dir : undefined };
}
