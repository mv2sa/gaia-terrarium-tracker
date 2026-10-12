'use strict';

const { createZipBuffer } = require('../lib/archive-helper');
const { readBackupManifest, assertRestoreManifestPathAllowed } = require('../lib/restore-preview');

test('a malformed direct path-check context cannot authorize an unknown enclosure', () => {
  const manifest = { version: 2, archive_scope: 'selective' };
  expect(() => assertRestoreManifestPathAllowed('notes/unknown/config.json', manifest)).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
});

test('selective manifest dispatch rejects duplicate JSON keys before accepting the archive', async () => {
  const raw = '{"format":"terrarium-tracker-backup","version":2,"archive_scope":"selective","version":2}';
  const archive = await createZipBuffer([{ name: 'backup-manifest.json', content: raw }]);
  await expect(readBackupManifest(archive.buffer)).rejects.toMatchObject({ code: 'UNSUPPORTED_MANIFEST' });
});

test('selective manifest dispatch rejects an incomplete v2 schema rather than using v1 rules', async () => {
  const raw = { format: 'terrarium-tracker-backup', version: 2, archive_scope: 'selective' };
  const archive = await createZipBuffer([{ name: 'backup-manifest.json', content: JSON.stringify(raw) }]);
  await expect(readBackupManifest(archive.buffer)).rejects.toMatchObject({ code: 'UNSUPPORTED_MANIFEST' });
});

test('an unexpected strict-parser exception maps to an unsupported archive without falling through', async () => {
  const archive = await createZipBuffer([{ name: 'backup-manifest.json', content: JSON.stringify({ format: 'terrarium-tracker-backup', version: 2, archive_scope: 'selective' }) }]);
  jest.resetModules();
  jest.doMock('../lib/backup-manifest-v2-validation', () => ({
    ...jest.requireActual('../lib/backup-manifest-v2-validation'),
    parseSelectiveManifestBytes() { throw new RangeError('Synthetic parser capacity failure'); }
  }));
  try {
    const { classifyRestoreManifest } = require('../lib/restore-protected-preview');
    await expect(classifyRestoreManifest(archive.buffer)).resolves.toMatchObject({ kind: 'unsupported', code: 'UNSUPPORTED_MANIFEST' });
  } finally {
    jest.dontMock('../lib/backup-manifest-v2-validation');
    jest.resetModules();
  }
});
