// uv.lock, poetry.lock, pdm.lock and Pipfile.lock: the locked packages and, where the format records them, what each one requires.
import { parseToml } from '../../tomlManifest';
import { parseRequirement } from './manifest';
import { normalizeName } from './names';

export interface Requirement {
  name: string;
  /** the version the lockfile picked, when it says */
  version?: string;
  range?: string;
}

export interface LockedPackage {
  name: string;
  version: string;
  deps: Requirement[];
}

export type LockTool = 'uv' | 'poetry' | 'pdm' | 'pipenv';

export interface Lock {
  tool: LockTool;
  packages: LockedPackage[];
  /** Whether the format records what requires what (Pipfile.lock does not). */
  edges: boolean;
}

export const LOCK_FILES: [file: string, tool: LockTool][] = [['uv.lock', 'uv'], ['poetry.lock', 'poetry'], ['pdm.lock', 'pdm'], ['Pipfile.lock', 'pipenv']];

const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** uv's `dependencies`, its extras and its dependency groups. */
function uvDeps(p: any): Requirement[] {
  const groups = [p.dependencies, ...Object.values(p['optional-dependencies'] ?? {}), ...Object.values(p['dev-dependencies'] ?? {})];
  return groups.flatMap(list).map((d: any) => ({ name: normalizeName(String(d.name)), version: typeof d.version === 'string' ? d.version : undefined }));
}

function poetryDeps(p: any): Requirement[] {
  return Object.entries<any>(p.dependencies ?? {}).flatMap(([name, spec]) => (Array.isArray(spec) ? spec : [spec]).map((s: any) => {
    const range = typeof s === 'string' ? s : s?.version;
    return { name: normalizeName(name), range: typeof range === 'string' ? range : undefined };
  }));
}

function pdmDeps(p: any): Requirement[] {
  return list(p.dependencies).flatMap((text) => {
    const spec = typeof text === 'string' ? parseRequirement(text) : null;
    return spec && !spec.url ? [{ name: spec.name, range: spec.range || undefined }] : [];
  });
}

/** Throws when the file is not the lockfile its name says. */
export function readLock(text: string, tool: LockTool): Lock {
  if (tool === 'pipenv') {
    const json = JSON.parse(text);
    if (!json || typeof json !== 'object' || (!json.default && !json.develop)) throw new Error('no default or develop section');
    const packages = [json.default, json.develop].flatMap((section) => Object.entries<any>(section ?? {}))
      .flatMap(([name, p]) => (typeof p?.version === 'string' ? [{ name: normalizeName(name), version: p.version.replace(/^===?/, ''), deps: [] }] : []));
    return { tool, packages, edges: false };
  }
  const toml = parseToml(text);
  const depsOf = tool === 'uv' ? uvDeps : tool === 'poetry' ? poetryDeps : pdmDeps;
  const packages = list(toml.package)
    // the project itself and its workspace members are not packages of the registry
    .filter((p: any) => typeof p?.name === 'string' && typeof p.version === 'string' && !p.source?.editable && !p.source?.virtual)
    .map((p: any) => ({ name: normalizeName(p.name), version: p.version, deps: depsOf(p) }));
  return { tool, packages, edges: true };
}
