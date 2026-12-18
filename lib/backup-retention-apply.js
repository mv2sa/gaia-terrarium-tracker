'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { spawnSync: defaultSpawnSync, spawn: defaultSpawn } = require('node:child_process');
const { openDestinationRoot } = require('./backup-destination-config');
const { validUuid, validSha256, validBytes } = require('./backup-destination-contract');
const { retentionError, computeCameraPrunePlanSha256 } = require('./backup-retention-preview');
const {
  sameStat, privateStat, readJsonGen, pinsAtGen, runSync, runAsync, makeBudget, chargeBudget
} = require('./backup-retention-inventory');
const { acquireFdFlock, acquireFdFlockAsync } = require('./backup-retention-fences');
const { createProofBudget, createYieldController } = require('./backup-sensor-retention-proof');
const { verifySurvivingArchiveRestoreEquivalentAsync } = require('./backup-retention-archive-verify');
const {
  CAMERA_PRUNE_TIMEOUT_MS,
  mapCameraPruneError,
  validateCameraRecoveryPayload,
  reconcileCameraDestAfterIncompleteChild,
  openCameraPruneSession
} = require('./backup-retention-camera-session');
const {
  ARCHIVE_LEAF_RE,
  ARCHIVE_JOURNAL_LEAF,
  ARCHIVE_JOURNAL_TMP_LEAF,
  ARCHIVE_QUARANTINE_DIR_PREFIX,
  openArchiveUnlinkJournal,
  openArchiveUnlinkJournalAsync,
  unlinkPinnedArchivePoint,
  unlinkPinnedArchivePointAsync,
  recoverArchiveQuarantine: recoverArchiveQuarantineImpl
} = require('./backup-retention-archive-quarantine');
const {
  invokeCameraWithVerifiedSource, buildCameraPruneArgs, runCameraCli
} = require('./backup-schedule-runner');

const SCRUB_CHUNK_BYTES = 256 * 1024;
const DEFAULT_ARCHIVE_SCRUB_TIMEOUT_MS = 10 * 60 * 1000;

function uidOf(effectiveUid) {
  return typeof effectiveUid === 'function' ? effectiveUid() :
    effectiveUid === undefined ? process.getuid() : effectiveUid;
}

function openApplyDestinationRoot({ destination, openDestination,
  fs = defaultFs, path = defaultPath, effectiveUid, readMountInfo } = {}) {
  const uid = uidOf(effectiveUid);
  let session;
  try {
    session = openDestination
      ? openDestination(destination)
      : openDestinationRoot({ destination, fs, path, effectiveUid: () => uid, readMountInfo });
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

function acquireDestinationExclusiveLock({ fd, spawnSync = defaultSpawnSync }) {
  return acquireFdFlock({
    fd,
    shared: false,
    spawnSync,
    conflictCode: 'BACKUP_RETENTION_LOCK_HELD',
    conflictStatus: 409,
    unavailableCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE',
    unavailableStatus: 503
  });
}

function acquireDestinationExclusiveLockAsync({ fd, spawn = defaultSpawn, spawnSync = undefined }) {
  return acquireFdFlockAsync({
    fd,
    shared: false,
    spawn,
    spawnSync,
    conflictCode: 'BACKUP_RETENTION_LOCK_HELD',
    conflictStatus: 409,
    unavailableCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE',
    unavailableStatus: 503
  });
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
  if (journalAnchors?.scheduleRestoreFenced) return 'active_restore_fence';
  if (journalAnchors?.scheduleActiveRunUnresolved ||
      (hasApp && Array.isArray(journalAnchors?.scheduleAppAnchors) && journalAnchors.scheduleAppAnchors.length > 0) ||
      (hasCam && Array.isArray(journalAnchors?.scheduleCameraAnchors) && journalAnchors.scheduleCameraAnchors.length > 0)) {
    return 'active_scheduled_run_in_progress';
  }
  return null;
}

function readFdChunkAsync({ fs, fd, buf, length, offset, signal, deadlineMs, nowFn }) {
  let rawPromise = null;
  const raced = new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503));
      return;
    }
    const remaining = Number.isFinite(deadlineMs) ? deadlineMs - nowFn() : null;
    if (remaining !== null && remaining <= 0) {
      reject(retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503));
      return;
    }
    let settled = false;
    let timer = null;
    const done = (err, bytesRead) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(bytesRead);
    };
    const onAbort = () => done(retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (remaining !== null) {
      timer = setTimeout(() => done(retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503)), remaining);
      if (typeof timer.unref === 'function') timer.unref();
    }
    if (typeof fs.read === 'function') {
      rawPromise = new Promise(doneRaw => {
        fs.read(fd, buf, 0, length, offset, (err, bytesRead) => {
          doneRaw();
          done(err, bytesRead);
        });
      });
    } else {
      try { done(null, fs.readSync(fd, buf, 0, length, offset)); }
      catch (err) { done(err); }
    }
  });
  return { promise: raced, waitIo: () => rawPromise };
}

function* verifyArchiveReceiptAndStatGen({ session, rootDev, point, expectedDestinationId,
  enforceDestinationId, uid, fs, budget, fd, archivePath }) {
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
    if (error?.code === 'INVENTORY_BUDGET_EXCEEDED' || error?.code === 'BACKUP_RETENTION_ABORTED') {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  const value = receipt.value, source = value?.source, verification = value?.verification;
  const scheduled = prefix === 'scheduled-backup';
  if (receipt.stat.dev !== rootDev || value?.version !== 1 || value.attempt_id !== point.point_id ||
      !validSha256(source?.sha256) || source.sha256 !== point.sha256 ||
      !validBytes(source?.bytes) || source.archive_version !== 2 ||
      (enforceDestinationId && value.destination?.id !== expectedDestinationId) ||
      (scheduled && (value.kind !== 'scheduled_backup_app_archive' || !validUuid(value.cycle_id))) ||
      verification?.outcome !== 'verified' ||
      (point.receipt_stat && !sameStat(receipt.stat, point.receipt_stat))) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  const initial = fs.fstatSync(fd, { bigint: true });
  const lstat = fs.lstatSync(archivePath, { bigint: true });
  if (!privateStat(initial, uid) || initial.dev !== rootDev || Number(initial.nlink) !== 1 ||
      Number(initial.size) !== source.bytes || !sameStat(initial, lstat) ||
      (point.archive_stat && !sameStat(initial, point.archive_stat))) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  return { initial, receiptStat: receipt.stat, source };
}

async function verifyArchiveHashAsync({ fs, fd, source, crypto, budget, signal, nowFn, yieldCtrl, trackPending }) {
  const hash = crypto.createHash('sha256');
  const chunk = Buffer.alloc(SCRUB_CHUNK_BYTES);
  let offset = 0;
  while (offset < source.bytes) {
    chargeBudget(budget);
    const req = readFdChunkAsync({
      fs, fd, buf: chunk, length: Math.min(chunk.length, source.bytes - offset),
      offset, signal, deadlineMs: budget.deadlineMs, nowFn
    });
    trackPending(req.waitIo());
    let count;
    try {
      count = await req.promise;
    } catch (err) {
      if (err?.code?.startsWith('BACKUP_RETENTION_')) throw err;
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
    trackPending(null);
    if (!Number.isInteger(count) || count <= 0 || count > source.bytes - offset) {
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
    hash.update(chunk.subarray(0, count));
    offset += count;
    await yieldCtrl.step(budget);
  }
  const extraReq = readFdChunkAsync({
    fs, fd, buf: chunk, length: 1, offset, signal, deadlineMs: budget.deadlineMs, nowFn
  });
  trackPending(extraReq.waitIo());
  let extra;
  try {
    extra = await extraReq.promise;
  } catch (err) {
    if (err?.code?.startsWith('BACKUP_RETENTION_')) throw err;
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  trackPending(null);
  if (extra !== 0 || offset !== source.bytes || hash.digest('hex') !== source.sha256) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
}

async function scrubSurvivingArchivePointAsync(options) {
  const {
    session, rootDev, point, expectedDestinationId, enforceDestinationId,
    uid, fs = defaultFs, crypto = defaultCrypto, signal = null, deadlineMs, nowFn = Date.now,
    yieldFn, yieldEvery, yieldSliceMs,
    authorityEnabled = true, installationTimezone = 'Etc/UTC',
    verifyRestoreEquivalentFn = verifySurvivingArchiveRestoreEquivalentAsync
  } = options;
  if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  const prefix = point.archive_prefix || (point.source_kind === 'scheduled_cycle' ? 'scheduled-backup' : 'backup-delivery');
  const archiveLeaf = `${prefix}-${point.point_id}.zip`;
  const archivePath = `/proc/self/fd/${session.fd}/${archiveLeaf}`;
  if (!ARCHIVE_LEAF_RE.test(archiveLeaf) || !validUuid(point.point_id)) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  const budget = options.budget || makeBudget({
    maxEntries: 100000, maxDurationMs: DEFAULT_ARCHIVE_SCRUB_TIMEOUT_MS, deadlineMs, nowFn, signal
  });
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  let fd;
  try {
    fd = fs.openSync(archivePath, flags);
  } catch (_) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  let pendingReadIo = null;
  try {
    const { initial, receiptStat, source } = await runAsync(
      verifyArchiveReceiptAndStatGen({
        session, rootDev, point, expectedDestinationId, enforceDestinationId,
        uid, fs, budget, fd, archivePath
      }),
      { yieldFn, yieldEvery, yieldSliceMs, nowFn }
    );
    const yieldCtrl = createYieldController({
      ...(yieldFn ? { yieldFn } : {}),
      ...(yieldEvery !== undefined ? { yieldEvery } : {}),
      ...(yieldSliceMs !== undefined ? { yieldSliceMs } : {}),
      nowFn
    });
    await verifyArchiveHashAsync({
      fs, fd, source, crypto, budget, signal, nowFn, yieldCtrl,
      trackPending: p => { pendingReadIo = p; }
    });
    await verifyRestoreEquivalentFn({
      archiveFdPath: `/proc/self/fd/${fd}`,
      archiveFd: fd,
      receiptSource: source,
      crypto,
      signal,
      deadlineMs: budget.deadlineMs,
      nowFn,
      yieldFn,
      yieldEvery,
      yieldSliceMs,
      authorityEnabled,
      installationTimezone
    });
    const finalStat = fs.fstatSync(fd, { bigint: true });
    const finalLstat = fs.lstatSync(archivePath, { bigint: true });
    if (!sameStat(initial, finalStat) || !sameStat(initial, finalLstat)) {
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
    session.assertPlacement();
    return {
      point_id: point.point_id,
      bytes: source.bytes,
      sha256: source.sha256,
      archive_prefix: prefix,
      timestamp_ms: Number.isSafeInteger(point.timestamp_ms) ? point.timestamp_ms : null,
      archive_stat: initial,
      receipt_stat: receiptStat
    };
  } catch (error) {
    if (error?.code === 'INVENTORY_BUDGET_EXCEEDED' || error?.code === 'BACKUP_RETENTION_ABORTED') {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  } finally {
    const closingFd = fd;
    if (pendingReadIo) {
      const closeDeferred = () => { try { fs.closeSync(closingFd); } catch (_) { /* best effort */ } };
      pendingReadIo.then(closeDeferred, closeDeferred);
    } else {
      try { fs.closeSync(closingFd); } catch (_) { /* best effort */ }
    }
  }
}

function compareWitnessOrder(a, b) {
  const ta = Number.isSafeInteger(a?.timestamp_ms) ? a.timestamp_ms : -1;
  const tb = Number.isSafeInteger(b?.timestamp_ms) ? b.timestamp_ms : -1;
  if (ta !== tb) return ta > tb ? 1 : -1;
  const ia = String(a?.point_id || '');
  const ib = String(b?.point_id || '');
  return ia > ib ? 1 : (ia < ib ? -1 : 0);
}

function selectSurvivorWitnesses(survivors, { requiredLatestPointId = null, maxWitnesses = 2 } = {}) {
  if (!Array.isArray(survivors) || !survivors.length) return [];
  const witnesses = [];
  const seen = new Set();
  const add = item => {
    if (!item || witnesses.length >= maxWitnesses) return;
    const key = `${item.archive_prefix || 'backup-delivery'}:${item.point_id || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    witnesses.push(item);
  };
  let newest = survivors[0];
  for (let i = 1; i < survivors.length; i++) {
    if (compareWitnessOrder(survivors[i], newest) > 0) newest = survivors[i];
  }
  add(newest);
  if (requiredLatestPointId) {
    const sched = survivors.find(s =>
      s?.point_id === requiredLatestPointId && s?.archive_prefix === 'scheduled-backup'
    );
    if (sched) add(sched);
  }
  return witnesses;
}

function assertArchiveSurvivorWitnessSync({
  session, rootDev, survivors, requiredLatestPointId = null, uid, fs = defaultFs
}) {
  if (!Array.isArray(survivors) || !survivors.length) return true;
  session.assertPlacement();
  const root = `/proc/self/fd/${session.fd}`;
  for (const item of selectSurvivorWitnesses(survivors, { requiredLatestPointId })) {
    assertOneSurvivorIntact({ root, rootDev, item, uid, fs });
  }
  return true;
}

function assertOneSurvivorIntact({ root, rootDev, item, uid, fs }) {
  if (!item || !item.archive_stat || !item.receipt_stat) return;
  const prefix = item.archive_prefix || 'backup-delivery';
  const archiveLeaf = `${prefix}-${item.point_id}.zip`;
  const receiptLeaf = `${prefix}-${item.point_id}.receipt.json`;
  if (!ARCHIVE_LEAF_RE.test(archiveLeaf) || !ARCHIVE_LEAF_RE.test(receiptLeaf) || !validUuid(item.point_id)) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  try {
    const aStat = fs.lstatSync(`${root}/${archiveLeaf}`, { bigint: true });
    const rStat = fs.lstatSync(`${root}/${receiptLeaf}`, { bigint: true });
    if (!privateStat(aStat, uid) || !privateStat(rStat, uid) ||
        aStat.dev !== rootDev || rStat.dev !== rootDev ||
        Number(aStat.nlink) !== 1 || Number(rStat.nlink) !== 1 ||
        !sameStat(aStat, item.archive_stat) || !sameStat(rStat, item.receipt_stat)) {
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
  } catch (error) {
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
}

function assertArchiveSurvivorsIntact({ session, rootDev, survivors, uid, fs = defaultFs }) {
  if (!Array.isArray(survivors) || !survivors.length) return true;
  session.assertPlacement();
  const root = `/proc/self/fd/${session.fd}`;
  for (const item of survivors) {
    assertOneSurvivorIntact({ root, rootDev, item, uid, fs });
  }
  return true;
}

async function assertArchiveSurvivorsIntactAsync({
  session, rootDev, survivors, uid, fs = defaultFs, signal = null, deadlineMs, nowFn = Date.now,
  yieldFn, yieldEvery = 32, yieldSliceMs = 15
}) {
  if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  if (!Array.isArray(survivors) || !survivors.length) return true;
  const budget = createProofBudget({
    maxEntries: Math.max(1000, survivors.length * 4),
    maxArchives: Math.max(1, survivors.length),
    maxBytes: 1024 * 1024,
    maxDurationMs: 60 * 1000,
    deadlineMs,
    nowFn
  });
  const yieldCtrl = createYieldController({
    ...(yieldFn ? { yieldFn } : {}), yieldEvery, yieldSliceMs, nowFn
  });
  session.assertPlacement();
  const root = `/proc/self/fd/${session.fd}`;
  try {
    for (const item of survivors) {
      if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      budget.entries++;
      assertOneSurvivorIntact({ root, rootDev, item, uid, fs });
      await yieldCtrl.step(budget);
    }
  } catch (error) {
    if (error?.code === 'INVENTORY_BUDGET_EXCEEDED') {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    throw error;
  }
  session.assertPlacement();
  return true;
}

function readArchivePins({ session, uid, fs = defaultFs }) {
  try {
    return runSync(pinsAtGen({ fs, root: `/proc/self/fd/${session.fd}`, uid }));
  } catch (_) {
    throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
  }
}

function recoverArchiveQuarantine(options = {}) {
  return recoverArchiveQuarantineImpl({
    openApplyRootFn: openApplyDestinationRoot,
    acquireLockFn: acquireDestinationExclusiveLockAsync,
    readPinsFn: readArchivePins,
    scrubArchiveFn: scrubSurvivingArchivePointAsync,
    detectContentionFn: detectApplyContention,
    assertSurvivorsIntactSyncFn: assertArchiveSurvivorWitnessSync,
    assertSurvivorsIntactAsyncFn: assertArchiveSurvivorsIntactAsync,
    ...options
  });
}

async function executeCameraPruneApply({ targetConfig, cameraScope, pins = [], activeAnchors = [],
  cameraScratchDirs = [], verifyOnly = true, signal = null,
  repoRoot, excludedRoots = [], timeoutMs = CAMERA_PRUNE_TIMEOUT_MS,
  fs = defaultFs, path = defaultPath, crypto = defaultCrypto, effectiveUid,
  spawn = defaultSpawn, invokeCameraFn = invokeCameraWithVerifiedSource, runCameraCliFn = runCameraCli }) {
  if (!verifyOnly || !targetConfig || typeof targetConfig.dest !== 'string' || !targetConfig.dest) {
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  const planSha256 = computeCameraPrunePlanSha256(cameraScope, crypto);
  const wallSeconds = timeoutMs >= 10000 ? Math.floor(timeoutMs / 1000) - 5 : Math.max(1, Math.floor(timeoutMs / 1000));
  const schedule = {
    ...targetConfig,
    camera: { dest: targetConfig.dest, sourceMode: 'local', mountWitnessFile: targetConfig.mountWitnessFile || null },
    prune: {
      pointIds: cameraScope.candidates.map(p => p.point_id),
      pins, activeAnchors, cameraScratchDirs,
      verifyOnly: true, apply: false, confirmPlan: planSha256, wallSeconds
    }
  };
  try {
    const { parsed } = await invokeCameraFn({
      schedule, repoRoot, excludedRoots, buildArgsFn: buildCameraPruneArgs,
      timeoutMs, signal, includeStdoutOnError: true,
      fs, path, crypto, effectiveUid, spawn, runCameraCliFn
    });
    if (!parsed || parsed.ok !== true || parsed.verify_only !== true || parsed.plan_sha256 !== planSha256) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    return parsed;
  } catch (error) {
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw mapCameraPruneError(error?.code);
  }
}

module.exports = Object.freeze({
  ARCHIVE_LEAF_RE,
  ARCHIVE_JOURNAL_LEAF,
  ARCHIVE_JOURNAL_TMP_LEAF,
  ARCHIVE_QUARANTINE_DIR_PREFIX,
  SCRUB_CHUNK_BYTES,
  DEFAULT_ARCHIVE_SCRUB_TIMEOUT_MS,
  openApplyDestinationRoot,
  acquireDestinationExclusiveLock,
  acquireDestinationExclusiveLockAsync,
  detectApplyContention,
  readArchivePins,
  scrubSurvivingArchivePointAsync,
  assertArchiveSurvivorsIntact,
  assertArchiveSurvivorWitnessSync,
  assertArchiveSurvivorsIntactAsync,
  openArchiveUnlinkJournal,
  openArchiveUnlinkJournalAsync,
  unlinkPinnedArchivePoint,
  unlinkPinnedArchivePointAsync,
  recoverArchiveQuarantine,
  mapCameraPruneError,
  validateCameraRecoveryPayload,
  executeCameraPruneApply,
  openCameraPruneSession,
  reconcileCameraDestAfterIncompleteChild
});
