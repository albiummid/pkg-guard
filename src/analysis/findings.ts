import { pickAtLeast, suggest } from '../sources/registry';
import { SKIP_RANGE } from './scan';
import { satisfies } from '../versions/satisfies';
import { baseVersion, compare, crossesMajor, diffKind, gt, isTagRange, major, parse, prefixOf } from '../versions/semver';
import { DuplicateGroup, Hit, SEVERITY_RANK, Severity, Vuln } from '../types/index';
import { DepEntry, Finding, Fix, ScanResult, Settings } from '../types';
import { activeSuppressions } from './suppressions';

const LABEL: Record<Severity, string> = { critical: 'CRITICAL', high: 'HIGH', moderate: 'MODERATE', low: 'LOW', unknown: 'UNKNOWN' };

function top(vs: Vuln[]): Vuln {
  return vs.reduce((a, b) => (SEVERITY_RANK[b.severity] > SEVERITY_RANK[a.severity] ? b : a));
}

function breakdown(vs: Vuln[]): string {
  const c = new Map<Severity, number>();
  for (const v of vs) c.set(v.severity, (c.get(v.severity) ?? 0) + 1);
  return (['critical', 'high', 'moderate', 'low', 'unknown'] as Severity[])
    .filter((k) => c.has(k))
    .map((k) => `${c.get(k)} ${k}`)
    .join(', ');
}

function diagLevel(s: Severity): Finding['level'] {
  return s === 'critical' || s === 'high' ? 'error' : s === 'low' ? 'info' : 'warning';
}

/**
 * Mitigation hints for an Unfixed Finding: the ways to act on it without a fixed version. Text only, not a Fix. Ignoring the
 * advisory is always last, since it is the one action offered as a button (see the Fix list).
 */
function mitigation(options: Array<string | undefined>): string {
  const steps = options.filter((x): x is string => !!x);
  return `Mitigate by ${[...steps, 'ignoring the advisory if it does not affect this project'].join(', or ')}`;
}

/** In a Finding that names a fixed version, the advisories it cannot fix are counted, so the message does not imply they are fixed. */
function noFixNote(vs: Vuln[]): string {
  const n = vs.filter((v) => !v.fixedIn).length;
  return n ? ` ${n} ${n === 1 ? 'advisory has' : 'advisories have'} no fixed version.` : '';
}

function maxFixed(vs: Vuln[]): string | undefined {
  let m: string | undefined;
  for (const v of vs) if (v.fixedIn && (!m || gt(v.fixedIn, m))) m = v.fixedIn;
  return m;
}

function advisoryLines(vs: Vuln[]): string {
  const sorted = [...vs].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
  const lines = sorted.slice(0, 6).map((v) => `• ${LABEL[v.severity]} ${v.id}: ${v.summary}`);
  if (sorted.length > 6) lines.push(`• …and ${sorted.length - 6} more`);
  return lines.join('\n');
}

/** The affected Allowed versions of a dependency checked with nothing installed, oldest first ("1.0.1, 1.0.2 and 3 more"). */
function versionList(vs: Vuln[]): string {
  const all = [...new Set(vs.flatMap((v) => v.affectedAllowed ?? []))].sort(compare);
  return all.length > 4 ? `${all.slice(0, 4).join(', ')} and ${all.length - 4} more` : all.join(', ');
}

/** "p may be vulnerable (…)" for a dependency with nothing installed; names the affected Allowed versions when they were checked and are known. */
function guessedLead(name: string, range: string, installed: string | undefined, vs: Vuln[]): string {
  // only the Floor version was checked (Allowed versions not known): the version is the one guessed
  if (!vs.some((v) => v.affectedAllowed)) return `${name}@${installed ?? '?'} may be vulnerable (version guessed from ${range})`;
  const list = versionList(vs);
  return `${name} may be vulnerable (version guessed from ${range}${list ? `, which allows affected ${list}` : ''})`;
}

/** The series a caret range (`^x`) accepts: 1.x, 0.4.x, or exactly 0.0.x. A prerelease belongs to its release. */
function caretSeries(v: string): string | null {
  const p = parse(v);
  if (!p) return null;
  return p.major > 0 ? `${p.major}` : p.minor > 0 ? `0.${p.minor}` : `0.0.${p.patch}`;
}

/** The highest release of some versions (no prerelease tag), or the highest of them all when every one is a prerelease. */
function highestRelease(vs: string[]): string {
  const releases = vs.filter((v) => !parse(v)?.pre);
  return (releases.length ? releases : vs).reduce((a, b) => (compare(b, a) > 0 ? b : a));
}

/** One Duplicate versions part for a direct dependency line: a package installed in several versions that this dependency reaches. */
interface DuplicatePart {
  message: string;
  level: Finding['level'];
  inline: string;
  fixes: Fix[];
}

const LEVEL_RANK: Record<Finding['level'], number> = { info: 0, warning: 1, error: 2 };

/**
 * The part of a Duplicate versions Finding for one package. Vulnerable copies this dependency reaches are named, and the level is the
 * worst of them (info when none is vulnerable). A dedupe offers a Pin to one version, when every copy is caret-compatible with the
 * highest release and the project does not declare the package. A package the project declares itself gets a range bump on its own
 * line instead, when that line is the one this Finding is on.
 */
function duplicatePart(e: DepEntry, d: DuplicateGroup, host: DuplicateGroup['hosts'][number], r: ScanResult, hits: Hit[]): DuplicatePart {
  const total = d.versions.length;
  const pulled = host.versions;
  const vulnHits = hits.filter((h) => h.vuln.pkg === d.name && pulled.includes(h.vuln.version));
  const vulnerable = pulled.filter((v) => vulnHits.some((h) => h.vuln.version === v));
  const vulnText = vulnerable.map((v) => {
    const n = new Set(vulnHits.filter((h) => h.vuln.version === v).map((h) => h.vuln.id)).size;
    return `${d.name}@${v} (${n} known ${n === 1 ? 'vulnerability' : 'vulnerabilities'})`;
  });
  const level: Finding['level'] = vulnHits.length ? diagLevel(top(vulnHits.map((h) => h.vuln)).severity) : 'info';

  const max = highestRelease(d.versions);
  const own = r.entries.find((x) => x.name === d.name);
  const fixes: Fix[] = [];
  let reason = '';
  if (d.versions.some((v) => caretSeries(v) !== caretSeries(max))) {
    reason = `its copies are not caret-compatible (${[...new Set(d.versions)].join(', ')})`;
  } else if (!own && !r.rootDeclared?.has(d.name)) {
    fixes.push({
      type: 'addOverride',
      section: r.pm.overrideSection,
      name: d.name,
      range: `^${max}`,
      title: `Pin ${d.name} to ^${max} via ${r.pm.overrideSection} (one version for ${total} copies)`,
    });
  } else if (own) {
    // the bump is written on the package's own line; a Finding on another line only names it when that bump is offered
    const range = raisedRange(own, max, r);
    if (range && e.name === d.name) {
      fixes.push({ type: 'setVersion', range, title: `Update ${d.name} to ${range} (the highest copy; copies that accept it merge on install)` });
    } else if (range) {
      reason = `${d.name} is declared directly; its range is raised on its own line`;
    } else {
      reason = declinedReason(own, r);
    }
  } else {
    reason = 'the workspace root declares it';
  }
  return {
    message:
      `${d.name} is installed in ${total} versions (${d.versions.join(', ')}); ${e.name} pulls in ${pulled.join(', ')}.` +
      (vulnText.length ? ` Vulnerable: ${vulnText.join(', ')}.` : '') +
      (fixes.length ? '' : ` No fix offered: ${reason}.`),
    level,
    inline: `${d.name} ×${total}` + (vulnerable.length ? ` (${vulnerable.length} vulnerable)` : ''),
    fixes: [...fixes, { type: 'ignorePackage', name: d.name, title: `Ignore ${d.name} (hides its duplicate and update findings)` }],
  };
}

/** A declared range the bump can rewrite: a plain caret, tilde, >= or exact version, not a union, tag, workspace, git or alias. */
const rewritable = (range: string): boolean => !SKIP_RANGE.test(range) && !isTagRange(range) && baseVersion(range) !== null;

/**
 * The range a declared package takes to resolve to `max` (the highest copy), keeping its operator. Undefined when the range cannot be
 * rewritten, nothing is installed, or the installed copy already is `max`: only a bump that changes the resolved copy is offered.
 */
function raisedRange(entry: DepEntry, max: string, r: ScanResult): string | undefined {
  const installed = r.installed.get(entry.name);
  if (!rewritable(entry.range) || !installed || !gt(max, installed)) return undefined;
  return prefixOf(entry.range) + max;
}

/** Why a declared package gets no bump: its range cannot be rewritten, nothing is installed, or it already resolves to the highest copy. */
function declinedReason(entry: DepEntry, r: ScanResult): string {
  if (!rewritable(entry.range)) return `the range ${entry.range} cannot be raised automatically`;
  if (!r.installed.get(entry.name)) return `nothing is installed for ${entry.name}`;
  return 'the declared range already resolves to the highest copy';
}

/** One Duplicate versions Finding per dependency line, grouping every package of the kind on it (see GLOSSARY, Finding). */
function duplicateFinding(e: DepEntry, parts: DuplicatePart[]): Finding {
  const level = parts.reduce<Finding['level']>((a, p) => (LEVEL_RANK[p.level] > LEVEL_RANK[a] ? p.level : a), 'info');
  return {
    kind: 'duplicate',
    entry: e,
    level,
    message: parts.map((p) => p.message).join('\n'),
    inline: '⧉ ' + parts.map((p) => p.inline).join(' · '),
    fixes: parts.flatMap((p) => p.fixes),
  };
}

/** The hits the Findings report: those at or above the minimum Severity whose Advisory is not ignored at `now`. */
export function reportedHits(r: ScanResult, s: Settings, now?: Date): Hit[] {
  const reported = reportable(s, now);
  return r.hits.filter((h) => reported(h.vuln));
}

/** Whether an Advisory passes the minimum Severity and is not suppressed at `now` (by id or alias). */
export function reportable(s: Settings, now?: Date): (v: Vuln) => boolean {
  const minRank = SEVERITY_RANK[s.minSeverity];
  const ignored = activeSuppressions(s, now).advisories;
  // an advisory with no rating is never filtered out by the minimum: hiding what nobody has rated would hide malware records too
  return (v) => (v.severity === 'unknown' || SEVERITY_RANK[v.severity] >= minRank) && !ignored.has(v.id) && !v.aliases?.some((a) => ignored.has(a));
}

export function buildFindings(r: ScanResult, s: Settings, now?: Date): Finding[] {
  const out: Finding[] = [];
  const hits = reportedHits(r, s, now);
  const ignoredPackages = activeSuppressions(s, now).packages;
  const overrideSection = r.pm.overrideSection;

  for (const e of r.entries) {
    const installed = r.installed.get(e.name);
    const info = r.info.get(e.name);
    const prefix = prefixOf(e.range);
    const mine = hits.filter((h) => h.root === e.name);

    // --- vulnerabilities in the dependency itself
    const direct = mine.filter((h) => h.path.length === 1).map((h) => h.vuln);
    let appliedTarget: string | undefined;
    if (direct.length) {
      const worst = top(direct);
      const need = maxFixed(direct);
      const target = need ? pickAtLeast(need, installed ?? need, info ?? null) : undefined;
      const fixes: Fix[] = [];
      appliedTarget = target;
      if (target) {
        const range = prefix + target;
        // only advisories that name a fixed version are known to be fixed by the target
        const fixed = direct.filter((v) => v.fixedIn && compare(target, v.fixedIn) >= 0).length;
        fixes.push({ type: 'setVersion', range, title: `Update ${e.name} to ${range} (fixes ${fixed} ${fixed === 1 ? 'advisory' : 'advisories'})` });
      }
      for (const id of new Set(direct.map((v) => v.id))) fixes.push({ type: 'ignoreAdvisory', id, title: `Ignore advisory ${id}` });
      // without a lockfile or node_modules nothing is installed: the versions checked are the published ones the range allows
      const guessed = r.installedFrom?.get(e.name) === 'floor';
      const count = `${direct.length} known ${direct.length === 1 ? 'vulnerability' : 'vulnerabilities'}`;
      out.push({
        kind: 'vuln',
        entry: e,
        level: diagLevel(worst.severity),
        code: worst.id,
        url: worst.url,
        message: (guessed ? `${guessedLead(e.name, e.range, installed, direct)}: ${count}` :`${e.name}@${installed ?? '?'} has ${count}`) + ` (${breakdown(direct)})` +
          (need ? `. Fixed in ${need}.${noFixNote(direct)}` : `. No fixed version known. ${mitigation([`replacing ${e.name} with another package`])}.`) + '\n' + advisoryLines(direct),
        inline: (target ? `⚠ ${direct.length} vuln${direct.length === 1 ? '' : 's'} → ${prefix + target}` : `⚠ ${direct.length} vuln${direct.length === 1 ? '' : 's'}${need ? '' : ' · no fix'}`) + (guessed ? ' (range floor)' : ''),
        fixes,
        unfixed: !need,
      });
    }

    // --- vulnerabilities pulled in transitively
    const groups = new Map<string, Hit[]>();
    for (const h of mine.filter((x) => x.path.length > 1)) {
      const k = `${h.vuln.pkg}@${h.vuln.version}`;
      groups.set(k, [...(groups.get(k) ?? []), h]);
    }
    for (const hs of groups.values()) {
      const vs = [...new Map(hs.map((h) => [h.vuln.id, h.vuln])).values()];
      const worst = top(vs);
      const need = maxFixed(vs);
      const p = hs[0].path;
      const fixes: Fix[] = [];
      // A Pin forces every copy of the package. It is not offered when that would drag a copy in another major along, or when the
      // package is also declared directly (npm refuses an override that disagrees with a direct dependency; fix that line instead).
      const others = (r.copies?.get(worst.pkg) ?? []).filter((v) => v !== worst.version);
      const declared = r.entries.some((x) => x.name === worst.pkg) || !!r.rootDeclared?.has(worst.pkg);
      // a Pin keeps the vulnerable copy in its own major, so a fix that only exists in a newer major needs the parent upgraded instead
      const newMajor = !!need && crossesMajor(worst.version, need);
      const pinnable = !!need && !newMajor && !declared && !others.some((v) => major(v) !== major(need));
      if (need && pinnable) {
        const range = `^${need}`;
        // a Pin fixes the advisories whose fixed version the pinned version reaches, as the direct path counts them
        const fixed = vs.filter((v) => v.fixedIn && compare(need, v.fixedIn) >= 0).length;
        fixes.push({
          type: 'addOverride',
          section: overrideSection,
          name: worst.pkg,
          range,
          title: `Pin ${worst.pkg} to ${range} via ${overrideSection} (fixes ${fixed} ${fixed === 1 ? 'advisory' : 'advisories'})`,
        });
      }
      for (const id of vs.map((v) => v.id)) fixes.push({ type: 'ignoreAdvisory', id, title: `Ignore advisory ${id}` });
      out.push({
        kind: 'transitive',
        entry: e,
        level: diagLevel(worst.severity) === 'error' ? 'warning' : diagLevel(worst.severity),
        code: worst.id,
        url: worst.url,
        message: `Transitive: ${worst.pkg}@${worst.version || '?'} (via ${p.join(' › ')}) has ${vs.length} known ${vs.length === 1 ? 'vulnerability' : 'vulnerabilities'} (${breakdown(vs)})` +
          (!need
            ? `. No fixed version known. ${mitigation([declared ? undefined : `pinning ${worst.pkg} to a version the advisory does not affect`, `replacing ${p[0]}`])}.`
            : (!newMajor ? `. Fixed in ${need}.` : `. Pin not offered: fixed only in ${need} (a new major); upgrade the parent ${p[0]}.`) + noFixNote(vs)) + '\n' + advisoryLines(vs),
        inline: `⚠ ${worst.pkg} ${vs.length} vuln${vs.length === 1 ? '' : 's'}${pinnable ? ` → ^${need}` : need ? '' : ' · no fix'}`,
        fixes,
        unfixed: !need,
      });
    }

    // --- the same package installed more than once, reached through this dependency
    // a package the user ignored (ignoredPackages, the legacy setting) hides its duplicate versions too
    const dupParts = (r.duplicates ?? []).filter((d) => !ignoredPackages.has(d.name)).flatMap((d) => {
      const host = d.hosts.find((x) => x.name === e.name);
      return host ? [duplicatePart(e, d, host, r, hits)] : [];
    });
    if (dupParts.length) out.push(duplicateFinding(e, dupParts));

    // --- node_modules / lockfile out of step with the declared range
    if (s.checkSync && !ignoredPackages.has(e.name) && !SKIP_RANGE.test(e.range) && !isTagRange(e.range)) {
      const disk = r.onDisk?.get(e.name);
      const from = r.installedFrom?.get(e.name);
      const locked = from === 'lock' ? installed : undefined;
      const why =
        !r.hasNodeModules || e.section === 'optionalDependencies' ? undefined
        : !disk ? 'is not installed'
        : !satisfies(disk, e.range) ? `has ${disk} installed, which doesn't satisfy ${e.range}`
        : locked && !satisfies(locked, e.range) ? `is locked at ${locked}, which doesn't satisfy ${e.range}`
        : locked && locked !== disk ? `has ${disk} in node_modules but ${locked} in the lockfile`
        : undefined;
      const base = baseVersion(e.range);
      if (why) {
        out.push({
          kind: 'unsynced',
          entry: e,
          level: 'warning',
          message: `${e.name} ${why}. Run ${r.pm.installCmd} to sync node_modules with package.json.`,
          inline: disk ? `⟳ ${disk} installed` : '⟳ not installed',
          fixes: [{ type: 'install', title: `Run \`${r.pm.installCmd}\`` }],
        });
      } else if (installed && base && (prefix === '^' || prefix === '~') && (from === 'lock' || from === 'node_modules') && gt(installed, base) && satisfies(installed, e.range)) {
        out.push({
          kind: 'stale',
          entry: e,
          level: 'info',
          message: `${e.name}: ${installed} is installed but package.json still says ${e.range}`,
          inline: `≡ ${installed} installed`,
          fixes: [
            { type: 'setVersion', range: prefix + installed, title: `Set ${e.name} range to ${prefix + installed} (matches installed)` },
            { type: 'ignorePackage', name: e.name, title: `Don't suggest updates for ${e.name}` },
          ],
        });
      }
    }

    // --- updates / deprecation. Not for a Floor version: nothing is installed, so the copy is only a guess and its status is unknown.
    if (!s.enableOutdated || !installed || !info || r.installedFrom?.get(e.name) === 'floor' || ignoredPackages.has(e.name)) continue;
    const dep = info.deprecated[installed];
    if (dep) {
      out.push({ kind: 'deprecated', entry: e, level: 'warning', message: `${e.name}@${installed} is deprecated: ${dep}`, inline: '⚠ deprecated', fixes: [] });
    }
    const sug = suggest(installed, info);
    if (sug.inMajor && !(appliedTarget && compare(sug.inMajor, appliedTarget) <= 0)) {
      const kind = diffKind(installed, sug.inMajor)!;
      const range = prefix + sug.inMajor;
      out.push({
        kind: 'outdated',
        entry: e,
        level: 'info',
        message: `${e.name}: ${kind} update available ${installed} → ${sug.inMajor}`,
        inline: `↑ ${sug.inMajor}`,
        fixes: [
          { type: 'setVersion', range, title: `Update ${e.name} to ${range} (${kind})` },
          { type: 'ignorePackage', name: e.name, title: `Don't suggest updates for ${e.name}` },
        ],
      });
    }
    if (sug.nextMajor && s.showMajorUpdates) {
      const range = prefix + sug.nextMajor;
      out.push({
        kind: 'outdated',
        entry: e,
        level: 'info',
        message: `${e.name}: major update available ${installed} → ${sug.nextMajor} (check the changelog for breaking changes)`,
        inline: `⇡ ${sug.nextMajor} major`,
        fixes: [
          { type: 'setVersion', range, major: true, title: `Update ${e.name} to ${range} (MAJOR)` },
          { type: 'ignorePackage', name: e.name, title: `Don't suggest updates for ${e.name}` },
        ],
      });
    }
  }
  return out;
}

export type AttentionKind = 'vuln' | 'transitive' | 'deprecated' | 'unsynced';
export type AttentionCounts = Record<AttentionKind, number>;

export interface AttentionResult {
  entries: DepEntry[];
  counts: AttentionCounts;
}

const ATTENTION_KIND_ORDER: Record<AttentionKind, number> = {
  vuln: 0,
  transitive: 1,
  deprecated: 2,
  unsynced: 3,
};

const LEVEL_ORDER: Record<Finding['level'], number> = {
  error: 0,
  warning: 1,
  info: 2,
};

interface AttentionRank {
  kind: AttentionKind;
  kindRank: number;
  levelRank: number;
}

function compareRank(a: AttentionRank, b: AttentionRank): number {
  return a.kindRank - b.kindRank || a.levelRank - b.levelRank;
}

/**
 * Dependencies that need action (vuln, transitive, deprecated, unsynced), sorted by
 * most serious finding kind then severity level (error, warning, info), preserving
 * declaration order on ties. Each dependency is counted once under its most serious kind.
 */
export function needsAttention(entries: DepEntry[], findings: Finding[]): AttentionResult {
  const best = new Map<string, AttentionRank>();
  for (const f of findings) {
    if (!Object.hasOwn(ATTENTION_KIND_ORDER, f.kind)) continue;
    const kind = f.kind as AttentionKind;
    const rank: AttentionRank = { kind, kindRank: ATTENTION_KIND_ORDER[kind], levelRank: LEVEL_ORDER[f.level] };
    const key = `${f.entry.section}:${f.entry.name}`;
    const prev = best.get(key);
    if (!prev || compareRank(rank, prev) < 0) best.set(key, rank);
  }

  const counts: AttentionCounts = { vuln: 0, transitive: 0, deprecated: 0, unsynced: 0 };
  const matched: DepEntry[] = [];
  for (const e of entries) {
    const rank = best.get(`${e.section}:${e.name}`);
    if (!rank) continue;
    matched.push(e);
    counts[rank.kind] += 1;
  }

  matched.sort((a, b) => compareRank(best.get(`${a.section}:${a.name}`)!, best.get(`${b.section}:${b.name}`)!));
  return { entries: matched, counts };
}

const ATTENTION_LABELS: ReadonlyArray<[AttentionKind, string]> = [
  ['vuln', 'vulnerable'],
  ['transitive', 'transitive'],
  ['deprecated', 'deprecated'],
  ['unsynced', 'out of sync'],
];

/** Formats the total and non-zero per-kind breakdown, e.g. "5 · 2 vulnerable · 1 deprecated · 2 out of sync". */
export function attentionSummary(result: AttentionResult): string {
  const parts = ATTENTION_LABELS.filter(([k]) => result.counts[k] > 0).map(([k, label]) => `${result.counts[k]} ${label}`);
  return [String(result.entries.length), ...parts].join(' · ');
}
