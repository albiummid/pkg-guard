import * as vscode from 'vscode';
import { isActive } from '@core/analysis/suppressions';
import { Suppression } from '@core/types';
import { settings } from './store';

const DAY_MS = 24 * 60 * 60 * 1000;

const SNOOZES: (vscode.QuickPickItem & { days?: number })[] = [
  { label: 'Until I remove it', description: 'no expiry' },
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
];

/** Asks for the optional reason and the snooze duration of a new Suppression. Undefined when the user cancels either prompt. */
export async function askSuppression(kind: Suppression['kind'], id: string): Promise<Suppression | undefined> {
  const reason = await vscode.window.showInputBox({ prompt: `Why ignore ${id}? (optional)`, placeHolder: 'e.g. only used in tests' });
  if (reason === undefined) return undefined;
  const pick = await vscode.window.showQuickPick(SNOOZES, { placeHolder: `How long to ignore ${id}?` });
  if (!pick) return undefined;
  const text = reason.trim();
  return {
    kind,
    id,
    ...(text ? { reason: text } : {}),
    ...(pick.days ? { expires: new Date(Date.now() + pick.days * DAY_MS).toISOString() } : {}),
  };
}

/** Adds a Suppression to the workspace's list, replacing an earlier one for the same Advisory or package. */
export async function saveSuppression(s: Suppression): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('pkgGuard');
  const own = cfg.inspect<Suppression[]>('suppressions')?.workspaceValue ?? [];
  await cfg.update('suppressions', [...own.filter((x) => !(x.kind === s.kind && x.id === s.id)), s], vscode.ConfigurationTarget.Workspace);
}

/**
 * Removes a Suppression from the workspace's lists, the structured one or the legacy ignore list it came from. An entry that is
 * also set in the user's settings stays until that is edited; the caller is told so.
 */
export async function removeSuppression(kind: Suppression['kind'], id: string): Promise<boolean> {
  const cfg = vscode.workspace.getConfiguration('pkgGuard');
  const structured = cfg.inspect<Suppression[]>('suppressions')?.workspaceValue ?? [];
  if (structured.some((x) => x.kind === kind && x.id === id)) {
    await cfg.update('suppressions', structured.filter((x) => !(x.kind === kind && x.id === id)), vscode.ConfigurationTarget.Workspace);
  }
  const legacy = kind === 'advisory' ? 'ignoredAdvisories' : 'ignoredPackages';
  const own = cfg.inspect<string[]>(legacy)?.workspaceValue ?? [];
  if (own.includes(id)) await cfg.update(legacy, own.filter((x) => x !== id), vscode.ConfigurationTarget.Workspace);
  return !isListed(kind, id);
}

/** Whether a Suppression is set in any scope the settings read from. */
function isListed(kind: Suppression['kind'], id: string): boolean {
  const s = settings();
  return (kind === 'advisory' ? s.ignoredAdvisories : s.ignoredPackages).includes(id) || !!s.suppressions?.some((x) => x.kind === kind && x.id === id);
}

/** Every Suppression the settings hold, legacy ignore lists included, with whether it still applies now. */
export function listSuppressions(now = new Date()): { suppression: Suppression; active: boolean }[] {
  const s = settings();
  const all: Suppression[] = [
    ...s.ignoredAdvisories.map((id) => ({ kind: 'advisory' as const, id })),
    ...s.ignoredPackages.map((id) => ({ kind: 'package' as const, id })),
    ...(s.suppressions ?? []),
  ];
  return all.map((suppression) => ({ suppression, active: isActive(suppression, now) }));
}
