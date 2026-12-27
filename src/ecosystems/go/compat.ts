// The Compatibility check of a Go module Update, from the go.mod of the target: the Go version it needs, the requirements it would
// raise (Go selects the highest version any module asks for), and a retraction or deprecation.
import type { CompatCapability } from '../adapter';
import { CompatContext, CompatReport, Issue } from '../../types';
import { parseGoMod } from './gomod';
import { fetchMod } from './registry';
import { bare, order } from './version';

/** Go versions such as `1.21` or `1.21.3`. */
function newer(a: string, b: string): boolean {
  const x = a.split(/[.a-z]+/).map(Number);
  const y = b.split(/[.a-z]+/).map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

async function check(c: CompatContext): Promise<CompatReport> {
  const issues: Issue[] = [];
  const project = parseGoMod(c.text);
  const target = bare(c.target);
  if (c.info.deprecated[target]) issues.push({ level: 'warning', text: `${c.name}@v${target}: ${c.info.deprecated[target]}` });
  const next = await fetchMod(c.name, target);
  if (!next) {
    issues.push({ level: 'info', text: `the go.mod of ${c.name}@v${target} could not be read, so its Go version and requirements were not checked` });
    return { issues, companions: [] };
  }
  if (next.go && project.go && newer(next.go, project.go)) {
    issues.push({ level: 'warning', text: `requires Go ${next.go}, but go.mod declares ${project.go}: the update raises the go directive and needs that toolchain` });
  } else if (next.go && !project.go) issues.push({ level: 'info', text: `requires Go ${next.go}; go.mod names no Go version to compare it with` });
  const raised = next.requires.flatMap((r) => {
    const have = project.requires.find((p) => p.path === r.path);
    return have && order.compare(bare(r.version), bare(have.version)) > 0 ? [`${r.path} ${have.version} → ${r.version}`] : [];
  });
  if (raised.length) issues.push({ level: 'info', text: `also raises ${raised.join(', ')}` });
  return { issues, companions: [] };
}

export const goCompat: CompatCapability = { check };
