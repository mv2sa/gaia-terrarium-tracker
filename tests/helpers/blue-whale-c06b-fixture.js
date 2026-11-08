'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createBackupArchiveToFile } = require('../../lib/backup-export');
const { loadPinnedNativeZip } = require('../../lib/backup-encrypted-zip');
const { createPreparedAuthorityFixture } = require('./blue-whale-c06a-authority-fixture');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

async function createEncryptedFixture(root, { authority = false, photoBytes = 0, baseline = false } = {}) {
  const notesDir = path.join(root, 'notes'), out = path.join(root, 'export'), scratchParent = path.join(root, 'attempts');
  for (const dir of [notesDir, out, scratchParent]) fs.mkdirSync(dir, { mode: 0o700 });
  fs.mkdirSync(path.join(notesDir, 'habitat'), { mode: 0o700 });
  const registry = { default_terrarium: 'habitat', terrariums: [{ id: 'habitat', name: 'Habitat', role: 'animal', has_camera: false, has_sensors: false }] };
  const known = new Map([
    ['notes/terrariums.json', Buffer.from(JSON.stringify(registry))],
    ['notes/habitat/config.json', Buffer.from('{"temperature":23.5}')]
  ]);
  if (baseline) known.set('notes/habitat/enclosure_baseline.json', Buffer.from(JSON.stringify({ bioactive: false, residents: [] })));
  if (photoBytes) {
    fs.mkdirSync(path.join(notesDir, 'habitat', 'photos'), { mode: 0o700 });
    known.set('notes/habitat/photos/generated.jpg', Buffer.alloc(photoBytes, 0x71));
  }
  for (const [name, bytes] of known) fs.writeFileSync(path.join(root, name), bytes, { mode: 0o600 });
  const passphrase = `  c06b ${crypto.randomBytes(24).toString('base64url')} π  `;
  const prepared = authority ? createPreparedAuthorityFixture(['habitat']) : null;
  const result = await createBackupArchiveToFile({ notesDir, registry, generatedAt: '2026-01-01T00:00:00.000Z',
    tmpPath: path.join(out, 'archive.tmp'), destPath: path.join(out, 'archive.zip'), scratchDir: path.join(out, 'scratch'),
    encryption: { mode: 'aes-256-zip', passphrase },
    ...(authority ? { selection: { terrariums: ['habitat'], categories: ['core', 'sensor_authority'] },
      ports: { sensorAuthorityArchiveEnabled: true, stageSensorAuthorityExport: prepared.stage } } : {}) });
  const archive = fs.readFileSync(result.path);
  return { root, notesDir, registry, known, prepared, result, passphrase, scratchParent,
    options: { archivePath: result.path, expectedSha256: sha256(archive), expectedSize: archive.length,
      passphrase, scratchParent, ...(authority ? { manifestOptions: { sensorAuthorityArchiveEnabled: true } } : {}) } };
}

async function readSmallFixture(fixture) {
  const zip = loadPinnedNativeZip();
  const reader = new zip.ZipReader(new zip.Uint8ArrayReader(fs.readFileSync(fixture.options.archivePath)), {
    password: fixture.passphrase, useWebWorkers: false, checkAuthenticationCode: true });
  const rows = [];
  try {
    for await (const entry of reader.getEntriesGenerator()) rows.push({ name: entry.filename,
      bytes: Buffer.from(await entry.getData(new zip.Uint8ArrayWriter())) });
  } finally { await reader.close(); }
  return rows;
}

async function rewriteSmallFixture(fixture, transform, writerOptions = {}) {
  const rows = transform(await readSmallFixture(fixture));
  const zip = loadPinnedNativeZip();
  const writer = new zip.ZipWriter(new zip.Uint8ArrayWriter(), { password: fixture.passphrase,
    encryptionStrength: 3, zipCrypto: false, useWebWorkers: false, useCompressionStream: true, ...writerOptions });
  for (const row of rows) await writer.add(row.name, new zip.Uint8ArrayReader(row.bytes), row.options || {});
  const bytes = Buffer.from(await writer.close());
  const archivePath = path.join(path.dirname(fixture.options.archivePath), 'modified.zip');
  fs.writeFileSync(archivePath, bytes, { mode: 0o600 });
  return { ...fixture.options, archivePath, expectedSize: bytes.length, expectedSha256: sha256(bytes) };
}

module.exports = { createEncryptedFixture, readSmallFixture, rewriteSmallFixture, sha256 };
