import * as path from 'path';
import * as vscode from 'vscode';
import { fixVulns, registerCommands } from './commands/commands';
import { fixEffect } from '@core/analysis/fixes';
import { nextExpiryDelay } from '@core/analysis/suppressions';
import { effectiveSettings } from '@core/analysis/policy';
import { buildFindings } from '@core/analysis/findings';
import { lineSummaries } from '@core/analysis/lineSummary';
import { DepUsage, Finding, Fix, LineSummary, ScanResult } from '@core/types';
import { install, offerInstall } from './services/install';
import { clearOsvCache } from '@core/sources/osv';
import { adapterForManifest, listEcosystems } from '@core/ecosystems/registry';
import { scan } from '@core/analysis/scan';
import { clearUsageCache, formatUsageHover } from '@core/ecosystems/npm/imports/usage';
import { beginScan, cancelScans, commitScan, ecosystemNotes, findProjects, isEnabledManifest, onDidChange, output, pruneStates, scanUri, settings, State, states } from './services/store';
import { MANIFEST_SELECTORS } from './ecosystems.generated';
import { PackagesTree } from './views/tree';
import { askSuppression, saveSuppression } from './services/suppressions';
import { registerImportWarnings } from './views/imports';
import { onDidChangeUsage, registerUsageTracking, usages } from './services/usage';

const timers = new Map<string, NodeJS.Timeout>();
/** documents whose scan is running right now */
const running = new Set<string>();

let diagnostics: vscode.DiagnosticCollection;
let status: vscode.StatusBarItem;
const decos = {
  error: vscode.window.createTextEditorDecorationType({}),
  warning: vscode.window.createTextEditorDecorationType({}),
  info: vscode.window.createTextEditorDecorationType({}),
};

/** A manifest of an enabled ecosystem on disk: not a git / diff / untitled view of one, and not a node_modules copy (see isEnabledManifest). */
function isManifest(doc: vscode.TextDocument): boolean {
  return doc.uri.scheme === 'file' && isEnabledManifest(doc.uri.fsPath);
}

/** Every ecosystem keeps its own registry cache: a Re-scan fetches them all again. */
function clearRegistryCaches(): void {
  for (const { adapter } of listEcosystems()) {
    adapter.registry.clearCache();
    adapter.vulnerabilitySource?.clearCache();
  }
}

/** Escapes Markdown syntax in text that came from package.json or an advisory, so it renders as written. */
function escapeMarkdown(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, '\\$&');
}

function toSeverity(s: Finding['level']): vscode.DiagnosticSeverity {
  return s === 'error' ? vscode.DiagnosticSeverity.Error : s === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information;
}

/** Drops what an open document of a disabled ecosystem showed: its scan result and its diagnostics. */
function forgetDisabled(doc: vscode.TextDocument): void {
  states.delete(doc.uri.toString());
  diagnostics.delete(doc.uri);
}
function schedule(doc: vscode.TextDocument, delay = 300): void {
  if (!isManifest(doc)) return;
  const key = doc.uri.toString();
  clearTimeout(timers.get(key));
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      void run(doc);
    }, delay),
  );
}

async function run(doc: vscode.TextDocument): Promise<void> {
  const key = doc.uri.toString();
  const seq = beginScan(key);
  const version = doc.version;
  const { settings: s, notes: policyNotes } = await effectiveSettings(settings(), doc.uri.fsPath);
  running.add(key);
  status.text = '$(sync~spin) Pkg Guard';
  status.show();
  let result: ScanResult;
  try {
    result = await scan(doc.getText(), doc.uri.fsPath, s);
    result.notes.push(...policyNotes, ...ecosystemNotes(doc.uri.fsPath));
  } catch (e) {
    output.appendLine(`[${doc.fileName}] scan failed: ${e}`);
    running.delete(key);
    updateStatus(vscode.window.activeTextEditor); // leave the busy spinner
    return;
  }
  running.delete(key);
  const findings = buildFindings(result, s);
  // superseded by a newer scan (an edit, a re-scan, or the document was closed): its result is the newer one's to publish
  if (!commitScan(key, seq, { version, result, findings })) {
    updateStatus(vscode.window.activeTextEditor);
    return;
  }
  for (const n of result.notes) output.appendLine(`[${doc.fileName}] ${n}`);
  onDidChange.fire(); // the sidebar reads the same state
  publish(doc);
  updateStatus(vscode.window.activeTextEditor);
}

function publish(doc: vscode.TextDocument): void {
  const st = states.get(doc.uri.toString());
  if (!st) return;
  diagnostics.set(
    doc.uri,
    // one Problem for each dependency: VS Code lists every Problem of a line above the hover card, which has the details
    lineSummaries(st.findings).map((s) => {
      const mine = st.findings.filter((f) => f.entry.line === s.line && f.entry.name === s.name);
      const { entry } = mine[0];
      const d = new vscode.Diagnostic(new vscode.Range(entry.line, entry.nameStart, entry.line, entry.end), `${s.name}: ${s.text.replace(/^⚠ /, '')}`, toSeverity(s.level));
      d.source = 'pkg-guard';
      const advisory = mine.find((f) => f.level === s.level && f.code && f.url);
      if (advisory?.code && advisory.url) d.code = { value: advisory.code, target: vscode.Uri.parse(advisory.url) };
      return d;
    }),
  );
  for (const ed of vscode.window.visibleTextEditors) if (ed.document === doc) decorate(ed);
}

const RANK = { error: 3, warning: 2, info: 1 } as const;
const MAX_PACKAGES = 5;

/** The hover card of a dependency line: vulnerable packages, the other Findings, the Fixes as links, then usage. */
function summaryCard(uri: string, summary: LineSummary, findings: Finding[], usage: DepUsage | undefined): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = { enabledCommands: ['pkgGuard.applyFix'] };
  const blocks = [`**${escapeMarkdown(summary.name)}** ${escapeMarkdown(findings[0]?.entry.range ?? '')}`];
  if (summary.headline) {
    const rows = summary.packages.slice(0, MAX_PACKAGES).map((p) => {
      const name = p.url && /^https?:/.test(p.url) ? `[${escapeMarkdown(p.name)}](${p.url})` : escapeMarkdown(p.name);
      return `| ${name} | ${p.count} | ${escapeMarkdown(p.version)}${p.fixedIn ? ` → ${escapeMarkdown(p.fixedIn)}` : ', no fix'} |`;
    });
    const rest = summary.packages.length - MAX_PACKAGES;
    if (rest > 0) rows.push(`| +${rest} more | | |`);
    blocks.push(`**⚠ ${escapeMarkdown(summary.headline)}**`, ['| Package | Count | Installed → fixed |', '|:--|:-:|:--|', ...rows].join('\n'));
  }
  if (summary.notes.length) blocks.push(summary.notes.map(escapeMarkdown).join('  \n'));
  // ignoring stays in the Quick Fix menu: a line can have dozens of advisories
  const links = findings.flatMap((f) => f.fixes.filter((fx) => fx.type !== 'ignoreAdvisory' && fx.type !== 'ignorePackage').map((fx) => {
    // the link names the Finding and the Fix itself, not their position in a list that a re-scan may have reordered
    // VS Code percent-decodes a command link's arguments a second time, which would turn the %3A of a Windows drive (or the
    // %20 of a space) inside the URI into another URI. Written as a JSON escape, a % survives both decodes.
    const args = encodeURIComponent(JSON.stringify([uri, f.entry.line, f.kind, f.message, fx]).replace(/%/g, '\\u0025'));
    return `[${escapeMarkdown(fx.title)}](command:pkgGuard.applyFix?${args})`;
  }));
  if (links.length) blocks.push(links.join('  \n'));
  if (usage) blocks.push(escapeMarkdown(formatUsageHover(usage)));
  md.appendMarkdown(blocks.join('\n\n'));
  return md;
}

function decorate(ed: vscode.TextEditor): void {
  const uri = ed.document.uri.toString();
  const st = states.get(uri);
  const buckets: Record<Finding['level'], vscode.DecorationOptions[]> = { error: [], warning: [], info: [] };
  if (st && st.version === ed.document.version) {
    const byLine = new Map<number, LineSummary[]>();
    for (const s of lineSummaries(st.findings)) byLine.set(s.line, [...(byLine.get(s.line) ?? []), s]);
    for (const [line, summaries] of byLine) {
      summaries.sort((a, b) => RANK[b.level] - RANK[a.level]);
      const worst = summaries[0].level;
      const text = summaries.map((s) => s.text).join('  ');
      const end = ed.document.lineAt(line).text.length;
      buckets[worst].push({
        range: new vscode.Range(line, end, line, end),
        hoverMessage: summaries.map((s) => summaryCard(uri, s, st.findings.filter((f) => f.entry.line === line && f.entry.name === s.name), usages.get(uri)?.[s.name])),
        renderOptions: { after: { contentText: `   ${text}`, fontStyle: 'italic', color: new vscode.ThemeColor(worst === 'error' ? 'editorError.foreground' : worst === 'warning' ? 'editorWarning.foreground' : 'editorCodeLens.foreground') } },
      });
    }
  }
  ed.setDecorations(decos.error, buckets.error);
  ed.setDecorations(decos.warning, buckets.warning);
  ed.setDecorations(decos.info, buckets.info);
}

function updateStatus(ed: vscode.TextEditor | undefined): void {
  const st = ed && isManifest(ed.document) ? states.get(ed.document.uri.toString()) : undefined;
  if (!st) {
    status.hide();
    return;
  }
  const vulns = st.findings.filter((f) => f.kind === 'vuln' || f.kind === 'transitive').length;
  const updates = st.findings.filter((f) => f.kind === 'outdated').length;
  status.text = `$(shield) ${vulns} vulnerable · ${updates} updates`;
  status.tooltip = `Pkg Guard (${st.result.source === 'audit' ? 'audit CLI' : st.result.source === 'osv' ? 'OSV.dev' : 'no vulnerability data'}) — click to re-scan`;
  status.backgroundColor = vulns ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  status.show();
}

async function applyFix(doc: vscode.TextDocument, f: Finding, fx: Fix): Promise<void> {
  const effect = fixEffect(doc.getText(), f.entry, fx, doc.uri.fsPath);
  if (effect.type === 'setting') {
    // ignoring asks for an optional reason and a snooze, then keeps the Suppression with them in the workspace's own list
    const kind = effect.key === 'ignoredAdvisories' ? 'advisory' : 'package';
    const sup = effect.value ? await askSuppression(kind, effect.value) : undefined;
    if (sup) await saveSuppression(sup);
    return;
  }
  const st = states.get(doc.uri.toString());
  const pm = st?.result.pm;
  if (effect.type === 'install') {
    if (pm) await install(doc, pm, [f.entry.name]);
    return;
  }
  // The edit positions come from the scan: refuse when the document changed since, instead of editing the wrong text.
  if (fx.type === 'setVersion') {
    const at = doc.getText(new vscode.Range(f.entry.line, f.entry.versionStart, f.entry.line, f.entry.versionEnd));
    if (st?.version !== doc.version || at !== f.entry.range) {
      void vscode.window.showWarningMessage(`${path.basename(doc.uri.fsPath)} changed since it was scanned. Wait for the re-scan and try again.`);
      return;
    }
  }
  const target = effect.file ? await vscode.workspace.openTextDocument(vscode.Uri.file(effect.file)) : doc;
  if (effect.file && target.isDirty) {
    void vscode.window.showWarningMessage(`Save ${vscode.workspace.asRelativePath(target.uri)} first: ${fx.title} is written there.`);
    return;
  }
  const we = new vscode.WorkspaceEdit();
  for (const e of effect.edits) we.replace(target.uri, target.validateRange(new vscode.Range(e.startLine, e.startChar, e.endLine, e.endChar)), e.newText);
  await vscode.workspace.applyEdit(we);
  if (effect.file) await target.save(); // a pin lives in the workspace root's package.json; the install must see it
  if (pm) await offerInstall(doc, pm, [f.entry.name]);
}

class Fixer implements vscode.CodeActionProvider {
  provideCodeActions(doc: vscode.TextDocument, range: vscode.Range): vscode.CodeAction[] {
    if (!isManifest(doc)) return [];
    const st = states.get(doc.uri.toString());
    if (!st || st.version !== doc.version) return [];
    const acts: vscode.CodeAction[] = [];
    for (const f of st.findings) {
      if (f.entry.line < range.start.line || f.entry.line > range.end.line) continue;
      for (const fx of f.fixes) {
        const a = new vscode.CodeAction(fx.title, vscode.CodeActionKind.QuickFix);
        a.isPreferred = (fx.type === 'setVersion' && f.kind === 'vuln') || (fx.type === 'install' && f.kind === 'unsynced');
        a.command = { command: 'pkgGuard.runFix', title: fx.title, arguments: [doc.uri.toString(), f.entry.line, f.kind, f.message, fx] };
        acts.push(a);
      }
    }
    return acts;
  }
}

/** What the in-editor tests (src/test) reach into; the extension itself does not use it. */
export interface TestApi {
  states: typeof states;
  beginScan: typeof beginScan;
  commitScan: typeof commitScan;
  cancelScans: typeof cancelScans;
  settings: typeof settings;
  tree: PackagesTree;
  /** what runs when the workspace is granted trust, which a test cannot do from the outside */
  onTrustGranted: () => void;
  /** scans the open document at `uri` now */
  scanOpen: (uri: vscode.Uri) => Promise<void>;
  /** the Fix vulnerabilities command; `rescan` replaces the scan a stale preview asks for (tests) */
  fixVulns: (uri: vscode.Uri, options?: { rescan?: (uri: vscode.Uri) => Promise<State | undefined> }) => Promise<void>;
}

export function activate(ctx: vscode.ExtensionContext): TestApi {
  diagnostics = vscode.languages.createDiagnosticCollection('pkg-guard');
  status = vscode.window.createStatusBarItem('pkgGuard.status', vscode.StatusBarAlignment.Left, 0);
  status.name = 'Pkg Guard';
  status.command = 'pkgGuard.refresh';
  ctx.subscriptions.push(diagnostics, output, status, decos.error, decos.warning, decos.info, onDidChange);

  const tree = new PackagesTree();
  ctx.subscriptions.push(tree, vscode.window.createTreeView('pkgGuard.packages', { treeDataProvider: tree, showCollapseAll: true }));

  // A Suppression that expires wakes the extension at that moment: the re-scan brings its Finding back without waiting for another one.
  let expiryTimer: NodeJS.Timeout | undefined;
  const armExpiry = () => {
    clearTimeout(expiryTimer);
    const delay = nextExpiryDelay(settings());
    expiryTimer = delay === undefined ? undefined : setTimeout(() => refreshAll(false), delay);
  };
  ctx.subscriptions.push({ dispose: () => clearTimeout(expiryTimer) });
  const refreshAll = (clear: boolean) => {
    if (clear) {
      clearOsvCache();
      clearRegistryCaches();
      clearUsageCache();
    }
    const open = new Set<string>();
    for (const d of vscode.workspace.textDocuments) {
      if (isManifest(d)) open.add(d.uri.toString());
      else forgetDisabled(d); // a manifest of a disabled ecosystem keeps no Findings
      schedule(d, 0);
    }
    // projects whose package.json is not open are scanned from disk for the sidebar
    void pruneStates();
    void findProjects().then((files) => files.filter((u) => !open.has(u.toString())).forEach((u) => void scanUri(u)));
    tree.refresh();
    armExpiry(); // also after every settings change, which calls refreshAll
  };
  // "Re-scan" of one project fetches fresh advisory and registry data and republishes an open editor, like the global refresh does
  registerCommands(
    ctx,
    () => refreshAll(true),
    (uri) => {
      clearOsvCache();
      clearRegistryCaches();
      clearUsageCache();
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
      if (doc && isManifest(doc)) schedule(doc, 0);
      else void scanUri(uri);
      tree.refresh();
    },
  );

  // granting trust turns the audit fallback (and installs) on: results made without it are out of date
  const onTrustGranted = () => refreshAll(false);

  // new advisories are published all the time; without this a window left open never sees them
  let periodic: NodeJS.Timeout | undefined;
  const schedulePeriodic = () => {
    clearInterval(periodic);
    const hours = Math.min(vscode.workspace.getConfiguration('pkgGuard').get('refreshIntervalHours', 6), 168);
    periodic = hours > 0 ? setInterval(() => refreshAll(true), hours * 3_600_000) : undefined;
  };
  schedulePeriodic();
  ctx.subscriptions.push({ dispose: () => clearInterval(periodic) });
  armExpiry();
  registerImportWarnings(ctx);
  registerUsageTracking(ctx);

  ctx.subscriptions.push(
    onDidChangeUsage.event(() => {
      for (const ed of vscode.window.visibleTextEditors) if (isManifest(ed.document)) decorate(ed);
    }),
    vscode.languages.registerHoverProvider(
      MANIFEST_SELECTORS,
      {
        provideHover(doc, pos) {
          if (!isManifest(doc)) return undefined;
          const st = states.get(doc.uri.toString());
          const pkgUsages = usages.get(doc.uri.toString());
          if (!st) return undefined;
          const entries = st.version === doc.version ? st.result.entries : (adapterForManifest(doc.uri.fsPath)?.locateDeps(doc.getText()) ?? []);
          const lineLen = doc.lineAt(pos.line).text.length;
          const entry = entries.find((e) => pos.line === e.line && pos.character >= e.nameStart && pos.character < lineLen);
          if (!entry) return undefined;
          const usage = pkgUsages?.[entry.name];
          const mine = st.version === doc.version ? st.findings.filter((f) => f.entry.line === entry.line && f.entry.name === entry.name) : [];
          // past the end of the line the ghost text has its own hover
          if (mine.length) return new vscode.Hover(summaryCard(doc.uri.toString(), lineSummaries(mine)[0], mine, usage), new vscode.Range(entry.line, entry.nameStart, entry.line, entry.end));
          if (!usage) return undefined;
          return new vscode.Hover(
            new vscode.MarkdownString(`**${escapeMarkdown(entry.name)}** — ${formatUsageHover(usage)}`),
            new vscode.Range(entry.line, entry.nameStart, entry.line, entry.end),
          );
        },
      },
    ),
    vscode.commands.registerCommand('pkgGuard.refresh', () => refreshAll(true)),
    vscode.commands.registerCommand('pkgGuard.runFix', async (uri: string, line: number, kind: string, message: string, fx: Fix) => {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
      const f = states.get(uri)?.findings.find((x) => x.entry.line === line && x.kind === kind && x.message === message);
      if (f) await applyFix(doc, f, fx);
    }),
    vscode.commands.registerCommand('pkgGuard.applyFix', async (link: string, line: number, kind: string, message: string, fx: Fix) => {
      // VS Code decodes a command link's arguments once more than they were encoded ("c%3A" arrives as "c:" on Windows),
      // so the URI is normalised before it is used as a state key
      const uri = vscode.Uri.parse(link).toString();
      const f = states.get(uri)?.findings.find((x) => x.entry.line === line && x.kind === kind && x.message === message);
      if (!f) return void vscode.window.showWarningMessage('The findings changed since this hover was shown. Hover the line again.');
      await applyFix(await vscode.workspace.openTextDocument(vscode.Uri.parse(uri)), f, fx);
    }),
    vscode.languages.registerCodeActionsProvider(MANIFEST_SELECTORS, new Fixer(), { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
    vscode.workspace.onDidOpenTextDocument((d) => schedule(d, 0)),
    vscode.workspace.onDidSaveTextDocument((d) => schedule(d, 0)),
    // keep the state: the sidebar still shows this project. A scan still running for the closed document must not bring its diagnostics back.
    vscode.workspace.onDidCloseTextDocument((d) => {
      const key = d.uri.toString();
      clearTimeout(timers.get(key));
      timers.delete(key);
      cancelScans(key);
      diagnostics.delete(d.uri);
    }),
    // granting trust turns the audit fallback (and installs) on: results made without it are out of date
    vscode.workspace.onDidGrantWorkspaceTrust(onTrustGranted),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('pkgGuard.refreshIntervalHours')) schedulePeriodic();
      if (e.affectsConfiguration('pkgGuard')) refreshAll(false);
    }),
    vscode.window.onDidChangeActiveTextEditor((ed) => {
      updateStatus(ed);
      if (ed && isManifest(ed.document)) {
        // a scan made from disk (version -1) has no editor positions yet
        if (states.get(ed.document.uri.toString())?.version !== ed.document.version) schedule(ed.document, 0);
        else decorate(ed);
      }
    }),
    vscode.window.onDidChangeVisibleTextEditors((eds) => eds.forEach(decorate)),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (isManifest(e.document)) for (const ed of vscode.window.visibleTextEditors) if (ed.document === e.document) decorate(ed);
    }),
  );

  const watcher = vscode.workspace.createFileSystemWatcher('**/{yarn.lock,package-lock.json,pnpm-lock.yaml,bun.lock,package.json}');
  let watchTimer: NodeJS.Timeout | undefined;
  const onFile = (u: vscode.Uri) => {
    if (/[\\/]node_modules[\\/]/.test(u.fsPath)) return;
    // a package.json saved from an open editor is already being scanned by the save handler
    const key = u.toString();
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
    if (doc && /package\.json$/.test(u.fsPath) && (running.has(key) || timers.has(key) || states.get(key)?.version === doc.version)) return;
    clearTimeout(watchTimer); // an install touches many files at once
    watchTimer = setTimeout(() => refreshAll(false), 500);
  };
  watcher.onDidChange(onFile);
  watcher.onDidCreate(onFile);
  watcher.onDidDelete(onFile);
  ctx.subscriptions.push(watcher);

  refreshAll(false);
  return {
    states,
    beginScan,
    commitScan,
    cancelScans,
    settings,
    tree,
    onTrustGranted,
    scanOpen: (uri) => run(vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString())!),
    fixVulns: (uri, options) => fixVulns(uri, options),
  };
}

export function deactivate(): void {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
}
