import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSize, packageSizeInfo } from '../analysis/size';
import type { RegistryInfo, ScanResult } from '../types';

test('formatSize formats bytes, KB, MB, and GB cleanly', () => {
  assert.equal(formatSize(0), '0 B');
  assert.equal(formatSize(512), '512 B');
  assert.equal(formatSize(1024), '1 KB');
  assert.equal(formatSize(1536), '1.5 KB');
  assert.equal(formatSize(145_408), '142 KB');
  assert.equal(formatSize(1_258_291), '1.2 MB');
  assert.equal(formatSize(2 * 1024 * 1024 * 1024), '2 GB');
});

test('packageSizeInfo returns inline and hover text with optional target delta', () => {
  const result: ScanResult = {
    entries: [],
    installed: new Map([
      ['lodash', '4.17.21'],
      ['unknown-size', '1.0.0'],
    ]),
    hits: [],
    info: new Map<string, RegistryInfo>([
      [
        'lodash',
        {
          latest: '4.18.0',
          versions: ['4.17.21', '4.18.0'],
          deprecated: {},
          manifests: {
            '4.17.21': { unpackedSize: 1_400_000 },
            '4.18.0': { unpackedSize: 1_800_000 },
          },
        },
      ],
      [
        'unknown-size',
        {
          latest: '1.0.0',
          versions: ['1.0.0'],
          deprecated: {},
          manifests: { '1.0.0': {} },
        },
      ],
    ]),
    lock: 'none',
    pm: { name: 'npm', installCmd: 'npm install', overrideSection: 'overrides' },
    source: 'osv',
    notes: [],
  };

  assert.deepEqual(packageSizeInfo(result, 'lodash'), {
    bytes: 1_400_000,
    inline: '1.3 MB',
    hover: 'Unpacked size: 1.3 MB',
  });

  assert.deepEqual(packageSizeInfo(result, 'lodash', '4.18.0'), {
    bytes: 1_400_000,
    inline: '1.3 MB',
    hover: 'Unpacked size: 1.3 MB (→ 1.7 MB in 4.18.0)',
  });

  assert.equal(packageSizeInfo(result, 'unknown-size'), undefined);
  assert.equal(packageSizeInfo(result, 'missing'), undefined);
});
