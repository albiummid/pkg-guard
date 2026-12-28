// The JetBrains media story for `pnpm cli media capture jetbrains [eco]` (scripts/media.js at the repository root runs it and
// turns the frames into GIFs). The story itself is the UI test dev.pkgguard.ui.media.MediaCapture (src/testUi), which drives
// a sandbox IDE through the end-to-end harness on an ecosystem's showcase project, answered by the mock server. This script
// runs it through `./gradlew testUi` (which builds the plugin first) with the capture's options as -Dpkgguard.media.* properties.
//
// The screenshots are taken by the test JVM, so it and the IDE must share a display. On Linux this script starts an Xvfb of its
// own for that, so nothing opens on the desktop and the screen is the same on every machine.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const pkgDir = path.resolve(__dirname, '..');
const TEST = 'dev.pkgguard.ui.media.MediaCapture';

/** The showcase project of each ecosystem, shared with the VS Code capturer and MediaSetupTest (see docs/media/README.md). */
const showcases = Object.fromEntries(Object.entries(require('../../../scripts/showcases.json')).filter(([, s]) => s.media === 'yes'));

/** The Gradle command line that captures `eco` in `themes` (see MediaOptions.kt for the properties). */
function gradleArgs({ eco, themes, outDir, framesDir, gifTheme }) {
  const s = showcases[eco];
  const props = {
    eco,
    fixture: s.fixture,
    projectName: s.projectName,
    manifest: s.manifest,
    ecosystem: s.ecosystem,
    // the direct Vulnerability, or the Compatibility one where nothing is vulnerable (Docker)
    dependency: s.vulnerable || s.compat,
    themes: themes.join(','),
    out: outDir,
    gifTheme,
    ...(framesDir ? { frames: framesDir } : {}),
  };
  return ['testUi', '--tests', TEST, '--no-daemon', ...Object.entries(props).map(([k, v]) => `-Dpkgguard.media.${k}=${v}`)];
}

/**
 * Starts an X server with no window on a free display, and resolves to its DISPLAY and a way to stop it. No `-auth`: IDE
 * Starter does not pass XAUTHORITY on to the IDE (which is why xvfb-run cannot be used here).
 */
function startXvfb() {
  return new Promise((resolve, reject) => {
    const server = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
    const stop = () => server.kill();
    let number = '';
    server.on('error', (e) => reject(new Error(`The JetBrains capture needs Xvfb on Linux (apt-get install xvfb): ${e.message}`)));
    server.on('exit', (code) => reject(new Error(`Xvfb exited with code ${code} before it was ready.`)));
    server.stdio[3].on('data', (chunk) => {
      number += chunk;
      if (number.includes('\n')) resolve({ display: `:${number.trim()}`, stop });
    });
  });
}

/**
 * Captures one ecosystem's showcase in each of `themes` into `outDir` as jetbrains-<eco>-<shot>-<theme>.png, and, when
 * `framesDir` is given, the frames of the GIFs (in `gifTheme` only) under `framesDir`.
 */
async function capture(options) {
  const args = gradleArgs(options);
  console.log(`\n== jetbrains ${options.eco}: ./gradlew ${args.join(' ')} ==`);
  const xvfb = process.platform === 'linux' ? await startXvfb() : undefined;
  let r;
  try {
    const env = xvfb ? { ...process.env, DISPLAY: xvfb.display } : process.env;
    r =
      process.platform === 'win32'
        ? spawnSync('cmd', ['/c', 'gradlew.bat', ...args], { cwd: pkgDir, stdio: 'inherit', env })
        : spawnSync('bash', ['./gradlew', ...args], { cwd: pkgDir, stdio: 'inherit', env });
  } finally {
    xvfb?.stop();
  }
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
