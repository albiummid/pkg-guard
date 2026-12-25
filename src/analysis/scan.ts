import { OSV_DEFAULT, osvBase } from '../sources/endpoints';
import { attribute } from './attribute';
import { duplicateGroups } from './duplicates';
import { resolveAdapter } from '../ecosystems/registry';
import type { ScanOptions } from '../ecosystems/adapter';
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
  const { entries, notes } = result;

  result.duplicates = duplicateGroups(g, adapter.versions.compare);

  // 2. registry (updates + deprecations, and the versions a range allows when nothing is installed)
  if (s.enableOutdated) {
    const names = [...new Set(entries.filter((e) => result.installed.has(e.name) && adapter.isRegistryRange(e.range)).map((e) => e.name))];
    await pool(names, 8, async (n) => {
      const info = await adapter.registry.fetchInfo(n, { registry: s.registry, pkgFile, trusted: !!s.trusted });
      if (info) result.info.set(n, info);
    });
    await adapter.digests?.prepare(result, s, { registry: s.registry, pkgFile, trusted: !!s.trusted });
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
        const range = floorRanges.get(n.name);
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
