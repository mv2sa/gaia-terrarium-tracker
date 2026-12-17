'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const express = require('express');
const request = require('supertest');
const createTempDirCleanup = require('./temp-dir-cleanup');
const { createBackupRetentionService } = require('../lib/services/backup-retention');
const { createBackupRetentionRouter, statusFor } = require('../routes/backup-retention');
const { createBackupRetentionAuditStore, AUDIT_FILE } = require('../lib/backup-retention-audit');
const { decideApplicationAccess } = require('../lib/application-authorization');
const { createAuthorizationGate } = require('../lib/middleware/authorization-gate');
const { buildValidSelectiveArchiveSync, writeCameraMountWitnessSync } = require('./helpers/retention-valid-archive');

const cleanup = createTempDirCleanup(fs, { restoreWritable: true });
const REPO_ROOT = path.resolve(__dirname, '..');
const PREVIEW_URL = '/api/backup/retention/preview';
const APPLY_URL = '/api/backup/retention/apply';
const OWNER = { id: 'owner-1', role: 'owner' };
const ACTOR = { userId: 'owner-1', sessionId: 'sess-1', authorityRevision: 1 };
const NOW = Date.parse('2026-01-15T00:00:00.000Z');
const ID1 = '00000000-0000-4000-8000-000000000001';
const ID2 = '00000000-0000-4000-8000-000000000002';
const ID3 = '00000000-0000-4000-8000-000000000003';
const ID4 = '00000000-0000-4000-8000-000000000004';
const hash = data => crypto.createHash('sha256').update(data).digest('hex');

let root;

function mkPrivateDir(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  fs.chmodSync(dir, 0o700);
  return dir;
}

function writeArchivePoint(dir, id, content, verifiedAt, { scheduled = false, destId = 'dest-a' } = {}) {
  const prefix = scheduled ? 'scheduled-backup' : 'backup-delivery';
  const buf = buildValidSelectiveArchiveSync(id, { payload: content });
  fs.writeFileSync(path.join(dir, `${prefix}-${id}.zip`), buf, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, `${prefix}-${id}.receipt.json`), JSON.stringify({
    version: 1, attempt_id: id, destination: { id: destId },
    source: { sha256: hash(buf), bytes: buf.length, archive_version: 2, encryption: 'plain', job_id: `job-${id.slice(-1)}` },
    verification: { outcome: 'verified', verified_at: verifiedAt },
    ...(scheduled ? { kind: 'scheduled_backup_app_archive', cycle_id: ID1 } : {})
  }), { mode: 0o600 });
}

function createRealCameraRepo(srcDir, dstDir) {
  const runPy = (...args) => JSON.parse(execFileSync('/usr/bin/python3',
    ['-I', '-S', '-B', '-c',
      'import sys; sys.path.insert(0, sys.argv.pop(1)); from raw_camera_backup.cli import main; sys.exit(main(sys.argv[1:]))',
      REPO_ROOT, ...args], { encoding: 'utf8' }));
  fs.mkdirSync(path.join(srcDir, '2025/01/01'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(srcDir, '2025/01/01/terra_20250101000000.jpg'), 'shared-camera-frame');
  fs.writeFileSync(path.join(srcDir, '2025/01/01/terra_20250101000001.jpg'), 'old-camera-frame');
  const b1 = runPy('backup', '--source-dir', srcDir, '--dest', dstDir, '--min-free-bytes', '0', '--min-free-inodes', '0');
  fs.unlinkSync(path.join(srcDir, '2025/01/01/terra_20250101000001.jpg'));
  fs.writeFileSync(path.join(srcDir, '2025/01/01/terra_20250101000002.jpg'), 'latest-camera-frame');
  const b2 = runPy('backup', '--source-dir', srcDir, '--dest', dstDir, '--allow-removals', '--min-free-bytes', '0', '--min-free-inodes', '0');
  return { oldId: b1.receipt.run_id, latestId: b2.receipt.run_id };
}

function makeOpenDestination(dir) {
  return () => {
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC);
    return { fd, assertPlacement: () => {}, close: () => fs.closeSync(fd) };
  };
}

function buildApp(service, { user = OWNER, localAuthEnabled = true, isDemoScope = false } = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { user }; next(); });
  app.use(createAuthorizationGate({ localAuthEnabled: () => localAuthEnabled, isDemoScope: () => isDemoScope }));
  app.use(createBackupRetentionRouter({ service }));
  return app;
}

let fixtureSeq = 0;
function buildRealFixture(overrides = {}) {
  const tag = `fx-${++fixtureSeq}`;
  const archiveDir = mkPrivateDir(`${tag}-archives`);
  const cameraSrc = mkPrivateDir(`${tag}-cam-src`);
  const cameraDir = mkPrivateDir(`${tag}-cameras`);
  const auditDir = mkPrivateDir(`${tag}-audit`);
  const restoreDir = mkPrivateDir(`${tag}-restore-staging`);
  const scratchDir = mkPrivateDir(`${tag}-c14-scratch`);
  const scheduleStateDir = mkPrivateDir(`${tag}-schedule-state`);

  writeArchivePoint(archiveDir, ID1, 'archive-one', '2026-01-01T00:00:00.000Z');
  writeArchivePoint(archiveDir, ID2, 'archive-two', '2026-01-05T00:00:00.000Z', { scheduled: true });
  writeArchivePoint(archiveDir, ID3, 'archive-three', '2026-01-10T00:00:00.000Z');
  const cam = createRealCameraRepo(cameraSrc, cameraDir);
  const witnessDir = path.join(root, 'camera-witness');
  fs.mkdirSync(witnessDir, { mode: 0o700, recursive: true });
  const cameraWitness = writeCameraMountWitnessSync(cameraDir, path.join(witnessDir, 'witness.json'));

  const service = createBackupRetentionService({
    getOwner: req => req.auth?.user?.role === 'owner' && !req.auth.user.disabled ? ACTOR : null,
    isOwnerLive: actor => actor?.userId === 'owner-1',
    now: () => NOW,
    destinationConfig: {
      snapshot: () => ({
        enabled: true, state: 'available', revision: 'r'.repeat(64),
        destinations: [{ id: 'dest-a', label: 'Primary NAS', state: 'available', root: archiveDir }]
      }),
      openDestination: makeOpenDestination(archiveDir)
    },
    getCameraDestRoot: () => cameraDir,
    getCameraConfigState: () => 'idle',
    getCameraTargetConfig: () => ({
      dest: cameraDir, pythonBin: '/usr/bin/python3', scriptMode: 'module',
      zipappPath: null, zipappSha256: null, timezone: 'Etc/UTC',
      mountWitnessFile: cameraWitness
    }),
    restoreStagingDir: restoreDir,
    scheduleStateDir,
    cameraScratchDirs: [scratchDir],
    auditDir,
    repoRoot: REPO_ROOT,
    excludedRoots: [auditDir],
    ...overrides
  });
  return { archiveDir, cameraDir, auditDir, restoreDir, scratchDir, scheduleStateDir, cam, service };
}

beforeEach(() => {
  root = cleanup.trackTempDir(path.join(os.tmpdir(), 'retention-apply-http-'));
});
afterEach(() => {
  cleanup.cleanupTempDirs();
});

describe('POST /api/backup/retention/apply authorization and runtime guards', () => {
  test.each([
    [OWNER, true, false, 200],
    [{ id: 'k', role: 'keeper' }, true, false, 403],
    [OWNER, true, true, 403],
    [null, true, false, 403],
    [OWNER, false, false, 403],
    [{ ...OWNER, disabled: true }, true, false, 403]
  ])('authorization gate enforces Owner-only local auth without Demo Mode %#', async (user, localAuthEnabled, isDemoScope, expected) => {
    const decision = decideApplicationAccess({ method: 'POST', path: APPLY_URL, user, localAuthEnabled, isDemoScope });
    expect(decision.allowed).toBe(expected === 200);
    const app = buildApp({ preview: async () => ({}), apply: async () => ({ status: 'noop' }) },
      { user, localAuthEnabled, isDemoScope });
    const res = await request(app).post(APPLY_URL).send({ policy: { keep_last: 1 }, confirm_preview_digest: 'a'.repeat(64) });
    expect(res.status).toBe(expected);
    expect(res.headers['cache-control']).toBe(expected === 200 ? 'private, no-store' : 'no-store');
  });

  test('refuses apply in restored installation read-only mode (boolean and callback) with zero deletions', async () => {
    for (const restoredInstallation of [true, () => true]) {
      const { archiveDir, service } = buildRealFixture({ restoredInstallation });
      const app = buildApp(service);
      const prev = await request(app).post(PREVIEW_URL).send({ policy: { keep_last: 1 } });
      expect(prev.status).toBe(200);
      const res = await request(app).post(APPLY_URL).send({
        policy: { keep_last: 1 }, confirm_preview_digest: prev.body.preview_digest
      });
      expect(res.status).toBe(403);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.body.code).toBe('BACKUP_RETENTION_RESTORED_READ_ONLY');
      expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.zip`))).toBe(true);
    }
  });

  test('router handles preview-only service stubs and maps every status code cleanly', async () => {
    const app = buildApp({ preview: async () => ({}) });
    const res = await request(app).post(APPLY_URL).send({});
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('BACKUP_RETENTION_APPLY_UNAVAILABLE');
    expect(statusFor('BACKUP_RETENTION_CONFIRMATION_REQUIRED')).toBe(400);
    expect(statusFor('BACKUP_RETENTION_RESTORED_READ_ONLY')).toBe(403);
    expect(statusFor('BACKUP_RETENTION_PREVIEW_STALE')).toBe(409);
    expect(statusFor('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT')).toBe(409);
    expect(statusFor('BACKUP_RETENTION_ACTIVE_CONTENTION')).toBe(409);
    expect(statusFor('BACKUP_RETENTION_LOCK_HELD')).toBe(409);
    expect(statusFor('BACKUP_RETENTION_SCOPE_FAIL_CLOSED')).toBe(409);
    expect(statusFor('BACKUP_RETENTION_DISK_FULL')).toBe(507);
    expect(statusFor('BACKUP_RETENTION_APPLY_PARTIAL')).toBe(503);
  });
});

describe('POST /api/backup/retention/apply end-to-end safety and audit', () => {
  test('happy path prunes archives and hardlinked camera points, protects pins/anchors, writes 0600 audit, and leaks zero host paths', async () => {
    const { archiveDir, cameraDir, auditDir, cam, service } = buildRealFixture();
    const app = buildApp(service);
    const body = {
      policy: { keep_last: 1 },
      pinned_point_ids: [ID2],
      active_restore_anchors: ['unused-anchor']
    };
    const prev = await request(app).post(PREVIEW_URL).send(body);
    expect(prev.status).toBe(200);
    expect(prev.body.totals.candidate_points).toBe(2); // ID1 archive + cam.oldId

    const applied = await request(app).post(APPLY_URL).send({
      ...body, confirm_preview_digest: prev.body.preview_digest
    });
    expect(applied.status).toBe(200);
    expect(applied.headers['cache-control']).toBe('private, no-store');
    expect(JSON.stringify(applied.body)).not.toContain(root);
    expect(applied.body).toMatchObject({
      contract_version: 1, read_only: false, automatic_deletion_enabled: false,
      status: 'applied', preview_digest: prev.body.preview_digest, audit_persisted: true,
      totals: { scopes_applied: 2, deleted_points: 2, failed_points: 0, surviving_verified: 3 }
    });

    // ID1 deleted, pinned ID2 and latest ID3 preserved intact
    expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.zip`))).toBe(false);
    expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.receipt.json`))).toBe(false);
    expect(fs.existsSync(path.join(archiveDir, `scheduled-backup-${ID2}.zip`))).toBe(true);
    expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID3}.zip`))).toBe(true);

    // Old camera point deleted, surviving shared hardlinked frame intact with nlink === 1
    expect(fs.existsSync(path.join(cameraDir, `point-${cam.oldId}`))).toBe(false);
    const survivingShared = path.join(cameraDir, `point-${cam.latestId}`, 'frames/2025/01/01/terra_20250101000000.jpg');
    expect(fs.readFileSync(survivingShared, 'utf8')).toBe('shared-camera-frame');
    expect(fs.statSync(survivingShared).nlink).toBe(1);

    // Durable mode-0600 audit file exists and contains exact record with zero host paths
    const auditFile = path.join(auditDir, AUDIT_FILE);
    expect(fs.statSync(auditFile).mode & 0o7777).toBe(0o600);
    expect(fs.readFileSync(auditFile, 'utf8')).not.toContain(root);
    const records = createBackupRetentionAuditStore({ auditDir }).readRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      apply_id: applied.body.apply_id, status: 'applied',
      preview_digest: prev.body.preview_digest, actor_id: 'owner-1', interface_kind: 'http'
    });

    // Second preview + apply with same policy now yields clean noop (0 candidates)
    const prev2 = await request(app).post(PREVIEW_URL).send(body);
    const noop = await request(app).post(APPLY_URL).send({
      ...body, confirm_preview_digest: prev2.body.preview_digest
    });
    expect(noop.status).toBe(200);
    expect(noop.body).toMatchObject({ status: 'noop', totals: { deleted_points: 0 } });
  });

  test('full-content bit-rot on surviving latest_verified archive refuses with 409 and ZERO deletions', async () => {
    const { archiveDir, service } = buildRealFixture();
    const app = buildApp(service);
    const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
    const prev = await request(app).post(PREVIEW_URL).send(body);
    expect(prev.body.totals.candidate_points).toBe(2);

    // Flip 1 byte in surviving latest archive ID3 preserving exact byte length (receipt_metadata_only misses this!)
    const latestZip = path.join(archiveDir, `backup-delivery-${ID3}.zip`);
    const bytes = Buffer.from(fs.readFileSync(latestZip));
    bytes[0] = bytes[0] ^ 0xff;
    fs.writeFileSync(latestZip, bytes, { mode: 0o600 });

    const res = await request(app).post(APPLY_URL).send({
      ...body, confirm_preview_digest: prev.body.preview_digest
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT');
    // ZERO deletions occurred!
    expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.zip`))).toBe(true);
    expect(fs.existsSync(path.join(archiveDir, `scheduled-backup-${ID2}.zip`))).toBe(true);
  });

  test('stale preview_digest (after inventory change or mismatch) fails closed with 409 and ZERO deletions', async () => {
    const { archiveDir, service } = buildRealFixture();
    const app = buildApp(service);
    const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
    const prev = await request(app).post(PREVIEW_URL).send(body);

    // New archive lands after preview -> preview_digest is now stale!
    writeArchivePoint(archiveDir, ID4, 'archive-four', '2026-01-12T00:00:00.000Z');
    const res = await request(app).post(APPLY_URL).send({
      ...body, confirm_preview_digest: prev.body.preview_digest
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('BACKUP_RETENTION_PREVIEW_STALE');
    expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.zip`))).toBe(true);
  });

  test('blocks apply during active restore.lock, C14 camera flock, C09 pending delivery, and C10 active scheduled run', async () => {
    // 1. Active restore.lock
    {
      const { archiveDir, restoreDir, service } = buildRealFixture();
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      fs.writeFileSync(path.join(restoreDir, 'restore.lock'), JSON.stringify({ jobId: ID1 }), { mode: 0o600 });
      fs.writeFileSync(path.join(restoreDir, `restore-job-${ID1}.json`),
        JSON.stringify({ id: ID1, status: 'running', sha256: 'a'.repeat(64) }), { mode: 0o600 });
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_ACTIVE_CONTENTION');
      expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.zip`))).toBe(true);
    }

    // 2. Real active kernel flock on C14 .c14-restore.lock
    {
      const { cameraDir, scratchDir, cam, service } = buildRealFixture();
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['raw_camera_media'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const lockFile = path.join(scratchDir, '.c14-restore.lock');
      fs.writeFileSync(lockFile, '', { mode: 0o600 });
      fs.writeFileSync(path.join(scratchDir, 'restore-receipt.json'),
        JSON.stringify({ run_id: cam.latestId, manifest_sha256: 'a'.repeat(64) }), { mode: 0o600 });
      fs.writeFileSync(path.join(scratchDir, 'merge-journal.json'),
        JSON.stringify({ status: 'completed' }), { mode: 0o600 });
      const holder = spawn('python3', ['-c',
        'import fcntl, sys; f=open(sys.argv[1]); fcntl.flock(f, fcntl.LOCK_EX|fcntl.LOCK_NB); print("go", flush=True); sys.stdin.read()',
        lockFile], { stdio: ['pipe', 'pipe', 'pipe'] });
      try {
        await new Promise((resolve, reject) => {
          holder.stdout.once('data', resolve);
          holder.once('error', reject);
        });
        const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('BACKUP_RETENTION_ACTIVE_CONTENTION');
        expect(fs.existsSync(path.join(cameraDir, `point-${cam.oldId}`))).toBe(true);
      } finally {
        holder.stdin.end();
        await new Promise(resolve => holder.once('close', resolve));
      }
    }

    // 3. C09 pending delivery & C10 active scheduled cycle
    for (const overrides of [
      { destinationJournal: { status: () => ({}), listPending: () => [{ attemptId: ID1 }] } },
      { inspectScheduleStatus: () => ({ state: 'running', active_run: { cycle_id: ID1 } }) },
      { inspectScheduleStatus: () => ({ state: 'reconciliation-required', reconciliation_latched: true }) }
    ]) {
      const { archiveDir, service } = buildRealFixture(overrides);
      const app = buildApp(service);
      const res = await request(app).post(APPLY_URL).send({
        policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: 'a'.repeat(64)
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_ACTIVE_CONTENTION');
      expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.zip`))).toBe(true);
    }
  });

  test('mid-apply ENOSPC and I/O errors stop safely, keep remaining points intact, return sanitized partial_apply, and persist audit', async () => {
    let calls = 0;
    const { archiveDir, auditDir, service } = buildRealFixture({
      unlinkArchiveFn: args => {
        calls++;
        if (calls === 2) throw Object.assign(new Error('/secret/disk/full'), { code: 'BACKUP_RETENTION_DISK_FULL', status: 507 });
        return require('../lib/backup-retention-apply').unlinkPinnedArchivePoint(args);
      }
    });
    const app = buildApp(service);
    const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
    const prev = await request(app).post(PREVIEW_URL).send(body);
    const res = await request(app).post(APPLY_URL).send({
      ...body, confirm_preview_digest: prev.body.preview_digest
    });
    expect(res.status).toBe(507);
    expect(res.body.code).toBe('BACKUP_RETENTION_DISK_FULL');
    expect(res.body.partial_apply).toMatchObject({
      status: 'partial_failure', audit_persisted: true,
      totals: { deleted_points: 1, failed_points: 1 }
    });
    expect(JSON.stringify(res.body)).not.toContain('/secret');
    expect(JSON.stringify(res.body)).not.toContain(root);
    // ID1 deleted, ID2 (failed) and ID3 (latest) intact!
    expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.zip`))).toBe(false);
    expect(fs.existsSync(path.join(archiveDir, `scheduled-backup-${ID2}.zip`))).toBe(true);
    expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID3}.zip`))).toBe(true);
    const records = createBackupRetentionAuditStore({ auditDir }).readRecords();
    expect(records[0]).toMatchObject({ status: 'partial_failure', error_code: 'BACKUP_RETENTION_DISK_FULL' });
  });

  test('revoked Owner mid-apply stops further deletions and returns 403 while recording partial audit', async () => {
    let archiveDirRef = null;
    const { archiveDir, auditDir, service } = buildRealFixture({
      isOwnerLive: () => {
        // Passes entry, preflight, intent, and candidate 1; revoked once ID1 pair unlink finishes (before ID2)!
        if (!archiveDirRef) return true;
        if (fs.existsSync(path.join(archiveDirRef, `backup-delivery-${ID1}.zip`))) return true;
        const jPath = path.join(archiveDirRef, '.retention-archive-journal.json');
        if (fs.existsSync(jPath)) {
          try { if (JSON.parse(fs.readFileSync(jPath, 'utf8')).state === 'retiring_point') return true; }
          catch (_) { return true; }
        }
        return false;
      }
    });
    archiveDirRef = archiveDir;
    const app = buildApp(service);
    const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
    const prev = await request(app).post(PREVIEW_URL).send(body);
    const res = await request(app).post(APPLY_URL).send({
      ...body, confirm_preview_digest: prev.body.preview_digest
    });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('BACKUP_RETENTION_AUTHORITY_REQUIRED');
    // Revoked 403 NEVER leaks partial_apply point IDs/hashes/labels — only minimal audit_reference!
    expect(res.body.partial_apply).toBeUndefined();
    expect(res.body.audit_reference).toMatchObject({ status: 'partial_failure', audit_persisted: true });
    expect(JSON.stringify(res.body)).not.toContain(ID1);
    // ID1 deleted, ID2 + ID3 preserved
    expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.zip`))).toBe(false);
    expect(fs.existsSync(path.join(archiveDir, `scheduled-backup-${ID2}.zip`))).toBe(true);
    expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID3}.zip`))).toBe(true);
    expect(createBackupRetentionAuditStore({ auditDir }).readRecords().length).toBeGreaterThanOrEqual(1);
  });

  test('single-flight contention, config drift, invalid configs, missing audit store, and partial camera failure', async () => {
    // Missing audit dir fails closed with 503
    {
      const { service } = buildRealFixture({ auditDir: null });
      const res = await request(buildApp(service)).post(APPLY_URL).send({
        policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: 'a'.repeat(64)
      });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('BACKUP_RETENTION_AUDIT_UNAVAILABLE');
    }

    // Invalid destination config fails closed with 409
    {
      const { service } = buildRealFixture({
        destinationConfig: { snapshot: () => ({ state: 'invalid-configuration' }) }
      });
      const res = await request(buildApp(service)).post(APPLY_URL).send({
        policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: 'a'.repeat(64)
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
    }

    // Invalid camera config fails closed with 409
    {
      const { service } = buildRealFixture({ getCameraConfigState: () => 'invalid_configuration' });
      const res = await request(buildApp(service)).post(APPLY_URL).send({
        policy: { keep_last: 1 }, categories: ['raw_camera_media'], confirm_preview_digest: 'a'.repeat(64)
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
    }

    // Config revision drift under lock -> 409 stale
    {
      let calls = 0;
      const archiveDir = mkPrivateDir('drift-arch');
      writeArchivePoint(archiveDir, ID1, 'x', '2026-01-01T00:00:00.000Z');
      const { service } = buildRealFixture({
        destinationConfig: {
          snapshot: () => ({
            enabled: true, state: 'available', revision: ++calls === 1 ? 'a'.repeat(64) : 'b'.repeat(64),
            destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: archiveDir }]
          }),
          openDestination: makeOpenDestination(archiveDir)
        }
      });
      const res = await request(buildApp(service)).post(APPLY_URL).send({
        policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: 'a'.repeat(64)
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_PREVIEW_STALE');
    }

    // Mid-apply partial camera failure (session opens cleanly, authorizeRetire hits partial failure)
    {
      const { cam, service } = buildRealFixture({
        openCameraSessionFn: async () => ({
          survivingPointsVerified: 1,
          isAlive: () => true,
          assertAlive: () => {},
          awaitReadyForPoint: async id => ({ event: 'ready_for_point', run_id: id }),
          revalidateSurvivors: async () => true,
          authorizeRetire: async () => {
            throw Object.assign(new Error('partial'), {
              code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503,
              partialCameraResult: {
                ok: false, partial: true, mutated: true, surviving_points_verified: 1,
                deleted_points: [{ run_id: cam.oldId, manifest_sha256: 'a'.repeat(64), reclaimed_bytes: 50, preserved_shared_links: 1 }],
                failed_points: [{ run_id: 'f'.repeat(32), manifest_sha256: 'b'.repeat(64), error_code: 'PRUNE_IO_FAILED' }],
                preserved_points: [{ run_id: 'e'.repeat(32), manifest_sha256: 'c'.repeat(64), reason: 'aborted_after_prior_error' }],
                reclaimed_bytes: 50, preserved_shared_links: 1
              }
            });
          },
          finish: async () => {},
          abort: async () => {}
        })
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['raw_camera_media'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('BACKUP_RETENTION_APPLY_PARTIAL');
      expect(res.body.partial_apply.totals).toMatchObject({ deleted_points: 1, failed_points: 1, reclaimed_bytes: 50 });
    }

    // Single-flight contention rejects concurrent apply with 503
    {
      let release;
      const blocker = new Promise(resolve => { release = resolve; });
      const { service } = buildRealFixture({
        inspectActiveRestoreAnchorsFn: async () => { await blocker; return { appAnchors: [], cameraAnchors: [] }; }
      });
      const first = service.apply({ auth: { user: OWNER } }, {
        policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: 'a'.repeat(64)
      });
      await expect(service.apply({ auth: { user: OWNER } }, {
        policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: 'a'.repeat(64)
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
      release();
      await expect(first).rejects.toMatchObject({ code: 'BACKUP_RETENTION_PREVIEW_STALE' });
    }
  });

  test('covers multi-destination lock rollback, not-configured noop, archive error preserving camera, camera failure, and post-delete audit failure', async () => {
    // 1. Multi-destination: 2nd destination unavailable or lock-held releases 1st destination cleanly
    {
      const d1 = mkPrivateDir('multi-1');
      const d2 = mkPrivateDir('multi-2');
      const { service } = buildRealFixture({
        destinationConfig: {
          snapshot: () => ({
            enabled: true, state: 'available', revision: 'r'.repeat(64),
            destinations: [
              { id: 'dest-z', label: 'Z', state: 'available', root: d1 },
              { id: 'dest-a', label: 'A', state: 'unavailable', root: d2 }
            ]
          }),
          openDestination: d => makeOpenDestination(d.root)()
        }
      });
      const res = await request(buildApp(service)).post(APPLY_URL).send({
        policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: 'a'.repeat(64)
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');

      // Lock fails on 2nd destination -> 1st destination lock released
      let lockCount = 0;
      const { service: lockSvc } = buildRealFixture({
        destinationConfig: {
          snapshot: () => ({
            enabled: true, state: 'available', revision: 'r'.repeat(64),
            destinations: [
              { id: 'dest-a', label: 'A', state: 'available', root: d1 },
              { id: 'dest-b', label: 'B', state: 'available', root: d2 }
            ]
          }),
          openDestination: d => makeOpenDestination(d.root)()
        },
        acquireLockFn: () => {
          lockCount++;
          if (lockCount === 2) throw Object.assign(new Error('held'), { code: 'BACKUP_RETENTION_LOCK_HELD', status: 409 });
          return true;
        }
      });
      const lockRes = await request(buildApp(lockSvc)).post(APPLY_URL).send({
        policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: 'a'.repeat(64)
      });
      expect(lockRes.status).toBe(409);
      expect(lockRes.body.code).toBe('BACKUP_RETENTION_LOCK_HELD');
    }

    // 2. Disabled/empty destination config applies clean noop when digest matches
    {
      const { service } = buildRealFixture({
        destinationConfig: { snapshot: () => ({ enabled: false }) }
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('noop');
    }

    // 3. Archive partialUnlink error aborts remaining archive candidate AND preserves camera candidates
    {
      const { cameraDir, cam, service } = buildRealFixture({
        unlinkArchiveFn: () => {
          throw Object.assign(new Error('eio'), {
            code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503,
            partialUnlink: true, reclaimedBytes: 12
          });
        }
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 } };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('BACKUP_RETENTION_APPLY_PARTIAL');
      expect(res.body.partial_apply.totals.reclaimed_bytes).toBe(12);
      // Camera candidate was preserved because archive failed first!
      expect(fs.existsSync(path.join(cameraDir, `point-${cam.oldId}`))).toBe(true);
    }

    // 4. Camera non-partial failure on apply (after session preflight passes) preserves exact 409 error code
    {
      const { service } = buildRealFixture({
        openCameraSessionFn: async () => ({
          survivingPointsVerified: 1,
          isAlive: () => true,
          assertAlive: () => {},
          awaitReadyForPoint: async id => ({ event: 'ready_for_point', run_id: id }),
          revalidateSurvivors: async () => true,
          authorizeRetire: async () => {
            throw Object.assign(new Error('bitrot'), { code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
          },
          finish: async () => {},
          abort: async () => {}
        })
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['raw_camera_media'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT');
      expect(res.body.partial_apply).toBeUndefined();
    }

    // 5. Camera authority revoked right before camera prune (after verifyOnly) -> 403 and preserves camera candidate
    {
      let checks = 0;
      const { cameraDir, cam, service } = buildRealFixture({
        isOwnerLive: () => ++checks <= 3
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['raw_camera_media'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      checks = 0;
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('BACKUP_RETENTION_AUTHORITY_REQUIRED');
      expect(fs.existsSync(path.join(cameraDir, `point-${cam.oldId}`))).toBe(true);
    }

    // 6. Post-deletion audit persistence failure surfaces 503 + audit_persisted: false
    {
      const { service } = buildRealFixture({
        auditStore: {
          recordIntent: () => ({}),
          recordOutcome: () => { throw new Error('audit disk broken'); }
        }
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('BACKUP_RETENTION_AUDIT_UNAVAILABLE');
      expect(res.body.partial_apply).toMatchObject({ audit_persisted: false });
    }

    // 7. Missing camera targetConfig fails closed with 503 before any deletion
    {
      const { archiveDir, service } = buildRealFixture({ getCameraTargetConfig: () => null });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 } };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('BACKUP_RETENTION_APPLY_UNAVAILABLE');
      expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.zip`))).toBe(true);
    }

    // 8. Throwing getters on destinationConfig / camera config fail closed cleanly,
    //    and confirming a fail-closed preview digest is still refused with 409!
    {
      const { archiveDir, service } = buildRealFixture();
      fs.writeFileSync(path.join(archiveDir, 'stray-unexpected.txt'), 'corrupt', { mode: 0o600 });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      expect(prev.body.status).toBe('fail_closed');
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
    }
    {
      let snapCalls = 0;
      const archiveDir = mkPrivateDir('snap-throw');
      writeArchivePoint(archiveDir, ID1, 'x', '2026-01-01T00:00:00.000Z');
      const { service } = buildRealFixture({
        destinationConfig: {
          snapshot: () => {
            if (++snapCalls === 1) {
              return { enabled: true, state: 'available', revision: 'r'.repeat(64),
                destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: archiveDir }] };
            }
            throw new Error('snapshot broke under lock');
          },
          openDestination: makeOpenDestination(archiveDir)
        }
      });
      const res = await request(buildApp(service)).post(APPLY_URL).send({
        policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: 'a'.repeat(64)
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_PREVIEW_STALE');
    }
    {
      const { service } = buildRealFixture({
        getCameraConfigState: () => { throw new Error('boom'); }
      });
      const res = await request(buildApp(service)).post(APPLY_URL).send({
        policy: { keep_last: 1 }, categories: ['raw_camera_media'], confirm_preview_digest: 'a'.repeat(64)
      });
      expect(res.status).toBe(409);
    }
    {
      const { service } = buildRealFixture({
        getCameraTargetConfig: () => { throw new Error('boom'); }
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['raw_camera_media'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(503);
    }
    {
      // Router safely sanitizes malformed partialApply shapes without crashing or leaking
      const app = buildApp({
        preview: async () => ({}),
        apply: async () => {
          throw Object.assign(new Error('raw'), {
            code: 'BACKUP_RETENTION_APPLY_PARTIAL',
            partialApply: { apply_id: 1, status: 2, preview_digest: 3, totals: null, scopes: 'bad' }
          });
        }
      });
      const res = await request(app).post(APPLY_URL).send({});
      expect(res.status).toBe(503);
      expect(res.body.partial_apply).toEqual({
        apply_id: '', status: 'partial_failure', preview_digest: '',
        audit_persisted: false, totals: null, scopes: []
      });
    }
    {
      const { service } = buildRealFixture({
        destinationConfig: { snapshot: () => { throw new Error('boom'); } }
      });
      const res = await request(buildApp(service)).post(APPLY_URL).send({
        policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: 'a'.repeat(64)
      });
      expect(res.status).toBe(409);
    }
    // 9. Explicit destination_ids selection (known + unknown), latestScheduledAttemptId pinning, and ENOSPC on audit recordOutcome
    {
      const { archiveDir, service } = buildRealFixture({
        inspectScheduleStatus: () => ({
          state: 'ready',
          latest_verified_cycle: { attempt_id: ID2, track1: { destination_id: 'dest-a' }, track2: { run_id: 'f'.repeat(32) } }
        })
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['application_archives'], destination_ids: ['dest-a'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      expect(prev.body.scopes[0].protected_points.map(p => p.point_id)).toContain(ID2);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(200);
      expect(res.body.totals.deleted_points).toBe(1);
      expect(fs.existsSync(path.join(archiveDir, `scheduled-backup-${ID2}.zip`))).toBe(true);

      // Unknown explicit destination_id fails closed with 409
      const badDest = await request(app).post(APPLY_URL).send({
        policy: { keep_last: 1 }, categories: ['application_archives'],
        destination_ids: ['missing-dest'], confirm_preview_digest: 'a'.repeat(64)
      });
      expect(badDest.status).toBe(409);
      expect(badDest.body.code).toBe('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
    }
    {
      // Post-deletion audit persistence ENOSPC returns 507 with audit_persisted: false
      const { service } = buildRealFixture({
        auditStore: {
          recordIntent: () => ({}),
          recordOutcome: () => { throw Object.assign(new Error('full'), { code: 'BACKUP_RETENTION_DISK_FULL', status: 507 }); }
        }
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(507);
      expect(res.body.code).toBe('BACKUP_RETENTION_DISK_FULL');
      expect(res.body.partial_apply).toMatchObject({ audit_persisted: false });
    }
  }, 30000);

  test('review regressions: enforces restore/scratch inspection, scrubs zero-candidate destinations and camera before first unlink, catches mid-scrub pin drift, and tracks mid-point camera mutations', async () => {
    // A. Camera apply without configured cameraScratchDirs refuses fail-closed (ZERO deletions!)
    {
      const { cameraDir, cam, service } = buildRealFixture({ cameraScratchDirs: [] });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['raw_camera_media'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
      expect(fs.existsSync(path.join(cameraDir, `point-${cam.oldId}`))).toBe(true);
    }

    // B. Archive apply without restoreStagingDir refuses fail-closed (ZERO deletions!)
    {
      const { archiveDir, service } = buildRealFixture({ restoreStagingDir: null });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
      expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.zip`))).toBe(true);
    }

    // C. Combined archive + camera apply: surviving camera bit-rot fails in --verify-only BEFORE ANY archive is unlinked!
    {
      const { archiveDir, cameraDir, cam, service } = buildRealFixture();
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 } };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      // Corrupt surviving latest camera frame preserving size + mtime
      const frame = path.join(cameraDir, `point-${cam.latestId}`, 'frames/2025/01/01/terra_20250101000002.jpg');
      const mtime = fs.statSync(frame).mtime;
      fs.writeFileSync(frame, 'CORRUPT-camera-fram', { mode: 0o600 });
      fs.utimesSync(frame, mtime, mtime);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT');
      // ZERO archive deletions AND ZERO camera deletions!
      expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.zip`))).toBe(true);
      expect(fs.existsSync(path.join(cameraDir, `point-${cam.oldId}`))).toBe(true);
    }

    // D. Two archive destinations where dest-b has 0 candidates (1 sole survivor) with bit-rot refuses BEFORE deleting dest-a candidates!
    {
      const d1 = mkPrivateDir('two-dest-a');
      const d2 = mkPrivateDir('two-dest-b');
      writeArchivePoint(d1, ID1, 'a-old', '2026-01-01T00:00:00.000Z', { destId: 'dest-a' });
      writeArchivePoint(d1, ID2, 'a-new', '2026-01-10T00:00:00.000Z', { destId: 'dest-a' });
      writeArchivePoint(d2, ID3, 'b-sole', '2026-01-10T00:00:00.000Z', { destId: 'dest-b' });
      const { service } = buildRealFixture({
        destinationConfig: {
          snapshot: () => ({
            enabled: true, state: 'available', revision: 'r'.repeat(64),
            destinations: [
              { id: 'dest-a', label: 'A', state: 'available', root: d1 },
              { id: 'dest-b', label: 'B', state: 'available', root: d2 }
            ]
          }),
          openDestination: d => makeOpenDestination(d.root)()
        }
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      // Corrupt sole survivor in dest-b preserving exact byte length
      const solePath = path.join(d2, `backup-delivery-${ID3}.zip`);
      const soleBytes = Buffer.from(fs.readFileSync(solePath));
      soleBytes[10] ^= 0xff;
      fs.writeFileSync(solePath, soleBytes, { mode: 0o600 });
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT');
      // ZERO deletions in dest-a!
      expect(fs.existsSync(path.join(d1, `backup-delivery-${ID1}.zip`))).toBe(true);
    }

    // E. New pin added to .retention-pins.json DURING archive scrub is caught by post-scrub revalidation (409 STALE, ZERO deletions!)
    {
      let yields = 0;
      let injectPinAt = Infinity;
      const { archiveDir, service } = buildRealFixture({
        yieldEvery: 1,
        yieldFn: async () => {
          yields++;
          if (yields === injectPinAt) {
            fs.writeFileSync(path.join(archiveDir, '.retention-pins.json'),
              JSON.stringify({ version: 1, pinned_point_ids: [ID1] }), { mode: 0o600 });
          }
        }
      });
      // Replace ID3 with >256 KiB archive so scrub yields cleanly after inventory
      writeArchivePoint(archiveDir, ID3, 'Z'.repeat(300 * 1024), '2026-01-10T00:00:00.000Z');
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      expect(prev.status).toBe(200);
      const previewYields = yields;
      yields = 0;
      // Fire pin creation right during scrubSurvivingArchivePointAsync (strictly after inspectArchiveAsync completes!)
      injectPinAt = previewYields + 1;
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_PREVIEW_STALE');
      expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.zip`))).toBe(true);
    }

    // E2. Config revision changing DURING scrub is caught by post-scrub verifyConfigUnchanged (409 STALE, ZERO deletions!)
    {
      let snapCalls = 0;
      const d = mkPrivateDir('post-scrub-drift');
      writeArchivePoint(d, ID1, 'a-old', '2026-01-01T00:00:00.000Z');
      writeArchivePoint(d, ID2, 'a-new', '2026-01-10T00:00:00.000Z');
      const { service } = buildRealFixture({
        destinationConfig: {
          snapshot: () => ({
            enabled: true, state: 'available',
            // Calls 1 (preview), 2 (apply resolve), 3 (pre-scrub verify) return 'a'; call 4 (post-scrub verify) returns 'b'!
            revision: ++snapCalls <= 3 ? 'a'.repeat(64) : 'b'.repeat(64),
            destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: d }]
          }),
          openDestination: makeOpenDestination(d)
        }
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_PREVIEW_STALE');
      expect(fs.existsSync(path.join(d, `backup-delivery-${ID1}.zip`))).toBe(true);
    }

    // F. Mid-first-point camera partial mutation (deleted_points=[], mutated=true, reclaimed_bytes>0) surfaces partial_apply!
    {
      const { cam, service } = buildRealFixture({
        openCameraSessionFn: async () => ({
          survivingPointsVerified: 1,
          isAlive: () => true,
          assertAlive: () => {},
          awaitReadyForPoint: async id => ({ event: 'ready_for_point', run_id: id }),
          revalidateSurvivors: async () => true,
          authorizeRetire: async () => {
            throw Object.assign(new Error('disk full'), {
              code: 'BACKUP_RETENTION_DISK_FULL', status: 507,
              partialCameraResult: {
                ok: false, partial: true, mutated: true, surviving_points_verified: 1,
                deleted_points: [],
                failed_points: [{ run_id: cam.oldId, manifest_sha256: 'a'.repeat(64), error_code: 'DISK_FULL' }],
                preserved_points: [], reclaimed_bytes: 120, preserved_shared_links: 1
              }
            });
          },
          finish: async () => {},
          abort: async () => {}
        })
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['raw_camera_media'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(507);
      expect(res.body.code).toBe('BACKUP_RETENTION_DISK_FULL');
      expect(res.body.partial_apply).toMatchObject({
        status: 'partial_failure', audit_persisted: true,
        totals: { deleted_points: 0, failed_points: 1, reclaimed_bytes: 120 }
      });
    }

    // G. Combined archive + camera apply where camera has 0 local candidates (only 1 sole survivor) with bit-rot STILL blocks archive deletion!
    {
      const { archiveDir, cameraDir, cam, service } = buildRealFixture();
      // Delete cam.oldId up front so camera scope has ONLY 1 point (sole survivor, 0 candidates)
      fs.rmSync(path.join(cameraDir, `point-${cam.oldId}`), { recursive: true, force: true });
      fs.unlinkSync(path.join(cameraDir, `receipt-${cam.oldId}.json`));
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 } };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      expect(prev.body.scopes.find(s => s.category === 'raw_camera_media').candidates).toHaveLength(0);
      expect(prev.body.scopes.find(s => s.category === 'application_archives').candidates).toHaveLength(2);
      // Corrupt sole surviving camera frame preserving size + mtime
      const frame = path.join(cameraDir, `point-${cam.latestId}`, 'frames/2025/01/01/terra_20250101000002.jpg');
      const mtime = fs.statSync(frame).mtime;
      fs.writeFileSync(frame, 'CORRUPT-camera-fram', { mode: 0o600 });
      fs.utimesSync(frame, mtime, mtime);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT');
      // ZERO archive deletions occurred!
      expect(fs.existsSync(path.join(archiveDir, `backup-delivery-${ID1}.zip`))).toBe(true);
    }
  }, 30000);
});
