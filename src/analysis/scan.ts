import { OSV_DEFAULT, osvBase } from '../sources/endpoints';
import { attribute } from './attribute';
import { duplicateGroups } from './duplicates';
import { frameworkPackFor, registryUrlFor, resolveAdapter } from '../ecosystems/registry';
import { isPastEol, releaseCycles } from '../sources/endOfLife';
import type { FrameworkPack } from '../frameworks/pack';
import type { ScanOptions, VersionScheme } from '../ecosystems/adapter';
import { osvQuery, Pkg } from '../sources/osv';
import { ScanResult, Settings } from '../types';

export type { ScanOptions };

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    }),
  );
}

/** Records the framework a project uses and, from the end-of-life API, whether its installed release line has ended. */
async function applyFramework(pack: FrameworkPack, r: ScanResult, s: Settings, versions: VersionScheme): Promise<void> {
  const version = r.installed.get(pack.package);
  // a Floor version is a guess: nothing is claimed about a release that may not be the one in use
  const known = version && r.installedFrom?.get(pack.package) !== 'floor';
  r.framework = { id: pack.id, ...(known ? { version } : {}) };
  const eol = pack.endOfLife;
  if (!eol) return;
  if (!s.enableOutdated) {
    r.notes.push(`Update checks are off, so ${pack.name} end-of-life notices were skipped.`);
    return;
  }
  const cycle = known ? eol.cycle(version, versions) : undefined;
  if (!cycle) return;
  const cycles = await releaseCycles(eol.product);
  if (!cycles) {
    r.notes.push(`${pack.name} end-of-life dates could not be read, so it is not known whether ${pack.name} ${cycle} is still supported.`);
    return;
  }
  const found = cycles.find((c) => c.name === cycle);
  if (found && isPastEol(found)) r.framework.endOfLife = { package: pack.package, release: `${pack.name} ${cycle}`, since: found.eolFrom };
}

/**
 * Scans one manifest. The ecosystem comes from the manifest's file name unless `ecosystem` names one. Its adapter reads the manifest,
 * the lockfile and the installed copies; this pipeline then asks the registry for updates and OSV.dev for Advisories, the same way
 * for every ecosystem, unless the adapter brings its own source of Advisories.
 */
export async function scan(text: string, pkgFile: string, s: Settings, opts: ScanOptions = {}, ecosystem?: string): Promise<ScanResult> {
  const adapter = resolveAdapter({ ecosystem, pkgFile });
  const resolved = await adapter.resolve(text, pkgFile, s, opts);
  const { result, graph: g, floorRanges, lockDir } = resolved;
  if (resolved.unreadable) return result;
  const { notes } = result;

  const pack = frameworkPackFor(adapter.id, result.entries);
  if (pack?.skips) {
    const skipped = result.entries.filter((e) => pack.skips!(e));
    result.entries = result.entries.filter((e) => !skipped.includes(e));
    for (const { name } of skipped) {
      // the same name can be declared again in another section
      if (result.entries.some((e) => e.name === name)) continue;
      result.installed.delete(name);
      floorRanges.delete(name);
      g.roots.delete(name);
    }
  }
  if (pack?.notes) notes.push(...pack.notes);
  const { entries } = result;

  result.duplicates = adapter.singleCopy ? [] : duplicateGroups(g, adapter.versions.compare);
  if (pack) await applyFramework(pack, result, s, adapter.versions);

  // 2. registry (updates + deprecations, and the versions a range allows when nothing is installed)
  if (s.enableOutdated) {
    const names = [...new Set(entries.filter((e) => result.installed.has(e.name) && adapter.isRegistryRange(e.range)).map((e) => e.name))];
    await pool(names, 8, async (n) => {
      const info = await adapter.registry.fetchInfo(n, { registry: registryUrlFor(adapter.id, s), pkgFile, trusted: !!s.trusted });
      if (info) result.info.set(n, info);
    });
    await adapter.digests?.prepare(result, s, { registry: registryUrlFor(adapter.id, s), pkgFile, trusted: !!s.trusted });
  }

  // 3. vulnerabilities
  if (s.enableVulnerabilities && adapter.vulnerabilitySource) {
    const found = await adapter.vulnerabilitySource.scan(resolved, s);
    result.hits = found.hits;
    result.source = found.source;
    if (found.scanner) result.scanner = found.scanner;
    notes.push(...found.notes);
    if (found.vulnGaps.length) (result.vulnGaps ??= []).push(...found.vulnGaps);
  } else if (s.enableVulnerabilities) {
    try {
      let nodes: Pkg[] = [...g.nodes.values()];
      if (!s.checkTransitive || g.kind === 'none') nodes = [...g.roots.values()].map((id) => g.nodes.get(id)!);
      // Nothing installed: every Allowed version is checked, not only the Floor version. Those come from the registry data fetched
      // above for available Updates; without it (update checks off, no registry data) only the Floor version is, as a plain query.
      const floorOnly = new Map<string, string[]>();
      nodes = nodes.map((n) => {
        const range = adapter.versions.exactVersions ? undefined : floorRanges.get(n.name);
        if (!range || g.roots.get(n.name) !== `${n.name}@${n.version}`) return n;
        const info = result.info.get(n.name);
        const allowed = (info?.versions ?? []).filter((v) => adapter.versions.satisfies(v, range));
        if (allowed.length) return { ...n, allowed };
        const why = !s.enableOutdated ? 'update checks are off' : !info ? 'no registry data' : 'the registry lists no version the range allows';
        floorOnly.set(why, [...(floorOnly.get(why) ?? []), n.name]);
        return n;
      });
      const loading = { unloaded: 0, truncated: 0 };
      const vulns = await osvQuery(nodes, loading, adapter);
      result.hits = attribute(g, vulns);
      result.source = 'osv';
      if (!adapter.pin && adapter.noPinReason && result.hits.some((h) => h.path.length > 1 && h.vuln.fixedIn)) notes.push(adapter.noPinReason);
      if (loading.truncated) (result.vulnGaps ??= []).push(`${loading.truncated} ${loading.truncated === 1 ? 'package has' : 'packages have'} more advisories than were fetched`);
      if (loading.unloaded) {
        const n = loading.unloaded;
        notes.push(`${n} ${n === 1 ? 'advisory' : 'advisories'} could not be loaded; results may be incomplete`);
        (result.vulnGaps ??= []).push(`${n} ${n === 1 ? 'advisory' : 'advisories'} could not be loaded`);
      }
      for (const [why, names] of floorOnly) {
        const one = names.length === 1;
        // a registry outage or switched-off update checks leave later versions unchecked; a registry listing none the range allows does not
        if (why !== 'the registry lists no version the range allows') (result.vulnGaps ??= []).push(`later versions of ${names.join(', ')} were not checked (${why})`);
        notes.push(`only the lowest version of the range was checked for ${names.length} ${one ? 'dependency' : 'dependencies'} with nothing installed (${why}); later versions ${one ? 'its range allows' : 'their ranges allow'} were not checked: ${names.join(', ')}`);
      }
    } catch (e) {
      const audit = adapter.auditFallback;
      // an audit tool ignores the endpoint overrides, so it never runs while OSV is pointed elsewhere (tests, media capture)
      if (s.auditFallback && osvBase() === OSV_DEFAULT && audit?.kinds.includes(g.kind) && lockDir) {
        try {
          // the audit only returns a complete report; anything else throws, so a failed audit is never taken for "no vulnerabilities"
          result.hits = await audit.run(g.kind, lockDir);
          result.source = 'audit';
          notes.push(`OSV.dev unreachable (${e}); used ${g.kind} audit instead`);
        } catch (e2) {
          notes.push(`vulnerability check failed: OSV.dev unreachable (${e}) and the ${g.kind} audit failed too (${e2})`);
          (result.vulnGaps ??= []).push(`OSV.dev unreachable (${e}) and the ${g.kind} audit failed too (${e2})`);
        }
      } else {
        notes.push(`vulnerability check failed: ${e}`);
        (result.vulnGaps ??= []).push(`OSV.dev unreachable (${e})`);
      }
    }
  }
  return result;
}
