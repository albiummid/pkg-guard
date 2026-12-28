// The VS Code media story for `pnpm cli media capture vscode [eco]` (scripts/media.js at the repository root runs it and turns
// the frames into GIFs). Drives VS Code through the end-to-end harness (e2e/harness.js) on an ecosystem's showcase project,
// answered by the mock server, at a fixed window size, font and zoom, once per theme.
const fs = require('fs');
const path = require('path');
const h = require('./e2e/harness');

const TIMEOUT = 60_000;
const SIZE = { width: 1280, height: 800 };
const COLOR_THEMES = { light: 'Default Light Modern', dark: 'Default Dark Modern' };

/** User settings that keep screenshots the same from run to run: fixed font, no blinking, animations or online lookups. */
const mediaUserSettings = {
  'editor.fontFamily': "'DejaVu Sans Mono', monospace",
  'editor.fontSize': 14,
  'editor.lineHeight': 21,
  'editor.minimap.enabled': false,
  'editor.cursorBlinking': 'solid',
  'editor.smoothScrolling': false,
  'editor.hover.delay': 300,
  'editor.hover.above': false, // below the line there is room for the whole hover
  'workbench.reduceMotion': 'on',
  'workbench.list.smoothScrolling': false,
  'workbench.editor.enablePreview': false,
  'workbench.layoutControl.enabled': false,
  // a native title bar is not part of the page, so screenshots leave out the title and the menu bar; menus stay in the page
  'window.titleBarStyle': 'native',
  'window.menuStyle': 'custom',
  'window.commandCenter': false,
  // the built-in npm and JSON extensions would otherwise fetch package info and schemas for package.json from the internet
  'npm.fetchOnlinePackageInfo': false,
  'json.schemaDownload.enable': false,
  'update.mode': 'none',
  'extensions.autoCheckUpdates': false,
  'git.enabled': false,
};

/**
 * Writes node_modules/<name>/package.json for the direct dependencies of an npm showcase, at the version its lockfile installs,
 * from the recorded packuments, so the Compatibility check finds the installed packages that peer on the one it checks.
 */
function npmInstalled(fixture) {
  return (dir) => {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
      const version = lock.packages[`node_modules/${name}`]?.version;
      const packument = JSON.parse(fs.readFileSync(path.join(h.fixturesDir, fixture, 'recorded', 'registry', 'npm', `${name}.json`), 'utf8'));
      const manifest = version && packument.versions[version];
      if (!manifest) continue;
      fs.mkdirSync(path.join(dir, 'node_modules', name), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ ...manifest, name, version }, null, 2));
    }
  };
}

/** The showcase project of each ecosystem, for every IDE's capturer (see docs/media/README.md). */
const showcases = Object.fromEntries(Object.entries(require('../../../scripts/showcases.json')).filter(([, s]) => s.media === 'yes'));

/** What each ecosystem's workspace copy needs before VS Code opens it; an ecosystem without an entry needs nothing. */
const prepares = {
  npm: (s) => npmInstalled(s.fixture),
};

/** The dependency the story fixes: the direct Vulnerability, or the Compatibility one where nothing is vulnerable (Docker). */
const dependencyOf = (s) => s.vulnerable || s.compat;

/** Matches the manifest line that declares `name` as a whole word, in any manifest format (`react` not `react-dom`). */
const declaring = (name) => new RegExp(`(^|[\\s"'])${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}($|[\\s"'=:<>~!])`, 'i');

/** Screenshots of the page, as PNG shots and GIF frames. */
function camera(page, { outDir, framesDir, prefix, theme }) {
  const counters = {};
  return {
    /** Writes <prefix>-<shot>-<theme>.png and adds it to `gif` as a frame shown for `ms`. */
    async shot(shot, gif, ms = 2500) {
      const png = await page.screenshot();
      fs.writeFileSync(path.join(outDir, `${prefix}-${shot}-${theme}.png`), png);
      if (gif) this.write(gif, png, ms);
    },
    /** Adds the current window to `gif` as a frame shown for `ms` (a no-op when no GIFs are recorded). */
    async frame(gif, ms = 1200) {
      if (framesDir) this.write(gif, await page.screenshot(), ms);
    },
    write(gif, png, ms) {
      if (!framesDir) return;
      const dir = path.join(framesDir, `${prefix}-${gif}`);
      fs.mkdirSync(dir, { recursive: true });
      counters[gif] = (counters[gif] ?? -1) + 1;
      fs.writeFileSync(path.join(dir, `${String(counters[gif]).padStart(3, '0')}-${ms}.png`), png);
    },
  };
}

const settle = (page, ms = 800) => page.waitForTimeout(ms);

/** Closes hovers, menus and the quick input, and moves the mouse out of the way. */
async function calm(page) {
  await page.mouse.move(SIZE.width - 2, SIZE.height / 2);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await settle(page, 400);
}

/** The 1-based line of the manifest that declares `name`. */
function lineOf(workspace, manifest, name) {
  const lines = fs.readFileSync(path.join(workspace, manifest), 'utf8').split('\n');
  const at = lines.findIndex((l) => declaring(name).test(l));
  if (at < 0) throw new Error(`${name} is not in ${manifest}`);
  return at + 1;
}

/** The Pkg Guard sidebar row labelled `label`. */
const treeRow = (page, label) => page.locator('.pane-body .monaco-list-row', { has: page.locator('.label-name', { hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`) }) }).first();

/** Waits until the editor line declaring `name` shows Pkg Guard's inline text (a CSS ::after decoration, so not in the DOM text). */
async function waitForHint(page, name) {
  await page.waitForFunction((source) => {
    const line = [...document.querySelectorAll('.monaco-editor .view-line')].find((l) => new RegExp(source, 'i').test(l.textContent));
    return !!line && [...line.querySelectorAll('span')].some((sp) => !['none', 'normal', ''].includes(getComputedStyle(sp, '::after').content));
  }, declaring(name).source);
}

/**
 * The story, in order: the manifest with its inline Findings; the hover of a Vulnerability; the quick fix menu and the Fix
 * applied (then undone); the sidebar with Needs attention open (the hero shot); the Compatibility check of a major update.
 * Shots: editor, hover, quickfix, sidebar, compat. GIFs: inline (editor to Fix), sidebar (sidebar to Compatibility report).
 * The sidebar lists only package.json projects, so the other ecosystems end after the Fix.
 */
async function story(vs, s, cam) {
  const { page } = vs;
  await h.openFile(page, s.manifest);
  const name = dependencyOf(s);
  if (s.vulnerable) await page.locator('.statusbar-item', { hasText: 'vulnerable' }).waitFor();
  await h.clearNotifications(page);
  await h.runCommand(page, 'View: Close Primary Side Bar');
  await waitForHint(page, name);
  await calm(page);
  await settle(page, 1500);
  await cam.shot('editor', 'inline', 2500);

  const fixTitle = `Update ${name} to`;
  const hover = await h.hoverInlineHint(page, declaring(name), fixTitle);
  // the hover is taller than it may grow: scroll it to its Fix links
  await hover.locator('a', { hasText: fixTitle }).first().scrollIntoViewIfNeeded();
  await settle(page);
  await cam.shot('hover', 'inline', 3500);
  await calm(page);

  await h.gotoLineEnd(page, lineOf(vs.workspace, s.manifest, name));
  await page.keyboard.press('Control+.');
  // the Update is the preferred Fix, so the menu opens with it selected
  const fix = page.locator('.action-widget .monaco-list-row.focused', { hasText: fixTitle }).first();
  await fix.waitFor();
  await settle(page, 400);
  await cam.shot('quickfix', 'inline', 2500);
  await page.keyboard.press('Enter');
  await page.locator('.tab.active.dirty').waitFor();
  await settle(page, 1500);
  await cam.frame('inline', 2500);
  // undo the Fix, then save so the manifest is scanned again and its inline Findings come back
  await page.keyboard.press('Control+Z');
  await page.keyboard.press('Control+S');
  await page.locator('.tab.active:not(.dirty)').waitFor();
  await waitForHint(page, name);
  if (s.ecosystem !== 'npm') return;

  await page.locator('.activitybar .action-item [aria-label^="Pkg Guard"]').first().click();
  const attention = treeRow(page, 'Needs attention');
  await attention.waitFor();
  await attention.click();
  await calm(page);
  await settle(page, 1500);
  await cam.shot('sidebar', 'sidebar', 3000);

  // Compatibility check of the newest version of `compat`, from its context menu in the sidebar
  await attention.click(); // close Needs attention again, so the section and the dependency fit
  const section = treeRow(page, s.compatSection);
  await section.click();
  const dep = treeRow(page, s.compat);
  await dep.waitFor();
  await dep.click({ button: 'right' });
  const item = page.locator('.monaco-menu .action-item', { hasText: 'Check compatibility' }).first();
  await item.waitFor();
  await settle(page, 400);
  await cam.frame('sidebar', 1800);
  await item.click();
  const input = page.locator('.quick-input-widget input');
  await input.waitFor();
  await input.fill('latest');
  await page.locator('.quick-input-list .monaco-list-row').first().waitFor();
  await settle(page, 400);
  await cam.frame('sidebar', 1800);
  await page.keyboard.press('Enter');
  await page.locator('.tab', { hasText: 'Preview' }).waitFor();
  // the "Checking … compatibility" progress closes itself (the command palette cannot clear it while the preview has focus)
  await page.locator('.notification-toast').first().waitFor({ state: 'hidden' });
  await calm(page);
  await settle(page, 2500);
  await cam.shot('compat', 'sidebar', 4000);
}

/**
 * Captures one ecosystem's showcase in each of `themes` into `outDir` as vscode-<eco>-<shot>-<theme>.png, and, when `framesDir`
 * is given, the frames of the GIFs (in `gifTheme` only) under `framesDir`.
 */
async function capture({ eco, themes, outDir, framesDir, gifTheme }) {
  const s = showcases[eco];
  for (const theme of themes) {
    console.log(`\n== vscode ${eco}, ${theme} theme (VS Code ${h.vscodeVersion}) ==`);
    const vs = await h.launchVSCode({
      fixture: s.fixture,
      folderName: s.projectName,
      prepare: prepares[eco]?.(s),
      // every ecosystem but npm is in preview, off until turned on
      workspaceSettings: { [`pkgGuard.ecosystems.${s.ecosystem}.enabled`]: true },
      name: `media-${eco}-${theme}`,
      size: SIZE,
      args: ['--force-device-scale-factor=1'],
      userSettings: { ...mediaUserSettings, 'workbench.colorTheme': COLOR_THEMES[theme] },
    });
    vs.page.setDefaultTimeout(TIMEOUT);
    const cam = camera(vs.page, { outDir, framesDir: theme === gifTheme ? framesDir : undefined, prefix: `vscode-${eco}`, theme });
    try {
      await story(vs, s, cam);
      if (vs.mock.misses.length) throw new Error(`The mock server had no recording for: ${vs.mock.misses.join(', ')}`);
    } catch (e) {
      const shot = path.join(h.pkgDir, '.vscode-test', `media-${eco}-${theme}-failure.png`);
      await vs.page.screenshot({ path: shot }).then(() => console.error(`Screenshot of the failure: ${shot}`), () => {});
      throw e;
    } finally {
      await vs.close();
    }
  }
}

module.exports = { showcases, dependencyOf, declaring, capture };
