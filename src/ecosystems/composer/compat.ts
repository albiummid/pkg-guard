// The Compatibility check of Composer: the PHP version and extensions the target needs, its requirements and conflicts against what
// is installed, and the installed packages whose own requirements would reject it.
import * as fs from 'fs';
import * as path from 'path';
import type { CompatCapability } from '../adapter';
import { floorVersion, satisfies } from './constraint';
import { LockedPackage, readLock } from './lock';
import { locateDeps } from './manifest';
import { packagist } from './registry';
import { compare, isStable } from './version';
import { stripBom } from '../../text';
import { Companion, CompatContext, CompatReport, Issue, Manifest } from '../../types';

function lockOf(dir: string): Map<string, LockedPackage> {
  try {
    return readLock(stripBom(fs.readFileSync(path.join(dir, 'composer.lock'), 'utf8')));
  } catch {
    return new Map();
  }
}

/** The constraints a package puts on the names the target goes by: its own, and those the framework pack adds. */
function constraintsOn(require: Record<string, string>, name: string, standsFor?: (n: string) => boolean): [string, string][] {
  return Object.entries(require).filter(([n]) => n.toLowerCase() === name || !!standsFor?.(n.toLowerCase()));
}

function rejecting(require: Record<string, string>, name: string, target: string, standsFor?: (n: string) => boolean): [string, string] | undefined {
  return constraintsOn(require, name, standsFor).find(([, range]) => !satisfies(target, range));
}

/** Whether a dependent's version with this manifest works with `target` of `name`. */
function accepts(manifest: Manifest, name: string, target: string, standsFor?: (n: string) => boolean): boolean {
  return !rejecting(manifest.dependencies ?? {}, name, target, standsFor);
}

/** The PHP version the project is sure to run on: the platform it configures, else the lowest its constraint allows. */
function projectPhp(manifest: any): { version: string; declared: string; exact: boolean } | undefined {
  const platform = manifest?.config?.platform?.php;
  if (typeof platform === 'string') return { version: platform, declared: platform, exact: true };
  const range = manifest?.require?.php;
  const version = typeof range === 'string' ? floorVersion(range) : null;
  return version ? { version, declared: range, exact: false } : undefined;
}

async function check(c: CompatContext): Promise<CompatReport> {
  const issues: Issue[] = [];
  const companions: Companion[] = [];
  const project = JSON.parse(stripBom(c.text));
  const lock = lockOf(path.dirname(c.pkgFile));
  const current = c.installed?.get(c.name) ?? lock.get(c.name)?.version;
  const before = current ? c.info.manifests[current] : undefined;
  const next = c.info.manifests[c.target] ?? {};
  // a problem the installed version already has is not caused by the Update
  const push = (issue: Issue, already: boolean) =>
    issues.push(already ? { ...issue, level: 'info', text: `${issue.text}; already the case with installed ${c.name}@${current}`, alreadyTheCase: true } : issue);

  if (c.info.deprecated[c.target]) issues.push({ level: 'warning', text: `${c.name}@${c.target} is deprecated: ${c.info.deprecated[c.target]}` });

  // 1. the platform it needs
  const php = projectPhp(project);
  const needs = next.platform?.php;
  if (needs && !php) issues.push({ level: 'info', text: `requires PHP ${needs}; composer.json names no PHP version to compare it with` });
  else if (needs && php && !satisfies(php.version, needs)) {
    const was = before?.platform?.php;
    const text = php.exact ? `requires PHP ${needs}, but config.platform.php is ${php.declared}` : `requires PHP ${needs}, but the project allows ${php.declared}`;
    push({ level: php.exact ? 'error' : 'warning', text }, !!was && !satisfies(php.version, was));
  }
  const required = new Set([...Object.keys(project.require ?? {}), ...[...lock.values()].flatMap((p) => Object.keys(p.require))]);
  const newExtensions = Object.keys(next.platform ?? {}).filter((n) => n.startsWith('ext-') && !required.has(n) && !before?.platform?.[n]);
  if (newExtensions.length) issues.push({ level: 'info', text: `needs PHP extensions nothing in the project required before: ${newExtensions.join(', ')}` });

  // 2. its own requirements and conflicts against what is installed
  const installedOf = (name: string): string | undefined => c.installed?.get(name) ?? lock.get(name)?.version;
  const direct = locateDeps(c.text);
  for (const [name, range] of Object.entries(next.dependencies ?? {})) {
    const have = installedOf(name);
    if (!have || satisfies(have, range) || before?.dependencies?.[name] === range) continue;
    // Composer installs one copy of a package: a locked dependency moves with the Update, but a declared one has to be raised too
    if (direct.some((e) => e.name === name)) {
      issues.push({ level: 'warning', text: `requires ${name} ${range}, but ${have} is installed: update ${name} together with it`, peer: { name, range } });
    } else issues.push({ level: 'info', text: `now requires ${name} ${range}; ${have} is installed and would change with the update` });
  }
  for (const [name, range] of Object.entries(next.conflict ?? {})) {
    const have = installedOf(name.toLowerCase());
    if (have && satisfies(have, range)) issues.push({ level: 'error', text: `conflicts with ${name} ${range}, and ${have} is installed`, peer: { name, range: `<${have} || >${have}` } });
  }

  // 3. installed dependencies whose requirements reject the target
  for (const e of direct) {
    if (e.name === c.name) continue;
    const version = installedOf(e.name);
    const require = lock.get(e.name)?.require ?? (version ? c.infos?.get(e.name)?.manifests[version]?.dependencies : undefined);
    const bad = require && rejecting(require, c.name, c.target, c.standsFor);
    if (!version || !bad) continue;
    const [required, range] = bad;
    const info = c.infos?.get(e.name) ?? (await packagist.fetchInfo(e.name, { registry: c.registry }));
    const fixedBy = (info?.versions ?? [])
      .filter((v) => isStable(v) && compare(v, version) > 0 && accepts(info!.manifests[v] ?? {}, c.name, c.target, c.standsFor))
      .sort(compare)
      .pop();
    const dependent = { name: e.name, range };
    const already = !!current && !satisfies(current, range);
    const why = `${e.name}@${version} requires ${required} ${range}`;
    if (fixedBy) {
      push({ level: 'error', text: `${why}: update ${e.name} to ${fixedBy}`, dependent }, already);
      companions.push({ name: e.name, from: version, to: fixedBy, reason: `requires ${required} ${range}` });
    } else {
      push({ level: 'error', text: `${why} and no newer ${e.name} accepts ${c.target}`, dependent }, already);
    }
  }
  return { issues, companions };
}

export const composerCompat: CompatCapability = { check, accepts };
