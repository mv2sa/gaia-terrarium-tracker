'use strict';

const defaultFs = require('node:fs');
const defaultCrypto = require('node:crypto');
const { spawn: defaultSpawn, spawnSync: defaultSpawnSync } = require('node:child_process');
const { retentionError } = require('./backup-retention-preview');
const { validUuid, validSha256 } = require('./backup-destination-contract');
const { sameStat, privateStat } = require('./backup-retention-inventory');
const {
  acquireFdFlock,
  acquireFdFlockAsync,
  renameAt2NoReplaceSync,
  renameAt2NoReplaceAsync
} = require('./backup-retention-fences');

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
    leaf, dev: String(stat.dev), ino: String(stat.ino),
    size: Number(stat.size), mtime_ns: String(stat.mtimeNs),
    status: 'live', quarantine_entry: null
  };
}

function validateSlotSchema(slot, expectedLeaf = null) {
  if (!slot || typeof slot !== 'object' || Array.isArray(slot)) return false;
  if (typeof slot.leaf !== 'string' || !ARCHIVE_LEAF_RE.test(slot.leaf)) return false;
  if (expectedLeaf && slot.leaf !== expectedLeaf) return false;
  if (typeof slot.dev !== 'string' || !/^\d+$/.test(slot.dev) ||
      typeof slot.ino !== 'string' || !/^\d+$/.test(slot.ino) ||
      !Number.isSafeInteger(slot.size) || slot.size < 0 ||
      typeof slot.mtime_ns !== 'string' || !/^\d+$/.test(slot.mtime_ns) ||
      !SLOT_STATUSES.has(slot.status)) return false;
  if (slot.status === 'quarantining') {
    return typeof slot.quarantine_entry === 'string' && ARCHIVE_QUARANTINE_ENTRY_RE.test(slot.quarantine_entry);
  }
  return slot.quarantine_entry === null;
}

function validateRetiringPointJournal(journalDoc) {
  if (!journalDoc || typeof journalDoc !== 'object' || Array.isArray(journalDoc)) return false;
  if (journalDoc.archive_prefix !== 'backup-delivery' && journalDoc.archive_prefix !== 'scheduled-backup') return false;
  if (!validUuid(journalDoc.point_id) || !validSha256(journalDoc.sha256)) return false;
  if (!Number.isSafeInteger(journalDoc.timestamp_ms) || journalDoc.timestamp_ms < 0) return false;
  if (journalDoc.source_job_id !== null &&
      (typeof journalDoc.source_job_id !== 'string' || !journalDoc.source_job_id ||
       journalDoc.source_job_id.length > 256 || /[\u0000-\u001f\u007f]/.test(journalDoc.source_job_id))) {
    return false;
  }
  if (journalDoc.archive_prefix === 'scheduled-backup') {
    if (!validUuid(journalDoc.cycle_id)) return false;
  } else if (journalDoc.cycle_id !== null &&
      (typeof journalDoc.cycle_id !== 'string' || !journalDoc.cycle_id ||
       journalDoc.cycle_id.length > 256 || /[\u0000-\u001f\u007f]/.test(journalDoc.cycle_id))) {
    return false;
  }
  const expectedReceiptLeaf = `${journalDoc.archive_prefix}-${journalDoc.point_id}.receipt.json`;
  const expectedArchiveLeaf = `${journalDoc.archive_prefix}-${journalDoc.point_id}.zip`;
  if (!validateSlotSchema(journalDoc.receipt, expectedReceiptLeaf) ||
      !validateSlotSchema(journalDoc.archive, expectedArchiveLeaf)) {
    return false;
  }
  if (journalDoc.receipt.dev !== journalDoc.archive.dev || journalDoc.receipt.ino === journalDoc.archive.ino) {
    return false;
  }
  if (journalDoc.archive.status !== 'live' && journalDoc.receipt.status !== 'unlinked') {
    return false;
  }
  if (journalDoc.receipt.quarantine_entry &&
      journalDoc.receipt.quarantine_entry === journalDoc.archive.quarantine_entry) {
    return false;
  }
  return true;
}

function buildJournalHandle({ fs, session, rootDev, uid, applyId, qFd, qDirLeaf, qDirIno, qDirPath, journalPath, tmpPath }) {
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
      const candidateRecord = {
        version: 1, state: 'retiring_point', apply_id: applyId,
        quarantine_dir: qDirLeaf, quarantine_dir_ino: String(qDirIno),
        point_id: point?.point_id || null, archive_prefix: archivePrefix,
        sha256: point?.sha256 || null, source_job_id: point?.source_job_id || null,
        cycle_id: point?.cycle_id || null,
        timestamp_ms: Number.isSafeInteger(point?.timestamp_ms) ? point.timestamp_ms : null,
        receipt: slotIdentity(receiptLeaf, receiptStat),
        archive: slotIdentity(archiveLeaf, archiveStat)
      };
      if (!validateRetiringPointJournal(candidateRecord)) {
        throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      }
      activePointRecord = candidateRecord;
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

function prepareQuarantineDirForJournal({ fs, crypto, session, rootDev, uid }) {
  session.assertPlacement();
  const rootDir = `/proc/self/fd/${session.fd}`;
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
  try {
    fs.mkdirSync(qDirPath, { mode: 0o700 });
    qDirCreated = true;
    fs.fsyncSync(session.fd);
    qFd = fs.openSync(qDirPath, dirFlags);
    const qSt = assertQuarantineDirState({ fs, qFd, qDirIno: null, rootDev, uid, expectedEntries: [] });
    return {
      qFd, qDirLeaf, qDirIno: qSt.ino, qDirPath,
      journalPath: `${rootDir}/${ARCHIVE_JOURNAL_LEAF}`,
      tmpPath: `${rootDir}/${ARCHIVE_JOURNAL_TMP_LEAF}`
    };
  } catch (error) {
    if (qFd !== undefined) { try { fs.closeSync(qFd); } catch (_) { /* failing */ } }
    if (qDirCreated) { try { fs.rmdirSync(qDirPath); fs.fsyncSync(session.fd); } catch (_) { /* failing */ } }
    if (error?.code === 'EEXIST') throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    throw mapIoError(error);
  }
}

function openArchiveUnlinkJournal({
  fs = defaultFs, crypto = defaultCrypto, session, rootDev, uid,
  applyId = null, spawnSync = defaultSpawnSync
}) {
  const prep = prepareQuarantineDirForJournal({ fs, crypto, session, rootDev, uid });
  try {
    acquireFdFlock({
      fd: prep.qFd, shared: false, spawnSync,
      conflictCode: 'BACKUP_RETENTION_LOCK_HELD', conflictStatus: 409,
      unavailableCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', unavailableStatus: 503
    });
    publishJournalAtomicSync({
      fs, session, rootDev, uid,
      record: {
        version: 1, state: 'idle', apply_id: applyId,
        quarantine_dir: prep.qDirLeaf, quarantine_dir_ino: String(prep.qDirIno)
      }
    });
    return buildJournalHandle({ fs, session, rootDev, uid, applyId, ...prep });
  } catch (error) {
    try { fs.closeSync(prep.qFd); } catch (_) { /* failing */ }
    try { fs.rmdirSync(prep.qDirPath); fs.fsyncSync(session.fd); } catch (_) { /* failing */ }
    if (error?.code === 'EEXIST') throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    throw mapIoError(error);
  }
}

async function openArchiveUnlinkJournalAsync({
  fs = defaultFs, crypto = defaultCrypto, session, rootDev, uid,
  applyId = null, spawn = defaultSpawn, spawnSync = undefined
}) {
  const prep = prepareQuarantineDirForJournal({ fs, crypto, session, rootDev, uid });
  try {
    await acquireFdFlockAsync({
      fd: prep.qFd, shared: false, spawn, spawnSync,
      conflictCode: 'BACKUP_RETENTION_LOCK_HELD', conflictStatus: 409,
      unavailableCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', unavailableStatus: 503
    });
    publishJournalAtomicSync({
      fs, session, rootDev, uid,
      record: {
        version: 1, state: 'idle', apply_id: applyId,
        quarantine_dir: prep.qDirLeaf, quarantine_dir_ino: String(prep.qDirIno)
      }
    });
    return buildJournalHandle({ fs, session, rootDev, uid, applyId, ...prep });
  } catch (error) {
    try { fs.closeSync(prep.qFd); } catch (_) { /* failing */ }
    try { fs.rmdirSync(prep.qDirPath); fs.fsyncSync(session.fd); } catch (_) { /* failing */ }
    if (error?.code === 'EEXIST') throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    throw mapIoError(error);
  }
}

async function openLockedQuarantineDirAsync({ fs, qDirPath, qDirInoBig, rootDev, uid, spawn = defaultSpawn, spawnSync = undefined }) {
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  const qFd = fs.openSync(qDirPath, dirFlags);
  try {
    const qSt = assertQuarantineDirState({ fs, qFd, qDirIno: qDirInoBig, rootDev, uid });
    await acquireFdFlockAsync({
      fd: qFd, shared: false, spawn, spawnSync,
      conflictCode: 'BACKUP_RETENTION_LOCK_HELD', conflictStatus: 409,
      unavailableCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', unavailableStatus: 503
    });
    return { qFd, qIno: qSt.ino, qEntries: fs.readdirSync(`/proc/self/fd/${qFd}`) };
  } catch (err) {
    try { fs.closeSync(qFd); } catch (_) { /* best effort */ }
    throw err;
  }
}

function reconcileAfterRenameFailure({ fs, session, leaf, qTarget, st }) {
  let qPresent = false;
  let targetIntact = false;
  try { fs.lstatSync(qTarget, { bigint: true }); qPresent = true; }
  catch (err) { if (err?.code !== 'ENOENT') qPresent = true; }
  try {
    targetIntact = sameStat(fs.lstatSync(`/proc/self/fd/${session.fd}/${leaf}`, { bigint: true }), st);
  } catch (_) { targetIntact = false; }
  return qPresent || !targetIntact;
}

function verifyAndUnlinkInQuarantine({ fs, rootDev, qTarget, qEntryLeaf, fd, st, uid, activeJournal, state, rollbackFn }) {
  assertQuarantineDirState({
    fs, qFd: activeJournal.qFd, qDirIno: activeJournal.qDirIno,
    rootDev, uid, expectedEntries: [qEntryLeaf]
  });
  const fdAfterRename = fs.fstatSync(fd, { bigint: true });
  const qStat = fs.lstatSync(qTarget, { bigint: true });
  const sameIdentity = privateStat(fdAfterRename, uid) && privateStat(qStat, uid) &&
    fdAfterRename.nlink === 1n && qStat.nlink === 1n &&
    qStat.dev === st.dev && qStat.ino === st.ino &&
    qStat.uid === st.uid && qStat.mode === st.mode &&
    qStat.size === st.size && qStat.mtimeNs === st.mtimeNs;
  if (!sameIdentity || !sameStat(fdAfterRename, qStat)) {
    state.mutationUncertain = true;
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  let unlinkedHere = false;
  let remainingLink = false;
  try {
    fs.unlinkSync(qTarget);
    unlinkedHere = true;
    const postUnlink = fs.fstatSync(fd, { bigint: true });
    state.unlinked = true;
    state.quarantined = false;
    if (postUnlink.nlink !== 0n) {
      remainingLink = true;
      state.mutationUncertain = true;
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    state.unlinkedBytes = Number(st.size);
  } catch (unlinkErr) {
    if (unlinkedHere) {
      state.unlinked = true;
      state.quarantined = false;
      if (!remainingLink) state.unlinkedBytes = Number(st.size);
      state.mutationUncertain = true;
      throw unlinkErr;
    }
    try {
      if (fs.fstatSync(fd, { bigint: true }).nlink === 0n) {
        state.unlinked = true;
        state.quarantined = false;
        state.unlinkedBytes = Number(st.size);
      } else {
        return { unlinkErr, needsRollback: true };
      }
    } catch (_) {
      state.quarantined = true;
      state.mutationUncertain = true;
    }
    throw unlinkErr;
  }
  let stillPresent = false;
  try { fs.lstatSync(qTarget, { bigint: true }); stillPresent = true; }
  catch (err) { if (err?.code !== 'ENOENT') throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503); }
  if (stillPresent) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  fs.fsyncSync(activeJournal.qFd);
  void rollbackFn;
  return { unlinkErr: null, needsRollback: false };
}

function statPinnedRegularFile({ fs, session, rootDev, leaf, expectedStat, uid }) {
  if (!ARCHIVE_LEAF_RE.test(leaf)) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  session.assertPlacement();
  const target = `/proc/self/fd/${session.fd}/${leaf}`;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  let fd;
  try { fd = fs.openSync(target, flags); }
  catch (error) { throw mapIoError(error); }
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
  journal, spawnSync = defaultSpawnSync, renameNoReplaceFn = renameAt2NoReplaceSync,
  syncPreUnlinkGuard = null
}) {
  const opened = statPinnedRegularFile({ fs, session, rootDev, leaf, expectedStat, uid });
  const state = { unlinked: false, quarantined: false, unlinkedBytes: 0, mutationUncertain: false };
  let caught = null;
  try {
    session.assertPlacement();
    const qEntryLeaf = crypto.randomBytes(16).toString('hex');
    const qTarget = `/proc/self/fd/${journal.qFd}/${qEntryLeaf}`;
    try {
      if (slot) journal.markSlotQuarantining(slot, qEntryLeaf);
      try {
        renameNoReplaceFn({ srcDirFd: session.fd, srcLeaf: leaf, dstDirFd: journal.qFd, dstLeaf: qEntryLeaf, spawnSync });
      } catch (rnErr) {
        if (reconcileAfterRenameFailure({ fs, session, leaf, qTarget, st: opened.st })) {
          state.quarantined = true; state.mutationUncertain = true;
        }
        throw rnErr?.code === 'EEXIST' ? retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409) : rnErr;
      }
      state.quarantined = true;
      if (typeof syncPreUnlinkGuard === 'function') {
        try {
          syncPreUnlinkGuard();
        } catch (guardErr) {
          try {
            renameNoReplaceFn({ srcDirFd: journal.qFd, srcLeaf: qEntryLeaf, dstDirFd: session.fd, dstLeaf: leaf, spawnSync });
            state.quarantined = false;
          } catch (_) { state.quarantined = true; state.mutationUncertain = true; }
          throw guardErr;
        }
      }
      const step = verifyAndUnlinkInQuarantine({
        fs, rootDev, qTarget, qEntryLeaf, fd: opened.fd, st: opened.st, uid, activeJournal: journal, state
      });
      if (step.needsRollback) {
        try {
          renameNoReplaceFn({ srcDirFd: journal.qFd, srcLeaf: qEntryLeaf, dstDirFd: session.fd, dstLeaf: leaf, spawnSync });
          state.quarantined = false;
        } catch (_) { state.quarantined = true; state.mutationUncertain = true; }
        throw step.unlinkErr;
      }
      if (slot) journal.markSlotUnlinked(slot);
    } catch (error) { throw mapIoError(error); }
  } catch (error) { caught = error; }
  finally {
    try { fs.closeSync(opened.fd); }
    catch (_) { if (!caught) caught = retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503); }
  }
  if (caught) {
    if (state.unlinked) { caught.fileUnlinked = true; caught.reclaimedBytes = state.unlinkedBytes; }
    if (state.quarantined || state.mutationUncertain) { caught.fileQuarantined = Boolean(state.quarantined); caught.mutationUncertain = true; }
    throw caught;
  }
  return state.unlinkedBytes;
}

async function unlinkPinnedRegularFileAsync({
  fs, crypto = defaultCrypto, session, rootDev, leaf, slot = null, expectedStat, uid,
  journal, spawn = defaultSpawn, spawnSync = undefined, renameNoReplaceAsyncFn = renameAt2NoReplaceAsync,
  asyncPostRenameCheck = null, syncPreUnlinkGuard = null
}) {
  const opened = statPinnedRegularFile({ fs, session, rootDev, leaf, expectedStat, uid });
  const state = { unlinked: false, quarantined: false, unlinkedBytes: 0, mutationUncertain: false };
  let caught = null;
  try {
    session.assertPlacement();
    const qEntryLeaf = crypto.randomBytes(16).toString('hex');
    const qTarget = `/proc/self/fd/${journal.qFd}/${qEntryLeaf}`;
    try {
      if (slot) journal.markSlotQuarantining(slot, qEntryLeaf);
      try {
        await renameNoReplaceAsyncFn({
          srcDirFd: session.fd, srcLeaf: leaf, dstDirFd: journal.qFd, dstLeaf: qEntryLeaf, spawn, spawnSync
        });
      } catch (rnErr) {
        if (reconcileAfterRenameFailure({ fs, session, leaf, qTarget, st: opened.st })) {
          state.quarantined = true; state.mutationUncertain = true;
        }
        throw rnErr?.code === 'EEXIST' ? retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409) : rnErr;
      }
      state.quarantined = true;
      if (typeof asyncPostRenameCheck === 'function' || typeof syncPreUnlinkGuard === 'function') {
        try {
          if (typeof asyncPostRenameCheck === 'function') await asyncPostRenameCheck();
          if (typeof syncPreUnlinkGuard === 'function') syncPreUnlinkGuard();
        } catch (guardErr) {
          try {
            await renameNoReplaceAsyncFn({
              srcDirFd: journal.qFd, srcLeaf: qEntryLeaf, dstDirFd: session.fd, dstLeaf: leaf, spawn, spawnSync
            });
            state.quarantined = false;
          } catch (_) {
            state.quarantined = true;
            state.mutationUncertain = true;
          }
          throw guardErr;
        }
      }
      const step = verifyAndUnlinkInQuarantine({
        fs, rootDev, qTarget, qEntryLeaf, fd: opened.fd, st: opened.st, uid, activeJournal: journal, state
      });
      if (step.needsRollback) {
        try {
          await renameNoReplaceAsyncFn({
            srcDirFd: journal.qFd, srcLeaf: qEntryLeaf, dstDirFd: session.fd, dstLeaf: leaf, spawn, spawnSync
          });
          state.quarantined = false;
        } catch (_) { state.quarantined = true; state.mutationUncertain = true; }
        throw step.unlinkErr;
      }
      if (slot) journal.markSlotUnlinked(slot);
    } catch (error) { throw mapIoError(error); }
  } catch (error) { caught = error; }
  finally {
    try { fs.closeSync(opened.fd); }
    catch (_) { if (!caught) caught = retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503); }
  }
  if (caught) {
    if (state.unlinked) { caught.fileUnlinked = true; caught.reclaimedBytes = state.unlinkedBytes; }
    if (state.quarantined || state.mutationUncertain) { caught.fileQuarantined = Boolean(state.quarantined); caught.mutationUncertain = true; }
    throw caught;
  }
  return state.unlinkedBytes;
}

function finalizePointUnlinkError(fs, session, error, ctx) {
  if (error?.fileQuarantined) ctx.anyQuarantined = true;
  if (error?.mutationUncertain) ctx.mutationUncertain = true;
  if (error?.fileUnlinked) {
    ctx.reclaimedBytes += error.reclaimedBytes || 0;
    if (!ctx.receiptUnlinked) ctx.receiptUnlinked = true;
    else ctx.archiveUnlinked = true;
  }
  if ((ctx.receiptUnlinked && !ctx.archiveUnlinked) || ctx.anyQuarantined || ctx.mutationUncertain || ctx.pairCompleted) {
    ctx.keepJournal = true;
  }
  if (ctx.receiptUnlinked || ctx.archiveUnlinked || ctx.anyQuarantined || ctx.mutationUncertain) {
    try { fs.fsyncSync(session.fd); } catch (_) { /* preserve primary error */ }
    error.partialUnlink = true;
    error.reclaimedBytes = ctx.reclaimedBytes;
    error.receiptUnlinked = ctx.receiptUnlinked;
    error.archiveUnlinked = ctx.archiveUnlinked;
    if (ctx.anyQuarantined) error.fileQuarantined = true;
    if (ctx.anyQuarantined || ctx.mutationUncertain) error.mutationUncertain = true;
  }
}

function precheckArchivePair({ fs, session, rootDev, receiptLeaf, archiveLeaf, point, uid }) {
  const recCheck = statPinnedRegularFile({ fs, session, rootDev, leaf: receiptLeaf, expectedStat: point.receipt_stat || null, uid });
  let archCheck;
  try {
    archCheck = statPinnedRegularFile({ fs, session, rootDev, leaf: archiveLeaf, expectedStat: point.archive_stat || null, uid });
  } finally {
    try { fs.closeSync(recCheck.fd); } catch (_) { /* best effort */ }
  }
  try { fs.closeSync(archCheck.fd); } catch (_) { /* best effort */ }
  return { recSt: recCheck.st, archSt: archCheck.st };
}

function unlinkPinnedArchivePoint({
  fs = defaultFs, crypto = defaultCrypto, session, rootDev, point, uid,
  journal = null, spawnSync = defaultSpawnSync, renameNoReplaceFn = renameAt2NoReplaceSync,
  syncPreUnlinkGuard = null
}) {
  const prefix = point.archive_prefix || (point.source_kind === 'scheduled_cycle' ? 'scheduled-backup' : 'backup-delivery');
  const receiptLeaf = `${prefix}-${point.point_id}.receipt.json`;
  const archiveLeaf = `${prefix}-${point.point_id}.zip`;
  const ctx = { reclaimedBytes: 0, receiptUnlinked: false, archiveUnlinked: false, keepJournal: false, anyQuarantined: false, mutationUncertain: false, pairCompleted: false };
  let ownedJournal = null;
  try {
    const { recSt, archSt } = precheckArchivePair({ fs, session, rootDev, receiptLeaf, archiveLeaf, point, uid });
    const activeJournal = journal || (ownedJournal = openArchiveUnlinkJournal({ fs, crypto, session, rootDev, uid, spawnSync }));
    activeJournal.beginPoint({ point, archivePrefix: prefix, receiptLeaf, receiptStat: recSt, archiveLeaf, archiveStat: archSt });
    ctx.reclaimedBytes += unlinkPinnedRegularFile({
      fs, crypto, session, rootDev, leaf: receiptLeaf, slot: 'receipt', expectedStat: recSt, uid,
      journal: activeJournal, spawnSync, renameNoReplaceFn, syncPreUnlinkGuard
    });
    ctx.receiptUnlinked = true;
    if (typeof syncPreUnlinkGuard === 'function') syncPreUnlinkGuard();
    ctx.reclaimedBytes += unlinkPinnedRegularFile({
      fs, crypto, session, rootDev, leaf: archiveLeaf, slot: 'archive', expectedStat: archSt, uid,
      journal: activeJournal, spawnSync, renameNoReplaceFn, syncPreUnlinkGuard
    });
    ctx.archiveUnlinked = true;
    try { fs.fsyncSync(session.fd); } catch (err) { throw mapIoError(err); }
    activeJournal.clearPoint();
    session.assertPlacement();
    ctx.pairCompleted = true;
    if (ownedJournal) { const closing = ownedJournal; ownedJournal = null; closing.close({ unlink: true, strict: true }); }
    return Object.freeze({ deleted: true, reclaimed_bytes: ctx.reclaimedBytes });
  } catch (error) {
    finalizePointUnlinkError(fs, session, error, ctx);
    throw error;
  } finally {
    if (ownedJournal) ownedJournal.close({ unlink: !ctx.keepJournal, strict: false });
  }
}

async function unlinkPinnedArchivePointAsync({
  fs = defaultFs, crypto = defaultCrypto, session, rootDev, point, uid,
  journal = null, spawn = defaultSpawn, spawnSync = undefined, renameNoReplaceAsyncFn = renameAt2NoReplaceAsync,
  asyncPostRenameCheck = null, syncPreUnlinkGuard = null
}) {
  const prefix = point.archive_prefix || (point.source_kind === 'scheduled_cycle' ? 'scheduled-backup' : 'backup-delivery');
  const receiptLeaf = `${prefix}-${point.point_id}.receipt.json`;
  const archiveLeaf = `${prefix}-${point.point_id}.zip`;
  const ctx = { reclaimedBytes: 0, receiptUnlinked: false, archiveUnlinked: false, keepJournal: false, anyQuarantined: false, mutationUncertain: false, pairCompleted: false };
  let ownedJournal = null;
  try {
    const { recSt, archSt } = precheckArchivePair({ fs, session, rootDev, receiptLeaf, archiveLeaf, point, uid });
    const activeJournal = journal || (ownedJournal = await openArchiveUnlinkJournalAsync({ fs, crypto, session, rootDev, uid, spawn, spawnSync }));
    activeJournal.beginPoint({ point, archivePrefix: prefix, receiptLeaf, receiptStat: recSt, archiveLeaf, archiveStat: archSt });
    ctx.reclaimedBytes += await unlinkPinnedRegularFileAsync({
      fs, crypto, session, rootDev, leaf: receiptLeaf, slot: 'receipt', expectedStat: recSt, uid,
      journal: activeJournal, spawn, spawnSync, renameNoReplaceAsyncFn, asyncPostRenameCheck, syncPreUnlinkGuard
    });
    ctx.receiptUnlinked = true;
    if (typeof asyncPostRenameCheck === 'function') await asyncPostRenameCheck();
    if (typeof syncPreUnlinkGuard === 'function') syncPreUnlinkGuard();
    ctx.reclaimedBytes += await unlinkPinnedRegularFileAsync({
      fs, crypto, session, rootDev, leaf: archiveLeaf, slot: 'archive', expectedStat: archSt, uid,
      journal: activeJournal, spawn, spawnSync, renameNoReplaceAsyncFn, asyncPostRenameCheck, syncPreUnlinkGuard
    });
    ctx.archiveUnlinked = true;
    try { fs.fsyncSync(session.fd); } catch (err) { throw mapIoError(err); }
    activeJournal.clearPoint();
    session.assertPlacement();
    ctx.pairCompleted = true;
    if (ownedJournal) { const closing = ownedJournal; ownedJournal = null; closing.close({ unlink: true, strict: true }); }
    return Object.freeze({ deleted: true, reclaimed_bytes: ctx.reclaimedBytes });
  } catch (error) {
    finalizePointUnlinkError(fs, session, error, ctx);
    throw error;
  } finally {
    if (ownedJournal) ownedJournal.close({ unlink: !ctx.keepJournal, strict: false });
  }
}

module.exports = Object.freeze({
  ARCHIVE_LEAF_RE,
  ARCHIVE_JOURNAL_LEAF,
  ARCHIVE_JOURNAL_TMP_LEAF,
  ARCHIVE_QUARANTINE_DIR_PREFIX,
  ARCHIVE_QUARANTINE_DIR_RE,
  ARCHIVE_QUARANTINE_ENTRY_RE,
  SLOT_STATUSES,
  mapIoError,
  validateSlotSchema,
  validateRetiringPointJournal,
  reconcileAfterRenameFailure,
  publishJournalAtomicSync,
  assertQuarantineDirState,
  openArchiveUnlinkJournal,
  openArchiveUnlinkJournalAsync,
  openLockedQuarantineDirAsync,
  unlinkPinnedRegularFile,
  unlinkPinnedArchivePoint,
  unlinkPinnedArchivePointAsync
});
