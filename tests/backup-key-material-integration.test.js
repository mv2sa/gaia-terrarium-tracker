'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createKeyLifecycleModel } = require('../lib/backup-key-lifecycle-model');
const { createBackupArchive, createBackupArchiveToFile } = require('../lib/backup-export');
const { ENCRYPTION_MODE, loadPinnedNativeZip } = require('../lib/backup-encrypted-zip');
const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
const { makeMaterialFixture, uuid } = require('./helpers/backup-key-material-fixtures');

const fixtures = [];
function makeFixture(options) {
  const fixture = makeMaterialFixture(options);
  fixtures.push(fixture);
  return fixture;
}
afterEach(() => {
  jest.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) fixture.close();
});

async function listAndReadArchive(bytes) {
  const zip = loadPinnedNativeZip();
  const reader = new zip.ZipReader(new zip.Uint8ArrayReader(bytes), {
    useWebWorkers: false, strictness: 'strict', checkAuthenticationCode: true
  });
  const entries = new Map();
  try {
    for await (const entry of reader.getEntriesGenerator()) {
      entries.set(entry.filename, Buffer.from(await entry.getData(new zip.Uint8ArrayWriter())));
    }
  } finally { await reader.close(); }
  return entries;
}

function expectedBytes(archiveEntries) {
  const config = archiveEntries.get('notes/habitat/config.json');
  const registry = archiveEntries.get('notes/terrariums.json');
  return config && registry && config.toString('utf8') === '{"temperature":23.5}' &&
    registry.toString('utf8').includes('"habitat"');
}

test('public C07-a lifecycle, candidate publication, and C06 archive round-trip use only generated fixture material', async () => {
  const fixture = makeFixture();
  const habitat = path.join(fixture.notesDir, 'habitat');
  fs.mkdirSync(habitat, { mode: 0o700 });
  fs.writeFileSync(path.join(fixture.notesDir, 'terrariums.json'),
    '{"default_terrarium":"habitat","terrariums":[{"id":"habitat","name":"Habitat","role":"animal","has_camera":false,"has_sensors":false}]}',
    { mode: 0o600, flag: 'wx' });
  const knownConfig = Buffer.from('{"temperature":23.5}');
  fs.writeFileSync(path.join(habitat, 'config.json'), knownConfig, { mode: 0o600, flag: 'wx' });
  const registry = JSON.parse(fs.readFileSync(path.join(fixture.notesDir, 'terrariums.json'), 'utf8'));
  const archives = path.join(fixture.root, 'archives');
  const quarantine = path.join(fixture.root, 'quarantine');
  fs.mkdirSync(archives, { mode: 0o700 });
  fs.mkdirSync(quarantine, { mode: 0o700 });
  fs.chmodSync(archives, 0o700);
  fs.chmodSync(quarantine, 0o700);

  const lifecycle = createKeyLifecycleModel({ assertAuthority: () => true });
  let state = lifecycle.initialState({ modelId: fixture.options.modelId }).state;
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(301) });
  state = lifecycle.transition(state, { type: 'REGISTER_CANDIDATE', expectedRevision: state.revision,
    keyId: identity.keyId, fingerprint: identity.fingerprint }).state;
  const description = await fixture.adapter.describeRecovery({ modelId: identity.modelId,
    purpose: identity.purpose, keyId: identity.keyId, fingerprint: identity.fingerprint,
    keyGeneration: state.keys[0].generation, exportId: uuid(302), exportGeneration: 1,
    descriptorVersion: 1 });
  state = lifecycle.transition(state, { type: 'BEGIN_EXPORT', expectedRevision: state.revision,
    keyId: identity.keyId, exportId: description.exportId, descriptorVersion: description.descriptorVersion,
    descriptorSha256: description.descriptorSha256 }).state;
  const published = await fixture.adapter.publishRecovery(description);
  expect(published).toMatchObject({ published: true, durable: true });
  state = lifecycle.transition(state, { type: 'EXPORT_PUBLISHED', expectedRevision: state.revision,
    binding: published.binding }).state;
  state = lifecycle.transition(state, { type: 'ACK_EXPORT', expectedRevision: state.revision,
    binding: published.binding }).state;
  state = lifecycle.transition(state, { type: 'ACTIVATE_CANDIDATE', expectedRevision: state.revision,
    keyId: identity.keyId }).state;
  expect(state.runtimeEnabled).toBe(false);
  expect(state.keys[0].role).toBe('active');

  const legacy = await createBackupArchive({ notesDir: fixture.notesDir, registry,
    generatedAt: '2026-01-01T00:00:00.000Z' });
  const legacyEntries = await listAndReadArchive(legacy.buffer);
  expect(expectedBytes(legacyEntries)).toBe(true);
  expect([...legacyEntries.keys()].some(name => name.startsWith('notes/auth/'))).toBe(false);
  expect([...legacyEntries.keys()].some(name => name.endsWith('.key') || name.endsWith('.recovery.key'))).toBe(false);
  legacy.buffer.fill(0);

  const selectivePath = path.join(archives, 'selective.zip');
  const selective = await createBackupArchiveToFile({ notesDir: fixture.notesDir, registry,
    generatedAt: '2026-01-01T00:00:00.000Z', tmpPath: `${selectivePath}.tmp`, destPath: selectivePath,
    scratchDir: path.join(archives, 'selective-scratch'),
    selection: { format_version: 2, terrariums: ['habitat'], categories: ['core'] } });
  const selectiveBytes = fs.readFileSync(selectivePath);
  const selectiveEntries = await listAndReadArchive(selectiveBytes);
  selectiveBytes.fill(0);
  expect(selective.manifest.version).toBe(2);
  expect(expectedBytes(selectiveEntries)).toBe(true);
  expect([...selectiveEntries.keys()].some(name => name.startsWith('notes/auth/'))).toBe(false);
  expect([...selectiveEntries.keys()].some(name => name.endsWith('.key') || name.endsWith('.recovery.key'))).toBe(false);
  let protectedMaterialAbsent = false;
  await fixture.adapter.withKeyMaterial(identity, null, material => {
    protectedMaterialAbsent = [...legacyEntries.values(), ...selectiveEntries.values()]
      .every(payload => !payload.includes(material));
  });
  for (const bytes of legacyEntries.values()) bytes.fill(0);
  for (const bytes of selectiveEntries.values()) bytes.fill(0);
  expect(protectedMaterialAbsent).toBe(true);

  const encryptedPath = path.join(archives, 'encrypted.zip');
  let encryptedSize = 0;
  let encryptedSha256 = '';
  let decryptVerified = false;
  await fixture.adapter.withRecoveryMaterial({ exportId: description.exportId, expectedBinding: published.binding }, null,
    async passphraseBytes => {
      const passphrase = passphraseBytes.toString('utf8');
      const encrypted = await createBackupArchiveToFile({ notesDir: fixture.notesDir, registry,
        generatedAt: '2026-01-01T00:00:00.000Z', tmpPath: `${encryptedPath}.tmp`, destPath: encryptedPath,
        scratchDir: path.join(archives, 'encrypted-scratch'),
        encryption: { mode: ENCRYPTION_MODE, passphrase } });
      const ciphertext = fs.readFileSync(encrypted.path);
      encryptedSize = ciphertext.length;
      encryptedSha256 = crypto.createHash('sha256').update(ciphertext).digest('hex');
      const dataset = await openEncryptedRestoreDataset({ archivePath: encrypted.path,
        expectedSha256: encryptedSha256, expectedSize: encryptedSize, passphrase, scratchParent: quarantine });
      try {
        const restoredConfig = await dataset.readEntryBuffer('notes/habitat/config.json');
        const names = dataset.entries.map(entry => entry.name);
        decryptVerified = restoredConfig.equals(knownConfig) && names.includes('notes/terrariums.json') &&
          !names.some(name => name.startsWith('notes/auth/') || name.endsWith('.key') || name.endsWith('.recovery.key'));
        restoredConfig.fill(0);
      } finally { await dataset.close(); }
      ciphertext.fill(0);
    });
  expect(decryptVerified).toBe(true);
  expect(fs.readdirSync(quarantine)).toEqual([]);
  expect(state.runtimeEnabled).toBe(false);
});
