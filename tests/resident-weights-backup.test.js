'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createBackupArchive, createBackupArchiveToFile } = require('../lib/backup-export');
const { readZipEntryBuffer } = require('../lib/archive-helper');
const { buildRestorePreview } = require('../lib/restore-preview');
const { createResidentWeightsService } = require('../lib/services/resident-weights');
const { createRestoreLifecycleAdapter } = require('../lib/restore-lifecycle-adapter');

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
afterEach(() => jest.restoreAllMocks());
test('snapshot rechecks roots and care path exclusions and propagates non-absence I/O faults', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weight-backup-safety-')); roots.push(root);
  const notesDir = path.join(root, 'notes'), dir = path.join(notesDir, 'habitat'); fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'care'));
  fs.writeFileSync(path.join(root, 'external'), 'private');
  fs.symlinkSync(path.join(root, 'external'), path.join(dir, 'care/resident-weights.jsonl'));
  fs.symlinkSync(dir, path.join(notesDir, 'alias'));
  const registry = { default_terrarium: 'habitat', terrariums: [{ id: 'habitat' }, { id: 'alias' }] };
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
  fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), '{"generation":1}');
  const result = await createBackupArchive({ notesDir, registry });
  expect(result.manifest.files.filter(f => f.path.includes('care/') || f.path.includes('alias/'))).toEqual([]);
  const lstat = fs.lstatSync;
  let calls = 0;
  const spy = jest.spyOn(fs, 'lstatSync').mockImplementation((file, ...args) => {
    if (file === dir && ++calls === 1) throw Object.assign(new Error('root denied'), { code: 'EACCES' });
    return lstat(file, ...args);
  });
  await expect(createBackupArchive({ notesDir, registry })).rejects.toThrow('root denied'); spy.mockRestore();
  const mkdir = fs.mkdirSync;
  jest.spyOn(fs, 'mkdirSync').mockImplementation((file, options) => {
    const result = mkdir(file, options);
    if (file === path.join(dir, 'enclosure_baseline.json.mutation-lock')) {
      jest.spyOn(fs, 'lstatSync').mockImplementation((target, ...args) => {
        if (target === path.join(dir, 'care/resident-weights.jsonl')) throw Object.assign(new Error('care denied'), { code: 'EACCES' });
        return lstat(target, ...args);
      });
    }
    return result;
  });
  await expect(createBackupArchive({ notesDir, registry })).rejects.toThrow('care denied');
});
test.each(['buffered', 'staged'])('%s snapshots care created after scan under the baseline lock and excludes later appends', async kind => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weight-snapshot-')); roots.push(root);
  const notesDir = path.join(root, 'notes'), dir = path.join(notesDir, 'habitat');
  fs.mkdirSync(dir, { recursive: true });
  const registry = { default_terrarium: 'habitat', terrariums: [{ id: 'habitat' }, { id: 'absent' }] };
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
  fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), '{"generation":1}');
  fs.writeFileSync(path.join(dir, 'enclosure_baseline.txt'), 'generation 1');
  const ledger = path.join(dir, 'care/resident-weights.jsonl'), pref = path.join(dir, 'care/resident-weight-preferences.json');
  const bytes = Buffer.from([10, 32, 13, 10, 255, 10]);
  const mkdir = fs.mkdirSync;
  let created = false;
  jest.spyOn(fs, 'mkdirSync').mockImplementation((file, options) => {
    // Lock acquisition follows the generic file scan. A completed keeper write in
    // this gap must join the same snapshot even though neither care file was scanned.
    if (file === path.join(dir, 'enclosure_baseline.json.mutation-lock') && !created) {
      created = true; mkdir(path.dirname(ledger));
      fs.writeFileSync(ledger, bytes); fs.writeFileSync(pref, '{"unit":"oz"}');
    }
    return mkdir(file, options);
  });
  const rename = fs.renameSync;
  let released = false;
  jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    const result = rename(from, to);
    if (from === path.join(dir, 'enclosure_baseline.json.mutation-lock') && !released) {
      released = true; fs.appendFileSync(ledger, 'later evidence\n');
      fs.writeFileSync(pref, '{"unit":"kg"}'); fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), '{"generation":2}');
    }
    return result;
  });
  const options = { notesDir, registry };
  let archive;
  if (kind === 'buffered') archive = (await createBackupArchive(options)).buffer;
  else {
    const destPath = path.join(root, 'archive.zip');
    await createBackupArchiveToFile({ ...options, destPath, tmpPath: `${destPath}.tmp`, scratchDir: path.join(root, 'scratch') });
    archive = fs.readFileSync(destPath);
  }
  expect(created && released).toBe(true);
  expect(await readZipEntryBuffer(archive, 'notes/habitat/care/resident-weights.jsonl')).toEqual(bytes);
  expect((await readZipEntryBuffer(archive, 'notes/habitat/care/resident-weight-preferences.json')).toString()).toBe('{"unit":"oz"}');
  expect((await readZipEntryBuffer(archive, 'notes/habitat/enclosure_baseline.json')).toString()).toBe('{"generation":1}');
});
test('generic backup retains weight ledger bytes and preference, including prior amendment and unknown malformed data', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weight-backup-')); roots.push(root);
  const notesDir = path.join(root, 'notes'), restored = path.join(root, 'restored');
  fs.mkdirSync(path.join(notesDir, 'habitat/care'), { recursive: true }); fs.mkdirSync(restored);
  const registry = { default_terrarium: 'habitat', terrariums: [{ id: 'habitat', name: 'Habitat', has_camera: false, has_sensors: false }] };
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
  fs.mkdirSync(path.join(notesDir, 'auth')); fs.writeFileSync(path.join(notesDir, 'auth/local-auth.json'), '{"secret":"not-exported"}');
  const p = { terrariumId: 'habitat', notesDir: path.join(notesDir, 'habitat'), baselineJsonFile: path.join(notesDir, 'habitat/enclosure_baseline.json') };
  const authority = { context_epoch: 'a'.repeat(64), residents: [{ id: 'resident' }], periods: [{ resident_id: 'resident', start_at: null, end_at: null }], installation_timezone: 'UTC' };
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify(authority));
  const deps = { fs, path, crypto, now: () => new Date('2026-09-01T00:00:00Z'), loadAuthority: () => authority,
    assertRepairClearLocked: async () => {}, resolveScope: () => p, authorize: () => ({ kind: 'keeper', label: 'Keeper' }),
    restoreBlocked: () => false, installationTimezone: 'UTC' };
  const service = createResidentWeightsService(deps);
  const input = { request: {}, query: { terrarium: 'habitat', resident_id: 'resident' }, body: { operation_id: crypto.randomUUID(),
    context_epoch: authority.context_epoch, source_value: '42.50', source_unit: 'g', measured_date: '2026-08-01' } };
  const ledger = path.join(p.notesDir, 'care/resident-weights.jsonl');
  fs.writeFileSync(ledger, Buffer.from([10, 32, 13, 10, 255, 10]));
  const original = await service.record(input);
  await service.record({ ...input, recordId: original.record.record_id, body: { ...input.body, operation_id: crypto.randomUUID(), source_value: '0.000001', source_unit: 'oz' } });
  await service.preference({ ...input, body: { context_epoch: authority.context_epoch, unit: 'lb' } });
  const history = await service.history(input);
  const adapter = createRestoreLifecycleAdapter({ fs, lifecycleService: { assertRepairClearLocked: async () => {} },
    getTerrariumPaths: () => p, loadRegistry: () => registry, getRegistryTerrariums: value => value.terrariums });
  await adapter.withRestoreLocks({ terrariumIds: ['habitat'], incomingTerrariums: registry.terrariums }, async () => {
    await expect(service.record({ ...input, body: { ...input.body, operation_id: crypto.randomUUID() } })).rejects.toMatchObject({ code: 'WEIGHT_LOCK_BUSY' });
    await expect(service.preference({ ...input, body: { context_epoch: authority.context_epoch, unit: 'kg' } })).rejects.toMatchObject({ code: 'WEIGHT_LOCK_BUSY' });
    await expect(service.target({ ...input, body: { target: { lower: '10', upper: '20', unit: 'g' }, context_epoch: authority.context_epoch } })).rejects.toMatchObject({ code: 'WEIGHT_LOCK_BUSY' });
  });
  await service.target({ ...input, body: { target: { lower: '10', upper: '20', unit: 'g' }, context_epoch: authority.context_epoch } });
  const historyWithTarget = await service.history(input);
  const archive = await createBackupArchive({ notesDir, registry });
  expect(archive.manifest.version).toBe(2);
  expect(archive.manifest.files.some(file => file.path.includes('/auth/'))).toBe(false);
  for (const name of ['resident-weights.jsonl', 'resident-weight-preferences.json']) {
    const source = fs.readFileSync(path.join(p.notesDir, 'care', name));
    expect(await readZipEntryBuffer(archive.buffer, `notes/habitat/care/${name}`)).toEqual(source);
  }
  const preview = await buildRestorePreview({ buffer: archive.buffer, notesDir: restored });
  expect(preview.files.find(row => row.path.endsWith('resident-weights.jsonl')).action).toBe('write');
  // Restore the exact previewed ordinary-file payloads to a disposable destination;
  // full apply/CAS and concurrent snapshot acceptance are separate integration gaps.
  fs.mkdirSync(path.join(restored, 'habitat/care'), { recursive: true });
  for (const name of ['resident-weights.jsonl', 'resident-weight-preferences.json']) {
    fs.writeFileSync(path.join(restored, 'habitat/care', name), await readZipEntryBuffer(archive.buffer, `notes/habitat/care/${name}`));
  }
  const restoredP = { ...p, notesDir: path.join(restored, 'habitat'), baselineJsonFile: path.join(restored, 'habitat/enclosure_baseline.json') };
  const restoredService = createResidentWeightsService({ ...deps, resolveScope: () => restoredP });
  expect(await restoredService.history(input)).toEqual(historyWithTarget);
  const outputPath = path.join(root, 'archive.zip'), scratchDir = path.join(root, 'scratch');
  await createBackupArchiveToFile({ notesDir, registry, destPath: outputPath, tmpPath: `${outputPath}.tmp`, scratchDir });
  expect(await readZipEntryBuffer(fs.readFileSync(outputPath), 'notes/habitat/care/resident-weights.jsonl')).toEqual(fs.readFileSync(ledger));
});
