// Line-delimited JSON-RPC over stdio, used by the JetBrains plugin. One request per line: {"id":1,"method":"scan","params":{...}}.
// Replies are {"id":1,"result":...} or {"id":1,"error":"message"}. Anything else on stdout would corrupt the stream, so logs go to stderr.
import * as path from 'path';
import * as readline from 'readline';
import { NpmrcScope } from './sources/npmrc';
import { bumpTargets, newerVersions } from './versions/bump';
import { formatReport } from './analysis/compat';
import { generateUpgradeReport } from './analysis/report';
import { compatFor, fixEffect, pinsEffect, latestStable, rangeEdits, replaceAll } from './analysis/fixes';
import { buildFindings } from './analysis/findings';
import { addSorted, locateKeys, removeDependency } from './manifest/edit';
import { importFindings, importSizes } from './imports/findings';
import { clearOsvCache } from './sources/osv';
import { clearRegistryCache, fetchInfo } from './sources/registry';
import { changelogBetween, fetchMeta, npmUrl } from './sources/changelog';
import { scan } from './analysis/scan';
import { compare, isStable } from './versions/semver';
import { DepEntry, Fix, ManifestFindings, PinRequest, RangeUpdate, Settings, ScanResponse, CompatResponse, VersionsResponse, ChangelogResponse, RepoUrlResponse } from './types';

type Params = Record<string, any>;

/** Where a lookup reads .npmrc from: the manifest's folder when the host sends `pkgFile`, trusted only when the host says so. */
function scopeOf(p: Params): NpmrcScope {
  return { dir: typeof p.pkgFile === 'string' ? path.dirname(p.pkgFile) : undefined, trusted: p.trusted === true };
}

async function doScan(p: Params): Promise<ScanResponse> {
  const settings = p.settings as Settings;
  const result = await scan(p.text, p.pkgFile, settings);
  const info: Record<string, { latest?: string; versions: string[]; deprecated: Record<string, string> }> = {};
  const bumps: Record<string, ReturnType<typeof bumpTargets>> = {};
  /** stable versions newer than the installed one, newest first: hosts never compare versions themselves */
  const newer: Record<string, string[]> = {};
  for (const [name, i] of result.info) {
    // manifests are large and only needed server-side
    const versions = i.versions.filter(isStable).sort((a, b) => compare(b, a)).slice(0, 80);
    const installed = result.installed.get(name);
    const sizes: Record<string, number> = {};
    for (const v of versions) {
      const s = i.manifests[v]?.unpackedSize;
      if (s !== undefined) sizes[v] = s;
    }
    if (installed && i.manifests[installed]?.unpackedSize !== undefined) sizes[installed] = i.manifests[installed].unpackedSize!;
    info[name] = { latest: i.latest, versions, deprecated: i.deprecated, ...(Object.keys(sizes).length ? { sizes } : {}) };
    if (installed) {
      bumps[name] = bumpTargets(installed, i.versions);
      newer[name] = newerVersions(installed, i.versions).slice(0, 80);
    }
  }
  return {
    entries: result.entries,
    installed: Object.fromEntries(result.installed),
    findings: buildFindings(result, settings),
    info,
    bumps,
    newer,
    lock: result.lock,
    pm: result.pm,
    source: result.source,
    notes: result.notes,
  };
}

async function doUpgradeReport(p: Params) {
  const settings = p.settings as Settings;
  const result = await scan(p.text, p.pkgFile, settings);
  return generateUpgradeReport(p.text, p.pkgFile, result, buildFindings(result, settings), settings);
}

async function doCompat(p: Params): Promise<CompatResponse> {
  const info = await fetchInfo(p.name, p.registry, scopeOf(p));
  if (!info) throw new Error(`Could not read ${p.name} from the registry.`);
  const installed = new Map<string, string>(Object.entries(p.installed ?? {}));
  const report = await compatFor({ text: p.text, pkgFile: p.pkgFile, name: p.name, target: p.target, info, registry: p.registry, trusted: p.trusted, installed });
  return { ...report, text: formatReport(p.name, installed.get(p.name), p.target, report) };
}

async function doVersions(p: Params): Promise<VersionsResponse | null> {
  const info = await fetchInfo(p.name, p.registry, scopeOf(p));
  if (!info) return null;
  return { latest: latestStable(info), versions: info.versions.filter(isStable).sort((a, b) => compare(b, a)).slice(0, 80), deprecated: info.deprecated };
}

async function doChangelog(p: Params): Promise<ChangelogResponse> {
  const meta = await fetchMeta(p.name, p.registry, scopeOf(p));
  if (!meta?.repo) return { url: npmUrl(p.name) };
  const releases = meta.repo.host === 'github' ? `${meta.repo.url}/releases` : meta.repo.url;
  const res = await changelogBetween(p.name, meta.repo, p.from, p.to);
  return res ? { source: res.source, markdown: res.markdown, url: releases } : { url: releases };
}

async function doRepoUrl(p: Params): Promise<RepoUrlResponse> {
  const meta = await fetchMeta(p.name, p.registry, scopeOf(p));
  const url = meta?.repo ? (meta.repo.directory && meta.repo.host === 'github' ? `${meta.repo.url}/tree/HEAD/${meta.repo.directory}` : meta.repo.url) : meta?.homepage;
  return { url: url ?? null, npm: npmUrl(p.name) };
}

const methods: Record<string, (p: Params) => unknown | Promise<unknown>> = {
  ping: () => 'pong',
  scan: doScan,
  compat: doCompat,
  upgradeReport: doUpgradeReport,
  versions: doVersions,
  changelog: doChangelog,
  repoUrl: doRepoUrl,
  rangeEdits: (p) => rangeEdits(p.text, p.updates as RangeUpdate[]),
  addDependencyEdits: (p) => [replaceAll(p.text, addSorted(p.text, p.section, p.name, p.range))],
  removeDependencyEdits: (p) => [replaceAll(p.text, removeDependency(p.text, p.name))],
  scriptLocations: (p) => locateKeys(p.text, 'scripts'),
  fixEffect: (p) => fixEffect(p.text, p.entry as DepEntry, p.fix as Fix, p.pkgFile),
  pinsEffect: (p) => pinsEffect(p.text, p.pins as PinRequest[], p.pkgFile),
  importFindings: (p) => importFindings(p.text, p.manifests as ManifestFindings[]),
  importSizes: (p) => importSizes(p.text, p.manifests as ManifestFindings[]),
  clearCache: () => {
    clearOsvCache();
    clearRegistryCache();
    return true;
  },
};

export async function handle(line: string): Promise<string> {
  let id: unknown = null;
  try {
    const req = JSON.parse(line);
    id = req.id ?? null;
    const fn = methods[req.method];
    if (!fn) throw new Error(`unknown method: ${req.method}`);
    return JSON.stringify({ id, result: await fn(req.params ?? {}) });
  } catch (e) {
    return JSON.stringify({ id, error: e instanceof Error ? e.message : String(e) });
  }
}

if (require.main === module) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (line.trim()) void handle(line).then((out) => process.stdout.write(out + '\n'));
  });
  rl.on('close', () => process.exit(0));
}
