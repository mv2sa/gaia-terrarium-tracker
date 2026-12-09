'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { writeFileAtomicFromStream } = require('../lib/atomic-write');
const { restoreJobPaths, restoreLockPath } = require('../lib/restore-jobs');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { ArchiveValidationError } = require('../lib/archive-helper');
const { ProtectedRestorePreviewError } = require('../lib/restore-protected-preview');
const { RestorePreviewError } = require('../lib/restore-preview');
const { createBackupKeysService } = require('../lib/services/backup-keys');
const { parseBackupKeyOwnerConfig } = require('../lib/backup-key-owner-config');
const { createBackupOwnerAuthPorts } = require('../lib/backup-owner-auth');
const { createAuthRouter } = require('../routes/auth');
const { createBackupKeysRouter } = require('../routes/backup-keys');
const { createLocalAuthGate } = require('../lib/middleware/local-auth-gate');
const { createAuthorizationGate } = require('../lib/middleware/authorization-gate');
const { createLocalAuthService, clearSessionCookie } = require('../lib/local-auth');
const { createBackupRouter } = require('../routes/backup');
const { serializeRestoreJobForRoute } = require('../lib/restore-job/serialization');
const { createStrictRecoveryRestorePort, makeRecoveryArtifact, mountOwnerBackup,
  recoveryConfirmation } = require('./helpers/backup-managed-owner-test-harness');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');

const fixtures = createRoutesBackupFixtures('backup_recovery_file_restore');
const { fs } = fixtures;
const { ENCRYPTION_MODE } = require('../lib/backup-encrypted-zip');

beforeEach(() => fixtures.resetFixtures());
afterEach(() => jest.restoreAllMocks());
afterAll(() => fixtures.cleanTestDir());

test('selective serialization reports a pending terminal checkpoint only while it remains pending', () => {
  const base = { id: 'generated-restore-job', status: 'applied', sha256: 'a'.repeat(64), size: 1,
    createdAt: 1, selectivePlan: { manifest: { selection: {}, categories: [], omissions: [], exclusions_summary: [] } } };
  expect(serializeRestoreJobForRoute({ ...base, completionPersistPending: true }).completion_pending).toBe(true);
  expect(serializeRestoreJobForRoute(base)).not.toHaveProperty('completion_pending');
});

test('legacy care preview cache evicts its oldest token and rejects its later apply', async () => {
  const archive = await fixtures.archiveFor({ files: [] });
  const body = { archiveBase64: archive.buffer.toString('base64'), mode: 'additive' };
  const careFile = { path: 'notes/habitat/weight-observations.jsonl', action: 'write',
    care_file_snapshot: { exists: false, sha256: null, size: 0 } };
  const mounted = mountOwnerBackup(fixtures, { crypto,
    buildRestorePreview: async () => ({ files: [careFile], terrariums: [] }) });
  let firstToken;
  for (let index = 0; index < 101; index++) {
    const preview = await mounted.client.post('/api/backup/restore/dry-run').send(body);
    expect(preview.status).toBe(200);
    expect(preview.body.care_preimage_token).toEqual(expect.any(String));
    if (index === 0) firstToken = preview.body.care_preimage_token;
  }
  const staleApply = await mounted.client.post('/api/backup/restore/apply')
    .send({ ...body, care_preimage_token: firstToken });
  expect(staleApply.status).toBe(409);
  expect(staleApply.body.code).toBe('RESTORE_CARE_PREVIEW_REQUIRED');
}, 15000);

test('legacy dry-run maps a protected preview error without an explicit HTTP status', async () => {
  const archive = await fixtures.archiveFor({ files: [] });
  const protectedError = new ProtectedRestorePreviewError('generated protected preview failure', 'PROTECTED_PREVIEW');
  protectedError.status = undefined;
  const { client } = mountOwnerBackup(fixtures, { crypto,
    buildRestorePreview: async () => { throw protectedError; } });
  const response = await client.post('/api/backup/restore/dry-run')
    .send({ archiveBase64: archive.buffer.toString('base64') });
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('PROTECTED_PREVIEW');
});

test.each([
  ['restore preview', new RestorePreviewError('generated preview failure', 'ARCHIVE_REQUIRED'), 400, 'ARCHIVE_REQUIRED'],
  ['restore preview without code', new RestorePreviewError('generated preview failure'), 400, 'RESTORE_APPLY_FAILED'],
  ['protected preview', new ProtectedRestorePreviewError('generated protected failure', 'PROTECTED_RESTORE', 409), 409, 'PROTECTED_RESTORE'],
  ['archive validation', new ArchiveValidationError('generated archive failure', 'ARCHIVE_INVALID'), 400, 'ARCHIVE_INVALID'],
  ['unexpected decoder', new Error('generated decoder failure'), 500, 'RESTORE_APPLY_FAILED']
])('legacy restore maps its outer decoder and classifier errors: %s', async (_label, error, expectedStatus, expectedCode) => {
  const { client, deps } = mountOwnerBackup(fixtures, { decodeBackupBase64() { throw error; } });
  const response = await client.post('/api/backup/restore/apply').send({ archiveBase64: 'generated-encoded-archive' });
  expect(response.status).toBe(expectedStatus);
  expect(response.body.code).toBe(expectedCode);
  const outerErrorLogged = deps.logger.error.mock.calls.map(call => call[0])
    .includes('[backup/restore/apply] Failed to decode or classify restore:');
  expect(outerErrorLogged).toBe(expectedStatus === 500);
});

async function createEncryptedArchive(label, passphrase, configBytes) {
  const root = path.join(fixtures.testDir, label);
  const notesDir = path.join(root, 'notes'), outputDir = path.join(root, 'output');
  fs.mkdirSync(path.join(notesDir, 'habitat'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(outputDir, { mode: 0o700 });
  fs.mkdirSync(path.join(notesDir, 'habitat', 'photos'), { mode: 0o700 });
  const registry = { default_terrarium: 'habitat', terrariums: [
    { id: 'habitat', name: 'Generated Habitat', role: 'animal', has_camera: true, has_sensors: false, camera_prefix: 'habitat' }
  ] };
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry), { mode: 0o600 });
  fs.writeFileSync(path.join(notesDir, 'habitat', 'config.json'), configBytes, { mode: 0o600 });
  fs.writeFileSync(path.join(notesDir, 'habitat', 'photos', 'generated.jpg'), Buffer.from('generated-photo-canary'), { mode: 0o600 });
  const archive = await createBackupArchiveToFile({
    notesDir,
    registry,
    generatedAt: '2026-11-11T00:00:00.000Z',
    tmpPath: path.join(outputDir, 'archive.tmp'),
    destPath: path.join(outputDir, 'archive.zip'),
    scratchDir: path.join(outputDir, 'scratch'),
    encryption: { mode: ENCRYPTION_MODE, passphrase }
  });
  return { archivePath: archive.path, configBytes };
}

async function upload(client, archivePath) {
  const result = await client.post('/api/backup/restore/jobs').attach('archive', archivePath);
  expect(result.status).toBe(201);
  return result.body;
}

test('disabled key management admits owner recovery confirmations for encrypted preview and apply', async () => {
  const material = crypto.randomBytes(32).toString('base64url');
  const artifact = makeRecoveryArtifact(material);
  const configBytes = Buffer.from('{"fixture":"standalone-recovery"}');
  const archive = await createEncryptedArchive('standalone-disabled', material, configBytes);
  const actor = { userId: crypto.randomUUID(), sessionId: crypto.randomUUID(), authorityRevision: 1 };
  const config = parseBackupKeyOwnerConfig({ env: { BACKUP_KEY_MANAGEMENT_ENABLED: '0' },
    notesDir: fixtures.notesDir, dataRoots: [fixtures.notesDir, fixtures.testDir] });
  const service = createBackupKeysService({ config, fs, Database: null, crypto, now: Date.now,
    getOwner: req => req.testOwner.authenticated ? actor : null, isOwnerLive: () => true,
    verifyPassword: () => ({ user: { id: actor.userId }, session: { id: actor.sessionId, userId: actor.userId },
      authorityRevision: actor.authorityRevision }) });
  const { app, client } = mountOwnerBackup(fixtures, { backupKeys: service });
  app.use(createBackupKeysRouter({ service }));
  try {
    const job = await upload(client, archive.archivePath);
    async function confirmed(phase) {
      const action = { opId: crypto.randomUUID(), expectedRevision: 0, type: 'RESTORE_MATERIAL',
        jobId: job.id, sha256: job.sha256, phase, sourceSha256: artifact.sha256 };
      const response = await client.post('/api/backup/keys/confirm').set('x-c07-test-owner', 'owner')
        .send({ request: action, password: 'fixture-password' });
      expect(response.status).toBe(200);
      return { recoveryFile: artifact.text, keyConfirmation: { request: action, grant: response.body.grant } };
    }
    const managed = await client.post(`/api/backup/restore/jobs/${job.id}/preview`)
      .set('x-c07-test-owner', 'owner').send({ managedKey: { mode: 'managed-key', modelId: crypto.randomUUID(),
        keyId: crypto.randomUUID(), fingerprint: 'a'.repeat(64), expectedRevision: 0 },
      keyConfirmation: { request: {}, grant: 'unused' } });
    expect(managed.body.code).toBe('BACKUP_KEY_MANAGEMENT_DISABLED');
    const preview = await client.post(`/api/backup/restore/jobs/${job.id}/preview`)
      .set('x-c07-test-owner', 'owner').send(await confirmed('preview'));
    expect(preview.status).toBe(200);
    const apply = await client.post(`/api/backup/restore/jobs/${job.id}/apply`)
      .set('x-c07-test-owner', 'owner')
      .send({ ...await confirmed('apply'), sha256: job.sha256, mode: 'additive' });
    expect(apply.status).toBe(200);
    expect(fs.readFileSync(path.join(fixtures.notesDir, 'habitat', 'config.json'))).toEqual(configBytes);
  } finally { service.close(); }
}, 20000);

function materialBody(job, artifact, phase, extra = {}) {
  return {
    ...extra,
    recoveryFile: artifact.text,
    keyConfirmation: recoveryConfirmation({ jobId: job.id, sha256: job.sha256,
      phase, sourceSha256: artifact.sha256 })
  };
}

test('upload-once recovery-file preview and apply restore exact generated bytes; applied replay is keyless', async () => {
  const material = crypto.randomBytes(32).toString('base64url');
  const artifact = makeRecoveryArtifact(material);
  const configBytes = Buffer.from('{"fixture":"c07-recovery-only","canary":"generated-owner-recovery"}', 'utf8');
  const archive = await createEncryptedArchive('recovery-only-source', material, configBytes);
  const materialPort = createStrictRecoveryRestorePort();
  const { client, router, deps } = mountOwnerBackup(fixtures, { backupKeys: materialPort.service });
  const job = await upload(client, archive.archivePath);

  const preview = await client.post(`/api/backup/restore/jobs/${job.id}/preview`)
    .set('x-c07-test-owner', 'owner')
    .send(materialBody(job, artifact, 'preview'));
  expect(preview.status).toBe(200);
  expect(preview.body).toMatchObject({ status: 'previewed', encrypted: true, requires_passphrase: true });
  expect(materialPort.calls[0]).toMatchObject({ jobId: job.id, sha256: job.sha256, phase: 'preview',
    sourceType: 'recoveryFile', sourceSha256: artifact.sha256 });

  const apply = await client.post(`/api/backup/restore/jobs/${job.id}/apply`)
    .set('x-c07-test-owner', 'owner')
    .send(materialBody(job, artifact, 'apply', { sha256: job.sha256, mode: 'additive' }));
  expect(apply.status).toBe(200);
  expect(apply.body.success).toBe(true);
  expect(fs.readFileSync(path.join(fixtures.notesDir, 'habitat', 'config.json'))).toEqual(configBytes);
  expect(materialPort.calls.map(call => call.phase)).toEqual(['preview', 'apply']);
  expect(router.restoreJobs.get(job.id).status).toBe('applied');
  expect(Object.hasOwn(router.restoreJobs.get(job.id), 'recoveryFile')).toBe(false);

  const recordPath = restoreJobPaths(router.restoreStagingDir, job.id).recordPath;
  const record = fs.readFileSync(recordPath, 'utf8');
  expect(record).not.toContain(material);
  expect(record).not.toContain(artifact.text);
  expect(JSON.stringify(deps.logger.error.mock.calls)).not.toContain(material);
  const replay = await client.post(`/api/backup/restore/jobs/${job.id}/apply`)
    .set('x-c07-test-owner', 'owner').send({ sha256: job.sha256, mode: 'additive' });
  expect(replay.status).toBe(200);
  expect(replay.body).toMatchObject({ success: true, idempotent_replay: true });
  expect(materialPort.calls).toHaveLength(2);
  const status = await client.get(`/api/backup/restore/jobs/${job.id}`);
  expect(status.body.requires_passphrase).toBe(false);
  expect(status.body.key_accounting_warning).toBeUndefined();
}, 20000);

test('encrypted recovery-file input refuses before dataset use when the managed-material service is absent', async () => {
  const material = crypto.randomBytes(32).toString('base64url');
  const archive = await createEncryptedArchive('recovery-service-unavailable', material,
    Buffer.from('{"fixture":"missing-material-service"}', 'utf8'));
  const { client, router } = mountOwnerBackup(fixtures);
  const job = await upload(client, archive.archivePath);
  const response = await client.post(`/api/backup/restore/jobs/${job.id}/preview`)
    .set('x-c07-test-owner', 'owner')
    .send({ recoveryFile: 'generated-recovery-input', keyConfirmation: { request: {}, grant: 'generated-grant' } });
  expect(response.status).toBe(503);
  expect(response.body.code).toBe('BACKUP_KEY_MANAGEMENT_UNAVAILABLE');
  expect(router.restoreJobs.get(job.id)).toMatchObject({ status: 'uploaded', sha256: job.sha256,
    mode: null, filesWritten: [] });
  expect(fs.existsSync(path.join(fixtures.notesDir, 'habitat'))).toBe(false);
});

test('invalid UTF-8 material buffers refuse before an encrypted restore attempt is staged', async () => {
  const material = crypto.randomBytes(32).toString('base64url');
  const archive = await createEncryptedArchive('invalid-material-buffer', material,
    Buffer.from('{"fixture":"invalid-material-buffer"}', 'utf8'));
  const backupKeys = { async withRestoreMaterial(_req, _binding, use) { await use(Buffer.alloc(43, 0xff)); } };
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys });
  const job = await upload(client, archive.archivePath);
  const response = await client.post(`/api/backup/restore/jobs/${job.id}/preview`)
    .set('x-c07-test-owner', 'owner')
    .send({ recoveryFile: 'generated-recovery-input', keyConfirmation: { request: {}, grant: 'generated-grant' } });
  expect(response.status).toBe(400);
  expect(response.body.code).toBe('RESTORE_PASSPHRASE_INVALID');
  expect(router.restoreJobs.get(job.id).status).toBe('uploaded');
  expect(fs.readdirSync(router.restoreStagingDir).some(name => name.startsWith('restore-attempt-'))).toBe(false);
});

test('pre-apply key-accounting uncertainty is not represented as an applied restore warning', async () => {
  const material = crypto.randomBytes(32).toString('base64url');
  const artifact = makeRecoveryArtifact(material);
  const archive = await createEncryptedArchive('preview-accounting-uncertain', material,
    Buffer.from('{"fixture":"preview-accounting-uncertain"}', 'utf8'));
  const materialPort = createStrictRecoveryRestorePort({ hooks: {
    accountingUncertain: binding => binding.phase === 'preview'
  } });
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys: materialPort.service });
  const job = await upload(client, archive.archivePath);
  const response = await client.post(`/api/backup/restore/jobs/${job.id}/preview`)
    .set('x-c07-test-owner', 'owner').send(materialBody(job, artifact, 'preview'));
  expect(response.status).toBe(503);
  expect(response.body.code).toBe('BACKUP_KEY_ACCOUNTING_UNCERTAIN');
  expect(router.restoreJobs.get(job.id).status).toBe('previewed');
  expect(router.restoreJobs.get(job.id).keyAccountingWarning).toBeUndefined();
  expect(fs.existsSync(path.join(fixtures.notesDir, 'habitat'))).toBe(false);
});

test('real-composition-shaped auth-disabled install keeps legacy C06 passphrase restore while managed material stays unavailable', async () => {
  const passphrase = crypto.randomBytes(32).toString('base64url');
  const configBytes = Buffer.from('{"fixture":"disabled-auth-raw-passphrase"}', 'utf8');
  const archive = await createEncryptedArchive('disabled-auth-raw-passphrase-source', passphrase, configBytes);
  const localAuth = createLocalAuthService({ notesDir: fixtures.notesDir,
    setupTokenFile: path.join(fixtures.testDir, 'generated-setup-token') });
  const localAuthEnabled = () => false;
  const authPorts = createBackupOwnerAuthPorts({ getLocalAuthService: () => localAuth, localAuthEnabled });
  const config = parseBackupKeyOwnerConfig({ env: {}, notesDir: fixtures.notesDir,
    dataRoots: [fixtures.notesDir, fixtures.testDir] });
  const service = createBackupKeysService({ config, fs, Database: require('better-sqlite3'), crypto,
    now: () => 1_798_000_000_000, ...authPorts });
  let managedMaterialCalls = 0;
  const backupKeys = Object.freeze({ ...service, async withRestoreMaterial(...args) {
    managedMaterialCalls++;
    return service.withRestoreMaterial(...args);
  } });
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use(createAuthRouter({ getLocalAuthService: () => localAuth, localAuthEnabled,
    clearSessionCookie, notesDir: fixtures.notesDir,
    renderLocalAuthPage: (_req, res) => res.status(404).end(),
    renderLocalAuthRecoveryPage: (_req, res) => res.status(404).end(),
    renderPasswordResetPage: (_req, res) => res.status(404).end(),
    renderPasswordResetRequestPage: (_req, res) => res.status(404).end() }));
  app.use(createLocalAuthGate({ getLocalAuthService: () => localAuth, localAuthEnabled,
    localAuthApiPaths: new Set(), localAuthPreAuthAssetPaths: new Set(),
    localAuthStyleguideBypass: () => false, localAuthStyleguidePaths: new Set() }));
  app.use(createAuthorizationGate({ localAuthEnabled }));
  const router = createBackupRouter(fixtures.backupDeps({ backupKeys }));
  app.use(router);
  const client = request(app);
  try {
    const rawJob = await upload(client, archive.archivePath);
    const preview = await client.post(`/api/backup/restore/jobs/${rawJob.id}/preview`)
      .send({ passphrase });
    expect(preview.status).toBe(200);
    expect(preview.body.status).toBe('previewed');
    const applied = await client.post(`/api/backup/restore/jobs/${rawJob.id}/apply`)
      .send({ passphrase, sha256: rawJob.sha256, mode: 'additive' });
    expect(applied.status).toBe(200);
    expect(applied.body.success).toBe(true);
    expect(fs.readFileSync(path.join(fixtures.notesDir, 'habitat', 'config.json'))).toEqual(configBytes);
    expect(managedMaterialCalls).toBe(0);

    const managedJob = await upload(client, archive.archivePath);
    const managed = await client.post(`/api/backup/restore/jobs/${managedJob.id}/preview`).send({
      recoveryFile: 'generated-recovery-input', keyConfirmation: { request: {}, grant: 'generated-grant' }
    });
    expect(managed.status).toBe(403);
    expect(managed.body.code).toBe('BACKUP_KEY_OWNER_REQUIRED');
    expect(managedMaterialCalls).toBe(1);
    expect(router.restoreJobs.get(managedJob.id).status).toBe('uploaded');
  } finally {
    await service.close();
    await localAuth.close();
  }
}, 20000);

test('missing and wrong recovery files preserve interrupted job hash, mode, checkpoints, and held lock before a valid resume', async () => {
  const material = crypto.randomBytes(32).toString('base64url');
  const artifact = makeRecoveryArtifact(material);
  const configBytes = Buffer.from('{"fixture":"c07-interrupted-recovery","canary":"restore-checkpoint"}', 'utf8');
  const archive = await createEncryptedArchive('interrupted-recovery-source', material, configBytes);
  const materialPort = createStrictRecoveryRestorePort();
  let writes = 0;
  const mounted = mountOwnerBackup(fixtures, {
    backupKeys: materialPort.service,
    writeFileAtomic(file, bytes) {
      if (++writes === 2) throw Object.assign(new Error('generated disk-full fault'), { code: 'ENOSPC' });
      fs.writeFileSync(file, bytes);
    },
    async writeFileAtomicFromStream(file, readable, options) {
      const fault = ++writes === 2;
      const injectedFs = fault ? { ...fs, writeSync() {
        throw Object.assign(new Error('generated disk-full fault'), { code: 'ENOSPC' });
      } } : fs;
      return writeFileAtomicFromStream(injectedFs, file, readable, options);
    }
  });
  const { client, router } = mounted;
  const job = await upload(client, archive.archivePath);
  const preview = await client.post(`/api/backup/restore/jobs/${job.id}/preview`)
    .set('x-c07-test-owner', 'owner').send(materialBody(job, artifact, 'preview'));
  expect(preview.status).toBe(200);
  const interrupted = await client.post(`/api/backup/restore/jobs/${job.id}/apply`)
    .set('x-c07-test-owner', 'owner')
    .send(materialBody(job, artifact, 'apply', { sha256: job.sha256, mode: 'additive' }));
  expect(interrupted.status).toBe(500);
  expect(interrupted.body.code).toBe('RESTORE_DISK_FULL');
  const state = router.restoreJobs.get(job.id);
  expect(state.status).toBe('interrupted');
  expect(state.filesWritten).toHaveLength(1);
  const paths = restoreJobPaths(router.restoreStagingDir, job.id);
  const recordBefore = fs.readFileSync(paths.recordPath);
  const lockBefore = fs.readFileSync(restoreLockPath(router.restoreStagingDir));
  const before = { status: state.status, sha256: state.sha256, mode: state.mode, filesWritten: [...state.filesWritten] };

  const missing = await client.post(`/api/backup/restore/jobs/${job.id}/apply`)
    .set('x-c07-test-owner', 'owner').send({ sha256: job.sha256, mode: 'additive' });
  expect(missing.status).toBe(400);
  expect(missing.body.code).toBe('BACKUP_KEY_MATERIAL_INVALID');

  const wrongMaterial = crypto.randomBytes(32).toString('base64url');
  const wrongArtifact = makeRecoveryArtifact(wrongMaterial);
  const wrong = await client.post(`/api/backup/restore/jobs/${job.id}/apply`)
    .set('x-c07-test-owner', 'owner')
    .send(materialBody(job, wrongArtifact, 'apply', { sha256: job.sha256, mode: 'additive' }));
  expect(wrong.status).toBe(400);
  expect(wrong.body.code).toBe('RESTORE_AUTHENTICATION_FAILED');
  expect(router.restoreJobs.get(job.id)).toMatchObject(before);
  expect(fs.readFileSync(paths.recordPath)).toEqual(recordBefore);
  expect(fs.readFileSync(restoreLockPath(router.restoreStagingDir))).toEqual(lockBefore);

  const resumed = await client.post(`/api/backup/restore/jobs/${job.id}/apply`)
    .set('x-c07-test-owner', 'owner')
    .send(materialBody(job, artifact, 'apply', { sha256: job.sha256, mode: 'additive' }));
  expect(resumed.status).toBe(200);
  expect(resumed.body.success).toBe(true);
  expect(router.restoreJobs.get(job.id).status).toBe('applied');
  expect(fs.readFileSync(path.join(fixtures.notesDir, 'habitat', 'config.json'))).toEqual(configBytes);
}, 30000);

test('post-apply managed accounting uncertainty preserves applied success and persists a separate key warning for GET and replay', async () => {
  const material = crypto.randomBytes(32).toString('base64url');
  const artifact = makeRecoveryArtifact(material);
  const configBytes = Buffer.from('{"fixture":"late-accounting-warning"}', 'utf8');
  const archive = await createEncryptedArchive('late-accounting-source', material, configBytes);
  const materialPort = createStrictRecoveryRestorePort({ hooks: {
    accountingUncertain: binding => binding.phase === 'apply'
  } });
  const writeFile = fs.writeFileSync.bind(fs);
  let warningPersistenceFailures = 0;
  jest.spyOn(fs, 'writeFileSync').mockImplementation((file, bytes, ...options) => {
    if (warningPersistenceFailures < 2 && String(file).includes('restore-job-') &&
        Buffer.from(bytes).includes(Buffer.from('BACKUP_KEY_ACCOUNTING_UNCERTAIN'))) {
      warningPersistenceFailures++;
      throw new Error('generated persistence failure');
    }
    return writeFile(file, bytes, ...options);
  });
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys: materialPort.service });
  const job = await upload(client, archive.archivePath);
  const preview = await client.post(`/api/backup/restore/jobs/${job.id}/preview`)
    .set('x-c07-test-owner', 'owner').send(materialBody(job, artifact, 'preview'));
  expect(preview.status).toBe(200);
  const applied = await client.post(`/api/backup/restore/jobs/${job.id}/apply`)
    .set('x-c07-test-owner', 'owner')
    .send(materialBody(job, artifact, 'apply', { sha256: job.sha256, mode: 'additive' }));
  expect(applied.status).toBe(200);
  expect(applied.body.success).toBe(true);
  expect(applied.body.key_accounting_warning).toEqual({ code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' });
  expect(applied.body.persistence_warning).toEqual({ code: 'RESTORE_APPLY_PERSIST_FAILED' });
  expect(applied.body.error).toBeUndefined();
  expect(router.restoreJobs.get(job.id).status).toBe('applied');
  expect(router.restoreJobs.get(job.id).keyAccountingWarning).toEqual({ code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' });
  expect(fs.readFileSync(path.join(fixtures.notesDir, 'habitat', 'config.json'))).toEqual(configBytes);

  const recordPath = restoreJobPaths(router.restoreStagingDir, job.id).recordPath;
  expect(fs.readFileSync(recordPath, 'utf8')).not.toContain('BACKUP_KEY_ACCOUNTING_UNCERTAIN');
  const status = await client.get(`/api/backup/restore/jobs/${job.id}`);
  expect(status.body.status).toBe('applied');
  expect(status.body.key_accounting_warning).toEqual({ code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' });
  expect(status.body.persistence_warning).toEqual({ code: 'RESTORE_APPLY_PERSIST_FAILED' });
  const replay = await client.post(`/api/backup/restore/jobs/${job.id}/apply`)
    .set('x-c07-test-owner', 'owner').send({ sha256: job.sha256, mode: 'additive' });
  expect(replay.status).toBe(200);
  expect(replay.body).toMatchObject({ success: true, idempotent_replay: true,
    key_accounting_warning: { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' } });
  expect(replay.body.persistence_warning).toEqual({ code: 'RESTORE_APPLY_PERSIST_FAILED' });
  expect(fs.readFileSync(recordPath, 'utf8')).not.toContain('BACKUP_KEY_ACCOUNTING_UNCERTAIN');
  const secondReplay = await client.post(`/api/backup/restore/jobs/${job.id}/apply`)
    .set('x-c07-test-owner', 'owner').send({ sha256: job.sha256, mode: 'additive' });
  expect(secondReplay.status).toBe(200);
  expect(secondReplay.body).toMatchObject({ success: true, idempotent_replay: true,
    key_accounting_warning: { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' } });
  expect(secondReplay.body.persistence_warning).toBeUndefined();
  expect(fs.readFileSync(recordPath, 'utf8')).toContain('BACKUP_KEY_ACCOUNTING_UNCERTAIN');
  expect(materialPort.calls.map(call => call.phase)).toEqual(['preview', 'apply']);
}, 20000);

test('successfully persisted managed accounting uncertainty is replayed as a warning without material', async () => {
  const material = crypto.randomBytes(32).toString('base64url');
  const artifact = makeRecoveryArtifact(material);
  const configBytes = Buffer.from('{"fixture":"persisted-key-accounting-warning"}', 'utf8');
  const archive = await createEncryptedArchive('persisted-accounting-warning-source', material, configBytes);
  const materialPort = createStrictRecoveryRestorePort({ hooks: {
    accountingUncertain: binding => binding.phase === 'apply'
  } });
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys: materialPort.service });
  const job = await upload(client, archive.archivePath);
  const preview = await client.post(`/api/backup/restore/jobs/${job.id}/preview`)
    .set('x-c07-test-owner', 'owner').send(materialBody(job, artifact, 'preview'));
  expect(preview.status).toBe(200);
  const applied = await client.post(`/api/backup/restore/jobs/${job.id}/apply`)
    .set('x-c07-test-owner', 'owner')
    .send(materialBody(job, artifact, 'apply', { sha256: job.sha256, mode: 'additive' }));
  expect(applied.status).toBe(200);
  expect(applied.body.success).toBe(true);
  expect(applied.body.key_accounting_warning).toEqual({ code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' });
  expect(applied.body.persistence_warning).toBeUndefined();
  expect(router.restoreJobs.get(job.id).status).toBe('applied');
  const recordPath = restoreJobPaths(router.restoreStagingDir, job.id).recordPath;
  expect(fs.readFileSync(recordPath, 'utf8')).toContain('BACKUP_KEY_ACCOUNTING_UNCERTAIN');
  const status = await client.get(`/api/backup/restore/jobs/${job.id}`);
  expect(status.body).toMatchObject({ status: 'applied',
    key_accounting_warning: { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' } });
  expect(status.body.persistence_warning).toBeUndefined();
  const replay = await client.post(`/api/backup/restore/jobs/${job.id}/apply`)
    .set('x-c07-test-owner', 'owner').send({ sha256: job.sha256, mode: 'additive' });
  expect(replay.status).toBe(200);
  expect(replay.body).toMatchObject({ success: true, idempotent_replay: true,
    key_accounting_warning: { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' } });
  expect(materialPort.calls.map(call => call.phase)).toEqual(['preview', 'apply']);
}, 20000);

test.each([
  ['BACKUP_KEY_AUTHORITY_REQUIRED', 403, 'BACKUP_KEY_AUTHORITY_REQUIRED'],
  ['BACKUP_KEY_OWNER_REQUIRED', 403, 'BACKUP_KEY_OWNER_REQUIRED'],
  ['BACKUP_KEY_MANAGEMENT_UNAVAILABLE', 503, 'BACKUP_KEY_MANAGEMENT_UNAVAILABLE'],
  ['BACKUP_KEY_MANAGEMENT_DISABLED', 503, 'BACKUP_KEY_MANAGEMENT_DISABLED'],
  ['BACKUP_KEY_NOT_CONFIGURED', 503, 'BACKUP_KEY_NOT_CONFIGURED'],
  ['BACKUP_KEY_UNAVAILABLE', 503, 'BACKUP_KEY_UNAVAILABLE'],
  ['BACKUP_KEY_RECOVERY_REQUIRED', 409, 'BACKUP_KEY_RECOVERY_REQUIRED'],
  ['BACKUP_KEY_CONFIRMATION_REQUIRED', 403, 'BACKUP_KEY_CONFIRMATION_REQUIRED'],
  ['BACKUP_KEY_CONFIRMATION_INVALID', 403, 'BACKUP_KEY_CONFIRMATION_INVALID'],
  ['BACKUP_KEY_CONFIRMATION_EXPIRED', 403, 'BACKUP_KEY_CONFIRMATION_EXPIRED'],
  ['BACKUP_KEY_INVALID_INPUT', 400, 'BACKUP_KEY_INVALID_INPUT'],
  ['BACKUP_KEY_MATERIAL_INVALID', 400, 'BACKUP_KEY_MATERIAL_INVALID'],
  ['BACKUP_KEY_MATERIAL_UNAVAILABLE', 409, 'BACKUP_KEY_MATERIAL_UNAVAILABLE'],
  ['BACKUP_KEY_RECOVERY_FILE_INVALID', 400, 'BACKUP_KEY_RECOVERY_FILE_INVALID'],
  ['BACKUP_KEY_RESTORE_BINDING_INVALID', 400, 'BACKUP_KEY_RESTORE_BINDING_INVALID'],
  ['BACKUP_KEY_MATERIAL_ARCHIVE_MISMATCH', 400, 'BACKUP_KEY_MATERIAL_ARCHIVE_MISMATCH'],
  ['BACKUP_KEY_SELECTION_UNAVAILABLE', 409, 'BACKUP_KEY_SELECTION_UNAVAILABLE'],
  ['C07C_AUTHORITY_REQUIRED', 403, 'BACKUP_KEY_AUTHORITY_REQUIRED'],
  ['C07C_RECOVERY_REQUIRED', 409, 'BACKUP_KEY_RECOVERY_REQUIRED'],
  ['C07C_INVALID_TRANSITION', 409, 'BACKUP_KEY_SELECTION_UNAVAILABLE'],
  ['C07C_REVISION_MISMATCH', 409, 'BACKUP_KEY_SELECTION_UNAVAILABLE'],
  ['C07B_INVALID_ARTIFACT', 400, 'BACKUP_KEY_RECOVERY_FILE_INVALID'],
  ['C07B_BINDING_MISMATCH', 400, 'BACKUP_KEY_RECOVERY_FILE_INVALID'],
  ['C07B_INVALID_INPUT', 400, 'BACKUP_KEY_RECOVERY_FILE_INVALID']
])('managed material failures use a fixed safe response and do not mutate the upload job: %s', async (failureCode, status, code) => {
  const material = crypto.randomBytes(32).toString('base64url');
  const archive = await createEncryptedArchive(`material-failure-${failureCode.toLowerCase()}`, material,
    Buffer.from('{"fixture":"fixed-safe-material-error"}', 'utf8'));
  const canary = `generated-owner-material-canary-${failureCode}`;
  const backupKeys = { async withRestoreMaterial() { throw Object.assign(new Error(canary), { code: failureCode }); } };
  const { client, router, deps } = mountOwnerBackup(fixtures, { backupKeys });
  const job = await upload(client, archive.archivePath);
  const before = { ...router.restoreJobs.get(job.id), filesWritten: [] };
  const response = await client.post(`/api/backup/restore/jobs/${job.id}/preview`)
    .set('x-c07-test-owner', 'owner')
    .send({ recoveryFile: 'generated-untrusted-recovery-text', keyConfirmation: { request: {}, grant: 'generated-grant' } });
  expect(response.status).toBe(status);
  expect(response.body.code).toBe(code);
  expect(JSON.stringify(response.body)).not.toContain(canary);
  expect(router.restoreJobs.get(job.id)).toMatchObject({ status: before.status, sha256: before.sha256,
    mode: before.mode, filesWritten: before.filesWritten });
  expect(JSON.stringify(deps.logger.error.mock.calls)).not.toContain(canary);
}, 15000);

test('unclassified key errors and plain-archive recovery material fail closed without exposing the adapter message', async () => {
  const archiveBytes = await fixtures.archiveFor({ files: [], terrariums: [] });
  const archivePath = path.join(fixtures.testDir, 'plain-material-mismatch.zip');
  fs.writeFileSync(archivePath, archiveBytes.buffer, { mode: 0o600 });
  const backupKeys = { async withRestoreMaterial() { throw new Error('generated private adapter details'); } };
  const { client, router } = mountOwnerBackup(fixtures, { backupKeys });
  const job = await upload(client, archivePath);
  const mismatched = await client.post(`/api/backup/restore/jobs/${job.id}/preview`)
    .set('x-c07-test-owner', 'owner').send({ recoveryFile: 'generated-recovery-data' });
  expect(mismatched.status).toBe(400);
  expect(mismatched.body.code).toBe('BACKUP_KEY_MATERIAL_ARCHIVE_MISMATCH');
  expect(router.restoreJobs.get(job.id).status).toBe('uploaded');

  const encryptedMaterial = crypto.randomBytes(32).toString('base64url');
  const encrypted = await createEncryptedArchive('unknown-key-error', encryptedMaterial,
    Buffer.from('{"fixture":"unknown-key-error"}', 'utf8'));
  const second = await upload(client, encrypted.archivePath);
  const failed = await client.post(`/api/backup/restore/jobs/${second.id}/preview`)
    .set('x-c07-test-owner', 'owner').send({ recoveryFile: 'generated-recovery-data' });
  expect(failed.status).toBe(500);
  expect(failed.body.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(JSON.stringify(failed.body)).not.toContain('generated private adapter details');
  expect(router.restoreJobs.get(second.id).status).toBe('uploaded');
});
