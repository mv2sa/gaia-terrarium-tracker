'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { spawnSync: defaultSpawnSync } = require('node:child_process');
const { retentionError, matchesSet } = require('./backup-retention-preview');
const {
  sameStat, privateStat, readJsonGen, runSync,
  inspectArchiveDestinationReadOnlyAsync,
  inspectActiveRestoreAnchorsReadOnlyAsync,
  inspectScheduleAndDeliveryAnchorsReadOnly
} = require('./backup-retention-inventory');
const {
  acquireFdFlock,
  acquireDirectoryFence,
  renameAt2NoReplaceSync
} = require('./backup-retention-fences');
const { sanitizeAuditRecord } = require('./backup-retention-audit');

const ARCHIVE_LEAF_RE = /^(backup-delivery|scheduled-backup)-([0-9a-f-]+)\.(zip|receipt\.json)$/;
const ARCHIVE_JOURNAL_LEAF = '.retention-archive-journal.json';
const ARCHIVE_QUARANTINE_DIR_PREFIX = '.retention-quarantine-';
const ARCHIVE_QUARANTINE_DIR_RE = /^\.retention-quarantine-[0-9a-f]{32}\.d$/;
const ARCHIVE_QUARANTINE_ENTRY_RE = /^[0-9a-f]{32}$/;
const ARCHIVE_JOURNAL_BYTES = 4096;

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

function assertQuarantineDirState({ fs, qFd, qDirIno, rootDev, uid, expectedEntries = null }) {
  const st = fs.fstatSync(qFd, { bigint: true });
  if (!st.isDirectory() || Number(st.uid) !== uid || (Number(st.mode) & 0o7777) !== 0o700 ||
      st.dev !== rootDev || st.ino !== qDirIno || Number(st.nlink) !== 2) {
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  if (expectedEntries !== null) {
    const actual = fs.readdirSync(`/proc/self/fd/${qFd}`).sort();
    const expected = [...expectedEntries].sort();
    if (actual.length !== expected.length || actual.some((v, i) => v !== expected[i])) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
  }
}

function openArchiveUnlinkJournal({
  fs = defaultFs, crypto = defaultCrypto, session, rootDev, uid,
  applyId = null, spawnSync = defaultSpawnSync
}) {
  session.assertPlacement();
  const rootDir = `/proc/self/fd/${session.fd}`;
  const journalPath = `${rootDir}/${ARCHIVE_JOURNAL_LEAF}`;
  const existingNames = fs.readdirSync(rootDir);
  if (existingNames.includes(ARCHIVE_JOURNAL_LEAF) ||
      existingNames.some(n => n.startsWith(ARCHIVE_QUARANTINE_DIR_PREFIX))) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const qDirLeaf = `${ARCHIVE_QUARANTINE_DIR_PREFIX}${crypto.randomBytes(16).toString('hex')}.d`;
  const qDirPath = `${rootDir}/${qDirLeaf}`;
  const fileFlags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL |
    fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  let qFd;
  let qDirCreated = false;
  let qDirIno = null;
  let jfd;
  let jCreated = false;
  try {
    fs.mkdirSync(qDirPath, { mode: 0o700 });
    qDirCreated = true;
    qFd = fs.openSync(qDirPath, dirFlags);
    const qSt = fs.fstatSync(qFd, { bigint: true });
    if (!qSt.isDirectory() || Number(qSt.uid) !== uid || (Number(qSt.mode) & 0o7777) !== 0o700 ||
        qSt.dev !== rootDev || Number(qSt.nlink) !== 2) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    qDirIno = qSt.ino;
    acquireFdFlock({
      fd: qFd, shared: false, spawnSync,
      conflictCode: 'BACKUP_RETENTION_LOCK_HELD', conflictStatus: 409,
      unavailableCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', unavailableStatus: 503
    });
    jfd = fs.openSync(journalPath, fileFlags, 0o600);
    jCreated = true;
    writeJournalFixedSync(fs, jfd, buildFixedJournalBuffer({
      version: 1, state: 'idle', apply_id: applyId,
      quarantine_dir: qDirLeaf, quarantine_dir_ino: String(qDirIno)
    }, crypto));
    const st = fs.fstatSync(jfd, { bigint: true });
    const allocated = typeof st.blocks === 'bigint' ? st.blocks * 512n : 0n;
    if (!privateStat(st, uid) || st.dev !== rootDev || Number(st.nlink) !== 1 ||
        Number(st.size) !== ARCHIVE_JOURNAL_BYTES || allocated < BigInt(ARCHIVE_JOURNAL_BYTES)) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    fs.fsyncSync(session.fd);
  } catch (error) {
    if (jfd !== undefined) { try { fs.closeSync(jfd); } catch (_) { /* failing */ } }
    if (jCreated) { try { fs.unlinkSync(journalPath); } catch (_) { /* failing */ } }
    if (qFd !== undefined) { try { fs.closeSync(qFd); } catch (_) { /* failing */ } }
    if (qDirCreated) { try { fs.rmdirSync(qDirPath); } catch (_) { /* failing */ } }
    if (error?.code === 'EEXIST') throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') throw retentionError('BACKUP_RETENTION_DISK_FULL', 507);
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  let closed = false;
  return {
    qFd, qDirLeaf, qDirIno,
    recordTarget({ point = null, leaf, qEntryLeaf, stat }) {
      if (closed) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      session.assertPlacement();
      assertQuarantineDirState({ fs, qFd, qDirIno, rootDev, uid, expectedEntries: [] });
      writeJournalFixedSync(fs, jfd, buildFixedJournalBuffer({
        version: 1, state: 'quarantining', apply_id: applyId,
        quarantine_dir: qDirLeaf, quarantine_dir_ino: String(qDirIno), quarantine_entry: qEntryLeaf,
        point_id: point?.point_id || null, sha256: point?.sha256 || null,
        source_job_id: point?.source_job_id || null, cycle_id: point?.cycle_id || null,
        timestamp_ms: Number.isSafeInteger(point?.timestamp_ms) ? point.timestamp_ms : null,
        leaf, dev: String(stat.dev), ino: String(stat.ino),
        size: Number(stat.size), mtime_ns: String(stat.mtimeNs)
      }, crypto));
    },
    clearTarget() {
      if (closed) return;
      session.assertPlacement();
      writeJournalFixedSync(fs, jfd, buildFixedJournalBuffer({
        version: 1, state: 'idle', apply_id: applyId,
        quarantine_dir: qDirLeaf, quarantine_dir_ino: String(qDirIno)
      }, crypto));
    },
    close({ unlink = true } = {}) {
      if (closed) return;
      closed = true;
      try { fs.closeSync(jfd); } catch (_) { /* best effort */ }
      try { fs.closeSync(qFd); } catch (_) { /* best effort */ }
      if (unlink) {
        try { fs.rmdirSync(qDirPath); } catch (_) { /* best effort */ }
        try { fs.unlinkSync(journalPath); } catch (_) { /* best effort */ }
        try { fs.fsyncSync(session.fd); } catch (_) { /* best effort */ }
      }
    }
  };
}

function executeQuarantinedUnlink({
  fs, session, rootDev, leaf, qEntryLeaf, fd, st, uid, activeJournal, spawnSync, renameNoReplaceFn
}) {
  const qTarget = `/proc/self/fd/${activeJournal.qFd}/${qEntryLeaf}`;
  try {
    renameNoReplaceFn({
      srcDirFd: session.fd, srcLeaf: leaf,
      dstDirFd: activeJournal.qFd, dstLeaf: qEntryLeaf, spawnSync
    });
  } catch (rnErr) {
    if (rnErr?.code === 'EEXIST') throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    throw rnErr;
  }
  const state = { quarantined: true, unlinked: false, unlinkedBytes: 0 };
  try {
    assertQuarantineDirState({
      fs, qFd: activeJournal.qFd, qDirIno: activeJournal.qDirIno,
      rootDev, uid, expectedEntries: [qEntryLeaf]
    });
    const fdAfterRename = fs.fstatSync(fd, { bigint: true });
    const qStat = fs.lstatSync(qTarget, { bigint: true });
    const sameIdentity = qStat.dev === st.dev && qStat.ino === st.ino &&
      qStat.uid === st.uid && qStat.mode === st.mode &&
      qStat.size === st.size && qStat.mtimeNs === st.mtimeNs;
    if (!sameIdentity || !sameStat(fdAfterRename, qStat)) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    try {
      fs.unlinkSync(qTarget);
      state.unlinked = true;
      state.quarantined = false;
      state.unlinkedBytes = Number(st.size);
    } catch (unlinkErr) {
      try {
        if (fs.fstatSync(fd, { bigint: true }).nlink === 0n) {
          state.unlinked = true;
          state.quarantined = false;
          state.unlinkedBytes = Number(st.size);
        } else {
          try {
            renameNoReplaceFn({
              srcDirFd: activeJournal.qFd, srcLeaf: qEntryLeaf,
              dstDirFd: session.fd, dstLeaf: leaf, spawnSync
            });
            state.quarantined = false;
          } catch (_) {
            state.quarantined = true;
          }
        }
      } catch (_) {
        state.quarantined = true;
      }
      throw unlinkErr;
    }
    if (fs.fstatSync(fd, { bigint: true }).nlink !== 0n) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    let stillPresent = false;
    try { fs.lstatSync(qTarget, { bigint: true }); stillPresent = true; }
    catch (err) { if (err?.code !== 'ENOENT') throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503); }
    if (stillPresent) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    activeJournal.clearTarget();
    return state;
  } catch (error) {
    error._quarantineState = state;
    throw error;
  }
}

function unlinkPinnedRegularFile({
  fs, crypto = defaultCrypto, session, rootDev, leaf, expectedStat, uid,
  journal = null, point = null, spawnSync = defaultSpawnSync,
  renameNoReplaceFn = renameAt2NoReplaceSync
}) {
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
  let state = { unlinked: false, quarantined: false, unlinkedBytes: 0 };
  let caught = null;
  let ownedJournal = null;
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    const lst = fs.lstatSync(target, { bigint: true });
    if (!privateStat(st, uid) || st.dev !== rootDev || Number(st.nlink) !== 1 ||
        !sameStat(st, lst) || (expectedStat && !sameStat(st, expectedStat))) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    session.assertPlacement();
    const activeJournal = journal || (ownedJournal = openArchiveUnlinkJournal({
      fs, crypto, session, rootDev, uid, spawnSync
    }));
    const qEntryLeaf = crypto.randomBytes(16).toString('hex');
    try {
      activeJournal.recordTarget({ point, leaf, qEntryLeaf, stat: st });
      state = executeQuarantinedUnlink({
        fs, session, rootDev, leaf, qEntryLeaf, fd, st, uid, activeJournal, spawnSync, renameNoReplaceFn
      });
    } catch (error) {
      if (error?._quarantineState) state = error._quarantineState;
      if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') throw retentionError('BACKUP_RETENTION_DISK_FULL', 507);
      if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
  } catch (error) {
    caught = error;
  } finally {
    if (ownedJournal) ownedJournal.close({ unlink: !state.quarantined });
    try { fs.closeSync(fd); }
    catch (_) {
      if (!caught) caught = retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
  }
  if (caught) {
    if (state.unlinked) {
      caught.fileUnlinked = true;
      caught.reclaimedBytes = state.unlinkedBytes;
    }
    if (state.quarantined) {
      caught.fileQuarantined = true;
      caught.mutationUncertain = true;
    }
    throw caught;
  }
  return state.unlinkedBytes;
}

function unlinkPinnedArchivePoint({
  fs = defaultFs, crypto = defaultCrypto, session, rootDev, point, uid,
  journal = null, spawnSync = defaultSpawnSync, renameNoReplaceFn = renameAt2NoReplaceSync
}) {
  const prefix = point.archive_prefix || (point.source_kind === 'scheduled_cycle' ? 'scheduled-backup' : 'backup-delivery');
  const receiptLeaf = `${prefix}-${point.point_id}.receipt.json`;
  const archiveLeaf = `${prefix}-${point.point_id}.zip`;
  let reclaimedBytes = 0;
  let receiptUnlinked = false;
  let archiveUnlinked = false;
  let ownedJournal = null;
  let anyQuarantined = false;
  try {
    const activeJournal = journal || (ownedJournal = openArchiveUnlinkJournal({
      fs, crypto, session, rootDev, uid, spawnSync
    }));
    reclaimedBytes += unlinkPinnedRegularFile({
      fs, crypto, session, rootDev, leaf: receiptLeaf,
      expectedStat: point.receipt_stat || null, uid, journal: activeJournal, point,
      spawnSync, renameNoReplaceFn
    });
    receiptUnlinked = true;
    reclaimedBytes += unlinkPinnedRegularFile({
      fs, crypto, session, rootDev, leaf: archiveLeaf,
      expectedStat: point.archive_stat || null, uid, journal: activeJournal, point,
      spawnSync, renameNoReplaceFn
    });
    archiveUnlinked = true;
    try { fs.fsyncSync(session.fd); }
    catch (error) {
      if (error?.code === 'ENOSPC') throw retentionError('BACKUP_RETENTION_DISK_FULL', 507);
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    session.assertPlacement();
    return Object.freeze({ deleted: true, reclaimed_bytes: reclaimedBytes });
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

async function verifySurvivorsForQuarantineRecovery({
  destination, session, uid, journalDoc, scrubArchiveFn,
  authorityEnabled, installationTimezone, fs, crypto, signal, deadlineMs, nowFn
}) {
  const scope = await inspectArchiveDestinationReadOnlyAsync({
    destination,
    openDestination: () => ({ fd: session.fd, close() {} }),
    enforceDestinationId: true,
    fs, crypto, effectiveUid: () => uid,
    activeAnchors: [], pinnedIds: [],
    deadlineMs, nowFn, signal
  });
  const allowedUnverified = new Set([ARCHIVE_JOURNAL_LEAF, journalDoc.quarantine_dir]);
  let quarantinedReceiptAbsent = false;
  if (typeof journalDoc.leaf === 'string' && journalDoc.leaf.endsWith('.receipt.json')) {
    try { fs.lstatSync(`/proc/self/fd/${session.fd}/${journalDoc.leaf}`, { bigint: true }); }
    catch (err) { if (err?.code === 'ENOENT') quarantinedReceiptAbsent = true; }
  }
  const unexpectedUnverified = (scope.unverified_entries || []).filter(e => {
    if (allowedUnverified.has(e.leaf)) return false;
    if (quarantinedReceiptAbsent && journalDoc.point_id &&
        e.id === journalDoc.point_id && e.reason === 'corrupt_artifact') return false;
    return true;
  });
  if (scope.fail_closed_reason || unexpectedUnverified.length > 0) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const survivors = (scope.points || []).filter(p => p.point_id !== journalDoc.point_id);
  if (!survivors.length) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const newestTs = Math.max(...survivors.map(p => p.timestamp_ms));
  if (Number.isSafeInteger(journalDoc.timestamp_ms) && journalDoc.timestamp_ms >= newestTs) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const verifiedSurvivors = [];
  for (const survivor of survivors) {
    const scrubbed = await scrubArchiveFn({
      session, rootDev: session.dev, point: survivor,
      expectedDestinationId: destination.id, enforceDestinationId: true,
      uid, fs, crypto, signal, deadlineMs, nowFn,
      authorityEnabled, installationTimezone
    });
    verifiedSurvivors.push(scrubbed);
  }
  return { count: survivors.length, verifiedSurvivors };
}

function buildProtectedSet({ filePins, pins, activeAnchors, restoreAnchors, journalAnchors, destinationId }) {
  return new Set([
    ...(filePins || []),
    ...(pins || []),
    ...(activeAnchors || []),
    ...(restoreAnchors?.appAnchors || []),
    ...(journalAnchors?.deliveryAnchors || []),
    ...(journalAnchors?.scheduleAppAnchors || []),
    ...(journalAnchors?.latestScheduledDestinationId === destinationId && journalAnchors?.latestScheduledAttemptId
      ? [journalAnchors.latestScheduledAttemptId] : [])
  ]);
}

function loadAndOpenQuarantineJournal({ fs, session, uid, spawnSync }) {
  const rootDir = `/proc/self/fd/${session.fd}`;
  const names = fs.readdirSync(rootDir);
  const hasJournal = names.includes(ARCHIVE_JOURNAL_LEAF);
  const qDirs = names.filter(n => n.startsWith(ARCHIVE_QUARANTINE_DIR_PREFIX));
  if (!hasJournal) {
    if (qDirs.length > 0) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    return { clean: true };
  }
  let journalDoc;
  try {
    journalDoc = runSync(readJsonGen({ fs, file: `${rootDir}/${ARCHIVE_JOURNAL_LEAF}`, uid })).value;
  } catch (_) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  if (!journalDoc || typeof journalDoc !== 'object' || Array.isArray(journalDoc) ||
      journalDoc.version !== 1 || !['idle', 'quarantining'].includes(journalDoc.state) ||
      typeof journalDoc.quarantine_dir !== 'string' || !ARCHIVE_QUARANTINE_DIR_RE.test(journalDoc.quarantine_dir) ||
      typeof journalDoc.quarantine_dir_ino !== 'string' || !/^\d+$/.test(journalDoc.quarantine_dir_ino) ||
      qDirs.some(d => d !== journalDoc.quarantine_dir)) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const qDirPath = `${rootDir}/${journalDoc.quarantine_dir}`;
  const hasQDir = qDirs.includes(journalDoc.quarantine_dir);
  let qFd;
  let qEntries = [];
  let qDirInoBig = null;
  if (hasQDir) {
    const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
    qDirInoBig = BigInt(journalDoc.quarantine_dir_ino);
    qFd = fs.openSync(qDirPath, dirFlags);
    try {
      assertQuarantineDirState({ fs, qFd, qDirIno: qDirInoBig, rootDev: session.dev, uid });
      acquireFdFlock({
        fd: qFd, shared: false, spawnSync,
        conflictCode: 'BACKUP_RETENTION_LOCK_HELD', conflictStatus: 409,
        unavailableCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', unavailableStatus: 503
      });
      qEntries = fs.readdirSync(`/proc/self/fd/${qFd}`);
    } catch (err) {
      try { fs.closeSync(qFd); } catch (_) { /* best effort */ }
      throw err;
    }
  }
  return { clean: false, rootDir, journalDoc, qDirPath, hasQDir, qFd, qEntries, qDirInoBig };
}

function mapRecoveryError(error) {
  if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') {
    return retentionError('BACKUP_RETENTION_DISK_FULL', 507);
  }
  if (error?.code?.startsWith('BACKUP_RETENTION_')) return error;
  return retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
}

async function applyVerifiedQuarantineUnlink({
  destination, session, uid, journalDoc, pointMeta, pins, activeAnchors,
  initialContention, recheckContentionFn, onPendingPoint,
  qFdRef, entryFdRef, qDirInoBig, qEntry, qTarget, qDirPath, rootDir,
  scrubArchiveFn, assertSurvivorsIntactAsyncFn, readPinsFn,
  authorityEnabled, installationTimezone, scrubTimeoutMs,
  fs, crypto, signal, nowFn, stateRef
}) {
  const verified = await verifySurvivorsForQuarantineRecovery({
    destination, session, uid, journalDoc, scrubArchiveFn,
    authorityEnabled, installationTimezone, fs, crypto, signal,
    deadlineMs: nowFn() + scrubTimeoutMs, nowFn
  });
  stateRef.survivingVerified = verified.count;
  const recheckAll = async () => {
    if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    const freshContention = recheckContentionFn ? await recheckContentionFn() : initialContention;
    session.assertPlacement();
    const freshProtected = buildProtectedSet({
      filePins: readPinsFn({ session, uid, fs }), pins, activeAnchors,
      restoreAnchors: freshContention.restoreAnchors,
      journalAnchors: freshContention.journalAnchors,
      destinationId: destination.id
    });
    if (matchesSet(pointMeta, freshProtected)) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    if (typeof assertSurvivorsIntactAsyncFn === 'function') {
      await assertSurvivorsIntactAsyncFn({
        session, rootDev: session.dev, survivors: verified.verifiedSurvivors,
        uid, fs, signal, deadlineMs: nowFn() + 30000, nowFn
      });
    }
    assertQuarantineDirState({ fs, qFd: qFdRef.fd, qDirIno: qDirInoBig, rootDev: session.dev, uid, expectedEntries: [qEntry] });
    if (!sameStat(fs.fstatSync(entryFdRef.fd, { bigint: true }), fs.lstatSync(qTarget, { bigint: true }))) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
  };
  await recheckAll();
  if (typeof onPendingPoint === 'function') {
    await onPendingPoint({ pointMeta, survivingVerified: stateRef.survivingVerified });
    await recheckAll();
  }
  try {
    fs.unlinkSync(qTarget);
    stateRef.fileUnlinked = true;
  } catch (unlinkErr) {
    try {
      if (fs.fstatSync(entryFdRef.fd, { bigint: true }).nlink === 0n) stateRef.fileUnlinked = true;
    } catch (_) { /* preserve primary error */ }
    throw unlinkErr;
  }
  if (fs.fstatSync(entryFdRef.fd, { bigint: true }).nlink !== 0n) {
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  fs.closeSync(entryFdRef.fd); entryFdRef.fd = undefined;
  fs.closeSync(qFdRef.fd); qFdRef.fd = undefined;
  fs.rmdirSync(qDirPath);
  fs.unlinkSync(`${rootDir}/${ARCHIVE_JOURNAL_LEAF}`);
  fs.fsyncSync(session.fd);
}

async function recoverOneArchiveDestination({
  destination, openDestination, apply, pins = [], activeAnchors = [],
  recheckContentionFn = null, onPendingPoint = null,
  authorityEnabled = true, installationTimezone = 'Etc/UTC',
  scrubTimeoutMs = 10 * 60 * 1000, signal = null, nowFn = Date.now,
  fs = defaultFs, path = defaultPath, crypto = defaultCrypto, uid,
  spawnSync = defaultSpawnSync,
  openApplyRootFn, acquireLockFn, readPinsFn, scrubArchiveFn, assertSurvivorsIntactAsyncFn
}) {
  if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  const session = openApplyRootFn({ destination, openDestination, fs, path, effectiveUid: () => uid });
  const fileFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  const qFdRef = { fd: undefined };
  const entryFdRef = { fd: undefined };
  const stateRef = { fileUnlinked: false, survivingVerified: 0 };
  let reclaimedBytes = 0;
  let pointMeta = null;
  let targetLeaf = null;
  try {
    acquireLockFn({ fd: session.fd, spawnSync });
    session.assertPlacement();
    const initialContention = recheckContentionFn ? await recheckContentionFn() : { restoreAnchors: null, journalAnchors: null };
    const loaded = loadAndOpenQuarantineJournal({ fs, session, uid, spawnSync });
    if (loaded.clean) {
      return {
        ok: true, dry_run: !apply, destination_id: destination.id || null,
        state: 'clean', surviving_verified: 0, recovered_files: [], reclaimed_bytes: 0
      };
    }
    qFdRef.fd = loaded.qFd;
    const { rootDir, journalDoc, qDirPath, hasQDir, qEntries, qDirInoBig } = loaded;
    if (journalDoc.state === 'idle' || qEntries.length === 0) {
      if (qEntries.length > 0) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
      if (apply) {
        if (qFdRef.fd !== undefined) { fs.closeSync(qFdRef.fd); qFdRef.fd = undefined; }
        if (hasQDir) fs.rmdirSync(qDirPath);
        fs.unlinkSync(`${rootDir}/${ARCHIVE_JOURNAL_LEAF}`);
        fs.fsyncSync(session.fd);
      }
      return {
        ok: true, dry_run: !apply, destination_id: destination.id || null,
        state: 'journal_only', surviving_verified: 0, recovered_files: [], reclaimed_bytes: 0
      };
    }
    const qEntry = journalDoc.quarantine_entry;
    if (typeof qEntry !== 'string' || !ARCHIVE_QUARANTINE_ENTRY_RE.test(qEntry) ||
        qEntries.length !== 1 || qEntries[0] !== qEntry ||
        typeof journalDoc.leaf !== 'string' || !ARCHIVE_LEAF_RE.test(journalDoc.leaf)) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    targetLeaf = journalDoc.leaf;
    pointMeta = {
      point_id: journalDoc.point_id || null, sha256: journalDoc.sha256 || null,
      source_job_id: journalDoc.source_job_id || null, cycle_id: journalDoc.cycle_id || null
    };
    const protectedSet = buildProtectedSet({
      filePins: readPinsFn({ session, uid, fs }), pins, activeAnchors,
      restoreAnchors: initialContention.restoreAnchors,
      journalAnchors: initialContention.journalAnchors,
      destinationId: destination.id
    });
    if (matchesSet(pointMeta, protectedSet)) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    const qTarget = `/proc/self/fd/${qFdRef.fd}/${qEntry}`;
    entryFdRef.fd = fs.openSync(qTarget, fileFlags);
    const qSt = fs.fstatSync(entryFdRef.fd, { bigint: true });
    const qLst = fs.lstatSync(qTarget, { bigint: true });
    if (!privateStat(qSt, uid) || qSt.dev !== session.dev || Number(qSt.nlink) !== 1 ||
        !sameStat(qSt, qLst) ||
        String(qSt.dev) !== journalDoc.dev || String(qSt.ino) !== journalDoc.ino ||
        Number(qSt.size) !== journalDoc.size || String(qSt.mtimeNs) !== journalDoc.mtime_ns) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    reclaimedBytes = Number(qSt.size);
    if (apply) {
      await applyVerifiedQuarantineUnlink({
        destination, session, uid, journalDoc, pointMeta, pins, activeAnchors,
        initialContention, recheckContentionFn, onPendingPoint,
        qFdRef, entryFdRef, qDirInoBig, qEntry, qTarget, qDirPath, rootDir,
        scrubArchiveFn, assertSurvivorsIntactAsyncFn, readPinsFn,
        authorityEnabled, installationTimezone, scrubTimeoutMs,
        fs, crypto, signal, nowFn, stateRef
      });
    }
    return {
      ok: true, dry_run: !apply, destination_id: destination.id || null,
      state: apply ? 'recovered' : 'quarantined',
      point_id: pointMeta.point_id, sha256: pointMeta.sha256,
      surviving_verified: stateRef.survivingVerified,
      recovered_files: apply ? [targetLeaf] : [],
      quarantined_files: apply ? [] : [targetLeaf],
      reclaimed_bytes: apply ? reclaimedBytes : 0
    };
  } catch (error) {
    const out = stateRef.fileUnlinked ? mapRecoveryError(error)
      : (error?.code?.startsWith('BACKUP_RETENTION_') ? error : retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409));
    if (stateRef.fileUnlinked) {
      out.fileUnlinked = true;
      out.reclaimedBytes = reclaimedBytes;
      out.pointId = pointMeta?.point_id || null;
      out.sha256 = pointMeta?.sha256 || null;
      out.survivingVerified = stateRef.survivingVerified;
    }
    throw out;
  } finally {
    if (entryFdRef.fd !== undefined) { try { fs.closeSync(entryFdRef.fd); } catch (_) { /* best effort */ } }
    if (qFdRef.fd !== undefined) { try { fs.closeSync(qFdRef.fd); } catch (_) { /* best effort */ } }
    try { session.close(); } catch (_) { /* best effort */ }
  }
}

function buildRecoveryAuditRecord({ applyId, status, errorCode = null, startedAt, completedAt = null,
  actorId, interfaceKind, scopeStates }) {
  return sanitizeAuditRecord({
    apply_id: applyId, status, error_code: errorCode,
    started_at: startedAt, completed_at: completedAt,
    preview_digest: '0'.repeat(64), actor_id: actorId, interface_kind: interfaceKind,
    policy: {},
    totals: {
      scopes_applied: scopeStates.filter(s => s.deleted_points.length > 0).length,
      deleted_points: scopeStates.reduce((n, s) => n + s.deleted_points.length, 0),
      preserved_points: 0,
      failed_points: scopeStates.reduce((n, s) => n + s.failed_points.length, 0),
      reclaimed_bytes: scopeStates.reduce((n, s) => n + s.reclaimed_bytes, 0),
      surviving_verified: scopeStates.reduce((n, s) => n + s.surviving_verified, 0),
      preserved_shared_links: 0
    },
    scopes: scopeStates
  });
}

function acquireRecoveryFences({ restoreStagingDir, scheduleStateDir, fs, path, uid, spawnSync }) {
  const fences = [];
  try {
    fences.push(acquireDirectoryFence({
      root: restoreStagingDir, shared: false, fs, path, effectiveUid: () => uid, spawnSync,
      allowMissing: false, conflictCode: 'BACKUP_RETENTION_ACTIVE_CONTENTION', conflictStatus: 409,
      unavailableCode: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', unavailableStatus: 409
    }));
    fences.push(acquireDirectoryFence({
      root: scheduleStateDir, shared: true, fs, path, effectiveUid: () => uid, spawnSync,
      allowMissing: false, conflictCode: 'BACKUP_RETENTION_ACTIVE_CONTENTION', conflictStatus: 409,
      unavailableCode: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', unavailableStatus: 409
    }));
    return fences;
  } catch (err) {
    for (const f of fences.reverse()) { try { f.close(); } catch (_) { /* best effort */ } }
    throw err;
  }
}

async function handleRecoveryDestinationFailure({
  destErr, scopeState, anyMutated, applyId, auditStore, makeAudit, nowFn
}) {
  const code = destErr?.code?.startsWith('BACKUP_RETENTION_') ? destErr.code : 'BACKUP_RETENTION_APPLY_UNAVAILABLE';
  let mutated = anyMutated;
  if (destErr?.fileUnlinked) {
    mutated = true;
    scopeState.pending_point = null;
    scopeState.surviving_verified = destErr.survivingVerified || scopeState.surviving_verified;
    scopeState.reclaimed_bytes = destErr.reclaimedBytes || 0;
    scopeState.status = 'partial_failure';
    scopeState.failed_points.push({
      point_id: destErr.pointId || '', category: 'application_archives', source_kind: 'delivery',
      sha256: destErr.sha256 || null, manifest_sha256: null, error_code: code, mutation_uncertain: true
    });
  } else if (scopeState.status !== 'applied') {
    scopeState.pending_point = null;
    scopeState.status = 'failed';
    scopeState.failed_points.push({
      point_id: '', category: 'application_archives', source_kind: 'delivery',
      sha256: null, manifest_sha256: null, error_code: code, mutation_uncertain: true
    });
  }
  const finalRec = makeAudit(mutated ? 'partial_failure' : 'failed', code, new Date(nowFn()).toISOString());
  let auditPersisted = false;
  try { await auditStore.recordOutcome(applyId, finalRec); auditPersisted = true; }
  catch (_) { /* preserve primary failure */ }
  const outCode = mutated
    ? (code === 'BACKUP_RETENTION_DISK_FULL' ? 'BACKUP_RETENTION_DISK_FULL' : 'BACKUP_RETENTION_APPLY_PARTIAL')
    : code;
  const outStatus = outCode === 'BACKUP_RETENTION_DISK_FULL' ? 507
    : (mutated ? 503 : (destErr?.status || 503));
  const outErr = retentionError(outCode, outStatus);
  outErr.auditPersisted = auditPersisted;
  if (mutated) outErr.partialApply = Object.freeze({ ...finalRec, audit_persisted: auditPersisted });
  return outErr;
}

async function recoverArchiveQuarantine({
  destinations, destination, openDestination, apply = false,
  pins = [], activeAnchors = [],
  restoreStagingDir = null, scheduleStateDir = null,
  destinationJournal = null, inspectScheduleStatus = null,
  verifyConfigUnchanged = null,
  auditStore = null, interfaceKind = 'cli', actorId = null,
  authorityEnabled = true, installationTimezone = 'Etc/UTC',
  scrubTimeoutMs = 10 * 60 * 1000, signal = null, nowFn = Date.now,
  fs = defaultFs, path = defaultPath, crypto = defaultCrypto, effectiveUid,
  spawnSync = defaultSpawnSync,
  openApplyRootFn, acquireLockFn, readPinsFn, scrubArchiveFn,
  detectContentionFn, assertSurvivorsIntactAsyncFn
}) {
  const list = Array.isArray(destinations) ? destinations : (destination ? [destination] : []);
  if (!list.length) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  const uid = typeof effectiveUid === 'function' ? effectiveUid() : process.getuid();
  let fences = [];
  const recheckContentionFn = async () => {
    for (const f of fences) f.assertPlacement?.();
    if (typeof verifyConfigUnchanged === 'function' && !verifyConfigUnchanged()) {
      throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
    }
    const restoreAnchors = await inspectActiveRestoreAnchorsReadOnlyAsync({
      restoreStagingDir, cameraScratchDirs: [], fs, path, effectiveUid: () => uid,
      deadlineMs: nowFn() + 30000, nowFn, signal
    });
    const journalAnchors = inspectScheduleAndDeliveryAnchorsReadOnly({ destinationJournal, inspectScheduleStatus });
    const contention = typeof detectContentionFn === 'function'
      ? detectContentionFn({ categories: ['application_archives'], restoreAnchors, journalAnchors })
      : ((restoreAnchors.appFailClosedReason || restoreAnchors.appAnchors.length > 0 ||
          journalAnchors.destinationJournalUnavailable || journalAnchors.deliveryAnchors.length > 0 ||
          journalAnchors.scheduleUnavailable || journalAnchors.scheduleActiveRunUnresolved ||
          journalAnchors.scheduleAppAnchors.length > 0) ? 'active_contention' : null);
    if (contention) throw retentionError('BACKUP_RETENTION_ACTIVE_CONTENTION', 409);
    return { restoreAnchors, journalAnchors };
  };
  if (apply) {
    if (!restoreStagingDir || !scheduleStateDir) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    if (!auditStore || typeof auditStore.recordIntent !== 'function' || typeof auditStore.recordOutcome !== 'function') {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
    fences = acquireRecoveryFences({ restoreStagingDir, scheduleStateDir, fs, path, uid, spawnSync });
  }
  const applyId = apply ? crypto.randomUUID() : null;
  const startedAt = apply ? new Date(nowFn()).toISOString() : null;
  let runLock = null;
  let intentRecorded = false;
  let outcomeRecorded = false;
  let anyMutated = false;
  const results = [];
  const scopeStates = [];
  const makeAudit = (status, errorCode = null, completedAt = null) => buildRecoveryAuditRecord({
    applyId, status, errorCode, startedAt, completedAt, actorId, interfaceKind, scopeStates
  });
  const persistProgress = async () => {
    if (apply && typeof auditStore.recordProgress === 'function') {
      await auditStore.recordProgress(applyId, makeAudit('in_progress'));
    }
  };
  try {
    if (apply) {
      await recheckContentionFn();
      if (typeof auditStore.acquireRunLock === 'function') runLock = auditStore.acquireRunLock(applyId);
      await auditStore.recordIntent(makeAudit('in_progress'), {
        beforeWrite: () => { if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503); }
      });
      intentRecorded = true;
    }
    for (const dest of list) {
      const scopeState = apply ? {
        category: 'application_archives', scope_id: `dest:${dest.id || 'none'}`,
        destination_id: dest.id || null, status: 'in_progress',
        surviving_verified: 0, reclaimed_bytes: 0, preserved_shared_links: 0,
        planned_candidates: [], pending_point: null,
        deleted_points: [], preserved_points: [], failed_points: []
      } : null;
      if (scopeState) scopeStates.push(scopeState);
      try {
        const res = await recoverOneArchiveDestination({
          destination: dest, openDestination, apply, pins, activeAnchors,
          recheckContentionFn: apply ? recheckContentionFn : null,
          onPendingPoint: scopeState ? async ({ pointMeta, survivingVerified }) => {
            scopeState.surviving_verified = survivingVerified;
            scopeState.pending_point = {
              point_id: pointMeta.point_id || '', category: 'application_archives',
              source_kind: 'delivery', sha256: pointMeta.sha256 || null, manifest_sha256: null
            };
            await persistProgress();
          } : null,
          authorityEnabled, installationTimezone, scrubTimeoutMs, signal, nowFn,
          fs, path, crypto, uid, spawnSync,
          openApplyRootFn, acquireLockFn, readPinsFn, scrubArchiveFn, assertSurvivorsIntactAsyncFn
        });
        results.push(res);
        if (scopeState) {
          scopeState.pending_point = null;
          scopeState.surviving_verified = res.surviving_verified || 0;
          scopeState.reclaimed_bytes = res.reclaimed_bytes || 0;
          scopeState.status = res.state === 'recovered' ? 'applied' : 'noop';
          if (res.state === 'recovered') {
            scopeState.deleted_points.push({
              point_id: res.point_id || '', category: 'application_archives', source_kind: 'delivery',
              sha256: res.sha256 || null, manifest_sha256: null, reclaimed_bytes: res.reclaimed_bytes || 0
            });
          }
          if (res.state === 'recovered' || res.state === 'journal_only') anyMutated = true;
          await persistProgress();
        }
      } catch (destErr) {
        if (!apply) throw destErr;
        const outErr = await handleRecoveryDestinationFailure({
          destErr, scopeState, anyMutated, applyId, auditStore, makeAudit, nowFn
        });
        if (outErr.auditPersisted) outcomeRecorded = true;
        throw outErr;
      }
    }
    if (apply) {
      const finalRec = makeAudit(anyMutated ? 'applied' : 'noop', null, new Date(nowFn()).toISOString());
      try {
        await auditStore.recordOutcome(applyId, finalRec);
        outcomeRecorded = true;
      } catch (outcomeErr) {
        const outErr = outcomeErr?.code === 'BACKUP_RETENTION_DISK_FULL'
          ? retentionError('BACKUP_RETENTION_DISK_FULL', 507)
          : retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
        outErr.auditPersisted = false;
        if (anyMutated) outErr.partialApply = Object.freeze({ ...finalRec, audit_persisted: false });
        throw outErr;
      }
    }
    return Object.freeze({
      ok: true, dry_run: !apply, ...(applyId ? { apply_id: applyId, audit_persisted: true } : {}),
      destinations: Object.freeze(results)
    });
  } finally {
    for (const f of fences.reverse()) { try { f.close(); } catch (_) { /* best effort */ } }
    if (runLock) { try { runLock.close({ unlink: !intentRecorded || outcomeRecorded }); } catch (_) { /* best effort */ } }
  }
}

module.exports = Object.freeze({
  ARCHIVE_LEAF_RE,
  ARCHIVE_JOURNAL_LEAF,
  ARCHIVE_QUARANTINE_DIR_PREFIX,
  openArchiveUnlinkJournal,
  unlinkPinnedRegularFile,
  unlinkPinnedArchivePoint,
  recoverArchiveQuarantine
});
