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
const ARCHIVE_JOURNAL_TMP_LEAF = '.retention-archive-journal.json.tmp';
const ARCHIVE_QUARANTINE_DIR_PREFIX = '.retention-quarantine-';
const ARCHIVE_QUARANTINE_DIR_RE = /^\.retention-quarantine-[0-9a-f]{32}\.d$/;
const ARCHIVE_QUARANTINE_ENTRY_RE = /^[0-9a-f]{32}$/;
const SLOT_STATUSES = new Set(['live', 'quarantining', 'unlinked']);

function validDirNlink(nlink) {
  return nlink === 1n || nlink === 2n;
}

function mapIoError(error) {
  if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') {
    return retentionError('BACKUP_RETENTION_DISK_FULL', 507);
  }
  if (error?.code?.startsWith('BACKUP_RETENTION_')) return error;
  return retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
}

function publishJournalAtomicSync({ fs, session, rootDev, uid, record }) {
  session.assertPlacement();
  const rootDir = `/proc/self/fd/${session.fd}`;
  const tmpPath = `${rootDir}/${ARCHIVE_JOURNAL_TMP_LEAF}`;
  const finalPath = `${rootDir}/${ARCHIVE_JOURNAL_LEAF}`;
  const payload = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
    fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  let tfd;
  let created = false;
  let renamed = false;
  try {
    tfd = fs.openSync(tmpPath, flags, 0o600);
    created = true;
    let off = 0;
    while (off < payload.length) {
      const n = fs.writeSync(tfd, payload, off, payload.length - off, off);
      if (!Number.isInteger(n) || n <= 0) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      off += n;
    }
    fs.fsyncSync(tfd);
    const st = fs.fstatSync(tfd, { bigint: true });
    if (!privateStat(st, uid) || st.dev !== rootDev || Number(st.nlink) !== 1 || Number(st.size) !== payload.length) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    const closing = tfd;
    tfd = undefined;
    fs.closeSync(closing);
    session.assertPlacement();
    fs.renameSync(tmpPath, finalPath);
    renamed = true;
    fs.fsyncSync(session.fd);
  } catch (error) {
    if (tfd !== undefined) { try { fs.closeSync(tfd); } catch (_) { /* failing */ } }
    if (created && !renamed) { try { fs.unlinkSync(tmpPath); } catch (_) { /* best effort */ } }
    if (error?.code === 'EEXIST') throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    throw mapIoError(error);
  }
}

function assertQuarantineDirState({ fs, qFd, qDirIno, rootDev, uid, expectedEntries = null }) {
  const st = fs.fstatSync(qFd, { bigint: true });
  if (!st.isDirectory() || Number(st.uid) !== uid || (Number(st.mode) & 0o7777) !== 0o700 ||
      st.dev !== rootDev || (qDirIno !== null && st.ino !== qDirIno) || !validDirNlink(st.nlink)) {
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  if (expectedEntries !== null) {
    const actual = fs.readdirSync(`/proc/self/fd/${qFd}`).sort();
    const expected = [...expectedEntries].sort();
    if (actual.length !== expected.length || actual.some((v, i) => v !== expected[i])) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
  }
  return st;
}

function slotIdentity(leaf, stat) {
  return {
    leaf,
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: Number(stat.size),
    mtime_ns: String(stat.mtimeNs),
    status: 'live',
    quarantine_entry: null
  };
}

function openArchiveUnlinkJournal({
  fs = defaultFs, crypto = defaultCrypto, session, rootDev, uid,
  applyId = null, spawnSync = defaultSpawnSync
}) {
  session.assertPlacement();
  const rootDir = `/proc/self/fd/${session.fd}`;
  const journalPath = `${rootDir}/${ARCHIVE_JOURNAL_LEAF}`;
  const tmpPath = `${rootDir}/${ARCHIVE_JOURNAL_TMP_LEAF}`;
  const existingNames = fs.readdirSync(rootDir);
  if (existingNames.includes(ARCHIVE_JOURNAL_LEAF) || existingNames.includes(ARCHIVE_JOURNAL_TMP_LEAF) ||
      existingNames.some(n => n.startsWith(ARCHIVE_QUARANTINE_DIR_PREFIX))) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const qDirLeaf = `${ARCHIVE_QUARANTINE_DIR_PREFIX}${crypto.randomBytes(16).toString('hex')}.d`;
  const qDirPath = `${rootDir}/${qDirLeaf}`;
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  let qFd;
  let qDirCreated = false;
  let qDirIno = null;
  try {
    fs.mkdirSync(qDirPath, { mode: 0o700 });
    qDirCreated = true;
    fs.fsyncSync(session.fd);
    qFd = fs.openSync(qDirPath, dirFlags);
    const qSt = assertQuarantineDirState({ fs, qFd, qDirIno: null, rootDev, uid, expectedEntries: [] });
    qDirIno = qSt.ino;
    acquireFdFlock({
      fd: qFd, shared: false, spawnSync,
      conflictCode: 'BACKUP_RETENTION_LOCK_HELD', conflictStatus: 409,
      unavailableCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', unavailableStatus: 503
    });
    publishJournalAtomicSync({
      fs, session, rootDev, uid,
      record: {
        version: 1, state: 'idle', apply_id: applyId,
        quarantine_dir: qDirLeaf, quarantine_dir_ino: String(qDirIno)
      }
    });
  } catch (error) {
    if (qFd !== undefined) { try { fs.closeSync(qFd); } catch (_) { /* failing */ } }
    if (qDirCreated) { try { fs.rmdirSync(qDirPath); fs.fsyncSync(session.fd); } catch (_) { /* failing */ } }
    if (error?.code === 'EEXIST') throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    throw mapIoError(error);
  }

  let closed = false;
  let activePointRecord = null;
  const writeState = record => {
    if (closed) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    publishJournalAtomicSync({ fs, session, rootDev, uid, record });
  };

  return {
    qFd, qDirLeaf, qDirIno,
    beginPoint({ point, archivePrefix, receiptLeaf, receiptStat, archiveLeaf, archiveStat }) {
      assertQuarantineDirState({ fs, qFd, qDirIno, rootDev, uid, expectedEntries: [] });
      activePointRecord = {
        version: 1, state: 'retiring_point', apply_id: applyId,
        quarantine_dir: qDirLeaf, quarantine_dir_ino: String(qDirIno),
        point_id: point?.point_id || null,
        archive_prefix: archivePrefix,
        sha256: point?.sha256 || null,
        source_job_id: point?.source_job_id || null,
        cycle_id: point?.cycle_id || null,
        timestamp_ms: Number.isSafeInteger(point?.timestamp_ms) ? point.timestamp_ms : null,
        receipt: slotIdentity(receiptLeaf, receiptStat),
        archive: slotIdentity(archiveLeaf, archiveStat)
      };
      writeState(activePointRecord);
    },
    markSlotQuarantining(slot, qEntryLeaf) {
      if (!activePointRecord || !activePointRecord[slot]) {
        throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      }
      assertQuarantineDirState({ fs, qFd, qDirIno, rootDev, uid, expectedEntries: [] });
      activePointRecord = {
        ...activePointRecord,
        [slot]: { ...activePointRecord[slot], status: 'quarantining', quarantine_entry: qEntryLeaf }
      };
      writeState(activePointRecord);
    },
    markSlotUnlinked(slot) {
      if (!activePointRecord || !activePointRecord[slot]) return;
      activePointRecord = {
        ...activePointRecord,
        [slot]: { ...activePointRecord[slot], status: 'unlinked', quarantine_entry: null }
      };
      writeState(activePointRecord);
    },
    clearPoint() {
      if (closed) return;
      activePointRecord = null;
      writeState({
        version: 1, state: 'idle', apply_id: applyId,
        quarantine_dir: qDirLeaf, quarantine_dir_ino: String(qDirIno)
      });
    },
    close({ unlink = true, strict = false } = {}) {
      if (closed) return;
      closed = true;
      try { fs.closeSync(qFd); } catch (_) { /* best effort */ }
      if (!unlink) return;
      let cleanupError = null;
      try {
        try { fs.rmdirSync(qDirPath); }
        catch (err) { if (err?.code !== 'ENOENT') throw err; }
        let qStillExists = false;
        try { fs.lstatSync(qDirPath, { bigint: true }); qStillExists = true; }
        catch (err) { if (err?.code !== 'ENOENT') throw err; }
        if (qStillExists) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
        try { fs.unlinkSync(journalPath); }
        catch (err) { if (err?.code !== 'ENOENT') throw err; }
        try { fs.unlinkSync(tmpPath); }
        catch (err) { if (err?.code !== 'ENOENT') throw err; }
        fs.fsyncSync(session.fd);
      } catch (err) {
        cleanupError = mapIoError(err);
      }
      if (cleanupError && strict) throw cleanupError;
    }
  };
}

function reconcileAfterRenameFailure({ fs, session, leaf, qTarget, st }) {
  let qPresent = false;
  let targetIntact = false;
  try {
    fs.lstatSync(qTarget, { bigint: true });
    qPresent = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') qPresent = true;
  }
  try {
    const tLst = fs.lstatSync(`/proc/self/fd/${session.fd}/${leaf}`, { bigint: true });
    targetIntact = sameStat(tLst, st);
  } catch (_) {
    targetIntact = false;
  }
  return qPresent || !targetIntact;
}

function executeQuarantinedUnlink({
  fs, session, rootDev, leaf, slot, qEntryLeaf, fd, st, uid, activeJournal, spawnSync, renameNoReplaceFn
}) {
  const qTarget = `/proc/self/fd/${activeJournal.qFd}/${qEntryLeaf}`;
  const state = { quarantined: false, unlinked: false, unlinkedBytes: 0, mutationUncertain: false };
  try {
    try {
      renameNoReplaceFn({
        srcDirFd: session.fd, srcLeaf: leaf,
        dstDirFd: activeJournal.qFd, dstLeaf: qEntryLeaf, spawnSync
      });
    } catch (rnErr) {
      if (rnErr?.code === 'EEXIST') {
        const moved = reconcileAfterRenameFailure({ fs, session, leaf, qTarget, st });
        if (moved) { state.quarantined = true; state.mutationUncertain = true; }
        const err = retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
        err._quarantineState = state;
        throw err;
      }
      if (reconcileAfterRenameFailure({ fs, session, leaf, qTarget, st })) {
        state.quarantined = true;
        state.mutationUncertain = true;
      }
      rnErr._quarantineState = state;
      throw rnErr;
    }
    state.quarantined = true;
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
      state.mutationUncertain = true;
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
            state.mutationUncertain = true;
          }
        }
      } catch (_) {
        state.quarantined = true;
        state.mutationUncertain = true;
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
    if (slot) activeJournal.markSlotUnlinked(slot);
    return state;
  } catch (error) {
    if (!error._quarantineState) error._quarantineState = state;
    throw error;
  }
}

function statPinnedRegularFile({ fs, session, rootDev, leaf, expectedStat, uid }) {
  if (!ARCHIVE_LEAF_RE.test(leaf)) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  session.assertPlacement();
  const target = `/proc/self/fd/${session.fd}/${leaf}`;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  let fd;
  try {
    fd = fs.openSync(target, flags);
  } catch (error) {
    throw mapIoError(error);
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    const lst = fs.lstatSync(target, { bigint: true });
    if (!privateStat(st, uid) || st.dev !== rootDev || Number(st.nlink) !== 1 ||
        !sameStat(st, lst) || (expectedStat && !sameStat(st, expectedStat))) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    return { fd, st };
  } catch (error) {
    try { fs.closeSync(fd); } catch (_) { /* failing */ }
    throw error?.code?.startsWith('BACKUP_RETENTION_') ? error : mapIoError(error);
  }
}

function unlinkPinnedRegularFile({
  fs, crypto = defaultCrypto, session, rootDev, leaf, slot = null, expectedStat, uid,
  journal, spawnSync = defaultSpawnSync, renameNoReplaceFn = renameAt2NoReplaceSync
}) {
  const opened = statPinnedRegularFile({ fs, session, rootDev, leaf, expectedStat, uid });
  let state = { unlinked: false, quarantined: false, unlinkedBytes: 0, mutationUncertain: false };
  let caught = null;
  try {
    session.assertPlacement();
    const qEntryLeaf = crypto.randomBytes(16).toString('hex');
    try {
      if (slot) journal.markSlotQuarantining(slot, qEntryLeaf);
      state = executeQuarantinedUnlink({
        fs, session, rootDev, leaf, slot, qEntryLeaf, fd: opened.fd, st: opened.st,
        uid, activeJournal: journal, spawnSync, renameNoReplaceFn
      });
    } catch (error) {
      if (error?._quarantineState) state = error._quarantineState;
      throw mapIoError(error);
    }
  } catch (error) {
    caught = error;
  } finally {
    try { fs.closeSync(opened.fd); }
    catch (_) {
      if (!caught) caught = retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
  }
  if (caught) {
    if (state.unlinked) {
      caught.fileUnlinked = true;
      caught.reclaimedBytes = state.unlinkedBytes;
    }
    if (state.quarantined || state.mutationUncertain) {
      caught.fileQuarantined = Boolean(state.quarantined);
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
  let keepJournal = false;
  let anyQuarantined = false;
  let mutationUncertain = false;
  let pairCompleted = false;
  try {
    const recCheck = statPinnedRegularFile({ fs, session, rootDev, leaf: receiptLeaf, expectedStat: point.receipt_stat || null, uid });
    let archCheck;
    try {
      archCheck = statPinnedRegularFile({ fs, session, rootDev, leaf: archiveLeaf, expectedStat: point.archive_stat || null, uid });
    } finally {
      try { fs.closeSync(recCheck.fd); } catch (_) { /* best effort */ }
    }
    try { fs.closeSync(archCheck.fd); } catch (_) { /* best effort */ }

    const activeJournal = journal || (ownedJournal = openArchiveUnlinkJournal({
      fs, crypto, session, rootDev, uid, spawnSync
    }));
    activeJournal.beginPoint({
      point, archivePrefix: prefix,
      receiptLeaf, receiptStat: recCheck.st,
      archiveLeaf, archiveStat: archCheck.st
    });
    reclaimedBytes += unlinkPinnedRegularFile({
      fs, crypto, session, rootDev, leaf: receiptLeaf, slot: 'receipt',
      expectedStat: recCheck.st, uid, journal: activeJournal, spawnSync, renameNoReplaceFn
    });
    receiptUnlinked = true;
    reclaimedBytes += unlinkPinnedRegularFile({
      fs, crypto, session, rootDev, leaf: archiveLeaf, slot: 'archive',
      expectedStat: archCheck.st, uid, journal: activeJournal, spawnSync, renameNoReplaceFn
    });
    archiveUnlinked = true;
    try { fs.fsyncSync(session.fd); }
    catch (error) { throw mapIoError(error); }
    activeJournal.clearPoint();
    session.assertPlacement();
    pairCompleted = true;
    if (ownedJournal) {
      const closing = ownedJournal;
      ownedJournal = null;
      closing.close({ unlink: true, strict: true });
    }
    return Object.freeze({ deleted: true, reclaimed_bytes: reclaimedBytes });
  } catch (error) {
    if (error?.fileQuarantined) anyQuarantined = true;
    if (error?.mutationUncertain) mutationUncertain = true;
    if (error?.fileUnlinked) {
      reclaimedBytes += error.reclaimedBytes || 0;
      if (!receiptUnlinked) receiptUnlinked = true;
      else archiveUnlinked = true;
    }
    const incompletePair = (receiptUnlinked && !archiveUnlinked) || anyQuarantined || mutationUncertain;
    if (incompletePair) keepJournal = true;
    if (receiptUnlinked || archiveUnlinked || anyQuarantined || mutationUncertain) {
      try { fs.fsyncSync(session.fd); } catch (_) { /* preserve primary error */ }
      error.partialUnlink = true;
      error.reclaimedBytes = reclaimedBytes;
      error.receiptUnlinked = receiptUnlinked;
      error.archiveUnlinked = archiveUnlinked;
      if (anyQuarantined) error.fileQuarantined = true;
      if (anyQuarantined || mutationUncertain) error.mutationUncertain = true;
    }
    if (pairCompleted) keepJournal = true;
    throw error;
  } finally {
    if (ownedJournal) ownedJournal.close({ unlink: !keepJournal, strict: false });
  }
}

function validateSlotSchema(slot) {
  return Boolean(
    slot && typeof slot === 'object' && !Array.isArray(slot) &&
    typeof slot.leaf === 'string' && ARCHIVE_LEAF_RE.test(slot.leaf) &&
    typeof slot.dev === 'string' && /^\d+$/.test(slot.dev) &&
    typeof slot.ino === 'string' && /^\d+$/.test(slot.ino) &&
    Number.isSafeInteger(slot.size) && slot.size >= 0 &&
    typeof slot.mtime_ns === 'string' && /^\d+$/.test(slot.mtime_ns) &&
    SLOT_STATUSES.has(slot.status) &&
    (slot.quarantine_entry === null ||
      (typeof slot.quarantine_entry === 'string' && ARCHIVE_QUARANTINE_ENTRY_RE.test(slot.quarantine_entry)))
  );
}

function statMatchesSlot(st, slot, rootDev, uid) {
  return privateStat(st, uid) && st.dev === rootDev && Number(st.nlink) === 1 &&
    String(st.dev) === slot.dev && String(st.ino) === slot.ino &&
    Number(st.size) === slot.size && String(st.mtimeNs) === slot.mtime_ns;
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

function openLockedQuarantineDir({ fs, qDirPath, qDirInoBig, rootDev, uid, spawnSync }) {
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  const qFd = fs.openSync(qDirPath, dirFlags);
  try {
    const qSt = assertQuarantineDirState({ fs, qFd, qDirIno: qDirInoBig, rootDev, uid });
    acquireFdFlock({
      fd: qFd, shared: false, spawnSync,
      conflictCode: 'BACKUP_RETENTION_LOCK_HELD', conflictStatus: 409,
      unavailableCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', unavailableStatus: 503
    });
    const qEntries = fs.readdirSync(`/proc/self/fd/${qFd}`);
    return { qFd, qIno: qSt.ino, qEntries };
  } catch (err) {
    try { fs.closeSync(qFd); } catch (_) { /* best effort */ }
    throw err;
  }
}

function loadAndOpenQuarantineJournal({ fs, session, uid, spawnSync }) {
  const rootDir = `/proc/self/fd/${session.fd}`;
  const names = fs.readdirSync(rootDir);
  const hasJournal = names.includes(ARCHIVE_JOURNAL_LEAF);
  const hasTmp = names.includes(ARCHIVE_JOURNAL_TMP_LEAF);
  const qDirs = names.filter(n => n.startsWith(ARCHIVE_QUARANTINE_DIR_PREFIX));
  if (!hasJournal) {
    if (!hasTmp && qDirs.length === 0) return { clean: true };
    if (qDirs.length > 1) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    let qFd;
    let qDirPath = null;
    if (qDirs.length === 1) {
      if (!ARCHIVE_QUARANTINE_DIR_RE.test(qDirs[0])) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
      qDirPath = `${rootDir}/${qDirs[0]}`;
      const opened = openLockedQuarantineDir({ fs, qDirPath, qDirInoBig: null, rootDev: session.dev, uid, spawnSync });
      qFd = opened.qFd;
      if (opened.qEntries.length > 0) {
        try { fs.closeSync(qFd); } catch (_) { /* best effort */ }
        throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
      }
    }
    return { clean: false, preparedOnly: true, rootDir, hasTmp, hasQDir: qDirs.length === 1, qDirPath, qFd };
  }
  let journalDoc;
  try {
    journalDoc = runSync(readJsonGen({ fs, file: `${rootDir}/${ARCHIVE_JOURNAL_LEAF}`, uid })).value;
  } catch (_) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  if (!journalDoc || typeof journalDoc !== 'object' || Array.isArray(journalDoc) ||
      journalDoc.version !== 1 || !['idle', 'retiring_point'].includes(journalDoc.state) ||
      typeof journalDoc.quarantine_dir !== 'string' || !ARCHIVE_QUARANTINE_DIR_RE.test(journalDoc.quarantine_dir) ||
      typeof journalDoc.quarantine_dir_ino !== 'string' || !/^\d+$/.test(journalDoc.quarantine_dir_ino) ||
      qDirs.some(d => d !== journalDoc.quarantine_dir)) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  if (journalDoc.state === 'retiring_point' &&
      (!validateSlotSchema(journalDoc.receipt) || !validateSlotSchema(journalDoc.archive))) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const qDirPath = `${rootDir}/${journalDoc.quarantine_dir}`;
  const hasQDir = qDirs.includes(journalDoc.quarantine_dir);
  let qFd;
  let qEntries = [];
  const qDirInoBig = BigInt(journalDoc.quarantine_dir_ino);
  if (hasQDir) {
    const opened = openLockedQuarantineDir({ fs, qDirPath, qDirInoBig, rootDev: session.dev, uid, spawnSync });
    qFd = opened.qFd;
    qEntries = opened.qEntries;
  }
  return { clean: false, preparedOnly: false, rootDir, hasTmp, journalDoc, qDirPath, hasQDir, qFd, qEntries, qDirInoBig };
}

function unlinkStaleTmpIfPresent({ fs, rootDir, hasTmp, rootDev, uid }) {
  if (!hasTmp) return;
  const tmpPath = `${rootDir}/${ARCHIVE_JOURNAL_TMP_LEAF}`;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  let tfd;
  try {
    tfd = fs.openSync(tmpPath, flags);
    const st = fs.fstatSync(tfd, { bigint: true });
    const lst = fs.lstatSync(tmpPath, { bigint: true });
    if (!privateStat(st, uid) || st.dev !== rootDev || Number(st.nlink) !== 1 || !sameStat(st, lst)) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    fs.unlinkSync(tmpPath);
  } finally {
    if (tfd !== undefined) { try { fs.closeSync(tfd); } catch (_) { /* best effort */ } }
  }
}

function inspectRetiringPointOnDisk({ fs, rootDir, qFd, qEntries, journalDoc, rootDev, uid }) {
  const names = new Set(fs.readdirSync(rootDir));
  const inspectSlot = slot => {
    const livePresent = names.has(slot.leaf);
    const qName = slot.quarantine_entry;
    const qPresent = Boolean(qName && qEntries.includes(qName));
    if (livePresent && qPresent) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
    if (livePresent) {
      const p = `${rootDir}/${slot.leaf}`;
      const fd = fs.openSync(p, flags);
      try {
        const st = fs.fstatSync(fd, { bigint: true });
        const lst = fs.lstatSync(p, { bigint: true });
        if (!statMatchesSlot(st, slot, rootDev, uid) || !sameStat(st, lst)) {
          throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
        }
        return { location: 'live', leaf: slot.leaf, size: Number(st.size), stat: st, qEntry: null };
      } finally { fs.closeSync(fd); }
    }
    if (qPresent) {
      const p = `/proc/self/fd/${qFd}/${qName}`;
      const fd = fs.openSync(p, flags);
      try {
        const st = fs.fstatSync(fd, { bigint: true });
        const lst = fs.lstatSync(p, { bigint: true });
        if (!statMatchesSlot(st, slot, rootDev, uid) || !sameStat(st, lst)) {
          throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
        }
        return { location: 'quarantined', leaf: slot.leaf, size: Number(st.size), stat: st, qEntry: qName };
      } finally { fs.closeSync(fd); }
    }
    return { location: 'absent', leaf: slot.leaf, size: 0, stat: null, qEntry: null };
  };
  const receiptState = inspectSlot(journalDoc.receipt);
  const archiveState = inspectSlot(journalDoc.archive);
  const expectedQ = [receiptState.qEntry, archiveState.qEntry].filter(Boolean);
  if (qEntries.length !== expectedQ.length || expectedQ.some(e => !qEntries.includes(e))) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  return { receiptState, archiveState };
}

async function verifySurvivorsForQuarantineRecovery({
  destination, session, uid, journalDoc, receiptState, scrubArchiveFn,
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
  const allowedUnverified = new Set([ARCHIVE_JOURNAL_LEAF, ARCHIVE_JOURNAL_TMP_LEAF, journalDoc.quarantine_dir]);
  const receiptAbsentFromRoot = receiptState.location !== 'live';
  const unexpectedUnverified = (scope.unverified_entries || []).filter(e => {
    if (allowedUnverified.has(e.leaf)) return false;
    if (receiptAbsentFromRoot && journalDoc.point_id &&
        e.id === journalDoc.point_id && e.reason === 'corrupt_artifact') return false;
    return true;
  });
  if (scope.fail_closed_reason || unexpectedUnverified.length > 0) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const survivors = (scope.points || []).filter(p => p.point_id !== journalDoc.point_id);
  if (!survivors.length) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  const newestTs = Math.max(...survivors.map(p => p.timestamp_ms));
  if (Number.isSafeInteger(journalDoc.timestamp_ms) && journalDoc.timestamp_ms >= newestTs) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const verifiedSurvivors = [];
  for (const survivor of survivors) {
    verifiedSurvivors.push(await scrubArchiveFn({
      session, rootDev: session.dev, point: survivor,
      expectedDestinationId: destination.id, enforceDestinationId: true,
      uid, fs, crypto, signal, deadlineMs, nowFn, authorityEnabled, installationTimezone
    }));
  }
  return { count: survivors.length, verifiedSurvivors };
}

function unlinkQuarantinedSlotSync({
  fs, session, qFd, qDirInoBig, qEntry, slot, uid, syncPreUnlinkGuard, stateRef
}) {
  const qTarget = `/proc/self/fd/${qFd}/${qEntry}`;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  const entryFd = fs.openSync(qTarget, flags);
  try {
    syncPreUnlinkGuard();
    assertQuarantineDirState({ fs, qFd, qDirIno: qDirInoBig, rootDev: session.dev, uid, expectedEntries: [qEntry] });
    const fSt = fs.fstatSync(entryFd, { bigint: true });
    const lSt = fs.lstatSync(qTarget, { bigint: true });
    if (!statMatchesSlot(fSt, slot, session.dev, uid) || !sameStat(fSt, lSt)) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    try {
      fs.unlinkSync(qTarget);
      stateRef.anyFileUnlinked = true;
      stateRef.reclaimedBytes += Number(fSt.size);
      stateRef.recoveredFiles.push(slot.leaf);
    } catch (unlinkErr) {
      try {
        if (fs.fstatSync(entryFd, { bigint: true }).nlink === 0n) {
          stateRef.anyFileUnlinked = true;
          stateRef.reclaimedBytes += Number(fSt.size);
          stateRef.recoveredFiles.push(slot.leaf);
        }
      } catch (_) { /* preserve primary error */ }
      throw unlinkErr;
    }
    if (fs.fstatSync(entryFd, { bigint: true }).nlink !== 0n) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
  } finally {
    try { fs.closeSync(entryFd); } catch (_) { /* best effort */ }
  }
}

async function executePairRecoveryApply({
  destination, session, uid, journalDoc, receiptState, archiveState, pointMeta,
  pins, activeAnchors, initialContention, recheckContentionFn, syncGuardFn, onPendingPoint,
  qFdRef, qDirInoBig, qDirPath, hasQDir, rootDir, hasTmp,
  scrubArchiveFn, assertSurvivorsIntactAsyncFn, readPinsFn,
  authorityEnabled, installationTimezone, scrubTimeoutMs,
  fs, crypto, signal, nowFn, spawnSync, renameNoReplaceFn, stateRef
}) {
  const verified = await verifySurvivorsForQuarantineRecovery({
    destination, session, uid, journalDoc, receiptState, scrubArchiveFn,
    authorityEnabled, installationTimezone, fs, crypto, signal,
    deadlineMs: nowFn() + scrubTimeoutMs, nowFn
  });
  stateRef.survivingVerified = verified.count;
  let latestContention = initialContention;
  const syncPreUnlinkGuard = () => {
    if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    syncGuardFn?.();
    session.assertPlacement();
    const syncProtected = buildProtectedSet({
      filePins: readPinsFn({ session, uid, fs }), pins, activeAnchors,
      restoreAnchors: latestContention.restoreAnchors,
      journalAnchors: latestContention.journalAnchors,
      destinationId: destination.id
    });
    if (matchesSet(pointMeta, syncProtected)) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
  };
  const asyncRecheck = async () => {
    if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    latestContention = recheckContentionFn ? await recheckContentionFn() : initialContention;
    if (typeof assertSurvivorsIntactAsyncFn === 'function') {
      await assertSurvivorsIntactAsyncFn({
        session, rootDev: session.dev, survivors: verified.verifiedSurvivors,
        uid, fs, signal, deadlineMs: nowFn() + 30000, nowFn
      });
    }
    syncPreUnlinkGuard();
  };
  await asyncRecheck();
  if (typeof onPendingPoint === 'function') {
    await onPendingPoint({ pointMeta, survivingVerified: stateRef.survivingVerified });
    await asyncRecheck();
  }
  unlinkStaleTmpIfPresent({ fs, rootDir, hasTmp, rootDev: session.dev, uid });
  let curJournal = { ...journalDoc };
  if (receiptState.location === 'quarantined') {
    unlinkQuarantinedSlotSync({
      fs, session, qFd: qFdRef.fd, qDirInoBig, qEntry: receiptState.qEntry,
      slot: curJournal.receipt, uid, syncPreUnlinkGuard, stateRef
    });
    curJournal = { ...curJournal, receipt: { ...curJournal.receipt, status: 'unlinked', quarantine_entry: null } };
    publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: curJournal });
  }
  if (archiveState.location === 'quarantined') {
    await asyncRecheck();
    unlinkQuarantinedSlotSync({
      fs, session, qFd: qFdRef.fd, qDirInoBig, qEntry: archiveState.qEntry,
      slot: curJournal.archive, uid, syncPreUnlinkGuard, stateRef
    });
    curJournal = { ...curJournal, archive: { ...curJournal.archive, status: 'unlinked', quarantine_entry: null } };
    publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: curJournal });
  } else if (archiveState.location === 'live') {
    await asyncRecheck();
    if (qFdRef.fd === undefined) {
      const qName = curJournal.quarantine_dir;
      fs.mkdirSync(`${rootDir}/${qName}`, { mode: 0o700 });
      fs.fsyncSync(session.fd);
      const opened = openLockedQuarantineDir({ fs, qDirPath, qDirInoBig: null, rootDev: session.dev, uid, spawnSync });
      qFdRef.fd = opened.qFd;
      curJournal = { ...curJournal, quarantine_dir_ino: String(opened.qIno) };
      publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: curJournal });
      hasQDir = true;
    }
    const qIno = BigInt(curJournal.quarantine_dir_ino);
    const qEntryLeaf = crypto.randomBytes(16).toString('hex');
    curJournal = { ...curJournal, archive: { ...curJournal.archive, status: 'quarantining', quarantine_entry: qEntryLeaf } };
    publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: curJournal });
    syncPreUnlinkGuard();
    renameNoReplaceFn({
      srcDirFd: session.fd, srcLeaf: curJournal.archive.leaf,
      dstDirFd: qFdRef.fd, dstLeaf: qEntryLeaf, spawnSync
    });
    unlinkQuarantinedSlotSync({
      fs, session, qFd: qFdRef.fd, qDirInoBig: qIno, qEntry: qEntryLeaf,
      slot: curJournal.archive, uid, syncPreUnlinkGuard, stateRef
    });
    curJournal = { ...curJournal, archive: { ...curJournal.archive, status: 'unlinked', quarantine_entry: null } };
    publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: curJournal });
  }
  if (qFdRef.fd !== undefined) { fs.closeSync(qFdRef.fd); qFdRef.fd = undefined; }
  if (hasQDir) fs.rmdirSync(qDirPath);
  fs.unlinkSync(`${rootDir}/${ARCHIVE_JOURNAL_LEAF}`);
  fs.fsyncSync(session.fd);
}

async function recoverOneArchiveDestination({
  destination, openDestination, apply, pins = [], activeAnchors = [],
  recheckContentionFn = null, syncGuardFn = null, onPendingPoint = null,
  authorityEnabled = true, installationTimezone = 'Etc/UTC',
  scrubTimeoutMs = 10 * 60 * 1000, signal = null, nowFn = Date.now,
  fs = defaultFs, path = defaultPath, crypto = defaultCrypto, uid,
  spawnSync = defaultSpawnSync, renameNoReplaceFn = renameAt2NoReplaceSync,
  openApplyRootFn, acquireLockFn, readPinsFn, scrubArchiveFn, assertSurvivorsIntactAsyncFn
}) {
  if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  const session = openApplyRootFn({ destination, openDestination, fs, path, effectiveUid: () => uid });
  const qFdRef = { fd: undefined };
  const stateRef = { anyFileUnlinked: false, reclaimedBytes: 0, survivingVerified: 0, recoveredFiles: [] };
  let pointMeta = null;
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
    const { rootDir, hasTmp, qDirPath, hasQDir } = loaded;
    if (loaded.preparedOnly || loaded.journalDoc.state === 'idle') {
      if (!loaded.preparedOnly && loaded.qEntries.length > 0) {
        throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
      }
      if (apply) {
        if (qFdRef.fd !== undefined) { fs.closeSync(qFdRef.fd); qFdRef.fd = undefined; }
        if (hasQDir) fs.rmdirSync(qDirPath);
        unlinkStaleTmpIfPresent({ fs, rootDir, hasTmp, rootDev: session.dev, uid });
        if (!loaded.preparedOnly) fs.unlinkSync(`${rootDir}/${ARCHIVE_JOURNAL_LEAF}`);
        fs.fsyncSync(session.fd);
      }
      return {
        ok: true, dry_run: !apply, destination_id: destination.id || null,
        state: 'journal_only', surviving_verified: 0, recovered_files: [], reclaimed_bytes: 0
      };
    }
    const { journalDoc, qEntries, qDirInoBig } = loaded;
    const { receiptState, archiveState } = inspectRetiringPointOnDisk({
      fs, rootDir, qFd: qFdRef.fd, qEntries, journalDoc, rootDev: session.dev, uid
    });
    if ((receiptState.location === 'live' && archiveState.location === 'live') ||
        (receiptState.location === 'absent' && archiveState.location === 'absent')) {
      if (apply) {
        if (qFdRef.fd !== undefined) { fs.closeSync(qFdRef.fd); qFdRef.fd = undefined; }
        if (hasQDir) fs.rmdirSync(qDirPath);
        unlinkStaleTmpIfPresent({ fs, rootDir, hasTmp, rootDev: session.dev, uid });
        fs.unlinkSync(`${rootDir}/${ARCHIVE_JOURNAL_LEAF}`);
        fs.fsyncSync(session.fd);
      }
      return {
        ok: true, dry_run: !apply, destination_id: destination.id || null,
        state: 'journal_only', surviving_verified: 0, recovered_files: [], reclaimed_bytes: 0
      };
    }
    if (receiptState.location === 'live') {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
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
    const pendingLeaves = [
      ...(receiptState.location !== 'absent' ? [receiptState.leaf] : []),
      ...(archiveState.location !== 'absent' ? [archiveState.leaf] : [])
    ];
    if (apply) {
      await executePairRecoveryApply({
        destination, session, uid, journalDoc, receiptState, archiveState, pointMeta,
        pins, activeAnchors, initialContention, recheckContentionFn, syncGuardFn, onPendingPoint,
        qFdRef, qDirInoBig, qDirPath, hasQDir, rootDir, hasTmp,
        scrubArchiveFn, assertSurvivorsIntactAsyncFn, readPinsFn,
        authorityEnabled, installationTimezone, scrubTimeoutMs,
        fs, crypto, signal, nowFn, spawnSync, renameNoReplaceFn, stateRef
      });
    }
    return {
      ok: true, dry_run: !apply, destination_id: destination.id || null,
      state: apply ? 'recovered' : 'quarantined',
      point_id: pointMeta.point_id, sha256: pointMeta.sha256,
      surviving_verified: stateRef.survivingVerified,
      recovered_files: apply ? stateRef.recoveredFiles : [],
      quarantined_files: apply ? [] : pendingLeaves,
      reclaimed_bytes: apply ? stateRef.reclaimedBytes : 0
    };
  } catch (error) {
    const out = stateRef.anyFileUnlinked ? mapIoError(error)
      : (error?.code?.startsWith('BACKUP_RETENTION_') ? error : retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409));
    if (stateRef.anyFileUnlinked) {
      out.fileUnlinked = true;
      out.reclaimedBytes = stateRef.reclaimedBytes;
      out.pointId = pointMeta?.point_id || null;
      out.sha256 = pointMeta?.sha256 || null;
      out.survivingVerified = stateRef.survivingVerified;
    }
    throw out;
  } finally {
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
  spawnSync = defaultSpawnSync, renameNoReplaceFn = renameAt2NoReplaceSync,
  openApplyRootFn, acquireLockFn, readPinsFn, scrubArchiveFn,
  detectContentionFn, assertSurvivorsIntactAsyncFn
}) {
  const list = Array.isArray(destinations) ? destinations : (destination ? [destination] : []);
  if (!list.length) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  const uid = typeof effectiveUid === 'function' ? effectiveUid() : process.getuid();
  let fences = [];
  const syncGuardFn = () => {
    for (const f of fences) f.assertPlacement?.();
    if (typeof verifyConfigUnchanged === 'function' && !verifyConfigUnchanged()) {
      throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
    }
  };
  const recheckContentionFn = async () => {
    syncGuardFn();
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
    if (!restoreStagingDir || !scheduleStateDir) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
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
          syncGuardFn: apply ? syncGuardFn : null,
          onPendingPoint: scopeState ? async ({ pointMeta, survivingVerified }) => {
            scopeState.surviving_verified = survivingVerified;
            scopeState.pending_point = {
              point_id: pointMeta.point_id || '', category: 'application_archives',
              source_kind: 'delivery', sha256: pointMeta.sha256 || null, manifest_sha256: null
            };
            await persistProgress();
          } : null,
          authorityEnabled, installationTimezone, scrubTimeoutMs, signal, nowFn,
          fs, path, crypto, uid, spawnSync, renameNoReplaceFn,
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
  ARCHIVE_JOURNAL_TMP_LEAF,
  ARCHIVE_QUARANTINE_DIR_PREFIX,
  openArchiveUnlinkJournal,
  unlinkPinnedRegularFile,
  unlinkPinnedArchivePoint,
  recoverArchiveQuarantine
});
