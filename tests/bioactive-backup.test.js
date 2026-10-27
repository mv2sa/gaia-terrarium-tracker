'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLegacyV1BackupFixture } = require('./helpers/legacy-v1-backup-fixture');
const { readZipEntryBuffer } = require('../lib/archive-helper');
const { buildRestorePreview, fileTargetPath, RestorePreviewError } = require('../lib/restore-preview');
const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { emptyAuthority } = require('../lib/residentless-creation');
const { contextEpoch } = require('../lib/occupancy-authority');
const { bioactiveState } = require('../lib/bioactive');

let root, source, target;
const manifestPath = 'notes/arbitrary/enclosure_baseline.json';
const registry = { default_terrarium: 'arbitrary', terrariums: [{ id: 'arbitrary', name: 'Habitat', has_camera: false, has_sensors: false }] };
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bioactive-backup-')); source = path.join(root, 'source'); target = path.join(root, 'target');
  fs.mkdirSync(path.join(source, 'arbitrary'), { recursive: true }); fs.mkdirSync(target);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
async function archive(baseline) {
  const bytes = Buffer.from(JSON.stringify(baseline, null, 3) + '\n');
  fs.writeFileSync(path.join(source, 'arbitrary', 'enclosure_baseline.json'), bytes);
  fs.writeFileSync(path.join(source, 'arbitrary', 'config.json'), '{"retained":true}');
  const result = await createLegacyV1BackupFixture({ notesDir: source, registry });
  return { buffer: result.buffer, bytes };
}
function engine(overrides = {}) {
  return createRestoreApplyEngine({ fs, path, readZipEntryBuffer, fileTargetPath, RestorePreviewError,
    assertNoSymlinkPathComponents: () => {}, assertNotAuthProtectedPath: () => {},
    writeFileAtomic: (file, bytes) => fs.writeFileSync(file, bytes), getRegistryTerrariums: value => value.terrariums,
    isValidTrendDate: () => false, getLocalDateStr: () => '2026-09-08', ...overrides });
}

test.each([undefined, true, false])('v1 backup preserves bytes and restore preserves Bioactive %p', async flag => {
  const baseline = { ...emptyAuthority('UTC'), soil: { future: { untouched: 1 } }, plants: { ground: ['fern'] } };
  if (flag === undefined) delete baseline.bioactive; else baseline.bioactive = flag;
  baseline.context_epoch = contextEpoch(baseline);
  const { buffer, bytes } = await archive(baseline);
  expect(await readZipEntryBuffer(buffer, manifestPath)).toEqual(bytes);
  expect(fs.readFileSync(path.join(source, 'arbitrary', 'enclosure_baseline.json'))).toEqual(bytes);
  const manifest = JSON.parse((await readZipEntryBuffer(buffer, 'backup-manifest.json')).toString());
  expect(manifest.version).toBe(1);
  const preview = await buildRestorePreview({ buffer, notesDir: target });
  const restore = engine(); const writes = preview.files.filter(file => file.action === 'write');
  const preparedPlan = await restore.preflightRestoreFiles({ buffer, notesDir: target, writes });
  await restore.writeRestoreFiles({ buffer, notesDir: target, writes, preparedPlan, audit: restore.createRestoreAudit(registry.terrariums) });
  const restored = fs.readFileSync(path.join(target, 'arbitrary', 'enclosure_baseline.json'));
  expect(restored).toEqual(bytes);
  expect(bioactiveState(JSON.parse(restored)).effective).toBe(flag !== false);
  const authorityPlan = await engine({ authorityRestoreEnabled: true, generateBaselineMarkdown: () => '# Regenerated\n' })
    .preflightRestoreFiles({ buffer, notesDir: target, writes, incomingTerrariums: registry.terrariums, migrationInstant: '2026-09-08T00:00:00.000Z' });
  const canonical = JSON.parse(authorityPlan.entries[manifestPath].buffer);
  if (flag === undefined) expect(canonical).not.toHaveProperty('bioactive');
  else expect(canonical.bioactive).toBe(flag);
});

test.each([null, 'false', 0, [], {}])('invalid incoming Bioactive %p rejects preview, preflight and write loop before any write', async flag => {
  const { buffer } = await archive({ resident: { id: 'r' }, bioactive: flag });
  await expect(buildRestorePreview({ buffer, notesDir: target })).rejects.toMatchObject({ code: 'BASELINE_BIOACTIVE_INVALID' });
  const restore = engine();
  const writes = [{ path: 'notes/arbitrary/config.json', action: 'write' }, { path: manifestPath, action: 'write' }];
  await expect(restore.preflightRestoreFiles({ buffer, notesDir: target, writes })).rejects.toMatchObject({ code: 'BASELINE_BIOACTIVE_INVALID' });
  await expect(restore.writeRestoreFiles({ buffer, notesDir: target, writes })).rejects.toMatchObject({ code: 'BASELINE_BIOACTIVE_INVALID' });
  expect(fs.readdirSync(target)).toEqual([]);
});

test('Bioactive validation does not reinterpret null legacy JSON; authority preflight still refuses it', async () => {
  const { buffer, bytes } = await archive(null);
  const preview = await buildRestorePreview({ buffer, notesDir: target });
  const writes = preview.files.filter(file => file.action === 'write'); const restore = engine();
  const preparedPlan = await restore.preflightRestoreFiles({ buffer, notesDir: target, writes });
  expect(preparedPlan.entries[manifestPath].buffer).toEqual(bytes);
  await expect(engine({ authorityRestoreEnabled: true }).preflightRestoreFiles({ buffer, notesDir: target, writes }))
    .rejects.toMatchObject({ code: 'BASELINE_MALFORMED' });
  await restore.writeRestoreFiles({ buffer, notesDir: target, writes, preparedPlan, audit: restore.createRestoreAudit([]) });
  expect(fs.readFileSync(path.join(target, 'arbitrary', 'enclosure_baseline.json'))).toEqual(bytes);
});

test('malformed baseline JSON is rejected before writes even without a prepared restore plan', async () => {
  const restore = engine({ readZipEntryBuffer: async () => Buffer.from('not json') });
  const writes = [{ path: 'notes/arbitrary/config.json', action: 'write' }, { path: manifestPath, action: 'write' }];
  await expect(restore.preflightRestoreFiles({ buffer: 'archive', notesDir: target, writes }))
    .rejects.toMatchObject({ code: 'BASELINE_MALFORMED' });
  await expect(restore.writeRestoreFiles({ buffer: 'archive', notesDir: target, writes }))
    .rejects.toMatchObject({ code: 'BASELINE_MALFORMED' });
  expect(fs.readdirSync(target)).toEqual([]);
});
