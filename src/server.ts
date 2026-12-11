// Line-delimited JSON-RPC over stdio, used by the JetBrains plugin. One request per line: {"id":1,"method":"scan","params":{...}}.
// Replies are {"id":1,"result":...} or {"id":1,"error":"message"}. Anything else on stdout would corrupt the stream, so logs go to stderr.
// Each request goes to the Ecosystem adapter of its manifest (`pkgFile`); a request without one means npm.
import * as path from 'path';
import * as readline from 'readline';
import { clearCaches } from './core/caches';
import { formatCompatCheck } from './core/compatText';
import { generateUpgradeReport } from './core/report';
import { buildFindings } from './core/findings';
import { importFindings } from './core/imports';
import { scan } from './core/scan';
import { ecosystemFor } from './ecosystems';
import { RegistryScope } from './ecosystems/adapter';
import { BumpTargets, DepEntry, Fix, ManifestFindings, PinRequest, RangeUpdate, Settings, ScanResponse, CompatResponse, VersionsResponse, ChangelogResponse, RepoUrlResponse } from './types';

type Params = Record<string, any>;

/** The Ecosystem adapter of the request's manifest (`pkgFile`); npm when the request names none. */
const adapterOf = (p: Params) => ecosystemFor(p.pkgFile);

/** Where a lookup reads registry settings from: the manifest's folder when the host sends `pkgFile`, trusted only when the host says so. */
function scopeOf(p: Params): RegistryScope {
  return { registry: p.registry, dir: typeof p.pkgFile === 'string' ? path.dirname(p.pkgFile) : undefined, trusted: p.trusted === true };
}

async function doScan(p: Params): Promise<ScanResponse> {
  const settings = p.settings as Settings;
  const result = await scan(p.text, p.pkgFile, settings);
  const eco = adapterOf(p);
  const v = eco.versions;
  const info: Record<string, { latest?: string; versions: string[]; deprecated: Record<string, string> }> = {};
  const bumps: Record<string, BumpTargets> = {};
  /** stable versions newer than the installed one, newest first: hosts never compare versions themselves */
  const newer: Record<string, string[]> = {};
  for (const [name, i] of result.info) {
    // manifests are large and only needed server-side
    info[name] = { latest: i.latest, versions: i.versions.filter(v.isStable).sort((a, b) => v.compare(b, a)).slice(0, 80), deprecated: i.deprecated };
    const installed = result.installed.get(name);
    if (installed) {
      bumps[name] = v.bumpTargets(installed, i.versions);
      newer[name] = v.newerVersions(installed, i.versions).slice(0, 80);
    }
  }
  return {
    ecosystem: result.ecosystem,
    entries: result.entries,
    installed: Object.fromEntries(result.installed),
    findings: buildFindings(result, settings, eco),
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
  const e = adapterOf(p);
  const info = await e.fetchInfo(p.name, scopeOf(p));
  if (!info) throw new Error(`Could not read ${p.name} from the registry.`);
  const installed = new Map<string, string>(Object.entries(p.installed ?? {}));
  const report = await e.compat({ text: p.text, pkgFile: p.pkgFile, name: p.name, target: p.target, info, registry: p.registry, trusted: p.trusted, installed });
  return { ...report, text: formatCompatCheck(p.name, installed.get(p.name), p.target, report) };
}

async function doVersions(p: Params): Promise<VersionsResponse | null> {
  const e = adapterOf(p);
  const v = e.versions;
  const info = await e.fetchInfo(p.name, scopeOf(p));
  if (!info) return null;
  return { latest: v.latestStable(info), versions: info.versions.filter(v.isStable).sort((a, b) => v.compare(b, a)).slice(0, 80), deprecated: info.deprecated };
}

async function doChangelog(p: Params): Promise<ChangelogResponse> {
  const e = adapterOf(p);
  const meta = await e.fetchMeta(p.name, scopeOf(p));
  if (!meta?.repo) return { url: e.packageUrl(p.name) };
  const releases = meta.repo.host === 'github' ? `${meta.repo.url}/releases` : meta.repo.url;
  const res = await e.changelogBetween(p.name, meta.repo, p.from, p.to);
  return res ? { source: res.source, markdown: res.markdown, url: releases } : { url: releases };
}

async function doRepoUrl(p: Params): Promise<RepoUrlResponse> {
  const e = adapterOf(p);
  const meta = await e.fetchMeta(p.name, scopeOf(p));
  const url = meta?.repo ? (meta.repo.directory && meta.repo.host === 'github' ? `${meta.repo.url}/tree/HEAD/${meta.repo.directory}` : meta.repo.url) : meta?.homepage;
  return { url: url ?? null, npm: e.packageUrl(p.name) };
}

const methods: Record<string, (p: Params) => unknown | Promise<unknown>> = {
  ping: () => 'pong',
  scan: doScan,
  compat: doCompat,
  upgradeReport: doUpgradeReport,
  versions: doVersions,
  changelog: doChangelog,
  repoUrl: doRepoUrl,
  rangeEdits: (p) => adapterOf(p).rangeEdits(p.text, p.updates as RangeUpdate[]),
  addDependencyEdits: (p) => adapterOf(p).addDependency(p.text, p.section, p.name, p.range),
  removeDependencyEdits: (p) => adapterOf(p).removeDependency(p.text, p.name),
  scriptLocations: (p) => adapterOf(p).scriptLocations?.(p.text) ?? [],
  fixEffect: (p) => adapterOf(p).fixEffect(p.text, p.entry as DepEntry, p.fix as Fix, p.pkgFile),
  pinsEffect: (p) => {
    const eco = adapterOf(p);
    if (!eco.pin) throw new Error(`${eco.id} has no Pin`);
    return eco.pin.effect(p.text, p.pins as PinRequest[], p.pkgFile);
  },
  importFindings: (p) => importFindings(p.text, p.manifests as ManifestFindings[], adapterOf(p)),
  clearCache: () => {
    clearCaches();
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
