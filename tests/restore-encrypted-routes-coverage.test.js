'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createEncryptedFixture, readSmallFixture } = require('./helpers/blue-whale-c06b-fixture');
const { createZipBuffer } = require('../lib/archive-helper');
const { restoreLockPath } = require('../lib/restore-jobs');
const { fs, path, testDir, notesDir, resetFixtures, cleanTestDir, mountedBackup, archiveFor, backupDeps } =
  createRoutesBackupFixtures('c06b-route-closure');
let fixture, rows;
beforeEach(async () => {
  resetFixtures(); const source = path.join(testDir, 'generated-source'); fs.mkdirSync(source, { mode: 0o700 });
  fixture = await createEncryptedFixture(source, { authority: true, baseline: true });
  rows = await readSmallFixture(fixture);
});
afterEach(() => jest.restoreAllMocks());
afterAll(cleanTestDir);
async function upload(client, entries = rows) {
  const zip = await createZipBuffer(entries.map(row => ({ name: row.name, buffer: row.bytes })));
  const response = await client.post('/api/backup/restore/jobs').attach('archive', zip.buffer, 'generated.zip');
  expect(response.status).toBe(201); return response.body;
}

test('plain authority metadata is reclassified only with the capability, and apply remains offline before any lock', async () => {
  const Database = jest.fn(() => { throw new Error('Database access forbidden in this metadata probe.'); });
  const { client, router } = mountedBackup({ sensorRecoveryConfig: { archiveEnabled: true, Database } });
  const before = fs.readFileSync(path.join(notesDir, 'terrariums.json')), job = await upload(client);
  const preview = await client.post(`/api/backup/restore/jobs/${job.id}/preview`).send({});
  expect(preview.status).toBe(200); expect(preview.body.preview.sensor_authority.status).toBe('dormant');
  const applied = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256, mode: 'additive' });
  expect(applied).toMatchObject({ status: 400, body: { code: 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED' } });
  expect(Database).not.toHaveBeenCalled(); expect(fs.readFileSync(path.join(notesDir, 'terrariums.json'))).toEqual(before);
  expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(false);
});

test.each(['preview', 'apply'])('invalid authority scope is not rescued by the capability during %s', async operation => {
  const changed = rows.map(row => {
    if (row.name !== 'backup-manifest.json') return row;
    const manifest = JSON.parse(row.bytes); manifest.selection.categories = ['sensor_authority'];
    return { ...row, bytes: Buffer.from(JSON.stringify(manifest)) };
  });
  const { client, router } = mountedBackup({ sensorRecoveryConfig: { archiveEnabled: true } }), job = await upload(client, changed);
  if (operation === 'apply') {
    // A rehydrated prior-version preview must still pass current validation.
    const state = router.restoreJobs.get(job.id); state.status = 'previewed'; state.previewedAt = 1000;
  }
  const response = await client.post(`/api/backup/restore/jobs/${job.id}/${operation}`)
    .send(operation === 'apply' ? { sha256: job.sha256, mode: 'additive' } : {});
  expect(response.status).toBe(409); expect(response.body.code).toBe('UNSUPPORTED_MANIFEST');
  expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(false);
});

test.each([false, true])('post-publication lock-release failure keeps applied success even with result metadata loss=%s', async loseResult => {
  const { client, router } = mountedBackup();
  const bytes = Buffer.from('{"generated":true}');
  const archive = await archiveFor({ terrariums: [{ id: 'new-data', name: 'Generated', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: 'notes/new-data/config.json', buffer: bytes }] });
  const uploaded = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'generated.zip');
  expect(uploaded.status).toBe(201); const job = uploaded.body;
  expect((await client.post(`/api/backup/restore/jobs/${job.id}/preview`)).status).toBe(200);
  const rename = fs.renameSync.bind(fs), lockPath = restoreLockPath(router.restoreStagingDir);
  jest.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
    if (source === lockPath) {
      expect(router.restoreJobs.get(job.id).status).toBe('applied');
      if (loseResult) delete router.restoreJobs.get(job.id).result;
      throw Object.assign(new Error('Generated lock-release refusal.'), { code: 'EACCES' });
    }
    return rename(source, target);
  });
  const response = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256, mode: 'additive' });
  expect(response).toMatchObject({ status: 200, body: { success: true, job_id: job.id,
    persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } } });
  expect(router.restoreJobs.get(job.id).status).toBe('applied');
  expect(fs.readFileSync(path.join(notesDir, 'new-data/config.json'))).toEqual(bytes);
});

test.each(['recoveryProtectedRoots', 'protectedRoots'])('legacy recovery-root composition preserves the %s port without constructing SQLite', async rootsField => {
  const express = require('express'), request = require('supertest');
  const { registerRestoreJobRoutes } = require('../lib/restore-job-routes');
  const { createRestoreApplyEngine } = require('../lib/restore-apply');
  const jobs = require('../lib/restore-jobs');
  const staging = path.join(testDir, 'legacy-composition'); fs.mkdirSync(staging, { mode: 0o700 });
  const roots = { notesDir }, Database = jest.fn(() => { throw new Error('Database access forbidden.'); });
  const base = backupDeps();
  const buildRestorePreview = jest.fn(base.buildRestorePreview);
  const deps = { ...base, ...jobs, restoreStagingDir: staging, restoreJobs: new Map(),
    restoreLockState: { activeJobId: null }, restoreApplyEngine: createRestoreApplyEngine(base), protectedRestoreApply: {},
    parseRestoreJobUpload: (_req, _res, next) => next(), buildRestorePreview,
    recoveryRoot: path.join(testDir, 'never-opened-recovery'), [rootsField]: roots, Database };
  const router = express.Router(); registerRestoreJobRoutes(router, deps);
  const app = express(); app.use(express.json()); app.use(router);
  const archive = await archiveFor({ files: [] }), job = { id: 'legacy-root', status: 'uploaded',
    sha256: archive.sha256, size: archive.buffer.length, createdAt: 1000, filesWritten: [] };
  deps.restoreJobs.set(job.id, job);
  fs.writeFileSync(jobs.restoreJobPaths(staging, job.id).uploadPath, archive.buffer, { mode: 0o600 });
  const result = await request(app).post(`/api/backup/restore/jobs/${job.id}/preview`).send({});
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ status: 'previewed', preview: { checksum_verified: true, files: [] } });
  expect(buildRestorePreview.mock.calls[0][0].options.recoveryPort).toEqual({ recoveryRoot: deps.recoveryRoot, protectedRoots: roots, Database });
  expect(Database).not.toHaveBeenCalled();
});

test('abort refuses an owned quiescent cleanup backlog without deleting the upload or its association', async () => {
  const source = path.join(testDir, 'ordinary-source'); fs.mkdirSync(source, { mode: 0o700 });
  fixture = await createEncryptedFixture(source);
  const { client, router } = mountedBackup({ fs: { ...fs, rmdirSync(file) {
    if (path.basename(file).startsWith('restore-attempt-')) throw new Error('Generated cleanup refusal.');
    return fs.rmdirSync(file);
  } } });
  const uploaded = await client.post('/api/backup/restore/jobs').attach('archive', fixture.options.archivePath);
  expect(uploaded.status).toBe(201); const job = uploaded.body;
  const preview = await client.post(`/api/backup/restore/jobs/${job.id}/preview`).send({ passphrase: fixture.passphrase });
  expect(preview.body.cleanup_warning.code).toBe('RESTORE_DATASET_CLEANUP_FAILED');
  const before = JSON.stringify(router.restoreJobs.get(job.id).encryptedCleanupPending);
  const aborted = await client.post(`/api/backup/restore/jobs/${job.id}/abort`).send({});
  expect(aborted).toMatchObject({ status: 409, body: { code: 'RESTORE_DATASET_CLEANUP_FAILED' } });
  expect(JSON.stringify(router.restoreJobs.get(job.id).encryptedCleanupPending)).toBe(before);
  expect(router.restoreJobs.get(job.id).status).toBe('previewed'); expect(router.restoreOperationInFlight.size).toBe(0);
  expect(fs.existsSync(require('../lib/restore-jobs').restoreJobPaths(router.restoreStagingDir, job.id).uploadPath)).toBe(true);
});

test('terminal keyless replay preserves a separate encrypted cleanup warning', async () => {
  const source = path.join(testDir, 'ordinary-source'); fs.mkdirSync(source, { mode: 0o700 });
  fixture = await createEncryptedFixture(source);
  let blocked = false;
  const { client, router } = mountedBackup({ fs: { ...fs, rmdirSync(file) {
    if (blocked && path.basename(file).startsWith('restore-attempt-')) throw new Error('Generated cleanup refusal.');
    return fs.rmdirSync(file);
  } } });
  const uploaded = await client.post('/api/backup/restore/jobs').attach('archive', fixture.options.archivePath);
  const job = uploaded.body;
  expect((await client.post(`/api/backup/restore/jobs/${job.id}/preview`).send({ passphrase: fixture.passphrase })).status).toBe(200);
  blocked = true;
  const confirmation = { sha256: job.sha256, mode: 'additive' };
  expect((await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ ...confirmation, passphrase: fixture.passphrase })).body.success).toBe(true);
  const replay = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send(confirmation);
  expect(replay).toMatchObject({ status: 200, body: { success: true, idempotent_replay: true,
    cleanup_warning: { code: 'RESTORE_DATASET_CLEANUP_FAILED' } } });
});
