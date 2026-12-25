// `pnpm cli media ...`: regenerates the README and Marketplace screenshots and GIFs from the end-to-end harnesses, and compares
// a capture with the committed images (the Media workflow, .github/workflows/media.yml). See docs/media/README.md.
//
// Each IDE has a capturer (IDES below). A capturer drives its IDE through a scripted story on a showcase project, answered by
// the mock server, and writes into the folders it is given:
//   <outDir>/<ide>-<eco>-<shot>-<theme>.png   one screenshot per shot and theme
//   <framesDir>/<ide>-<eco>-<gif>/<n>-<ms>.png the frames of a GIF in order (<n> counts from 0), each shown for <ms> milliseconds
// This module turns the frames into GIFs with ffmpeg, so a capturer only takes screenshots.
const { execSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const mediaDir = path.join(root, 'docs', 'media');
const THEMES = ['light', 'dark'];
/** GIFs are written in this theme only: they are large, and one theme shows the flow. */
const GIF_THEME = 'dark';
/** Width the GIFs are scaled to, to keep them under the Marketplace's 5 MB. */
const GIF_WIDTH = 960;
/** Defaults for `compare`: a pixel differs when a channel moves by more than THRESHOLD, an image when more than TOLERANCE of its pixels do. */
const THRESHOLD = 32;
// about 100 pixels of a 1280x800 shot: above the run-to-run noise (at most 42 seen), below a vanished status bar item (848)
const TOLERANCE = 0.0001;

/**
 * The capturers, one per IDE. `ecosystems` lists the ecosystems with a showcase project, `build` prepares what the capture runs
 * (once per command), and `capture({ eco, themes, outDir, framesDir })` writes the files described at the top.
 * To add an IDE, add an entry here: the command, its usage text and the Media workflow pick it up.
 */
const IDES = {
  vscode: {
    ecosystems: () => Object.keys(require('../platforms/vscode/scripts/media').showcases),
    build: () => execSync('pnpm --filter pkg-guard compile', { cwd: root, stdio: 'inherit' }),
    capture: (options) => require('../platforms/vscode/scripts/media').capture(options),
  },
  jetbrains: {
    ecosystems: () => Object.keys(require('../platforms/jetbrains/scripts/media').showcases),
    build: () => {}, // `gradlew testUi` builds the plugin itself
    capture: (options) => require('../platforms/jetbrains/scripts/media').capture(options),
  },
};

/** The ffmpeg to encode GIFs with (FFMPEG, or ffmpeg on PATH), or undefined when there is none. */
function findFfmpeg() {
  const command = process.env.FFMPEG || 'ffmpeg';
  return spawnSync(command, ['-version'], { stdio: 'ignore' }).status === 0 ? command : undefined;
}

/** Encodes the frames in `dir` (named <n>-<ms>.png) into the GIF `file`. */
function writeGif(ffmpeg, dir, file) {
  const frames = fs
    .readdirSync(dir)
    .map((name) => /^(\d+)-(\d+)\.png$/.exec(name))
    .filter(Boolean)
    .sort((a, b) => Number(a[1]) - Number(b[1]));
  if (!frames.length) return false;
  // the concat demuxer ignores the duration of the last entry, so the last frame is listed twice
  const lines = ['ffconcat version 1.0'];
  for (const [name, , ms] of frames) lines.push(`file '${name}'`, `duration ${Number(ms) / 1000}`);
  lines.push(`file '${frames.at(-1)[0]}'`);
  fs.writeFileSync(path.join(dir, 'frames.txt'), `${lines.join('\n')}\n`);
  const filter = `fps=10,scale=${GIF_WIDTH}:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4`;
  const r = spawnSync(ffmpeg, ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', 'frames.txt', '-vf', filter, '-loop', '0', file], { cwd: dir, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`ffmpeg could not write ${path.basename(file)}`);
  return true;
}

/** Captures the media of one IDE for `ecos` (all with a showcase when empty) into `outDir`. Returns the files written. */
async function capture(ide, ecos, { outDir = mediaDir, themes = THEMES, gifs = true } = {}) {
  const capturer = IDES[ide];
  if (!capturer) throw new Error(`No media capture for "${ide}". IDEs: ${Object.keys(IDES).join(', ')}.`);
  const known = capturer.ecosystems();
  const chosen = ecos.length ? ecos : known;
  const unknown = chosen.filter((e) => !known.includes(e));
  if (unknown.length) throw new Error(`No ${ide} showcase for ${unknown.join(', ')}. Ecosystems: ${known.join(', ')}.`);
  const ffmpeg = gifs ? findFfmpeg() : undefined;
  if (gifs && !ffmpeg) console.log('ffmpeg was not found (install it, or set FFMPEG to its path): writing the PNGs only and skipping the GIFs.');

  fs.mkdirSync(outDir, { recursive: true });
  capturer.build();
  const written = [];
  for (const eco of chosen) {
    const framesDir = fs.mkdtempSync(path.join(os.tmpdir(), `pkg-guard-media-${ide}-${eco}-`));
    try {
      await capturer.capture({ eco, themes, outDir, framesDir: ffmpeg && themes.includes(GIF_THEME) ? framesDir : undefined, gifTheme: GIF_THEME });
      written.push(...fs.readdirSync(outDir).filter((f) => f.startsWith(`${ide}-${eco}-`) && f.endsWith('.png')));
      if (ffmpeg) {
        for (const gif of fs.readdirSync(framesDir)) {
          const file = path.join(outDir, `${gif}.gif`);
          if (writeGif(ffmpeg, path.join(framesDir, gif), file)) written.push(path.basename(file));
        }
      }
    } finally {
      fs.rmSync(framesDir, { recursive: true, force: true });
    }
  }
  return [...new Set(written)].sort();
}

/** Decodes a PNG into { width, height, data } (RGBA). */
function readPng(file) {
  const { PNG } = require('pngjs');
  return PNG.sync.read(fs.readFileSync(file));
}

/** The share of pixels of two PNGs that differ by more than `threshold` in any channel; 1 when their sizes differ. */
function pngDifference(a, b, threshold = THRESHOLD) {
  const x = readPng(a);
  const y = readPng(b);
  if (x.width !== y.width || x.height !== y.height) return 1;
  let differing = 0;
  for (let i = 0; i < x.data.length; i += 4) {
    if (Math.max(Math.abs(x.data[i] - y.data[i]), Math.abs(x.data[i + 1] - y.data[i + 1]), Math.abs(x.data[i + 2] - y.data[i + 2]), Math.abs(x.data[i + 3] - y.data[i + 3])) > threshold) differing++;
  }
  return differing / (x.width * x.height);
}

/**
 * Compares the PNGs in `fresh` with those of the same name in `base`. A PNG is changed when it is new or more than `tolerance`
 * of its pixels differ. With `apply`, the changed PNGs are copied into `base`, with the GIFs of every <ide>-<eco> that has a
 * changed PNG (GIFs are not compared: they come from the same story). A committed PNG of a captured <ide>-<eco> that the new
 * folder lacks is `missing`. Returns { changed, same, missing, gifs }.
 */
function compare(base, fresh, { tolerance = TOLERANCE, threshold = THRESHOLD, apply = false } = {}) {
  const changed = [];
  const same = [];
  const shots = fs.readdirSync(fresh).filter((f) => f.endsWith('.png')).sort();
  if (!shots.length) throw new Error(`No PNGs in ${fresh}.`);
  for (const name of shots) {
    const old = path.join(base, name);
    const diff = fs.existsSync(old) ? pngDifference(old, path.join(fresh, name), threshold) : 1;
    (diff > tolerance ? changed : same).push({ name, diff });
  }
  const prefixOf = (f) => f.split('-').slice(0, 2).join('-');
  const captured = new Set(shots.map(prefixOf));
  const missing = (fs.existsSync(base) ? fs.readdirSync(base) : []).filter((f) => f.endsWith('.png') && captured.has(prefixOf(f)) && !shots.includes(f)).sort();
  const prefixes = new Set(changed.map((c) => prefixOf(c.name)));
  const gifs = fs.readdirSync(fresh).filter((f) => f.endsWith('.gif') && prefixes.has(prefixOf(f)));
  if (apply) {
    fs.mkdirSync(base, { recursive: true });
    for (const name of [...changed.map((c) => c.name), ...gifs]) fs.copyFileSync(path.join(fresh, name), path.join(base, name));
  }
  return { changed, same, missing, gifs };
}

const USAGE = `Usage: pnpm cli media capture <ide> [eco...] [--out <dir>] [--no-gifs]
       pnpm cli media compare <committed dir> <new dir> [--tolerance <share>] [--apply] [--strict]

capture  drives the IDE through the media story on each ecosystem's showcase project (all of them when none is named) and
         writes <ide>-<eco>-<shot>-<light|dark>.png, plus <ide>-<eco>-<gif>.gif when ffmpeg is installed, into docs/media
         (or --out). IDEs: ${Object.keys(IDES).join(', ')}.
compare  lists the PNGs of <new dir> that are new or differ from <committed dir> by more than the tolerance (default ${TOLERANCE}
         of the pixels). --apply copies them, and the GIFs of the same IDE and ecosystem, into <committed dir>. --strict
         exits with 1 when any PNG changed or is missing.`;

async function main(args) {
  const [task, ...rest] = args;
  const flags = new Set(rest.filter((a) => a.startsWith('--')));
  const option = (flag) => {
    const at = rest.indexOf(flag);
    if (at < 0) return undefined;
    if (!rest[at + 1] || rest[at + 1].startsWith('--')) throw new Error(USAGE);
    return rest[at + 1];
  };
  const values = rest.filter((a, i) => !a.startsWith('--') && !['--out', '--tolerance'].includes(rest[i - 1]));
  if (task === 'capture') {
    const [ide, ...ecos] = values;
    if (!ide) throw new Error(USAGE);
    const out = option('--out');
    const files = await capture(ide, ecos, { outDir: out ? path.resolve(out) : mediaDir, gifs: !flags.has('--no-gifs') });
    console.log(`\nWrote ${files.length} files to ${out ? path.resolve(out) : path.relative(root, mediaDir)}:\n${files.map((f) => `  ${f}`).join('\n')}`);
    return 0;
  }
  if (task === 'compare') {
    const [base, fresh] = values;
    if (!base || !fresh) throw new Error(USAGE);
    const tolerance = option('--tolerance');
    const share = tolerance === undefined ? TOLERANCE : Number(tolerance);
    if (!(share >= 0 && share <= 1)) throw new Error(`--tolerance is a share of the pixels from 0 to 1, not "${tolerance}".`);
    const r = compare(path.resolve(base), path.resolve(fresh), { tolerance: share, apply: flags.has('--apply') });
    const pct = (d) => `${(d * 100).toFixed(2)}%`;
    for (const s of r.same) console.log(`  same     ${s.name} (${pct(s.diff)} of pixels differ)`);
    for (const c of r.changed) console.log(`  changed  ${c.name} (${c.diff === 1 ? 'new or resized' : `${pct(c.diff)} of pixels differ`})`);
    for (const name of r.missing) console.log(`  missing  ${name} (committed, but not captured)`);
    if (flags.has('--apply') && r.gifs.length) console.log(`  copied   ${r.gifs.join(', ')}`);
    console.log(`${r.changed.length} of ${r.changed.length + r.same.length} PNGs changed.`);
    return flags.has('--strict') && (r.changed.length || r.missing.length) ? 1 : 0;
  }
  console.log(USAGE);
  return task === '--help' || task === undefined ? 0 : 1;
}

module.exports = { IDES, THEMES, GIF_THEME, capture, compare, pngDifference, writeGif, findFfmpeg, main };
