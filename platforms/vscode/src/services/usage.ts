import * as path from 'path';
import * as vscode from 'vscode';
import { DepUsage, UsageManifestInput } from '@core/types';
import { SOURCE_EXTENSIONS, scanWorkspaceUsage } from '@core/ecosystems/npm/imports/usage';
import { onDidChange, output, states } from './store';

/** Per-manifest import usage map, keyed by manifest URI string (same keys as `states`). */
export const usages = new Map<string, Record<string, DepUsage>>();
export const onDidChangeUsage = new vscode.EventEmitter<void>();

let refreshTimer: NodeJS.Timeout | undefined;
let ticket = 0;

function isSourcePath(filePath: string): boolean {
  return !/[\\/]node_modules[\\/]/.test(filePath) && SOURCE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function usageOf(uri: vscode.Uri, name: string): DepUsage | undefined {
  return usages.get(uri.toString())?.[name];
}

export async function refreshUsage(): Promise<void> {
  const myTicket = ++ticket;
  const manifestList: Array<{ key: string; uri: vscode.Uri; input: UsageManifestInput }> = [];
  for (const [key, st] of states) {
    const uri = vscode.Uri.parse(key);
    if (uri.scheme !== 'file') continue;
    manifestList.push({
      key,
      uri,
      input: { pkgFile: uri.fsPath, declared: [...new Set(st.result.entries.map((e) => e.name))] },
    });
  }
  if (!manifestList.length) {
    if (usages.size > 0) {
      usages.clear();
      onDidChangeUsage.fire();
    }
    return;
  }

  const folderRoots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  const roots = folderRoots.length ? folderRoots : [...new Set(manifestList.map((m) => path.dirname(m.uri.fsPath)))];

  // Unsaved buffers are filtered inside scanWorkspaceUsage using the same ignore rules as disk files.
  const overrides = new Map<string, string>();
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.uri.scheme === 'file' && doc.isDirty && isSourcePath(doc.fileName)) {
      overrides.set(doc.uri.fsPath, doc.getText());
    }
  }

  const { usage: result } = await scanWorkspaceUsage(
    roots,
    manifestList.map((m) => m.input),
    overrides,
  );
  if (myTicket !== ticket) return;

  usages.clear();
  for (const m of manifestList) {
    const map = result[m.input.pkgFile];
    if (map) usages.set(m.key, map);
  }
  onDidChangeUsage.fire();
}

export function scheduleUsageRefresh(delay = 300): void {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void refreshUsage().catch((e) => output.appendLine(`usage refresh failed: ${e}`));
  }, delay);
}

export function registerUsageTracking(ctx: vscode.ExtensionContext): void {
  const watcher = vscode.workspace.createFileSystemWatcher('**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx,vue,svelte,astro}');
  const onSourceFile = (u: vscode.Uri) => {
    if (isSourcePath(u.fsPath)) scheduleUsageRefresh();
  };
  watcher.onDidCreate(onSourceFile);
  watcher.onDidChange(onSourceFile);
  watcher.onDidDelete(onSourceFile);

  const folderChanged = () => scheduleUsageRefresh();
  ctx.subscriptions.push(
    onDidChangeUsage,
    watcher,
    { dispose: () => clearTimeout(refreshTimer) },
    // Coalesce scan results, saves, and file-system watcher events into one debounced refresh.
    onDidChange.event(() => scheduleUsageRefresh()),
    vscode.workspace.onDidSaveTextDocument((d) => {
      if (d.uri.scheme === 'file' && isSourcePath(d.fileName)) scheduleUsageRefresh();
    }),
    vscode.workspace.onDidDeleteFiles(folderChanged),
    vscode.workspace.onDidRenameFiles(folderChanged),
    vscode.workspace.onDidChangeWorkspaceFolders(folderChanged),
  );

  if (states.size > 0) scheduleUsageRefresh(0);
}
