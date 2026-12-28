// The Compatibility check of Cargo: the Rust version the target needs, and whether the release was yanked. Cargo builds
// incompatible versions of a crate side by side, so what else depends on it is not broken by an Update.
import type { CompatCapability } from '../adapter';
import { workspaceOf } from './resolve';
import { order } from './version';
import { parseToml } from '../../tomlManifest';
import { stripBom } from '../../text';
import { CompatContext, CompatReport, Issue } from '../../types';

const full = (v: string) => [...v.split('.'), '0', '0'].slice(0, 3).join('.');

function tableOf(text: string): any {
  try {
    return parseToml(text);
  } catch {
    return undefined;
  }
}

/** The package's `rust-version`, its own or the one it takes from the workspace. */
function rustVersion(c: CompatContext): string | undefined {
  const text = stripBom(c.text);
  const manifest = tableOf(text);
  const own = manifest?.package?.['rust-version'];
  if (typeof own === 'string') return own;
  if (manifest?.package && own?.workspace !== true) return undefined;
  const shared = tableOf(workspaceOf(text, c.pkgFile)?.text ?? '')?.workspace?.package?.['rust-version'];
  return typeof shared === 'string' ? shared : undefined;
}

async function check(c: CompatContext): Promise<CompatReport> {
  const issues: Issue[] = [];
  if (c.info.deprecated[c.target]) issues.push({ level: 'warning', text: `${c.name}@${c.target}: ${c.info.deprecated[c.target]}` });
  const needs = c.info.manifests[c.target]?.platform?.rust;
  const declared = rustVersion(c);
  if (needs && !declared) issues.push({ level: 'info', text: `requires Rust ${needs}; Cargo.toml declares no rust-version to compare it with` });
  else if (needs && declared && order.compare(full(needs), full(declared)) > 0) {
    const current = c.installed?.get(c.name);
    const before = current ? c.info.manifests[current]?.platform?.rust : undefined;
    const already = !!before && order.compare(full(before), full(declared)) > 0;
    issues.push(
      already
        ? { level: 'info', text: `requires Rust ${needs}, but rust-version is ${declared}; already the case with ${c.name}@${current}`, alreadyTheCase: true }
        : { level: 'error', text: `requires Rust ${needs}, but rust-version is ${declared}` },
    );
  }
  return { issues, companions: [] };
}

export const cargoCompat: CompatCapability = { check, accepts: () => true };
