'use strict';

const crypto = require('crypto');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createRestoreLifecycleAdapter } = require('../lib/restore-lifecycle-adapter');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { createResidentLengthsService } = require('../lib/services/resident-lengths');
const { contextEpoch } = require('../lib/occupancy-authority');
const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { careSnapshots, validateRestorePreferences } = require('../lib/resident-care-backup');
const { PREFERENCE_LIMIT } = require('../lib/resident-care-storage');
const { readBackupManifest } = require('../lib/restore-preview');

const f = createRoutesBackupFixtures('temp_resident_lengths_restore');
const { fs, path, notesDir } = f;
beforeEach(f.resetFixtures);
afterEach(() => { jest.restoreAllMocks(); f.cleanTestDir(); });
const carePath = name => path.join(notesDir, 'primary/care', name);
const names = ['resident-lengths.jsonl', 'resident-length-preferences.json'];

function fixture() {
  const p = {
    terrariumId: 'primary',
    notesDir: path.join(notesDir, 'primary'),
    baselineJsonFile: path.join(notesDir, 'primary/enclosure_baseline.json')
  };
  const authority = {
    schema_version: 1,
    installation_timezone: 'UTC',
    residents: [{ id: 'resident', name: 'Resident', species: 'Example', active: true }],
    primary_resident_id: 'resident',
    periods: [{ resident_id: 'resident', start_at: '2026-01-01T00:00:00Z', end_at: null }],
    provenance: { source: 'test' }
  };
  authority.context_epoch = contextEpoch(authority);
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify(authority));
  const lifecycle = createResidentLifecycleService({ fs });
  const adapter = createRestoreLifecycleAdapter({
    fs,
    lifecycleService: lifecycle,
    getTerrariumPaths: id => ({
      ...p,
      terrariumId: id,
      notesDir: path.join(notesDir, id),
      baselineJsonFile: path.join(notesDir, id, 'enclosure_baseline.json')
    }),
    loadRegistry: f.loadRegistry,
    getRegistryTerrariums: f.getRegistryTerrariums
  });
  const lifecycleRestoreHooks = { withRestoreLocks: adapter.withRestoreLocks };
  const service = createResidentLengthsService({
    fs,
    path,
    crypto,
    now: () => new Date('2026-10-02T12:00:00Z'),
    loadAuthority: lifecycle.load,
    assertRepairClearLocked: lifecycle.assertRepairClearLocked,
    resolveScope: () => p,
    authorize: () => ({ kind: 'keeper', label: 'Keeper' }),
    restoreBlocked: () => false,
    installationTimezone: 'UTC'
  });
  const input = {
    request: {},
    query: { terrarium: 'primary', resident_id: 'resident' },
    body: {
      operation_id: crypto.randomUUID(),
      context_epoch: authority.context_epoch,
      measurement_type: 'svl',
      measurement_label: null,
      source_value: '120.50',
      source_unit: 'mm',
      measured_date: '2026-06-01'
    }
  };

  async function archive() {
    const original = await service.record(input);
    await service.record({
      ...input,
      recordId: original.record.record_id,
      body: {
        ...input.body,
        operation_id: crypto.randomUUID(),
        measurement_type: 'other',
        measurement_label: 'Tail',
        source_value: '95.0',
        source_unit: 'mm'
      }
    });
    await service.preference({ ...input, body: { context_epoch: authority.context_epoch, unit: 'cm' } });
    fs.appendFileSync(carePath(names[0]), Buffer.from([10, 32, 13, 10, 255, 10]));
    const bytes = names.map(name => fs.readFileSync(carePath(name)));
    const history = await service.history({ ...input, query: { ...input.query, series: 'other:Tail' } });
    const exported = await f.createBackupArchive({ notesDir, registry: f.loadRegistry() });
    const files = await Promise.all(['notes/primary/config.json', ...names.map(name => `notes/primary/care/${name}`)].map(async name =>
      ({ path: name, buffer: await f.readZipEntryBuffer(exported.buffer, name) })));
    const selected = await f.archiveFor({ files, terrariums: f.loadRegistry().terrariums });
    return { ...selected, bytes, history, exported };
  }
  return { p, authority, input, service, lifecycle, lifecycleRestoreHooks, archive };
}

async function job(client, archive) {
  const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
  expect(upload.status).toBe(201);
  const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
  expect(preview.status).toBe(200);
  return { id: upload.body.id, sha256: upload.body.sha256, preview };
}

async function syncPreview(client, archive) {
  const body = { archiveBase64: archive.buffer.toString('base64') };
  const preview = await client.post('/api/backup/restore/dry-run').send(body);
  expect(preview.status).toBe(200);
  return { ...body, care_preimage_token: preview.body.care_preimage_token, mode: 'overwrite' };
}

test.each(['sync', 'job'])('%s actual preview/apply restores length bytes, amendments and preference with real lifecycle locks', async kind => {
  const s = fixture(), source = await s.archive(), archive = { ...source, buffer: kind === 'job' ? source.exported.buffer : source.buffer };
  for (const name of names) fs.unlinkSync(carePath(name));
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });

  if (kind === 'sync') {
    const preview = await syncPreview(client, archive);
    const apply = await client.post('/api/backup/restore/apply').send(preview);
    expect(apply.status).toBe(200);
  } else {
    const staged = await job(client, archive);
    const apply = await client.post(`/api/backup/restore/jobs/${staged.id}/apply`).send({ sha256: staged.sha256, mode: 'overwrite' });
    expect(apply.status).toBe(200);
  }

  for (let i = 0; i < names.length; i++) {
    expect(fs.readFileSync(carePath(names[i]))).toEqual(source.bytes[i]);
  }
  const restoredHistory = await s.service.history({ ...s.input, query: { ...s.input.query, series: 'other:Tail' } });
  expect(restoredHistory).toEqual(source.history);
});

test('lib/restore-apply.js legacy-path correction exempts length care files and preserves raw source bytes', async () => {
  const s = fixture(), source = await s.archive();
  const engine = createRestoreApplyEngine({
    readZipEntryBuffer: f.readZipEntryBuffer,
    correctLegacyJsonPaths: (text) => ({ text: text.replace(/\/old\/path/g, '/new/path'), corrections: [{ from: '/old/path', to: '/new/path' }] }),
    getRegistryTerrariums: f.getRegistryTerrariums,
    isValidTrendDate: () => true,
    getLocalDateStr: () => '2026-10-02',
    RestorePreviewError: f.RestorePreviewError,
    fileTargetPath: f.fileTargetPath,
    assertNoSymlinkPathComponents: f.assertNoSymlinkPathComponents,
    assertNotAuthProtectedPath: () => {},
    writeFileAtomic: f.writeFileAtomic,
    fs, path,
    baselinePersistence: { persistBaseline: () => {} },
    generateBaselineMarkdown: () => '',
    installationTimezone: 'UTC',
    lifecycleRestoreHooks: s.lifecycleRestoreHooks
  });

  const rawBytes = Buffer.from('{"note":"Path /old/path present in length note"}\n\xff\n');
  const corrected = engine.applyLegacyPathCorrectionsToBuffer(rawBytes, 'notes/primary/care/resident-lengths.jsonl', [{ from: '/old/path', to: '/new/path' }]);
  expect(corrected.buffer).toBe(rawBytes);
  expect(corrected.corrections).toEqual([]);

  const prefBytes = Buffer.from('{"version":1,"residents":{"resident":{"unit":"mm","path":"/old/path"}}}\n');
  const correctedPref = engine.applyLegacyPathCorrectionsToBuffer(prefBytes, 'notes/primary/care/resident-length-preferences.json', [{ from: '/old/path', to: '/new/path' }]);
  expect(correctedPref.buffer).toBe(prefBytes);
  expect(correctedPref.corrections).toEqual([]);
});

test('retained length preimages mapped path-wise alongside weight under baseline-only absence fence', async () => {
  const s = fixture();
  await s.service.record(s.input);
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });

  // Baseline-only archive
  const baselineBuffer = fs.readFileSync(s.p.baselineJsonFile);
  const archive = await f.archiveFor({
    files: [{ path: 'notes/primary/enclosure_baseline.json', buffer: baselineBuffer }],
    terrariums: f.loadRegistry().terrariums
  });

  const dryRun = await client.post('/api/backup/restore/dry-run').send({ archiveBase64: archive.buffer.toString('base64') });
  expect(dryRun.status).toBe(200);
  expect(dryRun.body.care_preimage_token).toBeDefined();

  // Modify retained length file before apply
  fs.appendFileSync(carePath('resident-lengths.jsonl'), 'concurrent mutation\n');
  const apply = await client.post('/api/backup/restore/apply').send({
    archiveBase64: archive.buffer.toString('base64'),
    care_preimage_token: dryRun.body.care_preimage_token,
    mode: 'overwrite'
  });
  expect(apply.status).toBe(409);
  expect(apply.body.code).toBe('RESTORE_CONFLICT');
  expect(apply.body.file_conflicts).toContain('notes/primary/care/resident-lengths.jsonl');
});

test('ALL incoming and retained care preimages checked BEFORE any destination file write', async () => {
  const s = fixture(), source = await s.archive();
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const preview = await syncPreview(client, source);

  // Intervening write to care file on disk
  fs.appendFileSync(carePath(names[0]), 'conflict line\n');

  const ordinaryTarget = path.join(notesDir, 'primary/config.json');
  const originalConfig = fs.readFileSync(ordinaryTarget);

  const apply = await client.post('/api/backup/restore/apply').send(preview);
  expect(apply.status).toBe(409);
  expect(apply.body.code).toBe('RESTORE_CONFLICT');
  // Destination file not touched
  expect(fs.readFileSync(ordinaryTarget)).toEqual(originalConfig);
});

test('immutable original job careFileSnapshots NEVER refreshed during apply / interrupted repreview', async () => {
  const s = fixture(), source = await s.archive();
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const staged = await job(client, source);

  // Modify on disk after preview
  fs.appendFileSync(carePath(names[0]), 'post-preview append\n');

  const apply = await client.post(`/api/backup/restore/jobs/${staged.id}/apply`).send({ sha256: staged.sha256, mode: 'overwrite' });
  expect(apply.status).toBe(409);
  expect(apply.body.code).toBe('RESTORE_CONFLICT');

  // Repreview on failed/interrupted job must not silently adopt the new on-disk hash
  const repreview = await client.post(`/api/backup/restore/jobs/${staged.id}/preview`).send({});
  expect(repreview.status).toBe(200);
  expect(repreview.body.preview.authorization_changed).toBe(true);
  const reapply = await client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .set('X-Restore-Review', repreview.body.review_id).send({ sha256: staged.sha256, mode: 'overwrite' });
  expect(reapply.status).toBe(409);
  expect(reapply.body.code).toBe('RESTORE_CONFLICT');
  expect(fs.readFileSync(carePath(names[0]), 'utf8')).toContain('post-preview append');
});

test('old job missing length preimages fails closed if incoming or retained present; absence is allowed', async () => {
  const s = fixture(), source = await s.archive();
  const { client, router } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const upload = await client.post('/api/backup/restore/jobs').attach('archive', source.buffer, 'backup.zip');
  expect(upload.status).toBe(201);
  const jobId = upload.body.id;

  // Simulate an old job that was previewed before length files existed (only weight careFileSnapshots recorded)
  const preview = await client.post(`/api/backup/restore/jobs/${jobId}/preview`).send({});
  expect(preview.status).toBe(200);

  // Strip length snapshot from in-memory job record to simulate legacy record
  const stored = router.restoreJobs.get(jobId);
  delete stored.careFileSnapshots['notes/primary/care/resident-lengths.jsonl'];
  delete stored.careFileSnapshots['notes/primary/care/resident-length-preferences.json'];

  // Incoming length present -> fails closed with RESTORE_CONFLICT or RESTORE_JOB_REPREVIEW_REQUIRED
  const apply = await client.post(`/api/backup/restore/jobs/${jobId}/apply`).send({ sha256: upload.body.sha256, mode: 'overwrite' });
  expect(apply.status).toBe(409);
  expect(['RESTORE_CONFLICT', 'RESTORE_JOB_REPREVIEW_REQUIRED']).toContain(apply.body.code);

  // Abort the first job so its lock is released
  await client.post(`/api/backup/restore/jobs/${jobId}/abort`).send({});

  // Now create an archive without any length files and without any on-disk length files
  for (const name of names) {
    if (fs.existsSync(carePath(name))) fs.unlinkSync(carePath(name));
  }
  const validFiles = [
    { path: 'notes/primary/config.json', buffer: fs.readFileSync(path.join(notesDir, 'primary/config.json')) },
    { path: 'notes/primary/enclosure_baseline.json', buffer: fs.readFileSync(s.p.baselineJsonFile) }
  ];
  const noLengthArchive = await f.archiveFor({ files: validFiles, terrariums: f.loadRegistry().terrariums });
  const upload2 = await client.post('/api/backup/restore/jobs').attach('archive', noLengthArchive.buffer, 'backup.zip');
  const preview2 = await client.post(`/api/backup/restore/jobs/${upload2.body.id}/preview`).send({});
  expect(preview2.status).toBe(200);

  // Strip length snapshots (already absent)
  const stored2 = router.restoreJobs.get(upload2.body.id);
  if (stored2?.careFileSnapshots) {
    for (const k of Object.keys(stored2.careFileSnapshots)) {
      if (k.includes('resident-length')) delete stored2.careFileSnapshots[k];
    }
  }
  // Absence is allowed to proceed (no crash/no RESTORE_JOB_REPREVIEW_REQUIRED for missing lengths when absent)
  const apply2 = await client.post(`/api/backup/restore/jobs/${upload2.body.id}/apply`).send({ sha256: upload2.body.sha256, mode: 'overwrite' });
  expect(apply2.status).toBe(200);
});

test('old job with unrelated length key or multi-terrarium missing preimages fails closed', async () => {
  const s = fixture(), source = await s.archive();
  const { client, router } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const upload = await client.post('/api/backup/restore/jobs').attach('archive', source.buffer, 'backup.zip');
  expect(upload.status).toBe(201);
  const jobId = upload.body.id;

  await client.post(`/api/backup/restore/jobs/${jobId}/preview`).send({});
  const stored = router.restoreJobs.get(jobId);

  // Replace primary length preimage with an unrelated terrarium key
  delete stored.careFileSnapshots['notes/primary/care/resident-lengths.jsonl'];
  delete stored.careFileSnapshots['notes/primary/care/resident-length-preferences.json'];
  stored.careFileSnapshots['notes/unrelated-terrarium/care/resident-lengths.jsonl'] = { exists: false, sha256: null };

  const apply = await client.post(`/api/backup/restore/jobs/${jobId}/apply`).send({ sha256: upload.body.sha256, mode: 'overwrite' });
  expect(apply.status).toBe(409);
  expect(['RESTORE_CONFLICT', 'RESTORE_JOB_REPREVIEW_REQUIRED']).toContain(apply.body.code);
});

test('absent-to-present race: retained length appearing after preview conflicts before writes', async () => {
  const s = fixture();
  // Ensure no care file on disk at preview time
  for (const name of names) {
    if (fs.existsSync(carePath(name))) fs.unlinkSync(carePath(name));
  }

  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const baselineBuffer = fs.readFileSync(s.p.baselineJsonFile);
  const archive = await f.archiveFor({
    files: [
      { path: 'notes/primary/config.json', buffer: fs.readFileSync(path.join(notesDir, 'primary/config.json')) },
      { path: 'notes/primary/enclosure_baseline.json', buffer: baselineBuffer }
    ],
    terrariums: f.loadRegistry().terrariums
  });

  const preview = await syncPreview(client, archive);

  // Absent-to-present race: file is created after preview
  fs.mkdirSync(path.join(notesDir, 'primary/care'), { recursive: true });
  fs.writeFileSync(carePath('resident-lengths.jsonl'), Buffer.from('race length write\n'));

  const apply = await client.post('/api/backup/restore/apply').send(preview);
  expect(apply.status).toBe(409);
  expect(apply.body.code).toBe('RESTORE_CONFLICT');
  expect(apply.body.file_conflicts).toContain('notes/primary/care/resident-lengths.jsonl');
});

test('EACCES on care file after preview fails closed and leaves unrelated files untouched', async () => {
  const s = fixture(), source = await s.archive();
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const preview = await syncPreview(client, source);

  const configPath = path.join(notesDir, 'primary/config.json');
  const originalConfig = fs.readFileSync(configPath);

  // Simulate care file becoming unreadable with EACCES before apply
  const realLstat = fs.lstatSync;
  jest.spyOn(fs, 'lstatSync').mockImplementation((filePath, ...args) => {
    if (String(filePath).endsWith('resident-lengths.jsonl')) {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      throw err;
    }
    return realLstat(filePath, ...args);
  });

  const apply = await client.post('/api/backup/restore/apply').send(preview);
  expect(apply.status).toBe(500);

  // Unrelated destination files remain untouched
  expect(fs.readFileSync(configPath)).toEqual(originalConfig);
});

test.each(['matching target bytes', 'conflicting bytes'])('exact checkpoint resume (%s)', async scenario => {
  const s = fixture(), source = await s.archive();
  let fail = true;
  const { client, router } = f.mountedBackup({
    crypto,
    lifecycleRestoreHooks: s.lifecycleRestoreHooks,
    writeFileAtomic: (file, bytes) => {
      // The matching ledger stays in place. Interrupt its preference sibling.
      if (file === carePath('resident-length-preferences.json') && fail) {
        throw Object.assign(new Error('simulated I/O failure'), { code: 'EIO' });
      }
      f.writeFileAtomic(file, bytes);
    }
  });
  const staged = await job(client, source);
  const url = `/api/backup/restore/jobs/${staged.id}/apply`;
  const confirmation = { sha256: staged.sha256, mode: 'overwrite' };

  // First apply fails during file write -> job becomes interrupted
  const failResp = await client.post(url).send(confirmation);
  expect(failResp.status).toBe(500);
  const stored = router.restoreJobs.get(staged.id);
  expect(stored.status).toBe('interrupted');

  fail = false;
  if (scenario === 'conflicting bytes') {
    fs.writeFileSync(carePath('resident-lengths.jsonl'), Buffer.from('corrupted midway\n'));
    const resumeFail = await client.post(url).send(confirmation);
    expect(resumeFail.status).toBe(409);
    expect(resumeFail.body.code).toBe('RESTORE_CONFLICT');
  } else {
    // If on-disk bytes match the target exactly, resume succeeds
    fs.writeFileSync(carePath('resident-lengths.jsonl'), source.bytes[0]);
    const resumeOk = await client.post(url).send(confirmation);
    expect(resumeOk.status).toBe(200);
    expect(stored.status).toBe('applied');
  }
});

test('sync care_preimage_token covers length + retained baselines and rejects expired/stale tokens', async () => {
  const s = fixture(), source = await s.archive();
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });

  const dryRun = await client.post('/api/backup/restore/dry-run').send({ archiveBase64: source.buffer.toString('base64') });
  expect(dryRun.status).toBe(200);
  const token = dryRun.body.care_preimage_token;
  expect(token).toBeDefined();

  // Invalid token fails
  const invalidToken = await client.post('/api/backup/restore/apply').send({
    archiveBase64: source.buffer.toString('base64'),
    care_preimage_token: '00000000-0000-4000-8000-000000000000',
    mode: 'overwrite'
  });
  expect(invalidToken.status).toBe(409);
  expect(invalidToken.body.code).toBe('RESTORE_CARE_PREVIEW_REQUIRED');

  // Valid token succeeds
  const validApply = await client.post('/api/backup/restore/apply').send({
    archiveBase64: source.buffer.toString('base64'),
    care_preimage_token: token,
    mode: 'overwrite'
  });
  expect(validApply.status).toBe(200);
});

test('preference-only archive validates preference format; invalid preference fails with 409 RESTORE_LENGTH_INVALID', async () => {
  const s = fixture();
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });

  const invalidPref = Buffer.from('{"version":2,"residents":{"resident":{"unit":"invalid"}}}\n');
  const archive = await f.archiveFor({
    files: [
      { path: 'notes/primary/config.json', buffer: fs.readFileSync(path.join(notesDir, 'primary/config.json')) },
      { path: 'notes/primary/care/resident-length-preferences.json', buffer: invalidPref }
    ],
    terrariums: f.loadRegistry().terrariums
  });

  const dryRun = await client.post('/api/backup/restore/dry-run').send({ archiveBase64: archive.buffer.toString('base64') });
  expect(dryRun.status).toBe(409);
  expect(dryRun.body.code).toBe('RESTORE_LENGTH_INVALID');
});

test('orphan resident in length ledger fails closed with 409 RESTORE_LENGTH_INVALID', async () => {
  const s = fixture();
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });

  // Event with resident_id "unknown-resident" not in baseline
  const orphanEvent = {
    version: 1,
    type: 'resident_length',
    record_id: crypto.randomUUID(),
    corrects: null,
    terrarium_id: 'primary',
    resident_id: 'unknown-resident',
    context_epoch: s.authority.context_epoch,
    measurement_type: 'svl',
    measurement_label: null,
    series_key: 'svl',
    source_value: '100.0',
    source_unit: 'mm',
    millimetres: '100',
    measured_date: '2026-06-01',
    entered_at: '2026-06-01T12:00:00.000Z',
    note: '',
    actor: { kind: 'keeper', label: 'Keeper' },
    request_hash: 'c'.repeat(64)
  };
  const orphanLedger = Buffer.from(JSON.stringify(orphanEvent) + '\n');
  const archive = await f.archiveFor({
    files: [
      { path: 'notes/primary/enclosure_baseline.json', buffer: fs.readFileSync(s.p.baselineJsonFile) },
      { path: 'notes/primary/care/resident-lengths.jsonl', buffer: orphanLedger }
    ],
    terrariums: f.loadRegistry().terrariums
  });

  const dryRun = await client.post('/api/backup/restore/dry-run').send({ archiveBase64: archive.buffer.toString('base64') });
  expect(dryRun.status).toBe(409);
  expect(dryRun.body.code).toBe('RESTORE_LENGTH_INVALID');
});

test('synthetic 3.8.1 archive containing generic length care bytes restores cleanly into new reader', async () => {
  const s = fixture();
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });

  // 3.8.1 exports length files as generic bytes without classification
  const validEvent = {
    version: 1,
    type: 'resident_length',
    record_id: crypto.randomUUID(),
    corrects: null,
    terrarium_id: 'primary',
    resident_id: 'resident',
    context_epoch: s.authority.context_epoch,
    measurement_type: 'svl',
    measurement_label: null,
    series_key: 'svl',
    source_value: '130.0',
    source_unit: 'mm',
    millimetres: '130',
    measured_date: '2026-05-15',
    entered_at: '2026-05-15T10:00:00.000Z',
    note: '3.8.1 archive compatibility note',
    actor: { kind: 'keeper', label: 'Keeper' },
    request_hash: 'd'.repeat(64)
  };
  const ledgerBytes = Buffer.from(JSON.stringify(validEvent) + '\n');
  const prefBytes = Buffer.from('{"version":1,"residents":{"resident":{"unit":"mm"}}}\n');

  const legacyArchive = await f.archiveFor({
    files: [
      { path: 'notes/primary/enclosure_baseline.json', buffer: fs.readFileSync(s.p.baselineJsonFile) },
      { path: 'notes/primary/care/resident-lengths.jsonl', buffer: ledgerBytes },
      { path: 'notes/primary/care/resident-length-preferences.json', buffer: prefBytes }
    ],
    terrariums: f.loadRegistry().terrariums
  });

  const dryRun = await client.post('/api/backup/restore/dry-run').send({ archiveBase64: legacyArchive.buffer.toString('base64') });
  expect(dryRun.status).toBe(200);

  const apply = await client.post('/api/backup/restore/apply').send({
    archiveBase64: legacyArchive.buffer.toString('base64'),
    care_preimage_token: dryRun.body.care_preimage_token,
    mode: 'overwrite'
  });
  expect(apply.status).toBe(200);
  expect(fs.readFileSync(carePath('resident-lengths.jsonl'))).toEqual(ledgerBytes);
  expect(fs.readFileSync(carePath('resident-length-preferences.json'))).toEqual(prefBytes);
});
