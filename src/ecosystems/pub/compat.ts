// The Compatibility check of pub: the Dart and Flutter SDKs the target needs, its requirements against what is locked, and the
// declared packages whose own requirements would reject it.
import * as fs from 'fs';
import * as path from 'path';
import type { CompatCapability } from '../adapter';
import { LockedPackage, readLock } from './lock';
import { locateDeps } from './manifest';
import { pubDev } from './registry';
import { compare, floorVersion, isStable, satisfies } from './version';
import { child, mapOf, parseYaml } from './yaml';
import { stripBom } from '../../text';
import { Companion, CompatContext, CompatReport, Issue, Manifest } from '../../types';

function lockOf(dir: string): Map<string, LockedPackage> {
  try {
    return readLock(fs.readFileSync(path.join(dir, 'pubspec.lock'), 'utf8'));
  } catch {
    return new Map();
  }
}

function accepts(manifest: Manifest, name: string, target: string): boolean {
  const range = manifest.dependencies?.[name];
  return range === undefined || satisfies(target, range);
}

async function check(c: CompatContext): Promise<CompatReport> {
  const issues: Issue[] = [];
  const companions: Companion[] = [];
  const environment = mapOf(child(parseYaml(stripBom(c.text)), 'environment'));
  const lock = lockOf(path.dirname(c.pkgFile));
  const installedOf = (name: string): string | undefined => c.installed?.get(name) ?? lock.get(name)?.version;
  const current = installedOf(c.name);
  const before = current ? c.info.manifests[current] : undefined;
  const next = c.info.manifests[c.target] ?? {};
  // a problem the installed version already has is not caused by the Update
  const push = (issue: Issue, already: boolean) =>
    issues.push(already ? { ...issue, level: 'info', text: `${issue.text}; already the case with installed ${c.name}@${current}`, alreadyTheCase: true } : issue);

  if (c.info.deprecated[c.target]) issues.push({ level: 'warning', text: `${c.name}@${c.target} is deprecated: ${c.info.deprecated[c.target]}` });

  // 1. the SDKs it needs, against the lowest ones the project allows
  for (const [key, label] of [['sdk', 'Dart'], ['flutter', 'Flutter']] as const) {
    const needs = next.platform?.[key];
    if (!needs) continue;
    const declared = environment[key];
    const floor = declared ? floorVersion(declared) : null;
    if (!floor) issues.push({ level: 'info', text: `requires the ${label} SDK ${needs}; pubspec.yaml names no ${label} version to compare it with` });
    else if (!satisfies(floor, needs)) {
      const was = before?.platform?.[key];
      push({ level: 'warning', text: `requires the ${label} SDK ${needs}, but the project allows ${declared}` }, !!was && !satisfies(floor, was));
    }
  }

  // 2. its own requirements against what is locked: pub installs one copy of a package
  const direct = locateDeps(c.text);
  for (const [name, range] of Object.entries(next.dependencies ?? {})) {
    const have = installedOf(name);
    if (!have || satisfies(have, range) || before?.dependencies?.[name] === range) continue;
    if (direct.some((e) => e.name === name)) {
      issues.push({ level: 'warning', text: `requires ${name} ${range}, but ${have} is installed: update ${name} together with it`, peer: { name, range } });
    } else issues.push({ level: 'info', text: `now requires ${name} ${range}; ${have} is installed and would change with the update` });
  }

  // 3. declared dependencies whose requirements reject the target
  for (const e of direct) {
    const version = installedOf(e.name);
    if (e.name === c.name || !version) continue;
    const info = c.infos?.get(e.name) ?? (await pubDev.fetchInfo(e.name, { registry: c.registry }));
    const range = info?.manifests[version]?.dependencies?.[c.name];
    if (range === undefined || satisfies(c.target, range)) continue;
    const fixedBy = info!.versions.filter((v) => isStable(v) && compare(v, version) > 0 && accepts(info!.manifests[v] ?? {}, c.name, c.target)).sort(compare).pop();
    const dependent = { name: e.name, range };
    const already = !!current && !satisfies(current, range);
    const why = `${e.name}@${version} requires ${c.name} ${range}`;
    if (fixedBy) {
      push({ level: 'error', text: `${why}: update ${e.name} to ${fixedBy}`, dependent }, already);
      companions.push({ name: e.name, from: version, to: fixedBy, reason: `requires ${c.name} ${range}` });
    } else push({ level: 'error', text: `${why} and no newer ${e.name} accepts ${c.target}`, dependent }, already);
  }
  return { issues, companions };
}

export const pubCompat: CompatCapability = { check, accepts };
