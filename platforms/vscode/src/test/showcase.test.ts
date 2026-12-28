import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Finding } from '@core/types';
import type { TestApi } from '../extension';
import { activateExtension, findingsOf, openInEditor, until } from './helpers';

// One window per entry of scripts/showcases.json (scripts/test.js names it in PKG_GUARD_SHOWCASE): the showcase project of an
// ecosystem or framework, with that ecosystem turned on and every lookup answered by the mock server from its recordings.

interface Showcase {
  ecosystem: string;
  manifest: string;
  projectName: string;
  vulnerable: string;
  compat: string;
  transitive: string;
  deprecated: string;
  notes: string;
}

const id = process.env.PKG_GUARD_SHOWCASE!;
const showcases: Record<string, Showcase> = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../scripts/showcases.json'), 'utf8'));
const s = showcases[id];

const manifest = () => vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, s.manifest);
const linesOf = (doc: vscode.TextDocument) => doc.getText().split(/\r?\n/);
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The 0-based line that declares a dependency: its name as a whole word, so `react` does not match `react-dom`. */
function lineOf(doc: vscode.TextDocument, name: string): number {
  const declares = new RegExp(`(^|[\\s"'])${escaped(name)}($|[\\s"'=:<>~!])`, 'i');
  const line = linesOf(doc).findIndex((l) => declares.test(l));
  assert.ok(line >= 0, `${name} is not declared in ${s.manifest}`);
  return line;
}

const onLine = (uri: vscode.Uri, line: number) => findingsOf(uri).filter((d) => d.range.start.line === line);

/** Opens the manifest and waits until the scan of the text in the editor has published its diagnostics. */
async function scanned(): Promise<{ api: TestApi; doc: vscode.TextDocument; findings: Finding[] }> {
  const api = await activateExtension();
  const uri = manifest();
  const doc = await openInEditor(uri);
  const st = await until(
    `the scan of ${s.manifest}`,
    () => {
      const state = api.states.get(uri.toString());
      return state?.version === doc.version && findingsOf(uri).length > 0 && state;
    },
    25_000,
  );
  return { api, doc, findings: st.findings };
}

/** Runs the Quick Fix for `fix` of `name` and checks that only that line changed, to the version the Fix names. */
async function applyQuickFix(doc: vscode.TextDocument, findings: Finding[], name: string, kind: Finding['kind']) {
  const fix = findings.filter((f) => f.entry.name === name && f.kind === kind).flatMap((f) => f.fixes).find((f) => f.type === 'setVersion');
  assert.ok(fix, `no version Fix on the ${kind} Finding of ${name}`);
  const version = /to (\S+) \(/.exec(fix.title)?.[1];
  assert.ok(version, `no version in the Fix title: ${fix.title}`);

  const line = lineOf(doc, name);
  const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>('vscode.executeCodeActionProvider', doc.uri, new vscode.Range(line, 0, line, 0));
  const action = actions.find((a) => a.title === fix.title);
  assert.ok(action?.command, `no "${fix.title}" among the quick fixes:\n${actions.map((a) => a.title).join('\n')}`);

  const before = linesOf(doc);
  await vscode.commands.executeCommand(action.command.command, ...(action.command.arguments ?? []));
  await until('the edit', () => doc.getText() !== before.join(doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'));
  const after = linesOf(doc);
  assert.strictEqual(after.length, before.length);
  assert.deepStrictEqual(after.flatMap((l, i) => (l === before[i] ? [] : [i])), [line], 'only the line of the dependency changes');
  assert.ok(after[line].includes(version), `${after[line]} does not name ${version}`);
}

suite(`showcase ${id}`, () => {
  teardown(async () => {
    // closing a dirty editor would ask whether to save it, so put the file back first (also after a failed test)
    if (vscode.window.activeTextEditor?.document.isDirty) await vscode.commands.executeCommand('workbench.action.files.revert');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('a preview ecosystem is off unless turned on', () => {
    const setting = vscode.workspace.getConfiguration('pkgGuard').inspect<boolean>(`ecosystems.${s.ecosystem}.enabled`);
    assert.strictEqual(setting?.defaultValue, s.ecosystem === 'npm');
    assert.strictEqual(setting?.workspaceValue, true, 'turned on by this window');
  });

  test('the scan reads the manifest from the recordings, with only the expected notes', async () => {
    const { api, doc } = await scanned();
    const { result } = api.states.get(doc.uri.toString())!;
    assert.strictEqual(result.ecosystem, s.ecosystem);
    const expected = s.notes ? new RegExp(s.notes) : undefined;
    assert.deepStrictEqual(result.notes.filter((n) => !expected?.test(n)), []);
    if (s.ecosystem !== 'npm') assert.ok(result.notes.some((n) => /in preview/.test(n)), 'says it is in preview');
  });

  test('diagnostics sit on the lines that declare the dependencies', async () => {
    const { doc } = await scanned();
    for (const d of findingsOf(doc.uri)) {
      const name = d.message.slice(0, d.message.indexOf(': '));
      assert.strictEqual(d.range.start.line, lineOf(doc, name), d.message);
    }
    for (const name of [s.vulnerable, s.compat, s.transitive, s.deprecated].filter(Boolean)) {
      assert.ok(onLine(doc.uri, lineOf(doc, name)).length > 0, `no diagnostic for ${name}`);
    }
  });

  test('the vulnerable, transitive and deprecated dependencies say so', async () => {
    const { doc, findings } = await scanned();
    const message = (name: string) => onLine(doc.uri, lineOf(doc, name)).map((d) => d.message).join('\n');
    const kinds = (name: string) => findings.filter((f) => f.entry.name === name).map((f) => f.kind);
    if (s.vulnerable) {
      assert.ok(kinds(s.vulnerable).includes('vuln'));
      assert.match(message(s.vulnerable), /vulnerabilit/);
      assert.ok(onLine(doc.uri, lineOf(doc, s.vulnerable)).some((d) => d.severity !== vscode.DiagnosticSeverity.Information));
    }
    if (s.transitive) {
      assert.ok(kinds(s.transitive).includes('transitive'));
      assert.match(message(s.transitive), /vulnerabilit/);
    }
    if (s.deprecated) {
      assert.ok(kinds(s.deprecated).includes('deprecated'));
      assert.match(message(s.deprecated), /deprecated|end of life/);
    }
  });

  test('hovering a dependency shows its card', async () => {
    const { doc, findings } = await scanned();
    const name = s.vulnerable || s.compat;
    const entry = findings.find((f) => f.entry.name === name)!.entry;
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, new vscode.Position(entry.line, entry.nameStart));
    // Markdown escapes dots and dashes
    const text = hovers.flatMap((h) => h.contents).map((c) => (typeof c === 'string' ? c : c.value)).join('\n').replace(/\\/g, '');
    assert.ok(text.toLowerCase().includes(`**${name.toLowerCase()}**`), text);
    assert.match(text, s.vulnerable ? /⚠ .*vulnerabilit/ : /command:pkgGuard\.applyFix/);
  });

  test('the Update quick fix rewrites the manifest', async () => {
    const { doc, findings } = await scanned();
    await applyQuickFix(doc, findings, s.compat, 'outdated');
  });

  if (s.vulnerable) {
    test('the Vulnerability quick fix rewrites the manifest', async () => {
      const { doc, findings } = await scanned();
      await applyQuickFix(doc, findings, s.vulnerable, 'vuln');
    });
  }

  if (s.vulnerable) {
    test('Fix vulnerabilities edits the manifest in its own format', async () => {
      const { api, doc, findings } = await scanned();
      const window = vscode.window as unknown as { showWarningMessage: (message: string, ...rest: unknown[]) => Thenable<string | undefined> };
      const original = window.showWarningMessage;
      const config = () => vscode.workspace.getConfiguration('pkgGuard');
      window.showWarningMessage = async (message: string) => (message.startsWith('Apply ') ? 'Fix' : undefined);
      try {
        await config().update('installAfterFix', 'never', vscode.ConfigurationTarget.Workspace);
        await api.fixVulns(doc.uri);
      } finally {
        window.showWarningMessage = original;
        await config().update('installAfterFix', undefined, vscode.ConfigurationTarget.Workspace);
      }
      const lines = linesOf(doc);
      for (const f of findings.filter((f) => f.kind === 'vuln' && f.target && f.fixes.some((x) => x.type === 'setVersion'))) {
        assert.ok(lines[lineOf(doc, f.entry.name)].includes(f.target!), `${f.entry.name} was not raised to ${f.target}`);
      }
      for (const f of findings.filter((f) => f.kind === 'transitive')) {
        for (const x of f.fixes) if (x.type === 'addOverride') assert.ok(doc.getText().includes(x.name), `no Pin of ${x.name}`);
      }
      // only a package.json has this section
      if (s.ecosystem !== 'npm') assert.ok(!/"(overrides|resolutions)"\s*:/.test(doc.getText()), doc.getText());
    });
  }

  if (s.ecosystem === 'npm') {
    test('the sidebar lists the project', async () => {
      const { api } = await scanned();
      const [project] = await api.tree.getChildren();
      assert.strictEqual(project.kind === 'project' && project.name, s.projectName);
    });
  }

  test('turning the ecosystem off removes its Findings, and on brings them back', async () => {
    const { api, doc } = await scanned();
    const config = () => vscode.workspace.getConfiguration('pkgGuard');
    const key = `ecosystems.${s.ecosystem}.enabled`;
    try {
      await config().update(key, false, vscode.ConfigurationTarget.Workspace);
      await until('the diagnostics to go', () => findingsOf(doc.uri).length === 0 && !api.states.has(doc.uri.toString()));
      assert.deepStrictEqual(await vscode.commands.executeCommand<vscode.CodeAction[]>('vscode.executeCodeActionProvider', doc.uri, doc.lineAt(lineOf(doc, s.compat)).range).then((a) => a.filter((x) => x.command?.command === 'pkgGuard.runFix')), []);
    } finally {
      await config().update(key, true, vscode.ConfigurationTarget.Workspace);
    }
    await until('the diagnostics to return', () => findingsOf(doc.uri).length > 0, 25_000);
  });
});
