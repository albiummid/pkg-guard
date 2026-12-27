import { osvBase } from './endpoints';
import type { VersionScheme } from '../ecosystems/adapter';
import { DEFAULT_ECOSYSTEM, defaultAdapter } from '../ecosystems/registry';
import { Severity, Vuln } from '../types/index';

/**
 * What the OSV client needs of an ecosystem: the name OSV.dev knows it by, and how its versions order (the ranges of an Advisory
 * are evaluated in that order). An EcosystemAdapter fits; a caller that names none gets the default ecosystem's.
 */
export interface OsvEcosystem {
  id: string;
  versions: Pick<VersionScheme, 'compare'>;
}

const TTL = 6 * 60 * 60 * 1000;
const MAX_PAGES = 50;
const idCache = new Map<string, { t: number; ids: string[]; truncated: boolean }>();
/** Advisory details by id, with the time they were fetched: they expire like the ids do, so a changed advisory is picked up. */
const detailCache = new Map<string, { at: number; value: any }>();
/** Requests in flight, so concurrent scans (a monorepo refresh) ask OSV once. */
const idInflight = new Map<string, Promise<void>>();
const detailInflight = new Map<string, Promise<void>>();

export function clearOsvCache(): void {
  idCache.clear();
  detailCache.clear();
}

export function normSeverity(s: unknown): Severity {
  switch (String(s ?? '').toUpperCase()) {
    case 'CRITICAL':
      return 'critical';
    case 'HIGH':
      return 'high';
    case 'MODERATE':
    case 'MEDIUM':
      return 'moderate';
    case 'LOW':
      return 'low';
    default:
      return 'unknown';
  }
}

const roundUp = (x: number): number => {
  const i = Math.round(x * 100000);
  return i % 10000 === 0 ? i / 100000 : (Math.floor(i / 10000) + 1) / 10;
};

/** Base score of a CVSS v3.x vector; undefined for anything else (v4, malformed). */
export function cvssScore(vector: string): number | undefined {
  const m = /^CVSS:3\.[01]\/(.+)$/.exec(vector.trim());
  if (!m) return undefined;
  const v: Record<string, string> = {};
  for (const part of m[1].split('/')) {
    const [k, val] = part.split(':');
    v[k] = val;
  }
  const changed = v.S === 'C';
  if (v.S !== 'C' && v.S !== 'U') return undefined;
  const AV = ({ N: 0.85, A: 0.62, L: 0.55, P: 0.2 } as Record<string, number>)[v.AV];
  const AC = ({ L: 0.77, H: 0.44 } as Record<string, number>)[v.AC];
  const PR = ({ N: 0.85, L: changed ? 0.68 : 0.62, H: changed ? 0.5 : 0.27 } as Record<string, number>)[v.PR];
  const UI = ({ N: 0.85, R: 0.62 } as Record<string, number>)[v.UI];
  const cia = (k: string) => ({ H: 0.56, L: 0.22, N: 0 } as Record<string, number>)[v[k]];
  const [C, I, A] = [cia('C'), cia('I'), cia('A')];
  if ([AV, AC, PR, UI, C, I, A].some((x) => x === undefined)) return undefined;
  const iss = 1 - (1 - C) * (1 - I) * (1 - A);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15) : 6.42 * iss;
  if (impact <= 0) return 0;
  const exploitability = 8.22 * AV * AC * PR * UI;
  return roundUp(Math.min(changed ? 1.08 * (impact + exploitability) : impact + exploitability, 10));
}

/** The rated severity when the advisory has one; malware is critical; otherwise the CVSS v3 score; otherwise unknown. */
export function severityOf(d: any): Severity {
  const rated = normSeverity(d?.database_specific?.severity);
  if (rated !== 'unknown') return rated;
  if (String(d?.id ?? '').startsWith('MAL-')) return 'critical';
  for (const s of d?.severity ?? []) {
    const score = typeof s?.score === 'string' ? cvssScore(s.score) : undefined;
    if (score !== undefined) return score >= 9 ? 'critical' : score >= 7 ? 'high' : score >= 4 ? 'moderate' : 'low';
  }
  return 'unknown';
}

/** Version an OSV range event stands for ("0" is below every version). */
const eventVersion = (ev: any): string | undefined => ev.introduced ?? ev.fixed ?? ev.last_affected;

/**
 * PyPI (ECOSYSTEM) pre-releases such as "6.0a1" or "1.9rc2" do not parse as semver, and an unparseable string compares equal to
 * everything, so an "introduced": "6.0a1" event opened its range for every version. Rewrite them into semver pre-release form
 * ("6.0-a.1") so they order before the release. Seen in PYSEC-2026-4035 (django), where 5.2.17 was reported as affected.
 * Only for the default ecosystem's semver order: a scheme of its own (PEP 440) has to see the versions as they are written.
 */
const ordered = (v: string): string => v.replace(/^(\d+(?:\.\d+)*)(a|b|rc)(\d+)$/i, '$1-$2.$3');
const cmpOf = (eco: OsvEcosystem) => (a: string, b: string): number => (eco.id === DEFAULT_ECOSYSTEM ? eco.versions.compare(ordered(a), ordered(b)) : eco.versions.compare(a, b));

/**
 * The `affected` entries that describe `name`. An Advisory can cover several ecosystems with a package of the same name, so the
 * entries of this one are used when there are any; otherwise every entry of the name.
 */
function entriesFor(affected: any[] | undefined, name: string, eco: OsvEcosystem): any[] {
  const named = (affected ?? []).filter((a) => a.package?.name === name);
  const own = named.filter((a) => a.package.ecosystem === eco.id);
  return own.length ? own : named;
}

/**
 * Where `version` of `name` falls in the SEMVER / ECOSYSTEM ranges of an OSV `affected` list (the explicit `versions` lists are not
 * looked at). `inRange` when a range covers it; `fixed` is the version that closes every interval of the same `affected` entry
 * that covers it (none when one of them is open or closed by "last_affected").
 *
 * The ranges of one entry are alternatives that add up: the version is affected while any of them covers it, so a "fixed" in one
 * range cannot clear a version another range still covers open-ended. An `affected` entry therefore gives a fix only when every
 * range covering the version closes it. The next entry may still supply one: separate entries describe separate packages or
 * ecosystems.
 */
function rangeMatch(affected: any[] | undefined, name: string, version: string, eco: OsvEcosystem): { inRange: boolean; fixed?: string } {
  const cmp = cmpOf(eco);
  let inRange = false;
  let fixed: string | undefined;
  for (const a of entriesFor(affected, name, eco)) {
    let covered = false;
    let open = false;
    let entryFixed: string | undefined;
    for (const r of a.ranges ?? []) {
      if (r.type !== 'SEMVER' && r.type !== 'ECOSYSTEM') continue;
      // the evaluation in the OSV schema: walk the events in version order, opening at "introduced", closing at "fixed" or after "last_affected"
      const events = (r.events ?? []).filter((ev: any) => eventVersion(ev) !== undefined).sort((x: any, y: any) => cmp(eventVersion(x)!, eventVersion(y)!));
      let hit = false;
      for (const ev of events) {
        if (ev.introduced !== undefined) {
          if (ev.introduced === '0' || cmp(version, ev.introduced) >= 0) hit = true;
        } else if (ev.fixed !== undefined) {
          if (cmp(version, ev.fixed) >= 0) hit = false;
        } else if (cmp(version, ev.last_affected) > 0) {
          hit = false;
        }
      }
      if (!hit) continue;
      covered = true;
      // the first closing event after the version's introducing one
      const close = events.find((ev: any) => ev.introduced === undefined && (ev.fixed !== undefined ? cmp(version, ev.fixed) < 0 : cmp(version, ev.last_affected) <= 0));
      if (close?.fixed === undefined) open = true;
      else if (!entryFixed || cmp(close.fixed, entryFixed) > 0) entryFixed = close.fixed;
    }
    if (!covered) continue;
    inRange = true;
    if (!open && entryFixed !== undefined && fixed === undefined) fixed = entryFixed;
  }
  return { inRange, fixed };
}

/** The "fixed" version closing the affected range that contains `version`; undefined when that range has none (open, or "last_affected"). */
export function fixedFor(affected: any[] | undefined, name: string, version: string, eco: OsvEcosystem = defaultAdapter()): string | undefined {
  return rangeMatch(affected, name, version, eco).fixed;
}

/** True when an OSV `affected` list covers `version` of `name`, through its explicit versions or its SEMVER / ECOSYSTEM ranges. */
export function isAffected(affected: any[] | undefined, name: string, version: string, eco: OsvEcosystem = defaultAdapter()): boolean {
  if (entriesFor(affected, name, eco).some((a) => Array.isArray(a.versions) && a.versions.includes(version))) return true;
  return rangeMatch(affected, name, version, eco).inRange;
}

export function toVuln(d: any, pkg: string, version: string, eco: OsvEcosystem = defaultAdapter()): Vuln {
  const id: string = d.id;
  return {
    id,
    url: id.startsWith('GHSA-') ? `https://github.com/advisories/${id}` : `https://osv.dev/vulnerability/${id}`,
    summary: d.summary ?? d.details?.split('\n')[0] ?? id,
    severity: severityOf(d),
    fixedIn: fixedFor(d.affected, pkg, version, eco),
    aliases: Array.isArray(d.aliases) && d.aliases.length ? d.aliases.map(String) : undefined,
    pkg,
    version,
  };
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    }),
  );
}

async function post(url: string, body: unknown): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`OSV ${res.status}`);
  return res.json();
}

/**
 * `allowed` is set when nothing is installed: the package is then asked for with no version, which returns every Advisory it has,
 * and each Advisory is matched here against these published versions the Declared range allows.
 */
export type Pkg = { name: string; version: string; allowed?: string[] };
/** Key of the result: the version checked (the Floor version when `allowed` is set). */
const keyOf = (p: Pkg) => `${p.name}@${p.version}`;
/** Key of the OSV query and its cached ids; the query with no version is shared by every range of the package. */
const queryOf = (p: Pkg) => (p.allowed ? `${p.name}@` : keyOf(p));

/**
 * Asks OSV for the advisory ids of one chunk of packages, following result pages. Throws when OSV fails. `cacheKey` is the key of a
 * query in the id cache, which tells the ecosystems apart: the same name in two ecosystems is two packages.
 */
async function fetchIds(chunk: Pkg[], eco: OsvEcosystem, cacheKey: (p: Pkg) => string): Promise<void> {
  const query = (p: Pkg, page_token?: string) => ({ package: { name: p.name, ecosystem: eco.id }, ...(p.allowed ? {} : { version: p.version }), ...(page_token ? { page_token } : {}) });
  const res = await post(`${osvBase()}/querybatch`, { queries: chunk.map((p) => query(p)) });
  for (let k = 0; k < chunk.length; k++) {
    const ids: string[] = (res.results?.[k]?.vulns ?? []).map((v: any) => v.id as string);
    let token: string | undefined = res.results?.[k]?.next_page_token;
    for (let page = 0; token && page < MAX_PAGES; page++) {
      const next = await post(`${osvBase()}/querybatch`, { queries: [query(chunk[k], token)] });
      ids.push(...(next.results?.[0]?.vulns ?? []).map((v: any) => v.id as string));
      token = next.results?.[0]?.next_page_token;
    }
    // a token still left after MAX_PAGES means the advisory list is incomplete (see stats.truncated)
    idCache.set(cacheKey(chunk[k]), { t: Date.now(), ids, truncated: !!token });
  }
}

/** The cached details of an advisory, or undefined when they are missing or older than the TTL. */
function freshDetail(id: string): any {
  const c = detailCache.get(id);
  return c && Date.now() - c.at <= TTL ? c.value : undefined;
}

/** Fetches one advisory. A failure is not cached, so the next scan tries again instead of keeping an advisory without severity or fix. */
function fetchDetail(id: string): Promise<void> {
  const running = detailInflight.get(id);
  if (running) return running;
  const p = (async () => {
    try {
      const r = await fetch(`${osvBase()}/vulns/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(20000) });
      if (r.ok) detailCache.set(id, { at: Date.now(), value: await r.json() });
    } catch {
      /* left uncached on purpose */
    }
  })();
  detailInflight.set(id, p);
  void p.then(() => detailInflight.delete(id));
  return p;
}

/**
 * The Vulnerability of Advisory `d` across the allowed versions it affects, or undefined when it affects none. Its fixed version
 * clears all of them: the highest fix of the ranges they fall in, known only when every such range has one and it is above each
 * affected version. A version named only in the explicit `versions` list has no fix of its own, so it does not erase one.
 * A record with no `affected` list cannot be matched against the allowed versions, so it is reported with an empty
 * `affectedAllowed`, no fixed version, and the severity its id alone gives (unknown, or critical for malware).
 */
function allowedVuln(d: any, p: Pkg, eco: OsvEcosystem): Vuln | undefined {
  const compare = eco.versions.compare;
  if (!d.affected) return { ...toVuln(d, p.name, p.version, eco), fixedIn: undefined, affectedAllowed: [] };
  const hit = (p.allowed ?? []).filter((v) => isAffected(d.affected, p.name, v, eco)).sort(compare);
  if (!hit.length) return undefined;
  let fixedIn: string | undefined;
  let open = false;
  for (const v of hit) {
    const m = rangeMatch(d.affected, p.name, v, eco);
    if (!m.inRange) continue;
    if (!m.fixed) open = true;
    else if (!fixedIn || compare(m.fixed, fixedIn) > 0) fixedIn = m.fixed;
  }
  if (open || (fixedIn && compare(fixedIn, hit[hit.length - 1]) <= 0)) fixedIn = undefined;
  return { ...toVuln(d, p.name, p.version, eco), fixedIn, affectedAllowed: hit };
}

/**
 * OSV can return one flaw under several ids (GHSA and RUSTSEC, GO or PYSEC records), which would count it twice. Records that
 * share an id or alias become one: a rated record is preferred (a GHSA one first), the others' ids become its aliases, and a fixed
 * version it does not name is taken from them.
 */
export function mergeAliases(list: Vuln[], compare: (a: string, b: string) => number): Vuln[] {
  let groups: { ids: Set<string>; vulns: Vuln[] }[] = [];
  for (const v of list) {
    const ids = new Set([v.id, ...(v.aliases ?? [])]);
    const same = groups.filter((g) => [...ids].some((id) => g.ids.has(id)));
    const into = same[0] ?? { ids: new Set<string>(), vulns: [] };
    if (!same.length) groups.push(into);
    for (const other of same.slice(1)) {
      other.ids.forEach((id) => into.ids.add(id));
      into.vulns.push(...other.vulns);
    }
    groups = groups.filter((g) => g === into || !same.includes(g));
    ids.forEach((id) => into.ids.add(id));
    into.vulns.push(v);
  }
  const rank = (v: Vuln): number => (v.severity === 'unknown' ? 2 : 0) + (v.id.startsWith('GHSA-') ? 0 : 1);
  return groups.map(({ ids, vulns }) => {
    if (vulns.length === 1) return vulns[0];
    const primary = [...vulns].sort((a, b) => rank(a) - rank(b))[0];
    const allowed = vulns.some((v) => v.affectedAllowed) ? [...new Set(vulns.flatMap((v) => v.affectedAllowed ?? []))].sort(compare) : undefined;
    // with Allowed versions checked, a borrowed fix has to clear every one of them
    const borrowed = vulns.map((v) => v.fixedIn).find((fix) => fix && !allowed?.some((v) => compare(fix, v) <= 0));
    return {
      ...primary,
      // a malware record stays critical whatever another record of it is rated
      severity: vulns.some((v) => v.id.startsWith('MAL-')) ? 'critical' : primary.severity,
      fixedIn: primary.fixedIn ?? borrowed,
      aliases: [...ids].filter((id) => id !== primary.id),
      ...(allowed ? { affectedAllowed: allowed } : {}),
    };
  });
}

/**
 * Throws when OSV is unreachable so the caller can fall back to an audit CLI. Keys are "name@version". A package with `allowed`
 * costs the same one query as any other, plus the details of each of its Advisories (cached for the TTL). When the details of an
 * Advisory cannot be fetched, it is dropped from the range matching of the `allowed` versions, since its affected versions are
 * unknown; an exact-version match is still reported by its id, because OSV matched that version itself, and so is a malware
 * record (`MAL-`), which is critical by its id alone. The failure is not
 * cached, so a later scan fetches the details again. `stats.unloaded`, when given, is set to the number of such Advisories.
 * `eco` is the ecosystem every package belongs to: OSV is asked for its name, and its version order evaluates the ranges.
 */
export async function osvQuery(pkgs: Pkg[], stats?: { unloaded: number; truncated?: number }, eco: OsvEcosystem = defaultAdapter()): Promise<Map<string, Vuln[]>> {
  /** The cache and in-flight key of a package's query; the ecosystem is part of it. */
  const cacheKey = (p: Pkg): string => `${eco.id}|${queryOf(p)}`;
  const unique = [...new Map(pkgs.filter((p) => p.version).map((p) => [keyOf(p), p])).values()];
  const queries = [...new Map(unique.map((p) => [queryOf(p), p])).values()];
  const now = Date.now();
  const stale = queries.filter((p) => {
    const c = idCache.get(cacheKey(p));
    return !c || now - c.t > TTL;
  });
  const waits: Promise<void>[] = [];
  const toFetch: Pkg[] = [];
  for (const p of stale) {
    const running = idInflight.get(cacheKey(p));
    if (running) waits.push(running);
    else toFetch.push(p);
  }
  for (let i = 0; i < toFetch.length; i += 1000) {
    const chunk = toFetch.slice(i, i + 1000);
    const p = fetchIds(chunk, eco, cacheKey);
    for (const c of chunk) idInflight.set(cacheKey(c), p);
    const done = () => chunk.forEach((c) => idInflight.delete(cacheKey(c)));
    void p.then(done, done);
    waits.push(p);
  }
  await Promise.all(waits);

  const ids = new Set<string>();
  for (const p of queries) idCache.get(cacheKey(p))?.ids.forEach((x) => ids.add(x));
  await pool([...ids].filter((x) => !freshDetail(x)), 8, fetchDetail);

  const unloaded = new Set<string>();
  const out = new Map<string, Vuln[]>();
  for (const p of unique) {
    const list: Vuln[] = [];
    for (const id of idCache.get(cacheKey(p))?.ids ?? []) {
      const fetched = freshDetail(id);
      if (!fetched) unloaded.add(id);
      // a malware record is critical by its id alone, so it is kept even without details
      if (!fetched && p.allowed && !id.startsWith('MAL-')) continue;
      const d = fetched ?? { id };
      if (d.withdrawn) continue;
      const v = p.allowed ? allowedVuln(d, p, eco) : toVuln(d, p.name, p.version, eco);
      if (v) list.push(v);
    }
    if (list.length) out.set(keyOf(p), mergeAliases(list, eco.versions.compare));
  }
  if (stats) {
    stats.unloaded = unloaded.size;
    // packages whose advisory list was cut off at MAX_PAGES pages
    stats.truncated = queries.filter((p) => idCache.get(cacheKey(p))?.truncated).length;
  }
  return out;
}
