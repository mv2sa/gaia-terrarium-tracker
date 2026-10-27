'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createBackupArchive, createBackupArchiveToFile } = require('../lib/backup-export');
const { readZipEntryBuffer } = require('../lib/archive-helper');
const { buildRestorePreview } = require('../lib/restore-preview');
const { createResidentLengthsService } = require('../lib/services/resident-lengths');
const { createRestoreLifecycleAdapter } = require('../lib/restore-lifecycle-adapter');
const {
  careSnapshot,
  validateRestorePreferences,
  validateCareRestorePlan
} = require('../lib/resident-care-backup');

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
afterEach(() => jest.restoreAllMocks());

test('length snapshot rechecks roots and care path exclusions and propagates non-absence I/O faults', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'length-backup-safety-'));
  roots.push(root);
  const notesDir = path.join(root, 'notes');
  const dir = path.join(notesDir, 'habitat');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'care'));
  fs.writeFileSync(path.join(root, 'external'), 'private');
  fs.symlinkSync(path.join(root, 'external'), path.join(dir, 'care/resident-lengths.jsonl'));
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
  await expect(createBackupArchive({ notesDir, registry })).rejects.toThrow('root denied');
  spy.mockRestore();

  const mkdir = fs.mkdirSync;
  jest.spyOn(fs, 'mkdirSync').mockImplementation((file, options) => {
    const res = mkdir(file, options);
    if (file === path.join(dir, 'enclosure_baseline.json.mutation-lock')) {
      jest.spyOn(fs, 'lstatSync').mockImplementation((target, ...args) => {
        if (target === path.join(dir, 'care/resident-lengths.jsonl')) throw Object.assign(new Error('care denied'), { code: 'EACCES' });
        return lstat(target, ...args);
      });
    }
    return res;
  });
  await expect(createBackupArchive({ notesDir, registry })).rejects.toThrow('care denied');
});

test.each(['buffered', 'staged'])('%s snapshots length care created after scan under baseline lock and excludes later appends', async kind => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'length-snapshot-'));
  roots.push(root);
  const notesDir = path.join(root, 'notes');
  const dir = path.join(notesDir, 'habitat');
  fs.mkdirSync(dir, { recursive: true });
  const registry = { default_terrarium: 'habitat', terrariums: [{ id: 'habitat' }, { id: 'absent' }] };
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
  fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), '{"generation":1}');
  fs.writeFileSync(path.join(dir, 'enclosure_baseline.txt'), 'generation 1');
  const ledger = path.join(dir, 'care/resident-lengths.jsonl');
  const pref = path.join(dir, 'care/resident-length-preferences.json');
  const bytes = Buffer.from([10, 32, 13, 10, 255, 10]);

  const mkdir = fs.mkdirSync;
  let created = false;
  jest.spyOn(fs, 'mkdirSync').mockImplementation((file, options) => {
    if (file === path.join(dir, 'enclosure_baseline.json.mutation-lock') && !created) {
      created = true;
      mkdir(path.dirname(ledger), { recursive: true });
      fs.writeFileSync(ledger, bytes);
      fs.writeFileSync(pref, '{"version":1,"residents":{"resident":{"unit":"cm"}}}');
    }
    return mkdir(file, options);
  });

  const rename = fs.renameSync;
  let released = false;
  jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    const res = rename(from, to);
    if (from === path.join(dir, 'enclosure_baseline.json.mutation-lock') && !released) {
      released = true;
      fs.appendFileSync(ledger, 'later length evidence\n');
      fs.writeFileSync(pref, '{"version":1,"residents":{"resident":{"unit":"in"}}}');
      fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), '{"generation":2}');
    }
    return res;
  });

  const options = { notesDir, registry };
  let archive;
  if (kind === 'buffered') {
    archive = (await createBackupArchive(options)).buffer;
  } else {
    const destPath = path.join(root, 'archive.zip');
    await createBackupArchiveToFile({ ...options, destPath, tmpPath: `${destPath}.tmp`, scratchDir: path.join(root, 'scratch') });
    archive = fs.readFileSync(destPath);
  }

  expect(created && released).toBe(true);
  expect(await readZipEntryBuffer(archive, 'notes/habitat/care/resident-lengths.jsonl')).toEqual(bytes);
  expect((await readZipEntryBuffer(archive, 'notes/habitat/care/resident-length-preferences.json')).toString())
    .toBe('{"version":1,"residents":{"resident":{"unit":"cm"}}}');
  expect((await readZipEntryBuffer(archive, 'notes/habitat/enclosure_baseline.json')).toString()).toBe('{"generation":1}');
});

test('generic backup retains length ledger bytes and preference, including amendments and malformed data', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'length-backup-'));
  roots.push(root);
  const notesDir = path.join(root, 'notes');
  const restored = path.join(root, 'restored');
  fs.mkdirSync(path.join(notesDir, 'habitat/care'), { recursive: true });
  fs.mkdirSync(restored);
  const registry = { default_terrarium: 'habitat', terrariums: [{ id: 'habitat', name: 'Habitat', has_camera: false, has_sensors: false }] };
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
  const p = { terrariumId: 'habitat', notesDir: path.join(notesDir, 'habitat'), baselineJsonFile: path.join(notesDir, 'habitat/enclosure_baseline.json') };
  const authority = {
    context_epoch: 'b'.repeat(64),
    residents: [{ id: 'resident' }],
    periods: [{ resident_id: 'resident', start_at: null, end_at: null }],
    installation_timezone: 'UTC'
  };
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify(authority));

  const deps = {
    fs,
    path,
    crypto,
    now: () => new Date('2026-10-02T12:00:00Z'),
    loadAuthority: () => authority,
    assertRepairClearLocked: async () => {},
    resolveScope: () => p,
    authorize: () => ({ kind: 'keeper', label: 'Keeper' }),
    restoreBlocked: () => false,
    installationTimezone: 'UTC'
  };
  const service = createResidentLengthsService(deps);

  const ledger = path.join(p.notesDir, 'care/resident-lengths.jsonl');
  fs.writeFileSync(ledger, Buffer.from([10, 32, 13, 10, 255, 10]));

  const input = {
    request: {},
    query: { terrarium: 'habitat', resident_id: 'resident' },
    body: {
      operation_id: crypto.randomUUID(),
      context_epoch: authority.context_epoch,
      measurement_type: 'svl',
      measurement_label: null,
      source_value: '120.50',
      source_unit: 'mm',
      measured_date: '2026-10-01'
    }
  };

  const original = await service.record(input);
  await service.record({
    ...input,
    recordId: original.record.record_id,
    body: {
      ...input.body,
      operation_id: crypto.randomUUID(),
      measurement_type: 'total',
      measurement_label: null,
      source_value: '220.0',
      source_unit: 'mm'
    }
  });
  await service.preference({ ...input, body: { context_epoch: authority.context_epoch, unit: 'cm' } });
  const history = await service.history({ ...input, query: { ...input.query, series: 'total' } });

  const adapter = createRestoreLifecycleAdapter({
    fs,
    lifecycleService: { assertRepairClearLocked: async () => {} },
    getTerrariumPaths: () => p,
    loadRegistry: () => registry,
    getRegistryTerrariums: value => value.terrariums
  });
  await adapter.withRestoreLocks({ terrariumIds: ['habitat'], incomingTerrariums: registry.terrariums }, async () => {
    await expect(service.record({ ...input, body: { ...input.body, operation_id: crypto.randomUUID() } }))
      .rejects.toMatchObject({ code: 'LENGTH_LOCK_BUSY' });
    await expect(service.preference({ ...input, body: { context_epoch: authority.context_epoch, unit: 'in' } }))
      .rejects.toMatchObject({ code: 'LENGTH_LOCK_BUSY' });
  });

  const archive = await createBackupArchive({ notesDir, registry });
  expect(archive.manifest.version).toBe(2);
  for (const name of ['resident-lengths.jsonl', 'resident-length-preferences.json']) {
    const source = fs.readFileSync(path.join(p.notesDir, 'care', name));
    expect(await readZipEntryBuffer(archive.buffer, `notes/habitat/care/${name}`)).toEqual(source);
  }

  const preview = await buildRestorePreview({ buffer: archive.buffer, notesDir: restored });
  expect(preview.files.find(row => row.path.endsWith('resident-lengths.jsonl')).action).toBe('write');

  fs.mkdirSync(path.join(restored, 'habitat/care'), { recursive: true });
  for (const name of ['resident-lengths.jsonl', 'resident-length-preferences.json']) {
    fs.writeFileSync(path.join(restored, 'habitat/care', name), await readZipEntryBuffer(archive.buffer, `notes/habitat/care/${name}`));
  }
  const restoredP = { ...p, notesDir: path.join(restored, 'habitat'), baselineJsonFile: path.join(restored, 'habitat/enclosure_baseline.json') };
  const restoredService = createResidentLengthsService({ ...deps, resolveScope: () => restoredP });
  expect(await restoredService.history({ ...input, query: { ...input.query, series: 'total' } })).toEqual(history);

  const outputPath = path.join(root, 'archive.zip');
  const scratchDir = path.join(root, 'scratch');
  await createBackupArchiveToFile({ notesDir, registry, destPath: outputPath, tmpPath: `${outputPath}.tmp`, scratchDir });
  expect(await readZipEntryBuffer(fs.readFileSync(outputPath), 'notes/habitat/care/resident-lengths.jsonl')).toEqual(fs.readFileSync(ledger));
});

test('safeCareBytes rejects unsafe path using exact care filename, preserving WEIGHT error prefix in "length-habitat" and LENGTH in "weight-habitat"', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-parity-'));
  roots.push(root);

  // 1. Terrarium containing "length" in its ID with a weight care file
  const lenDir = path.join(root, 'notes', 'length-habitat', 'care');
  fs.mkdirSync(lenDir, { recursive: true });
  const externalFile = path.join(root, 'external-secret');
  fs.writeFileSync(externalFile, 'secret');
  const symlinkWeight = path.join(lenDir, 'resident-weights.jsonl');
  fs.symlinkSync(externalFile, symlinkWeight);

  expect(() => careSnapshot(fs, symlinkWeight)).toThrow(
    expect.objectContaining({ code: 'WEIGHT_PATH_UNSAFE', status: 503 })
  );

  // 2. Terrarium containing "weight" in its ID with a length care file
  const weightDir = path.join(root, 'notes', 'weight-habitat', 'care');
  fs.mkdirSync(weightDir, { recursive: true });
  const symlinkLength = path.join(weightDir, 'resident-lengths.jsonl');
  fs.symlinkSync(externalFile, symlinkLength);

  expect(() => careSnapshot(fs, symlinkLength)).toThrow(
    expect.objectContaining({ code: 'LENGTH_PATH_UNSAFE', status: 503 })
  );
});

test('raw weight preference oversize export snapshot compatibility (>1MiB <=50MiB) snapshots raw bytes and rejects at restore validation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oversize-pref-'));
  roots.push(root);
  const careDir = path.join(root, 'notes', 'habitat', 'care');
  fs.mkdirSync(careDir, { recursive: true });

  const prefPath = path.join(careDir, 'resident-weight-preferences.json');
  // Create 2 MiB valid JSON (> 1 MiB PREFERENCE_LIMIT but <= 50 MiB CARE_READ_LIMIT)
  const padding = 'x'.repeat(2 * 1024 * 1024);
  const oversizeBytes = Buffer.from(JSON.stringify({ version: 1, residents: { resident: { unit: 'g' } }, padding }));
  fs.writeFileSync(prefPath, oversizeBytes);

  // Snapshot must succeed without throwing READ_LIMIT or PREFERENCE_CAPACITY
  const snapshot = careSnapshot(fs, prefPath);
  expect(snapshot.exists).toBe(true);
  expect(snapshot.sha256).toBe(crypto.createHash('sha256').update(oversizeBytes).digest('hex'));

  // Restore validation must reject with 409 RESTORE_WEIGHT_INVALID
  expect(() => validateRestorePreferences(oversizeBytes, 'weight')).toThrow(
    expect.objectContaining({ code: 'RESTORE_WEIGHT_INVALID', status: 409 })
  );
});

test('restore invalid in terrarium with "length" in ID maps kind properly to RESTORE_WEIGHT_INVALID, and "weight" in ID to RESTORE_LENGTH_INVALID', async () => {
  const fileTargetPath = (notesDir, manifestPath) => path.join(notesDir, manifestPath.slice('notes/'.length));

  // Invalid weight file in "length-habitat"
  const filesWeight = [
    { path: 'notes/length-habitat/enclosure_baseline.json' },
    { path: 'notes/length-habitat/care/resident-weights.jsonl' }
  ];
  const readIncomingWeight = name => {
    if (name.endsWith('enclosure_baseline.json')) return Buffer.from('{"residents":[{"id":"r1"}]}');
    return Buffer.from('{"version":2,"type":"resident_weight","corrupt":true}\n');
  };
  await expect(validateCareRestorePlan({
    fs,
    files: filesWeight,
    readIncoming: readIncomingWeight,
    notesDir: '/tmp',
    fileTargetPath
  })).rejects.toMatchObject({ code: 'RESTORE_WEIGHT_INVALID' });

  // Invalid length file in "weight-habitat"
  const filesLength = [
    { path: 'notes/weight-habitat/enclosure_baseline.json' },
    { path: 'notes/weight-habitat/care/resident-lengths.jsonl' }
  ];
  const readIncomingLength = name => {
    if (name.endsWith('enclosure_baseline.json')) return Buffer.from('{"residents":[{"id":"r1"}]}');
    return Buffer.from('{"version":1,"type":"resident_length","corrupt":true}\n');
  };
  await expect(validateCareRestorePlan({
    fs,
    files: filesLength,
    readIncoming: readIncomingLength,
    notesDir: '/tmp',
    fileTargetPath
  })).rejects.toMatchObject({ code: 'RESTORE_LENGTH_INVALID' });
});
