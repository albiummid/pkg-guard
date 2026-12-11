// Reads a package.json project from disk: the package manager, the lockfile graph and what node_modules holds.
import * as fs from 'fs';
import * as path from 'path';
import { buildBunGraph, buildNpmGraph, buildYarnGraph } from './sources/lockfile';
import { buildPnpmGraph } from './sources/pnpmLock';
import { locateDeps } from './manifest/packageJson';
import { detectPm } from './manifest/packageManager';
import { LockKind, PackageManager } from '../../types';
import { ProjectState } from '../adapter';

/** Ranges that do not name a registry version, so nothing about them can be looked up. */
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

/** The nearest lockfile of any package manager. `kind` is null for the ones this tool cannot read. */
export async function findLock(dir: string, stopAt?: string): Promise<{ file: string; kind: LockKind | null; pm: PackageManager['name'] } | null> {
  for (let d = dir; ; d = path.dirname(d)) {
    for (const l of LOCKFILES) {
      if (await exists(path.join(d, l.file))) return { file: path.join(d, l.file), kind: l.readable, pm: l.pm };
    }
    if (lastFolder(d, stopAt)) return null;
  }
}

/** package.json of an installed package, resolved like node does (this folder's node_modules, then parents'). */
export function readInstalledPkg(dir: string, name: string): any | undefined {
  for (let d = dir; ; d = path.dirname(d)) {
    try {
      return JSON.parse(fs.readFileSync(path.join(d, 'node_modules', name, 'package.json'), 'utf8'));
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
      return JSON.parse(await fs.promises.readFile(path.join(d, 'node_modules', name, 'package.json'), 'utf8'))?.version;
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

export async function readProject(text: string, pkgFile: string, stopAt?: string): Promise<ProjectState> {
  const notes: string[] = [];
  const entries = locateDeps(text);
  const state: ProjectState = { entries, pm: detectPm(path.dirname(pkgFile), undefined, stopAt), notes, readable: false, graph: null, onDisk: new Map(), hasInstallFolder: false };
  let pkg: any;
  try {
    pkg = JSON.parse(text);
  } catch {
    notes.push('package.json is not valid JSON yet');
    return state;
  }
  state.readable = true;
  const dir = path.dirname(pkgFile);
  if (typeof pkg?.engines?.node === 'string') state.projectNode = pkg.engines.node;
  state.pm = detectPm(dir, pkg, stopAt);
  // A Pin goes to the workspace root manifest, so what that manifest declares decides whether a Pin is safe.
  if (state.pm.root) {
    const rootManifest = path.join(state.pm.root, 'package.json');
    if (path.resolve(rootManifest) !== path.resolve(pkgFile)) {
      try {
        const root = JSON.parse(await fs.promises.readFile(rootManifest, 'utf8'));
        state.rootDeclared = new Set([root.dependencies, root.devDependencies, root.optionalDependencies].flatMap((s) => Object.keys(s ?? {})));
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

  const lock = await findLock(dir, stopAt);
  if (lock && lock.pm !== state.pm.name) {
    notes.push(`${path.basename(lock.file)} belongs to ${lock.pm}, not ${state.pm.name}; it was ignored and transitive vulnerability checks are off`);
  } else if (lock && !lock.kind) {
    notes.push(`${path.basename(lock.file)} is not supported yet (it is a binary file; "bun install --save-text-lockfile" writes a bun.lock); transitive vulnerability checks are off`);
  } else if (lock) {
    state.lockDir = path.dirname(lock.file);
    try {
      const text = await fs.promises.readFile(lock.file, 'utf8');
      // a workspace member resolves its own entry (yarn berry, pnpm importer) or nested copies (npm) before the root's
      const rel = path.relative(path.dirname(lock.file), dir).split(path.sep).join('/');
      const member = rel.startsWith('..') ? '' : rel;
      state.graph =
        lock.kind === 'yarn' ? buildYarnGraph(text, rootDeps, member)
        : lock.kind === 'pnpm' ? buildPnpmGraph(text, rootDeps, member || '.')
        : lock.kind === 'bun' ? buildBunGraph(text, rootDeps)
        : buildNpmGraph(JSON.parse(text), rootDeps, member);
    } catch (e) {
      notes.push(`could not read lockfile: ${e}`);
    }
    if (!state.graph) notes.push('lockfile format not supported (package-lock v1? a pnpm-lock.yaml with no lockfileVersion? bun.lock?); transitive checks disabled');
  }
  state.hasInstallFolder = await hasNodeModules(dir, stopAt);
  // one read per dependency, all at once, instead of one blocking read after another
  const disks = await Promise.all(entries.map((e) => installedFromNodeModules(dir, e.name, stopAt)));
  for (const [i, e] of entries.entries()) if (disks[i]) state.onDisk.set(e.name, disks[i]!);
  return state;
}
