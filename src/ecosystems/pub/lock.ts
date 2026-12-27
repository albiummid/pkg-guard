// pubspec.lock, which lists the packages without saying which needs which, and the two files of .dart_tool/ that do.
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { isPackageName } from './manifest';
import { child, mapOf, parseYaml } from './yaml';
import { stripBom } from '../../text';

export interface LockedPackage {
  name: string;
  version: string;
  /** `direct main`, `direct dev`, `direct overridden` or `transitive` */
  dependency: string;
  /** from pub.dev, the only source there is anything to check for */
  hosted: boolean;
  source: string;
}

/** The packages of a pubspec.lock; throws when the text is not one. */
export function readLock(text: string): Map<string, LockedPackage> {
  const packages = child(parseYaml(stripBom(text)), 'packages');
  if (!packages) throw new Error('it has no "packages" map');
  const out = new Map<string, LockedPackage>();
  for (const p of packages.children) {
    const version = child(p.children, 'version')?.value;
    const source = child(p.children, 'source')?.value ?? '';
    const url = mapOf(child(p.children, 'description')).url;
    if (!isPackageName(p.key) || !version) continue;
    const hosted = source === 'hosted' && (!url || /^https?:\/\/pub\.(dev|dartlang\.org)\/?$/.test(url));
    out.set(p.key, { name: p.key, version, dependency: child(p.children, 'dependency')?.value ?? '', hosted, source });
  }
  return out;
}

const read = (file: string): Promise<string | undefined> => fs.promises.readFile(file, 'utf8').then(stripBom, () => undefined);

/** The folder a package_config.json names for a package. A network location is never opened: the file comes with the project. */
function packageDir(rootUri: string, base: string): string | undefined {
  try {
    if (rootUri.startsWith('file:')) return new URL(rootUri).host ? undefined : fileURLToPath(rootUri);
    return /^([/\\]|[A-Za-z][\w+.-]*:)/.test(rootUri) ? undefined : path.resolve(base, rootUri);
  } catch {
    return undefined;
  }
}

/** What each package needs, by name: from package_graph.json, or else from the pubspec of each package in package_config.json. */
export async function readEdges(dir: string): Promise<Map<string, string[]> | undefined> {
  const tool = path.join(dir, '.dart_tool');
  const json = async (name: string): Promise<any> => {
    try {
      return JSON.parse((await read(path.join(tool, name)))!);
    } catch {
      return undefined;
    }
  };
  const graph = await json('package_graph.json');
  if (Array.isArray(graph?.packages)) return new Map(graph.packages.map((p: any) => [String(p?.name), (Array.isArray(p?.dependencies) ? p.dependencies : []).map(String)]));
  const config = await json('package_config.json');
  if (!Array.isArray(config?.packages)) return undefined;
  const out = new Map<string, string[]>();
  for (const p of config.packages) {
    const root = typeof p?.rootUri === 'string' ? packageDir(p.rootUri, tool) : undefined;
    const pubspec = root && (await read(path.join(root, 'pubspec.yaml')));
    if (pubspec) out.set(String(p.name), (child(parseYaml(pubspec), 'dependencies')?.children ?? []).map((c) => c.key));
  }
  return out.size ? out : undefined;
}
