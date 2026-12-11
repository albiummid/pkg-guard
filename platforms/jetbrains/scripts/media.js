// The JetBrains media story for `pnpm cli media capture jetbrains [eco]` (scripts/media.js at the repository root runs it and
// turns the frames into GIFs). The story itself is the UI test dev.pkgguard.ui.media.MediaCapture (src/testUi), which drives
// a sandbox IDE through the end-to-end harness on an ecosystem's showcase project, answered by the mock server. This script
// runs it through `./gradlew testUi` (which builds the plugin first) with the capture's options as -Dpkgguard.media.* properties.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const pkgDir = path.resolve(__dirname, '..');
const TEST = 'dev.pkgguard.ui.media.MediaCapture';

/**
 * The showcase project of each ecosystem: its mock fixture (src/test/fixtures/mock/<fixture>), the name its project opens as, the
 * manifest the story opens and the dependency with a direct Vulnerability whose Alt+Enter Fix it shows.
 * A new ecosystem adds its entry here; the story is the same.
 */
const showcases = {
  npm: { fixture: 'npm-showcase', project: 'acme-storefront', manifest: 'package.json', vulnerable: 'lodash' },
};

/** The Gradle command line that captures `eco` in `themes` (see MediaOptions.kt for the properties). */
function gradleArgs({ eco, themes, outDir, framesDir, gifTheme }) {
  const s = showcases[eco];
  const props = {
    eco,
    fixture: s.fixture,
    project: s.project,
    manifest: s.manifest,
    vulnerable: s.vulnerable,
    themes: themes.join(','),
    out: outDir,
    gifTheme,
    ...(framesDir ? { frames: framesDir } : {}),
  };
  return ['testUi', '--tests', TEST, '--no-daemon', ...Object.entries(props).map(([k, v]) => `-Dpkgguard.media.${k}=${v}`)];
}

/**
 * Captures one ecosystem's showcase in each of `themes` into `outDir` as jetbrains-<eco>-<shot>-<theme>.png, and, when
 * `framesDir` is given, the frames of the GIFs (in `gifTheme` only) under `framesDir`.
 */
function capture(options) {
  const args = gradleArgs(options);
  console.log(`\n== jetbrains ${options.eco}: ./gradlew ${args.join(' ')} ==`);
  const r =
    process.platform === 'win32'
      ? spawnSync('cmd', ['/c', 'gradlew.bat', ...args], { cwd: pkgDir, stdio: 'inherit' })
      : spawnSync('bash', ['./gradlew', ...args], { cwd: pkgDir, stdio: 'inherit' });
  if (r.status !== 0) {
    throw new Error(
      `The JetBrains capture failed. A screenshot of the failing step is in platforms/jetbrains/build/media/, the IDE logs under out/perf-startup/tests/media-${options.eco}-*/.`,
    );
  }
  // the test skips itself when the properties do not reach it, which Gradle reports as a success
  const missing = options.themes.map((t) => `jetbrains-${options.eco}-editor-${t}.png`).filter((f) => !fs.existsSync(path.join(options.outDir, f)));
  if (missing.length) throw new Error(`The JetBrains capture wrote no ${missing.join(', ')}.`);
}

module.exports = { showcases, gradleArgs, capture };
