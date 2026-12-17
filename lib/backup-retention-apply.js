'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { spawnSync: defaultSpawnSync, spawn: defaultSpawn } = require('node:child_process');
const { openDestinationRoot } = require('./backup-destination-config');
const { validUuid, validSha256 } = require('./backup-destination-contract');
const { retentionError, computeCameraPrunePlanSha256 } = require('./backup-retention-preview');
const {
  sameStat, privateStat, readJsonGen, runAsync, makeBudget, chargeBudget, checkpoint
} = require('./backup-retention-inventory');
const {
  invokeCameraWithVerifiedSource, buildCameraPruneArgs, runCameraCli
} = require('./backup-schedule-runner');

const ARCHIVE_LEAF_RE = /^(backup-delivery|scheduled-backup)-([0-9a-f-]+)\.(zip|receipt\.json)$/;
const SCRUB_CHUNK_BYTES = 256 * 1024;
const FLOCK_TIMEOUT_MS = 5000;
const CAMERA_PRUNE_TIMEOUT_MS = 10 * 60 * 1000;

function uidOf(effectiveUid) {
  return typeof effectiveUid === 'function' ? effectiveUid() :
    effectiveUid === undefined ? process.getuid() : effectiveUid;
}

function sameDirId(a, b) {
  return ['dev', 'ino', 'uid', 'mode'].every(key => String(a[key]) === String(b[key]));
}

function openStrictPrivateRoot({ root, fs, path, uid }) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root) {
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  const fds = [];
  const nodes = [];
  try {
    let cursor = path.parse(root).root;
    let fd = fs.openSync(cursor, flags);
    fds.push(fd);
    const segments = root.slice(cursor.length).split(path.sep).filter(Boolean);
    for (let i = -1; i < segments.length; i++) {
      if (i >= 0) {
        cursor = path.join(cursor, segments[i]);
        fd = fs.openSync(`/proc/self/fd/${fd}/${segments[i]}`, flags);
        fds.push(fd);
      }
      const stat = fs.fstatSync(fd, { bigint: true });
      const target = i === segments.length - 1;
      const mode = Number(stat.mode) & 0o7777;
      const owner = Number(stat.uid);
      const stickyRoot = owner === 0 && (mode & 0o1000) !== 0;
      const safe = target
        ? (stat.isDirectory() && owner === uid && mode === 0o700)
        : (stat.isDirectory() && (owner === 0 || owner === uid) && ((mode & 0o022) === 0 || stickyRoot));
      const lstat = fs.lstatSync(cursor, { bigint: true });
      if (!safe || !sameDirId(stat, lstat) || fs.realpathSync(`/proc/self/fd/${fd}`) !== cursor) {
        throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      }
      nodes.push({ fd, path: cursor, stat, target });
    }
    const finalNode = nodes[nodes.length - 1];
    let closed = false;
    return {
      fd: finalNode.fd,
      dev: finalNode.stat.dev,
      assertPlacement() {
        if (closed) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
        for (const node of nodes) {
          const fst = fs.fstatSync(node.fd, { bigint: true });
          const lst = fs.lstatSync(node.path, { bigint: true });
          const mode = Number(fst.mode) & 0o7777;
          if (!fst.isDirectory() || (node.target && (Number(fst.uid) !== uid || mode !== 0o700)) ||
              !sameDirId(fst, node.stat) || !sameDirId(fst, lst) ||
              fs.realpathSync(`/proc/self/fd/${node.fd}`) !== node.path) {
            throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
          }
        }
      },
      close() {
        if (closed) return;
        closed = true;
        let failed = false;
        for (let i = fds.length - 1; i >= 0; i--) {
          try { fs.closeSync(fds[i]); } catch (_) { failed = true; }
        }
        if (failed) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      }
    };
  } catch (error) {
    for (let i = fds.length - 1; i >= 0; i--) {
      try { fs.closeSync(fds[i]); } catch (_) { /* already failing */ }
    }
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
}

function openApplyDestinationRoot({ destination, openDestination, allowDirectRoot = false,
  fs = defaultFs, path = defaultPath, effectiveUid, readMountInfo } = {}) {
  const uid = uidOf(effectiveUid);
  let session;
  try {
    if (openDestination) {
      session = openDestination(destination);
    } else if (allowDirectRoot) {
      session = openStrictPrivateRoot({ root: destination?.root, fs, path, uid });
    } else {
      session = openDestinationRoot({ destination, fs, path, effectiveUid: () => uid, readMountInfo });
    }
    if (!session || !Number.isSafeInteger(session.fd) || typeof session.close !== 'function') {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    const st = fs.fstatSync(session.fd, { bigint: true });
    if (!st.isDirectory() || Number(st.uid) !== uid || (Number(st.mode) & 0o7777) !== 0o700) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    if (typeof session.assertPlacement === 'function') session.assertPlacement();
    return {
      fd: session.fd,
      dev: st.dev,
      assertPlacement() {
        const cur = fs.fstatSync(session.fd, { bigint: true });
        if (!cur.isDirectory() || cur.dev !== st.dev || cur.ino !== st.ino ||
            Number(cur.uid) !== uid || (Number(cur.mode) & 0o7777) !== 0o700) {
          throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
        }
        if (typeof session.assertPlacement === 'function') session.assertPlacement();
      },
      close() { return session.close(); }
    };
  } catch (error) {
    if (session && typeof session.close === 'function') {
      try { session.close(); } catch (_) { /* already failing */ }
    }
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
}

function acquireDestinationExclusiveLock({ fd, spawnSync: spawnSyncImpl = defaultSpawnSync }) {
  if (!Number.isSafeInteger(fd) || fd < 0) {
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  let res;
  try {
    res = spawnSyncImpl('/usr/bin/flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      env: { LC_ALL: 'C' },
      timeout: FLOCK_TIMEOUT_MS
    });
  } catch (_) {
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  if (res?.error || res?.signal) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  if (res?.status === 75) throw retentionError('BACKUP_RETENTION_LOCK_HELD', 409);
  if (res?.status !== 0) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  return true;
}

function detectApplyContention({ categories, restoreAnchors, journalAnchors }) {
  const hasApp = categories.includes('application_archives');
  const hasCam = categories.includes('raw_camera_media');
  if (hasApp) {
    if (restoreAnchors?.appFailClosedReason) return restoreAnchors.appFailClosedReason;
    if (Array.isArray(restoreAnchors?.appAnchors) && restoreAnchors.appAnchors.length > 0) {
      return 'active_app_restore';
    }
    if (journalAnchors?.destinationJournalUnavailable) return 'journal_unavailable';
    if (Array.isArray(journalAnchors?.deliveryAnchors) && journalAnchors.deliveryAnchors.length > 0) {
      return 'active_delivery_in_progress';
    }
  }
  if (hasCam) {
    if (restoreAnchors?.cameraFailClosedReason) return restoreAnchors.cameraFailClosedReason;
    if (Array.isArray(restoreAnchors?.cameraAnchors) && restoreAnchors.cameraAnchors.length > 0) {
      return 'active_camera_restore';
    }
  }
  if (journalAnchors?.scheduleUnavailable) return 'schedule_journal_unavailable';
  if (journalAnchors?.scheduleActiveRunUnresolved ||
      (hasApp && Array.isArray(journalAnchors?.scheduleAppAnchors) && journalAnchors.scheduleAppAnchors.length > 0) ||
      (hasCam && Array.isArray(journalAnchors?.scheduleCameraAnchors) && journalAnchors.scheduleCameraAnchors.length > 0)) {
    return 'active_scheduled_run_in_progress';
  }
  return null;
}

function* scrubSurvivingArchivePointGen({ session, rootDev, point, expectedDestinationId,
  enforceDestinationId, uid, fs, crypto, budget }) {
  const prefix = point.archive_prefix || (point.source_kind === 'scheduled_cycle' ? 'scheduled-backup' : 'backup-delivery');
  const root = `/proc/self/fd/${session.fd}`;
  const receiptLeaf = `${prefix}-${point.point_id}.receipt.json`;
  const archiveLeaf = `${prefix}-${point.point_id}.zip`;
  if (!ARCHIVE_LEAF_RE.test(receiptLeaf) || !ARCHIVE_LEAF_RE.test(archiveLeaf) || !validUuid(point.point_id)) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  session.assertPlacement();
  let receipt;
  try {
    receipt = yield* readJsonGen({ fs, file: `${root}/${receiptLeaf}`, uid, budget });
  } catch (error) {
    if (error?.code === 'INVENTORY_BUDGET_EXCEEDED') throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  const value = receipt.value, source = value?.source, verification = value?.verification;
  const scheduled = prefix === 'scheduled-backup';
  if (receipt.stat.dev !== rootDev || value?.version !== 1 || value.attempt_id !== point.point_id ||
      !validSha256(source?.sha256) || source.sha256 !== point.sha256 ||
      !Number.isSafeInteger(source?.bytes) || source.bytes <= 0 || source.archive_version !== 2 ||
      (enforceDestinationId && value.destination?.id !== expectedDestinationId) ||
      (scheduled && (value.kind !== 'scheduled_backup_app_archive' || !validUuid(value.cycle_id))) ||
      verification?.outcome !== 'verified' ||
      (point.receipt_stat && !sameStat(receipt.stat, point.receipt_stat))) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  const archivePath = `${root}/${archiveLeaf}`;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  let fd;
  try {
    fd = fs.openSync(archivePath, flags);
  } catch (_) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  try {
    const initial = fs.fstatSync(fd, { bigint: true });
    const lstat = fs.lstatSync(archivePath, { bigint: true });
    if (!privateStat(initial, uid) || initial.dev !== rootDev || Number(initial.nlink) !== 1 ||
        Number(initial.size) !== source.bytes || !sameStat(initial, lstat) ||
        (point.archive_stat && !sameStat(initial, point.archive_stat))) {
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.alloc(SCRUB_CHUNK_BYTES);
    let offset = 0;
    while (offset < source.bytes) {
      chargeBudget(budget);
      const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, source.bytes - offset), offset);
      if (!Number.isInteger(count) || count <= 0 || count > source.bytes - offset) {
        throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
      }
      hash.update(chunk.subarray(0, count));
      offset += count;
      yield* checkpoint(budget);
    }
    const extra = fs.readSync(fd, chunk, 0, 1, offset);
    if (extra !== 0 || offset !== source.bytes || hash.digest('hex') !== source.sha256) {
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
    const finalStat = fs.fstatSync(fd, { bigint: true });
    const finalLstat = fs.lstatSync(archivePath, { bigint: true });
    if (!sameStat(initial, finalStat) || !sameStat(initial, finalLstat)) {
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
    session.assertPlacement();
    return { point_id: point.point_id, bytes: source.bytes, sha256: source.sha256 };
  } catch (error) {
    if (error?.code === 'INVENTORY_BUDGET_EXCEEDED') throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  } finally {
    fs.closeSync(fd);
  }
}

async function scrubSurvivingArchivePointAsync(options) {
  const { deadlineMs, nowFn = Date.now, yieldFn, yieldEvery, yieldSliceMs } = options;
  const budget = options.budget || makeBudget({
    maxEntries: 100000, maxDurationMs: 30000, deadlineMs, nowFn
  });
  try {
    return await runAsync(scrubSurvivingArchivePointGen({ ...options, budget }),
      { yieldFn, yieldEvery, yieldSliceMs, nowFn });
  } catch (error) {
    if (error?.code === 'INVENTORY_BUDGET_EXCEEDED') throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    throw error;
  }
}

function readArchivePins({ session, uid, fs = defaultFs }) {
  const file = `/proc/self/fd/${session.fd}/.retention-pins.json`;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  let fd;
  try { fd = fs.openSync(file, flags); }
  catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    const lst = fs.lstatSync(file, { bigint: true });
    if (!privateStat(st, uid) || Number(st.nlink) !== 1 || st.size > 65536n || !sameStat(st, lst)) {
      throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
    }
    const buf = Buffer.alloc(Number(st.size));
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
      if (!n) throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
      offset += n;
    }
    const parsed = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        parsed.version !== 1 || !Array.isArray(parsed.pinned_point_ids)) {
      throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
    }
    return parsed.pinned_point_ids;
  } catch (error) {
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
  } finally {
    fs.closeSync(fd);
  }
}

function unlinkPinnedRegularFile({ fs, session, rootDev, leaf, expectedStat, uid }) {
  if (!ARCHIVE_LEAF_RE.test(leaf)) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  session.assertPlacement();
  const target = `/proc/self/fd/${session.fd}/${leaf}`;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  let fd;
  try {
    fd = fs.openSync(target, flags);
  } catch (error) {
    if (error?.code === 'ENOSPC') throw retentionError('BACKUP_RETENTION_DISK_FULL', 507);
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  let unlinked = false;
  let unlinkedBytes = 0;
  let caught = null;
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    const lst = fs.lstatSync(target, { bigint: true });
    if (!privateStat(st, uid) || st.dev !== rootDev || Number(st.nlink) !== 1 ||
        !sameStat(st, lst) || (expectedStat && !sameStat(st, expectedStat))) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    session.assertPlacement();
    try {
      fs.unlinkSync(target);
      unlinked = true;
      unlinkedBytes = Number(st.size);
    } catch (error) {
      if (error?.code === 'ENOSPC') throw retentionError('BACKUP_RETENTION_DISK_FULL', 507);
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (after.nlink !== 0n) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    let stillPresent = false;
    try { fs.lstatSync(target, { bigint: true }); stillPresent = true; }
    catch (error) { if (error?.code !== 'ENOENT') throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503); }
    if (stillPresent) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  } catch (error) {
    caught = error;
  } finally {
    try { fs.closeSync(fd); }
    catch (_) {
      if (!caught) caught = retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
  }
  if (caught) {
    if (unlinked) {
      caught.fileUnlinked = true;
      caught.reclaimedBytes = unlinkedBytes;
    }
    throw caught;
  }
  return unlinkedBytes;
}

function unlinkPinnedArchivePoint({ fs = defaultFs, session, rootDev, point, uid }) {
  const prefix = point.archive_prefix || (point.source_kind === 'scheduled_cycle' ? 'scheduled-backup' : 'backup-delivery');
  const receiptLeaf = `${prefix}-${point.point_id}.receipt.json`;
  const archiveLeaf = `${prefix}-${point.point_id}.zip`;
  let reclaimedBytes = 0;
  let receiptUnlinked = false;
  let archiveUnlinked = false;
  try {
    reclaimedBytes += unlinkPinnedRegularFile({ fs, session, rootDev, leaf: receiptLeaf,
      expectedStat: point.receipt_stat || null, uid });
    receiptUnlinked = true;
    reclaimedBytes += unlinkPinnedRegularFile({ fs, session, rootDev, leaf: archiveLeaf,
      expectedStat: point.archive_stat || null, uid });
    archiveUnlinked = true;
    try { fs.fsyncSync(session.fd); }
    catch (error) {
      if (error?.code === 'ENOSPC') throw retentionError('BACKUP_RETENTION_DISK_FULL', 507);
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    session.assertPlacement();
    return Object.freeze({
      deleted: true,
      reclaimed_bytes: reclaimedBytes
    });
  } catch (error) {
    if (error?.fileUnlinked) {
      reclaimedBytes += error.reclaimedBytes || 0;
      if (!receiptUnlinked) receiptUnlinked = true;
      else archiveUnlinked = true;
    }
    if (receiptUnlinked || archiveUnlinked) {
      try { fs.fsyncSync(session.fd); } catch (_) { /* preserve primary error */ }
      error.partialUnlink = true;
      error.reclaimedBytes = reclaimedBytes;
      error.receiptUnlinked = receiptUnlinked;
      error.archiveUnlinked = archiveUnlinked;
    }
    throw error;
  }
}

function mapCameraPruneError(code) {
  if (code === 'SURVIVING_POINT_CORRUPT') return retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  if (code === 'PLAN_MISMATCH') return retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
  if (code === 'ACTIVE_RESTORE_LOCK') return retentionError('BACKUP_RETENTION_ACTIVE_CONTENTION', 409);
  if (code === 'DESTINATION_BUSY') return retentionError('BACKUP_RETENTION_LOCK_HELD', 409);
  if (['RETIRING_CLEANUP_REQUIRED', 'INTEGRITY', 'INCOMPLETE_PUBLICATION',
    'PINS_UNREADABLE', 'PROTECTED_POINT_REFUSED', 'SCRATCH_INSPECTION_REQUIRED'].includes(code)) {
    return retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  if (code === 'DISK_FULL' || code === 'INSUFFICIENT_SPACE') return retentionError('BACKUP_RETENTION_DISK_FULL', 507);
  return retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
}

function parsePartialCameraResult(rawStdout, expectedPlanSha256) {
  if (typeof rawStdout !== 'string' || !rawStdout.trim()) return null;
  try {
    const parsed = JSON.parse(rawStdout);
    if (!parsed || !Array.isArray(parsed.deleted_points)) return null;
    if (parsed.ok === true && parsed.dry_run === false && parsed.plan_sha256 === expectedPlanSha256 &&
        Number.isSafeInteger(parsed.reclaimed_bytes)) {
      return {
        ok: false, partial: true, mutated: parsed.deleted_points.length > 0 || parsed.reclaimed_bytes > 0,
        deleted_points: parsed.deleted_points, failed_points: [], preserved_points: [],
        reclaimed_bytes: parsed.reclaimed_bytes,
        preserved_shared_links: parsed.preserved_shared_links || 0,
        surviving_points_verified: parsed.surviving_points_verified || 0
      };
    }
    if (parsed.ok !== false || parsed.partial !== true ||
        !Array.isArray(parsed.failed_points) || !Array.isArray(parsed.preserved_points)) return null;
    return {
      ...parsed,
      mutated: Boolean(parsed.mutated || parsed.deleted_points.length > 0 || (parsed.reclaimed_bytes || 0) > 0)
    };
  } catch (_) { return null; }
}

async function executeCameraPruneApply({ targetConfig, cameraScope, pins = [], activeAnchors = [],
  cameraScratchDirs = [], allowNoScratch = false, verifyOnly = false, signal = null,
  repoRoot, excludedRoots = [], timeoutMs = CAMERA_PRUNE_TIMEOUT_MS,
  fs = defaultFs, path = defaultPath, crypto = defaultCrypto, effectiveUid,
  spawn = defaultSpawn, invokeCameraFn = invokeCameraWithVerifiedSource, runCameraCliFn = runCameraCli }) {
  if (!targetConfig || typeof targetConfig.dest !== 'string' || !targetConfig.dest) {
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  const planSha256 = computeCameraPrunePlanSha256(cameraScope, crypto);
  const wallSeconds = timeoutMs >= 10000 ? Math.floor(timeoutMs / 1000) - 5 : Math.max(1, Math.floor(timeoutMs / 1000));
  const schedule = {
    ...targetConfig,
    camera: { dest: targetConfig.dest, sourceMode: 'local', mountWitnessFile: targetConfig.mountWitnessFile || null },
    prune: {
      pointIds: cameraScope.candidates.map(p => p.point_id),
      pins,
      activeAnchors,
      cameraScratchDirs,
      allowNoScratch,
      verifyOnly,
      apply: !verifyOnly,
      confirmPlan: planSha256,
      wallSeconds
    }
  };
  try {
    const { parsed } = await invokeCameraFn({
      schedule,
      repoRoot,
      excludedRoots,
      buildArgsFn: buildCameraPruneArgs,
      timeoutMs,
      signal,
      includeStdoutOnError: true,
      fs,
      path,
      crypto,
      effectiveUid,
      spawn,
      runCameraCliFn
    });
    if (verifyOnly) {
      if (!parsed || parsed.ok !== true || parsed.verify_only !== true || parsed.plan_sha256 !== planSha256) {
        throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      }
      return parsed;
    }
    if (!parsed || parsed.ok !== true || parsed.dry_run !== false || parsed.plan_sha256 !== planSha256 ||
        !Array.isArray(parsed.deleted_points) || !Number.isSafeInteger(parsed.reclaimed_bytes)) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    return parsed;
  } catch (error) {
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    const mapped = mapCameraPruneError(error?.code);
    const partial = parsePartialCameraResult(error?.rawStdout, planSha256);
    if (partial) mapped.partialCameraResult = partial;
    throw mapped;
  }
}

module.exports = Object.freeze({
  ARCHIVE_LEAF_RE,
  SCRUB_CHUNK_BYTES,
  openStrictPrivateRoot,
  openApplyDestinationRoot,
  acquireDestinationExclusiveLock,
  detectApplyContention,
  readArchivePins,
  scrubSurvivingArchivePointAsync,
  unlinkPinnedArchivePoint,
  mapCameraPruneError,
  executeCameraPruneApply
});
