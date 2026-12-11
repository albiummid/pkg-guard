import * as path from 'path';
import * as vscode from 'vscode';
import { formatCompatCheck } from '@core/core/compatText';
import { BumpKind, CompatReport, RangeUpdate, RegistryInfo, Section, TextEdit } from '@core/types';
import { VersionScheme } from '@core/ecosystems/adapter';
import { generateUpgradeReport } from '@core/core/report';
// npm only: the package manager (install, scripts), and Pins written to the workspace root's resolutions / overrides
import { pinTarget } from '@core/ecosystems/npm/fixes';
import { addToSection, locateDeps } from '@core/ecosystems/npm/manifest/packageJson';
import { detectPm } from '@core/ecosystems/npm/manifest/packageManager';
import { install, offerInstall, runScript } from '../services/install';
import { adapterOf, findProjects, readText, registryScope, scanUri, settings, states } from '../services/store';
import { ActionNode, DepNode, ProjectNode, ScriptNode, VersionNode } from '../views/tree';

type WithUri = { uri: vscode.Uri };

async function openDoc(uri: vscode.Uri): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument(uri);
}

/** Opens a link that came from registry data. Only web links are opened; anything else (vscode:, file:, command:) is refused. */
async function openWeb(url: string): Promise<void> {
  let uri: vscode.Uri;
  try {
    uri = vscode.Uri.parse(url, true);
  } catch {
    return void vscode.window.showWarningMessage('Pkg Guard did not open a link that is not a valid web address.');
  }
  if (uri.scheme !== 'https' && uri.scheme !== 'http') return void vscode.window.showWarningMessage('Pkg Guard only opens http and https links from registry data.');
  await vscode.env.openExternal(uri);
}

function pmFor(uri: vscode.Uri) {
  let pkg: any;
  try {
    pkg = JSON.parse(readText(uri).text);
  } catch {
    /* keep going without the packageManager field */
  }
  return detectPm(path.dirname(uri.fsPath), pkg);
}

async function showMarkdown(md: string): Promise<void> {
  const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: md });
  await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside });
  await vscode.commands.executeCommand('markdown.showPreview', doc.uri);
}

/** The newest stable version below `v`, for "this version's notes only". */
function previousVersion(v: string, versions: string[], scheme: VersionScheme): string | undefined {
  return versions.filter((x) => scheme.isStable(x) && scheme.compare(x, v) < 0).sort((a, b) => scheme.compare(b, a))[0];
}

async function applyEdits(uri: vscode.Uri, edits: TextEdit[]): Promise<vscode.TextDocument> {
  const doc = await openDoc(uri);
  const we = new vscode.WorkspaceEdit();
  for (const e of edits) we.replace(uri, doc.validateRange(new vscode.Range(e.startLine, e.startChar, e.endLine, e.endChar)), e.newText);
  await vscode.workspace.applyEdit(we);
  return doc;
}

/** Rewrites dependency ranges in the manifest (keeps ^ / ~ style). Returns the document, or undefined if nothing matched. */
async function setRanges(uri: vscode.Uri, updates: RangeUpdate[]): Promise<vscode.TextDocument | undefined> {
  const doc = await openDoc(uri);
  const edits = adapterOf(uri).rangeEdits(doc.getText(), updates);
  if (!edits.length) return undefined;
  return applyEdits(uri, edits);
}

async function replaceWhole(uri: vscode.Uri, text: string): Promise<vscode.TextDocument> {
  const doc = await openDoc(uri);
  const we = new vscode.WorkspaceEdit();
  we.replace(uri, doc.validateRange(new vscode.Range(0, 0, doc.lineCount, 0)), text);
  await vscode.workspace.applyEdit(we);
  return doc;
}

function compatForNode(node: DepNode, info: RegistryInfo, target: string): Promise<CompatReport> {
  return adapterOf(node.uri).compat({
    text: readText(node.uri).text,
    pkgFile: node.uri.fsPath,
    name: node.name,
    target,
    info,
    registry: settings().registry,
    trusted: vscode.workspace.isTrusted,
    installed: states.get(node.uri.toString())?.result.installed,
  });
}

async function pickVersion(node: DepNode, info: RegistryInfo, installed?: string): Promise<string | undefined> {
  const v = adapterOf(node.uri).versions;
  const latest = v.latestStable(info);
  const stable = info.versions.filter(v.isStable).sort((a, b) => v.compare(b, a)).slice(0, 80);
  const items = stable.map((ver) => {
    const kind = installed ? v.diffKind(installed, ver) : null;
    const tags = [ver === latest ? 'latest' : '', ver === installed ? 'installed' : '', info.deprecated[ver] ? 'deprecated' : '', kind && kind !== 'patch' ? kind : kind ?? ''].filter(Boolean);
    return { label: ver, description: tags.join(' · '), v: ver };
  });
  const pick = await vscode.window.showQuickPick(items, { placeHolder: `Version of ${node.name} (installed ${installed ?? '?'})`, matchOnDescription: true });
  return pick?.v;
}

async function updateFlow(node: DepNode, target: string | undefined, onlyReport = false): Promise<void> {
  const st = states.get(node.uri.toString()) ?? (await scanUri(node.uri));
  const installed = st?.result.installed.get(node.name);
  const eco = adapterOf(node.uri);
  const info = await eco.fetchInfo(node.name, registryScope(node.uri));
  if (!info) return void vscode.window.showErrorMessage(`Could not read ${node.name} from the registry.`);
  const to = target ?? (await pickVersion(node, info, installed));
  if (!to) return;
  if (installed && eco.versions.compare(to, installed) === 0) return void vscode.window.showInformationMessage(`${node.name} is already at ${to}.`);

  const report = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Checking ${node.name}@${to} compatibility…` }, () => compatForNode(node, info, to));
  const text = formatCompatCheck(node.name, installed, to, report);
  if (onlyReport) return showMarkdown('```text\n' + text + '\n```');

  const problems = report.issues.some((i) => i.level === 'error' || i.level === 'warning');
  const updates: RangeUpdate[] = [{ name: node.name, version: to, section: node.section }];
  if (problems) {
    const hasErr = report.issues.some((i) => i.level === 'error');
    const buttons = [hasErr ? 'Update anyway' : 'Update'];
    const withCompanions = report.companions.length ? `Update + ${report.companions.length} companion${report.companions.length > 1 ? 's' : ''}` : undefined;
    if (withCompanions) buttons.unshift(withCompanions);
    buttons.push('View report');
    const pick = await vscode.window.showWarningMessage(`${node.name} ${installed ?? '?'} → ${to}`, { modal: true, detail: text }, ...buttons);
    if (!pick) return;
    if (pick === 'View report') return showMarkdown('```text\n' + text + '\n```');
    if (pick === withCompanions) for (const c of report.companions) updates.push({ name: c.name, version: c.to });
  }
  const doc = await setRanges(node.uri, updates);
  if (doc) await offerInstall(doc, pmFor(node.uri));
}

async function openRepo(node: DepNode): Promise<void> {
  const meta = await adapterOf(node.uri).fetchMeta(node.name, registryScope(node.uri));
  const url = meta?.repo ? (meta.repo.directory && meta.repo.host === 'github' ? `${meta.repo.url}/tree/HEAD/${meta.repo.directory}` : meta.repo.url) : meta?.homepage;
  if (!url) return void vscode.window.showWarningMessage(`${node.name} does not declare a repository.`);
  await openWeb(url);
}

/** Release notes for versions in (from, to] of one package, shown as a Markdown preview. */
async function showNotes(uri: vscode.Uri, name: string, from: string, to: string, title: string): Promise<void> {
  const eco = adapterOf(uri);
  const meta = await eco.fetchMeta(name, registryScope(uri));
  if (!meta?.repo) return void openWeb(eco.packageUrl(name));
  const repo = meta.repo;
  const releases = repo.host === 'github' ? `${repo.url}/releases` : repo.url;
  const res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Fetching ${name} release notes…` }, () => eco.changelogBetween(name, repo, from, to));
  if (!res) {
    const open = 'Open releases page';
    const pick = await vscode.window.showInformationMessage(`No release notes found for ${title}.`, open);
    if (pick) await openWeb(releases);
    return;
  }
  await showMarkdown(`# ${title}\n\n_Source: ${res.source}_\n\n${res.markdown}`);
}

/** Pick one newer version (or "everything up to latest") and read its notes. */
async function changelog(node: DepNode): Promise<void> {
  const st = states.get(node.uri.toString()) ?? (await scanUri(node.uri));
  const installed = st?.result.installed.get(node.name);
  const eco = adapterOf(node.uri);
  const info = await eco.fetchInfo(node.name, registryScope(node.uri));
  const versions = info ? eco.versions.newerVersions(installed, info.versions) : [];
  if (!info || !installed || !versions.length) {
    const meta = await eco.fetchMeta(node.name, registryScope(node.uri));
    const url = meta?.repo ? (meta.repo.host === 'github' ? `${meta.repo.url}/releases` : meta.repo.url) : eco.packageUrl(node.name);
    return void openWeb(url);
  }
  const latest = versions[0];
  type Item = vscode.QuickPickItem & { from?: string; to?: string };
  const items: Item[] = [
    { label: `$(list-flat) Everything since ${installed}`, description: `up to ${latest}`, from: installed, to: latest },
    { label: 'Single versions', kind: vscode.QuickPickItemKind.Separator },
    ...versions.slice(0, 60).map((v): Item => {
      const kind = eco.versions.diffKind(installed, v);
      return { label: v, description: [v === latest ? 'latest' : '', kind ?? ''].filter(Boolean).join(' · '), from: previousVersion(v, info.versions, eco.versions) ?? installed, to: v };
    }),
  ];
  const pick = await vscode.window.showQuickPick(items, { placeHolder: `Changelog of ${node.name} (installed ${installed})`, matchOnDescription: true });
  if (!pick?.from || !pick.to) return;
  const single = pick.from !== installed || pick.to !== latest;
  await showNotes(node.uri, node.name, pick.from, pick.to, single && pick.to !== latest ? `${node.name} ${pick.to}` : `${node.name} ${installed} → ${pick.to}`);
}

function asDep(n: VersionNode): DepNode {
  return { kind: 'dep', uri: n.uri, name: n.name, range: '', section: n.section };
}

/** Newest patch / minor / major of a dependency, then the usual compatibility check + update. */
async function updateBump(node: DepNode, kind: BumpKind): Promise<void> {
  const st = states.get(node.uri.toString()) ?? (await scanUri(node.uri));
  const installed = st?.result.installed.get(node.name);
  const eco = adapterOf(node.uri);
  const info = await eco.fetchInfo(node.name, registryScope(node.uri));
  const target = installed && info ? eco.versions.bumpTargets(installed, info.versions)[kind] : undefined;
  if (!target) return void vscode.window.showInformationMessage(`No ${kind} update available for ${node.name}.`);
  await updateFlow(node, target);
}

/** Bulk update every dependency to its newest patch / minor / major. */
async function updateAll(uri: vscode.Uri, level: BumpKind): Promise<void> {
  const st = states.get(uri.toString()) ?? (await scanUri(uri));
  if (!st) return;
  const updates: RangeUpdate[] = [];
  const lines: string[] = [];
  const seen = new Set<string>();
  const v = adapterOf(uri).versions;
  for (const e of locateDeps(readText(uri).text)) {
    const installed = st.result.installed.get(e.name);
    const info = st.result.info.get(e.name);
    // a package declared in two sections is updated in both
    const id = `${e.section}|${e.name}`;
    if (seen.has(id) || !installed || !info) continue;
    seen.add(id);
    const t = v.bumpTargets(installed, info.versions);
    const pick = level === 'patch' ? t.patch : level === 'minor' ? (t.minor ?? t.patch) : (t.major ?? t.minor ?? t.patch);
    if (!pick) continue;
    updates.push({ name: e.name, version: pick, section: e.section });
    lines.push(`• ${e.name}  ${installed} → ${pick}  (${v.diffKind(installed, pick)})`);
  }
  if (!updates.length) return void vscode.window.showInformationMessage(`No ${level} updates available.`);
  const warn = level === 'major' ? '\n\nMajor updates can contain breaking changes. Check single packages first with "Check compatibility".' : '';
  const ok = `Update ${updates.length}`;
  const pick = await vscode.window.showWarningMessage(`Update ${updates.length} dependencies (${level})?`, { modal: true, detail: lines.join('\n') + warn }, ok);
  if (pick !== ok) return;
  const doc = await setRanges(uri, updates);
  if (doc) await offerInstall(doc, pmFor(uri));
}

/** Groups every available upgrade by risk (safe / caution / major) and shows it as Markdown, with save and copy. */
async function upgradeReport(arg?: WithUri | vscode.Uri): Promise<void> {
  let uri = arg instanceof vscode.Uri ? arg : arg?.uri;
  if (!uri) {
    const projects = await findProjects();
    if (!projects.length) return void vscode.window.showInformationMessage('No package.json found in the workspace.');
    uri =
      projects.length === 1
        ? projects[0]
        : (await vscode.window.showQuickPick(projects.map((p) => ({ label: vscode.workspace.asRelativePath(p), uri: p })), { placeHolder: 'Create the upgrade report for…' }))?.uri;
    if (!uri) return;
  }
  const target = uri;
  const st = states.get(target.toString()) ?? (await scanUri(target));
  if (!st) return;
  const { markdown } = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Pkg Guard: building upgrade report…' }, () =>
    generateUpgradeReport(readText(target).text, target.fsPath, st.result, st.findings, settings()),
  );
  await showMarkdown(markdown);
  const pick = await vscode.window.showInformationMessage('Upgrade report ready.', 'Save as…', 'Copy');
  if (pick === 'Copy') {
    await vscode.env.clipboard.writeText(markdown);
  } else if (pick === 'Save as…') {
    const file = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(path.dirname(target.fsPath), 'UPGRADE_REPORT.md')), filters: { Markdown: ['md'] } });
    if (!file) return;
    await vscode.workspace.fs.writeFile(file, Buffer.from(markdown, 'utf8'));
    await vscode.window.showTextDocument(file);
  }
}

/** Applies every vulnerability fix: direct dependencies are bumped, transitive ones are pinned via resolutions / overrides. */
async function fixVulns(uri: vscode.Uri): Promise<void> {
  const st = states.get(uri.toString()) ?? (await scanUri(uri));
  if (!st) return;
  const updates = new Map<string, RangeUpdate>();
  const pins = new Map<string, { section: string; name: string; range: string }>();
  for (const f of st.findings) {
    for (const fx of f.fixes) {
      if (fx.type === 'setVersion' && f.kind === 'vuln') updates.set(`${f.entry.section}|${f.entry.name}`, { name: f.entry.name, version: fx.range.replace(/^(\^|~|>=)/, ''), section: f.entry.section });
      if (fx.type === 'addOverride' && f.kind === 'transitive') pins.set(fx.name, fx);
    }
  }
  if (!updates.size && !pins.size) return void vscode.window.showInformationMessage('No fixable vulnerabilities found.');
  const lines = [
    ...[...updates.values()].map((u) => `• update ${u.name} → ${u.version}`),
    ...[...pins.values()].map((p) => `• pin ${p.name} ${p.range} (${p.section})`),
  ];
  const ok = 'Fix';
  // yarn resolutions / npm overrides only count in the workspace root's package.json. Check it before changing anything,
  // so a root with unsaved changes cannot leave the fix half applied.
  const pinFile = pins.size ? pinTarget(uri.fsPath) : undefined;
  const pinUri = pinFile ? vscode.Uri.file(pinFile) : uri;
  const pinDoc = pins.size ? await openDoc(pinUri) : undefined;
  if (pinFile && pinDoc?.isDirty) return void vscode.window.showWarningMessage(`Save ${vscode.workspace.asRelativePath(pinUri)} first: the pins are written there.`);
  const pick = await vscode.window.showWarningMessage(`Fix ${lines.length} vulnerable packages?`, { modal: true, detail: lines.join('\n') }, ok);
  if (pick !== ok) return;
  const doc = updates.size ? await setRanges(uri, [...updates.values()]) : await openDoc(uri);
  if (!doc) return;
  if (pinDoc) {
    let text = pinDoc.getText();
    for (const p of pins.values()) text = addToSection(text, p.section, p.name, p.range);
    await replaceWhole(pinUri, text);
    if (pinFile) await pinDoc.save();
  }
  await offerInstall(doc, pmFor(uri));
}

async function addDependency(uri: vscode.Uri): Promise<void> {
  const name = (await vscode.window.showInputBox({ prompt: 'Package to add', placeHolder: 'e.g. zod', validateInput: (v) => (v.trim() ? undefined : 'Enter a package name') }))?.trim();
  if (!name) return;
  const eco = adapterOf(uri);
  const info = await eco.fetchInfo(name, registryScope(uri));
  const latest = info && eco.versions.latestStable(info);
  if (!latest) return void vscode.window.showErrorMessage(`Package "${name}" was not found in the registry.`);
  const section = (await vscode.window.showQuickPick(['dependencies', 'devDependencies'], { placeHolder: `Add ${name}@^${latest} to…` })) as Section | undefined;
  if (!section) return;
  const doc = await applyEdits(uri, eco.addDependency(readText(uri).text, section, name, `^${latest}`));
  await offerInstall(doc, pmFor(uri));
}

async function remove(node: DepNode): Promise<void> {
  const ok = 'Remove';
  const pick = await vscode.window.showWarningMessage(`Remove ${node.name} from package.json?`, { modal: true }, ok);
  if (pick !== ok) return;
  const doc = await applyEdits(node.uri, adapterOf(node.uri).removeDependency(readText(node.uri).text, node.name));
  await offerInstall(doc, pmFor(node.uri));
}

async function reveal(uri: vscode.Uri, line: number): Promise<void> {
  const doc = await openDoc(uri);
  const ed = await vscode.window.showTextDocument(doc);
  const pos = new vscode.Position(line, 0);
  ed.selection = new vscode.Selection(pos, pos);
  ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
}

export function registerCommands(ctx: vscode.ExtensionContext, refresh: () => void, rescan: (uri: vscode.Uri) => void): void {
  const reg = (id: string, fn: (...a: any[]) => unknown) => ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));
  const uriOf = (n: WithUri | vscode.Uri) => (n instanceof vscode.Uri ? n : n.uri);

  reg('pkgGuard.refreshTree', refresh);
  reg('pkgGuard.rescanProject', (n: WithUri) => rescan(uriOf(n)));
  reg('pkgGuard.openPackageJson', async (n: WithUri) => void (await vscode.window.showTextDocument(await openDoc(uriOf(n)))));
  reg('pkgGuard.installAll', async (n: WithUri | ProjectNode | ActionNode) => install(await openDoc(uriOf(n)), pmFor(uriOf(n))));
  reg('pkgGuard.fixVulns', (n: WithUri) => fixVulns(uriOf(n)));
  reg('pkgGuard.updateAllPatch', (n: WithUri) => updateAll(uriOf(n), 'patch'));
  reg('pkgGuard.updateAllMinor', (n: WithUri) => updateAll(uriOf(n), 'minor'));
  reg('pkgGuard.updateAllMajor', (n: WithUri) => updateAll(uriOf(n), 'major'));
  reg('pkgGuard.addDependency', (n: WithUri) => addDependency(uriOf(n)));
  reg('pkgGuard.upgradeReport', (n?: WithUri) => upgradeReport(n));

  reg('pkgGuard.runScript', (n: ScriptNode) => {
    runScript(pmFor(n.uri), n.name, path.dirname(n.uri.fsPath));
  });
  reg('pkgGuard.revealScript', (n: ScriptNode) => reveal(n.uri, n.line));
  reg('pkgGuard.revealDep', async (n: DepNode) => {
    const e = locateDeps(readText(n.uri).text).find((x) => x.name === n.name && x.section === n.section);
    if (e) await reveal(n.uri, e.line);
  });

  reg('pkgGuard.openNpm', (n: DepNode) => openWeb(adapterOf(n.uri).packageUrl(n.name)));
  reg('pkgGuard.openRepo', openRepo);
  reg('pkgGuard.changelog', changelog);
  reg('pkgGuard.updateLatest', async (n: DepNode) => {
    const eco = adapterOf(n.uri);
    const info = await eco.fetchInfo(n.name, registryScope(n.uri));
    const latest = info && eco.versions.latestStable(info);
    if (!latest) return void vscode.window.showErrorMessage(`Could not read ${n.name} from the registry.`);
    await updateFlow(n, latest);
  });
  reg('pkgGuard.updatePatch', (n: DepNode) => updateBump(n, 'patch'));
  reg('pkgGuard.updateMinor', (n: DepNode) => updateBump(n, 'minor'));
  reg('pkgGuard.updateMajor', (n: DepNode) => updateBump(n, 'major'));
  reg('pkgGuard.updateVersion', (n: VersionNode) => updateFlow(asDep(n), n.version));
  reg('pkgGuard.versionChangelog', (n: VersionNode) => showNotes(n.uri, n.name, n.installed, n.version, `${n.name} ${n.installed} → ${n.version}`));
  reg('pkgGuard.versionChangelogOnly', (n: VersionNode) => showNotes(n.uri, n.name, previousVersion(n.version, states.get(n.uri.toString())?.result.info.get(n.name)?.versions ?? [], adapterOf(n.uri).versions) ?? n.installed, n.version, `${n.name} ${n.version}`));
  reg('pkgGuard.updateTo', (n: DepNode) => updateFlow(n, undefined));
  reg('pkgGuard.checkCompat', (n: DepNode) => updateFlow(n, undefined, true));
  reg('pkgGuard.remove', remove);
  reg('pkgGuard.copyName', (n: DepNode) => vscode.env.clipboard.writeText(n.name));

}
