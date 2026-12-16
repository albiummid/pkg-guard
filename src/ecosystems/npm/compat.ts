// The Compatibility check of npm: peer dependencies, the `engines.node` requirement, changed dependencies and dependents whose peer
// range would reject the target. Reads installed copies from node_modules, and the registry for dependents that would break.
import * as path from 'path';
import type { CompatCapability } from '../adapter';
import { locateDeps } from '../../manifest/packageJson';
import { fetchInfo } from '../../sources/registry';
import { npmrcScopeFor } from '../../sources/npmrc';
import { isRange, satisfies } from '../../versions/satisfies';
import { baseVersion, gt, isStable } from '../../versions/semver';
import { stripBom } from '../../text';
import { Companion, CompatContext, CompatInput, CompatReport, Dependent, Issue, Manifest } from '../../types';
import { readInstalledPkg } from './resolve';

export function checkCompat(i: CompatInput): CompatReport {
  const issues: Issue[] = [];
  const companions: Companion[] = [];
  const next = i.next ?? {};
  // a problem the Installed version already has is not caused by the upgrade: info, labelled as already the case
  const push = (issue: Issue, already: boolean) =>
    issues.push(already ? { ...issue, level: 'info', text: `${issue.text}; already the case with installed ${i.name}@${i.installed}`, alreadyTheCase: true } : issue);

  if (next.deprecated) issues.push({ level: 'warning', text: `${i.name}@${i.target} is deprecated: ${next.deprecated}` });

  // 1. what the new version needs from the project
  for (const [peer, range] of Object.entries(next.peerDependencies ?? {})) {
    const optional = !!next.peerDependenciesMeta?.[peer]?.optional;
    const have = i.installedOf(peer);
    if (!isRange(range)) continue;
    const was = i.installed ? i.current?.peerDependencies?.[peer] : undefined;
    const failedBefore = was !== undefined && isRange(was) && (have ? !satisfies(have, was) : !i.current?.peerDependenciesMeta?.[peer]?.optional);
    if (!have) {
      if (!optional) push({ level: 'warning', text: `needs peer ${peer} ${range}, which is not installed`, peer: { name: peer, range } }, failedBefore);
    } else if (!satisfies(have, range)) {
      push({ level: optional ? 'warning' : 'error', text: `needs peer ${peer} ${range}, but ${have} is installed`, peer: { name: peer, range } }, failedBefore);
    }
  }

  // 2. runtime requirement
  const needNode = next.engines?.node;
  if (needNode && i.projectNode && isRange(needNode)) {
    const base = baseVersion(i.projectNode);
    if (base && !satisfies(base, needNode)) {
      const was = i.installed ? i.current?.engines?.node : undefined;
      push({ level: 'warning', text: `requires Node ${needNode}, but the project allows ${i.projectNode}` }, !!was && isRange(was) && !satisfies(base, was));
    }
  }

  // 3. its own dependencies versus what the project already pins
  const before = i.current?.dependencies ?? {};
  const after = next.dependencies ?? {};
  const added = Object.keys(after).filter((d) => !(d in before));
  const removed = Object.keys(before).filter((d) => !(d in after));
  if (added.length || removed.length) {
    const parts = [added.length ? `adds ${added.length} (${added.slice(0, 5).join(', ')}${added.length > 5 ? ', …' : ''})` : '', removed.length ? `removes ${removed.length} (${removed.slice(0, 5).join(', ')}${removed.length > 5 ? ', …' : ''})` : ''];
    issues.push({ level: 'info', text: `dependencies: ${parts.filter(Boolean).join('; ')}` });
  }
  for (const [d, range] of Object.entries(after)) {
    const have = i.installedOf(d);
    if (have && isRange(range) && !satisfies(have, range) && (before[d] !== range)) {
      issues.push({ level: 'info', text: `now depends on ${d} ${range}; the project has ${have}, so a second copy may be installed` });
    }
  }

  // 4. installed packages whose peer range would reject the new version
  for (const d of i.dependents) {
    if (!isRange(d.peerRange) || satisfies(i.target, d.peerRange)) continue;
    const level = d.optional ? 'warning' : 'error';
    const dependent = { name: d.name, range: d.peerRange };
    const already = !!i.installed && !satisfies(i.installed, d.peerRange);
    if (d.fixedBy) {
      push({ level, text: `${d.name}@${d.version} peers on ${i.name} ${d.peerRange} — update ${d.name} to ${d.fixedBy}`, dependent }, already);
      companions.push({ name: d.name, from: d.version, to: d.fixedBy, reason: `peer ${i.name} ${d.peerRange}` });
    } else {
      push({ level, text: `${d.name}@${d.version} peers on ${i.name} ${d.peerRange} and no newer ${d.name} accepts ${i.target}`, dependent }, already);
    }
  }
  return { issues, companions };
}

/** Newest stable version of a dependent whose peer range for `peerName` accepts `target`, and that is newer than `current`. */
export function findCompanion(
  versions: string[],
  manifests: Record<string, Manifest>,
  peerName: string,
  target: string,
  current: string,
): string | undefined {
  let best: string | undefined;
  for (const v of versions) {
    if (!isStable(v) || !gt(v, current)) continue;
    const range = manifests[v]?.peerDependencies?.[peerName];
    if (range === undefined || (isRange(range) && satisfies(target, range))) {
      if (!best || gt(v, best)) best = v;
    }
  }
  return best;
}

/** Without node_modules: the installed version's manifest from the scan's registry data (lockfile version). */
function scannedManifest(c: CompatContext, name: string) {
  const v = c.installed?.get(name);
  const m = v ? c.infos?.get(name)?.manifests[v] : undefined;
  return m && { ...m, version: v };
}

/** What else changes if `name` goes from its installed version to `target`. */
export async function compatFor(c: CompatContext): Promise<CompatReport> {
  const dir = path.dirname(c.pkgFile);
  const installed = c.installed?.get(c.name);
  const pkg = JSON.parse(stripBom(c.text));
  const installedOf = (d: string): string | undefined => c.installed?.get(d) ?? readInstalledPkg(dir, d)?.version;

  // installed packages that peer on this one: read their manifests from node_modules, ask the registry only for the ones that would break
  const dependents: Dependent[] = [];
  for (const e of locateDeps(c.text)) {
    if (e.name === c.name) continue;
    const m = readInstalledPkg(dir, e.name) ?? scannedManifest(c, e.name);
    const range: string | undefined = m?.peerDependencies?.[c.name];
    if (!m || range === undefined) continue;
    const dep: Dependent = { name: e.name, version: m.version, peerRange: range, optional: !!m.peerDependenciesMeta?.[c.name]?.optional };
    if (!satisfies(c.target, range)) {
      const depInfo = c.infos?.get(e.name) ?? (await fetchInfo(e.name, c.registry, npmrcScopeFor(path.dirname(c.pkgFile), !!c.trusted)));
      if (depInfo) dep.fixedBy = findCompanion(depInfo.versions, depInfo.manifests, c.name, c.target, m.version);
    }
    dependents.push(dep);
  }
  return checkCompat({
    name: c.name,
    installed,
    target: c.target,
    current: installed ? c.info.manifests[installed] : undefined,
    next: c.info.manifests[c.target],
    installedOf,
    projectNode: pkg.engines?.node,
    dependents,
  });
}

export const npmCompat: CompatCapability = { check: compatFor };
