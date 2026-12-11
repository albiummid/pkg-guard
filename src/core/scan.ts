// The scan pipeline: the Ecosystem adapter reads the project, then the core settles each dependency's version, looks up the
// registry and asks OSV. Ecosystem specifics come only from the adapter.
import * as path from 'path';
import { attribute } from './attribute';
import { osvQuery, Pkg } from './osv';
import { pool } from './pool';
import { ecosystemFor } from '../ecosystems';
import { Graph, ScanResult, Settings } from '../types';

/** Seams for tests. */
export interface ScanOptions {
  /** The highest folder searched for lockfiles, the install folder and the package manager; unset searches up to the filesystem root. */
  stopAt?: string;
}

/** Scans one manifest with the Ecosystem adapter its file name picks. */
export async function scan(text: string, pkgFile: string, s: Settings, opts: ScanOptions = {}): Promise<ScanResult> {
  const eco = ecosystemFor(pkgFile);
  const v = eco.versions;
  const project = await eco.readProject(text, pkgFile, s, { stopAt: opts.stopAt });
  const { entries, notes } = project;
  const result: ScanResult = { ecosystem: eco.id, entries, installed: new Map(), hits: [], info: new Map(), lock: 'none', pm: project.pm, source: 'none', notes };
  if (!project.readable) return result;
  if (project.projectNode !== undefined) result.projectNode = project.projectNode;
  if (project.rootDeclared) result.rootDeclared = project.rootDeclared;

  // 1. resolve what is actually installed (lockfile > install folder > range)
  const g: Graph = project.graph ?? { kind: 'none', nodes: new Map(), roots: new Map() };
  result.lock = g.kind;
  result.copies = new Map();
  for (const n of g.nodes.values()) result.copies.set(n.name, [...(result.copies.get(n.name) ?? []), n.version]);
  const from = (result.installedFrom = new Map());
  result.onDisk = project.onDisk;
  result.hasInstallFolder = project.hasInstallFolder;
  /** Declared range of each dependency checked at its Floor version (nothing installed). */
  const floorRanges = new Map<string, string>();
  for (const e of entries) {
    const rid = g.roots.get(e.name);
    const locked = rid ? g.nodes.get(rid)?.version : undefined;
    const disk = project.onDisk.get(e.name);
    const floor = eco.checkable(e.range) ? v.floor(e.range) ?? undefined : undefined;
    const installed = locked || disk || floor;
    if (installed) {
      result.installed.set(e.name, installed);
      from.set(e.name, locked ? 'lock' : disk ? 'installFolder' : 'floor');
    }
    if (!rid && installed) {
      // no lockfile: synthesize a root node so the vulnerability lookup still works
      const id = `${e.name}@${installed}`;
      if (!disk) floorRanges.set(e.name, e.range);
      g.nodes.set(id, { id, name: e.name, version: installed, deps: [] });
      g.roots.set(e.name, id);
    }
  }

  const unknown = entries.filter((e) => !result.installed.has(e.name) && eco.checkable(e.range)).map((e) => e.name);
  if (unknown.length) notes.push(`no version is known for ${unknown.length} ${unknown.length === 1 ? 'dependency' : 'dependencies'} (a tag, a union or another range with no lowest version, and nothing installed), so ${unknown.length === 1 ? 'it was' : 'they were'} not checked: ${unknown.join(', ')}`);

  // 2. registry (updates + deprecations, and the versions a range allows when nothing is installed)
  if (s.enableOutdated) {
    const names = [...new Set(entries.filter((e) => result.installed.has(e.name) && eco.checkable(e.range)).map((e) => e.name))];
    await pool(names, 8, async (n) => {
      const info = await eco.fetchInfo(n, { registry: s.registry, dir: path.dirname(pkgFile), trusted: s.trusted });
      if (info) result.info.set(n, info);
    });
  }

  // 3. vulnerabilities
  if (s.enableVulnerabilities) {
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
        const allowed = (info?.versions ?? []).filter((x) => v.satisfies(x, range));
        if (allowed.length) return { ...n, allowed };
        const why = !s.enableOutdated ? 'update checks are off' : !info ? 'no registry data' : 'the registry lists no version the range allows';
        floorOnly.set(why, [...(floorOnly.get(why) ?? []), n.name]);
        return n;
      });
      const vulns = await osvQuery(nodes, eco);
      result.hits = attribute(g, vulns);
      result.source = 'osv';
      for (const [why, names] of floorOnly) {
        const one = names.length === 1;
        notes.push(`only the lowest version of the range was checked for ${names.length} ${one ? 'dependency' : 'dependencies'} with nothing installed (${why}); later versions ${one ? 'its range allows' : 'their ranges allow'} were not checked: ${names.join(', ')}`);
      }
    } catch (e) {
      const fallback = s.auditFallback ? eco.auditFallback?.(project, g) : undefined;
      if (fallback) {
        try {
          // an audit only returns a complete report; anything else throws, so a failed audit is never taken for "no vulnerabilities"
          result.hits = await fallback.run();
          result.source = 'audit';
          notes.push(`OSV.dev unreachable (${e}); used ${fallback.tool} audit instead`);
        } catch (e2) {
          notes.push(`vulnerability check failed: OSV.dev unreachable (${e}) and the ${fallback.tool} audit failed too (${e2})`);
        }
      } else {
        notes.push(`vulnerability check failed: ${e}`);
      }
    }
  }
  return result;
}
