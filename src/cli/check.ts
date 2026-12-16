// The `check` command: scans a project or workspace with the same engine as the editors, honours pkg-guard.json, and reports the
// Findings for a terminal or CI. The exit codes are documented in the README and are the contract for CI scripts.
import * as fs from 'fs';
import * as path from 'path';
import { buildFindings, reportedHits } from '../analysis/findings';
import { applyPolicy, POLICY_FILE, readPolicy } from '../analysis/policy';
import { scan } from '../analysis/scan';
import { declaredPatterns, matchesWorkspaces } from '../manifest/workspace';
import { Finding, Hit, Policy, ScanResult, Settings, SEVERITY_RANK } from '../types';

export const EXIT = {
  /** No Finding meets --fail-on (or --fail-on was not given). */
  ok: 0,
  /** A Finding meets --fail-on. */
  findings: 1,
  /** Bad arguments, or no package.json at the given path. */
  usage: 2,
  /** A pkg-guard.json is invalid or unreadable. Nothing is scanned. */
  policy: 3,
  /** --fail-on was given and some advisories could not be checked, and no Finding met it. The run cannot pass. */
  unchecked: 4,
} as const;

export const FAIL_ON = ['low', 'moderate', 'high', 'critical'] as const;
export type FailOn = (typeof FAIL_ON)[number];

const USAGE = `Usage: pnpm cli check [folder | package.json] [--fail-on ${FAIL_ON.join('|')}]

Scans the project (or workspace) at the folder and prints its Findings. Without --fail-on the Findings never change the exit code.
Exit codes: ${EXIT.ok} no Finding meets --fail-on, ${EXIT.findings} a Finding meets --fail-on, ${EXIT.usage} usage error or no package.json,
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
}

const consoleIo: CheckIo = {
  out: (text) => console.log(text),
  err: (text) => console.error(text),
};

interface ParsedArgs {
  target: string;
  failOn?: FailOn;
  help: boolean;
}

/** Parses the arguments after `check`. Returns a message when they are not valid. */
export function parseArgs(args: string[]): ParsedArgs | { error: string } {
  const out: ParsedArgs = { target: '.', help: false };
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--fail-on' || arg.startsWith('--fail-on=')) {
      const value = arg === '--fail-on' ? args[++i] : arg.slice('--fail-on='.length);
      if (!(FAIL_ON as readonly string[]).includes(value)) return { error: `--fail-on must be one of ${FAIL_ON.join(', ')}` };
      out.failOn = value as FailOn;
    } else if (arg.startsWith('-')) return { error: `Unknown option ${arg}` };
    else if (positional) return { error: 'Give one folder or package.json to check' };
    else {
      out.target = arg;
      positional = true;
    }
  }
  return out;
}

const MAX_WORKSPACE_DEPTH = 6;

/** package.json files of the workspace members declared by `root`, found by walking the folder tree (node_modules and dot folders skipped). */
function workspaceMembers(root: string, patterns: string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_WORKSPACE_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const child = path.join(dir, entry.name);
      const rel = path.relative(root, child).split(path.sep).join('/');
      const manifest = path.join(child, 'package.json');
      if (matchesWorkspaces(patterns, rel) && fs.existsSync(manifest)) out.push(manifest);
      walk(child, depth + 1);
    }
  };
  walk(root, 1);
  return out.sort();
}

/** The package.json files a target covers: the project's own, plus its workspace members when it declares any. */
function locate(target: string): { error: string } | { root: string; manifests: string[] } {
  const abs = path.resolve(target);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    return { error: `${target} does not exist` };
  }
  const root = stat.isDirectory() ? abs : path.basename(abs) === 'package.json' ? path.dirname(abs) : undefined;
  if (!root) return { error: `${target} is not a folder or a package.json` };
  const manifest = path.join(root, 'package.json');
  if (!fs.existsSync(manifest)) return { error: `No package.json in ${target}` };
  const patterns = declaredPatterns(root);
  return { root, manifests: [manifest, ...(patterns.length ? workspaceMembers(root, patterns) : [])] };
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
  return hits.some((h) => h.root === finding.entry.name && (h.path.length === 1) === direct && h.vuln.id === finding.code
    && (h.vuln.severity === 'unknown' || SEVERITY_RANK[h.vuln.severity] >= threshold));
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
  const scanned = report.files.length === 1 ? '1 package.json' : `${report.files.length} package.json files`;
  const incomplete = report.files.filter((f) => f.result.vulnGaps?.length).length;
  if (incomplete) lines.push(`Vulnerabilities were not fully checked in ${incomplete === 1 ? '1 package.json' : `${incomplete} package.json files`}; see the warning on stderr.`);
  if (total === 0) lines.push(incomplete ? `No findings were reported, but the vulnerability check is incomplete.` : `No findings in ${scanned}.`);
  else lines.push(`${total} ${total === 1 ? 'finding' : 'findings'} (${levels.error} error, ${levels.warning} warning, ${levels.info} info) in ${scanned}.`);
  const failing = [...report.failing.values()].reduce((n, list) => n + list.length, 0);
  if (report.failOn) lines.push(failing ? `${failing} ${failing === 1 ? 'finding meets' : 'findings meet'} --fail-on ${report.failOn}.` : `No finding meets --fail-on ${report.failOn}.`);
  return lines.join('\n');
}

/** Runs the check. Returns the exit code (see EXIT); output goes to `io`. */
export async function runCheck(args: string[], io: CheckIo = consoleIo): Promise<number> {
  const parsed = parseArgs(args);
  if ('error' in parsed) {
    io.err(`${parsed.error}\n${USAGE}`);
    return EXIT.usage;
  }
  if (parsed.help) {
    io.out(USAGE);
    return EXIT.ok;
  }
  const located = locate(parsed.target);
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
    const workspace = located.manifests.length > 1;
    const result = await scan(text, manifest, settings, workspace ? { stopAt: located.root } : {});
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
  io.out(formatText({ target: displayPath(path.resolve(parsed.target)), files, failOn: parsed.failOn, failing }));
  // Advisories that were not checked are reported on stderr. They never pass a gate silently: with --fail-on the run exits 4,
  // unless a Finding already met the threshold (then 1).
  const gaps = files.flatMap((f) => (f.result.vulnGaps ?? []).map((gap) => ({ file: f.file, gap })));
  for (const { file, gap } of gaps) io.err(`${file}: vulnerability check incomplete: ${gap}.`);
  const anyFailing = [...failing.values()].some((list) => list.length > 0);
  if (anyFailing) return EXIT.findings;
  if (gaps.length && parsed.failOn) {
    io.err(`Cannot pass with --fail-on ${parsed.failOn}: some advisories were not checked. Re-run when the advisory service is reachable.`);
    return EXIT.unchecked;
  }
  return EXIT.ok;
}
