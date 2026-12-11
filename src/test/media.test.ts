// The JetBrains capturer of `pnpm cli media capture` (scripts/media.js, platforms/jetbrains/scripts/media.js): what it hands
// Gradle, without starting an IDE.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(__dirname, '../..');
const media = require(path.join(root, 'scripts/media.js'));
const jetbrains = require(path.join(root, 'platforms/jetbrains/scripts/media.js'));

test('media: JetBrains is a capturer, with an ecosystem per showcase whose fixture exists', () => {
  assert.ok(media.IDES.jetbrains);
  assert.deepEqual(media.IDES.jetbrains.ecosystems(), Object.keys(jetbrains.showcases));
  // one showcase definition for every IDE
  assert.equal(jetbrains.showcases, require(path.join(root, 'scripts/showcases.json')));
  for (const s of Object.values<any>(jetbrains.showcases)) {
    const manifest = path.join(root, 'src/test/fixtures/mock', s.fixture, 'project', s.manifest);
    assert.ok(fs.readFileSync(manifest, 'utf8').includes(`"${s.vulnerable}"`), `${s.vulnerable} in ${manifest}`);
  }
});

test('media: the JetBrains capture runs only the MediaCapture UI test, with its options as pkgguard.media properties', () => {
  const args: string[] = jetbrains.gradleArgs({ eco: 'npm', themes: ['light', 'dark'], outDir: '/tmp/out', framesDir: '/tmp/frames', gifTheme: 'dark' });
  assert.deepEqual(args.slice(0, 4), ['testUi', '--tests', 'dev.pkgguard.ui.media.MediaCapture', '--no-daemon']);
  assert.deepEqual(args.slice(4).sort(), [
    '-Dpkgguard.media.eco=npm',
    '-Dpkgguard.media.fixture=npm-showcase',
    '-Dpkgguard.media.frames=/tmp/frames',
    '-Dpkgguard.media.gifTheme=dark',
    '-Dpkgguard.media.manifest=package.json',
    '-Dpkgguard.media.out=/tmp/out',
    '-Dpkgguard.media.projectName=acme-storefront',
    '-Dpkgguard.media.themes=light,dark',
    '-Dpkgguard.media.vulnerable=lodash',
  ]);
  // no GIF frames: no frames property
  const noGifs: string[] = jetbrains.gradleArgs({ eco: 'npm', themes: ['light'], outDir: '/tmp/out', gifTheme: 'dark' });
  assert.ok(!noGifs.some((a) => a.startsWith('-Dpkgguard.media.frames=')));
});

test('media: an unknown JetBrains ecosystem is refused before anything is built', async () => {
  await assert.rejects(media.capture('jetbrains', ['cobol']), /No jetbrains showcase for cobol\. Ecosystems: npm\./);
});
