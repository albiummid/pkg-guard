import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DepUsage, ImportUsageResponse, UsageManifestInput } from '../../../types';
import { locateImports } from './locate';

export const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.vue', '.svelte', '.astro']);

const ALWAYS_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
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
]);

/** Build/output directories skipped only at a workspace or package root, never under `src/`. */
const ROOT_ONLY_SKIP_DIRS = new Set(['dist', 'build', 'out', 'target', 'vendor']);

const TEST_DIRS = new Set(['test', 'tests', '__tests__', '__mocks__', 'e2e']);
const TEST_FILE_RE = /\.(?:test|spec)(?:\.d)?\.[^.]+$/i;

const KNOWN_TOOL_CONFIG_BASES = new Set([
  'vite',
  'vitest',
  'jest',
  'eslint',
  'prettier',
  'stylelint',
  'commitlint',
  'webpack',
  'rollup',
  'rspack',
  'rolldown',
  'esbuild',
  'tsup',
  'tsdown',
  'unbuild',
  'babel',
  'swc',
  'tailwind',
  'tailwindcss',
  'postcss',
  'playwright',
  'cypress',
  'karma',
  'mocha',
  'ava',
  'biome',
  'oxlint',
  'knip',
  'drizzle',
  'prisma',
  'next',
  'nuxt',
  'svelte',
  'astro',
  'remix',
  'gatsby',
  'eleventy',
  'storybook',
  'ladle',
  'metro',
  'turbo',
  'nx',
  'lint-staged',
  'lintstaged',
  'husky',
  'release',
  'semantic-release',
  'typedoc',
  'docusaurus',
  'vitepress',
  'rspress',
  'ts-jest',
  'c8',
  'nyc',
]);

const KNOWN_RC_NAMES = new Set([
  '.eslintrc',
  '.prettierrc',
  '.babelrc',
  '.stylelintrc',
  '.commitlintrc',
  '.lintstagedrc',
  '.mocharc',
  '.nycrc',
  '.releaserc',
  '.postcssrc',
  '.swcrc',
]);

const ROOT_CONFIG_RE = /^([^.]+)\.(?:config|conf)\.[^.]+$/i;
const ROOT_RC_RE = /^(\.[^.]+)\.[^.]+$/i;
const ROOT_RUNNER_RE = /^(?:gulpfile|gruntfile|jest\.setup|vitest\.setup)\.[^.]+$/i;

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

export interface UsageCache {
  disk: Map<string, { mtimeMs: number; size: number; imports: readonly string[] }>;
  overrides: Map<string, { hash: string; imports: readonly string[] }>;
}

export function createUsageCache(): UsageCache {
  return { disk: new Map(), overrides: new Map() };
}

const defaultCache = createUsageCache();

export function clearUsageCache(): void {
  defaultCache.disk.clear();
  defaultCache.overrides.clear();
}

function normKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isDotDirSkipped(name: string): boolean {
  return name.startsWith('.') && name !== '.storybook' && name !== '.config';
}

function isKnownToolConfigFile(base: string): boolean {
  const cfg = ROOT_CONFIG_RE.exec(base);
  if (cfg) return KNOWN_TOOL_CONFIG_BASES.has(cfg[1].toLowerCase());
  const rc = ROOT_RC_RE.exec(base);
  if (rc && KNOWN_RC_NAMES.has(rc[1].toLowerCase())) return true;
  return ROOT_RUNNER_RE.test(base);
}

/**
 * True when `relPath` (relative to the declaring package.json folder) is a test file or a known tool-config file at a package root.
 * Arbitrary `*.config.*` / `*.setup.*` files (e.g. `src/app.config.ts`, `auth.config.ts`) and `api-spec.ts` return false.
 */
export function isTestOrConfigFile(relPath: string, atPackageRoot = true): boolean {
  const clean = relPath.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
  const parts = clean.split('/').filter(Boolean);
  const base = parts.pop() ?? '';
  if (parts.some((d) => TEST_DIRS.has(d.toLowerCase()))) return true;
  if (TEST_FILE_RE.test(base)) return true;
  if (parts.length === 1 && parts[0].toLowerCase() === '.storybook') return atPackageRoot;
  return parts.length === 0 && atPackageRoot && isKnownToolConfigFile(base);
}

/** Concise tag shown in the sidebar and Needs attention list. */
export function formatUsageTag(files: number, devOnly: boolean, unknown = false): string {
  if (unknown) return 'usage unknown';
  if (files <= 0) return 'not imported';
  if (devOnly) return 'dev-only';
  return `imported in ${files} file${files === 1 ? '' : 's'}`;
}

/** Hover text for a dependency's usage, keeping the file count visible for dev-only dependencies too. */
export function formatUsageHover(usage: DepUsage): string {
  if (usage.unknown) return 'usage unknown';
  if (usage.files <= 0) return 'not imported';
  if (usage.devOnly) return `dev-only (${usage.files} ${usage.files === 1 ? 'file' : 'files'})`;
  return usage.tag;
}

/**
 * Counts how many source files import each dependency of each manifest.
 * Each import resolves to the nearest declaring package.json above the importing file (monorepo-aware).
 */
export function countImportUsage(
  files: readonly UsageSourceFile[],
  manifests: readonly UsageManifest[],
  opts: { stopAt?: string; incomplete?: boolean } | string = {},
): Record<string, Record<string, DepUsage>> {
  const stopAt = typeof opts === 'string' ? opts : opts.stopAt;
  const incomplete = typeof opts === 'string' ? false : !!opts.incomplete;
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
    const fileDir = path.dirname(fileAbs);
    const fileDirKey = normKey(fileDir);
    const parentDirKey = normKey(path.dirname(fileDir));
    const fileAtSomePkgRoot = byDir.has(fileDirKey) || (path.basename(fileDir).toLowerCase() === '.storybook' && byDir.has(parentDirKey));

    for (const pkg of imported) {
      const owner = above.find((m) => m.declared.has(pkg));
      if (!owner) continue;
      const rel = path.relative(owner.dirAbs, fileAbs);
      const isDev = isTestOrConfigFile(rel, true) || (fileAtSomePkgRoot && isTestOrConfigFile(path.basename(fileAbs), true));
      const c = owner.counts.get(pkg)!;
      if (isDev) c.dev++;
      else c.source++;
    }
  }

  const out: Record<string, Record<string, DepUsage>> = {};
  for (const m of byDir.values()) {
    const entryMap: Record<string, DepUsage> = {};
    for (const [name, c] of m.counts) {
      const total = c.source + c.dev;
      const unknown = incomplete && c.source === 0;
      const devOnly = !unknown && total > 0 && c.source === 0;
      entryMap[name] = {
        files: total,
        devOnly,
        ...(unknown ? { unknown: true } : {}),
        tag: formatUsageTag(total, devOnly, unknown),
      };
    }
    out[m.pkgFile] = entryMap;
  }
  return out;
}

async function isPackageRootDir(dir: string, rootDirs: ReadonlySet<string>, manifestDirs: ReadonlySet<string>): Promise<boolean> {
  const k = normKey(dir);
  if (rootDirs.has(k) || manifestDirs.has(k)) return true;
  try {
    await fs.promises.access(path.join(dir, 'package.json'));
    return true;
  } catch {
    return false;
  }
}

function isPackageRootDirSync(dir: string, rootDirs: ReadonlySet<string>, manifestDirs: ReadonlySet<string>): boolean {
  const k = normKey(dir);
  if (rootDirs.has(k) || manifestDirs.has(k)) return true;
  try {
    return fs.existsSync(path.join(dir, 'package.json'));
  } catch {
    return false;
  }
}

function shouldSkipDirSync(dir: string, name: string, rootDirs: ReadonlySet<string>, manifestDirs: ReadonlySet<string>): boolean {
  if (ALWAYS_SKIP_DIRS.has(name) || isDotDirSkipped(name)) return true;
  return ROOT_ONLY_SKIP_DIRS.has(name) && isPackageRootDirSync(dir, rootDirs, manifestDirs);
}

/** True when `file` lies inside an ignored directory (respecting root-only build/dist/out/target/vendor rules). */
export function isIgnoredSourcePath(file: string, rootDirs: ReadonlySet<string>, manifestDirs: ReadonlySet<string>): boolean {
  let cur = path.dirname(path.resolve(file));
  for (;;) {
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    const name = path.basename(cur);
    if (shouldSkipDirSync(parent, name, rootDirs, manifestDirs)) return true;
    if (rootDirs.has(normKey(parent))) return false;
    cur = parent;
  }
}

async function collectSourceFiles(
  roots: readonly string[],
  rootDirs: ReadonlySet<string>,
  manifestDirs: ReadonlySet<string>,
  maxFiles: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const found: string[] = [];
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();
  let truncated = false;

  const walk = async (dir: string): Promise<void> => {
    if (truncated) return;
    const dirKey = normKey(dir);
    if (seenDirs.has(dirKey)) return;
    seenDirs.add(dirKey);

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const isRoot = await isPackageRootDir(dir, rootDirs, manifestDirs);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (ALWAYS_SKIP_DIRS.has(entry.name) || isDotDirSkipped(entry.name)) continue;
        if (ROOT_ONLY_SKIP_DIRS.has(entry.name) && isRoot) continue;
        await walk(full);
        if (truncated) return;
      } else if (entry.isFile()) {
        if (!SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
        const k = normKey(full);
        if (seenFiles.has(k)) continue;
        if (found.length >= maxFiles) {
          truncated = true;
          return;
        }
        seenFiles.add(k);
        found.push(full);
      }
    }
  };

  for (const root of roots) await walk(path.resolve(root));
  return { files: found, truncated };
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
 * Walks `roots` for JS/TS/framework source files (using an mtime/size and dirty-buffer hash cache so unchanged files are not re-read),
 * overlays any unsaved buffer `overrides` (applying the same directory ignore rules), and counts imports per declared dependency.
 */
export async function scanWorkspaceUsage(
  roots: readonly string[],
  manifests: readonly UsageManifestInput[],
  overrides?: ReadonlyMap<string, string>,
  opts: { maxFiles?: number; maxBytes?: number; cache?: UsageCache; onRead?: (file: string) => void } = {},
): Promise<ImportUsageResponse> {
  if (!manifests.length) return { usage: {} };
  const maxFiles = opts.maxFiles ?? MAX_FILES;
  const maxBytes = opts.maxBytes ?? MAX_FILE_BYTES;
  const cache = opts.cache ?? defaultCache;
  const manifestDirs = new Set(manifests.map((m) => normKey(path.dirname(path.resolve(m.pkgFile)))));
  const searchRoots = roots.length ? roots : [...new Set(manifests.map((m) => path.dirname(path.resolve(m.pkgFile))))];
  const rootDirs = new Set(searchRoots.map((r) => normKey(r)));

  const { files: diskFiles, truncated } = await collectSourceFiles(searchRoots, rootDirs, manifestDirs, maxFiles);
  let incomplete = truncated;
  const byKey = new Map<string, UsageSourceFile>();

  if (overrides) {
    for (const [file, text] of overrides) {
      if (!SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
      if (isIgnoredSourcePath(file, rootDirs, manifestDirs)) continue;
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        incomplete = true;
        continue;
      }
      const k = normKey(file);
      const hash = crypto.createHash('sha256').update(text).digest('hex');
      const hit = cache.overrides.get(k);
      if (hit && hit.hash === hash) {
        byKey.set(k, { file, imports: hit.imports });
      } else {
        const imports = [...new Set(locateImports(text).map((r) => r.name))];
        cache.overrides.set(k, { hash, imports });
        byKey.set(k, { file, imports });
      }
    }
  }

  const toRead = diskFiles.filter((file) => !byKey.has(normKey(file)));
  await pool(toRead, 32, async (file) => {
    try {
      const stat = await fs.promises.stat(file);
      if (stat.size > maxBytes) {
        incomplete = true;
        return;
      }
      const k = normKey(file);
      const hit = cache.disk.get(k);
      if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
        byKey.set(k, { file, imports: hit.imports });
        return;
      }
      opts.onRead?.(file);
      const text = await fs.promises.readFile(file, 'utf8');
      const imports = [...new Set(locateImports(text).map((r) => r.name))];
      cache.disk.set(k, { mtimeMs: stat.mtimeMs, size: stat.size, imports });
      byKey.set(k, { file, imports });
    } catch {
      incomplete = true;
    }
  });

  if (!truncated) {
    const activeKeys = new Set(diskFiles.map((f) => normKey(f)));
    for (const k of cache.disk.keys()) if (!activeKeys.has(k)) cache.disk.delete(k);
  }

  const usage = countImportUsage([...byKey.values()], manifests, { incomplete });
  return incomplete ? { usage, incomplete: true } : { usage };
}
