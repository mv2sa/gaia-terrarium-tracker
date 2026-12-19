'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PassThrough } = require('node:stream');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
const managedExport = require('../routes/backup/managed-export');
const { createBackupManagedExportStaging } = require('../lib/backup-managed-export-staging');
const { createStrictManagedBackupKeys, mountOwnerBackup, selectionFor } = require('./helpers/backup-managed-owner-test-harness');

const fixtures = createRoutesBackupFixtures('backup_managed_owner_export');
const passphrase = Buffer.from('A'.repeat(43), 'utf8');
const selection = selectionFor(passphrase);

beforeEach(() => fixtures.resetFixtures());
afterEach(() => jest.restoreAllMocks());
afterAll(() => fixtures.cleanTestDir());

test('managed export parser and exact selection helper reject non-record, mixed, and altered metadata', () => {
  expect(managedExport.exactFields({ a: 1 }, ['a'])).toBe(true);
  expect(managedExport.exactFields(null, ['a'])).toBe(false);
  expect(managedExport.exactFields([], ['a'])).toBe(false);
  expect(managedExport.exactFields({ a: 1, b: 2 }, ['a'])).toBe(false);
  expect(managedExport.isManagedSelection(selection)).toBe(true);
  expect(managedExport.isManagedSelection('not-a-record')).toBe(false);
  expect(managedExport.isManagedSelection({ ...selection, extra: true })).toBe(false);
  expect(managedExport.isManagedSelection({ ...selection, mode: 'passphrase' })).toBe(false);
  expect(managedExport.isManagedSelection({ ...selection, keyId: 'not-a-uuid' })).toBe(false);
  expect(managedExport.isManagedSelection({ ...selection, fingerprint: 'bad' })).toBe(false);
  expect(managedExport.isManagedSelection({ ...selection, modelId: 'bad' })).toBe(false);
  expect(managedExport.isManagedSelection({ ...selection, expectedRevision: Number.MAX_SAFE_INTEGER + 1 })).toBe(false);

  for (const body of [undefined, null, [], {}, { format_version: 2 }]) {
    expect(managedExport.parseManagedExportRequest(body)).toMatchObject({ ok: true, encryption: null, selectionBody: body });
  }
  expect(managedExport.parseManagedExportRequest({ encryption: null })).toEqual({ ok: false,
    code: 'BACKUP_ENCRYPTION_SELECTION_INVALID' });
  const parsed = managedExport.parseManagedExportRequest({ format_version: 2, encryption: selection });
  expect(parsed).toMatchObject({ ok: true, selectionBody: { format_version: 2 }, encryption: selection });
  expect(Object.getPrototypeOf(parsed.selectionBody)).toBeNull();
  expect(managedExport.detachedSelectionMatches(selection, { ...selection })).toBe(true);
  expect(managedExport.detachedSelectionMatches({ ...selection, fingerprint: 'f'.repeat(64) }, selection)).toBe(false);
  expect(managedExport.detachedSelectionMatches(selection, null)).toBe(false);
});

test('managed export archive helper validates opaque lease identity, exact bytes, and completion behavior', async () => {
  const expectedPassphrase = passphrase.toString('utf8');
  for (const value of [undefined, 'A'.repeat(43), Buffer.alloc(42, 0x41), Buffer.alloc(43, 0xff), Buffer.from('A'.repeat(42) + '+')]) {
    expect(() => managedExport.exportPassphraseString(value)).toThrow(expect.objectContaining({ code: 'BACKUP_ENCRYPTION_INVALID' }));
  }
  expect(managedExport.exportPassphraseString(passphrase)).toBe(expectedPassphrase);
  await expect(managedExport.createManagedExportArchive({ backupKeys: null, selection, expectedSelection: selection,
    authority: {}, jobId: 'generated-job', createExportArchiveFile: jest.fn(), options: {} }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_MANAGEMENT_UNAVAILABLE');
  await expect(managedExport.createManagedExportArchive({ backupKeys: { withExportMaterial: jest.fn() },
    selection: { ...selection, keyId: '00000000-0000-4000-8000-000000000702' }, expectedSelection: selection,
    authority: {}, jobId: 'generated-job', createExportArchiveFile: jest.fn(), options: {} }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_SELECTION_UNAVAILABLE');
  await expect(managedExport.createManagedExportArchive({ backupKeys: { withExportMaterial: jest.fn() },
    selection, expectedSelection: selection, authority: {}, jobId: 'generated-job',
    createExportArchiveFile: jest.fn(), options: {} }))
    .rejects.toHaveProperty('code', 'BACKUP_EXPORT_COMPLETION_UNCERTAIN');

  const invalidMaterial = { async withExportMaterial(_authority, _selection, _jobId, use) {
    await use(Buffer.from('invalid material'));
  } };
  await expect(managedExport.createManagedExportArchive({ backupKeys: invalidMaterial, authority: {},
    selection, expectedSelection: selection, jobId: 'generated-job', createExportArchiveFile: jest.fn(), options: {},
    publishCompletion: jest.fn() }))
    .rejects.toHaveProperty('code', 'BACKUP_ENCRYPTION_INVALID');

  const authority = Object.freeze({ opaque: Symbol('opaque-authority') });
  const writer = jest.fn(async options => {
    expect(options.encryption).toEqual({ mode: 'aes-256-zip', passphrase: expectedPassphrase });
    return { path: '/generated/archive.zip', sha256: 'a'.repeat(64), size: 12 };
  });
  const service = { async withExportMaterial(token, selected, jobId, use) {
    expect(token).toBe(authority);
    expect(selected).toEqual(selection);
    expect(jobId).toBe('generated-job');
    await use(Buffer.from(passphrase));
    return 'consumer value must not escape';
  } };
  const captured = jest.fn();
  const published = jest.fn();
  const result = await managedExport.createManagedExportArchive({ backupKeys: service, authority, selection,
    expectedSelection: selection, jobId: 'generated-job', createExportArchiveFile: writer, options: { marker: true },
    captureArchive: captured, publishCompletion: published });
  expect(result).toBeUndefined();
  expect(writer).toHaveBeenCalledTimes(1);
  expect(captured).toHaveBeenCalledWith({ path: '/generated/archive.zip', sha256: 'a'.repeat(64), size: 12 });
  expect(published).toHaveBeenCalledWith({ path: '/generated/archive.zip', sha256: 'a'.repeat(64), size: 12 });
  await managedExport.createManagedExportArchive({ backupKeys: service, authority, selection,
    expectedSelection: selection, jobId: 'generated-job', createExportArchiveFile: writer, options: {},
    publishCompletion: published });
  expect(writer).toHaveBeenCalledTimes(2);
  const duplicateConsumer = { async withExportMaterial(_authority, _selection, _jobId, consume) {
    await consume(Buffer.from(passphrase));
    await consume(Buffer.from(passphrase));
  } };
  await expect(managedExport.createManagedExportArchive({ backupKeys: duplicateConsumer, authority, selection,
    expectedSelection: selection, jobId: 'generated-job', createExportArchiveFile: writer, options: {},
    publishCompletion: published })).rejects.toHaveProperty('code', 'BACKUP_ENCRYPTION_FAILED');
});

test('managed selection failure projection is fixed and never forwards service messages', () => {
  expect(managedExport.isBackupKeyAccountingUncertain({ code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' })).toBe(true);
  expect(managedExport.isBackupKeyAccountingUncertain({ code: 'generated-secret' })).toBe(false);
  expect(managedExport.managedSelectionFailure({ code: 'BACKUP_KEY_MANAGEMENT_DISABLED', message: passphrase.toString() }))
    .toMatchObject({ status: 503, body: { code: 'BACKUP_KEY_MANAGEMENT_UNAVAILABLE' } });
  expect(managedExport.managedSelectionFailure({ code: 'C07C_RECOVERY_REQUIRED' }))
    .toMatchObject({ status: 409, body: { code: 'BACKUP_KEY_RECOVERY_REQUIRED' } });
  expect(managedExport.managedSelectionFailure({ code: passphrase.toString(), message: passphrase.toString() }))
    .toMatchObject({ status: 409, body: { code: 'BACKUP_KEY_SELECTION_UNAVAILABLE' } });
});

function createExportDispatchQueue() {
  const pending = [];
  return {
    setImmediateFn(fn) {
      const task = new Promise((resolve, reject) => setImmediate(() => {
        try { Promise.resolve(fn()).then(resolve, reject); }
        catch (error) { reject(error); }
      }));
      pending.push(task);
      return task;
    },
    async settle() { await Promise.all(pending); }
  };
}

function createManualExportDispatchQueue() {
  const pending = [];
  return {
    setImmediateFn(fn) { pending.push(fn); },
    async settle() { await Promise.all(pending.splice(0).map(fn => Promise.resolve().then(fn))); }
  };
}

function exportRequest(client, encryption = selection, extra = {}) {
  return client.post('/api/backup/export/jobs')
    .set('x-c07-test-owner', 'owner')
    .send({ format_version: 2, terrariums: ['primary'], categories: ['core'], ...extra, encryption });
}

function testRuntimeLifecycle() {
  return {
    run(_name, fn) { return Promise.resolve().then(fn); },
    defer(_name, schedule, fn) { return schedule(fn); },
    registerProducer() {},
    registerCancellation() {},
    registerResource() {},
    isAccepting() { return true; }
  };
}

test('managed selection is parsed before the selective parser and rejects malformed, mixed, and unavailable requests before queueing', async () => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys: keys.service });
  const malformed = [
    { ...selection, extra: true },
    { ...selection, mode: 'passphrase' },
    { ...selection, expectedRevision: -1 },
    { ...selection, fingerprint: 'bad' }
  ];
  for (const encryption of malformed) {
    const response = await exportRequest(client, encryption);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('BACKUP_ENCRYPTION_SELECTION_INVALID');
  }
  const mixed = await exportRequest(client, selection, { passphrase: 'not-an-export-option' });
  expect(mixed.status).toBe(400);
  expect(mixed.body.code).toBe('BACKUP_SELECTION_UNKNOWN_FIELD');
  expect(keys.state.calls.selectExport).toHaveLength(0);
  expect(keys.state.calls.withExportMaterial).toHaveLength(0);
  expect(router.backupExportJobs.size).toBe(0);

  const noService = mountOwnerBackup(fixtures);
  const unavailable = await exportRequest(noService.client);
  expect(unavailable.status).toBe(503);
  expect(unavailable.body.code).toBe('BACKUP_KEY_MANAGEMENT_UNAVAILABLE');
  expect(noService.router.backupExportJobs.size).toBe(0);
});

test('authenticated managed export sends the exact 43-byte material to C06 inside the lease and serializes only public selection metadata', async () => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  const writer = jest.fn(async options => {
    expect(keys.state.leaseActive).toBe(true);
    expect(options.encryption).toEqual({ mode: 'aes-256-zip', passphrase: passphrase.toString('utf8') });
    return createBackupArchiveToFile(options);
  });
  const dispatch = createExportDispatchQueue();
  const { client, router, deps } = mountOwnerBackup(fixtures, {
    backupKeys: keys.service,
    createBackupArchiveToFile: writer,
    setImmediateFn: dispatch.setImmediateFn
  });
  const accepted = await exportRequest(client);
  expect(accepted.status).toBe(202);
  expect(['queued', 'running']).toContain(accepted.body.status);
  expect(accepted.body.encryption).toEqual(selection);
  await dispatch.settle();
  const job = router.backupExportJobs.get(accepted.body.job_id);
  expect(job).toBeDefined();
  expect(job.status).toBe('ready');
  expect(job.exportArtifactEvidence).toMatchObject({ jobId: job.id, archiveScope: 'selective',
    archiveVersion: 2, kind: 'managed', sha256: job.sha256, bytes: job.bytes.archive });
  expect(router.backupExportArtifacts.managedExportStaging).toBe(router.managedExportStaging);
  expect(JSON.stringify(job.exportArtifactEvidence)).not.toContain(router.backupExportStagingDir);
  expect(keys.state.calls.selectExport).toHaveLength(1);
  expect(keys.state.calls.withExportMaterial).toEqual([{ selection, jobId: job.id }]);
  expect(writer).toHaveBeenCalledTimes(1);
  expect(keys.state.leaseActive).toBe(false);
  expect(job.encryption).toEqual(selection);
  expect(Object.hasOwn(job, 'authority')).toBe(false);

  const status = await client.get(`/api/backup/export/jobs/${job.id}`);
  expect(status.status).toBe(200);
  expect(status.body.sha256).toBe(job.sha256);
  expect(status.body).not.toHaveProperty('path');
  expect(status.body.encryption).toEqual(selection);
  expect(JSON.stringify(status.body)).not.toContain(passphrase.toString('utf8'));
  expect(JSON.stringify(deps.logger.error.mock.calls)).not.toContain(passphrase.toString('utf8'));

  const quarantine = path.join(fixtures.testDir, 'managed-export-quarantine');
  fixtures.fs.mkdirSync(quarantine, { mode: 0o700 });
  const dataset = await openEncryptedRestoreDataset({ archivePath: job.path, expectedSha256: job.sha256,
    expectedSize: job.bytes.archive, passphrase: passphrase.toString('utf8'), scratchParent: quarantine });
  try {
    const config = await dataset.readEntryBuffer('notes/primary/config.json');
    expect(config).toEqual(Buffer.from('{"ok":true}', 'utf8'));
    expect(dataset.entries.some(entry => entry.name.startsWith('notes/auth/'))).toBe(false);
    config.fill(0);
  } finally { await dataset.close(); }
  expect(fixtures.fs.readdirSync(quarantine)).toEqual([]);
  expect(fixtures.fs.readFileSync(path.join(fixtures.notesDir, 'primary', 'config.json'), 'utf8')).toBe('{"ok":true}');
}, 15000);

test('held HTTP download stream owns its managed archive until close even without runtimeLifecycle', async () => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  const dispatch = createExportDispatchQueue();
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys: keys.service,
    setImmediateFn: dispatch.setImmediateFn, createBackupArchiveToFile });
  const queued = await exportRequest(client);
  expect(queued.status).toBe(202);
  await dispatch.settle();
  const job = router.backupExportJobs.get(queued.body.job_id);
  expect(job.status).toBe('ready');
  const archivePath = job.path;
  const receiptPath = router.managedExportStaging.filePaths(job.id).receiptPath;
  const archive = fs.readFileSync(archivePath);
  const stream = new PassThrough();
  let releaseCreated;
  const created = new Promise(resolve => { releaseCreated = resolve; });
  jest.spyOn(fs, 'createReadStream').mockImplementation(file => {
    expect(file).toBe(archivePath);
    releaseCreated();
    return stream;
  });
  const download = client.get(`/api/backup/export/jobs/${job.id}/download`).buffer(true)
    .parse((response, callback) => {
      const chunks = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => callback(null, Buffer.concat(chunks)));
    });
  const downloadPromise = download.then(response => response);
  await created;
  expect(job.downloadStream).toBe(stream);
  router.cleanupBackupExportJobs(Infinity);
  expect(router.backupExportJobs.get(job.id)).toBe(job);
  expect(fs.existsSync(archivePath)).toBe(true);
  expect(fs.existsSync(receiptPath)).toBe(true);
  const closed = new Promise(resolve => stream.once('close', resolve));
  stream.end(archive);
  const response = await downloadPromise;
  await closed;
  expect(response.status).toBe(200);
  expect(response.body).toEqual(archive);
  expect(job.downloadStream).toBeUndefined();
  router.cleanupBackupExportJobs(Infinity);
  expect(router.backupExportJobs.has(job.id)).toBe(false);
  expect(fs.existsSync(archivePath)).toBe(false);
  expect(fs.existsSync(receiptPath)).toBe(false);
  archive.fill(0);
}, 20000);

test.each(['cleanup returned false', 'cleanup threw'])('failed managed TTL cleanup preserves route evidence when %s', async mode => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  const dispatch = createExportDispatchQueue();
  let staging;
  const stagingFactory = options => {
    staging = createBackupManagedExportStaging(options);
    return { ...staging, cleanupJob() {
      if (mode === 'cleanup threw') throw new Error('generated cleanup I/O fault');
      return false;
    } };
  };
  const { client, router, deps } = mountOwnerBackup(fixtures, { backupKeys: keys.service,
    managedExportStagingFactory: stagingFactory, setImmediateFn: dispatch.setImmediateFn, createBackupArchiveToFile });
  const accepted = await exportRequest(client);
  await dispatch.settle();
  const job = router.backupExportJobs.get(accepted.body.job_id);
  const archivePath = job.path;
  const receiptPath = router.managedExportStaging.filePaths(job.id).receiptPath;
  expect(job.status).toBe('ready');
  router.cleanupBackupExportJobs(Infinity);
  expect(job).toMatchObject({ status: 'failed', phase: 'failed', preserveArtifactEvidence: true,
    error: { code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' } });
  expect(router.backupExportJobs.get(job.id)).toBe(job);
  expect(job.path).toBe(archivePath);
  expect(fs.existsSync(archivePath)).toBe(true);
  expect(fs.existsSync(receiptPath)).toBe(true);
  const cleanupLogged = deps.logger.error.mock.calls.map(call => call[0])
    .includes('[backup/export/jobs] Managed archive cleanup remains uncertain.');
  expect(cleanupLogged).toBe(mode === 'cleanup threw');
  expect(staging.state().settledJobs).toBe(1);
}, 15000);

test('managed reserve uncertainty after selection never queues or invokes the archive producer', async () => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  const writer = jest.fn(createBackupArchiveToFile);
  const stagingFactory = options => {
    const staging = createBackupManagedExportStaging(options);
    return { ...staging, reserve() { throw new Error('generated reservation uncertainty'); } };
  };
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys: keys.service,
    managedExportStagingFactory: stagingFactory, createBackupArchiveToFile: writer });
  const response = await exportRequest(client);
  expect(response.status).toBe(503);
  expect(response.body.code).toBe('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  expect(router.backupExportJobs.size).toBe(0);
  expect(keys.state.calls.selectExport).toHaveLength(1);
  expect(keys.state.calls.withExportMaterial).toHaveLength(0);
  expect(writer).not.toHaveBeenCalled();
});

test.each(['scope', 'enclosures', 'categories'])('a managed manifest mismatch (%s) preserves evidence and fences the next export', async kind => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  const dispatch = createExportDispatchQueue();
  const writer = jest.fn(async options => {
    const result = await createBackupArchiveToFile(options);
    const manifest = { ...result.manifest, selection: { ...result.manifest.selection } };
    if (kind === 'scope') manifest.archive_scope = 'keeper_continuity';
    if (kind === 'enclosures') manifest.selection.terrariums = ['camera-off'];
    if (kind === 'categories') manifest.selection.categories = ['core', 'uploads'];
    return { ...result, manifest };
  });
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys: keys.service,
    createBackupArchiveToFile: writer, setImmediateFn: dispatch.setImmediateFn });
  const queued = await exportRequest(client);
  expect(queued.status).toBe(202);
  await dispatch.settle();
  const id = queued.body.job_id;
  const job = router.backupExportJobs.get(id);
  const { archivePath, receiptPath } = router.managedExportStaging.filePaths(id);
  expect(job).toMatchObject({ status: 'failed', preserveArtifactEvidence: true, path: archivePath });
  expect(job.exportArtifactEvidence).toBeUndefined();
  expect(router.managedExportStaging.state()).toMatchObject({ blocked: true, activeJobs: 0, settledJobs: 0 });
  expect(fs.existsSync(archivePath)).toBe(true);
  expect(fs.existsSync(receiptPath)).toBe(false);
  const download = await client.get(`/api/backup/export/jobs/${id}/download`).set('x-c07-test-owner', 'owner');
  expect(download.status).toBe(409);
  expect(download.body).toMatchObject({ code: 'BACKUP_EXPORT_JOB_NOT_READY', job: { status: 'failed' } });
  const second = await exportRequest(client);
  expect(second.status).toBe(503);
  expect(second.body.code).toBe('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  expect(writer).toHaveBeenCalledTimes(1);
  expect(keys.state.calls.withExportMaterial).toHaveLength(1);
  expect(keys.state.leaseActive).toBe(false);
  expect(fs.existsSync(archivePath)).toBe(true);
}, 15000);

test('managed archive evidence is preserved when a producer reports unsettled output cleanup', async () => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  const dispatch = createExportDispatchQueue();
  let archivePath;
  const writer = jest.fn(async ({ destPath }) => {
    archivePath = destPath;
    fs.writeFileSync(destPath, 'generated unfinished encrypted output', { flag: 'wx', mode: 0o600 });
    throw Object.assign(new Error('generated cleanup uncertainty'), { resourceUnsettled: true });
  });
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys: keys.service,
    createBackupArchiveToFile: writer, setImmediateFn: dispatch.setImmediateFn });
  const response = await exportRequest(client);
  await dispatch.settle();
  const job = router.backupExportJobs.get(response.body.job_id);
  expect(job).toMatchObject({ status: 'failed', preserveArtifactEvidence: true,
    error: { code: 'BACKUP_EXPORT_FAILED' } });
  expect(job.path).toBe(archivePath);
  expect(fs.readFileSync(archivePath, 'utf8')).toBe('generated unfinished encrypted output');
  expect(router.managedExportStaging.state().blocked).toBe(true);
  expect(writer).toHaveBeenCalledTimes(1);
}, 15000);

test('managed download admission failure withholds an otherwise ready archive', async () => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  const dispatch = createExportDispatchQueue();
  const stagingFactory = options => {
    const staging = createBackupManagedExportStaging(options);
    return { ...staging, acquireDownload() { throw new Error('generated receipt verification failure'); } };
  };
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys: keys.service,
    managedExportStagingFactory: stagingFactory, setImmediateFn: dispatch.setImmediateFn, createBackupArchiveToFile });
  const accepted = await exportRequest(client);
  await dispatch.settle();
  const job = router.backupExportJobs.get(accepted.body.job_id);
  const response = await client.get(`/api/backup/export/jobs/${job.id}/download`);
  expect(response.status).toBe(503);
  expect(response.body.code).toBe('BACKUP_EXPORT_COMPLETION_UNCERTAIN');
  expect(job.status).toBe('ready');
  expect(fs.existsSync(job.path)).toBe(true);
  expect(keys.state.calls.withExportMaterial).toHaveLength(1);
});

test('managed read-stream creation failure releases the real download hold without deleting evidence', async () => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  const dispatch = createExportDispatchQueue();
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys: keys.service,
    runtimeLifecycle: testRuntimeLifecycle(), setImmediateFn: dispatch.setImmediateFn,
    setIntervalFn: () => ({ unref() {} }), createBackupArchiveToFile });
  const accepted = await exportRequest(client);
  await dispatch.settle();
  const job = router.backupExportJobs.get(accepted.body.job_id);
  const archivePath = job.path;
  jest.spyOn(fs, 'createReadStream').mockImplementation(() => { throw new Error('generated open failure'); });
  const response = await client.get(`/api/backup/export/jobs/${job.id}/download`);
  expect(response.status).toBe(500);
  expect(job.downloadStream).toBeUndefined();
  expect(router.managedExportStaging.state().downloadHolds).toBe(0);
  expect(fs.existsSync(archivePath)).toBe(true);
}, 15000);

test('plain read-stream creation failure does not acquire or release a managed lease', async () => {
  const dispatch = createExportDispatchQueue();
  const writer = jest.fn(async options => {
    const bytes = Buffer.from('generated plain archive bytes');
    fs.writeFileSync(options.destPath, bytes, { flag: 'wx', mode: 0o600 });
    const archive = { path: options.destPath, sha256: 'c'.repeat(64), size: bytes.length,
      manifest: { version: 2, archive_scope: 'selective', selection: options.selectionPlan } };
    bytes.fill(0);
    return archive;
  });
  const { client, router } = mountOwnerBackup(fixtures, { runtimeLifecycle: testRuntimeLifecycle(),
    setImmediateFn: dispatch.setImmediateFn, setIntervalFn: () => ({ unref() {} }),
    createBackupArchiveToFile: writer });
  const accepted = await client.post('/api/backup/export/jobs').send({
    format_version: 2, terrariums: ['primary'], categories: ['core']
  });
  await dispatch.settle();
  const job = router.backupExportJobs.get(accepted.body.job_id);
  const archivePath = job.path;
  jest.spyOn(fs, 'createReadStream').mockImplementation(() => { throw new Error('generated plain open failure'); });
  const response = await client.get(`/api/backup/export/jobs/${job.id}/download`);
  expect(response.status).toBe(500);
  expect(job.status).toBe('downloaded');
  expect(job.downloadStream).toBeUndefined();
  expect(router.managedExportStaging.state().downloadHolds).toBe(0);
  expect(fs.existsSync(archivePath)).toBe(true);
  expect(writer).toHaveBeenCalledTimes(1);
}, 15000);

test('a stream pipe exception waits for close before releasing its managed download hold', async () => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  const dispatch = createExportDispatchQueue();
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys: keys.service,
    runtimeLifecycle: testRuntimeLifecycle(), setImmediateFn: dispatch.setImmediateFn,
    setIntervalFn: () => ({ unref() {} }), createBackupArchiveToFile });
  const accepted = await exportRequest(client);
  await dispatch.settle();
  const job = router.backupExportJobs.get(accepted.body.job_id);
  const archivePath = job.path;
  const stream = new PassThrough();
  jest.spyOn(stream, 'pipe').mockImplementation(() => { throw new Error('generated pipe failure'); });
  jest.spyOn(fs, 'createReadStream').mockReturnValue(stream);
  const response = await client.get(`/api/backup/export/jobs/${job.id}/download`);
  expect(response.status).toBe(500);
  expect(stream.destroyed).toBe(true);
  expect(job.downloadStream).toBeUndefined();
  expect(router.managedExportStaging.state().downloadHolds).toBe(0);
  expect(fs.existsSync(archivePath)).toBe(true);
}, 15000);

test('unauthenticated and stale active-key selections cannot queue or fall back to plaintext', async () => {
  const unauthorizedKeys = createStrictManagedBackupKeys({ selection, passphrase });
  const unauthorized = mountOwnerBackup(fixtures, { backupKeys: unauthorizedKeys.service });
  const denied = await unauthorized.client.post('/api/backup/export/jobs').send({ encryption: selection });
  expect(denied.status).toBe(409);
  expect(denied.body.code).toBe('BACKUP_KEY_SELECTION_UNAVAILABLE');
  expect(unauthorized.router.backupExportJobs.size).toBe(0);

  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  let dispatch;
  const writer = jest.fn(createBackupArchiveToFile);
  const { client, router } = mountOwnerBackup(fixtures, {
    backupKeys: keys.service,
    createBackupArchiveToFile: writer,
    setImmediateFn: fn => { dispatch = fn; }
  });
  const accepted = await exportRequest(client);
  expect(accepted.status).toBe(202);
  expect(typeof dispatch).toBe('function');
  keys.state.revision += 1;
  keys.state.active = false;
  await dispatch();
  const job = router.backupExportJobs.get(accepted.body.job_id);
  expect(job.status).toBe('failed');
  expect(job.error.code).toBe('BACKUP_EXPORT_FAILED');
  expect(job.path).toBeNull();
  expect(writer).not.toHaveBeenCalled();
  expect(fixtures.fs.existsSync(path.join(router.backupExportStagingDir, `managed-export-${job.id}.zip`))).toBe(false);
});

test('malformed public selection results and lifecycle selection failures do not become job authority', async () => {
  const malformedPorts = [
    { async selectExport() { return null; } },
    { async selectExport() { return []; } },
    { async selectExport() { return { authority: null, selection }; } },
    { async selectExport() { return { authority: Object.freeze({ opaque: true }), selection: { ...selection,
      keyId: '00000000-0000-4000-8000-000000000702' } }; } }
  ];
  for (const backupKeys of malformedPorts) {
    const mounted = mountOwnerBackup(fixtures, { backupKeys });
    const rejected = await exportRequest(mounted.client);
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('BACKUP_KEY_SELECTION_UNAVAILABLE');
    expect(mounted.router.backupExportJobs.size).toBe(0);
  }
  const recoveryRequired = { async selectExport() { throw Object.assign(new Error('opaque'), { code: 'C07C_RECOVERY_REQUIRED' }); } };
  const mounted = mountOwnerBackup(fixtures, { backupKeys: recoveryRequired });
  const recovery = await exportRequest(mounted.client);
  expect(recovery.status).toBe(409);
  expect(recovery.body.code).toBe('BACKUP_KEY_RECOVERY_REQUIRED');
  expect(mounted.router.backupExportJobs.size).toBe(0);
});

test('a material provider that settles without invoking its consumer cannot create a ready or plaintext job', async () => {
  const authority = Object.freeze({ opaque: Symbol('opaque') });
  let dispatch;
  const backupKeys = {
    async selectExport(_req, selected) { return { authority, selection: { ...selected } }; },
    async withExportMaterial(token) { expect(token).toBe(authority); }
  };
  const writer = jest.fn(createBackupArchiveToFile);
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys, createBackupArchiveToFile: writer,
    setImmediateFn: fn => { dispatch = fn; } });
  const queued = await exportRequest(client);
  expect(queued.status).toBe(202);
  await dispatch();
  const job = router.backupExportJobs.get(queued.body.job_id);
  expect(job.status).toBe('failed');
  expect(job.error.code).toBe('BACKUP_EXPORT_FAILED');
  expect(writer).not.toHaveBeenCalled();
  expect(job.path).toBeNull();
});

test.each([
  { name: 'disk-full', error: Object.assign(new Error('generated disk full'), { code: 'ENOSPC' }),
    code: 'BACKUP_EXPORT_DISK_FULL' },
  { name: 'valid registry pointer', error: Object.assign(new Error('generated registry value'), {
    code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer: '/terrariums/0/metrics~1max' }),
  expected: { code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer: '/terrariums/0/metrics~1max' } },
  { name: 'empty registry pointer', error: Object.assign(new Error('generated registry value'), {
    code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer: '' }),
  expected: { code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer: '' } },
  { name: 'invalid registry pointer', error: Object.assign(new Error('generated registry value'), {
    code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer: '../generated-private-value' }),
  expected: { code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE' } },
  { name: 'oversized registry pointer', error: Object.assign(new Error('generated registry value'), {
    code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer: `/${'x'.repeat(512)}` }),
  expected: { code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE' } },
  { name: 'non-string registry pointer', error: Object.assign(new Error('generated registry value'), {
    code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer: 42 }),
  expected: { code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE' } },
  { name: 'limit details from cause', error: Object.assign(new Error('generated limit failure'), {
    cause: Object.assign(new Error('wrapped limit'), { code: 'BACKUP_V2_LIMIT_EXCEEDED', limit: 'archive_size',
      details: { total_bytes: 10, archive_bytes: 12, category_totals: { core: 10 }, terrarium_totals: { primary: 10 } } })
  }), expected: { code: 'BACKUP_V2_LIMIT_EXCEEDED', limit: 'archive_size', details: {
    total_bytes: 10, archive_bytes: 12, category_totals: { core: 10 }, terrarium_totals: { primary: 10 }
  } } }
])('plain selective export failure remains safely classified: $name', async ({ error, expected, code }) => {
  const dispatch = createExportDispatchQueue();
  const writer = jest.fn(async () => { throw error; });
  const { client, router } = mountOwnerBackup(fixtures, { createBackupArchiveToFile: writer,
    setImmediateFn: dispatch.setImmediateFn });
  const accepted = await client.post('/api/backup/export/jobs').send({
    format_version: 2, terrariums: ['primary'], categories: ['core']
  });
  expect(accepted.status).toBe(202);
  await dispatch.settle();
  const job = router.backupExportJobs.get(accepted.body.job_id);
  expect(job.status).toBe('failed');
  expect(job.error).toMatchObject(expected || { code });
  expect(job.error.pointer).toBe(expected?.pointer);
});

test('late key-accounting uncertainty withholds readiness and retains archive evidence across TTL cleanup', async () => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  keys.state.accountingUncertain = true;
  let callbackCompletedInsideLease = false;
  const writer = jest.fn(async options => {
    expect(keys.state.leaseActive).toBe(true);
    const archive = await createBackupArchiveToFile(options);
    callbackCompletedInsideLease = true;
    return archive;
  });
  const dispatch = createExportDispatchQueue();
  const { client, router, deps } = mountOwnerBackup(fixtures, {
    backupKeys: keys.service,
    createBackupArchiveToFile: writer,
    setImmediateFn: dispatch.setImmediateFn
  });
  const accepted = await exportRequest(client);
  expect(accepted.status).toBe(202);
  await dispatch.settle();
  const job = router.backupExportJobs.get(accepted.body.job_id);
  expect(deps.logger.error.mock.calls.map(call => call[0])).toEqual([
    '[backup/export/jobs] Managed key accounting is uncertain; retaining encrypted archive evidence.'
  ]);
  expect(callbackCompletedInsideLease).toBe(true);
  expect(job.status).toBe('failed');
  expect(job.error).toEqual({ code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN',
    message: 'Encrypted backup creation completed, but key accounting is uncertain. Download is withheld.' });
  expect(job.preserveArtifactEvidence).toBe(true);
  expect(job.path).toBeTruthy();
  expect(fixtures.fs.existsSync(job.path)).toBe(true);
  router.cleanupBackupExportJobs(Infinity);
  expect(router.backupExportJobs.get(job.id)).toBe(job);
  expect(fixtures.fs.existsSync(job.path)).toBe(true);
  const withheld = await client.get(`/api/backup/export/jobs/${job.id}/download`);
  expect(withheld.status).toBe(409);
  expect(withheld.body.code).toBe('BACKUP_EXPORT_JOB_NOT_READY');
}, 15000);

test('uncertain accounting retains an output path even when producer metadata is incomplete', async () => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  keys.state.accountingUncertain = true;
  let destination;
  const writer = jest.fn(async options => {
    expect(keys.state.leaseActive).toBe(true);
    destination = options.destPath;
    fixtures.fs.writeFileSync(destination, 'generated-ciphertext-evidence', { flag: 'wx', mode: 0o600 });
    return {};
  });
  const backupKeys = {
    ...keys.service,
    async withExportMaterial(...args) {
      try { return await keys.service.withExportMaterial(...args); }
      catch (error) { keys.state.finalAccountingCode = error.code; throw error; }
    }
  };
  const dispatch = createExportDispatchQueue();
  const { client, router, deps } = mountOwnerBackup(fixtures, { backupKeys,
    createBackupArchiveToFile: writer, setImmediateFn: dispatch.setImmediateFn });
  const queued = await exportRequest(client);
  expect(queued.status).toBe(202);
  await dispatch.settle();
  const job = router.backupExportJobs.get(queued.body.job_id);
  expect(writer).toHaveBeenCalledTimes(1);
  expect(keys.state.calls.withExportMaterial).toHaveLength(1);
  expect(keys.state.finalAccountingCode).toBe('BACKUP_KEY_ACCOUNTING_UNCERTAIN');
  expect(job.encryption).toEqual(selection);
  expect(deps.logger.error.mock.calls.map(call => call[0])).toEqual([
    '[backup/export/jobs] Managed key accounting is uncertain; retaining encrypted archive evidence.'
  ]);
  expect(job).toMatchObject({ status: 'failed', preserveArtifactEvidence: true,
    error: { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' } });
  expect(job.error.code).toBe('BACKUP_KEY_ACCOUNTING_UNCERTAIN');
  expect(job.path).toBe(destination);
  expect(job.sha256).toBeNull();
  expect(job.bytes.archive).toBe(0);
  expect(fixtures.fs.readFileSync(destination, 'utf8')).toBe('generated-ciphertext-evidence');
  router.cleanupBackupExportJobs(Infinity);
  expect(fixtures.fs.existsSync(destination)).toBe(true);
});
