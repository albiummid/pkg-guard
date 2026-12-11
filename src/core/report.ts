// Editor-independent upgrade report shared by the VS Code extension and the JetBrains sidecar (server.ts). No `vscode` imports here.
import * as path from 'path';
import { reportedHits } from './findings';
import { tableCell as cell } from './markdown';
import { ecosystemById } from '../ecosystems';
import { EcosystemAdapter, VersionScheme } from '../ecosystems/adapter';
import { Bucket, BumpKind, CompatMap, CompatReport, DeprecatedRow, Finding, Hit, Issue, ReportRow, SEVERITY_RANK, ScanResult, Settings, UncheckedDep, UpgradeReport, VulnRow } from '../types';
import { OverrideAudit } from '../types/overrides';

export const compatKey = (name: string, target: string) => `${name}@${target}`;

function bucketOf(installed: string, kind: BumpKind, scheme: VersionScheme, compat?: CompatReport): Bucket {
  if (kind === 'major') return 'major';
  if (scheme.major(installed) === 0 && kind === 'minor') return 'caution';
  if (compat?.issues.some((i) => i.level !== 'info')) return 'caution';
  return 'safe';
}

const RANK: Record<Bucket, number> = { safe: 0, caution: 1, major: 2 };

/** A peer or dependent Compatibility issue of a row, with every other row whose upgrade resolves it (any bucket). */
interface Need {
  issue: Issue;
  partners: ReportRow[];
}

/**
 * Whether row `y` resolves `issue` of row `x`: its target meets the peer `x` needs, or it is the dependent whose peer range
 * rejects `x`'s target and its new version accepts that target.
 */
function resolves(x: ReportRow, issue: Issue, y: ReportRow, r: ScanResult, c: CompatReport, scheme: VersionScheme): boolean {
  if (y.name === x.name) return false;
  if (issue.peer) return y.name === issue.peer.name && scheme.satisfies(y.target, issue.peer.range);
  if (issue.dependent?.name !== y.name) return false;
  const m = r.info.get(y.name)?.manifests[y.target];
  if (!m) return c.companions.some((k) => k.name === y.name && k.to === y.target);
  const range = m.peerDependencies?.[x.name];
  return range === undefined || (scheme.isRange(range) && scheme.satisfies(x.target, range));
}

function needsOf(rows: ReportRow[], compatOf: Map<ReportRow, CompatReport>, r: ScanResult, scheme: VersionScheme): Map<ReportRow, Need[]> {
  const out = new Map<ReportRow, Need[]>();
  for (const [x, c] of compatOf) {
    out.set(
      x,
      c.issues.filter((i) => i.level !== 'info' && (i.peer || i.dependent)).map((issue) => ({ issue, partners: rows.filter((y) => resolves(x, issue, y, r, c, scheme)) })),
    );
  }
  return out;
}

/** The partner `x` is upgraded together with: one in the same or a safer (resolved) bucket, safest first, then the lowest target. A major takes any. */
const partnerOf = (x: ReportRow, partners: ReportRow[], scheme: VersionScheme): ReportRow | undefined =>
  partners.filter((y) => x.kind === 'major' || RANK[y.bucket] <= RANK[x.bucket]).sort((a, b) => RANK[a.bucket] - RANK[b.bucket] || scheme.compare(a.target, b.target))[0];

/**
 * Settles the buckets of the Compatibility-checked rows against the whole report. A non-major row starts safe unless it has a note
 * (0.x minor, or one from the ecosystem such as npm's `@types/node`) or an issue no other row can resolve; it then moves to caution while any of its issues has no partner in
 * the same or a safer resolved bucket. Buckets only rise, so this ends; a pair lands in the bucket of its riskier member.
 */
function settleBuckets(compatOf: Map<ReportRow, CompatReport>, needs: Map<ReportRow, Need[]>, scheme: VersionScheme) {
  for (const [x, c] of compatOf) {
    if (x.kind === 'major') continue;
    const blocked = x.notes.length > 0 || c.issues.some((i) => i.level !== 'info' && !i.peer && !i.dependent);
    x.bucket = blocked ? 'caution' : 'safe';
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const [x, list] of needs) {
      if (x.kind === 'major' || x.bucket === 'caution') continue;
      if (list.some((n) => !partnerOf(x, n.partners, scheme))) {
        x.bucket = 'caution';
        changed = true;
      }
    }
  }
}

/**
 * Notes of the Compatibility-checked rows, once the fold is done: an issue a shown row resolves reads "upgrade together with name@target"
 * (majors just drop it); the others are listed. Already-the-case info is shown on non-major rows.
 */
function compatNotes(compatOf: Map<ReportRow, CompatReport>, needs: Map<ReportRow, Need[]>, shown: Set<ReportRow>, scheme: VersionScheme) {
  for (const [x, c] of compatOf) {
    const notes = [...x.notes];
    const with_: ReportRow[] = [];
    for (const issue of c.issues) {
      if (issue.level === 'info') {
        if (issue.alreadyTheCase && x.kind !== 'major') notes.push(issue.text);
        continue;
      }
      const n = needs.get(x)?.find((k) => k.issue === issue);
      const p = n && partnerOf(x, n.partners.filter((y) => shown.has(y)), scheme);
      if (!p) notes.push(issue.text);
      else if (!with_.includes(p)) {
        with_.push(p);
        if (x.kind !== 'major') notes.push(`upgrade together with ${p.name}@${p.target}`);
      }
    }
    x.notes = notes;
  }
}

/** Highest version that a vulnerability finding on `name` asks for, if any. */
function vulnFixVersion(findings: Finding[], name: string, scheme: VersionScheme): string | undefined {
  let best: string | undefined;
  for (const f of findings) {
    if (f.kind !== 'vuln' || f.entry.name !== name) continue;
    for (const fx of f.fixes) {
      if (fx.type !== 'setVersion') continue;
      const v = scheme.floor(fx.range);
      if (v && (!best || scheme.compare(v, best) > 0)) best = v;
    }
  }
  return best;
}

/**
 * One row per package per bucket: the minor row already includes the patch, so the patch row only stays when it lands in a
 * different bucket, when it fixes a Vulnerability the minor row is not known to fix (the minor's own range may not reach the fix),
 * or when it resolves another row's Compatibility issue the minor row does not.
 */
function dedupe(rows: ReportRow[], needs: Map<ReportRow, Need[]>): ReportRow[] {
  const partnerLists = [...needs.values()].flat().map((n) => n.partners);
  const covers = (y: ReportRow, x: ReportRow) =>
    y.name === x.name && y.kind === 'minor' && y.bucket === x.bucket && (!x.fixesVuln || y.fixesVuln) && x.fixes.every((k) => y.fixes.includes(k)) && partnerLists.every((ps) => !ps.includes(x) || ps.includes(y));
  return rows.filter((x) => x.kind !== 'patch' || !rows.some((y) => covers(y, x)));
}

interface VulnGroup {
  row: VulnRow;
  hits: Hit[];
  /** its Advisories with no fixed version: while there are any, no upgrade or Pin is claimed to fix the row */
  unfixed: string[];
}

/** One group per affected package@version, from the hits the Findings report. */
function vulnGroups(r: ScanResult, s: Settings, scheme: VersionScheme): Map<string, VulnGroup> {
  const groups = new Map<string, VulnGroup>();
  for (const h of reportedHits(r, s)) {
    const key = `${h.vuln.pkg}@${h.vuln.version}`;
    let g = groups.get(key);
    if (!g) {
      g = { row: { name: h.vuln.pkg, version: h.vuln.version, direct: false, parents: [], severity: h.vuln.severity, advisories: [], fixes: [] }, hits: [], unfixed: [] };
      groups.set(key, g);
    }
    g.hits.push(h);
    const x = g.row;
    if (h.path.length === 1) x.direct = true;
    if (!x.parents.includes(h.root)) x.parents.push(h.root);
    if (!x.advisories.includes(h.vuln.id)) x.advisories.push(h.vuln.id);
    if (SEVERITY_RANK[h.vuln.severity] > SEVERITY_RANK[x.severity]) x.severity = h.vuln.severity;
    if (!h.vuln.fixedIn && !g.unfixed.includes(h.vuln.id)) g.unfixed.push(h.vuln.id);
    if (h.vuln.fixedIn && (!x.fixedIn || scheme.compare(h.vuln.fixedIn, x.fixedIn) > 0)) x.fixedIn = h.vuln.fixedIn;
  }
  for (const g of groups.values()) {
    g.row.parents.sort();
    g.row.advisories.sort();
    g.unfixed.sort();
    // no version fixes every Advisory of the row
    if (g.unfixed.length) delete g.row.fixedIn;
  }
  return groups;
}

/**
 * The Vulnerability rows an upgrade of `name` to `target` fixes. A Transitive vulnerability counts only when the vulnerable package
 * is a direct child of `name` on every path from `name` to that copy, and the lowest version of the target's own range for it reaches
 * the fixed version. A row with an Advisory that has no fixed version is never claimed.
 */
function fixedBy(name: string, target: string, r: ScanResult, groups: Map<string, VulnGroup>, directFix: boolean, scheme: VersionScheme): string[] {
  const deps = r.info.get(name)?.manifests[target]?.dependencies;
  const out: string[] = [];
  for (const [key, g] of groups) {
    const mine = g.hits.filter((h) => h.root === name);
    if (!mine.length || !g.row.fixedIn) continue;
    if (mine.some((h) => h.path.length === 1)) {
      if (directFix) out.push(key);
      continue;
    }
    const range = mine.every((h) => h.path.length === 2) ? deps?.[g.row.name] : undefined;
    const lo = range ? scheme.lowest(range) : null;
    if (lo && scheme.compare(lo, g.row.fixedIn) >= 0) out.push(key);
  }
  return out;
}

const fixTitle = (t: string) => t.replace(/ \(fixes .*\)$/, '');

/** Fill in each Vulnerability row's Fixes: the Update or Pin its Findings offer, the upgrades that fix it, or why there is none. */
function describeFixes(r: ScanResult, findings: Finding[], groups: Map<string, VulnGroup>, rows: ReportRow[], eco: EcosystemAdapter) {
  const { compare, major } = eco.versions;
  for (const [key, { row: x, hits, unfixed }] of groups) {
    if (unfixed.length) {
      // a Fix would leave these Advisories open, so none is offered
      x.fixes = [];
      x.noFix = `no fixed version known for ${unfixed.join(', ')}`;
      continue;
    }
    const fixes = new Set<string>();
    for (const f of findings) {
      for (const fx of f.fixes) {
        if (x.direct && f.kind === 'vuln' && f.entry.name === x.name && fx.type === 'setVersion') fixes.add(fixTitle(fx.title));
        if (!x.direct && f.kind === 'transitive' && fx.type === 'addOverride' && fx.name === x.name && !!x.fixedIn && fx.range === eco.pin?.range(x.fixedIn)) fixes.add(fixTitle(fx.title));
      }
    }
    const pinned = fixes.size > 0 && !x.direct;
    // per direct dependency, the smallest upgrade that fixes it
    const best = new Map<string, string>();
    for (const row of rows) {
      if (row.name === x.name || !row.fixes.includes(key)) continue;
      const t = best.get(row.name);
      if (!t || compare(row.target, t) < 0) best.set(row.name, row.target);
    }
    for (const [n, t] of best) fixes.add(`Update ${n} to ${t}`);
    x.fixes = [...fixes];
    if (x.direct) {
      if (!x.fixes.length) x.noFix = x.fixedIn ? 'no published version reaches the fixed version' : 'no fixed version known';
      continue;
    }
    if (pinned) continue;
    const others = (r.copies?.get(x.name) ?? []).filter((v) => v !== x.version);
    const fixedMajor = x.fixedIn ? major(x.fixedIn) : null;
    const why = !x.fixedIn
      ? 'no fixed version known'
      : r.entries.some((e) => e.name === x.name) || r.rootDeclared?.has(x.name)
        ? `${x.name} is also a direct dependency; update it there`
        : others.some((v) => major(v) !== fixedMajor)
          ? `no Pin: a global one would force copies in several majors (${[x.version, ...others].sort(compare).join(', ')}) onto one`
          : 'no Pin offered';
    if (!x.fixes.length) x.noFix = why;
    if (eco.pin?.hint && x.fixedIn) {
      const requesters = [...new Set(hits.map((h) => h.path[h.path.length - 2]))].sort();
      const hint = eco.pin.hint(x.name, x.fixedIn, requesters, r.pm);
      if (hint) x.hint = hint;
    }
  }
}

/** `eco` is the scan's Ecosystem adapter; callers that already hold it pass it, so it is looked up once per report. */
export function buildUpgradeReport(
  r: ScanResult,
  findings: Finding[],
  s: Settings,
  title = 'project',
  compat?: CompatMap,
  overrides?: OverrideAudit,
  eco: EcosystemAdapter = ecosystemById(r.ecosystem),
): UpgradeReport {
  const scheme = eco.versions;
  const { compare } = scheme;
  const rows: ReportRow[] = [];
  const deprecated: DeprecatedRow[] = [];
  const notes: string[] = [];
  const compatOf = new Map<ReportRow, CompatReport>();
  const unchecked: UncheckedDep[] = [];
  const groups = vulnGroups(r, s, scheme);

  if (!s.enableOutdated) notes.push('Update checks are disabled (pkgGuard.enableOutdated), so no upgrades were collected.');

  for (const e of s.enableOutdated ? r.entries : []) {
    if (s.ignoredPackages.includes(e.name)) continue;
    const installed = r.installed.get(e.name);
    const info = r.info.get(e.name);
    if (!installed || !info) {
      unchecked.push({ name: e.name, reason: installed ? 'registry lookup failed' : 'not installed' });
      continue;
    }
    const dep = info.deprecated[installed];
    if (dep) deprecated.push({ name: e.name, installed, message: dep });
    const fix = vulnFixVersion(findings, e.name, scheme);
    // an Advisory of the installed copy with no fixed version: no Update is claimed to fix that copy
    const ownUnfixed = !!groups.get(`${e.name}@${installed}`)?.unfixed.length;
    const targets = scheme.bumpTargets(installed, info.versions);
    for (const kind of ['patch', 'minor', 'major'] as BumpKind[]) {
      const target = targets[kind];
      if (!target) continue;
      const c = compat?.get(compatKey(e.name, target));
      const directFix = !!fix && compare(target, fix) >= 0 && !ownUnfixed;
      const fixes = fixedBy(e.name, target, r, groups, directFix, scheme);
      const row: ReportRow = {
        name: e.name,
        section: e.section,
        range: e.range,
        installed,
        target,
        kind,
        bucket: bucketOf(installed, kind, scheme, c),
        fixesVuln: directFix || fixes.length > 0,
        fixes,
        checked: !!c,
        notes: scheme.major(installed) === 0 && kind === 'minor' ? ['0.x minor releases may contain breaking changes'] : [],
      };
      rows.push(row);
      if (c) compatOf.set(row, c);
    }
  }
  // the ecosystem's notes (npm: @types/node) block like any other note; patch rows are folded only once the final buckets are known
  for (const x of rows) {
    for (const note of eco.upgradeNotes?.(x.name, x.target, r) ?? []) {
      x.notes.push(note);
      if (x.kind !== 'major') x.bucket = 'caution';
    }
  }
  const needs = needsOf(rows, compatOf, r, scheme);
  settleBuckets(compatOf, needs, scheme);

  for (const [reason, why] of [['registry lookup failed', 'the registry lookup failed'], ['not installed', 'it is not installed']] as const) {
    const names = unchecked.filter((u) => u.reason === reason).map((u) => u.name);
    if (names.length) notes.push(`${names.length} ${names.length === 1 ? 'dependency was' : 'dependencies were'} not checked because ${why}: ${names.join(', ')}`);
  }
  if (rows.length && !compat) notes.push('Peer-dependency and Node-engine compatibility was not checked; "safe" only reflects the version numbers.');
  else if (rows.some((x) => !x.checked)) notes.push('Compatibility could not be verified for some upgrades; they are classified by version number only.');

  notes.push(...r.notes);

  // the Vulnerability rows name, and the summary counts, only the upgrades that survive the fold
  const kept = dedupe(rows, needs);
  compatNotes(compatOf, needs, new Set(kept), scheme);
  describeFixes(r, findings, groups, kept, eco);
  const vulns = [...groups.values()].map((g) => g.row).sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.name.localeCompare(b.name) || compare(a.version, b.version));
  const known = (direct: boolean) => vulns.filter((v) => v.direct === direct).reduce((n, v) => n + v.advisories.length, 0);
  const count = (b: Bucket) => kept.filter((x) => x.bucket === b).length;
  return {
    title,
    ecosystem: r.ecosystem,
    pm: r.pm.name,
    rows: kept,
    vulns,
    deprecated,
    summary: {
      safe: count('safe'),
      caution: count('caution'),
      major: count('major'),
      security: kept.filter((x) => x.fixesVuln).length,
      deprecated: deprecated.length,
      vulnerabilities: { direct: known(true), transitive: known(false) },
    },
    notes,
    unchecked,
    ...(overrides?.rows.length ? { overrides } : {}),
  };
}

/** Every upgrade the report could show, before patch rows are folded into minor rows (which ones survive depends on the check). */
function candidates(r: ScanResult, s: Settings, scheme: VersionScheme): { name: string; kind: BumpKind; target: string }[] {
  if (!s.enableOutdated) return [];
  return r.entries.flatMap((e) => {
    const installed = r.installed.get(e.name);
    const info = r.info.get(e.name);
    if (s.ignoredPackages.includes(e.name) || !installed || !info) return [];
    const targets = scheme.bumpTargets(installed, info.versions);
    return (['patch', 'minor', 'major'] as BumpKind[]).flatMap((kind) => (targets[kind] ? [{ name: e.name, kind, target: targets[kind]! }] : []));
  });
}

/** Run the peer / engines compatibility check for each candidate upgrade (network + node_modules); failures just leave that row unchecked. */
export async function collectCompat(text: string, pkgFile: string, r: ScanResult, s: Settings, eco: EcosystemAdapter = ecosystemById(r.ecosystem)): Promise<CompatMap> {
  const jobs = candidates(r, s, eco.versions);
  const out: CompatMap = new Map();
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, jobs.length) }, async () => {
      while (i < jobs.length) {
        const j = jobs[i++];
        const info = r.info.get(j.name);
        if (!info) continue;
        try {
          out.set(compatKey(j.name, j.target), await eco.compat({ text, pkgFile, name: j.name, target: j.target, info, registry: s.registry, trusted: s.trusted, installed: r.installed, infos: r.info }));
        } catch {
          /* leave unchecked */
        }
      }
    }),
  );
  return out;
}

/** Scan result -> report with compatibility verified, plus its Markdown. */
export async function generateUpgradeReport(text: string, pkgFile: string, r: ScanResult, findings: Finding[], s: Settings) {
  const eco = ecosystemById(r.ecosystem);
  const title = eco.projectName(text) ?? path.basename(path.dirname(pkgFile));
  const [compat, overrides] = await Promise.all([collectCompat(text, pkgFile, r, s, eco), eco.pin?.audit(text, pkgFile, r, s).catch(() => undefined)]);
  const report = buildUpgradeReport(r, findings, s, title, compat, overrides, eco);
  return { report, markdown: formatUpgradeReport(report, eco) };
}

function table(rows: ReportRow[]): string[] {
  const out = ['| Package | Current | Target | Type | Notes |', '| --- | --- | --- | --- | --- |'];
  for (const x of rows) {
    const notes = cell([...(x.fixesVuln ? [x.fixes.length ? `🔒 fixes ${x.fixes.join(', ')}` : '🔒 fixes a known vulnerability'] : []), ...x.notes].join('; '));
    out.push(`| ${x.name} | ${x.installed} | ${x.target} | ${x.kind} | ${notes} |`);
  }
  return out;
}

export function formatUpgradeReport(r: UpgradeReport, eco: EcosystemAdapter = ecosystemById(r.ecosystem)): string {
  const L: string[] = [`# Upgrade report: ${r.title}`, ''];
  const { safe, caution, major, security, deprecated, vulnerabilities } = r.summary;
  if (!r.rows.length && !r.deprecated.length && !r.vulns.length) {
    L.push(r.notes.length ? '_No upgrades could be reported._' : '✅ Everything is up to date.');
  } else {
    L.push(`- ✅ **${safe}** safe to upgrade now (no breaking changes expected)`);
    L.push(`- ⚠️ **${caution}** need caution`);
    L.push(`- 🚨 **${major}** major, potentially breaking`);
    const known = vulnerabilities.direct + vulnerabilities.transitive;
    L.push(`- 🛡️ **${known}** known ${known === 1 ? 'vulnerability' : 'vulnerabilities'} (${vulnerabilities.direct} direct, ${vulnerabilities.transitive} transitive)`);
    L.push(`- 🔒 **${security}** ${security === 1 ? 'upgrade fixes' : 'upgrades fix'} a known vulnerability`);
    L.push(`- 🗑️ **${deprecated}** deprecated ${deprecated === 1 ? 'package' : 'packages'} installed`);
  }

  if (r.vulns.length) {
    L.push('', '## 🛡️ Vulnerabilities', '', 'Every Vulnerability the scan found, one row per affected package version, with the direct dependencies that pull it in.', '');
    L.push('| Package | Severity | Advisories | Pulled in by | Fixed in | Fix |', '| --- | --- | --- | --- | --- | --- |');
    for (const v of r.vulns) {
      const fix = [...(v.fixes.length ? v.fixes : [`none: ${v.noFix}`]), ...(v.hint ? [`${r.pm}: ${v.hint}`] : [])].join('; ');
      // a direct copy can also be pulled in by other direct dependencies
      const by = v.direct ? ['direct', ...v.parents.filter((p) => p !== v.name)] : v.parents;
      L.push(`| ${cell(`${v.name}@${v.version}`)} | ${v.severity} | ${cell(v.advisories.join(', '))} | ${cell(by.join(', '))} | ${v.fixedIn ?? '–'} | ${cell(fix)} |`);
    }
  }

  const group = (title: string, blurb: string, rows: ReportRow[]) => {
    if (!rows.length) return;
    L.push('', `## ${title}`, '', blurb, '', ...table(rows), '', '```sh', ...eco.installCommands(r.pm, rows), '```');
  };
  group('✅ Safe to upgrade now', 'Patch releases and minor releases of stable (1.0.0+) packages. Semver promises no breaking changes, and no peer or engine conflicts were found.', r.rows.filter((x) => x.bucket === 'safe'));
  group('⚠️ Review before upgrading', '0.x minor releases (which may break) and upgrades with peer-dependency or Node-engine problems.', r.rows.filter((x) => x.bucket === 'caution'));
  group('🚨 Major upgrades (potentially breaking)', 'A new major version. Read the changelog before applying.', r.rows.filter((x) => x.bucket === 'major'));

  if (r.overrides && eco.pin) L.push(...eco.pin.formatAudit(r.overrides));

  if (r.deprecated.length) {
    L.push('', '## 🗑️ Deprecated packages', '');
    for (const d of r.deprecated) L.push(`- **${d.name}@${d.installed}**: ${d.message.replace(/\n/g, ' ')}`);
  }
  if (r.notes.length) {
    L.push('', '## Notes', '');
    for (const n of r.notes) L.push(`- ${n}`);
  }
  return L.join('\n') + '\n';
}
