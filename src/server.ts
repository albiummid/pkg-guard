// Line-delimited JSON-RPC over stdio, used by the JetBrains plugin. One request per line: {"id":1,"method":"scan","params":{...}}.
// Replies are {"id":1,"result":...} or {"id":1,"error":"message"}. Anything else on stdout would corrupt the stream, so logs go to stderr.
import * as readline from 'readline';
import type { EcosystemAdapter, RegistryContext } from './ecosystems/adapter';
import { listEcosystems, previewNote, registryUrlFor, resolveAdapter } from './ecosystems/registry';
import { formatReport } from './analysis/compat';
import { generateUpgradeReport } from './analysis/report';
import { compatFor, fixEffect, pinsEffect, rangeEdits } from './analysis/fixes';
import { buildFindings } from './analysis/findings';
import { lineSummaries } from './analysis/lineSummary';
import { importFindings } from './imports/findings';
import { clearOsvCache } from './sources/osv';
import { clearEndOfLifeCache } from './sources/endOfLife';
import { scan } from './analysis/scan';
import { effectiveSettings } from './analysis/policy';
import { DepEntry, Fix, ImportUsageParams, ManifestFindings, PinRequest, RangeUpdate, ScanResult, Section, Settings, ScanResponse, CompatResponse, VersionsResponse, ChangelogResponse, RepoUrlResponse } from './types';

type Params = Record<string, any>;

/**
 * The ecosystem a request is about: named in `ecosystem`, otherwise implied by the manifest named in `pkgFile`, otherwise the default.
 * A request that names neither is answered by the default ecosystem, so hosts that send neither keep working.
 */
function adapterOf(p: Params): EcosystemAdapter {
  return resolveAdapter({ ecosystem: typeof p.ecosystem === 'string' ? p.ecosystem : undefined, pkgFile: typeof p.pkgFile === 'string' ? p.pkgFile : undefined });
}

/**
 * Where a registry lookup reads its configuration from: the manifest's folder when the host sends `pkgFile`, trusted only when the host
 * says so. The URL is the one of the request's ecosystem, so npm's registry is never sent to another ecosystem.
 */
function contextOf(p: Params): RegistryContext {
  return { registry: registryUrlFor(adapterOf(p).id, p), pkgFile: typeof p.pkgFile === 'string' ? p.pkgFile : undefined, trusted: p.trusted === true };
}

/** The scan of a manifest with the host's settings and the project's policy file (docs/adr/0002-policy-file-precedence.md). */
async function scanWithPolicy(p: Params): Promise<{ result: ScanResult; settings: Settings }> {
  const eff = await effectiveSettings(p.settings as Settings, p.pkgFile);
  const result = await scan(p.text, p.pkgFile, eff.settings, {}, typeof p.ecosystem === 'string' ? p.ecosystem : undefined);
  result.notes.push(...eff.notes);
  // a preview ecosystem says so in its scan notes (the VS Code extension adds the same note on its side)
  const note = previewNote(adapterOf(p).id);
  if (note) result.notes.push(note);
  return { result, settings: eff.settings };
}

async function doScan(p: Params): Promise<ScanResponse> {
  const { result, settings } = await scanWithPolicy(p);
  const adapter = resolveAdapter({ ecosystem: result.ecosystem });
  const v = adapter.versions;
  const info: Record<string, { latest?: string; versions: string[]; deprecated: Record<string, string> }> = {};
  const bumps: Record<string, ReturnType<typeof v.bumpTargets>> = {};
  /** stable versions newer than the installed one, newest first: hosts never compare versions themselves */
  const newer: Record<string, string[]> = {};
  for (const [name, i] of result.info) {
    const installed = result.installed.get(name);
    // tags of other variants (`-slim` next to `-alpine`) are no versions of the one in use
    const versions = adapter.digests && installed ? v.newerVersions(installed, i.versions) : i.versions.filter(v.isStable).sort((a, b) => v.compare(b, a));
    // manifests are large and only needed server-side
    info[name] = { latest: i.latest, versions: versions.slice(0, 80), deprecated: i.deprecated };
    if (installed) {
      bumps[name] = v.bumpTargets(installed, i.versions);
      newer[name] = v.newerVersions(installed, i.versions).slice(0, 80);
    }
  }
  const findings = buildFindings(result, settings);
  return {
    ecosystem: adapter.id,
    ...(result.framework ? { framework: { id: result.framework.id, version: result.framework.version } } : {}),
    entries: result.entries,
    installed: Object.fromEntries(result.installed),
    findings,
    summaries: lineSummaries(findings),
    info,
    bumps,
    newer,
    lock: result.lock,
    pm: result.pm,
    source: result.source,
    ...(result.scanner ? { scanner: result.scanner } : {}),
    notes: result.notes,
  };
}

async function doUpgradeReport(p: Params) {
  const { result, settings } = await scanWithPolicy(p);
  return generateUpgradeReport(p.text, p.pkgFile, result, buildFindings(result, settings), settings);
}

async function doCompat(p: Params): Promise<CompatResponse> {
  const adapter = adapterOf(p);
  const info = await adapter.registry.fetchInfo(p.name, contextOf(p));
  if (!info) throw new Error(`Could not read ${p.name} from the registry.`);
  const installed = new Map<string, string>(Object.entries(p.installed ?? {}));
  const report = await compatFor({ text: p.text, pkgFile: p.pkgFile, name: p.name, target: p.target, info, registry: registryUrlFor(adapter.id, p), trusted: p.trusted, installed }, adapter.id);
  return { ...report, text: formatReport(p.name, installed.get(p.name), p.target, report) };
}

async function doVersions(p: Params): Promise<VersionsResponse | null> {
  const adapter = adapterOf(p);
  const info = await adapter.registry.fetchInfo(p.name, contextOf(p));
  if (!info) return null;
  const v = adapter.versions;
  return { latest: adapter.registry.latestStable(info), versions: info.versions.filter(v.isStable).sort((a, b) => v.compare(b, a)).slice(0, 80), deprecated: info.deprecated };
}

function doChangelog(p: Params): Promise<ChangelogResponse> {
  return adapterOf(p).registry.changelog(p.name, p.from, p.to, contextOf(p));
}

function doRepoUrl(p: Params): Promise<RepoUrlResponse> {
  return adapterOf(p).registry.repoUrl(p.name, contextOf(p));
}

/** Import warnings and Usage tags need an ecosystem with an import locator. */
function importsOf(p: Params) {
  const imports = adapterOf(p).imports;
  if (!imports?.scanWorkspaceUsage) throw new Error('this ecosystem has no usage support');
  return imports;
}

/** Version of this sidecar. `pnpm cli core build:server` sets it from version.yml; a source run (tests, tsc output) reports "dev". */
declare const __SIDECAR_VERSION__: string | undefined;
export const SIDECAR_VERSION: string = typeof __SIDECAR_VERSION__ === 'string' ? __SIDECAR_VERSION__ : 'dev';

const methods: Record<string, (p: Params) => unknown | Promise<unknown>> = {
  ping: () => 'pong',
  version: () => SIDECAR_VERSION,
  scan: doScan,
  compat: doCompat,
  upgradeReport: doUpgradeReport,
  versions: doVersions,
  changelog: doChangelog,
  repoUrl: doRepoUrl,
  rangeEdits: (p) => rangeEdits(p.text, p.updates as RangeUpdate[], adapterOf(p).id),
  addDependencyEdits: (p) => adapterOf(p).addDependencyEdits(p.text, p.section, p.name, p.range),
  removeDependencyEdits: (p) => adapterOf(p).removeDependencyEdits(p.text, p.name, p.section as Section | undefined),
  scriptLocations: (p) => adapterOf(p).scriptLocations?.(p.text) ?? [],
  fixEffect: (p) => fixEffect(p.text, p.entry as DepEntry, p.fix as Fix, p.pkgFile, adapterOf(p).id),
  pinsEffect: (p) => pinsEffect(p.text, p.pins as PinRequest[], p.pkgFile, adapterOf(p).id),
  importFindings: (p) => importFindings(p.text, p.manifests as ManifestFindings[], adapterOf(p).id),
  importUsage: (p) => {
    const req = p as Partial<ImportUsageParams>;
    return importsOf(p).scanWorkspaceUsage!(
      req.roots ?? [],
      req.manifests ?? [],
      req.overrides ? new Map(Object.entries(req.overrides)) : undefined,
    );
  },
  clearCache: () => {
    clearOsvCache();
    clearEndOfLifeCache();
    for (const { adapter } of listEcosystems()) {
      adapter.registry.clearCache();
      adapter.vulnerabilitySource?.clearCache();
      adapter.imports?.clearUsageCache?.();
    }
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

/** Longest a closed stdin may keep the sidecar alive waiting for replies that never finish. */
export const SHUTDOWN_TIMEOUT_MS = 5_000;

/**
 * Serves line-delimited requests until `input` ends. Each reply is written as soon as its request finishes. When `input` ends, waits for
 * the requests still in flight, and for `output` to flush, before resolving, so a host that closes stdin right after a request still gets
 * the reply. Gives up after SHUTDOWN_TIMEOUT_MS. Resolves once it is safe to exit.
 */
export function serveStdio(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
  /** Answers one request line. A parameter so a test can hold a request open. */
  answer: (line: string) => Promise<string> = handle,
): Promise<void> {
  return new Promise((resolve) => {
    const inFlight = new Set<Promise<void>>();
    let closed = false;
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    let timer: NodeJS.Timeout | undefined;
    // The cap covers everything after stdin closes: the wait for replies and the final flush.
    const finish = () => {
      output.write('', () => {
        clearTimeout(timer);
        resolve();
      });
    };
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const job: Promise<void> = answer(line)
        .then((out) => {
          output.write(out + '\n');
        })
        .catch((e) => {
          // a reply that could not be written must not become an unhandled rejection; logs go to stderr
          console.error(`reply failed: ${e instanceof Error ? e.message : String(e)}`);
        });
      inFlight.add(job);
      void job.finally(() => {
        inFlight.delete(job);
        if (closed && inFlight.size === 0) finish();
      });
    });
    rl.on('close', () => {
      closed = true;
      timer = setTimeout(() => resolve(), timeoutMs); // the clock starts at close, not while requests are served
      if (inFlight.size === 0) finish();
    });
  });
}

if (require.main === module) {
  void serveStdio(process.stdin, process.stdout).then(() => process.exit(0));
}
