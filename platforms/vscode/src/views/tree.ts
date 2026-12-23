import * as path from 'path';
import * as vscode from 'vscode';
import { attentionSummary, needsAttention } from '@core/analysis/findings';
import { bumpTargets } from '@core/ecosystems/npm/bump';
import { BumpKind, BumpTargets, Finding, Section, Suppression } from '@core/types';
import { compare } from '@core/ecosystems/npm/semver';
import { locateDeps, stripBom } from '@core/ecosystems/npm/packageJson';
import { locateKeys } from '@core/ecosystems/npm/packageJsonEdit';
import { baseVersion } from '@core/ecosystems/npm/semver';
import { lineSummaries } from '@core/analysis/lineSummary';
import { formatUsageHover } from '@core/ecosystems/npm/imports/usage';
import { failures, findProjects, onDidChange, readText, scanUri, states } from '../services/store';
import { listSuppressions } from '../services/suppressions';
import { onDidChangeUsage, usageOf } from '../services/usage';

export interface ProjectNode { kind: 'project'; uri: vscode.Uri; name: string; duplicate: boolean; solo: boolean }
export interface GroupNode { kind: 'group'; id: 'scripts' | 'attention' | 'deps' | 'actions'; uri: vscode.Uri; label: string; section?: Section; count: number; description?: string }
export interface ScriptNode { kind: 'script'; uri: vscode.Uri; name: string; command: string; line: number }
export interface DepNode { kind: 'dep'; uri: vscode.Uri; name: string; range: string; section: Section }
export interface ActionNode { kind: 'action'; uri: vscode.Uri; label: string; icon: string; command: string; description?: string }
export interface MessageNode { kind: 'message'; label: string; busy?: boolean }
/** The workspace's Suppressions, one top-level section whatever the number of projects. */
export interface SuppressionsNode { kind: 'suppressions'; count: number }
/** One Suppression from the settings: an ignored Advisory or package, with its reason and expiry when it has them. */
export interface SuppressionNode { kind: 'suppression'; suppression: Suppression; active: boolean }
/** One available update of a dependency: the newest patch, minor or major version. */
export interface VersionNode { kind: 'version'; uri: vscode.Uri; name: string; section: Section; version: string; bump: BumpKind; installed: string; fixesVuln: boolean }
export type Node = ProjectNode | GroupNode | ScriptNode | DepNode | VersionNode | ActionNode | MessageNode | SuppressionsNode | SuppressionNode;

const BUMP_LABEL: Record<BumpKind, string> = { patch: 'Patch', minor: 'Minor', major: 'Major' };
const BUMP_COLOR: Record<BumpKind, string> = { patch: 'charts.green', minor: 'charts.blue', major: 'charts.orange' };

function updatesFor(uri: vscode.Uri, name: string): { installed?: string; targets: BumpTargets } {
  const st = states.get(uri.toString());
  const installed = st?.result.installed.get(name);
  const info = st?.result.info.get(name);
  return { installed, targets: installed && info ? bumpTargets(installed, info.versions) : {} };
}

const SECTION_LABEL: Record<Section, string> = {
  dependencies: 'dependencies',
  devDependencies: 'devDependencies',
  optionalDependencies: 'optionalDependencies',
};

function level(fs: Finding[]): 'error' | 'warning' | 'info' | null {
  if (fs.some((f) => f.level === 'error')) return 'error';
  if (fs.some((f) => f.level === 'warning')) return 'warning';
  return fs.length ? 'info' : null;
}

export class PackagesTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private timer: NodeJS.Timeout | undefined;
  private readonly subscription: vscode.Disposable;
  private readonly usageSubscription: vscode.Disposable;

  constructor() {
    // scans finish asynchronously; coalesce the resulting change events
    this.subscription = onDidChange.event(() => this.refresh());
    this.usageSubscription = onDidChangeUsage.event(() => this.refresh());
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.subscription.dispose();
    this.usageSubscription.dispose();
    this.emitter.dispose();
  }

  refresh(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.emitter.fire(undefined), 150);
  }

  private load(uri: vscode.Uri): any | null {
    try {
      return JSON.parse(stripBom(readText(uri).text));
    } catch {
      return null;
    }
  }

  async getChildren(el?: Node): Promise<Node[]> {
    if (!el) {
      const files = await findProjects();
      if (!files.length) return []; // an empty tree shows the view's welcome content
      const projects = files.map((uri) => {
        if (!states.has(uri.toString()) && !failures.has(uri.toString())) void scanUri(uri);
        return { kind: 'project', uri, name: this.load(uri)?.name ?? path.basename(path.dirname(uri.fsPath)), duplicate: false, solo: files.length === 1 } as ProjectNode;
      });
      // the folder is only worth showing when the name alone is ambiguous
      const count = new Map<string, number>();
      for (const p of projects) count.set(p.name, (count.get(p.name) ?? 0) + 1);
      for (const p of projects) p.duplicate = (count.get(p.name) ?? 0) > 1;
      const out: Node[] = [...projects];
      // one Suppressions section for the workspace, after the projects, not repeated under each of them
      const suppressed = listSuppressions().length;
      if (suppressed) out.push({ kind: 'suppressions', count: suppressed });
      return out;
    }
    if (el.kind === 'suppressions') return listSuppressions().map(({ suppression, active }) => ({ kind: 'suppression', suppression, active }) as SuppressionNode);
    if (el.kind === 'project') return this.projectChildren(el);
    if (el.kind === 'group') return this.groupChildren(el);
    if (el.kind === 'dep') return this.versionChildren(el);
    return [];
  }

  private versionChildren(d: DepNode): Node[] {
    const { installed, targets } = updatesFor(d.uri, d.name);
    if (!installed) return [];
    // a version fixes the vulnerabilities when it reaches the highest fixed-in version of the direct advisories
    const fixTarget = states.get(d.uri.toString())?.findings.find((f) => f.kind === 'vuln' && f.entry.name === d.name)?.fixes.find((x) => x.type === 'setVersion');
    const need = fixTarget && fixTarget.type === 'setVersion' ? fixTarget.range.replace(/^[\^~]/, '') : undefined;
    return (['patch', 'minor', 'major'] as BumpKind[])
      .filter((k) => targets[k])
      .map((k) => ({ kind: 'version', uri: d.uri, name: d.name, section: d.section, version: targets[k]!, bump: k, installed, fixesVuln: !!need && compare(targets[k]!, need) >= 0 }) as VersionNode);
  }

  private projectChildren(p: ProjectNode): Node[] {
    const pkg = this.load(p.uri);
    if (!pkg) return [{ kind: 'message', label: 'package.json is not valid JSON' }];
    const { text } = readText(p.uri);
    const st = states.get(p.uri.toString());
    const out: Node[] = [];
    const entries = locateDeps(text);
    const scripts = Object.keys(pkg.scripts ?? {}).length;
    if (scripts) out.push({ kind: 'group', id: 'scripts', uri: p.uri, label: 'Scripts', count: scripts });
    const attention = st ? needsAttention(entries, st.findings) : null;
    if (attention?.entries.length) {
      out.push({ kind: 'group', id: 'attention', uri: p.uri, label: 'Needs attention', count: attention.entries.length, description: attentionSummary(attention) });
    } else if (!st) {
      // no result yet: keep the section in place with a message, so it does not pop in once the audit finishes
      out.push({ kind: 'group', id: 'attention', uri: p.uri, label: 'Needs attention', count: 0, description: failures.has(p.uri.toString()) ? 'audit failed' : 'auditing…' });
    }
    out.push({ kind: 'group', id: 'actions', uri: p.uri, label: 'Actions', count: 0 });
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies'] as Section[]) {
      const n = entries.filter((e) => e.section === section).length;
      if (n) out.push({ kind: 'group', id: 'deps', uri: p.uri, label: SECTION_LABEL[section], section, count: n });
    }
    return out;
  }

  private groupChildren(g: GroupNode): Node[] {
    const { text } = readText(g.uri);
    const pkg = this.load(g.uri);
    if (!pkg) return [];
    if (g.id === 'scripts') {
      const lines = new Map(locateKeys(text, 'scripts').map((k) => [k.key, k.line]));
      return Object.entries<string>(pkg.scripts ?? {}).map(([name, command]) => ({ kind: 'script', uri: g.uri, name, command, line: lines.get(name) ?? 0 }));
    }
    if (g.id === 'actions') {
      const a = (label: string, icon: string, command: string, description?: string): ActionNode => ({ kind: 'action', uri: g.uri, label, icon, command, description });
      return [
        a('Install all dependencies', 'cloud-download', 'pkgGuard.installAll'),
        a('Fix vulnerabilities', 'shield', 'pkgGuard.fixVulns', 'update vulnerable dependencies'),
        a('Update all — patch', 'chevron-up', 'pkgGuard.updateAllPatch', 'x.y.Z'),
        a('Update all — minor', 'fold-up', 'pkgGuard.updateAllMinor', 'x.Y.z, includes patch'),
        a('Update all — major', 'rocket', 'pkgGuard.updateAllMajor', 'X.y.z, may break'),
        a('Upgrade report', 'checklist', 'pkgGuard.upgradeReport', 'safe, caution and major upgrades'),
        a('Add dependency…', 'add', 'pkgGuard.addDependency'),
        a('Re-scan vulnerabilities & updates', 'refresh', 'pkgGuard.rescanProject'),
        a('Open package.json', 'go-to-file', 'pkgGuard.openPackageJson'),
      ];
    }
    const entries = locateDeps(text);
    if (g.id === 'attention') {
      const st = states.get(g.uri.toString());
      if (!st) return [failures.has(g.uri.toString()) ? { kind: 'message', label: 'Audit failed, see the Pkg Guard output' } : { kind: 'message', label: 'Auditing dependencies…', busy: true }];
      return needsAttention(entries, st.findings).entries.map((e) => ({ kind: 'dep', uri: g.uri, name: e.name, range: e.range, section: e.section }));
    }
    return entries.filter((e) => e.section === g.section).map((e) => ({ kind: 'dep', uri: g.uri, name: e.name, range: e.range, section: e.section }));
  }

  getTreeItem(n: Node): vscode.TreeItem {
    switch (n.kind) {
      case 'message': {
        const it = new vscode.TreeItem(n.label);
        if (n.busy) it.iconPath = new vscode.ThemeIcon('loading~spin');
        return it;
      }
      case 'project': {
        // a lone project opens to its section headers; with several, each stays closed until picked
        const it = new vscode.TreeItem(n.name, n.solo ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
        it.iconPath = new vscode.ThemeIcon('folder-library');
        it.id = n.uri.toString();
        it.contextValue = 'project';
        if (n.duplicate) it.description = vscode.workspace.asRelativePath(path.dirname(n.uri.fsPath), true);
        const st = states.get(n.uri.toString());
        const info = !st ? 'scanning…' : `${st.result.pm.name}${st.result.source === 'audit' ? ' · audit fallback' : ''}`;
        it.tooltip = `${n.uri.fsPath}\n${info}`;
        return it;
      }
      case 'group': {
        const it = new vscode.TreeItem(n.label, vscode.TreeItemCollapsibleState.Collapsed); // sections start closed; the header already says what is inside
        it.iconPath = new vscode.ThemeIcon(n.id === 'scripts' ? 'terminal' : n.id === 'actions' ? 'tools' : n.id === 'attention' ? 'warning' : 'package');
        if (n.description) it.description = n.description;
        else if (n.count) it.description = String(n.count);
        it.id = `${n.uri.toString()}|${n.id}|${n.section ?? ''}`;
        it.contextValue = `group.${n.id}`;
        return it;
      }
      case 'action': {
        const it = new vscode.TreeItem(n.label);
        it.iconPath = new vscode.ThemeIcon(n.icon);
        it.description = n.description;
        it.command = { command: n.command, title: n.label, arguments: [n] };
        return it;
      }
      case 'script': {
        const it = new vscode.TreeItem(n.name);
        it.description = n.command;
        it.tooltip = `${n.name}: ${n.command}`;
        it.iconPath = new vscode.ThemeIcon(/^(test|e2e|spec)/.test(n.name) ? 'beaker' : /^(dev|start|serve|watch)/.test(n.name) ? 'debug-start' : /^build/.test(n.name) ? 'tools' : 'terminal');
        it.contextValue = 'script';
        it.command = { command: 'pkgGuard.revealScript', title: 'Go to script', arguments: [n] };
        return it;
      }
      case 'suppression': {
        const { suppression: x, active } = n;
        const it = new vscode.TreeItem(x.id);
        const until = x.expires ? (active ? `until ${new Date(x.expires).toLocaleDateString()}` : `expired ${new Date(x.expires).toLocaleDateString()}`) : 'no expiry';
        it.description = [x.reason, until].filter(Boolean).join(' · ');
        it.tooltip = `${x.kind === 'advisory' ? 'Advisory' : 'Package'} ${x.id}${x.reason ? `\n${x.reason}` : ''}\n${active ? 'Hidden' : 'Expired: its Finding shows again on the next scan'}`;
        it.iconPath = new vscode.ThemeIcon(active ? (x.kind === 'advisory' ? 'shield' : 'package') : 'history');
        // no click action: removing is a deliberate menu choice (Stop ignoring), not a side effect of selecting the row
        it.contextValue = 'suppression';
        return it;
      }
      case 'suppressions': {
        const it = new vscode.TreeItem('Suppressions', vscode.TreeItemCollapsibleState.Collapsed);
        it.iconPath = new vscode.ThemeIcon('eye-closed');
        it.description = String(n.count);
        it.contextValue = 'group.suppressions';
        return it;
      }
      case 'dep':
        return this.depItem(n);
      case 'version': {
        const it = new vscode.TreeItem(`${BUMP_LABEL[n.bump]}  →  ${n.version}`);
        it.id = `${n.uri.toString()}|${n.section}|${n.name}|${n.bump}`;
        it.description = n.fixesVuln ? `from ${n.installed}  · fixes vulnerabilities` : `from ${n.installed}`;
        it.iconPath = new vscode.ThemeIcon(n.bump === 'patch' ? 'chevron-up' : n.bump === 'minor' ? 'fold-up' : 'rocket', new vscode.ThemeColor(BUMP_COLOR[n.bump]));
        it.tooltip = `${BUMP_LABEL[n.bump]} update ${n.name} ${n.installed} → ${n.version}`;
        it.contextValue = `version.${n.bump}`;
        it.command = { command: 'pkgGuard.versionChangelog', title: 'Show changelog', arguments: [n] };
        return it;
      }
    }
  }

  private depItem(n: DepNode): vscode.TreeItem {
    const st = states.get(n.uri.toString());
    const mine = (st?.findings ?? []).filter((f) => f.entry.name === n.name && f.entry.section === n.section);
    const installed = st?.result.installed.get(n.name);
    const { targets } = updatesFor(n.uri, n.name);
    const has = (['patch', 'minor', 'major'] as BumpKind[]).filter((k) => targets[k]);
    const it = new vscode.TreeItem(n.name, has.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    it.id = `${n.uri.toString()}|${n.section}|${n.name}`;
    const shown = installed && installed !== baseVersion(n.range) ? `${n.range} (${installed})` : n.range;
    const usage = usageOf(n.uri, n.name);
    const meta = [shown, usage?.tag].filter(Boolean).join(' · ');
    const hints = lineSummaries(mine).map((s) => s.short).join('  ');
    // the hint first: a narrow sidebar cuts off the end of the row
    it.description = hints ? `${hints}   ${meta}` : meta;
    const lvl = level(mine);
    // a row whose vulnerabilities all have no fix gets a slashed icon, so it does not read as something one click fixes
    const vulns = mine.filter((f) => f.kind === 'vuln' || f.kind === 'transitive');
    const unfixed = vulns.length > 0 && vulns.every((f) => f.unfixed);
    it.iconPath =
      unfixed && lvl === 'error' ? new vscode.ThemeIcon('circle-slash', new vscode.ThemeColor('problemsErrorIcon.foreground'))
      : unfixed && lvl === 'warning' ? new vscode.ThemeIcon('circle-slash', new vscode.ThemeColor('problemsWarningIcon.foreground'))
      : lvl === 'error' ? new vscode.ThemeIcon('error', new vscode.ThemeColor('problemsErrorIcon.foreground'))
      : lvl === 'warning' ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'))
      : lvl === 'info' ? new vscode.ThemeIcon('arrow-circle-up', new vscode.ThemeColor('problemsInfoIcon.foreground'))
      : new vscode.ThemeIcon('package');
    const md = new vscode.MarkdownString(`**${n.name}** \`${n.range}\`${installed ? ` — installed \`${installed}\`` : ''}${usage ? ` — ${formatUsageHover(usage)}` : ''}\n\n`);
    for (const f of mine) md.appendText(f.message + '\n\n');
    it.tooltip = md;
    const flags = (mine.some((f) => f.kind === 'vuln' || f.kind === 'transitive') ? '.vuln' : '') + (mine.some((f) => f.kind === 'outdated') ? '.update' : '');
    // flags drive which inline buttons appear: one per kind of update that actually exists
    it.contextValue = `dep${flags}${has.map((k) => `.${k}`).join('')}`;
    it.command = { command: 'pkgGuard.revealDep', title: 'Go to dependency', arguments: [n] };
    return it;
  }
}
