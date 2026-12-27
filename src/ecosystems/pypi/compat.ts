// The Compatibility check of PyPI: the Python the target needs, its requirements against what is installed, and the dependencies
// whose own requirements would reject it.
import * as fs from 'fs';
import * as path from 'path';
import type { CompatCapability } from '../adapter';
import { stripBom } from '../../text';
import { parseToml } from '../../tomlManifest';
import { Companion, CompatContext, CompatReport, Issue, Manifest } from '../../types';
import { LOCK_FILES, readLock } from './lock';
import { kindOf, locateDeps } from './manifest';
import { normalizeName } from './names';
import { fetchRelease, pypiRegistry } from './registry';
import { projectDir } from './resolve';
import { floorVersion, matches } from './specifier';
import { readVenv } from './venv';

/** The Python the project is sure to run on: the lowest its manifest allows, else the one of its virtual environment. */
function projectPython(text: string, venvPython?: string): { version: string; declared: string } | undefined {
  let declared: unknown;
  if (kindOf(text) !== 'requirements') {
    try {
      const toml: any = parseToml(text);
      declared = toml.project?.['requires-python'] ?? toml.tool?.poetry?.dependencies?.python ?? toml.requires?.python_full_version ?? toml.requires?.python_version;
    } catch {
      /* a half-typed manifest names no Python */
    }
  }
  if (typeof declared === 'string') {
    const version = floorVersion(declared);
    if (version) return { version, declared };
  }
  return venvPython ? { version: venvPython, declared: venvPython } : undefined;
}

/** What each locked or installed package requires, with its version. */
function installedRequirements(dir: string): Map<string, { version: string; requires: Record<string, string> }> {
  const out = new Map<string, { version: string; requires: Record<string, string> }>();
  for (const [file, tool] of LOCK_FILES) {
    try {
      for (const p of readLock(stripBom(fs.readFileSync(path.join(dir, file), 'utf8')), tool).packages) {
        out.set(p.name, { version: p.version, requires: Object.fromEntries(p.deps.flatMap((d) => (d.range ? [[d.name, d.range]] : []))) });
      }
    } catch {
      /* no such lockfile, or one the scan already reported */
    }
  }
  for (const [name, d] of readVenv([dir])?.distributions ?? []) out.set(name, { version: d.version, requires: Object.fromEntries(d.requires.map((r) => [r.name, r.range])) });
  return out;
}

function accepts(manifest: Manifest, name: string, target: string): boolean {
  const range = manifest.dependencies?.[normalizeName(name)];
  return !range || matches(target, range);
}

async function check(c: CompatContext): Promise<CompatReport> {
  const issues: Issue[] = [];
  const companions: Companion[] = [];
  const dir = projectDir(c.pkgFile);
  const known = installedRequirements(dir);
  const name = normalizeName(c.name);
  const current = c.installed?.get(name) ?? known.get(name)?.version;
  const installedOf = (n: string) => c.installed?.get(n) ?? known.get(n)?.version;
  const next = (await fetchRelease(name, c.target)) ?? c.info.manifests[c.target] ?? {};

  if (c.info.deprecated[c.target]) issues.push({ level: 'warning', text: `${name}@${c.target}: ${c.info.deprecated[c.target]}` });

  const python = projectPython(c.text, readVenv([dir])?.python);
  const needs = next.platform?.python;
  if (needs && !python) issues.push({ level: 'info', text: `requires Python ${needs}; the project names no Python version to compare it with` });
  else if (needs && python && !matches(python.version, needs)) {
    const was = current ? c.info.manifests[current]?.platform?.python : undefined;
    const already = !!was && !matches(python.version, was);
    const text = `requires Python ${needs}, but the project allows ${python.declared}`;
    issues.push(already ? { level: 'info', text: `${text}; already the case with installed ${name}@${current}`, alreadyTheCase: true } : { level: 'warning', text });
  }

  const direct = locateDeps(c.text);
  for (const [dependency, range] of Object.entries(next.dependencies ?? {})) {
    const have = installedOf(dependency);
    if (!have || !range || matches(have, range)) continue;
    // an environment holds one copy of a project: a locked one moves with the Update, a declared one has to be raised too
    if (direct.some((e) => e.name === dependency)) issues.push({ level: 'warning', text: `requires ${dependency} ${range}, but ${have} is installed: update ${dependency} together with it`, peer: { name: dependency, range } });
    else issues.push({ level: 'info', text: `now requires ${dependency} ${range}; ${have} is installed and would change with the update` });
  }

  for (const dependent of new Set(direct.map((e) => e.name))) {
    if (dependent === name) continue;
    const own = known.get(dependent);
    const range = own?.requires[name];
    if (!own || !range || matches(c.target, range)) continue;
    const info = c.infos?.get(dependent) ?? (await pypiRegistry.fetchInfo(dependent, { registry: c.registry }));
    const latest = info?.latest;
    const release = latest && latest !== own.version ? await fetchRelease(dependent, latest) : null;
    const already = !!current && !matches(current, range);
    const why = `${dependent}@${own.version} requires ${name} ${range}`;
    const fixed = release && accepts(release, name, c.target) ? latest : undefined;
    const text = fixed ? `${why}: update ${dependent} to ${fixed}` : `${why} and no newer ${dependent} accepts ${c.target}`;
    issues.push(already ? { level: 'info', text: `${text}; already the case with installed ${name}@${current}`, alreadyTheCase: true, dependent: { name: dependent, range } } : { level: 'error', text, dependent: { name: dependent, range } });
    if (fixed) companions.push({ name: dependent, from: own.version, to: fixed, reason: `requires ${name} ${range}` });
  }
  return { issues, companions };
}

export const pypiCompat: CompatCapability = { check, accepts: (manifest, name, target) => accepts(manifest, name, target) };
