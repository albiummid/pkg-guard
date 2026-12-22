// The vulnerabilities inside an image, from a scanner the user has installed: Trivy or Grype. A failed, killed or unreadable run is an
// error, never "no vulnerabilities".
import { ChildProcess, execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ResolvedProject, VulnerabilityScanOutput, VulnerabilitySource } from '../adapter';
import { normSeverity } from '../../sources/osv';
import type { DockerSettings, Hit, Settings, Severity, Vuln } from '../../types';
import { mayContact } from './auth';
import { ImageRef, canonical } from './reference';

export type ScannerKind = 'trivy' | 'grype';

/** An image to scan, and the dependencies (Dockerfile entries) that use it. */
export interface ScanTarget {
  ref: ImageRef;
  platform?: string;
  names: string[];
}

const KINDS: ScannerKind[] = ['trivy', 'grype'];
const TTL = 6 * 60 * 60 * 1000;
const RETRY_TTL = 60 * 1000;
/** The first scan of an image downloads it, and the vulnerability database with it. */
const DEFAULT_TIMEOUT = 300_000;

interface Outcome {
  vulns?: Vuln[];
  problem?: string;
}
const cache = new Map<string, { until: number; outcome: Outcome }>();
const inflight = new Map<string, Promise<Outcome>>();
/** One scan at a time: Trivy locks its cache, so a second run would fail. */
let queue: Promise<unknown> = Promise.resolve();

const children = new Set<ChildProcess>();
process.once('exit', () => {
  for (const c of children) c.kill('SIGKILL');
});

/** The file of a program on PATH. Relative PATH entries are skipped, so a program in the workspace is never picked up. */
function onPath(name: string): string | undefined {
  const file = process.platform === 'win32' ? `${name}.exe` : name;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const full = path.join(dir, file);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      if (fs.statSync(full).isFile()) return full;
    } catch {
      // not in this folder
    }
  }
  return undefined;
}

function findScanner(d: DockerSettings): { kind: ScannerKind; file: string } | { problem: string } {
  const choice = d.scanner ?? 'auto';
  if (choice === 'none') return { problem: 'the image scanner is turned off in the settings' };
  if (d.scannerPath) {
    if (!path.isAbsolute(d.scannerPath)) return { problem: 'the scanner path in the settings is not an absolute path' };
    if (!fs.existsSync(d.scannerPath)) return { problem: `there is no scanner at ${d.scannerPath}` };
    return { kind: choice !== 'auto' ? choice : /grype/i.test(path.basename(d.scannerPath)) ? 'grype' : 'trivy', file: d.scannerPath };
  }
  for (const kind of choice === 'auto' ? KINDS : [choice]) {
    const file = onPath(kind);
    if (file) return { kind, file };
  }
  return { problem: choice === 'auto' ? 'neither trivy nor grype was found on PATH' : `${choice} was not found on PATH` };
}

export function scannerArguments(kind: ScannerKind, image: string, platform: string | undefined, ignoreUnfixed: boolean): string[] {
  const forPlatform = platform ? ['--platform', platform] : [];
  if (kind === 'trivy') return ['image', '--format', 'json', '--quiet', '--scanners', 'vuln', '--exit-code', '0', ...(ignoreUnfixed ? ['--ignore-unfixed'] : []), ...forPlatform, image];
  // not --quiet: that also hides why a run failed
  return [image, '--output', 'json', ...(ignoreUnfixed ? ['--only-fixed'] : []), ...forPlatform];
}

/** The last line a failed scanner printed, short and without credentials. */
function lastLine(stderr: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal colours start with the escape character
  const line = stderr.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').pop()?.trim() ?? '';
  return line.replace(/:\/\/[^/\s@]+@/g, '://').replace(/\b(bearer|basic)\s+\S+/gi, '$1 …').replace(/\.+$/, '').slice(-300);
}

function run(kind: ScannerKind, file: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // both tools read a configuration file from the working folder, so they run in the user's home, never in the workspace
    const child = execFile(file, args, { cwd: os.homedir(), timeout, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      children.delete(child);
      if (!err) resolve(stdout);
      else if ((err as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reject(new Error(`${kind} printed too much output`));
      else if (err.killed) reject(new Error(`${kind} did not finish within ${Math.round(timeout / 1000)} seconds`));
      else reject(new Error(`${kind} failed: ${lastLine(stderr) || (err as NodeJS.ErrnoException).code || 'no message'}`));
    });
    children.add(child);
  });
}

/** Grype's "Negligible" is a rating below low, not a missing one. */
const severity = (s: unknown): Severity => (/^negligible$/i.test(String(s)) ? 'low' : normSeverity(s));
const optional = (s: unknown): string | undefined => (typeof s === 'string' && s ? s : undefined);
/** Descriptions can be paragraphs; a Finding shows one line. */
const oneLine = (s: unknown, fallback: string): string => {
  const line = String(s ?? '').trim().split('\n')[0];
  return !line ? fallback : line.length > 160 ? `${line.slice(0, 159)}…` : line;
};

/** Throws unless the output is a complete Trivy report. */
export function parseTrivy(stdout: string): Vuln[] {
  const report = JSON.parse(stdout);
  if (typeof report?.SchemaVersion !== 'number' || (report.Results != null && !Array.isArray(report.Results))) throw new Error('not a report');
  return (report.Results ?? []).flatMap((r: any) => r.Vulnerabilities ?? []).map((v: any): Vuln => ({
    id: String(v.VulnerabilityID),
    url: optional(v.PrimaryURL) ?? `https://osv.dev/vulnerability/${v.VulnerabilityID}`,
    summary: oneLine(v.Title ?? v.Description, String(v.VulnerabilityID)),
    severity: severity(v.Severity),
    fixedIn: optional(v.FixedVersion),
    aliases: Array.isArray(v.VendorIDs) && v.VendorIDs.length ? v.VendorIDs.map(String) : undefined,
    pkg: String(v.PkgName),
    version: String(v.InstalledVersion ?? ''),
  }));
}

/** Throws unless the output is a complete Grype report. */
export function parseGrype(stdout: string): Vuln[] {
  const report = JSON.parse(stdout);
  if (!Array.isArray(report?.matches)) throw new Error('not a report');
  return report.matches.map((m: any): Vuln => {
    const v = m.vulnerability;
    const related: string[] = (m.relatedVulnerabilities ?? []).map((r: any) => String(r.id)).filter((id: string) => id !== v.id);
    return {
      id: String(v.id),
      url: optional(v.dataSource) ?? `https://osv.dev/vulnerability/${v.id}`,
      summary: oneLine(v.description ?? m.relatedVulnerabilities?.[0]?.description, String(v.id)),
      severity: severity(v.severity),
      fixedIn: optional(v.fix?.versions?.[0]),
      aliases: related.length ? [...new Set(related)] : undefined,
      pkg: String(m.artifact.name),
      version: String(m.artifact.version ?? ''),
    };
  });
}

function scanImage(kind: ScannerKind, file: string, target: ScanTarget, d: DockerSettings): Promise<Outcome> {
  const args = scannerArguments(kind, canonical(target.ref), target.platform, !!d.ignoreUnfixed);
  const key = [file, ...args].join('\0');
  const hit = cache.get(key);
  if (hit && Date.now() < hit.until) return Promise.resolve(hit.outcome);
  const running = inflight.get(key);
  if (running) return running;
  const timeout = Math.min(Math.max(Number(d.scanTimeoutMs) || DEFAULT_TIMEOUT, 5_000), 1_800_000);
  const job = queue.then(async (): Promise<Outcome> => {
    let outcome: Outcome;
    try {
      const stdout = await run(kind, file, args, timeout);
      try {
        outcome = { vulns: (kind === 'trivy' ? parseTrivy : parseGrype)(stdout) };
      } catch {
        outcome = { problem: `${kind} did not return a report that can be read` };
      }
    } catch (e) {
      outcome = { problem: (e as Error).message };
    }
    cache.set(key, { until: Date.now() + (outcome.vulns ? TTL : RETRY_TTL), outcome });
    inflight.delete(key);
    return outcome;
  });
  queue = job;
  inflight.set(key, job);
  return job;
}

/** The images of a resolved Dockerfile; set by the adapter, read here. */
export const targetsOf = new WeakMap<ResolvedProject, ScanTarget[]>();

export const dockerVulnerabilities: VulnerabilitySource = {
  async scan(resolved: ResolvedProject, s: Settings): Promise<VulnerabilityScanOutput> {
    const targets = targetsOf.get(resolved) ?? [];
    const out: VulnerabilityScanOutput = { hits: [], source: 'none', notes: [], vulnGaps: [] };
    if (!targets.length) return out;
    const settings = s.docker ?? {};
    const gap = (text: string) => {
      out.vulnGaps.push(text);
      out.notes.push(text);
    };
    const scanner = findScanner(settings);
    if ('problem' in scanner) {
      gap(`images were not scanned for vulnerabilities: ${scanner.problem}`);
      return out;
    }
    await Promise.all(targets.map(async (t) => {
      const image = canonical(t.ref);
      if (!mayContact(t.ref.registry, s.trusted)) return gap(`${image} was not scanned: its registry is not a well-known public one or in your Docker configuration, and the workspace is not trusted`);
      const { vulns, problem } = await scanImage(scanner.kind, scanner.file, t, settings);
      if (!vulns) return gap(`${image} was not scanned: ${problem}`);
      out.source = 'scanner';
      out.scanner = scanner.kind;
      for (const root of t.names) for (const vuln of vulns) out.hits.push({ root, path: [root, `${vuln.pkg}@${vuln.version}`], vuln, bundled: true } satisfies Hit);
    }));
    return out;
  },
  clearCache: () => cache.clear(),
};
