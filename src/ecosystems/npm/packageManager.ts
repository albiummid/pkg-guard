import * as fs from 'fs';
import * as path from 'path';
import { PackageManager } from '../../types';
import { coversFolder } from './workspace';

const LOCKS: [string, PackageManager['name']][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

function make(name: PackageManager['name'], root?: string): PackageManager {
  return {
    name,
    root,
    installCmd: `${name} install`,
    overrideSection: name === 'yarn' ? 'resolutions' : name === 'pnpm' ? 'pnpm.overrides' : 'overrides',
  };
}

function lockIn(d: string): { pm: PackageManager; file: string } | null {
  for (const [file, name] of LOCKS) if (fs.existsSync(path.join(d, file))) return { pm: make(name, d), file: path.join(d, file) };
  return null;
}

/**
 * Lockfile next to package.json; then the `packageManager` field; then a lockfile in a parent folder that is the workspace root
 * of `dir` (see coversFolder); then npm. The field comes before parent folders, and a parent's lockfile only counts when that
 * folder covers `dir`, so a stray lockfile higher up (e.g. in the home directory) cannot override what the project declares or
 * become the target of a Pin. `stopAt` is the highest folder looked at (tests set it).
 */
export function detectPm(dir: string, pkg?: { packageManager?: string }, stopAt?: string): PackageManager {
  const own = lockIn(dir);
  if (own) return own.pm;
  const declared = /^(npm|yarn|pnpm|bun)@/.exec(pkg?.packageManager ?? '');
  if (declared) return make(declared[1] as PackageManager['name']);
  if (stopAt && path.resolve(dir) === path.resolve(stopAt)) return make('npm');
  let d = path.dirname(dir);
  for (;;) {
    const up = lockIn(d);
    if (up && coversFolder(d, up.file, dir)) return up.pm;
    const next = path.dirname(d);
    if (next === d || (stopAt && path.resolve(d) === path.resolve(stopAt))) break;
    d = next;
  }
  return make('npm');
}

/** Glob patterns of a folder's workspaces: `workspaces` in package.json and `packages` in pnpm-workspace.yaml. */
function workspaceGlobs(folder: string): string[] {
  const globs: string[] = [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
    const ws = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
    if (Array.isArray(ws)) globs.push(...ws.filter((g: unknown): g is string => typeof g === 'string'));
  } catch {
    /* no readable package.json */
  }
  try {
    let inPackages = false;
    for (const line of fs.readFileSync(path.join(folder, 'pnpm-workspace.yaml'), 'utf8').split(/\r?\n/)) {
      if (/^packages:\s*$/.test(line)) inPackages = true;
      else if (inPackages && /^\S/.test(line)) inPackages = false;
      else if (inPackages) {
        const m = /^\s*-\s*['"]?([^'"]+?)['"]?\s*$/.exec(line);
        if (m) globs.push(m[1]);
      }
    }
  } catch {
    /* no pnpm workspace file */
  }
  return globs;
}

/** Whether a workspace glob (`packages/*`, `apps/**`) matches a folder given relative to the workspace root (`/` separated). */
function globMatches(glob: string, rel: string): boolean {
  const g = glob.replace(/^\.\//, '').replace(/\/+$/, '');
  if (g.startsWith('!')) return false;
  const re = g
    .split('**')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'))
    .join('.*');
  return new RegExp(`^${re}$`).test(rel);
}

/**
 * The workspace root that covers `dir`: the nearest ancestor whose workspace globs match `dir`. A parent folder
 * with a lockfile or a `package.json` that does not list `dir` is not a root, so a stray file higher up is never read.
 * Returns undefined when `dir` is not a workspace member (or is the root itself).
 */
export function workspaceRootOf(dir: string, stopAt?: string): string | undefined {
  const start = path.resolve(dir);
  for (let d = path.dirname(start); ; d = path.dirname(d)) {
    const rel = path.relative(d, start).split(path.sep).join('/');
    if (rel && !rel.startsWith('..') && workspaceGlobs(d).some((g) => globMatches(g, rel))) return d;
    if (path.dirname(d) === d || (stopAt && path.resolve(d) === path.resolve(stopAt))) return undefined;
  }
}
