'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const createTempDirCleanup = require('./temp-dir-cleanup');
const {
  ARCHIVE_JOURNAL_LEAF,
  ARCHIVE_JOURNAL_TMP_LEAF,
  ARCHIVE_QUARANTINE_DIR_PREFIX,
  openApplyDestinationRoot,
  openArchiveUnlinkJournal,
  unlinkPinnedArchivePoint,
  recoverArchiveQuarantine
} = require('../lib/backup-retention-apply');
const { renameAt2NoReplaceSync } = require('../lib/backup-retention-fences');
const { createBackupRetentionAuditStore } = require('../lib/backup-retention-audit');
const { executeRetentionApply } = require('../lib/backup-retention-apply-orchestrator');
const { validateApplyRequest, evaluateRetentionPreview } = require('../lib/backup-retention-preview');
const { buildValidSelectiveArchiveSync } = require('./helpers/retention-valid-archive');

const cleanup = createTempDirCleanup(fs, { restoreWritable: true });
const ID_OLD = '11111111-1111-4111-8111-111111111111';
const ID_SURV = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2026-01-15T00:00:00.000Z');
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

let root;

function fsOverrides(overrides) {
  return new Proxy(fs, {
    get(target, key) {
      return Object.hasOwn(overrides, key) ? overrides[key] : target[key];
    }
  });
}

function mkPrivateDir(sub) {
  const dir = path.join(root, sub);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

function openDirHandle(dir) {
  return () => {
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    return { fd, close() { try { fs.closeSync(fd); } catch (_) { /* ok */ } } };
  };
}

function writeValidArchive(dir, id, tag, verifiedAt, destId = 'dest-q') {
  const buf = buildValidSelectiveArchiveSync(id, { payload: tag });
  const zipPath = path.join(dir, `backup-delivery-${id}.zip`);
  const recPath = path.join(dir, `backup-delivery-${id}.receipt.json`);
  fs.writeFileSync(zipPath, buf, { mode: 0o600 });
  const hash = sha256(buf);
  fs.writeFileSync(recPath, JSON.stringify({
    version: 1, attempt_id: id, destination: { id: destId },
    source: { sha256: hash, bytes: buf.length, archive_version: 2, encryption: 'plain', job_id: `job-${tag}` },
    verification: { outcome: 'verified', verified_at: verifiedAt }
  }), { mode: 0o600 });
  return {
    point_id: id, category: 'application_archives', source_kind: 'manual_delivery',
    sha256: hash, source_job_id: `job-${tag}`, cycle_id: null,
    timestamp_ms: Date.parse(verifiedAt), archive_prefix: 'backup-delivery',
    archive_stat: fs.lstatSync(zipPath, { bigint: true }),
    receipt_stat: fs.lstatSync(recPath, { bigint: true }),
    zipPath, recPath
  };
}

beforeEach(() => {
  root = cleanup.trackTempDir(path.join(os.tmpdir(), 'ret-arch-quarantine-'));
});

afterEach(() => {
  cleanup.cleanupTempDirs();
});

describe('Archive quarantine durability, pair recovery, and camera scrub budget', () => {
  test('publishes journal updates atomically while retaining prior valid journal on temp write failure', () => {
    const dir = mkPrivateDir('atomic-journal');
    const pt = writeValidArchive(dir, ID_OLD, 'old', '2026-01-01T00:00:00.000Z');
    const sess = openApplyDestinationRoot({ destination: { id: 'dest-q', root: dir }, openDestination: openDirHandle(dir) });
    let failTmpWrite = false;
    const faultFs = fsOverrides({
      writeSync: (...args) => {
        if (failTmpWrite) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        return fs.writeSync(...args);
      }
    });
    try {
      const journal = openArchiveUnlinkJournal({ fs: faultFs, session: sess, rootDev: sess.dev, uid: process.getuid() });
      const initialRaw = fs.readFileSync(path.join(dir, ARCHIVE_JOURNAL_LEAF), 'utf8');
      expect(JSON.parse(initialRaw).state).toBe('idle');

      failTmpWrite = true;
      expect(() => journal.beginPoint({
        point: pt, archivePrefix: 'backup-delivery',
        receiptLeaf: path.basename(pt.recPath), receiptStat: pt.receipt_stat,
        archiveLeaf: path.basename(pt.zipPath), archiveStat: pt.archive_stat
      })).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_DISK_FULL', status: 507 }));

      // Prior valid journal remains byte-for-byte intact and no torn .tmp file remains!
      expect(fs.readFileSync(path.join(dir, ARCHIVE_JOURNAL_LEAF), 'utf8')).toBe(initialRaw);
      expect(fs.existsSync(path.join(dir, ARCHIVE_JOURNAL_TMP_LEAF))).toBe(false);
      failTmpWrite = false;
      journal.close({ unlink: true, strict: true });
    } finally {
      sess.close();
    }
  });

  test('reconciles rename state after renameat2 helper failure and preserves journal when file moved', async () => {
    const dir = mkPrivateDir('rename-timeout');
    const rest = mkPrivateDir('rename-timeout-rest');
    const sched = mkPrivateDir('rename-timeout-sched');
    const aud = mkPrivateDir('rename-timeout-aud');
    const pt = writeValidArchive(dir, ID_OLD, 'old', '2026-01-01T00:00:00.000Z');
    writeValidArchive(dir, ID_SURV, 'surv', '2026-01-10T00:00:00.000Z');
    const sess = openApplyDestinationRoot({ destination: { id: 'dest-q', root: dir }, openDestination: openDirHandle(dir) });
    try {
      expect(() => unlinkPinnedArchivePoint({
        fs, session: sess, rootDev: sess.dev, point: pt, uid: process.getuid(),
        renameNoReplaceFn: opts => {
          renameAt2NoReplaceSync(opts);
          throw Object.assign(new Error('ETIMEDOUT'), { code: 'EIO' });
        }
      })).toThrow(expect.objectContaining({
        code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503,
        partialUnlink: true, fileQuarantined: true, mutationUncertain: true
      }));
      expect(fs.existsSync(path.join(dir, ARCHIVE_JOURNAL_LEAF))).toBe(true);
    } finally {
      sess.close();
    }

    // Recovery cleans up BOTH the quarantined receipt AND the companion orphan .zip!
    const rec = await recoverArchiveQuarantine({
      destination: { id: 'dest-q', root: dir }, openDestination: openDirHandle(dir), apply: true,
      restoreStagingDir: rest, scheduleStateDir: sched,
      auditStore: createBackupRetentionAuditStore({ auditDir: aud })
    });
    expect(rec.destinations[0]).toMatchObject({
      state: 'recovered',
      recovered_files: [`backup-delivery-${ID_OLD}.receipt.json`, `backup-delivery-${ID_OLD}.zip`]
    });
    expect(fs.existsSync(pt.recPath)).toBe(false);
    expect(fs.existsSync(pt.zipPath)).toBe(false);
    expect(fs.existsSync(path.join(dir, ARCHIVE_JOURNAL_LEAF))).toBe(false);
  });

  test('rechecks pins and cancellation synchronously immediately before recovery deletion', async () => {
    const dir = mkPrivateDir('sync-pin-recovery');
    const rest = mkPrivateDir('sync-pin-rest');
    const sched = mkPrivateDir('sync-pin-sched');
    const aud = mkPrivateDir('sync-pin-aud');
    const pt = writeValidArchive(dir, ID_OLD, 'old', '2026-01-01T00:00:00.000Z');
    writeValidArchive(dir, ID_SURV, 'surv', '2026-01-10T00:00:00.000Z');
    const sess = openApplyDestinationRoot({ destination: { id: 'dest-q', root: dir }, openDestination: openDirHandle(dir) });
    try {
      expect(() => unlinkPinnedArchivePoint({
        fs, session: sess, rootDev: sess.dev, point: pt, uid: process.getuid(),
        renameNoReplaceFn: opts => { renameAt2NoReplaceSync(opts); throw Object.assign(new Error('timeout'), { code: 'EIO' }); }
      })).toThrow();
    } finally { sess.close(); }

    // Pin added DURING awaited survivor revalidation stops unlink synchronously!
    const auditStore = createBackupRetentionAuditStore({ auditDir: aud });
    await expect(recoverArchiveQuarantine({
      destination: { id: 'dest-q', root: dir }, openDestination: openDirHandle(dir), apply: true,
      restoreStagingDir: rest, scheduleStateDir: sched, auditStore,
      assertSurvivorsIntactAsyncFn: async () => {
        fs.writeFileSync(path.join(dir, '.retention-pins.json'),
          JSON.stringify({ version: 1, pinned_point_ids: [pt.sha256] }), { mode: 0o600 });
      }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    expect(fs.existsSync(pt.zipPath)).toBe(true);
    fs.unlinkSync(path.join(dir, '.retention-pins.json'));

    // AbortSignal arriving during awaited survivor check stops unlink synchronously!
    const ac = new AbortController();
    await expect(recoverArchiveQuarantine({
      destination: { id: 'dest-q', root: dir }, openDestination: openDirHandle(dir), apply: true,
      restoreStagingDir: rest, scheduleStateDir: sched, auditStore, signal: ac.signal,
      assertSurvivorsIntactAsyncFn: async () => { ac.abort(); }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
    expect(fs.existsSync(pt.zipPath)).toBe(true);
  });

  test('recovers empty prepared quarantine directories and stale journal temp files while rejecting non-empty unjournaled dirs', async () => {
    const dir = mkPrivateDir('prep-recover');
    const rest = mkPrivateDir('prep-rest');
    const sched = mkPrivateDir('prep-sched');
    const aud = mkPrivateDir('prep-aud');
    writeValidArchive(dir, ID_SURV, 'surv', '2026-01-10T00:00:00.000Z');
    const auditStore = createBackupRetentionAuditStore({ auditDir: aud });

    const prepQ = path.join(dir, `${ARCHIVE_QUARANTINE_DIR_PREFIX}${'a'.repeat(32)}.d`);
    fs.mkdirSync(prepQ, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, ARCHIVE_JOURNAL_TMP_LEAF), '{partial', { mode: 0o600 });

    const rec = await recoverArchiveQuarantine({
      destination: { id: 'dest-q', root: dir }, openDestination: openDirHandle(dir), apply: true,
      restoreStagingDir: rest, scheduleStateDir: sched, auditStore
    });
    expect(rec.destinations[0]).toMatchObject({ state: 'journal_only' });
    expect(fs.existsSync(prepQ)).toBe(false);
    expect(fs.existsSync(path.join(dir, ARCHIVE_JOURNAL_TMP_LEAF))).toBe(false);

    // Non-empty unjournaled quarantine dir STILL fails closed!
    fs.mkdirSync(prepQ, { mode: 0o700 });
    fs.writeFileSync(path.join(prepQ, 'stray'), 'data', { mode: 0o600 });
    await expect(recoverArchiveQuarantine({
      destination: { id: 'dest-q', root: dir }, openDestination: openDirHandle(dir), apply: true,
      restoreStagingDir: rest, scheduleStateDir: sched, auditStore
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
  });

  test('accepts btrfs directory nlink of 1 and retains journal + propagates failure when rmdir fails', () => {
    const dir = mkPrivateDir('btrfs-and-rmdir');
    const pt = writeValidArchive(dir, ID_OLD, 'old', '2026-01-01T00:00:00.000Z');
    const sess = openApplyDestinationRoot({ destination: { id: 'dest-q', root: dir }, openDestination: openDirHandle(dir) });
    try {
      const btrfsFs = fsOverrides({
        fstatSync: (fd, opts) => {
          const st = fs.fstatSync(fd, opts);
          if (st.isDirectory() && fd !== sess.fd) {
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { nlink: 1n });
          }
          return st;
        }
      });
      const j = openArchiveUnlinkJournal({ fs: btrfsFs, session: sess, rootDev: sess.dev, uid: process.getuid() });
      j.close({ unlink: true, strict: true });

      // Failed rmdirSync retains .retention-archive-journal.json and throws when strict: true!
      const rmdirFailFs = fsOverrides({
        rmdirSync: () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); }
      });
      expect(() => unlinkPinnedArchivePoint({
        fs: rmdirFailFs, session: sess, rootDev: sess.dev, point: pt, uid: process.getuid()
      })).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));
      expect(fs.existsSync(path.join(dir, ARCHIVE_JOURNAL_LEAF))).toBe(true);
      expect(fs.readdirSync(dir).some(n => n.startsWith(ARCHIVE_QUARANTINE_DIR_PREFIX))).toBe(true);
    } finally {
      sess.close();
    }
  });

  test('gives camera session a separate lifetime budget exceeding scrubMaxDurationMs and honors explicit override', async () => {
    const camDir = mkPrivateDir('cam-budget');
    const scratch = mkPrivateDir('cam-budget-scratch');
    const aud = mkPrivateDir('cam-budget-aud');
    const c1 = '1'.repeat(32);
    const c2 = '2'.repeat(32);
    const camScope = {
      scope_id: 'camera:default', category: 'raw_camera_media', destination_id: null,
      destination_label: 'Raw Camera', status: 'ok', fail_closed_reason: null,
      byte_accounting_mode: 'hardlink_exclusive_inodes', restore_anchors_inspected: true,
      points: [
        { point_id: c1, category: 'raw_camera_media', source_kind: 'raw_camera_point', timestamp_iso: '2026-01-01T00:00:00.000Z', timestamp_ms: Date.parse('2026-01-01T00:00:00.000Z'), published_seq: 1, measured_bytes: 10, sha256: null, manifest_sha256: 'a'.repeat(64), inode_keys: ['1:1'] },
        { point_id: c2, category: 'raw_camera_media', source_kind: 'raw_camera_point', timestamp_iso: '2026-01-10T00:00:00.000Z', timestamp_ms: Date.parse('2026-01-10T00:00:00.000Z'), published_seq: 2, measured_bytes: 20, sha256: null, manifest_sha256: 'b'.repeat(64), inode_keys: ['1:2'] }
      ],
      unverified_entries: [], pinned_ids: [], active_anchors: [], required_latest_point_id: null,
      inode_sizes: new Map([['1:1', 10], ['1:2', 20]])
    };
    const preview = evaluateRetentionPreview({
      request: { policy: { keep_last: 1 }, categories: ['raw_camera_media'] },
      scopes: [camScope], nowMs: NOW
    });
    const req = validateApplyRequest({
      policy: { keep_last: 1 }, categories: ['raw_camera_media'],
      confirm_preview_digest: preview.preview_digest
    }, NOW);
    const runWithBudgets = async extra => {
      let observed = null;
      await executeRetentionApply({
        applyRequest: req, nowMs: NOW, nowFn: () => NOW, interfaceKind: 'http', actorId: 'owner-1',
        archiveTargets: { earlyFailure: false, destinations: [] },
        cameraTarget: { configState: 'idle', destRoot: camDir, targetConfig: { dest: camDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: '/tmp/w.json' } },
        scratchContext: { resolvedScratchDirs: [scratch], scratchResolveFailed: false, cameraAnchorsInspected: true },
        auditStore: createBackupRetentionAuditStore({ auditDir: aud }),
        inspectCameraAsync: async () => camScope,
        inspectRestoreAsync: async () => ({ appAnchors: [], cameraAnchors: [], appFailClosedReason: null, cameraFailClosedReason: null }),
        openCameraSessionFn: async opts => {
          observed = opts.timeoutMs;
          return {
            survivingPointsVerified: 1, assertAlive() {},
            async awaitReadyForPoint() {},
            async authorizeRetire(cand) { return { run_id: cand.point_id, manifest_sha256: cand.manifest_sha256, reclaimed_bytes: 10, preserved_shared_links: 0 }; },
            async finish() {}, async abort() {}
          };
        },
        ...extra
      });
      return observed;
    };
    // Default session lifetime strictly exceeds scrubMaxDurationMs (2x scrub or >= 20 min)
    expect(await runWithBudgets({ scrubMaxDurationMs: 1800000 })).toBe(3600000);
    // Explicit cameraSessionMaxDurationMs overrides independently
    expect(await runWithBudgets({ scrubMaxDurationMs: 600000, cameraSessionMaxDurationMs: 2400000 })).toBe(2400000);
  });

  test('verifies all selected destinations before deleting any point in multi-destination recovery', async () => {
    const dirA = mkPrivateDir('multi-phase1-a');
    const dirB = mkPrivateDir('multi-phase1-b');
    const rest = mkPrivateDir('multi-phase1-rest');
    const sched = mkPrivateDir('multi-phase1-sched');
    const aud = mkPrivateDir('multi-phase1-aud');
    const ptA = writeValidArchive(dirA, ID_OLD, 'old-a', '2026-01-01T00:00:00.000Z', 'dest-a');
    writeValidArchive(dirA, ID_SURV, 'surv-a', '2026-01-10T00:00:00.000Z', 'dest-a');
    const ptB = writeValidArchive(dirB, ID_OLD, 'old-b', '2026-01-01T00:00:00.000Z', 'dest-b');
    const survB = writeValidArchive(dirB, ID_SURV, 'surv-b', '2026-01-10T00:00:00.000Z', 'dest-b');
    const quarantinePoint = (d, id, pt) => {
      const s = openApplyDestinationRoot({ destination: { id, root: d }, openDestination: openDirHandle(d) });
      try {
        expect(() => unlinkPinnedArchivePoint({
          fs, session: s, rootDev: s.dev, point: pt, uid: process.getuid(),
          renameNoReplaceFn: opts => { renameAt2NoReplaceSync(opts); throw Object.assign(new Error('timeout'), { code: 'EIO' }); }
        })).toThrow();
      } finally { s.close(); }
    };
    quarantinePoint(dirA, 'dest-a', ptA);
    quarantinePoint(dirB, 'dest-b', ptB);
    // Corrupt survivor in destination B -> Phase 1 fails closed 409 with ZERO deletions in destination A!
    const origSurvB = fs.readFileSync(survB.zipPath);
    fs.writeFileSync(survB.zipPath, 'corrupt-b', { mode: 0o600 });
    const openByDest = d => openDirHandle(d.root)();
    const auditStore = createBackupRetentionAuditStore({ auditDir: aud });
    await expect(recoverArchiveQuarantine({
      destinations: [{ id: 'dest-a', root: dirA }, { id: 'dest-b', root: dirB }],
      openDestination: openByDest, apply: true,
      restoreStagingDir: rest, scheduleStateDir: sched, auditStore
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    expect(fs.existsSync(ptA.zipPath)).toBe(true);
    expect(fs.existsSync(path.join(dirA, ARCHIVE_JOURNAL_LEAF))).toBe(true);

    // Restore survivor B -> both pass Phase 1; pin dest-b mid-Phase 2 -> dest-a recovers and partialApply is returned!
    fs.writeFileSync(survB.zipPath, origSurvB, { mode: 0o600 });
    let progressCount = 0;
    const midPinStore = {
      auditDir: auditStore.auditDir,
      acquireRunLockAsync: id => auditStore.acquireRunLockAsync(id),
      recordIntent: (r, o) => auditStore.recordIntent(r, o),
      recordProgress: async (id, r) => {
        progressCount++;
        const out = await auditStore.recordProgress(id, r);
        if (progressCount === 2) {
          fs.writeFileSync(path.join(dirB, '.retention-pins.json'),
            JSON.stringify({ version: 1, pinned_point_ids: [ptB.sha256] }), { mode: 0o600 });
        }
        return out;
      },
      recordOutcome: (id, r) => auditStore.recordOutcome(id, r)
    };
    let partErr;
    try {
      await recoverArchiveQuarantine({
        destinations: [{ id: 'dest-a', root: dirA }, { id: 'dest-b', root: dirB }],
        openDestination: openByDest, apply: true,
        restoreStagingDir: rest, scheduleStateDir: sched, auditStore: midPinStore
      });
    } catch (e) { partErr = e; }
    expect(partErr).toMatchObject({ code: 'BACKUP_RETENTION_APPLY_PARTIAL', status: 503, auditPersisted: true });
    expect(partErr.partialApply.totals).toMatchObject({ deleted_points: 1, failed_points: 1 });
    expect(fs.existsSync(ptA.zipPath)).toBe(false);
    expect(fs.existsSync(ptB.zipPath)).toBe(true);
  });

  test('executes async flock and renameat2 off the event loop and enforces per-line streaming stdout cap', async () => {
    const {
      acquireFdFlockAsync,
      acquireDirectoryFenceAsync,
      acquireDestinationSharedFenceAsync,
      acquireRestoreStagingSharedFenceAsync,
      renameAt2NoReplaceAsync
    } = require('../lib/backup-retention-fences');
    const { runCameraCli } = require('../lib/backup-schedule-runner');
    const { validateScheduleStateMount } = require('../scripts/check-compose-env');

    const d = mkPrivateDir('async-fences');
    fs.writeFileSync(path.join(d, 'src.txt'), 'hello', { mode: 0o600 });
    const dfd = fs.openSync(d, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      await expect(acquireFdFlockAsync({ fd: dfd, shared: true })).resolves.toBe(true);
      await expect(acquireDestinationSharedFenceAsync({ fd: dfd })).resolves.toBe(true);
      await expect(renameAt2NoReplaceAsync({ srcDirFd: dfd, srcLeaf: 'src.txt', dstDirFd: dfd, dstLeaf: 'dst.txt' })).resolves.toBe(true);
      expect(fs.readFileSync(path.join(d, 'dst.txt'), 'utf8')).toBe('hello');
    } finally { fs.closeSync(dfd); }

    const dirFence = await acquireDirectoryFenceAsync({ root: d, shared: true });
    const restFence = await acquireRestoreStagingSharedFenceAsync({ restoreStagingDir: d });
    restFence.close();
    dirFence.close();

    // Streaming stdout exceeds 512 KiB cumulatively across many lines (< 512 KiB each) -> succeeds cleanly!
    const lines = [];
    const okStream = await runCameraCli({
      pythonBin: '/usr/bin/python3',
      args: ['-c', 'import sys\nfor i in range(700):\n    print("{\\"i\\":" + str(i) + ",\\"p\\":\\"" + ("a"*1000) + "\\"}", flush=True)'],
      cwd: root, env: { LC_ALL: 'C' }, timeoutMs: 15000, streamEvents: true,
      onStdoutLine: line => lines.push(line)
    });
    expect(lines).toHaveLength(700);
    expect(okStream.rawStdout.length).toBeLessThanOrEqual(512 * 1024);

    // Single streaming event line exceeding 512 KiB -> rejected with BACKUP_SCHEDULE_CAMERA_OUTPUT_EXCEEDED!
    await expect(runCameraCli({
      pythonBin: '/usr/bin/python3',
      args: ['-c', 'print("x" * (600 * 1024), flush=True)'],
      cwd: root, env: { LC_ALL: 'C' }, timeoutMs: 15000, streamEvents: true,
      onStdoutLine: () => {}
    })).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CAMERA_OUTPUT_EXCEEDED' });

    // Compose preflight validates persistent /data/backup-scheduler-state bind mount!
    const schedSrc = mkPrivateDir('compose-sched-state');
    const composeCfg = {
      services: {
        app: {
          user: `${process.getuid()}:${process.getgid()}`,
          environment: { BACKUP_SCHEDULE_STATE_DIR: '/data/backup-scheduler-state' },
          volumes: [{ type: 'bind', source: schedSrc, target: '/data/backup-scheduler-state', bind: { create_host_path: false } }]
        }
      }
    };
    expect(validateScheduleStateMount({
      cwd: root, envContent: `BACKUP_SCHEDULE_STATE_HOST_DIR=${schedSrc}`, composeConfig: composeCfg
    })).toBe(true);
    fs.chmodSync(schedSrc, 0o755);
    expect(() => validateScheduleStateMount({
      cwd: root, envContent: `BACKUP_SCHEDULE_STATE_HOST_DIR=${schedSrc}`, composeConfig: composeCfg
    })).toThrow(/0700/);

    // Finding 10: deploy-readiness allows RESTRICT_BACKUP_SCHEDULE_STATE_PERMISSIONS without throwing!
    const YAML = require('yaml');
    const { checkDeployReadiness } = require('../scripts/delivery/deploy-readiness');
    const drInst = mkPrivateDir('dr-sched-inst');
    const drData = mkPrivateDir('dr-sched-inst/data');
    const drState = mkPrivateDir('dr-sched-state');
    const drSched = mkPrivateDir('dr-sched-inst/data/backup-scheduler-state');
    fs.chmodSync(drSched, 0o755);
    fs.writeFileSync(path.join(drInst, '.env'), 'TZ=UTC\n', { mode: 0o600 });
    fs.writeFileSync(path.join(drInst, 'docker-compose.yml'), YAML.stringify({
      services: {
        app: {
          environment: { BACKUP_SCHEDULE_STATE_DIR: '/data/backup-scheduler-state' },
          volumes: [{ type: 'bind', source: drSched, target: '/data/backup-scheduler-state' }]
        }
      }
    }), { mode: 0o600 });
    void drData;
    const drRes = checkDeployReadiness({
      installation: drInst, stateDir: drState,
      envFile: path.join(drInst, '.env'), composeFiles: ['docker-compose.yml']
    });
    expect(drRes.blockers).toContainEqual(expect.objectContaining({
      code: 'BACKUP_SCHEDULE_STATE_INVALID_PERMISSIONS',
      action: 'RESTRICT_BACKUP_SCHEDULE_STATE_PERMISSIONS'
    }));

    // Finding 8: buildCameraPruneArgs attaches --pin= and --active-anchor= for dash-prefixed IDs!
    const { buildCameraPruneArgs } = require('../lib/backup-schedule-runner');
    const dashArgs = buildCameraPruneArgs({
      schedule: {
        pythonBin: '/usr/bin/python3', scriptMode: 'module', camera: { dest: '/tmp/cam' },
        prune: { pins: ['-dash-pin'], activeAnchors: ['-dash-anchor'] }
      },
      repoRoot: path.resolve(__dirname, '..')
    });
    expect(dashArgs).toContain('--pin=-dash-pin');
    expect(dashArgs).toContain('--active-anchor=-dash-anchor');
  });

  test('rechecks syncPreUnlinkGuard after awaited quarantine rename and scrubs clean selected destinations before recovery', async () => {
    const { unlinkPinnedArchivePointAsync } = require('../lib/backup-retention-apply');
    const { renameAt2NoReplaceAsync } = require('../lib/backup-retention-fences');
    const { inspectActiveRestoreAnchorsReadOnlyAsync } = require('../lib/backup-retention-inventory');

    // Finding 2: eligibility failure arriving during awaited rename rolls back atomically without unlinking!
    const dirGuard = mkPrivateDir('sync-guard-async');
    const ptG = writeValidArchive(dirGuard, ID_OLD, 'g-old', '2026-01-01T00:00:00.000Z');
    const sessG = openApplyDestinationRoot({ destination: { id: 'dest-q', root: dirGuard }, openDestination: openDirHandle(dirGuard) });
    try {
      let abortedDuringRename = false;
      await expect(unlinkPinnedArchivePointAsync({
        fs, session: sessG, rootDev: sessG.dev, point: ptG, uid: process.getuid(),
        renameNoReplaceAsyncFn: async opts => {
          const out = await renameAt2NoReplaceAsync(opts);
          abortedDuringRename = true;
          return out;
        },
        syncPreUnlinkGuard: () => {
          if (abortedDuringRename) throw Object.assign(new Error('stale'), { code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 });
        }
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 });
      expect(fs.existsSync(ptG.recPath)).toBe(true);
      expect(fs.existsSync(ptG.zipPath)).toBe(true);
    } finally { sessG.close(); }

    // Finding 3: clean selected destination with corrupt survivor blocks recovery of another quarantined destination!
    const dirQ = mkPrivateDir('clean-dest-check-q');
    const dirCleanCorrupt = mkPrivateDir('clean-dest-check-c');
    const rest = mkPrivateDir('clean-dest-check-rest');
    const sched = mkPrivateDir('clean-dest-check-sched');
    const aud = mkPrivateDir('clean-dest-check-aud');
    const ptQ = writeValidArchive(dirQ, ID_OLD, 'q-old', '2026-01-01T00:00:00.000Z', 'dest-a');
    writeValidArchive(dirQ, ID_SURV, 'q-surv', '2026-01-10T00:00:00.000Z', 'dest-a');
    const cleanSurv = writeValidArchive(dirCleanCorrupt, ID_SURV, 'c-surv', '2026-01-10T00:00:00.000Z', 'dest-b');
    const cleanOrig = fs.readFileSync(cleanSurv.zipPath);
    const sameSizeCorrupt = Buffer.from(cleanOrig);
    sameSizeCorrupt[sameSizeCorrupt.length - 1] ^= 0xff;
    fs.writeFileSync(cleanSurv.zipPath, sameSizeCorrupt, { mode: 0o600 });
    const sQ = openApplyDestinationRoot({ destination: { id: 'dest-a', root: dirQ }, openDestination: openDirHandle(dirQ) });
    try {
      expect(() => unlinkPinnedArchivePoint({
        fs, session: sQ, rootDev: sQ.dev, point: ptQ, uid: process.getuid(),
        renameNoReplaceFn: opts => { renameAt2NoReplaceSync(opts); throw Object.assign(new Error('timeout'), { code: 'EIO' }); }
      })).toThrow();
    } finally { sQ.close(); }
    await expect(recoverArchiveQuarantine({
      destinations: [{ id: 'dest-a', root: dirQ }, { id: 'dest-b', root: dirCleanCorrupt }],
      openDestination: d => openDirHandle(d.root)(), apply: true,
      restoreStagingDir: rest, scheduleStateDir: sched,
      auditStore: createBackupRetentionAuditStore({ auditDir: aud })
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
    expect(fs.existsSync(ptQ.zipPath)).toBe(true);

    // Finding 7: async inventory flock probe honors AbortSignal cleanly without blocking the event loop!
    const lockScratch = mkPrivateDir('async-flock-probe-scratch');
    fs.writeFileSync(path.join(lockScratch, '.c14-restore.lock'), '', { mode: 0o600 });
    const okRes = await inspectActiveRestoreAnchorsReadOnlyAsync({
      restoreStagingDir: null, cameraScratchDirs: [lockScratch]
    });
    expect(okRes.cameraFailClosedReason).toBeNull();
    const ac = new AbortController();
    ac.abort();
    await expect(inspectActiveRestoreAnchorsReadOnlyAsync({
      restoreStagingDir: null, cameraScratchDirs: [lockScratch], signal: ac.signal
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_ABORTED' });
  });

  test('revalidates survivors after rename, honors syncPreUnlinkGuard in sync unlink, separates scheduler state from its own exclusions, and rechecks Owner after async root lookup', async () => {
    const { unlinkPinnedArchivePointAsync } = require('../lib/backup-retention-apply');
    const { renameAt2NoReplaceAsync } = require('../lib/backup-retention-fences');
    const {
      buildBackupDestinationComposition,
      buildBackupSchedulerComposition
    } = require('../lib/route-wiring/backup-diagnostics-routes');
    const { createBackupDestinationService } = require('../lib/services/backup-destinations');

    // 1. asyncPostRenameCheck catches survivor corruption during awaited rename and rolls back atomically!
    const dirSurv = mkPrivateDir('post-rename-surv');
    const ptS = writeValidArchive(dirSurv, ID_OLD, 's-old', '2026-01-01T00:00:00.000Z');
    const sessS = openApplyDestinationRoot({ destination: { id: 'dest-q', root: dirSurv }, openDestination: openDirHandle(dirSurv) });
    try {
      let postRenameCalls = 0;
      await expect(unlinkPinnedArchivePointAsync({
        fs, session: sessS, rootDev: sessS.dev, point: ptS, uid: process.getuid(),
        renameNoReplaceAsyncFn: renameAt2NoReplaceAsync,
        asyncPostRenameCheck: async () => {
          postRenameCalls++;
          throw Object.assign(new Error('corrupt'), { code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
        }
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
      expect(postRenameCalls).toBe(1);
      expect(fs.existsSync(ptS.recPath)).toBe(true);
      expect(fs.existsSync(ptS.zipPath)).toBe(true);

      // Sync unlinkPinnedArchivePoint also honors syncPreUnlinkGuard and rolls back!
      ptS.receipt_stat = fs.lstatSync(ptS.recPath, { bigint: true });
      let syncGuardCalls = 0;
      expect(() => unlinkPinnedArchivePoint({
        fs, session: sessS, rootDev: sessS.dev, point: ptS, uid: process.getuid(),
        syncPreUnlinkGuard: () => {
          syncGuardCalls++;
          throw Object.assign(new Error('stale'), { code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 });
        }
      })).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 }));
      expect(syncGuardCalls).toBe(1);
      expect(fs.existsSync(ptS.recPath)).toBe(true);
    } finally { sessS.close(); }

    // 2. Production composition: enabled C10 using default <parent>/backup-scheduler-state does NOT collide
    //    with persistentRoots, while a backup destination targeting that scheduler state dir STILL fails closed!
    const wireRoot = mkPrivateDir('wire-sched-root');
    const wireNotes = mkPrivateDir('wire-sched-root/notes');
    const wireTl = mkPrivateDir('wire-sched-root/timelapse');
    const wirePub = mkPrivateDir('wire-sched-root/public');
    const wireStage = mkPrivateDir('wire-sched-root/staging');
    const wireDemo = mkPrivateDir('wire-sched-root/demo');
    const wireProf = mkPrivateDir('wire-sched-root/profile');
    const wireLc = mkPrivateDir('wire-sched-root/lifecycle');
    const wireExport = mkPrivateDir('wire-sched-root/backup-export-staging');
    const wireRestore = mkPrivateDir('wire-sched-root/backup-restore-staging');
    const wireAudit = mkPrivateDir('wire-sched-root/backup-retention-audit');
    const wireSched = mkPrivateDir('wire-sched-root/backup-scheduler-state');
    const wireCamDest = mkPrivateDir('wire-sched-root/camera-dest');
    const wireAppDest = mkPrivateDir('wire-sched-root/app-dest');
    const appDestSt = fs.lstatSync(wireAppDest, { bigint: true });
    const schedSt = fs.lstatSync(wireSched, { bigint: true });
    const wireEnv = {
      BACKUP_EXPORT_STAGING_DIR: wireExport,
      BACKUP_RESTORE_STAGING_DIR: wireRestore,
      BACKUP_RETENTION_AUDIT_DIR: wireAudit,
      BACKUP_SCHEDULE_STATE_DIR: wireSched,
      BACKUP_DESTINATIONS_ENABLED: '1',
      BACKUP_DESTINATIONS_JSON: JSON.stringify({
        version: 1,
        destinations: [{
          id: 'app-a', label: 'App A', root: wireAppDest, kind: 'local', mount: null,
          expectedRoot: { dev: String(appDestSt.dev), ino: String(appDestSt.ino), uid: String(appDestSt.uid), mode: 0o700 }
        }]
      }),
      BACKUP_SCHEDULE_ENABLED: '1',
      BACKUP_SCHEDULE_JSON: JSON.stringify({
        version: 1,
        encryptionMode: 'plain',
        hour: 3,
        minute: 0,
        destinationId: 'app-a',
        camera: { sourceMode: 'local', sourceDir: wireTl, dest: wireCamDest },
        pythonBin: '/usr/bin/python3',
        scriptMode: 'module'
      })
    };
    const fakeDeps = {
      core: { fs, path, crypto, spawn: require('node:child_process').spawn },
      paths: {
        NOTES_DIR: wireNotes, TIMELAPSE_DIR: wireTl, PUBLIC_DIR: wirePub,
        STAGING_DIR: wireStage, DEMO_NOTES_DIR: wireDemo,
        RESIDENT_PROFILE_AUTHORITY_DIR: wireProf, LIFECYCLE_DIR: wireLc
      },
      rootDir: path.resolve(__dirname, '..'),
      restoreStagingDir: wireRestore,
      persistentRoots: [wireNotes, wireExport, wireRestore],
      auth: { localAuthEnabled: () => false },
      routeRuntime: {},
      registry: { loadRegistry: () => ({ terrariums: [] }) },
      observability: { backupLogger: { info() {}, warn() {}, error() {} } }
    };
    const destRt = buildBackupDestinationComposition(fakeDeps, new Map(), wireEnv);
    const schedSvc = buildBackupSchedulerComposition({
      deps: fakeDeps, destinationRuntime: destRt, backupExportState: { activeJobId: null },
      env: wireEnv, installationTimezone: 'Etc/UTC'
    });
    expect(schedSvc.config.state).toBe('available');
    expect(schedSvc.config.stateDir).toBe(wireSched);
    // Destination overlapping backup-scheduler-state STILL fails closed!
    const badDestRt = buildBackupDestinationComposition(fakeDeps, new Map(), {
      ...wireEnv,
      BACKUP_DESTINATIONS_JSON: JSON.stringify({
        version: 1,
        destinations: [{
          id: 'bad-a', label: 'Bad', root: wireSched, kind: 'local', mount: null,
          expectedRoot: { dev: String(schedSt.dev), ino: String(schedSt.ino), uid: String(schedSt.uid), mode: 0o700 }
        }]
      })
    });
    expect(badDestRt.destinationConfig.snapshot()).toMatchObject({
      state: 'invalid-configuration',
      destinations: []
    });
    // Pointing BACKUP_SCHEDULE_STATE_DIR at BACKUP_RETENTION_AUDIT_DIR is REJECTED with BACKUP_SCHEDULE_PATH_OVERLAP!
    const collidingEnv = { ...wireEnv, BACKUP_SCHEDULE_STATE_DIR: wireAudit };
    const collidingDestRt = buildBackupDestinationComposition(fakeDeps, new Map(), collidingEnv);
    const collidingSchedSvc = buildBackupSchedulerComposition({
      deps: fakeDeps, destinationRuntime: collidingDestRt, backupExportState: { activeJobId: null },
      env: collidingEnv, installationTimezone: 'Etc/UTC'
    });
    expect(collidingSchedSvc.config.state).toBe('invalid-configuration');
    expect(collidingSchedSvc.config.code).toBe('BACKUP_SCHEDULE_PATH_OVERLAP');

    // 2b. Quarantine dir fsync runs before journal slot advances AND recovery intent pre-populates planned_candidates!
    const dirSync = mkPrivateDir('qfd-fsync-order');
    const restSync = mkPrivateDir('qfd-fsync-rest');
    const schedSync = mkPrivateDir('qfd-fsync-sched');
    const audSync = mkPrivateDir('qfd-fsync-aud');
    const ptSync = writeValidArchive(dirSync, ID_OLD, 'sync-old', '2026-01-01T00:00:00.000Z');
    writeValidArchive(dirSync, ID_SURV, 'sync-surv', '2026-01-10T00:00:00.000Z');
    const orderEvents = [];
    const sessSync = openApplyDestinationRoot({ destination: { id: 'dest-q', root: dirSync }, openDestination: openDirHandle(dirSync) });
    const traceFs = fsOverrides({
      fsyncSync: fd => {
        if (fd !== sessSync.fd && fs.fstatSync(fd).isDirectory()) orderEvents.push('fsync_qdir');
        return fs.fsyncSync(fd);
      },
      renameSync: (src, dst) => {
        if (String(dst).endsWith(ARCHIVE_JOURNAL_LEAF)) {
          const doc = JSON.parse(fs.readFileSync(src, 'utf8'));
          orderEvents.push(`journal:${doc.state}:${doc.receipt?.status || ''}:${doc.archive?.status || ''}`);
        }
        return fs.renameSync(src, dst);
      }
    });
    try {
      await unlinkPinnedArchivePointAsync({
        fs: traceFs, session: sessSync, rootDev: sessSync.dev, point: ptSync, uid: process.getuid()
      });
    } finally { sessSync.close(); }
    expect(orderEvents.indexOf('fsync_qdir')).toBeGreaterThan(-1);
    expect(orderEvents.indexOf('fsync_qdir')).toBeLessThan(orderEvents.indexOf('journal:retiring_point:unlinked:live'));

    // Recovery intent includes pre-built scopes & planned_candidates AND fsyncs qFd before journal update!
    const ptRecSync = writeValidArchive(dirSync, ID_OLD, 'rec-sync', '2026-01-01T00:00:00.000Z');
    const sessRecSync = openApplyDestinationRoot({ destination: { id: 'dest-q', root: dirSync }, openDestination: openDirHandle(dirSync) });
    try {
      expect(() => unlinkPinnedArchivePoint({
        fs, session: sessRecSync, rootDev: sessRecSync.dev, point: ptRecSync, uid: process.getuid(),
        renameNoReplaceFn: opts => { renameAt2NoReplaceSync(opts); throw Object.assign(new Error('timeout'), { code: 'EIO' }); }
      })).toThrow();
    } finally { sessRecSync.close(); }
    let capturedIntent = null;
    const realAudSync = createBackupRetentionAuditStore({ auditDir: audSync });
    const spyAudSync = {
      auditDir: realAudSync.auditDir,
      acquireRunLockAsync: id => realAudSync.acquireRunLockAsync(id),
      recordIntent: (rec, opts) => { capturedIntent = rec; return realAudSync.recordIntent(rec, opts); },
      recordProgress: (id, rec) => realAudSync.recordProgress(id, rec),
      recordOutcome: (id, rec) => realAudSync.recordOutcome(id, rec)
    };
    const recEvents = [];
    const recTraceFs = fsOverrides({
      fsyncSync: fd => {
        try {
          if (fs.fstatSync(fd).isDirectory() && fs.realpathSync(`/proc/self/fd/${fd}`).includes(ARCHIVE_QUARANTINE_DIR_PREFIX)) {
            recEvents.push('rec_fsync_qdir');
          }
        } catch (_) { /* ignore */ }
        return fs.fsyncSync(fd);
      },
      renameSync: (src, dst) => {
        if (String(dst).endsWith(ARCHIVE_JOURNAL_LEAF)) {
          const doc = JSON.parse(fs.readFileSync(src, 'utf8'));
          recEvents.push(`rec_journal:${doc.receipt?.status || ''}:${doc.archive?.status || ''}`);
        }
        return fs.renameSync(src, dst);
      }
    });
    await recoverArchiveQuarantine({
      destination: { id: 'dest-q', root: dirSync }, openDestination: openDirHandle(dirSync), apply: true,
      restoreStagingDir: restSync, scheduleStateDir: schedSync, auditStore: spyAudSync, fs: recTraceFs
    });
    expect(capturedIntent.scopes).toHaveLength(1);
    expect(capturedIntent.scopes[0].planned_candidates).toEqual([expect.objectContaining({ point_id: ID_OLD })]);
    expect(recEvents.indexOf('rec_fsync_qdir')).toBeGreaterThan(-1);
    expect(recEvents.indexOf('rec_fsync_qdir')).toBeLessThan(recEvents.indexOf('rec_journal:unlinked:live'));

    // 3. Revoked Owner during async rootForAttempt in reconcileExisting closes session and rejects without mutating!
    const dRoot = mkPrivateDir('dest-auth-race');
    const dStat = fs.lstatSync(dRoot, { bigint: true });
    const dIdentity = { dev: String(dStat.dev), ino: String(dStat.ino), uid: Number(dStat.uid), mode: 0o700 };
    let ownerLive = true;
    let sessionClosed = 0;
    let journalUpdated = 0;
    const fakeAttemptId = '33333333-3333-4333-8333-333333333333';
    const fakeAttempt = {
      attemptId: fakeAttemptId, destinationId: 'dest-a', configRevision: 'a'.repeat(64),
      destinationIdentity: { ...dIdentity, rootSha256: sha256(Buffer.from(dRoot)) },
      status: 'accepted', phase: 'accepted', sourceJobId: 'job-1', sourceSha256: 'b'.repeat(64), sourceBytes: 10
    };
    const destSvc = createBackupDestinationService({
      fs, path, crypto, now: () => NOW,
      getOwner: () => ({ userId: 'owner-1', sessionId: 's1', authorityRevision: 1 }),
      isOwnerLive: () => ownerLive,
      config: {
        snapshot: () => ({
          enabled: true, state: 'available', revision: 'a'.repeat(64),
          destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: dRoot, identity: dIdentity }]
        }),
        openDestination: () => ({
          fd: 3, identity: dIdentity, assertPlacement() {},
          close() { sessionClosed++; }
        })
      },
      acquireSharedFenceFn: async () => { ownerLive = false; return true; },
      journal: {
        getAttempt: () => fakeAttempt,
        findByIdempotencyKey: () => null,
        status: () => ({ loaded: true, blocked: false }),
        listPending: () => [fakeAttempt],
        createAttempt: () => { journalUpdated++; },
        updateAttempt: () => { journalUpdated++; },
        needsSourceReleaseReconciliation: () => false
      },
      assessFutureAllocations: () => ({ status: 'ok' }),
      artifactProvider: { acquire: () => {} }
    });
    await expect(destSvc.cancel({}, fakeAttemptId, {}))
      .rejects.toMatchObject({ status: 403 });
    expect(sessionClosed).toBe(1);
    expect(journalUpdated).toBe(0);
  });

  test('rejects incomplete or unbound retiring_point journals and waits for SIGKILL child close before reconciling rename', async () => {
    const { EventEmitter } = require('node:events');
    const { unlinkPinnedArchivePointAsync } = require('../lib/backup-retention-apply');
    const { renameAt2NoReplaceAsync } = require('../lib/backup-retention-fences');

    // 1. Tampered retiring_point journals missing sha256, missing timestamp_ms, mismatched slot leaf, or missing scheduled cycle_id fail closed!
    const dirJ = mkPrivateDir('tampered-journal');
    const restJ = mkPrivateDir('tampered-rest');
    const schedJ = mkPrivateDir('tampered-sched');
    const audJ = mkPrivateDir('tampered-aud');
    const ptOld = writeValidArchive(dirJ, ID_OLD, 'j-old', '2026-01-01T00:00:00.000Z');
    const ptSurv = writeValidArchive(dirJ, ID_SURV, 'j-surv', '2026-01-10T00:00:00.000Z');
    const qDirName = `${ARCHIVE_QUARANTINE_DIR_PREFIX}${'4'.repeat(32)}.d`;
    const qDirPath = path.join(dirJ, qDirName);
    fs.mkdirSync(qDirPath, { mode: 0o700 });
    fs.chmodSync(qDirPath, 0o700);
    const qIno = String(fs.lstatSync(qDirPath, { bigint: true }).ino);
    const recSt = fs.lstatSync(ptOld.recPath, { bigint: true });
    const zipSt = fs.lstatSync(ptOld.zipPath, { bigint: true });
    const survZipSt = fs.lstatSync(ptSurv.zipPath, { bigint: true });
    fs.unlinkSync(ptOld.recPath);
    const baseJournal = {
      version: 1, state: 'retiring_point', apply_id: 'apply-1',
      quarantine_dir: qDirName, quarantine_dir_ino: qIno,
      point_id: ID_OLD, archive_prefix: 'backup-delivery',
      sha256: ptOld.sha256, source_job_id: ptOld.source_job_id, cycle_id: null,
      timestamp_ms: ptOld.timestamp_ms,
      receipt: {
        leaf: `backup-delivery-${ID_OLD}.receipt.json`, dev: String(recSt.dev), ino: String(recSt.ino),
        size: Number(recSt.size), mtime_ns: String(recSt.mtimeNs), status: 'unlinked', quarantine_entry: null
      },
      archive: {
        leaf: `backup-delivery-${ID_OLD}.zip`, dev: String(zipSt.dev), ino: String(zipSt.ino),
        size: Number(zipSt.size), mtime_ns: String(zipSt.mtimeNs), status: 'live', quarantine_entry: null
      }
    };
    const badVariants = [
      { ...baseJournal, sha256: null },
      { ...baseJournal, timestamp_ms: null },
      { ...baseJournal, archive: { ...baseJournal.archive, leaf: `backup-delivery-${ID_SURV}.zip`, ino: String(survZipSt.ino), size: Number(survZipSt.size), mtime_ns: String(survZipSt.mtimeNs) } },
      { ...baseJournal, archive_prefix: 'scheduled-backup', cycle_id: null, receipt: { ...baseJournal.receipt, leaf: `scheduled-backup-${ID_OLD}.receipt.json` }, archive: { ...baseJournal.archive, leaf: `scheduled-backup-${ID_OLD}.zip` } }
    ];
    const audStore = createBackupRetentionAuditStore({ auditDir: audJ });
    for (const variant of badVariants) {
      fs.writeFileSync(path.join(dirJ, ARCHIVE_JOURNAL_LEAF), JSON.stringify(variant), { mode: 0o600 });
      await expect(recoverArchiveQuarantine({
        destination: { id: 'dest-q', root: dirJ }, openDestination: openDirHandle(dirJ), apply: true,
        restoreStagingDir: restJ, scheduleStateDir: schedJ, auditStore: audStore
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
      expect(fs.existsSync(ptOld.zipPath)).toBe(true);
      expect(fs.existsSync(ptSurv.zipPath)).toBe(true);
    }

    // 2. renameAt2NoReplaceAsync on timeout AND abort waits for child 'close' after SIGKILL before settling!
    const dirKill = mkPrivateDir('kill-wait-close');
    const ptKill = writeValidArchive(dirKill, ID_OLD, 'k-old', '2026-01-01T00:00:00.000Z');
    const sessKill = openApplyDestinationRoot({ destination: { id: 'dest-q', root: dirKill }, openDestination: openDirHandle(dirKill) });
    try {
      // 2a. Abort path: sends SIGKILL, stays pending until 'close' fires!
      const abortChild = new EventEmitter();
      let abortKilled = false;
      abortChild.kill = sig => { abortKilled = sig === 'SIGKILL'; return true; };
      const ac = new AbortController();
      let abortSettled = false;
      const abortPromise = renameAt2NoReplaceAsync({
        srcDirFd: sessKill.fd, srcLeaf: 'a', dstDirFd: sessKill.fd, dstLeaf: 'b',
        spawn: () => abortChild, signal: ac.signal
      }).catch(err => { abortSettled = true; return err; });
      ac.abort();
      await Promise.resolve();
      await new Promise(resolve => setImmediate(resolve));
      expect(abortKilled).toBe(true);
      expect(abortSettled).toBe(false);
      abortChild.emit('close', null, 'SIGKILL');
      const abortErr = await abortPromise;
      expect(abortErr).toMatchObject({ code: 'EIO' });

      // 2b. Timeout path during unlinkPinnedArchivePointAsync: in-flight rename finishes before child emits 'close';
      //     reconciliation runs AFTER 'close' and accurately observes mutationUncertain + fileQuarantined!
      let killChildRef = null;
      let capturedArgs = null;
      let onKilledResolve;
      const onKilled = new Promise(resolve => { onKilledResolve = resolve; });
      let unlinkSettled = false;
      const unlinkPromise = unlinkPinnedArchivePointAsync({
        fs, session: sessKill, rootDev: sessKill.dev, point: ptKill, uid: process.getuid(),
        renameNoReplaceAsyncFn: opts => renameAt2NoReplaceAsync({
          ...opts,
          timeoutMs: 1,
          spawn: (_cmd, args, spawnOpts) => {
            capturedArgs = { srcLeaf: args[5], dstLeaf: args[6], srcDirFd: spawnOpts.stdio[3], dstDirFd: spawnOpts.stdio[4] };
            killChildRef = new EventEmitter();
            killChildRef.kill = () => { onKilledResolve(); return true; };
            return killChildRef;
          }
        })
      }).catch(err => { unlinkSettled = true; return err; });
      await onKilled;
      await new Promise(resolve => setImmediate(resolve));
      expect(unlinkSettled).toBe(false);
      // In-flight kernel rename completes before child exits and emits 'close'
      renameAt2NoReplaceSync(capturedArgs);
      killChildRef.emit('close', null, 'SIGKILL');
      const unlinkErr = await unlinkPromise;
      expect(unlinkErr.mutationUncertain).toBe(true);
      expect(unlinkErr.fileQuarantined).toBe(true);
      expect(fs.existsSync(path.join(dirKill, ARCHIVE_JOURNAL_LEAF))).toBe(true);
    } finally {
      sessKill.close();
    }

    // 3. Recovery preserves point_id, sha256, mutation_uncertain, and partialApply when live archive rename times out after moving OR rollback fails!
    const dirRecUnc = mkPrivateDir('rec-uncertain');
    const restRecUnc = mkPrivateDir('rec-uncertain-rest');
    const schedRecUnc = mkPrivateDir('rec-uncertain-sched');
    const audRecUnc = mkPrivateDir('rec-uncertain-aud');
    const ptRecUnc = writeValidArchive(dirRecUnc, ID_OLD, 'ru-old', '2026-01-01T00:00:00.000Z');
    writeValidArchive(dirRecUnc, ID_SURV, 'ru-surv', '2026-01-10T00:00:00.000Z');
    const qUncName = `${ARCHIVE_QUARANTINE_DIR_PREFIX}${'8'.repeat(32)}.d`;
    const qUncPath = path.join(dirRecUnc, qUncName);
    fs.mkdirSync(qUncPath, { mode: 0o700 });
    fs.chmodSync(qUncPath, 0o700);
    const rUncSt = fs.lstatSync(ptRecUnc.recPath, { bigint: true });
    const zUncSt = fs.lstatSync(ptRecUnc.zipPath, { bigint: true });
    fs.unlinkSync(ptRecUnc.recPath);
    fs.writeFileSync(path.join(dirRecUnc, ARCHIVE_JOURNAL_LEAF), JSON.stringify({
      version: 1, state: 'retiring_point', apply_id: 'apply-ru',
      quarantine_dir: qUncName, quarantine_dir_ino: String(fs.lstatSync(qUncPath, { bigint: true }).ino),
      point_id: ID_OLD, archive_prefix: 'backup-delivery',
      sha256: ptRecUnc.sha256, source_job_id: ptRecUnc.source_job_id, cycle_id: null,
      timestamp_ms: ptRecUnc.timestamp_ms,
      receipt: {
        leaf: `backup-delivery-${ID_OLD}.receipt.json`, dev: String(rUncSt.dev), ino: String(rUncSt.ino),
        size: Number(rUncSt.size), mtime_ns: String(rUncSt.mtimeNs), status: 'unlinked', quarantine_entry: null
      },
      archive: {
        leaf: `backup-delivery-${ID_OLD}.zip`, dev: String(zUncSt.dev), ino: String(zUncSt.ino),
        size: Number(zUncSt.size), mtime_ns: String(zUncSt.mtimeNs), status: 'live', quarantine_entry: null
      }
    }), { mode: 0o600 });
    const recUncAuditStore = createBackupRetentionAuditStore({ auditDir: audRecUnc });
    let recUncErr = null;
    try {
      await recoverArchiveQuarantine({
        destination: { id: 'dest-q', root: dirRecUnc }, openDestination: openDirHandle(dirRecUnc), apply: true,
        restoreStagingDir: restRecUnc, scheduleStateDir: schedRecUnc, auditStore: recUncAuditStore,
        renameNoReplaceAsyncFn: async opts => {
          renameAt2NoReplaceSync(opts);
          throw Object.assign(new Error('timeout after rename'), { code: 'EIO' });
        }
      });
    } catch (err) { recUncErr = err; }
    expect(recUncErr).toMatchObject({ code: 'BACKUP_RETENTION_APPLY_PARTIAL', status: 503 });
    expect(recUncErr.partialApply).toMatchObject({
      status: 'partial_failure',
      scopes: [expect.objectContaining({
        status: 'partial_failure',
        failed_points: [expect.objectContaining({
          point_id: ID_OLD, sha256: ptRecUnc.sha256, mutation_uncertain: true
        })]
      })]
    });
    const recUncRecords = recUncAuditStore.readRecords();
    expect(recUncRecords[0].status).toBe('partial_failure');
    expect(recUncRecords[0].scopes[0].failed_points[0]).toMatchObject({
      point_id: ID_OLD, sha256: ptRecUnc.sha256, mutation_uncertain: true
    });

    // 4. resolveRetentionAuditDir and production composition REJECT BACKUP_RETENTION_AUDIT_DIR inside PUBLIC_DIR or protected roots!
    const { resolveRetentionAuditDir } = require('../lib/backup-retention-audit');
    const pubRoot = mkPrivateDir('audit-pub-root');
    const pubDir = mkPrivateDir('audit-pub-root/public');
    const pubNotes = mkPrivateDir('audit-pub-root/notes');
    const pubAuditInside = path.join(pubDir, 'retention-audit');
    expect(() => resolveRetentionAuditDir({
      notesDir: pubNotes, env: { BACKUP_RETENTION_AUDIT_DIR: pubAuditInside, PUBLIC_DIR: pubDir }
    })).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 }));
    expect(() => resolveRetentionAuditDir({
      notesDir: pubNotes, env: { BACKUP_RETENTION_AUDIT_DIR: pubAuditInside }, excludedRoots: [pubDir]
    })).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 }));
    expect(fs.existsSync(pubAuditInside)).toBe(false);
    const { buildBackupDestinationComposition, buildBackupRetentionComposition } = require('../lib/route-wiring/backup-diagnostics-routes');
    const pubFakeDeps = {
      core: { fs, path, crypto, spawn: require('node:child_process').spawn },
      paths: { NOTES_DIR: pubNotes, PUBLIC_DIR: pubDir, TIMELAPSE_DIR: mkPrivateDir('audit-pub-root/tl'), STAGING_DIR: mkPrivateDir('audit-pub-root/st'), DEMO_NOTES_DIR: mkPrivateDir('audit-pub-root/demo') },
      rootDir: pubRoot, restoreStagingDir: mkPrivateDir('audit-pub-root/rest'),
      persistentRoots: [pubNotes, pubDir],
      auth: { localAuthEnabled: () => false }, routeRuntime: {},
      registry: { loadRegistry: () => ({ terrariums: [] }) },
      observability: { backupLogger: { info() {}, warn() {}, error() {} } }
    };
    const pubEnv = { BACKUP_RETENTION_AUDIT_DIR: pubAuditInside };
    const pubDestRt = buildBackupDestinationComposition(pubFakeDeps, new Map(), pubEnv);
    const pubRet = buildBackupRetentionComposition({
      deps: pubFakeDeps, destinationRuntime: pubDestRt, backupScheduler: { config: {}, inspectStatus: () => ({ state: 'disabled' }) },
      getCameraDestRoot: () => null, getCameraConfigState: () => ({ state: 'disabled' }), getCameraTargetConfig: () => null,
      env: pubEnv
    });
    expect(pubRet).toBeDefined();
    expect(fs.existsSync(pubAuditInside)).toBe(false);
  });

  test('normalizes absent quarantining receipt across repeated crashes, matches equal-timestamp ordering, and grants recovery artifact headroom', async () => {
    const dirNorm = mkPrivateDir('norm-repeat-crash');
    const restNorm = mkPrivateDir('norm-rest');
    const schedNorm = mkPrivateDir('norm-sched');
    const audNorm = mkPrivateDir('norm-aud');
    // Equal millisecond timestamp: ID_OLD (1111...) < ID_SURV (2222...), so preview authorizes deleting ID_OLD!
    const sameTs = '2026-01-10T00:00:00.000Z';
    const ptLow = writeValidArchive(dirNorm, ID_OLD, 'eq-low', sameTs);
    writeValidArchive(dirNorm, ID_SURV, 'eq-high', sameTs);
    const qNormName = `${ARCHIVE_QUARANTINE_DIR_PREFIX}${'a'.repeat(32)}.d`;
    const qNormPath = path.join(dirNorm, qNormName);
    fs.mkdirSync(qNormPath, { mode: 0o700 });
    fs.chmodSync(qNormPath, 0o700);
    const rLowSt = fs.lstatSync(ptLow.recPath, { bigint: true });
    const zLowSt = fs.lstatSync(ptLow.zipPath, { bigint: true });
    // Simulate Crash 1: receipt unlinked from quarantine, but journal still has receipt.status === 'quarantining'!
    fs.unlinkSync(ptLow.recPath);
    const normJournalPath = path.join(dirNorm, ARCHIVE_JOURNAL_LEAF);
    fs.writeFileSync(normJournalPath, JSON.stringify({
      version: 1, state: 'retiring_point', apply_id: 'apply-norm',
      quarantine_dir: qNormName, quarantine_dir_ino: String(fs.lstatSync(qNormPath, { bigint: true }).ino),
      point_id: ID_OLD, archive_prefix: 'backup-delivery',
      sha256: ptLow.sha256, source_job_id: ptLow.source_job_id, cycle_id: null,
      timestamp_ms: ptLow.timestamp_ms,
      receipt: {
        leaf: `backup-delivery-${ID_OLD}.receipt.json`, dev: String(rLowSt.dev), ino: String(rLowSt.ino),
        size: Number(rLowSt.size), mtime_ns: String(rLowSt.mtimeNs), status: 'quarantining', quarantine_entry: 'b'.repeat(32)
      },
      archive: {
        leaf: `backup-delivery-${ID_OLD}.zip`, dev: String(zLowSt.dev), ino: String(zLowSt.ino),
        size: Number(zLowSt.size), mtime_ns: String(zLowSt.mtimeNs), status: 'live', quarantine_entry: null
      }
    }), { mode: 0o600 });

    const normStore = createBackupRetentionAuditStore({ auditDir: audNorm });
    // Ordinary entries in dirNorm: 3 (ptLow.zip + ptSurv.zip + ptSurv.receipt) + 2 recovery artifacts (journal + qDir) = 5 total.
    // With maxOrdinaryEntries = 3 (exact ordinary boundary!), recovery headroom allows the 2 validated recovery artifacts,
    // while maxOrdinaryEntries = 2 STILL fails closed!
    await expect(recoverArchiveQuarantine({
      destination: { id: 'dest-q', root: dirNorm }, openDestination: openDirHandle(dirNorm), apply: true,
      restoreStagingDir: restNorm, scheduleStateDir: schedNorm, auditStore: normStore, maxOrdinaryEntries: 2
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });

    // Simulate Crash 2: fail during archive rename AFTER receipt was normalized to 'unlinked' and archive marked 'quarantining'!
    await expect(recoverArchiveQuarantine({
      destination: { id: 'dest-q', root: dirNorm }, openDestination: openDirHandle(dirNorm), apply: true,
      restoreStagingDir: restNorm, scheduleStateDir: schedNorm, auditStore: normStore, maxOrdinaryEntries: 3,
      renameNoReplaceAsyncFn: async opts => {
        renameAt2NoReplaceSync(opts);
        throw Object.assign(new Error('crash after archive quarantine'), { code: 'EIO' });
      }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_PARTIAL', status: 503 });
    // Journal on disk MUST have receipt.status === 'unlinked' and archive.status === 'quarantining' (valid schema)!
    const midJournal = JSON.parse(fs.readFileSync(normJournalPath, 'utf8'));
    expect(midJournal.receipt.status).toBe('unlinked');
    expect(midJournal.receipt.quarantine_entry).toBeNull();
    expect(midJournal.archive.status).toBe('quarantining');

    // Retry recovery MUST succeed cleanly on the equal-timestamp point and clean up journal + quarantine dir!
    const finalRec = await recoverArchiveQuarantine({
      destination: { id: 'dest-q', root: dirNorm }, openDestination: openDirHandle(dirNorm), apply: true,
      restoreStagingDir: restNorm, scheduleStateDir: schedNorm, auditStore: normStore, maxOrdinaryEntries: 3
    });
    expect(finalRec.ok).toBe(true);
    expect(finalRec.destinations[0]).toMatchObject({ state: 'recovered', point_id: ID_OLD, surviving_verified: 1 });
    expect(fs.existsSync(ptLow.zipPath)).toBe(false);
    expect(fs.existsSync(normJournalPath)).toBe(false);
    expect(fs.existsSync(qNormPath)).toBe(false);
  });

  test('recovers recreated quarantine_dir_ino: null intent, isolates archive prefixes by (prefix, id), and enforces latest scheduled survivor', async () => {
    const dir = mkPrivateDir('slice2-hardening');
    const rest = mkPrivateDir('slice2-rest');
    const sched = mkPrivateDir('slice2-sched');
    const aud = mkPrivateDir('slice2-aud');
    const ptOld = writeValidArchive(dir, ID_OLD, 's2-old', '2026-01-01T00:00:00.000Z');
    writeValidArchive(dir, ID_SURV, 's2-surv', '2026-01-10T00:00:00.000Z');
    const qName = `${ARCHIVE_QUARANTINE_DIR_PREFIX}${'c'.repeat(32)}.d`;
    const qPath = path.join(dir, qName);
    const rSt = fs.lstatSync(ptOld.recPath, { bigint: true });
    const zSt = fs.lstatSync(ptOld.zipPath, { bigint: true });
    fs.unlinkSync(ptOld.recPath);
    // Journal with quarantine_dir_ino: null (crashed right after recreation intent + mkdir before inode bind)
    fs.mkdirSync(qPath, { mode: 0o700 });
    fs.chmodSync(qPath, 0o700);
    const jPath = path.join(dir, ARCHIVE_JOURNAL_LEAF);
    fs.writeFileSync(jPath, JSON.stringify({
      version: 1, state: 'retiring_point', apply_id: 'apply-s2',
      quarantine_dir: qName, quarantine_dir_ino: null,
      point_id: ID_OLD, archive_prefix: 'backup-delivery',
      sha256: ptOld.sha256, source_job_id: ptOld.source_job_id, cycle_id: null,
      timestamp_ms: ptOld.timestamp_ms,
      receipt: {
        leaf: `backup-delivery-${ID_OLD}.receipt.json`, dev: String(rSt.dev), ino: String(rSt.ino),
        size: Number(rSt.size), mtime_ns: String(rSt.mtimeNs), status: 'unlinked', quarantine_entry: null
      },
      archive: {
        leaf: `backup-delivery-${ID_OLD}.zip`, dev: String(zSt.dev), ino: String(zSt.ino),
        size: Number(zSt.size), mtime_ns: String(zSt.mtimeNs), status: 'live', quarantine_entry: null
      }
    }), { mode: 0o600 });
    const auditStore = createBackupRetentionAuditStore({ auditDir: aud });

    // 1. Sibling scheduled-backup orphan with SAME point_id MUST NOT be exempted when retiring backup-delivery!
    const siblingZip = path.join(dir, `scheduled-backup-${ID_OLD}.zip`);
    fs.writeFileSync(siblingZip, Buffer.from('orphan'), { mode: 0o600 });
    await expect(recoverArchiveQuarantine({
      destination: { id: 'dest-q', root: dir }, openDestination: openDirHandle(dir), apply: true,
      restoreStagingDir: rest, scheduleStateDir: sched, auditStore
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    fs.unlinkSync(siblingZip);

    // 2. Missing latest scheduled backup survivor MUST fail closed!
    await expect(recoverArchiveQuarantine({
      destination: { id: 'dest-q', root: dir }, openDestination: openDirHandle(dir), apply: true,
      restoreStagingDir: rest, scheduleStateDir: sched, auditStore,
      inspectScheduleStatus: () => ({
        state: 'available', active_run: null,
        latest_verified_cycle: { attempt_id: ID_SURV, track1: { destination_id: 'dest-q' } }
      })
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });

    // 3. Non-empty recreated quarantine dir with quarantine_dir_ino: null MUST fail closed!
    const strayFile = path.join(qPath, 'stray');
    fs.writeFileSync(strayFile, 'x', { mode: 0o600 });
    await expect(recoverArchiveQuarantine({
      destination: { id: 'dest-q', root: dir }, openDestination: openDirHandle(dir), apply: true,
      restoreStagingDir: rest, scheduleStateDir: sched, auditStore
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    fs.unlinkSync(strayFile);

    // 4. Empty recreated quarantine dir with quarantine_dir_ino: null recovers cleanly!
    const res = await recoverArchiveQuarantine({
      destination: { id: 'dest-q', root: dir }, openDestination: openDirHandle(dir), apply: true,
      restoreStagingDir: rest, scheduleStateDir: sched, auditStore
    });
    expect(res.ok).toBe(true);
    expect(res.destinations[0]).toMatchObject({ state: 'recovered', point_id: ID_OLD, surviving_verified: 1 });
    expect(fs.existsSync(ptOld.zipPath)).toBe(false);
    expect(fs.existsSync(jPath)).toBe(false);
    expect(fs.existsSync(qPath)).toBe(false);

    // 5. Hardlink created during awaited post-rename check fails closed BEFORE unlinking quarantined file!
    const { unlinkPinnedArchivePointAsync } = require('../lib/backup-retention-apply');
    const hlDir = mkPrivateDir('hardlink-race-dir');
    const hlOther = mkPrivateDir('hardlink-race-other');
    const ptHl = writeValidArchive(hlDir, ID_OLD, 'hl-old', '2026-01-01T00:00:00.000Z');
    const sessHl = openApplyDestinationRoot({ destination: { id: 'dest-q', root: hlDir }, openDestination: openDirHandle(hlDir) });
    const extraLink = path.join(hlOther, 'external-link');
    try {
      let errHl = null;
      try {
        await unlinkPinnedArchivePointAsync({
          fs, session: sessHl, rootDev: sessHl.dev, point: ptHl, uid: process.getuid(),
          asyncPostRenameCheck: async () => {
            const qd = fs.readdirSync(hlDir).find(n => n.startsWith(ARCHIVE_QUARANTINE_DIR_PREFIX));
            const qe = fs.readdirSync(path.join(hlDir, qd))[0];
            fs.linkSync(path.join(hlDir, qd, qe), extraLink);
          }
        });
      } catch (e) { errHl = e; }
      expect(errHl).toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503, mutationUncertain: true });
      expect(errHl.reclaimedBytes || 0).toBe(0);
      const qdAfter = fs.readdirSync(hlDir).find(n => n.startsWith(ARCHIVE_QUARANTINE_DIR_PREFIX));
      expect(fs.readdirSync(path.join(hlDir, qdAfter))).toHaveLength(1);
      expect(fs.existsSync(ptHl.zipPath)).toBe(true);
    } finally {
      sessHl.close();
      if (fs.existsSync(extraLink)) fs.unlinkSync(extraLink);
    }
  });
});
