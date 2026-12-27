// The PyPI wording of the upgrade report.
import type { UpgradeReportSupport } from '../adapter';
import { parseToml } from '../../tomlManifest';
import { ReportRow } from '../../types';
import { rewriteRange } from './specifier';
import { compare } from './version';

function installCommands(tool: string, rows: ReportRow[]): string[] {
  const lines: string[] = [];
  for (const [section, flag] of [['dependencies', ''], ['devDependencies', tool === 'poetry' ? ' --group dev' : ' --dev'], ['optionalDependencies', '']] as const) {
    const best = new Map<string, ReportRow>();
    for (const x of rows) if (x.section === section && (!best.has(x.name) || compare(x.target, best.get(x.name)!.target) > 0)) best.set(x.name, x);
    const specs = [...best.values()].map((x) => {
      const range = rewriteRange(x.range, x.target);
      return `"${x.name}${tool === 'poetry' && !/^[<>=!~]/.test(range) ? '@' : ''}${range}"`;
    });
    if (!specs.length) continue;
    const command = tool === 'uv' ? `uv add${flag}` : tool === 'poetry' ? `poetry add${flag}` : tool === 'pdm' ? `pdm add${flag}` : tool === 'pipenv' ? `pipenv install${flag}` : 'pip install';
    lines.push(`${command} ${specs.join(' ')}`);
  }
  return lines;
}

export const pypiReport: UpgradeReportSupport = {
  installCommands,
  noteRow: () => {},
  projectName(text) {
    try {
      const toml: any = parseToml(text);
      return toml.project?.name ?? toml.tool?.poetry?.name;
    } catch {
      return undefined;
    }
  },
  wording: {
    unchecked: 'Python-version and dependency compatibility was not checked; "safe" only reflects the version numbers.',
    safe: 'Patch and minor releases of 1.0.0+ packages. Python projects do not all follow semantic versioning, so read the changelog; no requirement conflicts were found.',
    caution: '0.x minor releases (which may break) and upgrades with Python-version or requirement problems.',
  },
};
