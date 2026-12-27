// Launches VS Code with the extension for the in-editor tests (scripts/test.js), the Playwright UI checks (findings-ui.js)
// and media capture: the VS Code download, throwaway workspaces, the user settings and command line every launch shares,
// and the mock OSV / npm registry server (scripts/mock-server.js at the repository root) the scans talk to.
// Plain CommonJS so it runs without a build; the extension itself must be compiled first (`pnpm compile`).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { downloadAndUnzipVSCode } = require('@vscode/test-electron');
const { startMockServer } = require('../../../../scripts/mock-server.js');

const pkgDir = path.resolve(__dirname, '../..');
const repoRoot = path.resolve(pkgDir, '../..');
const fixturesDir = path.join(repoRoot, 'src/test/fixtures/mock');
const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));

/** The minimum VS Code the extension supports (engines.vscode), or PKG_GUARD_VSCODE_VERSION (e.g. "stable"). */
const vscodeVersion = process.env.PKG_GUARD_VSCODE_VERSION || manifest.engines.vscode.replace(/^[\^~>=\s]+/, '');

/** Downloads VS Code once into platforms/vscode/.vscode-test (or PKG_GUARD_VSCODE_CACHE) and returns its executable. */
function vscodeExecutable() {
  return downloadAndUnzipVSCode({ version: vscodeVersion, cachePath: process.env.PKG_GUARD_VSCODE_CACHE || path.join(pkgDir, '.vscode-test') });
}

/** The temp folders made by this process that are still to be removed. */
const tempDirs = new Set();

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

/**
 * Removes temp folders made by workDir and workspace (all of them by default). Retries because on Windows a VS Code that has
 * just quit can still hold files for a moment; a folder that stays locked is reported and left, it must not fail a test run.
 */
function removeTempDirs(dirs = [...tempDirs]) {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      tempDirs.delete(dir);
    } catch (e) {
      console.warn(`Could not remove ${dir}: ${e.message}`);
    }
  }
}

/** Where a failed run keeps what helps to explain it (CI uploads this folder). */
const failuresDir = path.join(pkgDir, '.vscode-test', 'failures');

/** Copies the logs of a launch (the extension host's and the Pkg Guard output channel among them) to failuresDir/<name>-logs. */
function keepLogs(work, name) {
  const logs = path.join(work, `${name}-user`, 'logs');
  if (!fs.existsSync(logs)) return;
  const to = path.join(failuresDir, `${name}-logs`);
  try {
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(logs, to, { recursive: true });
    console.error(`VS Code logs of the failure: ${to}`);
  } catch (e) {
    console.warn(`Could not copy the VS Code logs: ${e.message}`);
  }
}

/** A temp folder for the user data and extensions folders of the launches of one run. */
function workDir() {
  return tempDir('pkg-guard-vscode-test-');
}

/** A throwaway workspace with `files` ({ relative path: text }). */
function workspace(name, files) {
  const dir = tempDir(`pkg-guard-${name}-`);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  return dir;
}

/**
 * Settings for a workspace scanned against the mock server. Sync checks are off because the fixtures have no node_modules;
 * nothing installs or audits, and no periodic re-scan runs in the middle of a test.
 */
const mockWorkspaceSettings = {
  'pkgGuard.checkSync': false,
  'pkgGuard.installAfterFix': 'never',
  'pkgGuard.auditFallback': false,
  'pkgGuard.refreshIntervalHours': 0,
};

/**
 * A throwaway copy of a mock fixture's project (src/test/fixtures/mock/<fixture>/project), outside the repository so lockfile and
 * node_modules lookups cannot reach the repository's own, with `settings` as its .vscode/settings.json. The space in the folder
 * name makes its URI percent-encoded on every platform (as a Windows drive letter does), so URI handling is exercised in CI too.
 * With `folderName` the copy is instead a folder of that name inside the temp folder, so the window title and the views show the
 * same name on every run (media capture).
 */
function fixtureWorkspace(fixture, settings = mockWorkspaceSettings, folderName) {
  const temp = workspace(`${fixture} fixture`, {});
  const dir = folderName ? path.join(temp, folderName) : temp;
  fs.cpSync(path.join(fixturesDir, fixture, 'project'), dir, { recursive: true });
  fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.vscode', 'settings.json'), JSON.stringify(settings, null, 2));
  return dir;
}

/**
 * Starts the mock server on a free port with the recordings of `fixtures` (names under src/test/fixtures/mock, first match wins).
 * `env` holds what VS Code needs in its environment: the endpoint overrides, and a missing user .npmrc so the developer's own
 * (scoped registries, credentials) cannot send requests elsewhere. The extension host inherits VS Code's environment.
 */
async function startMock(...fixtures) {
  const mock = await startMockServer({ fixtureDirs: fixtures.map((f) => path.join(fixturesDir, f)) });
  return { ...mock, env: { ...mock.env, NPM_CONFIG_USERCONFIG: path.join(os.tmpdir(), 'pkg-guard-no-such-npmrc') } };
}

/** The user settings every launch gets: no welcome page, nothing that opens editors on its own. */
const userSettings = {
  'workbench.startupEditor': 'none',
  // the built-in npm extension opens package.json files on its own, which would reopen the document a test just closed
  'npm.autoDetect': 'off',
  'task.autoDetect': 'off',
  'telemetry.telemetryLevel': 'off',
};

/** Extra user settings for a window people (or screenshots) look at: no tips, recommendations, chat panel or restored windows. */
const uiUserSettings = {
  'workbench.tips.enabled': false,
  'window.restoreWindows': 'none',
  'extensions.ignoreRecommendations': true,
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'chat.disableAIFeatures': true,
  'window.zoomLevel': 0,
};

/**
 * The command line for a VS Code window on `target` (a folder or a file) with the extension under development and its own
 * user data folder `<work>/<name>-user` holding `userSettings` plus `settings`. With `testsPath`, VS Code runs those tests and exits.
 */
function vscodeArgs({ target, work, name, testsPath, settings = {} }) {
  const userData = path.join(work, `${name}-user`);
  fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
  fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify({ ...userSettings, ...settings }));
  return [
    target,
    '--no-sandbox',
    '--disable-gpu-sandbox',
    '--disable-updates',
    '--skip-welcome',
    '--skip-release-notes',
    '--no-cached-data',
    '--log=trace',
    '--disable-extensions',
    // VS Code treats every workspace as trusted while extension tests run; outside tests this skips the trust prompt
    '--disable-workspace-trust',
    `--user-data-dir=${userData}`,
    `--extensions-dir=${path.join(work, `${name}-ext`)}`,
    `--extensionDevelopmentPath=${pkgDir}`,
    ...(testsPath ? [`--extensionTestsPath=${testsPath}`] : []),
  ];
}

/** The environment for a VS Code launch: this process's, plus `env`, without the variable that would run Electron as plain Node. */
function vscodeEnv(env = {}) {
  const out = { ...process.env, ...env };
  delete out.ELECTRON_RUN_AS_NODE;
  return out;
}

/**
 * Opens VS Code through Playwright on a fresh copy of a mock fixture's project, with the mock server answering its scans.
 * Resolves to { app, page, workspace, work, mock, close }: `page` is the workbench window; `close()` quits VS Code, stops the mock
 * and removes the temp folders.
 * Options: fixture ("npm"), workspaceSettings (merged over mockWorkspaceSettings), userSettings, size ({ width, height } of the
 * window's content), name (folder name prefix for the user data), folderName (see fixtureWorkspace), prepare (called with the
 * workspace folder before VS Code starts), args (extra VS Code command-line arguments).
 */
async function launchVSCode({
  fixture = 'npm',
  workspaceSettings = {},
  userSettings: extraUserSettings = {},
  size = { width: 1280, height: 800 },
  name = 'ui',
  folderName,
  prepare,
  args = [],
} = {}) {
  const { _electron } = require('playwright-core');
  const executablePath = await vscodeExecutable();
  const mock = await startMock(fixture);
  let app;
  let dir;
  let work;
  const close = async () => {
    await app?.close().catch((e) => console.warn(`Closing VS Code failed: ${e.message}`));
    await mock.close();
    removeTempDirs([dir, work].filter(Boolean));
  };
  try {
    dir = fixtureWorkspace(fixture, { ...mockWorkspaceSettings, ...workspaceSettings }, folderName);
    work = workDir();
    await prepare?.(dir);
    app = await _electron.launch({
      executablePath,
      args: [...vscodeArgs({ target: dir, work, name, settings: { ...uiUserSettings, ...extraUserSettings } }), ...args],
      env: vscodeEnv(mock.env),
      timeout: 120_000,
    });
    const page = await app.firstWindow();
    // size the window itself: Playwright's viewport emulation does not apply to an Electron window
    await app.evaluate(({ BrowserWindow }, s) => {
      const win = BrowserWindow.getAllWindows()[0];
      win?.unmaximize();
      win?.setContentSize(s.width, s.height);
    }, size);
    await page.locator('.monaco-workbench').waitFor({ timeout: 60_000 });
    return { app, page, workspace: dir, work, mock, close };
  } catch (e) {
    if (work) keepLogs(work, name);
    await close();
    throw e;
  }
}

/** Runs a command by its title through the command palette, e.g. runCommand(page, 'View: Close All Editors'). */
async function runCommand(page, title) {
  await page.keyboard.press('F1');
  const input = page.locator('.quick-input-widget input');
  await input.waitFor();
  await input.fill(`>${title}`);
  await page.locator('.quick-input-list .monaco-list-row', { hasText: title }).first().waitFor();
  await page.keyboard.press('Enter');
}

/** Opens a workspace file in an editor through Quick Open and waits for its editor to be active. */
async function openFile(page, relPath) {
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+P' : 'Control+P');
  const input = page.locator('.quick-input-widget input');
  await input.waitFor();
  await input.fill(relPath);
  await page.locator('.quick-input-list .monaco-list-row', { hasText: path.basename(relPath) }).first().waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.tab.active', { hasText: path.basename(relPath) }).waitFor();
  await page.locator('.monaco-editor .view-lines').first().waitFor();
}

/** Moves the cursor of the active editor to the end of the 1-based `line` (Go to Line, then End). */
async function gotoLineEnd(page, line) {
  await page.keyboard.press('Control+G');
  const input = page.locator('.quick-input-widget input');
  await input.waitFor();
  await input.fill(`:${line}`);
  await page.keyboard.press('Enter');
  await page.keyboard.press('End');
}

/**
 * Hovers the mouse over the inline text Pkg Guard shows after the editor line containing `lineText` (a decoration drawn with CSS,
 * so not in the DOM text) and resolves to the hover widget containing `hoverText`. The hover stays open while the mouse moves into it.
 */
async function hoverInlineHint(page, lineText, hoverText) {
  const line = page.locator('.monaco-editor .view-line', { hasText: lineText }).first();
  const box = await line.locator('span > span').last().boundingBox();
  if (!box) throw new Error(`no inline hint after the line with ${lineText}`);
  await page.mouse.move(box.x + box.width - 10, box.y + box.height / 2);
  const hover = page.locator('.monaco-hover:visible', { hasText: hoverText });
  await hover.waitFor();
  return hover;
}

/** Closes every notification toast (e.g. "All installed extensions are temporarily disabled"), for clean screenshots. */
async function clearNotifications(page) {
  await runCommand(page, 'Notifications: Clear All Notifications');
}

module.exports = {
  pkgDir,
  repoRoot,
  fixturesDir,
  vscodeVersion,
  vscodeExecutable,
  workDir,
  removeTempDirs,
  failuresDir,
  keepLogs,
  workspace,
  fixtureWorkspace,
  mockWorkspaceSettings,
  startMock,
  vscodeArgs,
  vscodeEnv,
  launchVSCode,
  runCommand,
  openFile,
  gotoLineEnd,
  hoverInlineHint,
  clearNotifications,
};
