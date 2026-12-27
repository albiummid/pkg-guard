// composer.lock and vendor/composer/installed.json: the packages they list, with what each requires, replaces and autoloads.
import { isPackageName } from './manifest';
import { Graph } from '../../types/index';

export interface LockedPackage {
  name: string;
  /** without the `v` of a tag; a branch (`dev-main`) stays as written */
  version: string;
  require: Record<string, string>;
  /** names this package stands in for (`laravel/framework` replaces `illuminate/*`) */
  replaces: string[];
  /** the namespace prefixes its classes live under (PSR-4 and PSR-0) */
  namespaces: string[];
  dev: boolean;
}

function packageOf(p: any, dev: boolean): LockedPackage | undefined {
  if (typeof p?.name !== 'string' || typeof p?.version !== 'string') return undefined;
  const namespaces = [p.autoload?.['psr-4'], p.autoload?.['psr-0']].flatMap((m) => Object.keys(m ?? {})).filter(Boolean);
  return {
    name: p.name.toLowerCase(),
    version: p.version.replace(/^v(?=\d)/i, ''),
    require: p.require ?? {},
    replaces: [...Object.keys(p.replace ?? {}), ...Object.keys(p.provide ?? {})].map((n) => n.toLowerCase()),
    namespaces,
    dev,
  };
}

/** The packages of a composer.lock; throws when the text is not one. */
export function readLock(text: string): Map<string, LockedPackage> {
  const lock = JSON.parse(text);
  if (!Array.isArray(lock?.packages)) throw new Error('it has no "packages" list');
  const out = new Map<string, LockedPackage>();
  for (const [list, dev] of [[lock.packages, false], [lock['packages-dev'] ?? [], true]] as [any[], boolean][]) {
    for (const raw of list) {
      const p = packageOf(raw, dev);
      if (p) out.set(p.name, p);
    }
  }
  return out;
}

/** The installed versions of a vendor/composer/installed.json, and whether the dev packages were installed. */
export function readInstalled(text: string): { versions: Map<string, string>; dev: boolean } {
  const data = JSON.parse(text);
  const list: any[] = Array.isArray(data) ? data : (data?.packages ?? []);
  const versions = new Map<string, string>();
  for (const raw of list) {
    const p = packageOf(raw, false);
    if (p) versions.set(p.name, p.version);
  }
  return { versions, dev: data?.dev !== false };
}

/** A branch build has no version to compare or to ask OSV.dev about. */
export const isBranch = (version: string): boolean => /^dev-|-dev$/i.test(version);

/** The dependency graph of the locked packages, from the `require` entries of each, with a root per locked direct dependency. */
export function buildGraph(lock: Map<string, LockedPackage>, direct: string[]): Graph {
  const replacedBy = new Map<string, LockedPackage>();
  for (const p of lock.values()) for (const name of p.replaces) replacedBy.set(name, p);
  const idOf = (p: LockedPackage) => `${p.name}@${p.version}`;
  const nodes: Graph['nodes'] = new Map();
  const roots: Graph['roots'] = new Map();
  for (const p of lock.values()) {
    if (isBranch(p.version)) continue;
    const deps = Object.keys(p.require)
      .map((n) => n.toLowerCase())
      .filter(isPackageName)
      .flatMap((n) => {
        const d = lock.get(n) ?? replacedBy.get(n);
        return d && d !== p && !isBranch(d.version) ? [idOf(d)] : [];
      });
    nodes.set(idOf(p), { id: idOf(p), name: p.name, version: p.version, deps: [...new Set(deps)] });
  }
  for (const name of direct) {
    const p = lock.get(name);
    if (p && !isBranch(p.version)) roots.set(name, idOf(p));
  }
  return { kind: 'composer', nodes, roots };
}
