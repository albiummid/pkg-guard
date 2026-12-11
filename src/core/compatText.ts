import { CompatReport } from '../types';

/** The text of a Compatibility check result, as the hosts show it. */
export function formatCompatCheck(name: string, from: string | undefined, to: string, r: CompatReport): string {
  const icon = { error: '✖', warning: '⚠', info: 'ℹ' } as const;
  const lines = [`${name} ${from ?? '?'} → ${to}`, ''];
  if (!r.issues.length) lines.push('✔ No compatibility problems found.');
  for (const lvl of ['error', 'warning', 'info'] as const) for (const x of r.issues.filter((y) => y.level === lvl)) lines.push(`${icon[lvl]} ${x.text}`);
  if (r.companions.length) {
    lines.push('', 'Companion updates:');
    for (const c of r.companions) lines.push(`  • ${c.name} ${c.from} → ${c.to}  (${c.reason})`);
  }
  return lines.join('\n');
}
