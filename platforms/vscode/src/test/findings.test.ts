import * as assert from 'assert';
import * as vscode from 'vscode';
import type { GroupNode, Node, ProjectNode } from '../views/tree';
import { activateExtension, findingsOf, manifestUri, openInEditor, until } from './helpers';

// The recorded npm fixture (src/test/fixtures/mock/npm) with vulnerability and update checks on. scripts/test.js starts the
// mock OSV and npm registry server and passes its endpoint overrides to VS Code, so every scan here is answered from recordings.

/** The 0-based line of a dependency in the document. */
function lineOf(doc: vscode.TextDocument, name: string): number {
  const line = doc.getText().split(/\r?\n/).findIndex((l) => l.includes(`"${name}":`));
  assert.ok(line >= 0, `${name} is not in package.json`);
  return line;
}

const onLine = (uri: vscode.Uri, line: number) => findingsOf(uri).filter((d) => d.range.start.line === line);
const codeOf = (d: vscode.Diagnostic) => (typeof d.code === 'object' ? d.code.value : d.code);

suite('findings against the mock server', () => {
  teardown(async () => {
    // closing a dirty editor would ask whether to save it, so put the file back first (also after a failed test)
    if (vscode.window.activeTextEditor?.document.isDirty) await vscode.commands.executeCommand('workbench.action.files.revert');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('the scan used the mock server, with vulnerability and update checks on', async () => {
    const api = await activateExtension();
    const s = api.settings();
    assert.strictEqual(s.enableVulnerabilities, true);
    assert.strictEqual(s.enableOutdated, true);
    assert.match(process.env.PKG_GUARD_OSV_URL ?? '', /^http:\/\/127\.0\.0\.1:\d+\/osv\/v1$/);
    const uri = manifestUri();
    await openInEditor(uri);
    const st = await until('the scan of package.json', () => api.states.get(uri.toString()));
    assert.strictEqual(st.result.source, 'osv');
    assert.deepStrictEqual(st.result.notes, []);
  });

  test('diagnostics sit on the expected dependency lines', async () => {
    const uri = manifestUri();
    const doc = await openInEditor(uri);
    await until('the lodash Vulnerability', () => onLine(uri, lineOf(doc, 'lodash')).some((d) => d.severity === vscode.DiagnosticSeverity.Error));

    const [lodash] = onLine(uri, lineOf(doc, 'lodash')).filter((d) => d.severity === vscode.DiagnosticSeverity.Error);
    assert.strictEqual(codeOf(lodash), 'GHSA-35jh-r3h4-6jhm');
    assert.strictEqual(doc.getText(lodash.range), '"lodash": "4.17.20"');

    const mkdirp = onLine(uri, lineOf(doc, 'mkdirp'));
    // one summary message per dependency: its vulnerabilities (the Transitive one in minimist included) are counted, and listed in the hover
    assert.ok(mkdirp.some((d) => d.severity === vscode.DiagnosticSeverity.Warning && /^mkdirp: 2 vulnerabilities/.test(d.message)), 'mkdirp shows its two vulnerabilities, the Transitive one in minimist included');

    const ms = onLine(uri, lineOf(doc, 'ms'));
    assert.ok(ms.length > 0 && ms.every((d) => d.severity === vscode.DiagnosticSeverity.Information), 'ms only has an available Update');

    const querystring = onLine(uri, lineOf(doc, 'querystring'));
    assert.ok(querystring.some((d) => d.severity === vscode.DiagnosticSeverity.Warning && /deprecated/i.test(d.message)), 'querystring is deprecated');

    const lines = new Set(['lodash', 'mkdirp', 'ms', 'querystring'].map((n) => lineOf(doc, n)));
    assert.deepStrictEqual(findingsOf(uri).filter((d) => !lines.has(d.range.start.line)), [], 'no Findings outside the dependency lines');
  });

  test('the sidebar lists the dependencies that need attention', async () => {
    const api = await activateExtension();
    const uri = manifestUri();
    await openInEditor(uri);
    await until('the scan of package.json', () => api.states.get(uri.toString()));
    const [project] = (await api.tree.getChildren()) as ProjectNode[];
    assert.strictEqual(project.name, 'mock-npm-fixture');
    const groups = (await api.tree.getChildren(project)) as Node[];
    const attention = groups.find((g): g is GroupNode => g.kind === 'group' && g.id === 'attention');
    assert.ok(attention, 'a Needs attention group');
    assert.strictEqual(attention.count, 3);
    assert.strictEqual(attention.description, '3 · 1 vulnerable · 1 transitive · 1 deprecated');
    const deps = await api.tree.getChildren(attention);
    assert.deepStrictEqual(
      deps.map((d) => (d.kind === 'dep' ? d.name : d.kind)),
      ['lodash', 'mkdirp', 'querystring'],
    );
    const lodash = api.tree.getTreeItem(deps[0]);
    assert.match(String(lodash.description), /^⚠ 4 → 4\.18\.1 +4\.17\.20\b/);
  });

  test('the quick-fix Update of a Vulnerability rewrites package.json', async () => {
    const api = await activateExtension();
    const uri = manifestUri();
    const doc = await openInEditor(uri);
    const line = lineOf(doc, 'lodash');
    await until('the lodash Vulnerability', () => onLine(uri, line).length > 0 && api.states.get(uri.toString())?.version === doc.version);

    const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>('vscode.executeCodeActionProvider', uri, new vscode.Range(line, 0, line, 0));
    const titles = actions.map((a) => a.title);
    assert.ok(titles.includes('Ignore advisory GHSA-35jh-r3h4-6jhm'), titles.join('\n'));
    const update = actions.find((a) => a.title === 'Update lodash to 4.18.1 (fixes 4 advisories)');
    assert.ok(update?.command, `no Update among the quick fixes:\n${titles.join('\n')}`);
    assert.strictEqual(update.isPreferred, true);

    const before = doc.getText();
    await vscode.commands.executeCommand(update.command.command, ...(update.command.arguments ?? []));
    await until('the edit', () => doc.getText() !== before);
    assert.strictEqual(doc.getText(), before.replace('"lodash": "4.17.20"', '"lodash": "4.18.1"'));
  });
});
