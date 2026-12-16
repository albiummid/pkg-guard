// What the npm adapter works out of a package.json, its lockfile and node_modules, before any network call (the first step of a scan).
import * as fs from 'fs';
import * as path from 'path';
import type { ResolvedProject, ScanOptions } from '../adapter';
import { buildBunGraph, buildNpmGraph, buildYarnGraph } from '../../sources/lockfile';
import { buildPnpmGraph } from '../../sources/pnpmLock';
import { locateDeps } from '../../manifest/packageJson';
import { detectPm } from '../../manifest/packageManager';
import { coversFolder } from '../../manifest/workspace';
import { baseVersion } from '../../versions/semver';
import { stripBom } from '../../text';
import { Graph, LockKind } from '../../types/index';
import { PackageManager, ScanResult, Settings } from '../../types';

/** A Declared range that is not a registry version: a workspace, file, link, git, URL, alias or catalog source. */
export const SKIP_RANGE = /^(workspace:|file:|link:|git|http|npm:|github:|portal:|patch:|catalog:)|\//;

/** Lockfile names in the order the package manager is detected (see detectPm), with the manager each belongs to. */
const LOCKFILES: { file: string; pm: PackageManager['name']; readable: LockKind | null }[] = [
  { file: 'pnpm-lock.yaml', pm: 'pnpm', readable: 'pnpm' },
  { file: 'yarn.lock', pm: 'yarn', readable: 'yarn' },
  { file: 'bun.lock', pm: 'bun', readable: 'bun' },
  { file: 'bun.lockb', pm: 'bun', readable: null },
  { file: 'package-lock.json', pm: 'npm', readable: 'npm' },
  { file: 'npm-shrinkwrap.json', pm: 'npm', readable: 'npm' },
];

const exists = (p: string): Promise<boolean> => fs.promises.access(p).then(() => true, () => false);

/** True at the last folder a parent walk looks at: the filesystem root, or `stopAt` when set (see ScanOptions). */
const lastFolder = (d: string, stopAt?: string): boolean => path.dirname(d) === d || (!!stopAt && path.resolve(d) === path.resolve(stopAt));

/**
 * The nearest lockfile of any package manager that belongs to `dir`: the one in `dir`, or one in a parent folder that is the
 * workspace root of `dir` (see coversFolder). `kind` is null for the ones this tool cannot read. Lockfiles in parent folders that
 * do not cover `dir` (e.g. `~/package-lock.json`) are skipped and, when `skipped` is given, added to it.
 */
export async function findLock(dir: string, stopAt?: string, skipped?: string[]): Promise<{ file: string; kind: LockKind | null; pm: PackageManager['name'] } | null> {
  for (let d = dir; ; d = path.dirname(d)) {
    for (const l of LOCKFILES) {
      const file = path.join(d, l.file);
      if (!(await exists(file))) continue;
      if (coversFolder(d, file, dir)) return { file, kind: l.readable, pm: l.pm };
      skipped?.push(file);
      break; // the folder's other lockfiles are not the project's either
    }
    if (lastFolder(d, stopAt)) return null;
  }
}

/** package.json of an installed package, resolved like node does (this folder's node_modules, then parents'). */
export function readInstalledPkg(dir: string, name: string): any | undefined {
  for (let d = dir; ; d = path.dirname(d)) {
    try {
      return JSON.parse(stripBom(fs.readFileSync(path.join(d, 'node_modules', name, 'package.json'), 'utf8')));
    } catch {
      /* keep walking up */
    }
    if (path.dirname(d) === d) return undefined;
  }
}

/** Same lookup as readInstalledPkg without blocking the host's thread; the scan reads one file per dependency. */
async function installedFromNodeModules(dir: string, name: string, stopAt?: string): Promise<string | undefined> {
  for (let d = dir; ; d = path.dirname(d)) {
    try {
      return JSON.parse(stripBom(await fs.promises.readFile(path.join(d, 'node_modules', name, 'package.json'), 'utf8')))?.version;
    } catch {
      /* keep walking up */
    }
    if (lastFolder(d, stopAt)) return undefined;
  }
}

async function hasNodeModules(dir: string, stopAt?: string): Promise<boolean> {
  for (let d = dir; ; d = path.dirname(d)) {
    if (await exists(path.join(d, 'node_modules'))) return true;
    if (lastFolder(d, stopAt)) return false;
  }
}

/** Resolves what is installed for each dependency: lockfile, then node_modules, then the Floor version of the Declared range. */
export async function resolveNpmProject(text: string, pkgFile: string, s: Settings, opts: ScanOptions): Promise<ResolvedProject> {
  const { stopAt } = opts;
  const notes: string[] = [];
  const entries = locateDeps(text);
  const result: ScanResult = { ecosystem: 'npm', entries, installed: new Map(), hits: [], info: new Map(), lock: 'none', pm: detectPm(path.dirname(pkgFile), undefined, stopAt), source: 'none', notes };
  const empty = (): Graph => ({ kind: 'none', nodes: new Map(), roots: new Map() });
  let pkg: any;
  try {
    pkg = JSON.parse(stripBom(text));
  } catch {
    notes.push('package.json is not valid JSON yet');
    (result.vulnGaps ??= []).push('package.json is not valid JSON, so none of its dependencies were checked');
    return { result, graph: empty(), floorRanges: new Map(), unreadable: true };
  }
  const dir = path.dirname(pkgFile);
  if (typeof pkg?.engines?.node === 'string') result.projectNode = pkg.engines.node;
  result.pm = detectPm(dir, pkg, stopAt);
  // A Pin goes to the workspace root manifest, so what that manifest declares decides whether a Pin is safe.
  if (result.pm.root) {
    const rootManifest = path.join(result.pm.root, 'package.json');
    if (path.resolve(rootManifest) !== path.resolve(pkgFile)) {
      try {
        const root = JSON.parse(stripBom(await fs.promises.readFile(rootManifest, 'utf8')));
        result.rootDeclared = new Set([root.dependencies, root.devDependencies, root.optionalDependencies].flatMap((s) => Object.keys(s ?? {})));
      } catch {
        /* no readable root manifest: nothing extra to protect */
      }
    }
  }
  const rootDeps: Record<string, string> = {
    ...pkg.optionalDependencies,
    ...pkg.devDependencies,
    ...pkg.dependencies,
  };

  // dependencies that exist in the manifest but could not be located on one line cannot get Findings
  const located = new Set(entries.map((e) => e.name));
  const unlocated = Object.keys(rootDeps).filter((n) => !located.has(n));
  if (unlocated.length) notes.push(`${unlocated.length} ${unlocated.length === 1 ? 'dependency' : 'dependencies'} could not be located on a line of package.json and ${unlocated.length === 1 ? 'is' : 'are'} not checked: ${unlocated.join(', ')}`);

  if (unlocated.length) (result.vulnGaps ??= []).push(`${unlocated.length} ${unlocated.length === 1 ? 'dependency' : 'dependencies'} could not be located on a line of package.json, so ${unlocated.length === 1 ? 'it was' : 'they were'} not checked for vulnerabilities`);

  // 1. resolve what is actually installed (lockfile > node_modules > range)
  let graph: Graph | null = null;
  const skippedLocks: string[] = [];
  const lock = await findLock(dir, stopAt, skippedLocks);
  for (const f of skippedLocks) notes.push(`${f} was ignored: that folder is not a workspace root this package belongs to`);
  if (lock && lock.pm !== result.pm.name) {
    if (s.checkTransitive) (result.vulnGaps ??= []).push(`${path.basename(lock.file)} belongs to ${lock.pm}, so transitive dependencies were not checked for vulnerabilities`);
    notes.push(`${path.basename(lock.file)} belongs to ${lock.pm}, not ${result.pm.name}; it was ignored and transitive vulnerability checks are off`);
  } else if (lock && !lock.kind) {
    if (s.checkTransitive) (result.vulnGaps ??= []).push(`${path.basename(lock.file)} is not supported, so transitive dependencies were not checked for vulnerabilities`);
    notes.push(`${path.basename(lock.file)} is not supported yet (it is a binary file; "bun install --save-text-lockfile" writes a bun.lock); transitive vulnerability checks are off`);
  } else if (lock) {
    try {
      const text = stripBom(await fs.promises.readFile(lock.file, 'utf8'));
      // a workspace member resolves its own entry (yarn berry, pnpm importer) or nested copies (npm) before the root's
      const rel = path.relative(path.dirname(lock.file), dir).split(path.sep).join('/');
      const member = rel.startsWith('..') ? '' : rel;
      graph =
        lock.kind === 'yarn' ? buildYarnGraph(text, rootDeps, member)
        : lock.kind === 'pnpm' ? buildPnpmGraph(text, rootDeps, member || '.')
        : lock.kind === 'bun' ? buildBunGraph(text, rootDeps, member)
        : buildNpmGraph(JSON.parse(text), rootDeps, member);
    } catch (e) {
      notes.push(`could not read lockfile: ${e}`);
    }
    if (!graph && s.checkTransitive) (result.vulnGaps ??= []).push('the lockfile could not be read or its format is not supported, so transitive dependencies were not checked for vulnerabilities');
    if (!graph) notes.push('lockfile format not supported (package-lock v1? a pnpm-lock.yaml with no lockfileVersion? bun.lock?); transitive checks disabled');
  }
  const g: Graph = graph ?? empty();
  result.lock = g.kind;
  result.copies = new Map();
  for (const n of g.nodes.values()) result.copies.set(n.name, [...(result.copies.get(n.name) ?? []), n.version]);
  const from = (result.installedFrom = new Map());
  const onDisk = (result.onDisk = new Map<string, string>());
  result.hasNodeModules = await hasNodeModules(dir, stopAt);
  // one read per dependency, all at once, instead of one blocking read after another
  const disks = await Promise.all(entries.map((e) => installedFromNodeModules(dir, e.name, stopAt)));
  /** Declared range of each dependency checked at its Floor version (nothing installed). */
  const floorRanges = new Map<string, string>();
  for (const [i, e] of entries.entries()) {
    const rid = g.roots.get(e.name);
    const locked = rid ? g.nodes.get(rid)?.version : undefined;
    const disk = disks[i];
    if (disk) onDisk.set(e.name, disk);
    const floor = SKIP_RANGE.test(e.range) ? undefined : baseVersion(e.range) ?? undefined;
    const v = locked || disk || floor;
    if (v) {
      result.installed.set(e.name, v);
      from.set(e.name, locked ? 'lock' : disk ? 'node_modules' : 'floor');
    }
    if (!rid && v) {
      // no lockfile: synthesize a root node so the vulnerability lookup still works
      const id = `${e.name}@${v}`;
      if (!disk) floorRanges.set(e.name, e.range);
      // never replace a lockfile node that already has this id: its deps are the transitive graph
      if (!g.nodes.has(id)) g.nodes.set(id, { id, name: e.name, version: v, deps: [] });
      g.roots.set(e.name, id);
    }
  }

  const unknown = entries.filter((e) => !result.installed.has(e.name) && !SKIP_RANGE.test(e.range)).map((e) => e.name);
  if (unknown.length) notes.push(`no version is known for ${unknown.length} ${unknown.length === 1 ? 'dependency' : 'dependencies'} (a tag, a union or another range with no lowest version, and nothing installed), so ${unknown.length === 1 ? 'it was' : 'they were'} not checked: ${unknown.join(', ')}`);

  if (unknown.length) (result.vulnGaps ??= []).push(`no version is known for ${unknown.length} ${unknown.length === 1 ? 'dependency' : 'dependencies'} (${unknown.join(', ')}), so ${unknown.length === 1 ? 'it was' : 'they were'} not checked for vulnerabilities`);

  return { result, graph: g, floorRanges, lockDir: lock ? path.dirname(lock.file) : undefined };
}
