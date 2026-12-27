// The project's virtual environment, read as npm's node_modules is: what is installed, what each distribution requires, and which
// modules it provides.
import * as fs from 'fs';
import * as path from 'path';
import { parseRequirement } from './manifest';
import { normalizeName } from './names';

export interface Distribution {
  version: string;
  requires: { name: string; range: string }[];
  /** the top-level modules it provides; empty when the metadata does not say */
  modules: string[];
}

export interface Venv {
  dir: string;
  /** the Python the environment was made with */
  python?: string;
  distributions: Map<string, Distribution>;
}

const read = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};
const entries = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

function modulesOf(info: string): string[] {
  const top = read(path.join(info, 'top_level.txt'));
  const names = top !== undefined
    ? top.split(/\r?\n/)
    : (read(path.join(info, 'RECORD')) ?? '').split(/\r?\n/).map((line) => {
        const [first, ...rest] = line.split(',')[0].split('/');
        if (!rest.length) return /\.py$/.test(first) ? first.slice(0, -3) : '';
        return rest.some((r) => r.endsWith('.py') || r.endsWith('.pyd') || r.endsWith('.so')) ? first : '';
      });
  return [...new Set(names.map((n) => n.trim()).filter((n) => /^[A-Za-z_]\w*$/.test(n) && n !== '__pycache__'))];
}

function distribution(info: string): [string, Distribution] | undefined {
  const metadata = read(path.join(info, 'METADATA'));
  if (metadata === undefined) return undefined;
  // the headers end at the first empty line; what follows is the description
  const headers = metadata.split(/\r?\n\r?\n/)[0].split(/\r?\n/);
  const header = (key: string) => headers.filter((l) => l.startsWith(`${key}: `)).map((l) => l.slice(key.length + 2).trim());
  const [name] = header('Name');
  const [version] = header('Version');
  if (!name || !version) return undefined;
  const requires = header('Requires-Dist').flatMap((line) => {
    const spec = parseRequirement(line);
    return spec && !spec.url && !/\bextra\s*==/.test(spec.marker ?? '') ? [{ name: spec.name, range: spec.range }] : [];
  });
  return [normalizeName(name), { version, requires, modules: modulesOf(info) }];
}

/** The `.venv` or `venv` of the first of `dirs` that has one. */
export function readVenv(dirs: string[]): Venv | undefined {
  for (const dir of dirs.flatMap((d) => [path.join(d, '.venv'), path.join(d, 'venv')])) {
    const lib = path.join(dir, 'lib');
    const sites = [path.join(dir, 'Lib', 'site-packages'), ...entries(lib).filter((n) => n.startsWith('python')).map((n) => path.join(lib, n, 'site-packages'))];
    const site = sites.find((s) => fs.existsSync(s));
    if (!site) continue;
    const distributions = new Map(entries(site).filter((n) => n.endsWith('.dist-info')).flatMap((n) => {
      const found = distribution(path.join(site, n));
      return found ? [found] : [];
    }));
    const python = /^version(?:_info)?\s*=\s*(\d+\.\d+(?:\.\d+)?)/m.exec(read(path.join(dir, 'pyvenv.cfg')) ?? '')?.[1];
    return { dir, python, distributions };
  }
  return undefined;
}
