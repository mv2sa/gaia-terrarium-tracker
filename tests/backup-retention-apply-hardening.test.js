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
const { buildStoredZipSync, buildValidSelectiveArchiveSync } = require('./helpers/retention-valid-archive');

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
        progressSnapshots.push({ kind: 'progress', status: rec.status, deleted: rec.totals.deleted_points });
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
    // Durable intent persisted exact candidate plans BEFORE first deletion + per-point progress after ID1!
    expect(progressSnapshots[0]).toEqual({ kind: 'intent', status: 'in_progress', planned: [1, 1] });
    expect(progressSnapshots[1]).toEqual({ kind: 'progress', status: 'in_progress', deleted: 1 });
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
          zipappPath: null, zipappSha256: null, timezone: 'Etc/UTC'
        }),
        restoreStagingDir: restDir, cameraScratchDirs: [scratchDir], auditDir, repoRoot: REPO_ROOT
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
        recordIntent: rec => realStore.recordIntent(rec),
        recordProgress: async (id, rec) => {
          progressCount++;
          const out = await realStore.recordProgress(id, rec);
          // Revoke Owner immediately after camera point p1 is deleted (before p2 authorization handshake)!
          if (progressCount === 1) ownerLive = false;
          return out;
        },
        recordOutcome: (id, rec) => realStore.recordOutcome(id, rec)
      };
      const service = createBackupRetentionService({
        getOwner: () => ACTOR, isOwnerLive: () => ownerLive, now: () => NOW,
        getCameraDestRoot: () => camDir2,
        getCameraConfigState: () => 'idle',
        getCameraTargetConfig: () => ({
          dest: camDir2, pythonBin: '/usr/bin/python3', scriptMode: 'module',
          zipappPath: null, zipappSha256: null, timezone: 'Etc/UTC'
        }),
        cameraScratchDirs: [scratch2], auditStore: spyStore, repoRoot: REPO_ROOT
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
  });

  test('covers camera session failure/SIGKILL reconciliation, fence helpers, and mid-apply progress persistence error', async () => {
    const camDir = mkDir('sess-cam');
    const cand = { point_id: '1'.repeat(32), manifest_sha256: 'a'.repeat(64) };
    const scope = { protected_points: [], candidates: [cand] };
    const planSha = computeCameraPrunePlanSha256(scope);

    // 1. Missing targetConfig fails closed
    await expect(openCameraPruneSession({ targetConfig: null, cameraScope: scope }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

    // 2. Malformed event line before preflight_ready triggers stopFn and fails closed
    let stopped = false;
    await expect(openCameraPruneSession({
      targetConfig: { dest: camDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC' },
      cameraScope: scope, repoRoot: REPO_ROOT,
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
      targetConfig: { dest: camDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC' },
      cameraScope: scope, repoRoot: REPO_ROOT,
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
            ok: false, partial: true, mutated: true, surviving_points_verified: 2,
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
      targetConfig: { dest: camDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC' },
      cameraScope: scope, repoRoot: REPO_ROOT,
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
    await expect(sessBrokenPipe.authorizeRetire(cand))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE' });

    // parsePartialCameraResult handles multi-line event stream containing final event
    const streamOut = `${JSON.stringify({ event: 'preflight_ready' })}\n${JSON.stringify({
      event: 'final',
      result: { ok: true, dry_run: false, plan_sha256: planSha, deleted_points: [{ run_id: cand.point_id }], reclaimed_bytes: 10, surviving_points_verified: 1 }
    })}\n`;
    expect(parsePartialCameraResult(streamOut, planSha)).toMatchObject({ mutated: true, reclaimed_bytes: 10 });

    // 4. Fence edge cases (mocked fs skip, missing dir, non-dir file error, idempotent close)
    expect(acquireDestinationSharedFence({ fd: 99, fs: {} })).toBe(true);
    const noopFence = acquireRestoreStagingSharedFence({ restoreStagingDir: '', fs: {} });
    noopFence.close();
    const missingFence = acquireRestoreStagingSharedFence({ restoreStagingDir: path.join(root, 'absent-restore') });
    missingFence.close();
    const regularFile = path.join(root, 'not-a-dir');
    fs.writeFileSync(regularFile, 'x', { mode: 0o600 });
    expect(() => acquireRestoreStagingSharedFence({ restoreStagingDir: regularFile }))
      .toThrow(expect.objectContaining({ code: 'RESTORE_LOCKED', status: 409 }));
    const realRestDir = mkDir('fence-rest-ok');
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
      recordIntent: rec => realAudit.recordIntent(rec),
      recordProgress: async () => { throw Object.assign(new Error('enospc'), { code: 'BACKUP_RETENTION_DISK_FULL', status: 507 }); },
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
  });
});
