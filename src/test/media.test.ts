// `pnpm cli media ...` (scripts/media.js) without starting an IDE: the showcases it captures, what it refuses, and how it
// compares a capture with the committed images. The mock server's recordings of those showcases are checked in showcase.test.ts.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(__dirname, '../..');
const media = require(path.join(root, 'scripts/media.js'));
const showcases = require(path.join(root, 'scripts/showcases.json'));
const jetbrains = require(path.join(root, 'platforms/jetbrains/scripts/media.js'));

test('media: the fixture of every showcase exists and declares the dependencies the story uses', () => {
  assert.ok(Object.keys(showcases).length > 0);
  for (const s of Object.values<any>(showcases).filter((s) => s.media === 'yes')) {
    const manifest = path.join(root, 'src/test/fixtures/mock', s.fixture, 'project', s.manifest);
    const text = fs.readFileSync(manifest, 'utf8');
    const { declaring, dependencyOf } = require(path.join(root, 'platforms/vscode/scripts/media.js'));
    for (const name of [dependencyOf(s), s.compat]) assert.ok(text.split(/\r?\n/).some((l) => declaring(name).test(l)), `${name} in ${manifest}`);
  }
});

test('media: an unknown IDE is refused before anything is built', async () => {
  await assert.rejects(media.capture('notepad', []), /No media capture for "notepad"\. IDEs: vscode, jetbrains\./);
});

test('media: compare copies only new and changed PNGs, with the GIFs of their IDE and ecosystem', () => {
  const { PNG } = require(require.resolve('pngjs', { paths: [root] }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-guard-media-test-'));
  const base = path.join(dir, 'base');
  const fresh = path.join(dir, 'fresh');
  fs.mkdirSync(base);
  fs.mkdirSync(fresh);
  const png = (file: string, grey: number) => {
    const image = new PNG({ width: 10, height: 10 });
    image.data.fill(grey);
    fs.writeFileSync(file, PNG.sync.write(image));
  };
  try {
    // within the colour threshold, so unchanged
    png(path.join(base, 'vscode-npm-editor-light.png'), 100);
    png(path.join(fresh, 'vscode-npm-editor-light.png'), 110);
    png(path.join(base, 'vscode-npm-hover-light.png'), 100);
    png(path.join(fresh, 'vscode-npm-hover-light.png'), 200);
    png(path.join(fresh, 'vscode-npm-compat-light.png'), 100);
    fs.writeFileSync(path.join(fresh, 'vscode-npm-inline.gif'), 'gif');
    fs.writeFileSync(path.join(fresh, 'vscode-cargo-inline.gif'), 'gif');

    const r = media.compare(base, fresh, { apply: true });

    assert.deepEqual(r.changed.map((c: any) => c.name), ['vscode-npm-compat-light.png', 'vscode-npm-hover-light.png']);
    assert.deepEqual(r.same.map((c: any) => c.name), ['vscode-npm-editor-light.png']);
    assert.deepEqual(r.gifs, ['vscode-npm-inline.gif']);
    assert.ok(fs.existsSync(path.join(base, 'vscode-npm-inline.gif')));
    assert.equal(media.pngDifference(path.join(base, 'vscode-npm-hover-light.png'), path.join(fresh, 'vscode-npm-hover-light.png')), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('media: the JetBrains capturer covers the media showcases of showcases.json', () => {
  assert.deepEqual(media.IDES.jetbrains.ecosystems(), Object.keys(showcases).filter((k) => showcases[k].media === 'yes'));
});

test('media: the JetBrains capture runs only the MediaCapture UI test, with its options as pkgguard.media properties', () => {
  const args: string[] = jetbrains.gradleArgs({ eco: 'npm', themes: ['light', 'dark'], outDir: '/tmp/out', framesDir: '/tmp/frames', gifTheme: 'dark' });
  assert.deepEqual(args.slice(0, 4), ['testUi', '--tests', 'dev.pkgguard.ui.media.MediaCapture', '--no-daemon']);
  assert.deepEqual(args.slice(4).sort(), [
    '-Dpkgguard.media.dependency=lodash',
    '-Dpkgguard.media.eco=npm',
    '-Dpkgguard.media.ecosystem=npm',
    '-Dpkgguard.media.fixture=npm-showcase',
    '-Dpkgguard.media.frames=/tmp/frames',
    '-Dpkgguard.media.gifTheme=dark',
    '-Dpkgguard.media.manifest=package.json',
    '-Dpkgguard.media.out=/tmp/out',
    '-Dpkgguard.media.projectName=acme-storefront',
    '-Dpkgguard.media.themes=light,dark',
  ]);
  // no GIF frames: no frames property
  const noGifs: string[] = jetbrains.gradleArgs({ eco: 'npm', themes: ['light'], outDir: '/tmp/out', gifTheme: 'dark' });
  assert.ok(!noGifs.some((a) => a.startsWith('-Dpkgguard.media.frames=')));
});

test('media: an unknown JetBrains ecosystem is refused before anything is built', async () => {
  await assert.rejects(media.capture('jetbrains', ['cobol']), /No jetbrains showcase for cobol\. Ecosystems: npm, Packagist, /);
});
