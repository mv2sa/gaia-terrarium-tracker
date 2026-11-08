'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createZipBuffer } = require('../lib/archive-helper');
const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
const { assertRestoreApplyAllowed, validateAuthorityScope, validateSensorAuthorityRestorePreview } = require('../lib/backup-sensor-authority-restore');
const { createEncryptedFixture, readSmallFixture } = require('./helpers/blue-whale-c06b-fixture');

let root, fixture, rows, dataset;
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'c06b-authority-')); fs.chmodSync(root, 0o700);
  fixture = await createEncryptedFixture(root, { authority: true });
  rows = await readSmallFixture(fixture);
  dataset = await openEncryptedRestoreDataset(fixture.options);
});
afterAll(async () => { if (dataset) await dataset.close(); fs.rmSync(root, { recursive: true, force: true }); });
const manifest = () => JSON.parse(JSON.stringify(fixture.result.manifest));
const enabled = { sensorAuthorityArchiveEnabled: true };
const port = { recoveryRoot: '/generated/never-opened/recovery', enabled: true };
async function archive(transform) {
  const changed = transform(rows.map(row => ({ ...row, bytes: Buffer.from(row.bytes) })));
  return (await createZipBuffer(changed.map(row => ({ name: row.name, buffer: row.bytes })))).buffer;
}

test('the verified encrypted source feeds the same dormant preview without SQLite or activation', async () => {
  const preview = await validateSensorAuthorityRestorePreview({ buffer: dataset, manifest: manifest(), options: enabled });
  expect(preview).toMatchObject({ status: 'dormant', historical_sensor_events_count: 0, logical_series_count: 0, activation_action: null });
  expect(() => assertRestoreApplyAllowed(manifest())).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED', status: 400 }));
});

test('non-authority legacy manifests require no new capability', () => {
  for (const value of [undefined, null, {}, { sensor_authority: null }]) expect(() => assertRestoreApplyAllowed(value)).not.toThrow();
});

test.each(['recoveryPort', 'sensorRecoveryPort', 'sensorAuthorityRecovery'])('trusted scope checks accept the existing %s port alias without executing recovery', alias => {
  expect(() => assertRestoreApplyAllowed(manifest(), { ...enabled, [alias]: port })).not.toThrow();
  expect(() => assertRestoreApplyAllowed(manifest(), { ...enabled, [alias]: { enabled: true }, recoveryRoot: port.recoveryRoot,
    confirmationSha256: 'a'.repeat(64), archiveSha256: 'a'.repeat(64) })).not.toThrow();
});

test.each([{}, { recoveryRoot: '/not-a-port' }, { recoveryPort: {} }, { recoveryPort: { recoveryRoot: 7 } },
  { recoveryPort: { recoveryRoot: '' } }, { recoveryPort: { recoveryRoot: '   ' } },
  { recoveryPort: { ...port, enabled: false } }])('missing or non-operational capability fails closed: %#', options => {
  expect(() => assertRestoreApplyAllowed(manifest(), { ...enabled, ...options })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED', status: 400 }));
});

test('disabled capability and mismatched ciphertext confirmation cannot authorize authority apply', () => {
  expect(() => assertRestoreApplyAllowed(manifest(), { recoveryPort: port })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED' }));
  expect(() => assertRestoreApplyAllowed(manifest(), { ...enabled, recoveryPort: port,
    confirmationSha256: 'a'.repeat(64), archiveSha256: 'b'.repeat(64) })).toThrow(expect.objectContaining({ code: 'RESTORE_JOB_HASH_MISMATCH', status: 409 }));
  expect(() => assertRestoreApplyAllowed(manifest(), { ...enabled, recoveryPort: port, confirmationSha256: 'a'.repeat(64) })).not.toThrow();
});

test.each(['absent', 'categories', 'missing-core', 'missing-authority', 'selection', 'terrariums', 'empty', 'length',
  'unknown', 'invalid-id', 'null-summary', 'context', 'context-length', 'context-id'])('authority scope is explicit and complete: %s', mode => {
  const value = manifest();
  if (mode === 'absent') { expect(() => validateAuthorityScope(undefined)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' })); return; }
  if (mode === 'categories') value.selection.categories = 'core';
  if (mode === 'missing-core') value.selection.categories = ['sensor_authority'];
  if (mode === 'missing-authority') value.selection.categories = ['core'];
  if (mode === 'selection') value.selection.terrariums = 'habitat';
  if (mode === 'terrariums') value.terrariums = 'habitat';
  if (mode === 'empty') value.terrariums = [];
  if (mode === 'length') value.selection.terrariums = ['habitat', 'other'];
  if (mode === 'unknown') value.terrariums[0].id = 'unselected';
  if (mode === 'invalid-id') value.terrariums[0].id = 7;
  if (mode === 'null-summary') value.terrariums[0] = null;
  if (mode === 'context') value.sensor_authority.context.terrariums = null;
  if (mode === 'context-length') value.sensor_authority.context.terrariums = [];
  if (mode === 'context-id') value.sensor_authority.context.terrariums = ['different'];
  expect(() => validateAuthorityScope(value)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));
});

test('preview capability defaults off before any archive read', async () => {
  await expect(validateSensorAuthorityRestorePreview({ manifest: manifest() })).rejects.toHaveProperty('code', 'SENSOR_AUTHORITY_RESTORE_DISABLED');
});

test.each(['missing-inner', 'mismatched-inner', 'wrong-payload', 'extra-payload', 'invalid-manifest'])('complete authenticated authority inventory remains mandatory: %s', async mode => {
  const value = manifest();
  if (mode === 'invalid-manifest') value.sensor_authority.tables[0].root = 'invalid-root';
  const buffer = await archive(entries => {
    if (mode === 'missing-inner') return entries.filter(row => row.name !== 'sensor-authority/manifest.json');
    if (mode === 'mismatched-inner') return entries.map(row => row.name === 'sensor-authority/manifest.json' ? { ...row, bytes: Buffer.from('{}\n') } : row);
    if (mode === 'wrong-payload') return entries.map(row => row.name === value.sensor_authority.companion.path ? { ...row, bytes: Buffer.from('wrong independent bytes') } : row);
    if (mode === 'extra-payload') return [...entries, { name: 'sensor-authority/unmanifested.json', bytes: Buffer.from('{}') }];
    return entries.map(row => row.name === 'sensor-authority/manifest.json' ? { ...row, bytes: Buffer.from(JSON.stringify(value.sensor_authority) + '\n') } : row);
  });
  await expect(validateSensorAuthorityRestorePreview({ buffer, manifest: value, options: enabled })).rejects.toHaveProperty('code',
    ['missing-inner', 'mismatched-inner'].includes(mode) ? 'SENSOR_AUTHORITY_MANIFEST_MISMATCH' : 'SENSOR_AUTHORITY_INVALID');
});

test('default DLA dependency selection is test-isolated and cannot open a real database', async () => {
  const actual = jest.requireActual('../lib/sensor-authority-dla');
  const Database = jest.fn(() => { throw new Error('Database access is forbidden in this unit probe.'); });
  const restoreDla = jest.fn(async ({ recoveryId, manifest: inner }) => ({ recoveryId, dlaRoot: inner.dla_root,
    counts: inner.context.physical_counts, replayed: false }));
  let execute;
  jest.doMock('../lib/sensor-authority-dla', () => ({ ...actual, restoreDla }));
  try {
    jest.isolateModules(() => { execute = require('../lib/restore-sensor-authority').executeSensorAuthorityDlaRestore; });
    const buffer = await archive(entries => entries), digest = 'a'.repeat(64);
    const result = await execute({ manifest: manifest(), uploadPath: buffer,
      job: { id: '00000000-0000-4000-8000-000000000091', sha256: digest },
      options: { ...enabled, confirmationSha256: digest, archiveSha256: digest,
        recoveryPort: { recoveryRoot: path.join(root, 'never-opened-recovery'), protectedRoots: { notesDir: fixture.notesDir }, Database } } });
    expect(restoreDla).toHaveBeenCalledTimes(1); expect(Database).not.toHaveBeenCalled();
    expect(result.summary.status).toBe('dormant');
  } finally { jest.dontMock('../lib/sensor-authority-dla'); }
});
