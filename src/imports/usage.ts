import * as fs from 'fs';
import * as path from 'path';
import { DepUsage, UsageManifestInput } from '../types';
import { locateImports } from './locate';

export const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.vue', '.svelte', '.astro']);

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.vite',
  '.vscode',
  '.idea',
  '.gradle',
  'target',
  'vendor',
]);

const TEST_DIRS = new Set(['test', 'tests', '__tests__', '__mocks__', 'e2e', 'spec', 'specs']);
const CONFIG_DIRS = new Set(['.storybook']);
const TEST_FILE_RE = /(?:^|[._-])(?:test|spec)(?:\.d)?\.[^.]+$|\.setup(?:\.d)?\.[^.]+$|^setup[-_]?tests?(?:\.d)?\.[^.]+$/i;
const CONFIG_FILE_RE = /\.(?:config|conf)(?:\.d)?\.[^.]+$|^\.[^.]+rc\.[^.]+$|^(?:gulpfile|gruntfile)\.[^.]+$/i;

const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 1_000_000;

export interface UsageManifest {
  pkgFile: string;
  declared: ReadonlySet<string> | readonly string[];
}

export interface UsageSourceFile {
  file: string;
  text?: string;
  imports?: readonly string[];
}

function normKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * True when `relPath` (relative to the declaring package.json folder) is a test or tool-config file.
 * Application folders such as `src/config/` are treated as runtime code, not dev-only config files.
 */
export function isTestOrConfigFile(relPath: string): boolean {
  const clean = relPath.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
  const parts = clean.split('/').filter(Boolean);
  const base = parts.pop() ?? '';
  if (parts.some((d) => TEST_DIRS.has(d.toLowerCase()) || CONFIG_DIRS.has(d.toLowerCase()))) return true;
  return TEST_FILE_RE.test(base) || CONFIG_FILE_RE.test(base);
}

/** Concise tag shown in the sidebar and Needs attention list. */
export function formatUsageTag(files: number, devOnly: boolean): string {
  if (files <= 0) return 'not imported';
  if (devOnly) return 'dev-only';
  return `imported in ${files} file${files === 1 ? '' : 's'}`;
}

/** Hover text for a dependency's usage, keeping the file count visible for dev-only dependencies too. */
export function formatUsageHover(usage: DepUsage): string {
  if (usage.files <= 0) return 'not imported';
  if (usage.devOnly) return `dev-only (${usage.files} ${usage.files === 1 ? 'file' : 'files'})`;
  return usage.tag;
}

/**
 * Counts how many source files import each dependency of each manifest.
 * Each import resolves to the nearest declaring package.json above the importing file (monorepo-aware).
 */
export function countImportUsage(files: readonly UsageSourceFile[], manifests: readonly UsageManifest[], stopAt?: string): Record<string, Record<string, DepUsage>> {
  const stopKey = stopAt ? normKey(stopAt) : undefined;
  const byDir = new Map<
    string,
    {
      pkgFile: string;
      dirAbs: string;
      declared: Set<string>;
      counts: Map<string, { source: number; dev: number }>;
    }
  >();

  for (const m of manifests) {
    const dirAbs = path.dirname(path.resolve(m.pkgFile));
    const declared = m.declared instanceof Set ? new Set(m.declared) : new Set(m.declared);
    const counts = new Map<string, { source: number; dev: number }>();
    for (const name of declared) counts.set(name, { source: 0, dev: 0 });
    byDir.set(normKey(dirAbs), { pkgFile: m.pkgFile, dirAbs, declared, counts });
  }

  const seenFiles = new Set<string>();
  for (const f of files) {
    const fileAbs = path.resolve(f.file);
    const fileKey = normKey(fileAbs);
    if (seenFiles.has(fileKey)) continue;
    seenFiles.add(fileKey);

    const above: Array<NonNullable<ReturnType<typeof byDir.get>>> = [];
    for (let d = path.dirname(fileAbs); ; d = path.dirname(d)) {
      const m = byDir.get(normKey(d));
      if (m) above.push(m);
      if ((stopKey && normKey(d) === stopKey) || path.dirname(d) === d) break;
    }
    if (!above.length) continue;

    const imported = new Set(f.imports ?? locateImports(f.text ?? '').map((r) => r.name));
    for (const pkg of imported) {
      const owner = above.find((m) => m.declared.has(pkg));
      if (!owner) continue;
      const rel = path.relative(owner.dirAbs, fileAbs);
      const c = owner.counts.get(pkg)!;
      if (isTestOrConfigFile(rel)) c.dev++;
      else c.source++;
    }
  }

  const out: Record<string, Record<string, DepUsage>> = {};
  for (const m of byDir.values()) {
    const entryMap: Record<string, DepUsage> = {};
    for (const [name, c] of m.counts) {
      const total = c.source + c.dev;
      const devOnly = total > 0 && c.source === 0;
      entryMap[name] = { files: total, devOnly, tag: formatUsageTag(total, devOnly) };
    }
    out[m.pkgFile] = entryMap;
  }
  return out;
}

function shouldSkipDir(name: string): boolean {
  if (SKIP_DIRS.has(name)) return true;
  return name.startsWith('.') && name !== '.storybook' && name !== '.config';
}

async function collectSourceFiles(roots: readonly string[], maxFiles: number): Promise<string[]> {
  const found: string[] = [];
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();

  const walk = async (dir: string): Promise<void> => {
    if (found.length >= maxFiles) return;
    const dirKey = normKey(dir);
    if (seenDirs.has(dirKey)) return;
    seenDirs.add(dirKey);

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= maxFiles) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!shouldSkipDir(entry.name)) await walk(full);
      } else if (entry.isFile()) {
        if (!SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
        const k = normKey(full);
        if (seenFiles.has(k)) continue;
        seenFiles.add(k);
        found.push(full);
      }
    }
  };

  for (const root of roots) await walk(path.resolve(root));
  return found;
}

async function pool<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    }),
  );
}

/**
 * Walks `roots` for JS/TS/framework source files, overlays any unsaved buffer `overrides` (path -> text),
 * and counts imports per declared dependency of each manifest.
 */
export async function scanWorkspaceUsage(
  roots: readonly string[],
  manifests: readonly UsageManifestInput[],
  overrides?: ReadonlyMap<string, string>,
  opts: { maxFiles?: number; maxBytes?: number } = {},
): Promise<Record<string, Record<string, DepUsage>>> {
  if (!manifests.length) return {};
  const maxFiles = opts.maxFiles ?? MAX_FILES;
  const maxBytes = opts.maxBytes ?? MAX_FILE_BYTES;
  const searchRoots = roots.length ? roots : [...new Set(manifests.map((m) => path.dirname(path.resolve(m.pkgFile))))];

  const diskFiles = await collectSourceFiles(searchRoots, maxFiles);
  const byKey = new Map<string, UsageSourceFile>();

  if (overrides) {
    for (const [file, text] of overrides) {
      if (/[\\/]node_modules[\\/]/.test(file)) continue;
      if (!SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
      byKey.set(normKey(file), { file, text });
    }
  }

  const toRead = diskFiles.filter((file) => !byKey.has(normKey(file)));
  await pool(toRead, 32, async (file) => {
    try {
      const stat = await fs.promises.stat(file);
      if (stat.size > maxBytes) return;
      const text = await fs.promises.readFile(file, 'utf8');
      byKey.set(normKey(file), { file, text });
    } catch {
      /* file vanished or unreadable */
    }
  });

  return countImportUsage([...byKey.values()], manifests);
}
