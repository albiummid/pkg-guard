import { EcosystemAdapter, pinRange, rewriteRange } from '../ecosystems/adapter';
import { resolveAdapter } from '../ecosystems/registry';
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

function maxFixed(vs: Vuln[], gt: (a: string, b: string) => boolean): string | undefined {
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
function versionList(vs: Vuln[], compare: (a: string, b: string) => number): string {
  const all = [...new Set(vs.flatMap((v) => v.affectedAllowed ?? []))].sort(compare);
  return all.length > 4 ? `${all.slice(0, 4).join(', ')} and ${all.length - 4} more` : all.join(', ');
}

/** "p may be vulnerable (…)" for a dependency with nothing installed; names the affected Allowed versions when they were checked and are known. */
function guessedLead(name: string, range: string, installed: string | undefined, vs: Vuln[], compare: (a: string, b: string) => number): string {
  // only the Floor version was checked (Allowed versions not known): the version is the one guessed
  if (!vs.some((v) => v.affectedAllowed)) return `${name}@${installed ?? '?'} may be vulnerable (version guessed from ${range})`;
  const list = versionList(vs, compare);
  return `${name} may be vulnerable (version guessed from ${range}${list ? `, which allows affected ${list}` : ''})`;
}

/** The highest release of some versions (no prerelease tag), or the highest of them all when every one is a prerelease. */
function highestRelease(vs: string[], a: EcosystemAdapter): string {
  const releases = vs.filter((v) => !a.versions.isPrerelease(v));
  return (releases.length ? releases : vs).reduce((x, y) => (a.versions.compare(y, x) > 0 ? y : x));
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
function duplicatePart(e: DepEntry, d: DuplicateGroup, host: DuplicateGroup['hosts'][number], r: ScanResult, hits: Hit[], a: EcosystemAdapter): DuplicatePart {
  const total = d.versions.length;
  const pulled = host.versions;
  const vulnHits = hits.filter((h) => h.vuln.pkg === d.name && pulled.includes(h.vuln.version));
  const vulnerable = pulled.filter((v) => vulnHits.some((h) => h.vuln.version === v));
  const vulnText = vulnerable.map((v) => {
    const n = new Set(vulnHits.filter((h) => h.vuln.version === v).map((h) => h.vuln.id)).size;
    return `${d.name}@${v} (${n} known ${n === 1 ? 'vulnerability' : 'vulnerabilities'})`;
  });
  const level: Finding['level'] = vulnHits.length ? diagLevel(top(vulnHits.map((h) => h.vuln)).severity) : 'info';

  const max = highestRelease(d.versions, a);
  const own = r.entries.find((x) => x.name === d.name);
  const fixes: Fix[] = [];
  let reason = '';
  if (d.versions.some((v) => a.versions.series(v) !== a.versions.series(max))) {
    reason = `its copies are not caret-compatible (${[...new Set(d.versions)].join(', ')})`;
  } else if (!a.pin) {
    reason = `${a.id} has no way to pin a transitive version`;
  } else if (!own && !r.rootDeclared?.has(d.name)) {
    fixes.push({
      type: 'addOverride',
      section: r.pm.overrideSection,
      name: d.name,
      range: pinRange(a.pin, max),
      title: `Pin ${d.name} to ${pinRange(a.pin, max)} via ${r.pm.overrideSection} (one version for ${total} copies)`,
    });
  } else if (own) {
    // the bump is written on the package's own line; a Finding on another line only names it when that bump is offered
    const range = raisedRange(own, max, r, a);
    if (range && e.name === d.name) {
      fixes.push({ type: 'setVersion', range, title: `Update ${d.name} to ${range} (the highest copy; copies that accept it merge on install)` });
    } else if (range) {
      reason = `${d.name} is declared directly; its range is raised on its own line`;
    } else {
      reason = declinedReason(own, r, a);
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
const rewritable = (range: string, a: EcosystemAdapter): boolean => a.isRegistryRange(range) && !a.versions.isTagRange(range) && (!!a.versions.exactVersions || a.versions.floorVersion(range) !== null);

/**
 * The range a declared package takes to resolve to `max` (the highest copy), keeping its operator. Undefined when the range cannot be
 * rewritten, nothing is installed, or the installed copy already is `max`: only a bump that changes the resolved copy is offered.
 */
function raisedRange(entry: DepEntry, max: string, r: ScanResult, a: EcosystemAdapter): string | undefined {
  const installed = r.installed.get(entry.name);
  if (!rewritable(entry.range, a) || !installed || !a.versions.gt(max, installed)) return undefined;
  return rewriteRange(a.versions, entry.range, max);
}

/** Why a declared package gets no bump: its range cannot be rewritten, nothing is installed, or it already resolves to the highest copy. */
function declinedReason(entry: DepEntry, r: ScanResult, a: EcosystemAdapter): string {
  if (!rewritable(entry.range, a)) return `the range ${entry.range} cannot be raised automatically`;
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

/** The hit counts as one in the dependency itself: it is the vulnerable package, or it ships it (an image). */
export const isOwnHit = (h: Hit): boolean => h.path.length === 1 || !!h.bundled;

/** Most Advisories of one image that get their own ignore action: an image can have hundreds. */
const MAX_IGNORE_FIXES = 10;

/**
 * One Finding for every vulnerable package inside an image. The fixed versions are those of the packages, not of the image, so there is no
 * Update to offer here: a newer base image is its own Finding, and a rebuild of the same tag often has the fixes.
 */
function bundledFinding(e: DepEntry, version: string, hits: Hit[]): Finding {
  const vs = [...new Map(hits.map((h) => [`${h.vuln.id}|${h.vuln.pkg}`, h.vuln])).values()].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
  const byId = new Map<string, Vuln>();
  for (const v of vs) if (!byId.has(v.id)) byId.set(v.id, v);
  const unique = [...byId.values()];
  const worst = top(unique);
  const packages = new Set(vs.map((v) => v.pkg)).size;
  const fixable = new Set(vs.filter((v) => v.fixedIn).map((v) => v.id)).size;
  const image = e.name.includes(version) ? e.name : `${e.name}${version.startsWith('sha256:') ? '@' : ':'}${version}`;
  const lines = unique.slice(0, 6).map((v) => {
    const others = vs.filter((x) => x.id === v.id).length - 1;
    const where = `${v.pkg}@${v.version || '?'}${others ? ` and ${others} more ${others === 1 ? 'package' : 'packages'}` : ''}`;
    return `• ${LABEL[v.severity]} ${v.id}: ${where}${v.fixedIn ? ` (fixed in ${v.fixedIn})` : ''}: ${v.summary}`;
  });
  if (unique.length > 6) lines.push(`• …and ${unique.length - 6} more`);
  const count = `${unique.length} known ${unique.length === 1 ? 'vulnerability' : 'vulnerabilities'}`;
  return {
    kind: 'vuln',
    entry: e,
    level: diagLevel(worst.severity),
    code: worst.id,
    url: worst.url,
    message: `${image} has ${count} (${breakdown(unique)}) in ${packages} ${packages === 1 ? 'package' : 'packages'}. ` +
      (fixable ? `${fixable} ${fixable === 1 ? 'is' : 'are'} fixed in newer package versions: use a newer base image, or update the packages in the Dockerfile.` : `No fixed version known. ${mitigation(['using another base image'])}.`) + '\n' + lines.join('\n'),
    inline: `⚠ ${unique.length} vuln${unique.length === 1 ? '' : 's'} in the image${fixable ? '' : ' · no fix'}`,
    fixes: unique.slice(0, MAX_IGNORE_FIXES).map((v) => ({ type: 'ignoreAdvisory', id: v.id, title: `Ignore advisory ${v.id}` })),
    unfixed: !fixable,
    vulnerable: { name: e.name, version, count: unique.length, url: worst.url },
  };
}

export function buildFindings(r: ScanResult, s: Settings, now?: Date): Finding[] {
  const a = resolveAdapter({ ecosystem: r.ecosystem });
  const v = a.versions;
  const out: Finding[] = [];
  const hits = reportedHits(r, s, now);
  const suppressed = activeSuppressions(s, now).packages;
  const ignoredPackages = { has: (name: string) => suppressed.has(name) || suppressed.has(a.packageName?.(name) ?? name) };
  const overrideSection = r.pm.overrideSection;

  for (const e of r.entries) {
    const installed = r.installed.get(e.name);
    const info = r.info.get(e.name);
    const prefix = v.rangePrefix(e.range);
    const mine = hits.filter((h) => h.root === e.name);

    // --- vulnerable packages inside the dependency
    const bundled = mine.filter((h) => h.bundled);
    if (bundled.length) out.push(bundledFinding(e, installed ?? '?', bundled));

    // --- vulnerabilities in the dependency itself
    const direct = mine.filter((h) => h.path.length === 1).map((h) => h.vuln);
    let appliedTarget: string | undefined;
    if (direct.length) {
      const worst = top(direct);
      const need = maxFixed(direct, v.gt);
      const target = need ? a.registry.pickAtLeast(need, installed ?? need, info ?? null) : undefined;
      const fixes: Fix[] = [];
      appliedTarget = target;
      if (target) {
        const range = rewriteRange(v, e.range, target);
        // only advisories that name a fixed version are known to be fixed by the target
        const fixed = direct.filter((x) => x.fixedIn && v.compare(target, x.fixedIn) >= 0).length;
        fixes.push({ type: 'setVersion', range, title: `Update ${e.name} to ${range} (fixes ${fixed} ${fixed === 1 ? 'advisory' : 'advisories'})` });
      }
      for (const id of new Set(direct.map((v) => v.id))) fixes.push({ type: 'ignoreAdvisory', id, title: `Ignore advisory ${id}` });
      // without a lockfile or node_modules nothing is installed: the versions checked are the published ones the range allows
      const guessed = !v.exactVersions && r.installedFrom?.get(e.name) === 'floor';
      const count = `${direct.length} known ${direct.length === 1 ? 'vulnerability' : 'vulnerabilities'}`;
      out.push({
        kind: 'vuln',
        entry: e,
        level: diagLevel(worst.severity),
        code: worst.id,
        url: worst.url,
        message: (guessed ? `${guessedLead(e.name, e.range, installed, direct, v.compare)}: ${count}` :`${e.name}@${installed ?? '?'} has ${count}`) + ` (${breakdown(direct)})` +
          (need ? `. Fixed in ${need}.${noFixNote(direct)}` : `. No fixed version known. ${mitigation([`replacing ${e.name} with another package`])}.`) + '\n' + advisoryLines(direct),
        inline: (target ? `⚠ ${direct.length} vuln${direct.length === 1 ? '' : 's'} → ${rewriteRange(v, e.range, target)}` : `⚠ ${direct.length} vuln${direct.length === 1 ? '' : 's'}${need ? '' : ' · no fix'}`) + (guessed ? ' (range floor)' : ''),
        fixes,
        unfixed: !need,
        vulnerable: { name: e.name, version: installed ?? '?', count: direct.length, fixedIn: need, url: worst.url },
        target,
      });
    }

    // --- vulnerabilities pulled in transitively
    const groups = new Map<string, Hit[]>();
    for (const h of mine.filter((x) => !isOwnHit(x))) {
      const k = `${h.vuln.pkg}@${h.vuln.version}`;
      groups.set(k, [...(groups.get(k) ?? []), h]);
    }
    for (const hs of groups.values()) {
      const vs = [...new Map(hs.map((h) => [h.vuln.id, h.vuln])).values()];
      const worst = top(vs);
      const need = maxFixed(vs, v.gt);
      const p = hs[0].path;
      const fixes: Fix[] = [];
      // A Pin forces every copy of the package. It is not offered when that would drag a copy in another major along, or when the
      // package is also declared directly (npm refuses an override that disagrees with a direct dependency; fix that line instead).
      const others = (r.copies?.get(worst.pkg) ?? []).filter((c) => c !== worst.version);
      const declared = r.entries.some((x) => x.name === worst.pkg && !r.indirect?.has(x.name)) || !!r.rootDeclared?.has(worst.pkg);
      // a Pin keeps the vulnerable copy in its own major, so a fix that only exists in a newer major needs the parent upgraded instead
      const newMajor = !!need && v.crossesMajor(worst.version, need);
      const pinnable = !!a.pin && !!need && !newMajor && !declared && !others.some((c) => v.major(c) !== v.major(need));
      if (need && pinnable) {
        const range = pinRange(a.pin, need);
        // a Pin fixes the advisories whose fixed version the pinned version reaches, as the direct path counts them
        const fixed = vs.filter((x) => x.fixedIn && v.compare(need, x.fixedIn) >= 0).length;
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
            ? `. No fixed version known. ${mitigation([declared || !a.pin ? undefined : `pinning ${worst.pkg} to a version the advisory does not affect`, `replacing ${p[0]}`])}.`
            : (!newMajor ? `. Fixed in ${need}.` : `. Pin not offered: fixed only in ${need} (a new major); upgrade the parent ${p[0]}.`) + noFixNote(vs)) + '\n' + advisoryLines(vs),
        inline: `⚠ ${worst.pkg} ${vs.length} vuln${vs.length === 1 ? '' : 's'}${pinnable ? ` → ${pinRange(a.pin, need!)}` : need ? '' : ' · no fix'}`,
        fixes,
        unfixed: !need,
        vulnerable: { name: worst.pkg, version: worst.version || '?', count: vs.length, fixedIn: need, url: worst.url },
      });
    }

    // --- the same package installed more than once, reached through this dependency
    // a package the user ignored (ignoredPackages, the legacy setting) hides its duplicate versions too
    const dupParts = (r.duplicates ?? []).filter((d) => !ignoredPackages.has(d.name)).flatMap((d) => {
      const host = d.hosts.find((x) => x.name === e.name);
      return host ? [duplicatePart(e, d, host, r, hits, a)] : [];
    });
    if (dupParts.length) out.push(duplicateFinding(e, dupParts));

    // --- node_modules / lockfile out of step with the declared range
    if (s.checkSync && !ignoredPackages.has(e.name) && a.isRegistryRange(e.range) && !v.isTagRange(e.range)) {
      const from = r.installedFrom?.get(e.name);
      const unsynced = a.outOfSync(e, r);
      const base = v.exactVersions ? null : v.floorVersion(e.range);
      if (unsynced) {
        out.push({
          kind: 'unsynced',
          entry: e,
          level: 'warning',
          message: unsynced.message,
          inline: unsynced.inline,
          fixes: [{ type: 'install', title: `Run \`${r.pm.installCmd}\`` }],
        });
      } else if (installed && base && (prefix === '^' || prefix === '~') && (from === 'lock' || from === 'node_modules') && v.gt(installed, base) && v.satisfies(installed, e.range)) {
        out.push({
          kind: 'stale',
          entry: e,
          level: 'info',
          message: `${e.name}: ${installed} is installed but ${a.manifestNames[0]} still says ${e.range}`,
          inline: `≡ ${installed} installed`,
          fixes: [
            { type: 'setVersion', range: rewriteRange(v, e.range, installed), title: `Set ${e.name} range to ${rewriteRange(v, e.range, installed)} (matches installed)` },
            { type: 'ignorePackage', name: e.name, title: `Don't suggest updates for ${e.name}` },
          ],
        });
      }
    }

    // --- the digest: moving tags, and pins that are out of date
    if (s.enableOutdated && a.digests && !ignoredPackages.has(e.name)) out.push(...a.digests.findings(e, r, s));

    // --- the framework's release line has ended: its authors have retired it, as they would by deprecating it
    const ended = r.framework?.endOfLife;
    if (ended?.package === e.name && s.enableOutdated && !ignoredPackages.has(e.name)) {
      const since = ended.since ? ` on ${ended.since}` : '';
      out.push({ kind: 'deprecated', entry: e, level: 'warning', message: `${ended.release} reached end of life${since}: it gets no more security fixes. Plan an upgrade.`, inline: '⚠ end of life', fixes: [] });
    }

    // --- updates / deprecation. Not for a Floor version: nothing is installed, so the copy is only a guess and its status is unknown.
    if (!s.enableOutdated || !installed || !info || r.installedFrom?.get(e.name) === 'floor' || ignoredPackages.has(e.name)) continue;
    const dep = info.deprecated[installed];
    if (dep) {
      out.push({ kind: 'deprecated', entry: e, level: 'warning', message: `${e.name}@${installed} is deprecated: ${dep}`, inline: '⚠ deprecated', fixes: [] });
    }
    // an indirect entry is moved by the dependency that needs it, so it gets no Update of its own
    const sug = r.indirect?.has(e.name) ? {} as ReturnType<typeof a.registry.suggest> : a.registry.suggest(installed, info);
    /** What the Update to a version writes, and what to say about it. */
    const updateTo = (version: string): { range: string; fix?: string; note: string } => {
      const u = a.digests?.update(e, version, info);
      const range = rewriteRange(v, e.range, version);
      return { range, fix: u ? u.range : range, note: u?.note ? `; ${u.note}` : '' };
    };
    const ignore: Fix = { type: 'ignorePackage', name: a.packageName?.(e.name) ?? e.name, title: `Don't suggest updates for ${a.packageName?.(e.name) ?? e.name}` };
    if (sug.inMajor && !(appliedTarget && v.compare(sug.inMajor, appliedTarget) <= 0)) {
      const kind = v.diffKind(installed, sug.inMajor)!;
      const { range, fix, note } = updateTo(sug.inMajor);
      out.push({
        kind: 'outdated',
        entry: e,
        level: 'info',
        message: `${e.name}: ${kind} update available ${installed} → ${sug.inMajor}${note}`,
        inline: `↑ ${sug.inMajor}`,
        target: sug.inMajor,
        fixes: [
          ...(fix !== undefined ? [{ type: 'setVersion', range: fix, title: `Update ${e.name} to ${range} (${kind})` } as const] : []),
          ignore,
        ],
      });
    }
    if (sug.nextMajor && s.showMajorUpdates) {
      const { range, fix, note } = updateTo(sug.nextMajor);
      out.push({
        kind: 'outdated',
        entry: e,
        level: 'info',
        message: `${e.name}: major update available ${installed} → ${sug.nextMajor} (check the changelog for breaking changes)${note}`,
        inline: `⇡ ${sug.nextMajor} major`,
        target: sug.nextMajor,
        fixes: [
          ...(fix !== undefined ? [{ type: 'setVersion', range: fix, major: true, title: `Update ${e.name} to ${range} (MAJOR)` } as const] : []),
          ignore,
        ],
      });
    }
  }
  // A range written somewhere else (Cargo's `workspace = true`) has no text on this line to rewrite: its adapter gives it an empty version span inside the line, and no Update is offered there.
  const editable = (e: DepEntry): boolean => !!a.digests || e.range === '' || e.versionStart !== e.versionEnd || e.versionStart === 0;
  return out.map((f) => (editable(f.entry) ? f : { ...f, fixes: f.fixes.filter((x) => x.type !== 'setVersion') }));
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
