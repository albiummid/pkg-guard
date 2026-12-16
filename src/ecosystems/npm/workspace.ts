// Whether a folder higher up is the workspace root of a project, or only happens to sit above it (a stray lockfile in the home folder).
import * as fs from 'fs';
import * as path from 'path';

const readText = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch {
    return undefined;
  }
};

/** A workspace glob (`packages/*`, `apps/**`, `./tools/cli`) as a regular expression over a `/`-separated relative path. */
function globRe(pattern: string): RegExp {
  const p = pattern.trim().replace(/^\.\//, '').replace(/\/+$/, '');
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*' && p[i + 1] === '*') {
      // `**/` matches zero or more folders, a trailing `**` everything below
      if (p[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i++;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** True when `rel` is matched by the patterns and not excluded by a later `!pattern`. */
export function matchesWorkspaces(patterns: unknown[], rel: string): boolean {
  let hit = false;
  for (const raw of patterns) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const neg = raw.trim().startsWith('!');
    if (globRe(neg ? raw.trim().slice(1) : raw).test(rel)) hit = !neg;
  }
  return hit;
}

/** The `packages:` list of a pnpm-workspace.yaml (only the block-list form pnpm writes). */
function pnpmWorkspacePatterns(text: string): string[] {
  const out: string[] = [];
  let inPackages = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^packages\s*:/.test(line)) {
      inPackages = true;
      const inline = /^packages\s*:\s*\[(.*)\]\s*$/.exec(line);
      if (inline) {
        out.push(...inline[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')));
        inPackages = false;
      }
      continue;
    }
    if (!inPackages) continue;
    if (/^\S/.test(line)) break;
    const item = /^\s+-\s*(['"]?)(.*?)\1\s*(#.*)?$/.exec(line);
    if (item) out.push(item[2]);
  }
  return out;
}

/** The workspace patterns `root` declares: package.json `workspaces` (array or `{ packages }`) and pnpm-workspace.yaml. */
export function declaredPatterns(root: string): string[] {
  const out: string[] = [];
  const manifest = readText(path.join(root, 'package.json'));
  if (manifest) {
    try {
      const ws = JSON.parse(manifest)?.workspaces;
      const list = Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : [];
      out.push(...list.filter((x: unknown): x is string => typeof x === 'string'));
    } catch {
      /* not valid JSON: declares nothing */
    }
  }
  const pnpm = readText(path.join(root, 'pnpm-workspace.yaml'));
  if (pnpm) out.push(...pnpmWorkspacePatterns(pnpm));
  return out;
}

/** True when the lockfile has an entry of its own for the workspace member at `rel`. */
function lockListsMember(lockFile: string, rel: string): boolean {
  const name = path.basename(lockFile);
  if (name === 'bun.lockb') return false; // binary: only the declared workspaces tell
  const text = readText(lockFile);
  if (text === undefined) return false;
  const esc = rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (name === 'package-lock.json' || name === 'npm-shrinkwrap.json') {
    try {
      return JSON.parse(text)?.packages?.[rel] !== undefined;
    } catch {
      return false;
    }
  }
  if (name === 'pnpm-lock.yaml') {
    // a key of the top-level `importers:` map, two spaces in
    const m = /^importers:\s*$([\s\S]*?)(?=^\S|(?![\s\S]))/m.exec(text);
    return !!m && new RegExp(`^ {2}(['"]?)${esc}\\1:\\s*$`, 'm').test(m[1]);
  }
  if (name === 'yarn.lock') return new RegExp(`@workspace:${esc}(?=["\\s,:]|$)`, 'm').test(text); // berry; classic has no workspace entries
  if (name === 'bun.lock') return new RegExp(`"workspaces"\\s*:\\s*\\{[\\s\\S]*?"${esc}"\\s*:\\s*\\{`).test(text);
  return false;
}

/**
 * True when the folder `root` (an ancestor of `dir`, or `dir` itself) is the workspace root `dir` belongs to: it is `dir`, it declares
 * `dir` among its workspaces, or its lockfile `lockFile` has an entry for `dir`. A lockfile higher up that covers none of these
 * (e.g. `~/package-lock.json`) is not the project's.
 */
export function coversFolder(root: string, lockFile: string | undefined, dir: string): boolean {
  const rel = path.relative(root, dir).split(path.sep).join('/');
  if (rel === '') return true;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  if (matchesWorkspaces(declaredPatterns(root), rel)) return true;
  return !!lockFile && lockListsMember(lockFile, rel);
}
