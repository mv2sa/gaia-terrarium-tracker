'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const express = require('express');
const request = require('supertest');
const createTempDirCleanup = require('./temp-dir-cleanup');
const { createBackupRetentionService } = require('../lib/services/backup-retention');
const { createBackupRetentionRouter } = require('../routes/backup-retention');
const { createBackupRetentionAuditStore, AUDIT_FILE } = require('../lib/backup-retention-audit');
const {
  acquireDirectoryFence, acquireDestinationSharedFence, acquireRestoreStagingSharedFence
} = require('../lib/backup-retention-fences');
const { verifySurvivingArchiveRestoreEquivalentAsync } = require('../lib/backup-retention-archive-verify');
const { openCameraPruneSession, parsePartialCameraResult } = require('../lib/backup-retention-camera-session');
const { computeCameraPrunePlanSha256 } = require('../lib/backup-retention-preview');
const { createBackupScheduleJournal } = require('../lib/backup-schedule-journal');
const { publishScheduledAppArchive } = require('../lib/backup-schedule-publication');
const { createBackupDestinationConfig } = require('../lib/backup-destination-config');
const { TABLES, DESCRIPTORS, COMPANION_PATH, CLASSES } = require('../lib/sensor-authority-dla/archive-contract');
const { hashTable, hashOverallRoot, sha256: dlaSha256 } = require('../lib/sensor-authority-dla/evidence');
const { canonicalCompanionArchiveV2, canonicalBytes } = require('../lib/sensor-logical-series-v2-canonical');
const { buildStoredZipSync, buildValidSelectiveArchiveSync, writeCameraMountWitnessSync } = require('./helpers/retention-valid-archive');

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

function mkDir(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  fs.chmodSync(dir, 0o700);
  return dir;
}

function writeArchive(dir, id, tag, verifiedAt, destId = 'dest-a') {
  const buf = buildValidSelectiveArchiveSync(id, { payload: tag });
  fs.writeFileSync(path.join(dir, `backup-delivery-${id}.zip`), buf, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, `backup-delivery-${id}.receipt.json`), JSON.stringify({
    version: 1, attempt_id: id, destination: { id: destId },
    source: { sha256: hash(buf), bytes: buf.length, archive_version: 2, encryption: 'plain', job_id: `job-${id.slice(-1)}` },
    verification: { outcome: 'verified', verified_at: verifiedAt }
  }), { mode: 0o600 });
  return buf;
}

function createRealCameraPoints(srcDir, dstDir, count = 3) {
  const runPy = (...args) => JSON.parse(execFileSync('/usr/bin/python3',
    ['-I', '-S', '-B', '-c',
      'import sys; sys.path.insert(0, sys.argv.pop(1)); from raw_camera_backup.cli import main; sys.exit(main(sys.argv[1:]))',
      REPO_ROOT, ...args], { encoding: 'utf8' }));
  fs.mkdirSync(path.join(srcDir, '2025/01/01'), { recursive: true, mode: 0o700 });
  const ids = [];
  for (let i = 0; i < count; i++) {
    fs.writeFileSync(path.join(srcDir, `2025/01/01/terra_2025010100000${i}.jpg`), `frame-${i}-data`);
    const b = runPy('backup', '--source-dir', srcDir, '--dest', dstDir, '--min-free-bytes', '0', '--min-free-inodes', '0');
    ids.push(b.receipt.run_id);
  }
  return ids;
}

function openDest(dir) {
  return () => {
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC);
    return { fd, assertPlacement: () => {}, close: () => fs.closeSync(fd) };
  };
}

function buildApp(service) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { user: OWNER }; next(); });
  app.use(createBackupRetentionRouter({ service }));
  return app;
}

beforeEach(() => {
  root = cleanup.trackTempDir(path.join(os.tmpdir(), 'retention-hardening-'));
});
afterEach(() => {
  cleanup.cleanupTempDirs();
});

describe('BW-C15-b hardening regressions (shared fences, persistent camera session, audit progress, 403 privacy)', () => {
  test('shared admission fences block C10 publication while retention holds destination LOCK_EX, and C10 schedule LOCK_EX blocks retention apply', async () => {
    const destDir = mkDir('fence-dest');
    const srcFile = path.join(root, 'source.zip');
    const zipBuf = buildValidSelectiveArchiveSync(ID1, { payload: 'c10-pub' });
    fs.writeFileSync(srcFile, zipBuf, { mode: 0o600 });

    const st = fs.lstatSync(destDir);
    const destCfg = createBackupDestinationConfig({
      env: {
        BACKUP_DESTINATIONS_ENABLED: '1',
        BACKUP_DESTINATIONS_JSON: JSON.stringify({
          version: 1,
          destinations: [{
            id: 'dest-a', label: 'Dest A', kind: 'local', root: destDir,
            expectedRoot: { dev: String(st.dev), ino: String(st.ino), uid: String(st.uid), mode: 0o700 },
            mount: null
          }]
        })
      }
    });
    const snap = destCfg.snapshot();
    expect(snap.state).toBe('available');

    // While retention holds exclusive lock on destDir, C10 publishScheduledAppArchive fails closed!
    const retLock = acquireDirectoryFence({ root: destDir, shared: false });
    try {
      await expect(publishScheduledAppArchive({
        cycleId: ID1, attemptId: ID2, scheduleDay: '2026-01-15',
        destination: snap.destinations[0], configRevision: snap.revision,
        sourcePath: srcFile, sourceSha256: hash(zipBuf), sourceBytes: zipBuf.length,
        categories: ['core'], generatedAt: '2026-01-15T00:00:00.000Z'
      })).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE' });
    } finally {
      retLock.close();
    }

    // While C10 schedule journal holds exclusive lock on scheduleStateDir, retention apply returns 409 ACTIVE_CONTENTION!
    const schedState = mkDir('c10-state');
    const archDir = mkDir('c10-arch');
    const restDir = mkDir('c10-rest');
    const auditDir = mkDir('c10-audit');
    writeArchive(archDir, ID1, 'a1', '2026-01-01T00:00:00.000Z');
    writeArchive(archDir, ID2, 'a2', '2026-01-10T00:00:00.000Z');

    const schedJournal = createBackupScheduleJournal({ stateDir: schedState, nowFn: () => NOW });
    schedJournal.load();
    const c10Lock = schedJournal.acquireLock({ cycleId: ID3, attemptId: ID4, nowMs: NOW });
    try {
      const service = createBackupRetentionService({
        getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
        destinationConfig: {
          snapshot: () => ({
            enabled: true, state: 'available', revision: 'a'.repeat(64),
            destinations: [{ id: 'dest-a', label: '/mnt/private-backup-label', state: 'available', root: archDir }]
          }),
          openDestination: openDest(archDir)
        },
        restoreStagingDir: restDir, scheduleStateDir: schedState, auditDir, repoRoot: REPO_ROOT
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BACKUP_RETENTION_ACTIVE_CONTENTION');
      expect(fs.existsSync(path.join(archDir, `backup-delivery-${ID1}.zip`))).toBe(true);
    } finally {
      schedJournal.releaseLock(c10Lock);
    }
  });

  test('rechecks pins on the FIRST candidate of destination B, persists planned_candidates + per-point progress, and strips destination_label', async () => {
    const destA = mkDir('multi-a');
    const destB = mkDir('multi-b');
    const restDir = mkDir('multi-rest');
    const auditDir = mkDir('multi-audit');
    writeArchive(destA, ID1, 'a1', '2026-01-01T00:00:00.000Z', 'dest-a');
    writeArchive(destA, ID2, 'a2', '2026-01-10T00:00:00.000Z', 'dest-a');
    writeArchive(destB, ID3, 'b1', '2026-01-01T00:00:00.000Z', 'dest-b');
    writeArchive(destB, ID4, 'b2', '2026-01-10T00:00:00.000Z', 'dest-b');

    const progressSnapshots = [];
    const realStore = createBackupRetentionAuditStore({ auditDir });
    const spyStore = {
      recordIntent: async rec => {
        progressSnapshots.push({ kind: 'intent', status: rec.status, planned: rec.scopes.map(s => s.planned_candidates.length) });
        return realStore.recordIntent(rec);
      },
      recordProgress: async (id, rec) => {
        const pending = rec.scopes.map(s => s.pending_point?.point_id || null).find(Boolean) || null;
        progressSnapshots.push({ kind: 'progress', status: rec.status, deleted: rec.totals.deleted_points, pending });
        return realStore.recordProgress(id, rec);
      },
      recordOutcome: async (id, rec) => realStore.recordOutcome(id, rec)
    };
    const origUnlink = require('../lib/backup-retention-apply').unlinkPinnedArchivePoint;
    let unlinks = 0;
    const service = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: {
        snapshot: () => ({
          enabled: true, state: 'available', revision: 'a'.repeat(64),
          destinations: [
            { id: 'dest-a', label: '/mnt/private-secret-a', state: 'available', root: destA },
            { id: 'dest-b', label: '/mnt/private-secret-b', state: 'available', root: destB }
          ]
        }),
        openDestination: d => openDest(d.root)()
      },
      restoreStagingDir: restDir, auditStore: spyStore, repoRoot: REPO_ROOT,
      unlinkArchiveFn: args => {
        const out = origUnlink(args);
        unlinks++;
        if (unlinks === 1) {
          // Pin destB's FIRST candidate (ID3) while destA finishes!
          fs.writeFileSync(path.join(destB, '.retention-pins.json'),
            JSON.stringify({ version: 1, pinned_point_ids: [ID3] }), { mode: 0o600 });
        }
        return out;
      }
    });

    const app = buildApp(service);
    const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
    const prev = await request(app).post(PREVIEW_URL).send(body);
    const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('BACKUP_RETENTION_APPLY_PARTIAL');
    // destA's ID1 deleted; destB's VERY FIRST candidate ID3 was preserved because pin drift was rechecked!
    expect(fs.existsSync(path.join(destA, `backup-delivery-${ID1}.zip`))).toBe(false);
    expect(fs.existsSync(path.join(destB, `backup-delivery-${ID3}.zip`))).toBe(true);
    // Durable intent persisted exact candidate plans BEFORE first deletion, pre-mutation pending checkpoint, and post-delete progress!
    expect(progressSnapshots[0]).toEqual({ kind: 'intent', status: 'in_progress', planned: [1, 1] });
    expect(progressSnapshots[1]).toEqual({ kind: 'progress', status: 'in_progress', deleted: 0, pending: ID1 });
    expect(progressSnapshots[2]).toEqual({ kind: 'progress', status: 'in_progress', deleted: 1, pending: null });
    // Sensitive destination labels stripped from both response and audit ledger!
    expect(JSON.stringify(res.body)).not.toContain('/mnt/private-secret');
    expect(fs.readFileSync(path.join(auditDir, AUDIT_FILE), 'utf8')).not.toContain('/mnt/private-secret');
  });

  test('counts fully unlinked archive pairs on post-unlink fsync failure, preserves single-file partial evidence, and emits minimal 403 audit_reference on post-apply Owner revocation', async () => {
    // 1. Both archive files unlinked then fsync ENOSPC -> deleted_points: 1 (sync_uncertain: true), reclaimed_bytes accurate!
    {
      const archDir = mkDir('fsync-arch');
      const restDir = mkDir('fsync-rest');
      const auditDir = mkDir('fsync-audit');
      writeArchive(archDir, ID1, 'a1', '2026-01-01T00:00:00.000Z');
      writeArchive(archDir, ID2, 'a2', '2026-01-05T00:00:00.000Z');
      writeArchive(archDir, ID3, 'a3', '2026-01-10T00:00:00.000Z');
      const origUnlink = require('../lib/backup-retention-apply').unlinkPinnedArchivePoint;
      const service = createBackupRetentionService({
        getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
        destinationConfig: {
          snapshot: () => ({
            enabled: true, state: 'available', revision: 'a'.repeat(64),
            destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: archDir }]
          }),
          openDestination: openDest(archDir)
        },
        restoreStagingDir: restDir, auditDir, repoRoot: REPO_ROOT,
        unlinkArchiveFn: args => {
          const out = origUnlink(args);
          const err = Object.assign(new Error('enospc'), {
            code: 'BACKUP_RETENTION_DISK_FULL', status: 507,
            partialUnlink: true, receiptUnlinked: true, archiveUnlinked: true,
            reclaimedBytes: out.reclaimed_bytes
          });
          throw err;
        }
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(507);
      expect(res.body.partial_apply.totals.deleted_points).toBe(1);
      expect(res.body.partial_apply.totals.reclaimed_bytes).toBeGreaterThan(0);
      expect(res.body.partial_apply.scopes[0].deleted_points[0]).toMatchObject({
        point_id: ID1, sync_uncertain: true
      });
    }

    // 2. Owner revoked right after successful apply returns HTTP 403 with minimal audit_reference (no point IDs/hashes)!
    {
      const archDir = mkDir('late-rev-arch');
      const restDir = mkDir('late-rev-rest');
      const auditDir = mkDir('late-rev-audit');
      writeArchive(archDir, ID1, 'a1', '2026-01-01T00:00:00.000Z');
      writeArchive(archDir, ID2, 'a2', '2026-01-10T00:00:00.000Z');
      let ownerLive = true;
      const origUnlink = require('../lib/backup-retention-apply').unlinkPinnedArchivePoint;
      const service = createBackupRetentionService({
        getOwner: () => ACTOR, isOwnerLive: () => ownerLive, now: () => NOW,
        destinationConfig: {
          snapshot: () => ({
            enabled: true, state: 'available', revision: 'a'.repeat(64),
            destinations: [{ id: 'dest-a', label: '/mnt/secret-dest', state: 'available', root: archDir }]
          }),
          openDestination: openDest(archDir)
        },
        restoreStagingDir: restDir, auditDir, repoRoot: REPO_ROOT,
        unlinkArchiveFn: args => {
          const out = origUnlink(args);
          // Revoke Owner AFTER unlink succeeds so final post-apply assertOwner throws 403!
          ownerLive = false;
          return out;
        }
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('BACKUP_RETENTION_AUTHORITY_REQUIRED');
      expect(res.body.partial_apply).toBeUndefined();
      expect(res.body.audit_reference).toMatchObject({ status: 'applied', audit_persisted: true });
      expect(typeof res.body.audit_reference.apply_id).toBe('string');
      expect(JSON.stringify(res.body)).not.toContain(ID1);
      expect(JSON.stringify(res.body)).not.toContain('/mnt/secret-dest');
    }
  });

  test('persistent camera session verifies sole-survivor camera scope accurately, fails closed if targetConfig missing, and enforces per-point Owner reauthorization', async () => {
    const archDir = mkDir('cam-sole-arch');
    const camSrc = mkDir('cam-sole-src');
    const camDir = mkDir('cam-sole-dst');
    const restDir = mkDir('cam-sole-rest');
    const scratchDir = mkDir('cam-sole-scratch');
    const auditDir = mkDir('cam-sole-audit');
    writeArchive(archDir, ID1, 'a1', '2026-01-01T00:00:00.000Z');
    writeArchive(archDir, ID2, 'a2', '2026-01-10T00:00:00.000Z');
    const [soleId] = createRealCameraPoints(camSrc, camDir, 1);

    // 1. Missing getCameraTargetConfig fails closed (503) when camera has a selected protected survivor and archives have candidates!
    {
      const service = createBackupRetentionService({
        getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
        destinationConfig: {
          snapshot: () => ({
            enabled: true, state: 'available', revision: 'a'.repeat(64),
            destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: archDir }]
          }),
          openDestination: openDest(archDir)
        },
        getCameraDestRoot: () => camDir,
        getCameraConfigState: () => 'idle',
        getCameraTargetConfig: () => null,
        restoreStagingDir: restDir, cameraScratchDirs: [scratchDir], auditDir, repoRoot: REPO_ROOT
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 } };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('BACKUP_RETENTION_APPLY_UNAVAILABLE');
      expect(fs.existsSync(path.join(archDir, `backup-delivery-${ID1}.zip`))).toBe(true);
    }

    // 2. When getCameraTargetConfig IS present, sole camera survivor is scrubbed AND surviving_verified === 1 is recorded in result & audit!
    {
      const camWitness = writeCameraMountWitnessSync(camDir, path.join(mkDir('sole-wit'), 'w.json'));
      const soleSchedDir = mkDir('sole-sched');
      const service = createBackupRetentionService({
        getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
        destinationConfig: {
          snapshot: () => ({
            enabled: true, state: 'available', revision: 'a'.repeat(64),
            destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: archDir }]
          }),
          openDestination: openDest(archDir)
        },
        getCameraDestRoot: () => camDir,
        getCameraConfigState: () => 'idle',
        getCameraTargetConfig: () => ({
          dest: camDir, pythonBin: '/usr/bin/python3', scriptMode: 'module',
          zipappPath: null, zipappSha256: null, timezone: 'Etc/UTC',
          mountWitnessFile: camWitness
        }),
        restoreStagingDir: restDir, scheduleStateDir: soleSchedDir, cameraScratchDirs: [scratchDir], auditDir, repoRoot: REPO_ROOT
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 } };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(200);
      const camScope = res.body.scopes.find(s => s.category === 'raw_camera_media');
      expect(camScope.surviving_verified).toBe(1);
      expect(camScope.deleted_points).toEqual([]);
      expect(fs.existsSync(path.join(camDir, `point-${soleId}`))).toBe(true);
      expect(fs.existsSync(path.join(archDir, `backup-delivery-${ID1}.zip`))).toBe(false);
    }

    // 3. Multi-point persistent camera session scrubs ONCE and stops BEFORE retiring point 2 when Owner is revoked between points!
    {
      const camSrc2 = mkDir('cam-multi-src');
      const camDir2 = mkDir('cam-multi-dst');
      const scratch2 = mkDir('cam-multi-scratch');
      const audit2 = mkDir('cam-multi-audit');
      const [p1, p2, p3] = createRealCameraPoints(camSrc2, camDir2, 3);
      let ownerLive = true;
      let progressCount = 0;
      const realStore = createBackupRetentionAuditStore({ auditDir: audit2 });
      const spyStore = {
        auditDir: realStore.auditDir,
        acquireRunLock: id => realStore.acquireRunLock(id),
        recordIntent: (rec, opts) => realStore.recordIntent(rec, opts),
        recordProgress: async (id, rec) => {
          progressCount++;
          const out = await realStore.recordProgress(id, rec);
          // Revoke Owner immediately after camera point p1 is deleted (before p2 authorization handshake)!
          if (rec.totals.deleted_points === 1) ownerLive = false;
          return out;
        },
        recordOutcome: (id, rec) => realStore.recordOutcome(id, rec)
      };
      const camWitness2 = writeCameraMountWitnessSync(camDir2, path.join(mkDir('multi-wit'), 'w.json'));
      const sched2 = mkDir('cam-multi-sched');
      const service = createBackupRetentionService({
        getOwner: () => ACTOR, isOwnerLive: () => ownerLive, now: () => NOW,
        getCameraDestRoot: () => camDir2,
        getCameraConfigState: () => 'idle',
        getCameraTargetConfig: () => ({
          dest: camDir2, pythonBin: '/usr/bin/python3', scriptMode: 'module',
          zipappPath: null, zipappSha256: null, timezone: 'Etc/UTC',
          mountWitnessFile: camWitness2
        }),
        scheduleStateDir: sched2, cameraScratchDirs: [scratch2], auditStore: spyStore, repoRoot: REPO_ROOT
      });
      const app = buildApp(service);
      const body = { policy: { keep_last: 1 }, categories: ['raw_camera_media'] };
      const prev = await request(app).post(PREVIEW_URL).send(body);
      const res = await request(app).post(APPLY_URL).send({ ...body, confirm_preview_digest: prev.body.preview_digest });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('BACKUP_RETENTION_AUTHORITY_REQUIRED');
      expect(res.body.partial_apply).toBeUndefined();
      expect(res.body.audit_reference).toMatchObject({ status: 'partial_failure', audit_persisted: true });
      // p1 deleted, p2 and p3 preserved intact!
      expect(fs.existsSync(path.join(camDir2, `point-${p1}`))).toBe(false);
      expect(fs.existsSync(path.join(camDir2, `point-${p2}`))).toBe(true);
      expect(fs.existsSync(path.join(camDir2, `point-${p3}`))).toBe(true);
      const auditRec = realStore.readRecords()[0];
      expect(auditRec.totals.deleted_points).toBe(1);
      expect(auditRec.scopes[0].surviving_verified).toBe(1);
    }
  });

  test('verifies valid and tampered sensor_authority DLA survivor archives and edge failures cleanly', async () => {
    const buildDlaArchive = ({ tamperInner = false, tamperCompanion = false } = {}) => {
      const tables = TABLES.map(source => ({
        source, dla_table: DESCRIPTORS[source].dlaTable,
        root: hashTable(source, []), rows: 0, chunks: []
      }));
      const compPayload = {
        format: 'gaia-sensor-logical-series', version: 2,
        generated_at: '2026-01-01T00:00:00.000Z', source_schema: 10,
        series: [], name_events: [], rename_requests: [],
        purpose_events: [], purpose_requests: [], name_reservations: [], memberships: []
      };
      const companionDoc = canonicalCompanionArchiveV2({
        ...compPayload, document_sha256: dlaSha256(canonicalBytes(compPayload))
      });
      const companionBuf = tamperCompanion
        ? Buffer.from('{"corrupt":true}\n', 'utf8')
        : companionDoc.bytes;
      const sensorAuthority = {
        format: 'gaia-sensor-authority-logical', version: 1,
        context: {
          source_fingerprint: dlaSha256('fixture'),
          snapshot_time: '2026-01-01T00:00:00.000Z',
          export_operation_id: ID1, app_version: '1.0.0', terrariums: ['primary'],
          physical_counts: Object.fromEntries(TABLES.map(t => [t, 0])), unresolved: 0
        },
        tables,
        companion: { path: COMPANION_PATH, sha256: dlaSha256(companionBuf) },
        digest_classes: [...CLASSES],
        dla_root: hashOverallRoot(tables.map(t => ({ tableName: t.source, rowCount: t.rows, tableRoot: t.root })))
      };
      const innerBuf = tamperInner
        ? Buffer.from('{}\n', 'utf8')
        : Buffer.from(`${JSON.stringify(sensorAuthority)}\n`, 'utf8');
      return buildValidSelectiveArchiveSync('dla', {
        manifestOverrides: {
          selection: { terrariums: ['primary'], categories: ['core', 'observations', 'sensor_authority'] },
          categories: [
            { id: 'core', status: 'included' },
            { id: 'observations', status: 'included' },
            { id: 'reports', status: 'excluded', reason: 'not-selected' },
            { id: 'uploads', status: 'excluded', reason: 'not-selected' },
            { id: 'sensor_cache', status: 'excluded', reason: 'not-selected' },
            { id: 'sensor_authority', status: 'included' }
          ],
          sensor_authority: sensorAuthority
        },
        extraEntries: [
          { name: 'sensor-authority/manifest.json', content: innerBuf },
          { name: COMPANION_PATH, content: companionBuf }
        ]
      });
    };

    const writeTmpZip = (name, buf) => {
      const file = path.join(root, name);
      fs.writeFileSync(file, buf, { mode: 0o600 });
      return file;
    };

    // Valid DLA archive passes restore-equivalent validation!
    const validDla = writeTmpZip('valid-dla.zip', buildDlaArchive());
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: validDla, receiptSource: { encryption: 'plain' }
    })).resolves.toMatchObject({ verified: true, manifest_version: 2 });

    // Mismatched inner sensor-authority/manifest.json fails closed 409!
    const badInner = writeTmpZip('bad-inner.zip', buildDlaArchive({ tamperInner: true }));
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: badInner, receiptSource: { encryption: 'plain' }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

    // Corrupt companion fails closed 409!
    const badComp = writeTmpZip('bad-comp.zip', buildDlaArchive({ tamperCompanion: true }));
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: badComp, receiptSource: { encryption: 'plain' }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

    // Non-object selective baselines (null, false, array, number), invalid registry (empty/default mismatch),
    // invalid resident-care preferences/orphan ledger, and DLA foreign-key violation MUST fail closed 409!
    for (const badBaseline of ['null', 'false', '[]', '42']) {
      const f = writeTmpZip(`bad-base-${badBaseline}.zip`, buildValidSelectiveArchiveSync('b', {
        baselineBuf: Buffer.from(badBaseline, 'utf8')
      }));
      await expect(verifySurvivingArchiveRestoreEquivalentAsync({ archiveFdPath: f, receiptSource: {} }))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
    }
    const mismatchedRegistry = writeTmpZip('bad-reg-default.zip', buildValidSelectiveArchiveSync('r', {
      registryBuf: Buffer.from(JSON.stringify({
        default_terrarium: 'other',
        terrariums: [{ id: 'primary', name: 'Primary', role: 'animal', has_camera: true, has_sensors: true }]
      }), 'utf8')
    }));
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({ archiveFdPath: mismatchedRegistry, receiptSource: {} }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

    // Invalid resident care preferences (weight + length) & invalid weight/length ledgers rejected without touching live host files!
    const carePayload = Buffer.from('{"date":"2026-01-01","resident_sighted":true}\n', 'utf8');
    const baseFiles = JSON.parse(
      buildValidSelectiveArchiveSync('care-base', { payload: carePayload }).toString('utf8').match(/\{"format":.*?"sensor_authority":null\}/)[0]
    ).files;
    const { migrateLegacyOccupancy } = require('../lib/occupancy-authority');
    const withCareFile = (tag, relPath, buf, baselineBuf = null) => {
      const base = baselineBuf || Buffer.from(JSON.stringify(migrateLegacyOccupancy({
        baseline: { terrarium_id: 'primary', bioactive: true, residents: [{ id: 'res-1', name: 'Rex', active: true }] },
        installationTimezone: 'Etc/UTC', migrationInstant: '2026-01-01T00:00:00.000Z'
      })), 'utf8');
      const updatedFiles = baseFiles.map(f => f.path === 'notes/primary/enclosure_baseline.json'
        ? { ...f, size: base.length, sha256: hash(base) } : f);
      return buildValidSelectiveArchiveSync(tag, {
        payload: carePayload,
        baselineBuf: base,
        manifestOverrides: {
          files: [
            ...updatedFiles,
            { path: relPath, category: 'core', terrarium_id: 'primary', size: buf.length, sha256: hash(buf), transform: 'verbatim' }
          ]
        },
        extraEntries: [{ name: relPath, content: buf }]
      });
    };
    const badCareCases = [
      ['bad-w-pref.zip', 'notes/primary/care/resident-weight-preferences.json', Buffer.from('{"unit":"invalid"}')],
      ['bad-l-pref.zip', 'notes/primary/care/resident-length-preferences.json', Buffer.from('{"unit":"invalid"}')],
      ['bad-w-ledger.zip', 'notes/primary/care/resident-weights.jsonl', Buffer.from('{"type":"resident_weight","version":1}\n')],
      ['bad-l-ledger.zip', 'notes/primary/care/resident-lengths.jsonl', Buffer.from('{"type":"resident_length","version":999}\n')]
    ];
    for (const [fname, relPath, buf] of badCareCases) {
      const f = writeTmpZip(fname, withCareFile(fname, relPath, buf));
      await expect(verifySurvivingArchiveRestoreEquivalentAsync({ archiveFdPath: f, receiptSource: {} }))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
    }

    // Full DLA table foreign-key / closure check catches a hashed provisioning ack referencing a nonexistent generation!
    const ackTableSrc = 'sensor_provisioning_acknowledgments';
    const { chunkPath } = require('../lib/sensor-authority-dla/archive-contract');
    const { hashRow } = require('../lib/sensor-authority-dla/evidence');
    const { encodeRow } = require('../lib/sensor-authority-dla/codec');
    const ackCols = DESCRIPTORS[ackTableSrc].projectedColumns;
    const rawAckRow = Object.fromEntries(ackCols.map(c => [c.name, c.type === 'INTEGER' ? 1 : 'missing-fk']));
    const syntheticCells = encodeRow(rawAckRow, ackCols);
    const ackLine = Buffer.from(`${JSON.stringify(syntheticCells)}\n`, 'utf8');
    const ackRoot = hashTable(ackTableSrc, [hashRow(syntheticCells, ackCols)]);
    const ackChunkPath = chunkPath(ackTableSrc, 1);
    const tablesBadFk = TABLES.map(source => source === ackTableSrc
      ? {
        source, dla_table: DESCRIPTORS[source].dlaTable, root: ackRoot, rows: 1,
        chunks: [{ path: ackChunkPath, size: ackLine.length, sha256: dlaSha256(ackLine) }]
      }
      : { source, dla_table: DESCRIPTORS[source].dlaTable, root: hashTable(source, []), rows: 0, chunks: [] });
    const compPayloadFk = {
      format: 'gaia-sensor-logical-series', version: 2,
      generated_at: '2026-01-01T00:00:00.000Z', source_schema: 10,
      series: [], name_events: [], rename_requests: [],
      purpose_events: [], purpose_requests: [], name_reservations: [], memberships: []
    };
    const companionDocFk = canonicalCompanionArchiveV2({
      ...compPayloadFk, document_sha256: dlaSha256(canonicalBytes(compPayloadFk))
    });
    const badSa = {
      format: 'gaia-sensor-authority-logical', version: 1,
      context: {
        source_fingerprint: dlaSha256('fixture'), snapshot_time: '2026-01-01T00:00:00.000Z',
        export_operation_id: ID1, app_version: '1.0.0', terrariums: ['primary'],
        physical_counts: Object.fromEntries(TABLES.map(t => [t, t === ackTableSrc ? 1 : 0])), unresolved: 0
      },
      tables: tablesBadFk,
      companion: { path: COMPANION_PATH, sha256: dlaSha256(companionDocFk.bytes) },
      digest_classes: [...CLASSES],
      dla_root: hashOverallRoot(tablesBadFk.map(t => ({ tableName: t.source, rowCount: t.rows, tableRoot: t.root })))
    };
    const badFkZip = writeTmpZip('bad-dla-fk.zip', buildValidSelectiveArchiveSync('dla-fk', {
      manifestOverrides: {
        selection: { terrariums: ['primary'], categories: ['core', 'observations', 'sensor_authority'] },
        categories: [
          { id: 'core', status: 'included' }, { id: 'observations', status: 'included' },
          { id: 'reports', status: 'excluded', reason: 'not-selected' },
          { id: 'uploads', status: 'excluded', reason: 'not-selected' },
          { id: 'sensor_cache', status: 'excluded', reason: 'not-selected' },
          { id: 'sensor_authority', status: 'included' }
        ],
        sensor_authority: badSa
      },
      extraEntries: [
        { name: 'sensor-authority/manifest.json', content: Buffer.from(`${JSON.stringify(badSa)}\n`, 'utf8') },
        { name: COMPANION_PATH, content: companionDocFk.bytes },
        { name: ackChunkPath, content: ackLine }
      ]
    }));
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({ archiveFdPath: badFkZip, receiptSource: {} }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

    // AbortSignal cancels verifySurvivingArchiveRestoreEquivalentAsync promptly with 503!
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: validDla, receiptSource: {}, signal: abortedCtrl.signal
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

    // Missing backup-manifest.json, malformed JSON manifest, invalid schema, and entry size / budget limits!
    const noManifest = writeTmpZip('no-manifest.zip', buildStoredZipSync([{ name: 'notes/terrariums.json', content: '{}' }]));
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({ archiveFdPath: noManifest, receiptSource: null }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

    const badJson = writeTmpZip('bad-json.zip', buildStoredZipSync([{ name: 'backup-manifest.json', content: '{not-json' }]));
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({ archiveFdPath: badJson, receiptSource: {} }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

    const badSchema = writeTmpZip('bad-schema.zip', buildStoredZipSync([{ name: 'backup-manifest.json', content: '{"version":99}' }]));
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({ archiveFdPath: badSchema, receiptSource: {} }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

    // Budget exhaustion maps to 503
    let t = 0;
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: validDla, receiptSource: {}, deadlineMs: 0, nowFn: () => ++t
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

    // Tight maxEntryBytes triggers stream size guard (409)
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: validDla, receiptSource: {},
      limits: { maxEntries: 100, maxEntryBytes: 10, maxTotalBytes: 1000 }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
  }, 30000);

  test('covers camera session failure/SIGKILL reconciliation, fence helpers, and mid-apply progress persistence error', async () => {
    const camDir = mkDir('sess-cam');
    const cand = { point_id: '1'.repeat(32), manifest_sha256: 'a'.repeat(64) };
    const scope = { protected_points: [], candidates: [cand] };
    const planSha = computeCameraPrunePlanSha256(scope);

    // 1. Missing targetConfig or missing mountWitnessFile fails closed!
    await expect(openCameraPruneSession({ targetConfig: null, cameraScope: scope }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
    await expect(openCameraPruneSession({
      targetConfig: { dest: camDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: null },
      cameraScope: scope, repoRoot: REPO_ROOT
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });

    const mockWit = writeCameraMountWitnessSync(camDir, path.join(mkDir('mock-wit'), 'w.json'));
    const mockAudDir = mkDir('mock-cam-aud');
    const mockSchedDir = mkDir('mock-cam-sched');
    const mockCoord = {
      applyId: '11111111-1111-4111-8111-111111111111', auditDir: mockAudDir, runLockFd: 3,
      scheduleStateDir: mockSchedDir, scheduleFenceFd: 4
    };
    // Missing coordinator binding OR missing schedule fence fails closed with 503 AUDIT_UNAVAILABLE!
    await expect(openCameraPruneSession({
      targetConfig: { dest: camDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: mockWit },
      cameraScope: scope, repoRoot: REPO_ROOT
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
    await expect(openCameraPruneSession({
      targetConfig: { dest: camDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: mockWit },
      cameraScope: scope, applyId: mockCoord.applyId, auditDir: mockAudDir, runLockFd: 3, repoRoot: REPO_ROOT
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
    // 2. Malformed event line before preflight_ready triggers stopFn and fails closed
    let stopped = false;
    await expect(openCameraPruneSession({
      targetConfig: { dest: camDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: mockWit },
      cameraScope: scope, ...mockCoord, repoRoot: REPO_ROOT,
      invokeCameraFn: ({ onSpawn, onStdoutLine }) => new Promise((_resolve, reject) => {
        onSpawn({
          child: { stdin: { destroyed: false, on() {}, write() {}, end() {} } },
          triggerStop: () => { stopped = true; reject(Object.assign(new Error('bad'), { code: 'SURVIVING_POINT_CORRUPT' })); }
        });
        onStdoutLine('{not-json');
      })
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
    expect(stopped).toBe(true);

    // 3. authorizeRetire handles structured partial final result AND incomplete SIGKILL reconciliation!
    const makeMockSession = ({ onRetire }) => openCameraPruneSession({
      targetConfig: { dest: camDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: mockWit },
      cameraScope: scope, ...mockCoord, repoRoot: REPO_ROOT,
      invokeCameraFn: ({ onSpawn, onStdoutLine }) => new Promise((resolve, reject) => {
        const fakeStdin = {
          destroyed: false,
          on() {},
          end() {},
          write(line) { onRetire(line, { onStdoutLine, resolve, reject }); }
        };
        onSpawn({ child: { stdin: fakeStdin }, triggerStop: () => reject(Object.assign(new Error('killed'), { code: 'BACKUP_SCHEDULE_CANCELLED' })) });
        onStdoutLine(JSON.stringify({ event: 'preflight_ready', plan_sha256: planSha, surviving_points_verified: 2 }));
        onStdoutLine(JSON.stringify({ event: 'ready_for_point', run_id: cand.point_id, manifest_sha256: cand.manifest_sha256 }));
      })
    });

    // 3a. Structured partial final event on ENOSPC
    const sessPartial = await makeMockSession({
      onRetire: (_line, { onStdoutLine, reject }) => {
        onStdoutLine(JSON.stringify({
          event: 'final',
          result: {
            ok: false, partial: true, mutated: true, plan_sha256: planSha, surviving_points_verified: 2,
            deleted_points: [],
            failed_points: [{ run_id: cand.point_id, manifest_sha256: cand.manifest_sha256, error_code: 'DISK_FULL', retired: true, files_unlinked: 3 }],
            preserved_points: [], reclaimed_bytes: 55, preserved_shared_links: 1
          }
        }));
        reject(Object.assign(new Error('enospc'), { code: 'DISK_FULL' }));
      }
    });
    await sessPartial.awaitReadyForPoint(cand.point_id);
    await expect(sessPartial.authorizeRetire(cand)).rejects.toMatchObject({
      code: 'BACKUP_RETENTION_DISK_FULL', status: 507,
      partialCameraResult: expect.objectContaining({ mutated: true, reclaimed_bytes: 55 })
    });

    // 3b. SIGKILL with ZERO final event reconciles on-disk state and marks mutation_uncertain: true!
    fs.mkdirSync(path.join(camDir, `retiring-point-${cand.point_id}`), { mode: 0o700 });
    const sessKill = await makeMockSession({
      onRetire: (_line, { reject }) => {
        reject(Object.assign(new Error('sigkill'), { code: 'BACKUP_SCHEDULE_CANCELLED', rawStdout: '' }));
      }
    });
    await sessKill.awaitReadyForPoint(cand.point_id);
    await expect(sessKill.authorizeRetire(cand)).rejects.toMatchObject({
      code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE',
      partialCameraResult: expect.objectContaining({
        mutated: true, mutation_uncertain: true,
        failed_points: [expect.objectContaining({ run_id: cand.point_id, retired: true, mutation_uncertain: true })]
      })
    });

    // 3c. Broken stdin write fails closed
    const sessBrokenPipe = await openCameraPruneSession({
      targetConfig: { dest: camDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: mockWit },
      cameraScope: scope, ...mockCoord, repoRoot: REPO_ROOT,
      invokeCameraFn: ({ onSpawn, onStdoutLine }) => new Promise((_resolve, reject) => {
        onSpawn({
          child: { stdin: { destroyed: true, on() {}, write() { throw new Error('epipe'); }, end() {} } },
          triggerStop: () => {}
        });
        onStdoutLine(JSON.stringify({ event: 'preflight_ready', plan_sha256: planSha, surviving_points_verified: 1 }));
        setImmediate(() => reject(Object.assign(new Error('closed'), { code: 'PRUNE_IO_FAILED' })));
      })
    });
    await expect(sessBrokenPipe.awaitReadyForPoint(cand.point_id))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE' });
    expect(sessBrokenPipe.isAlive()).toBe(false);
    expect(() => sessBrokenPipe.assertAlive()).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE' }));
    await expect(sessBrokenPipe.finish()).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE' });
    await expect(sessBrokenPipe.authorizeRetire(cand))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE' });

    // parsePartialCameraResult handles multi-line event stream containing final event and rejects forged counters/plan
    const streamOut = `${JSON.stringify({ event: 'preflight_ready' })}\n${JSON.stringify({
      event: 'final',
      result: {
        ok: true, dry_run: false, plan_sha256: planSha,
        deleted_points: [{ run_id: cand.point_id, manifest_sha256: cand.manifest_sha256, reclaimed_bytes: 10, preserved_shared_links: 0 }],
        reclaimed_bytes: 10, preserved_shared_links: 0, surviving_points_verified: 1
      }
    })}\n`;
    expect(parsePartialCameraResult(streamOut, planSha, { candidates: [cand] })).toMatchObject({ mutated: true, reclaimed_bytes: 10 });
    expect(parsePartialCameraResult(streamOut, '0'.repeat(64), { candidates: [cand] })).toBeNull();
    for (const badPartial of [
      { ok: false, partial: true, plan_sha256: planSha, deleted_points: [], failed_points: [], preserved_points: [], reclaimed_bytes: -5 },
      { ok: false, partial: true, plan_sha256: planSha, deleted_points: [{ run_id: 'f'.repeat(32), manifest_sha256: cand.manifest_sha256, reclaimed_bytes: 1, preserved_shared_links: 0 }], failed_points: [], preserved_points: [], reclaimed_bytes: 1 },
      { ok: false, partial: true, plan_sha256: planSha, deleted_points: [], failed_points: [{ run_id: cand.point_id, manifest_sha256: 'bad', error_code: 'DISK_FULL' }], preserved_points: [], reclaimed_bytes: 0 },
      { ok: false, partial: true, plan_sha256: planSha, deleted_points: [], failed_points: [], preserved_points: [{ run_id: 'e'.repeat(32), manifest_sha256: cand.manifest_sha256 }], reclaimed_bytes: 0 }
    ]) {
      expect(parsePartialCameraResult(JSON.stringify(badPartial), planSha, { candidates: [cand] })).toBeNull();
    }
    const { validateCameraRecoveryPayload } = require('../lib/backup-retention-camera-session');
    const baseRec = { ok: true, dry_run: false, recover_retiring: true, retiring_points: [cand.point_id], recovered_points: [{ run_id: cand.point_id, reclaimed_bytes: 5, preserved_shared_links: 0 }], reclaimed_bytes: 5, preserved_shared_links: 0 };
    expect(validateCameraRecoveryPayload(baseRec, { expectedRetiringId: cand.point_id, expectedRetiringSha: cand.manifest_sha256 })).not.toBeNull();
    expect(validateCameraRecoveryPayload({ ...baseRec, recovered_points: [{ run_id: 'f'.repeat(32), reclaimed_bytes: 5, preserved_shared_links: 0 }] }, { expectedRetiringId: cand.point_id, expectedRetiringSha: cand.manifest_sha256 })).toBeNull();
    expect(validateCameraRecoveryPayload({ ...baseRec, ok: false, partial: true, recovered_points: [], failed_points: [{ run_id: cand.point_id, manifest_sha256: cand.manifest_sha256, retired: true, files_unlinked: 1 }] }, { expectedRetiringId: cand.point_id, expectedRetiringSha: cand.manifest_sha256, expectSuccess: false })).not.toBeNull();
    expect(validateCameraRecoveryPayload({ ...baseRec, ok: false, partial: true, recovered_points: [], failed_points: [{ run_id: cand.point_id, manifest_sha256: cand.manifest_sha256, retired: 'yes', files_unlinked: -1 }] }, { expectedRetiringId: cand.point_id, expectedRetiringSha: cand.manifest_sha256, expectSuccess: false })).toBeNull();
    expect(validateCameraRecoveryPayload({ ok: true, dry_run: true, recover_retiring: true, retiring_points: [cand.point_id], retiring_manifest_sha256: 'bad', recovered_points: [], reclaimed_bytes: 0, preserved_shared_links: 0 }, { expectDryRun: true })).toBeNull();

    // 3d. assertArchiveSurvivorWitnessSync stays O(1) (max 2 witnesses / 4 lstatSync calls) across 200 survivors
    //     while still catching newest-survivor and required-scheduled-survivor corruption!
    const { assertArchiveSurvivorWitnessSync } = require('../lib/backup-retention-apply');
    const witRoot = mkDir('witness-o1-root');
    const newestId = '11111111-1111-4111-8111-111111111199';
    const schedId = '11111111-1111-4111-8111-111111111150';
    const mkPoint = (id, prefix, ts) => {
      const aPath = path.join(witRoot, `${prefix}-${id}.zip`);
      const rPath = path.join(witRoot, `${prefix}-${id}.receipt.json`);
      fs.writeFileSync(aPath, 'z', { mode: 0o600 });
      fs.writeFileSync(rPath, '{}', { mode: 0o600 });
      return {
        point_id: id, archive_prefix: prefix, timestamp_ms: ts,
        archive_stat: fs.lstatSync(aPath, { bigint: true }),
        receipt_stat: fs.lstatSync(rPath, { bigint: true })
      };
    };
    const pNew = mkPoint(newestId, 'backup-delivery', 2000);
    const pSched = mkPoint(schedId, 'scheduled-backup', 1500);
    const fakeBulk = Array.from({ length: 198 }, (_, i) => ({
      point_id: `11111111-1111-4111-8111-${String(i + 1).padStart(12, '0')}`,
      archive_prefix: 'backup-delivery', timestamp_ms: 100 + i,
      archive_stat: pNew.archive_stat, receipt_stat: pNew.receipt_stat
    }));
    const witFd = fs.openSync(witRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      const rootDev = fs.fstatSync(witFd, { bigint: true }).dev;
      let lstatCalls = 0;
      const countFs = Object.create(fs);
      countFs.lstatSync = (p, opts) => { lstatCalls++; return fs.lstatSync(p, opts); };
      expect(assertArchiveSurvivorWitnessSync({
        session: { fd: witFd, assertPlacement() {} }, rootDev,
        survivors: [...fakeBulk, pSched, pNew], requiredLatestPointId: schedId,
        uid: process.getuid(), fs: countFs
      })).toBe(true);
      expect(lstatCalls).toBe(4); // Exactly 2 witnesses (newest + scheduled), NEVER 400!
      fs.appendFileSync(path.join(witRoot, `scheduled-backup-${schedId}.zip`), 'X');
      expect(() => assertArchiveSurvivorWitnessSync({
        session: { fd: witFd, assertPlacement() {} }, rootDev,
        survivors: [...fakeBulk, pSched, pNew], requiredLatestPointId: schedId,
        uid: process.getuid(), fs
      })).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 }));
    } finally { fs.closeSync(witFd); }

    // 4. Fence fail-closed edge cases (#5 + #12: NO implicit fs bypass; operational error -> 503 RESTORE_FENCE_UNAVAILABLE, lock held -> 409 RESTORE_LOCKED!)
    expect(() => acquireDestinationSharedFence({ fd: -1 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE', status: 503 }));
    expect(() => acquireDestinationSharedFence({ fd: 99, spawnSync: () => ({ status: 75 }) }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE', status: 503 }));
    expect(() => acquireRestoreStagingSharedFence({ restoreStagingDir: '' }))
      .toThrow(expect.objectContaining({ code: 'RESTORE_FENCE_UNAVAILABLE', status: 503 }));
    expect(() => acquireRestoreStagingSharedFence({ restoreStagingDir: path.join(root, 'absent-restore') }))
      .toThrow(expect.objectContaining({ code: 'RESTORE_FENCE_UNAVAILABLE', status: 503 }));
    const regularFile = path.join(root, 'not-a-dir');
    fs.writeFileSync(regularFile, 'x', { mode: 0o600 });
    expect(() => acquireRestoreStagingSharedFence({ restoreStagingDir: regularFile }))
      .toThrow(expect.objectContaining({ code: 'RESTORE_FENCE_UNAVAILABLE', status: 503 }));
    const realRestDir = mkDir('fence-rest-ok');
    expect(() => acquireRestoreStagingSharedFence({ restoreStagingDir: realRestDir, spawnSync: () => ({ status: 75 }) }))
      .toThrow(expect.objectContaining({ code: 'RESTORE_LOCKED', status: 409 }));
    const okFence = acquireRestoreStagingSharedFence({ restoreStagingDir: realRestDir });
    okFence.close();
    okFence.close();

    // 5. Orchestrator stops further deletions if recordProgress throws ENOSPC after deleting point 1,
    //    and preserves single-file partialUnlink evidence (receipt_unlinked: true, archive_unlinked: false)!
    const archDir = mkDir('prog-err-arch');
    const restDir = mkDir('prog-err-rest');
    const auditDir = mkDir('prog-err-audit');
    writeArchive(archDir, ID1, 'p1', '2026-01-01T00:00:00.000Z');
    writeArchive(archDir, ID2, 'p2', '2026-01-05T00:00:00.000Z');
    writeArchive(archDir, ID3, 'p3', '2026-01-10T00:00:00.000Z');
    const realAudit = createBackupRetentionAuditStore({ auditDir });
    const failingProgressAudit = {
      auditDir: realAudit.auditDir,
      acquireRunLock: id => realAudit.acquireRunLock(id),
      recordIntent: (rec, opts) => realAudit.recordIntent(rec, opts),
      recordProgress: async (id, rec) => {
        if (rec.totals.deleted_points >= 1) {
          throw Object.assign(new Error('enospc'), { code: 'BACKUP_RETENTION_DISK_FULL', status: 507 });
        }
        return realAudit.recordProgress(id, rec);
      },
      recordOutcome: (id, rec) => realAudit.recordOutcome(id, rec)
    };
    const svcProg = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: {
        snapshot: () => ({
          enabled: true, state: 'available', revision: 'a'.repeat(64),
          destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: archDir }]
        }),
        openDestination: openDest(archDir)
      },
      restoreStagingDir: restDir, auditStore: failingProgressAudit, repoRoot: REPO_ROOT
    });
    const appProg = buildApp(svcProg);
    const bodyProg = { policy: { keep_last: 1 }, categories: ['application_archives'] };
    const prevProg = await request(appProg).post(PREVIEW_URL).send(bodyProg);
    const resProg = await request(appProg).post(APPLY_URL).send({ ...bodyProg, confirm_preview_digest: prevProg.body.preview_digest });
    expect(resProg.status).toBe(507);
    expect(resProg.body.partial_apply.totals.deleted_points).toBe(1);
    expect(fs.existsSync(path.join(archDir, `backup-delivery-${ID2}.zip`))).toBe(true);

    // 6. Owner revoked DURING failing audit write returns 403 minimal audit_reference (NEVER partial_apply!) (#7)
    let ownerLiveOnAuditFail = true;
    const revokingAudit = {
      auditDir: realAudit.auditDir,
      acquireRunLock: id => realAudit.acquireRunLock(id),
      recordIntent: (rec, opts) => realAudit.recordIntent(rec, opts),
      recordProgress: async (id, rec) => {
        if (rec.totals.deleted_points >= 1) {
          ownerLiveOnAuditFail = false;
          throw Object.assign(new Error('audit fail'), { code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
        }
        return realAudit.recordProgress(id, rec);
      },
      recordOutcome: async () => { throw Object.assign(new Error('audit fail'), { code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 }); }
    };
    const archRev = mkDir('rev-audit-arch');
    const restRev = mkDir('rev-audit-rest');
    writeArchive(archRev, ID1, 'r1', '2026-01-01T00:00:00.000Z');
    writeArchive(archRev, ID2, 'r2', '2026-01-10T00:00:00.000Z');
    const svcRev = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => ownerLiveOnAuditFail, now: () => NOW,
      destinationConfig: {
        snapshot: () => ({
          enabled: true, state: 'available', revision: 'a'.repeat(64),
          destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: archRev }]
        }),
        openDestination: openDest(archRev)
      },
      restoreStagingDir: restRev, auditStore: revokingAudit, repoRoot: REPO_ROOT
    });
    const appRev = buildApp(svcRev);
    const prevRev = await request(appRev).post(PREVIEW_URL).send(bodyProg);
    const resRev = await request(appRev).post(APPLY_URL).send({ ...bodyProg, confirm_preview_digest: prevRev.body.preview_digest });
    expect(resRev.status).toBe(403);
    expect(resRev.body.code).toBe('BACKUP_RETENTION_AUTHORITY_REQUIRED');
    expect(resRev.body.partial_apply).toBeUndefined();
    expect(resRev.body.audit_reference).toMatchObject({ status: 'partial_failure', audit_persisted: false });
    expect(JSON.stringify(resRev.body)).not.toContain(ID1);

    // 7. Cumulative partial camera failure after earlier point_deleted does NOT double-count reclaimed_bytes (#11)
    //    AND dead camera session / failing finish() is detected before archive unlink & completion (#1)!
    const archDead = mkDir('dead-cam-arch');
    const camDead = mkDir('dead-cam-dst');
    const camDeadSrc = mkDir('dead-cam-src');
    const restDead = mkDir('dead-cam-rest');
    const scratchDead = mkDir('dead-cam-scratch');
    const auditDead = mkDir('dead-cam-audit');
    writeArchive(archDead, ID1, 'd1', '2026-01-01T00:00:00.000Z');
    writeArchive(archDead, ID2, 'd2', '2026-01-10T00:00:00.000Z');
    const [cp1, cp2, cp3] = createRealCameraPoints(camDeadSrc, camDead, 3);
    const deadWit = writeCameraMountWitnessSync(camDead, path.join(mkDir('dead-cam-wit'), 'w.json'));
    let sessionAlive = true;
    const svcCumul = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: {
        snapshot: () => ({
          enabled: true, state: 'available', revision: 'a'.repeat(64),
          destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: archDead }]
        }),
        openDestination: openDest(archDead)
      },
      getCameraDestRoot: () => camDead,
      getCameraConfigState: () => 'idle',
      getCameraTargetConfig: () => ({ dest: camDead, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: deadWit }),
      restoreStagingDir: restDead, cameraScratchDirs: [scratchDead], auditDir: auditDead, repoRoot: REPO_ROOT,
      openCameraSessionFn: async () => ({
        survivingPointsVerified: 1,
        assertAlive: () => { if (!sessionAlive) throw Object.assign(new Error('dead'), { code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }); },
        awaitReadyForPoint: async id => ({ event: 'ready_for_point', run_id: id }),
        authorizeRetire: async c => {
          if (c.point_id === cp1) return { run_id: cp1, manifest_sha256: c.manifest_sha256, reclaimed_bytes: 100, preserved_shared_links: 2 };
          throw Object.assign(new Error('enospc'), {
            code: 'BACKUP_RETENTION_DISK_FULL', status: 507,
            partialCameraResult: {
              ok: false, partial: true, mutated: true, surviving_points_verified: 1,
              deleted_points: [{ run_id: cp1, manifest_sha256: 'a'.repeat(64), reclaimed_bytes: 100, preserved_shared_links: 2 }],
              failed_points: [{ run_id: cp2, manifest_sha256: c.manifest_sha256, error_code: 'DISK_FULL', retired: true, files_unlinked: 1 }],
              preserved_points: [], reclaimed_bytes: 120, preserved_shared_links: 3
            }
          });
        },
        finish: async () => {},
        abort: async () => {}
      })
    });
    const appCumul = buildApp(svcCumul);
    const bodyBoth = { policy: { keep_last: 1 } };
    const prevBoth = await request(appCumul).post(PREVIEW_URL).send(bodyBoth);
    const resBoth = await request(appCumul).post(APPLY_URL).send({ ...bodyBoth, confirm_preview_digest: prevBoth.body.preview_digest });
    expect(resBoth.status).toBe(507);
    const camState = resBoth.body.partial_apply.scopes.find(s => s.category === 'raw_camera_media');
    // Cumulative 120 minus already-recorded 100 = 120 total (NOT 220!), shared links = 3 (NOT 5)!
    expect(camState.reclaimed_bytes).toBe(120);
    expect(camState.preserved_shared_links).toBe(3);
    void cp3;

    // Dead camera session detected before archive unlink stops with ZERO archive deletions!
    const archDead2 = mkDir('dead-cam-arch2');
    writeArchive(archDead2, ID1, 'd1', '2026-01-01T00:00:00.000Z');
    writeArchive(archDead2, ID2, 'd2', '2026-01-10T00:00:00.000Z');
    sessionAlive = true;
    let checksBeforeDead = 0;
    const svcDead = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: {
        snapshot: () => ({
          enabled: true, state: 'available', revision: 'a'.repeat(64),
          destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: archDead2 }]
        }),
        openDestination: openDest(archDead2)
      },
      getCameraDestRoot: () => camDead,
      getCameraConfigState: () => 'idle',
      getCameraTargetConfig: () => ({ dest: camDead, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: deadWit }),
      restoreStagingDir: restDead, cameraScratchDirs: [scratchDead], auditDir: auditDead, repoRoot: REPO_ROOT,
      openCameraSessionFn: async () => ({
        survivingPointsVerified: 1,
        assertAlive: () => {
          checksBeforeDead++;
          if (checksBeforeDead >= 2) throw Object.assign(new Error('dead'), { code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
        },
        awaitReadyForPoint: async () => {},
        authorizeRetire: async () => {},
        finish: async () => {},
        abort: async () => {}
      })
    });
    const appDead = buildApp(svcDead);
    const prevDead = await request(appDead).post(PREVIEW_URL).send(bodyBoth);
    const resDead = await request(appDead).post(APPLY_URL).send({ ...bodyBoth, confirm_preview_digest: prevDead.body.preview_digest });
    expect(resDead.status).toBe(503);
    expect(fs.existsSync(path.join(archDead2, `backup-delivery-${ID1}.zip`))).toBe(true);

    // 8. Legacy POST /api/backup/restore/apply participates in the shared restoreStagingDir kernel flock in BOTH directions (#6)!
    const legacyNotes = mkDir('legacy-notes');
    const legacyRest = mkDir('legacy-rest');
    const legacyExport = mkDir('legacy-export');
    const { WIRE_FORMAT } = require('../lib/keeper-continuity-schema');
    const legacyZip = buildStoredZipSync([{
      name: 'backup-manifest.json',
      content: JSON.stringify({ format: WIRE_FORMAT, version: 1, files: [], terrariums: [] })
    }]);
    let observedRetentionBlockedDuringLegacy = false;
    const { createBackupRouter } = require('../routes/backup');
    const { createBackupService } = require('../lib/services/backup');
    const { decodeBackupBase64, RestorePreviewError } = require('../lib/restore-preview');
    const multer = require('multer');
    const legacyRouter = createBackupRouter({
      fs, path, crypto, notesDir: legacyNotes, restoreStagingDir: legacyRest,
      env: { BACKUP_EXPORT_STAGING_DIR: legacyExport, BACKUP_RESTORE_STAGING_DIR: legacyRest },
      logger: { info() {}, warn() {}, error() {} },
      setImmediateFn: setImmediate, setIntervalFn: () => ({ unref() {} }), clearIntervalFn: clearInterval,
      nowFn: () => NOW, dateFactory: () => new Date(NOW),
      loadRegistry: () => ({ default_terrarium: 'primary', terrariums: [] }),
      getRegistryTerrariums: r => r.terrariums || [],
      saveRegistry: () => {},
      getTerrariumPathsStrict: () => ({}),
      decodeBackupBase64,
      RestorePreviewError,
      parseRestoreArchiveUpload: createBackupService({ multer }).parseRestoreArchiveUpload,
      backupExportService: { createBackupArchiveToFile: () => {} },
      buildRestorePreview: async () => {
        // Direction B: While legacy restore apply is running, retention LOCK_EX MUST be blocked (409)!
        expect(() => acquireDirectoryFence({ root: legacyRest, shared: false }))
          .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_ACTIVE_CONTENTION', status: 409 }));
        observedRetentionBlockedDuringLegacy = true;
        throw Object.assign(new Error('stop-after-fence-check'), { name: 'ArchiveValidationError', code: 'TEST_STOP', status: 400 });
      }
    });
    const legacyApp = express();
    legacyApp.use(express.json({ limit: '5mb' }));
    legacyApp.use(legacyRouter);

    // Direction A: While retention holds LOCK_EX on legacyRest, legacy restore apply returns 409 RESTORE_LOCKED!
    const retHold = acquireDirectoryFence({ root: legacyRest, shared: false });
    try {
      const blocked = await request(legacyApp)
        .post('/api/backup/restore/apply')
        .send({ archiveBase64: legacyZip.toString('base64'), mode: 'additive' });
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('RESTORE_LOCKED');
    } finally {
      retHold.close();
    }

    // Direction B: Legacy restore acquires LOCK_SH and blocks retention LOCK_EX, then releases cleanly in finally!
    const dirB = await request(legacyApp)
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: legacyZip.toString('base64'), mode: 'additive' });
    expect(dirB.status).toBe(400);
    expect(observedRetentionBlockedDuringLegacy).toBe(true);
    const afterRelease = acquireDirectoryFence({ root: legacyRest, shared: false });
    afterRelease.close();

    // 9. Pass 10 Findings 1 & 10:
    //    (a) Archive destination config revision drift during camera retirement stops with BACKUP_RETENTION_PREVIEW_STALE!
    const archRevDrift = mkDir('rev-drift-arch');
    const camRevDrift = mkDir('rev-drift-cam');
    const scratchRevDrift = mkDir('rev-drift-scratch');
    const restRevDrift = mkDir('rev-drift-rest');
    const audRevDrift = mkDir('rev-drift-aud');
    const revWit = writeCameraMountWitnessSync(camRevDrift, path.join(mkDir('rev-drift-wit'), 'w.json'));
    writeArchive(archRevDrift, ID2, 'only-surv', '2026-01-10T00:00:00.000Z');
    createRealCameraPoints(mkDir('rev-drift-src'), camRevDrift, 2);
    let revValue = 'a'.repeat(64);
    let retireAuthorized = false;
    const svcRevDrift = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: {
        snapshot: () => ({
          enabled: true, state: 'available', revision: revValue,
          destinations: [{ id: 'dest-a', label: 'Rev', state: 'available', root: archRevDrift }]
        }),
        openDestination: openDest(archRevDrift)
      },
      getCameraDestRoot: () => camRevDrift,
      getCameraConfigState: () => 'idle',
      getCameraTargetConfig: () => ({ dest: camRevDrift, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: revWit }),
      restoreStagingDir: restRevDrift, cameraScratchDirs: [scratchRevDrift], auditDir: audRevDrift, repoRoot: REPO_ROOT,
      openCameraSessionFn: async () => ({
        survivingPointsVerified: 1,
        assertAlive() {},
        async awaitReadyForPoint(id) {
          // Mutate archive config revision right before camera retirement!
          revValue = 'b'.repeat(64);
          return { event: 'ready_for_point', run_id: id };
        },
        async authorizeRetire() { retireAuthorized = true; throw new Error('must not authorize'); },
        async finish() {},
        async abort() {}
      })
    });
    const appRevDrift = buildApp(svcRevDrift);
    const prevRevDrift = await request(appRevDrift).post(PREVIEW_URL).send({ policy: { keep_last: 1 } });
    const resRevDrift = await request(appRevDrift).post(APPLY_URL)
      .send({ policy: { keep_last: 1 }, confirm_preview_digest: prevRevDrift.body.preview_digest });
    expect(resRevDrift.status).toBe(409);
    expect(resRevDrift.body.code).toBe('BACKUP_RETENTION_PREVIEW_STALE');
    expect(retireAuthorized).toBe(false);

    //    (b) reconcileCameraDestAfterIncompleteChild with journal present alongside intact live point/receipt
    //        reports retired: false (NOT retired: true)!
    const { reconcileCameraDestAfterIncompleteChild } = require('../lib/backup-retention-apply');
    const recCamDir = mkDir('reconcile-journal-only');
    const [jRunId] = createRealCameraPoints(mkDir('reconcile-journal-src'), recCamDir, 1);
    fs.writeFileSync(path.join(recCamDir, '.c15-prune-journal.json'), JSON.stringify({
      version: 1, run_id: jRunId, manifest_sha256: 'a'.repeat(64), phase: 'retiring'
    }), { mode: 0o600 });
    const reconciled = reconcileCameraDestAfterIncompleteChild({
      destRoot: recCamDir,
      candidates: [{ point_id: jRunId, manifest_sha256: 'a'.repeat(64) }],
      activePointId: jRunId,
      errorCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE'
    });
    expect(reconciled.failed_points).toHaveLength(1);
    expect(reconciled.failed_points[0]).toMatchObject({
      run_id: jRunId, retired: false, mutation_uncertain: true
    });
  }, 30000);
});
