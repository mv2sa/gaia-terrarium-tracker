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
const { acquireFdFlock } = require('./backup-retention-fences');
const { createProofBudget, createYieldController } = require('./backup-sensor-retention-proof');
const { verifySurvivingArchiveRestoreEquivalentAsync } = require('./backup-retention-archive-verify');
const {
  CAMERA_PRUNE_TIMEOUT_MS,
  mapCameraPruneError,
  reconcileCameraDestAfterIncompleteChild,
  openCameraPruneSession
} = require('./backup-retention-camera-session');
const {
  invokeCameraWithVerifiedSource, buildCameraPruneArgs, runCameraCli
} = require('./backup-schedule-runner');

const ARCHIVE_LEAF_RE = /^(backup-delivery|scheduled-backup)-([0-9a-f-]+)\.(zip|receipt\.json)$/;
const ARCHIVE_JOURNAL_LEAF = '.retention-archive-journal.json';
const ARCHIVE_QUARANTINE_PREFIX = '.retention-quarantine-';
const ARCHIVE_JOURNAL_BYTES = 4096;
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
      pendingReadIo.then(() => { try { fs.closeSync(closingFd); } catch (_) { /* best effort */ } });
    } else {
      try { fs.closeSync(closingFd); } catch (_) { /* best effort */ }
    }
  }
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

function buildFixedJournalBuffer(record, crypto = defaultCrypto) {
  const base = JSON.stringify(record);
  const overhead = ',"pad":""}\n'.length;
  const padBytes = Math.max(0, ARCHIVE_JOURNAL_BYTES - Buffer.byteLength(base, 'utf8') - overhead + 1);
  const padHex = padBytes > 0
    ? crypto.randomBytes(Math.ceil(padBytes / 2)).toString('hex').slice(0, padBytes) : '';
  const payload = `${base.slice(0, -1)},"pad":"${padHex}"}\n`;
  const buf = Buffer.from(payload, 'utf8');
  if (buf.length !== ARCHIVE_JOURNAL_BYTES) {
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  return buf;
}

function writeJournalFixedSync(fs, jfd, buf) {
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(jfd, buf, off, buf.length - off, off);
    if (!Number.isInteger(n) || n <= 0) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    off += n;
  }
  fs.fsyncSync(jfd);
}

function openArchiveUnlinkJournal({ fs = defaultFs, crypto = defaultCrypto, session, rootDev, uid, applyId = null }) {
  session.assertPlacement();
  const journalPath = `/proc/self/fd/${session.fd}/${ARCHIVE_JOURNAL_LEAF}`;
  const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL |
    fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  let jfd;
  let created = false;
  try {
    jfd = fs.openSync(journalPath, flags, 0o600);
    created = true;
    const idleBuf = buildFixedJournalBuffer({ version: 1, state: 'idle', apply_id: applyId }, crypto);
    writeJournalFixedSync(fs, jfd, idleBuf);
    const st = fs.fstatSync(jfd, { bigint: true });
    const allocated = typeof st.blocks === 'bigint' ? st.blocks * 512n : 0n;
    if (!privateStat(st, uid) || st.dev !== rootDev || Number(st.nlink) !== 1 ||
        Number(st.size) !== ARCHIVE_JOURNAL_BYTES || allocated < BigInt(ARCHIVE_JOURNAL_BYTES)) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    fs.fsyncSync(session.fd);
  } catch (error) {
    if (jfd !== undefined) { try { fs.closeSync(jfd); } catch (_) { /* already failing */ } }
    if (created) { try { fs.unlinkSync(journalPath); } catch (_) { /* best effort */ } }
    if (error?.code === 'EEXIST') throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') throw retentionError('BACKUP_RETENTION_DISK_FULL', 507);
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  let closed = false;
  return {
    recordTarget({ pointId, leaf, quarantineLeaf, stat }) {
      if (closed) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      session.assertPlacement();
      const buf = buildFixedJournalBuffer({
        version: 1,
        state: 'quarantining',
        apply_id: applyId,
        point_id: pointId || null,
        leaf,
        quarantine_leaf: quarantineLeaf,
        dev: String(stat.dev),
        ino: String(stat.ino),
        size: Number(stat.size),
        mtime_ns: String(stat.mtimeNs)
      }, crypto);
      writeJournalFixedSync(fs, jfd, buf);
    },
    clearTarget() {
      if (closed) return;
      session.assertPlacement();
      const buf = buildFixedJournalBuffer({ version: 1, state: 'idle', apply_id: applyId }, crypto);
      writeJournalFixedSync(fs, jfd, buf);
    },
    close({ unlink = true } = {}) {
      if (closed) return;
      closed = true;
      try { fs.closeSync(jfd); } catch (_) { /* best effort */ }
      if (unlink) {
        try { fs.unlinkSync(journalPath); } catch (_) { /* best effort */ }
        try { fs.fsyncSync(session.fd); } catch (_) { /* best effort */ }
      }
    }
  };
}

function unlinkPinnedRegularFile({ fs, crypto = defaultCrypto, session, rootDev, leaf, expectedStat, uid,
  journal = null, pointId = null }) {
  if (!ARCHIVE_LEAF_RE.test(leaf)) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  session.assertPlacement();
  const rootDir = `/proc/self/fd/${session.fd}`;
  const target = `${rootDir}/${leaf}`;
  const qLeaf = `${ARCHIVE_QUARANTINE_PREFIX}${leaf}`;
  const qTarget = `${rootDir}/${qLeaf}`;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  let fd;
  try {
    fd = fs.openSync(target, flags);
  } catch (error) {
    if (error?.code === 'ENOSPC') throw retentionError('BACKUP_RETENTION_DISK_FULL', 507);
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  let unlinked = false;
  let quarantined = false;
  let unlinkedBytes = 0;
  let caught = null;
  let ownedJournal = null;
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    const lst = fs.lstatSync(target, { bigint: true });
    if (!privateStat(st, uid) || st.dev !== rootDev || Number(st.nlink) !== 1 ||
        !sameStat(st, lst) || (expectedStat && !sameStat(st, expectedStat))) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    let qExists = false;
    try { fs.lstatSync(qTarget, { bigint: true }); qExists = true; }
    catch (err) { if (err?.code !== 'ENOENT') throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503); }
    if (qExists) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    session.assertPlacement();
    const activeJournal = journal || (ownedJournal = openArchiveUnlinkJournal({ fs, crypto, session, rootDev, uid }));
    try {
      activeJournal.recordTarget({ pointId, leaf, quarantineLeaf: qLeaf, stat: st });
      fs.renameSync(target, qTarget);
      quarantined = true;
      const fdAfterRename = fs.fstatSync(fd, { bigint: true });
      const qStat = fs.lstatSync(qTarget, { bigint: true });
      const sameIdentity = qStat.dev === st.dev && qStat.ino === st.ino &&
        qStat.uid === st.uid && qStat.mode === st.mode &&
        qStat.size === st.size && qStat.mtimeNs === st.mtimeNs;
      if (!sameIdentity || !sameStat(fdAfterRename, qStat)) {
        // Racing writer swapped target before rename: preserve mismatched file in quarantine!
        throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      }
      try {
        fs.unlinkSync(qTarget);
        unlinked = true;
        quarantined = false;
        unlinkedBytes = Number(st.size);
      } catch (unlinkErr) {
        try {
          const postErrStat = fs.fstatSync(fd, { bigint: true });
          if (postErrStat.nlink === 0n) {
            unlinked = true;
            quarantined = false;
            unlinkedBytes = Number(st.size);
          } else {
            // Atomic no-replace rollback via POSIX link(2): fails EEXIST if target was recreated!
            try {
              fs.linkSync(qTarget, target);
              fs.unlinkSync(qTarget);
              quarantined = false;
            } catch (_) {
              quarantined = true;
            }
          }
        } catch (_) {
          quarantined = true;
        }
        throw unlinkErr;
      }
      const after = fs.fstatSync(fd, { bigint: true });
      if (after.nlink !== 0n) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      let stillPresent = false;
      try { fs.lstatSync(qTarget, { bigint: true }); stillPresent = true; }
      catch (error) { if (error?.code !== 'ENOENT') throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503); }
      if (stillPresent) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      activeJournal.clearTarget();
    } catch (error) {
      if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') throw retentionError('BACKUP_RETENTION_DISK_FULL', 507);
      if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
  } catch (error) {
    caught = error;
  } finally {
    if (ownedJournal) {
      ownedJournal.close({ unlink: !quarantined });
    }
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
    if (quarantined) {
      caught.fileQuarantined = true;
      caught.mutationUncertain = true;
    }
    throw caught;
  }
  return unlinkedBytes;
}

function unlinkPinnedArchivePoint({ fs = defaultFs, crypto = defaultCrypto, session, rootDev, point, uid, journal = null }) {
  const prefix = point.archive_prefix || (point.source_kind === 'scheduled_cycle' ? 'scheduled-backup' : 'backup-delivery');
  const receiptLeaf = `${prefix}-${point.point_id}.receipt.json`;
  const archiveLeaf = `${prefix}-${point.point_id}.zip`;
  let reclaimedBytes = 0;
  let receiptUnlinked = false;
  let archiveUnlinked = false;
  let ownedJournal = null;
  let anyQuarantined = false;
  try {
    const activeJournal = journal || (ownedJournal = openArchiveUnlinkJournal({ fs, crypto, session, rootDev, uid }));
    reclaimedBytes += unlinkPinnedRegularFile({
      fs, crypto, session, rootDev, leaf: receiptLeaf,
      expectedStat: point.receipt_stat || null, uid, journal: activeJournal, pointId: point.point_id
    });
    receiptUnlinked = true;
    reclaimedBytes += unlinkPinnedRegularFile({
      fs, crypto, session, rootDev, leaf: archiveLeaf,
      expectedStat: point.archive_stat || null, uid, journal: activeJournal, pointId: point.point_id
    });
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
    if (error?.fileQuarantined) anyQuarantined = true;
    if (error?.fileUnlinked) {
      reclaimedBytes += error.reclaimedBytes || 0;
      if (!receiptUnlinked) receiptUnlinked = true;
      else archiveUnlinked = true;
    }
    if (receiptUnlinked || archiveUnlinked || anyQuarantined) {
      try { fs.fsyncSync(session.fd); } catch (_) { /* preserve primary error */ }
      error.partialUnlink = true;
      error.reclaimedBytes = reclaimedBytes;
      error.receiptUnlinked = receiptUnlinked;
      error.archiveUnlinked = archiveUnlinked;
      if (anyQuarantined) {
        error.fileQuarantined = true;
        error.mutationUncertain = true;
      }
    }
    throw error;
  } finally {
    if (ownedJournal) ownedJournal.close({ unlink: !anyQuarantined });
  }
}

function recoverArchiveQuarantine({ destination, openDestination, apply = false,
  fs = defaultFs, path = defaultPath, effectiveUid, spawnSync = defaultSpawnSync }) {
  const uid = typeof effectiveUid === 'function' ? effectiveUid() : process.getuid();
  const session = openApplyDestinationRoot({ destination, openDestination, fs, path, effectiveUid: () => uid });
  try {
    acquireDestinationExclusiveLock({ fd: session.fd, spawnSync });
    session.assertPlacement();
    const rootDir = `/proc/self/fd/${session.fd}`;
    const names = fs.readdirSync(rootDir);
    const hasJournal = names.includes(ARCHIVE_JOURNAL_LEAF);
    const quarantineLeaves = names.filter(n => n.startsWith(ARCHIVE_QUARANTINE_PREFIX));
    if (!hasJournal) {
      if (quarantineLeaves.length > 0) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
      return Object.freeze({
        ok: true, dry_run: !apply, destination_id: destination.id || null,
        state: 'clean', recovered_files: [], reclaimed_bytes: 0
      });
    }
    let journalDoc;
    try {
      journalDoc = runSync(readJsonGen({ fs, file: `${rootDir}/${ARCHIVE_JOURNAL_LEAF}`, uid })).value;
    } catch (_) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    if (!journalDoc || typeof journalDoc !== 'object' || Array.isArray(journalDoc) ||
        journalDoc.version !== 1 || !['idle', 'quarantining'].includes(journalDoc.state)) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    if (journalDoc.state === 'idle') {
      if (quarantineLeaves.length > 0) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
      if (apply) {
        fs.unlinkSync(`${rootDir}/${ARCHIVE_JOURNAL_LEAF}`);
        fs.fsyncSync(session.fd);
      }
      return Object.freeze({
        ok: true, dry_run: !apply, destination_id: destination.id || null,
        state: 'journal_only', recovered_files: [], reclaimed_bytes: 0
      });
    }
    const qLeaf = journalDoc.quarantine_leaf;
    if (typeof qLeaf !== 'string' || !qLeaf.startsWith(ARCHIVE_QUARANTINE_PREFIX) ||
        !ARCHIVE_LEAF_RE.test(qLeaf.slice(ARCHIVE_QUARANTINE_PREFIX.length)) ||
        quarantineLeaves.some(n => n !== qLeaf)) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    const pins = readArchivePins({ session, uid, fs });
    if (journalDoc.point_id && pins.includes(journalDoc.point_id)) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    const qPresent = quarantineLeaves.includes(qLeaf);
    if (!qPresent) {
      if (apply) {
        fs.unlinkSync(`${rootDir}/${ARCHIVE_JOURNAL_LEAF}`);
        fs.fsyncSync(session.fd);
      }
      return Object.freeze({
        ok: true, dry_run: !apply, destination_id: destination.id || null,
        state: 'journal_only', recovered_files: [], reclaimed_bytes: 0
      });
    }
    const qTarget = `${rootDir}/${qLeaf}`;
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
    let qFd;
    let reclaimedBytes = 0;
    try {
      qFd = fs.openSync(qTarget, flags);
      const qSt = fs.fstatSync(qFd, { bigint: true });
      const qLst = fs.lstatSync(qTarget, { bigint: true });
      if (!privateStat(qSt, uid) || qSt.dev !== session.dev || Number(qSt.nlink) !== 1 ||
          !sameStat(qSt, qLst) ||
          String(qSt.dev) !== journalDoc.dev || String(qSt.ino) !== journalDoc.ino ||
          Number(qSt.size) !== journalDoc.size || String(qSt.mtimeNs) !== journalDoc.mtime_ns) {
        throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
      }
      reclaimedBytes = Number(qSt.size);
      if (apply) {
        session.assertPlacement();
        fs.unlinkSync(qTarget);
        if (fs.fstatSync(qFd, { bigint: true }).nlink !== 0n) {
          throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
        }
        fs.unlinkSync(`${rootDir}/${ARCHIVE_JOURNAL_LEAF}`);
        fs.fsyncSync(session.fd);
      }
    } catch (error) {
      if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    } finally {
      if (qFd !== undefined) { try { fs.closeSync(qFd); } catch (_) { /* best effort */ } }
    }
    return Object.freeze({
      ok: true, dry_run: !apply, destination_id: destination.id || null,
      state: apply ? 'recovered' : 'quarantined',
      recovered_files: apply ? [qLeaf] : [],
      quarantined_files: apply ? [] : [qLeaf],
      reclaimed_bytes: apply ? reclaimedBytes : 0
    });
  } finally {
    try { session.close(); } catch (_) { /* best effort */ }
  }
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
  ARCHIVE_QUARANTINE_PREFIX,
  SCRUB_CHUNK_BYTES,
  DEFAULT_ARCHIVE_SCRUB_TIMEOUT_MS,
  openApplyDestinationRoot,
  acquireDestinationExclusiveLock,
  detectApplyContention,
  readArchivePins,
  scrubSurvivingArchivePointAsync,
  assertArchiveSurvivorsIntact,
  assertArchiveSurvivorsIntactAsync,
  openArchiveUnlinkJournal,
  unlinkPinnedArchivePoint,
  recoverArchiveQuarantine,
  mapCameraPruneError,
  executeCameraPruneApply,
  openCameraPruneSession,
  reconcileCameraDestAfterIncompleteChild
});
