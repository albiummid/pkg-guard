// The `check` command: scans a project or workspace with the same engine as the editors, honours pkg-guard.json, and reports the
// Findings for a terminal or CI. The exit codes are documented in the README and are the contract for CI scripts.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { buildFindings, isOwnHit, reportedHits } from '../analysis/findings';
import { applyPolicy, POLICY_FILE, readPolicy } from '../analysis/policy';
import { scan } from '../analysis/scan';
import { adapterForManifest, defaultAdapter, resolveAdapter } from '../ecosystems/registry';
import { Finding, Hit, Policy, ScanResult, Settings, SEVERITY_RANK } from '../types';
import { renderMarkdown } from './markdown';
import { renderSarif } from './sarif';

export const EXIT = {
  /** No Finding meets --fail-on (or --fail-on was not given). */
  ok: 0,
  /** A Finding meets --fail-on. */
  findings: 1,
  /** Bad arguments, no package.json at the given path, workspaces that match no package.json, or an internal failure (missing build, unexpected error). */
  usage: 2,
  /** A pkg-guard.json is invalid or unreadable. Nothing is scanned. */
  policy: 3,
  /** --fail-on was given and some advisories could not be checked, and no Finding met it. The run cannot pass. */
  unchecked: 4,
} as const;

export const FAIL_ON = ['low', 'moderate', 'high', 'critical'] as const;
export type FailOn = (typeof FAIL_ON)[number];

/** Output formats. `text` is the default; `markdown` is for a PR comment and `sarif` for code scanning. */
export const FORMATS = ['text', 'markdown', 'sarif'] as const;
export type Format = (typeof FORMATS)[number];

const USAGE = `Usage: pnpm cli check [folder | package.json | Dockerfile] [--include-docker] [--fail-on ${FAIL_ON.join('|')}] [--format ${FORMATS.join('|')}] [--output <file>]

Scans the project (or workspace) at the folder and prints its Findings. A Dockerfile is scanned when it is named, or with --include-docker for
every Dockerfile below the folder (preview); its images are checked for vulnerabilities with trivy or grype, whichever is installed. Without --fail-on the Findings never change the exit code.
--format markdown suits a PR comment; sarif (SARIF 2.1.0) suits code scanning. --output writes the report to a file and leaves stdout empty.
The exit code does not depend on the format.
Exit codes: ${EXIT.ok} no Finding meets --fail-on, ${EXIT.findings} a Finding meets --fail-on, ${EXIT.usage} usage error, no manifest, or an internal failure,
${EXIT.policy} invalid ${POLICY_FILE} (nothing is checked), ${EXIT.unchecked} --fail-on given but some advisories could not be checked (no Finding met it).`;

/** Host defaults for the CLI. A policy file overrides minSeverity and adds Suppressions; nothing else in a policy applies here. */
export const CHECK_SETTINGS: Settings = {
  enableVulnerabilities: true,
  checkTransitive: true,
  enableOutdated: true,
  showMajorUpdates: false,
  checkSync: true,
  minSeverity: 'low',
  auditFallback: false,
  registry: 'https://registry.npmjs.org/',
  trusted: false,
  ignoredAdvisories: [],
  ignoredPackages: [],
};

export interface CheckIo {
  out(text: string): void;
  err(text: string): void;
}

/** The result of one package.json: what the scan found and which settings it ran with. */
export interface CheckFile {
  /** Path shown to the user (relative to the working folder when possible, `/`-separated). */
  file: string;
  manifest: string;
  result: ScanResult;
  settings: Settings;
  findings: Finding[];
  /** Set when a pkg-guard.json next to this package.json was applied. */
  policyFile?: string;
}

/** Everything a check produced. Output formats render this model, so a new format only needs a renderer. */
export interface CheckReport {
  target: string;
  files: CheckFile[];
  failOn?: FailOn;
  /** The Findings that meet --fail-on, per file. */
  failing: Map<CheckFile, Finding[]>;
  /** The version of the pkg-guard that ran the check, shown in the Markdown footer and as the SARIF tool version. */
  version?: string;
  /** The folder SARIF result locations are relative to: the git top-level of the project, or the project folder outside git. */
  repoRoot?: string;
}

/**
 * The git top-level of a folder (real path, so it compares with the scanned files), or the folder itself when it is not in a git
 * repository. Code scanning places a result by its path from the repository root, so the SARIF output is relative to this.
 */
export function repositoryRoot(folder: string): string {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (top) return fs.realpathSync.native(top);
  } catch {
    // not a git repository, or git is not installed
  }
  return fs.realpathSync.native(folder);
}

/**
 * Writes the report to a file: parent folders are created, and the text goes to a temporary file in the same folder that is then
 * renamed over the target, so a reader never sees a half-written report. A failed write leaves the target as it was.
 */
export function writeReport(file: string, text: string): void {
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, target);
  } catch (e) {
    fs.rmSync(temp, { force: true });
    throw e;
  }
}

export interface CheckOptions {
  /** Version recorded in the report (see CheckReport.version). */
  version?: string;
}

const consoleIo: CheckIo = {
  out: (text) => console.log(text),
  err: (text) => console.error(text),
};

interface ParsedArgs {
  target: string;
  failOn?: FailOn;
  /** Scan the Dockerfiles below the folder too. */
  includeDocker?: boolean;
  format: Format;
  /** File the report is written to instead of stdout. */
  output?: string;
  help: boolean;
}

/** Parses the arguments after `check`. Returns a message when they are not valid. */
export function parseArgs(args: string[]): ParsedArgs | { error: string } {
  const out: ParsedArgs = { target: '.', format: 'text', help: false };
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--include-docker') out.includeDocker = true;
    else if (arg === '--fail-on' || arg.startsWith('--fail-on=')) {
      const value = arg === '--fail-on' ? args[++i] : arg.slice('--fail-on='.length);
      if (!(FAIL_ON as readonly string[]).includes(value)) return { error: `--fail-on must be one of ${FAIL_ON.join(', ')}` };
      out.failOn = value as FailOn;
    } else if (arg === '--format' || arg.startsWith('--format=')) {
      const value = arg === '--format' ? args[++i] : arg.slice('--format='.length);
      if (!(FORMATS as readonly string[]).includes(value)) return { error: `--format must be one of ${FORMATS.join(', ')}` };
      out.format = value as Format;
    } else if (arg === '--output' || arg.startsWith('--output=')) {
      const value = arg === '--output' ? args[++i] : arg.slice('--output='.length);
      if (!value) return { error: '--output needs a file path' };
      out.output = value;
    } else if (arg.startsWith('-')) return { error: `Unknown option ${arg}` };
    else if (positional) return { error: 'Give one folder, package.json or Dockerfile to check' };
    else {
      out.target = arg;
      positional = true;
    }
  }
  return out;
}

const MAX_WORKSPACE_DEPTH = 8;

/** A folder is checked for the default ecosystem's manifests (and the workspaces it declares); other manifests are named, or asked for. */
const ADAPTER = defaultAdapter();
const MANIFEST = ADAPTER.manifestNames[0];
const workspaces = ADAPTER.workspaces ?? { declaredPatterns: () => [], matches: () => false };

/** A workspace glob as segments, without a leading `./` or trailing `/`. */
const globSegments = (pattern: string): string[] => pattern.trim().replace(/^\.\//, '').replace(/\/+$/, '').split('/').filter(Boolean);

/** One glob segment as a regular expression (`*` and `?` only; `**` is handled by the caller). */
const segmentMatcher = (segment: string): RegExp =>
  new RegExp(`^${[...segment].map((c) => (c === '*' ? '[^/]*' : c === '?' ? '[^/]' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')}$`);

/**
 * Whether a folder at `rel` (its path segments) can hold a member that `pattern` matches: it is on the pattern's path, or the pattern
 * has a `**` and could reach below it. Lets the walk skip folders no declared workspace can reach.
 */
function mayMatchBelow(pattern: string, rel: string[]): boolean {
  const segments = globSegments(pattern);
  if (segments.includes('**')) return true;
  return rel.length <= segments.length && rel.every((seg, i) => segmentMatcher(segments[i]).test(seg));
}

/** package.json files of the workspace members declared by `root`. Only folders on a declared pattern's path are visited. */
function workspaceMembers(root: string, patterns: string[]): string[] {
  const out: string[] = [];
  const descend = patterns.filter((p) => !p.trim().startsWith('!'));
  const walk = (dir: string, rel: string[]): void => {
    if (rel.length >= MAX_WORKSPACE_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      // symlinks are not followed, node_modules and dot folders are never members
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const childRel = [...rel, entry.name];
      if (!descend.some((p) => mayMatchBelow(p, childRel))) continue;
      const child = path.join(dir, entry.name);
      const manifest = path.join(child, MANIFEST);
      if (workspaces.matches(patterns, childRel.join('/')) && fs.existsSync(manifest)) out.push(manifest);
      walk(child, childRel);
    }
  };
  walk(root, []);
  return out.sort();
}

/** The Dockerfiles in a folder and below it. Hidden folders, node_modules and symlinks are not entered. */
function dockerfilesBelow(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_WORKSPACE_DEPTH && entry.name !== 'node_modules' && !entry.name.startsWith('.')) walk(full, depth + 1);
      } else if (entry.isFile() && adapterForManifest(full)?.id === 'docker') out.push(full);
    }
  };
  walk(root, 0);
  return out.sort();
}

/**
 * The manifests a target covers: the project's package.json, plus those of its workspace members when it declares any, plus the
 * Dockerfiles below the folder when asked for. A manifest of another ecosystem that is named itself is checked alone.
 */
function locate(target: string, includeDocker = false): { error: string } | { root: string; manifests: string[] } {
  const abs = path.resolve(target);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    return { error: `${target} does not exist` };
  }
  if (stat.isFile() && path.basename(abs) !== MANIFEST && adapterForManifest(abs)) return { root: path.dirname(abs), manifests: [abs] };
  const root = stat.isDirectory() ? abs : path.basename(abs) === MANIFEST ? path.dirname(abs) : undefined;
  if (!root) return { error: `${target} is not a folder, a package.json or a Dockerfile` };
  const manifest = path.join(root, MANIFEST);
  const dockerfiles = includeDocker ? dockerfilesBelow(root) : [];
  if (!fs.existsSync(manifest) && dockerfiles.length) return { root, manifests: dockerfiles };
  if (!fs.existsSync(manifest)) return { error: `No package.json in ${target}` };
  const patterns = workspaces.declaredPatterns(root);
  const members = patterns.length ? workspaceMembers(root, patterns) : [];
  // Declared workspaces that match nothing would otherwise be checked as the root alone, which looks like a complete check.
  if (patterns.length && !members.length) return { error: `${target} declares workspaces, but no package.json matches them (folders are searched to depth ${MAX_WORKSPACE_DEPTH}; symlinked folders are not followed)` };
  return { root, manifests: [manifest, ...members, ...dockerfiles] };
}

const displayPath = (file: string): string => {
  const rel = path.relative(process.cwd(), file);
  return (rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file).split(path.sep).join('/');
};

/**
 * Whether a Finding meets --fail-on. Only vulnerability Findings have a Severity: one meets the threshold when one of its
 * Advisories is at or above it, or is unrated (an unrated Advisory is never hidden, see reportable). Updates, deprecations, stale ranges,
 * duplicates and out-of-sync installs have no Severity and never meet it.
 */
export function meetsFailOn(finding: Finding, hits: Hit[], failOn: FailOn): boolean {
  if (finding.kind !== 'vuln' && finding.kind !== 'transitive') return false;
  const threshold = SEVERITY_RANK[failOn];
  const direct = finding.kind === 'vuln';
  return hits.some((h) => h.root === finding.entry.name && isOwnHit(h) === direct && h.vuln.id === finding.code
    && (h.vuln.severity === 'unknown' || SEVERITY_RANK[h.vuln.severity] >= threshold));
}

/** "1 package.json", "3 package.json files", "2 package.json files and 1 Dockerfile". */
export function scannedFiles(files: CheckFile[]): string {
  const docker = files.filter((f) => f.result.ecosystem === 'docker').length;
  const parts: string[] = [];
  // the other manifests by their file name; with nothing at all, the default ecosystem's
  const named = new Map<string, number>(files.length ? [] : [[MANIFEST, 0]]);
  for (const f of files) {
    if (f.result.ecosystem === 'docker') continue;
    const name = resolveAdapter({ ecosystem: f.result.ecosystem }).manifestNames[0];
    named.set(name, (named.get(name) ?? 0) + 1);
  }
  for (const [name, n] of named) parts.push(n === 1 ? `1 ${name}` : `${n} ${name} files`);
  if (docker) parts.push(docker === 1 ? '1 Dockerfile' : `${docker} Dockerfiles`);
  return parts.join(' and ');
}

/** Plain-text rendering: one block per Finding, `file:line: level kind: message`, then a summary line. */
export function formatText(report: CheckReport): string {
  const lines: string[] = [];
  let total = 0;
  const levels = { error: 0, warning: 0, info: 0 };
  for (const f of report.files) {
    if (f.policyFile) lines.push(`${f.file}: ${POLICY_FILE} applied`);
    for (const note of f.result.notes) lines.push(`${f.file}: note: ${note}`);
    for (const finding of f.findings) {
      total++;
      levels[finding.level]++;
      const [first, ...rest] = finding.message.split('\n');
      lines.push(`${f.file}:${finding.entry.line + 1}: ${finding.level} ${finding.kind}: ${first}`, ...rest.map((r) => `    ${r}`));
    }
  }
  const scanned = scannedFiles(report.files);
  const incomplete = report.files.some((f) => f.result.vulnGaps?.length);
  if (total === 0) lines.push(incomplete ? 'No findings were reported, but the vulnerability check is incomplete (see stderr).' : `No findings in ${scanned}.`);
  else lines.push(`${total} ${total === 1 ? 'finding' : 'findings'} (${levels.error} error, ${levels.warning} warning, ${levels.info} info) in ${scanned}.`);
  const failing = [...report.failing.values()].reduce((n, list) => n + list.length, 0);
  if (report.failOn) lines.push(failing ? `${failing} ${failing === 1 ? 'finding meets' : 'findings meet'} --fail-on ${report.failOn}.` : `No finding meets --fail-on ${report.failOn}.`);
  return lines.join('\n');
}

/** The report in the requested format. The text and Markdown are for people, SARIF for code scanning. */
export function renderReport(report: CheckReport, format: Format): string {
  if (format === 'markdown') return renderMarkdown(report);
  if (format === 'sarif') return renderSarif(report);
  return formatText(report);
}

/** Runs the check. Returns the exit code (see EXIT); output goes to `io`, or to the --output file. */
export async function runCheck(args: string[], io: CheckIo = consoleIo, options: CheckOptions = {}): Promise<number> {
  const parsed = parseArgs(args);
  if ('error' in parsed) {
    io.err(`${parsed.error}\n${USAGE}`);
    return EXIT.usage;
  }
  if (parsed.help) {
    io.out(USAGE);
    return EXIT.ok;
  }
  const located = locate(parsed.target, parsed.includeDocker);
  if ('error' in located) {
    io.err(`${located.error}\n${USAGE}`);
    return EXIT.usage;
  }

  // Every policy file is read before the first scan: an invalid one stops the run with nothing checked.
  const loaded: { policy?: Policy; file: string }[] = [];
  for (const manifest of located.manifests) {
    const policyPath = path.join(path.dirname(manifest), POLICY_FILE);
    const result = await readPolicy(path.dirname(manifest));
    if (result.note) {
      const reason = result.note.replace(`${POLICY_FILE} `, '').replace(/; its settings are not applied\.$/, '.');
      io.err(`${displayPath(policyPath)}: ${reason} Nothing was checked.`);
      return EXIT.policy;
    }
    loaded.push({ policy: result.policy, file: policyPath });
  }

  const files: CheckFile[] = [];
  for (const [i, manifest] of located.manifests.entries()) {
    const { policy, file } = loaded[i];
    const settings = policy ? applyPolicy(CHECK_SETTINGS, policy) : CHECK_SETTINGS;
    const text = await fs.promises.readFile(manifest, 'utf8');
    // the scan never looks above the located root, so a stray lockfile or node_modules in a parent folder is not the project's
    const result = await scan(text, manifest, settings, { stopAt: located.root });
    files.push({
      file: displayPath(manifest),
      manifest,
      result,
      settings,
      findings: buildFindings(result, settings),
      policyFile: policy ? displayPath(file) : undefined,
    });
  }

  const failing = new Map<CheckFile, Finding[]>();
  if (parsed.failOn) {
    for (const f of files) {
      const hits = reportedHits(f.result, f.settings);
      failing.set(f, f.findings.filter((x) => meetsFailOn(x, hits, parsed.failOn!)));
    }
  }
  const report: CheckReport = {
    target: displayPath(path.resolve(parsed.target)),
    files,
    failOn: parsed.failOn,
    failing,
    version: options.version,
    repoRoot: repositoryRoot(located.root),
  };
  const text = renderReport(report, parsed.format);
  // The report is the only thing on stdout; with --output it goes to the file, and a file that cannot be written is a usage error.
  let written = true;
  if (parsed.output) {
    try {
      writeReport(parsed.output, text.endsWith('\n') ? text : `${text}\n`);
    } catch (e) {
      written = false;
      io.err(`Cannot write ${parsed.output}: ${(e as Error).message}`);
    }
  } else io.out(text);
  // Advisories that were not checked are reported on stderr. They never pass a gate silently: with --fail-on the run exits 4,
  // unless a Finding already met the threshold (then 1).
  const gaps = files.flatMap((f) => (f.result.vulnGaps ?? []).map((gap) => ({ file: f.file, gap })));
  // The reasons go to stderr with the warning, so a pipeline reading stdout cannot mistake an incomplete check for a complete one.
  for (const { file, gap } of gaps) io.err(`${file}: vulnerability check incomplete: ${gap}.`);
  const incompleteFiles = files.filter((f) => f.result.vulnGaps?.length);
  if (incompleteFiles.length) io.err(`Vulnerabilities were not fully checked in ${scannedFiles(incompleteFiles)}; the reasons are listed above.`);
  if (!written) return EXIT.usage;
  const anyFailing = [...failing.values()].some((list) => list.length > 0);
  if (anyFailing) return EXIT.findings;
  if (gaps.length && parsed.failOn) {
    io.err(`Cannot pass with --fail-on ${parsed.failOn}: some advisories were not checked. ${files.some((f) => f.result.ecosystem === 'docker' && f.result.vulnGaps?.length) ? 'Resolve the reasons above and re-run.' : 'Re-run when the advisory service is reachable.'}`);
    return EXIT.unchecked;
  }
  return EXIT.ok;
}
