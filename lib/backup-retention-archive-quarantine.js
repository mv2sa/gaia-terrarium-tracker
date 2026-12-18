'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { spawn: defaultSpawn } = require('node:child_process');
const { retentionError, matchesSet } = require('./backup-retention-preview');
const {
  sameStat, privateStat, readJsonGen, runSync,
  inspectArchiveDestinationReadOnlyAsync,
  inspectActiveRestoreAnchorsReadOnlyAsync,
  inspectScheduleAndDeliveryAnchorsReadOnly
} = require('./backup-retention-inventory');
const { acquireDirectoryFenceAsync, assertRootsDisjoint, renameAt2NoReplaceAsync } = require('./backup-retention-fences');
const { sanitizeAuditRecord } = require('./backup-retention-audit');
const {
  ARCHIVE_LEAF_RE,
  ARCHIVE_JOURNAL_LEAF,
  ARCHIVE_JOURNAL_TMP_LEAF,
  ARCHIVE_QUARANTINE_DIR_PREFIX,
  ARCHIVE_QUARANTINE_DIR_RE,
  mapIoError,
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
} = require('./backup-retention-archive-journal');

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

async function loadAndOpenQuarantineJournalAsync({ fs, session, uid, spawn, spawnSync }) {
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
      const opened = await openLockedQuarantineDirAsync({ fs, qDirPath, qDirInoBig: null, rootDev: session.dev, uid, spawn, spawnSync });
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
  const validQDirIno = (typeof journalDoc.quarantine_dir_ino === 'string' && /^\d+$/.test(journalDoc.quarantine_dir_ino)) ||
    (journalDoc.state === 'retiring_point' && journalDoc.quarantine_dir_ino === null &&
      journalDoc.receipt?.status === 'unlinked' && journalDoc.archive?.status === 'live');
  if (!journalDoc || typeof journalDoc !== 'object' || Array.isArray(journalDoc) ||
      journalDoc.version !== 1 || !['idle', 'retiring_point'].includes(journalDoc.state) ||
      typeof journalDoc.quarantine_dir !== 'string' || !ARCHIVE_QUARANTINE_DIR_RE.test(journalDoc.quarantine_dir) ||
      !validQDirIno || qDirs.some(d => d !== journalDoc.quarantine_dir)) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  if (journalDoc.state === 'retiring_point' && !validateRetiringPointJournal(journalDoc)) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const qDirPath = `${rootDir}/${journalDoc.quarantine_dir}`;
  const hasQDir = qDirs.includes(journalDoc.quarantine_dir);
  let qFd;
  let qEntries = [];
  let qDirInoBig = journalDoc.quarantine_dir_ino !== null ? BigInt(journalDoc.quarantine_dir_ino) : null;
  if (hasQDir) {
    const opened = await openLockedQuarantineDirAsync({ fs, qDirPath, qDirInoBig, rootDev: session.dev, uid, spawn, spawnSync });
    if (qDirInoBig === null && opened.qEntries.length > 0) {
      try { fs.closeSync(opened.qFd); } catch (_) { /* best effort */ }
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    qFd = opened.qFd;
    qEntries = opened.qEntries;
    qDirInoBig = opened.qIno;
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
    const location = livePresent ? 'live' : (qPresent ? 'quarantined' : 'absent');
    if ((slot.status === 'unlinked' && location !== 'absent') ||
        (slot.status === 'live' && location !== 'live')) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
    if (livePresent || qPresent) {
      const p = livePresent ? `${rootDir}/${slot.leaf}` : `/proc/self/fd/${qFd}/${qName}`;
      const fd = fs.openSync(p, flags);
      try {
        const st = fs.fstatSync(fd, { bigint: true });
        const lst = fs.lstatSync(p, { bigint: true });
        if (!statMatchesSlot(st, slot, rootDev, uid) || !sameStat(st, lst)) {
          throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
        }
        return { location, leaf: slot.leaf, size: Number(st.size), stat: st, qEntry: livePresent ? null : qName };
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

const ORDINARY_ARCHIVE_MAX_ENTRIES = 10000;

function compareAscii(a, b) {
  const x = String(a ?? '');
  const y = String(b ?? '');
  return x < y ? -1 : x > y ? 1 : 0;
}

function isStrictlyNewerArchive(candidate, retiring) {
  return Number.isSafeInteger(candidate?.timestamp_ms) && Number.isSafeInteger(retiring?.timestamp_ms) && (
    candidate.timestamp_ms > retiring.timestamp_ms ||
    (candidate.timestamp_ms === retiring.timestamp_ms && compareAscii(candidate.point_id, retiring.point_id) > 0)
  );
}

function computeRecoveryMaxEntries(fs, session, allowedUnverified, maxOrdinaryEntries = ORDINARY_ARCHIVE_MAX_ENTRIES) {
  const entries = fs.readdirSync(`/proc/self/fd/${session.fd}`);
  let recoveryCount = 0;
  for (const name of entries) {
    if (allowedUnverified.has(name)) recoveryCount++;
  }
  const ordinaryCount = entries.length - recoveryCount;
  if (ordinaryCount > maxOrdinaryEntries) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  return maxOrdinaryEntries + recoveryCount;
}

function sourceKindForPrefix(prefix) {
  return prefix === 'scheduled-backup' ? 'scheduled_cycle' : 'manual_delivery';
}

function requiredScheduledAttemptForDest(journalAnchors, destinationId) {
  return journalAnchors?.latestScheduledDestinationId === destinationId && journalAnchors?.latestScheduledAttemptId
    ? journalAnchors.latestScheduledAttemptId : null;
}

async function verifySurvivorsForQuarantineRecovery({
  destination, session, uid, journalDoc, receiptState, scrubArchiveFn,
  requiredScheduledAttemptId = null,
  authorityEnabled, installationTimezone, fs, crypto, signal, deadlineMs, nowFn,
  maxOrdinaryEntries = ORDINARY_ARCHIVE_MAX_ENTRIES
}) {
  const allowedUnverified = new Set([ARCHIVE_JOURNAL_LEAF, ARCHIVE_JOURNAL_TMP_LEAF, journalDoc.quarantine_dir]);
  const maxEntries = computeRecoveryMaxEntries(fs, session, allowedUnverified, maxOrdinaryEntries);
  const scope = await inspectArchiveDestinationReadOnlyAsync({
    destination, openDestination: () => ({ fd: session.fd, close() {} }), enforceDestinationId: true,
    includeInternalStats: true,
    fs, crypto, effectiveUid: () => uid, activeAnchors: [], pinnedIds: [],
    maxEntries, deadlineMs, nowFn, signal
  });
  const receiptAbsentFromRoot = receiptState.location !== 'live';
  const unexpectedUnverified = (scope.unverified_entries || []).filter(e => {
    if (allowedUnverified.has(e.leaf)) return false;
    if (receiptAbsentFromRoot && journalDoc.point_id &&
        e.id === journalDoc.point_id && e.reason === 'corrupt_artifact' &&
        (!e.prefix || e.prefix === journalDoc.archive_prefix)) return false;
    return true;
  });
  if (scope.fail_closed_reason || unexpectedUnverified.length > 0) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const survivors = (scope.points || []).filter(p =>
    !(p.point_id === journalDoc.point_id && (!p.archive_prefix || p.archive_prefix === journalDoc.archive_prefix))
  );
  if (!survivors.length) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  if (requiredScheduledAttemptId && !survivors.some(p =>
    p.point_id === requiredScheduledAttemptId && p.archive_prefix === 'scheduled-backup')) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  if (!survivors.some(p => isStrictlyNewerArchive(p, journalDoc))) {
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

function unlinkQuarantinedSlotSync({ fs, session, qFd, qDirInoBig, qEntry, slot, slotKind = null, uid, syncPreUnlinkGuard, stateRef }) {
  const qTarget = `/proc/self/fd/${qFd}/${qEntry}`;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  const entryFd = fs.openSync(qTarget, flags);
  const markSlotUnlinked = size => {
    stateRef.anyFileUnlinked = true;
    if (slotKind === 'receipt') stateRef.receiptUnlinked = true;
    if (slotKind === 'archive') stateRef.archiveUnlinked = true;
    stateRef.reclaimedBytes += Number(size);
    stateRef.recoveredFiles.push(slot.leaf);
  };
  try {
    syncPreUnlinkGuard();
    assertQuarantineDirState({ fs, qFd, qDirIno: qDirInoBig, rootDev: session.dev, uid, expectedEntries: [qEntry] });
    const fSt = fs.fstatSync(entryFd, { bigint: true });
    const lSt = fs.lstatSync(qTarget, { bigint: true });
    if (!statMatchesSlot(fSt, slot, session.dev, uid) || !statMatchesSlot(lSt, slot, session.dev, uid) || !sameStat(fSt, lSt)) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    let slotUnlinked = false;
    let remainingLink = false;
    try {
      fs.unlinkSync(qTarget);
      slotUnlinked = true;
      if (fs.fstatSync(entryFd, { bigint: true }).nlink !== 0n) {
        remainingLink = true;
        stateRef.anyFileUnlinked = true;
        if (slotKind === 'receipt') stateRef.receiptUnlinked = true;
        if (slotKind === 'archive') stateRef.archiveUnlinked = true;
        stateRef.mutationUncertain = true;
        throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      }
      markSlotUnlinked(fSt.size);
    } catch (unlinkErr) {
      if (slotUnlinked) {
        if (!remainingLink) {
          markSlotUnlinked(fSt.size);
        } else {
          stateRef.anyFileUnlinked = true;
          if (slotKind === 'receipt') stateRef.receiptUnlinked = true;
          if (slotKind === 'archive') stateRef.archiveUnlinked = true;
        }
        stateRef.mutationUncertain = true;
        throw unlinkErr;
      }
      try {
        if (fs.fstatSync(entryFd, { bigint: true }).nlink === 0n) {
          markSlotUnlinked(fSt.size);
        }
      } catch (_) {
        stateRef.mutationUncertain = true;
      }
      throw unlinkErr;
    }
    fs.fsyncSync(qFd);
  } finally {
    try { fs.closeSync(entryFd); } catch (_) { /* best effort */ }
  }
}

async function verifyCleanOrJournalOnlySurvivors({
  destination, session, uid, allowedUnverified, scrubArchiveFn,
  requiredScheduledAttemptId = null,
  authorityEnabled, installationTimezone, fs, crypto, signal, deadlineMs, nowFn,
  maxOrdinaryEntries = ORDINARY_ARCHIVE_MAX_ENTRIES
}) {
  const maxEntries = computeRecoveryMaxEntries(fs, session, allowedUnverified, maxOrdinaryEntries);
  const scope = await inspectArchiveDestinationReadOnlyAsync({
    destination, openDestination: () => ({ fd: session.fd, close() {} }), enforceDestinationId: true,
    includeInternalStats: true,
    fs, crypto, effectiveUid: () => uid, activeAnchors: [], pinnedIds: [],
    maxEntries, deadlineMs, nowFn, signal
  });
  const unexpectedUnverified = (scope.unverified_entries || []).filter(e => !allowedUnverified.has(e.leaf));
  if (scope.fail_closed_reason || unexpectedUnverified.length > 0) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const points = scope.points || [];
  if (requiredScheduledAttemptId && !points.some(p =>
    p.point_id === requiredScheduledAttemptId && p.archive_prefix === 'scheduled-backup')) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const verifiedSurvivors = [];
  for (const survivor of points) {
    verifiedSurvivors.push(await scrubArchiveFn({
      session, rootDev: session.dev, point: survivor,
      expectedDestinationId: destination.id, enforceDestinationId: true,
      uid, fs, crypto, signal, deadlineMs, nowFn, authorityEnabled, installationTimezone
    }));
  }
  return { count: verifiedSurvivors.length, verifiedSurvivors };
}

async function lockAndInspectDestinationForRecovery({
  destination, openDestination, apply, pins, activeAnchors, initialContention,
  authorityEnabled, installationTimezone, scrubTimeoutMs, signal, nowFn,
  fs, path, crypto, uid, spawn, spawnSync, maxOrdinaryEntries = ORDINARY_ARCHIVE_MAX_ENTRIES,
  openApplyRootFn, acquireLockFn, readPinsFn, scrubArchiveFn
}) {
  if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  const session = openApplyRootFn({ destination, openDestination, fs, path, effectiveUid: () => uid });
  const qFdRef = { fd: undefined };
  try {
    await acquireLockFn({ fd: session.fd, spawn, spawnSync });
    session.assertPlacement();
    const loaded = await loadAndOpenQuarantineJournalAsync({ fs, session, uid, spawn, spawnSync });
    const requiredScheduledAttemptId = requiredScheduledAttemptForDest(initialContention.journalAnchors, destination.id);
    const scrubClean = async allowed => (apply
      ? verifyCleanOrJournalOnlySurvivors({
        destination, session, uid, allowedUnverified: allowed, scrubArchiveFn,
        requiredScheduledAttemptId,
        authorityEnabled, installationTimezone, fs, crypto, signal,
        deadlineMs: nowFn() + scrubTimeoutMs, nowFn, maxOrdinaryEntries
      })
      : { count: 0, verifiedSurvivors: [] });
    if (loaded.clean) {
      const verified = await scrubClean(new Set());
      return { destination, session, qFdRef, kind: 'clean', verified, requiredScheduledAttemptId };
    }
    qFdRef.fd = loaded.qFd;
    if (loaded.preparedOnly || loaded.journalDoc.state === 'idle') {
      if (!loaded.preparedOnly && loaded.qEntries.length > 0) {
        throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
      }
      const allowed = new Set([
        ARCHIVE_JOURNAL_LEAF, ARCHIVE_JOURNAL_TMP_LEAF,
        ...(loaded.qDirPath ? [path.basename(loaded.qDirPath)] : [])
      ]);
      const verified = await scrubClean(allowed);
      return { destination, session, qFdRef, kind: 'journal_only', loaded, verified, requiredScheduledAttemptId };
    }
    const { journalDoc, qEntries } = loaded;
    const { receiptState, archiveState } = inspectRetiringPointOnDisk({
      fs, rootDir: loaded.rootDir, qFd: qFdRef.fd, qEntries, journalDoc, rootDev: session.dev, uid
    });
    if ((receiptState.location === 'live' && archiveState.location === 'live') ||
        (receiptState.location === 'absent' && archiveState.location === 'absent')) {
      const allowed = new Set([ARCHIVE_JOURNAL_LEAF, ARCHIVE_JOURNAL_TMP_LEAF, journalDoc.quarantine_dir]);
      const verified = await scrubClean(allowed);
      return { destination, session, qFdRef, kind: 'journal_only', loaded, verified, requiredScheduledAttemptId };
    }
    if (receiptState.location === 'live') throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    const pointMeta = {
      point_id: journalDoc.point_id || null, sha256: journalDoc.sha256 || null,
      source_job_id: journalDoc.source_job_id || null, cycle_id: journalDoc.cycle_id || null,
      archive_prefix: journalDoc.archive_prefix || 'backup-delivery',
      source_kind: sourceKindForPrefix(journalDoc.archive_prefix)
    };
    const protectedSet = buildProtectedSet({
      filePins: readPinsFn({ session, uid, fs }), pins, activeAnchors,
      restoreAnchors: initialContention.restoreAnchors,
      journalAnchors: initialContention.journalAnchors,
      destinationId: destination.id
    });
    if (matchesSet(pointMeta, protectedSet)) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    const verified = apply
      ? await verifySurvivorsForQuarantineRecovery({
        destination, session, uid, journalDoc, receiptState, scrubArchiveFn,
        requiredScheduledAttemptId,
        authorityEnabled, installationTimezone, fs, crypto, signal,
        deadlineMs: nowFn() + scrubTimeoutMs, nowFn, maxOrdinaryEntries
      })
      : { count: 0, verifiedSurvivors: [] };
    return {
      destination, session, qFdRef, kind: 'retiring', loaded, receiptState, archiveState, pointMeta, verified,
      requiredScheduledAttemptId,
      pendingLeaves: [
        ...(receiptState.location !== 'absent' ? [receiptState.leaf] : []),
        ...(archiveState.location !== 'absent' ? [archiveState.leaf] : [])
      ]
    };
  } catch (error) {
    if (qFdRef.fd !== undefined) { try { fs.closeSync(qFdRef.fd); } catch (_) { /* best effort */ } }
    try { session.close(); } catch (_) { /* best effort */ }
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
}

async function quarantineAndUnlinkLiveArchive({
  fs, crypto, session, rootDir, qDirPath, qFdRef, curJournal, archiveState,
  uid, spawn, spawnSync, renameNoReplaceAsyncFn, asyncRecheck, syncPreUnlinkGuard, stateRef
}) {
  let journal = curJournal;
  let dirCreated = false;
  await asyncRecheck();
  if (qFdRef.fd === undefined) {
    // Publish durable recreation intent BEFORE mkdir so a crash after mkdir/fsync/lock is recoverable!
    if (journal.quarantine_dir_ino !== null) {
      journal = { ...journal, quarantine_dir_ino: null };
      publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: journal });
    }
    fs.mkdirSync(`${rootDir}/${journal.quarantine_dir}`, { mode: 0o700 });
    fs.fsyncSync(session.fd);
    const opened = await openLockedQuarantineDirAsync({ fs, qDirPath, qDirInoBig: null, rootDev: session.dev, uid, spawn, spawnSync });
    qFdRef.fd = opened.qFd;
    journal = { ...journal, quarantine_dir_ino: String(opened.qIno) };
    publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: journal });
    dirCreated = true;
  } else if (journal.quarantine_dir_ino === null) {
    // Adopted empty recreated directory on resumed recovery: bind its inode durably before quarantining!
    const adoptedSt = assertQuarantineDirState({ fs, qFd: qFdRef.fd, qDirIno: null, rootDev: session.dev, uid, expectedEntries: [] });
    journal = { ...journal, quarantine_dir_ino: String(adoptedSt.ino) };
    publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: journal });
  }
  const qIno = BigInt(journal.quarantine_dir_ino);
  const qEntryLeaf = crypto.randomBytes(16).toString('hex');
  const qTarget = `/proc/self/fd/${qFdRef.fd}/${qEntryLeaf}`;
  journal = { ...journal, archive: { ...journal.archive, status: 'quarantining', quarantine_entry: qEntryLeaf } };
  publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: journal });
  syncPreUnlinkGuard();
  try {
    await renameNoReplaceAsyncFn({ srcDirFd: session.fd, srcLeaf: journal.archive.leaf, dstDirFd: qFdRef.fd, dstLeaf: qEntryLeaf, spawn, spawnSync });
  } catch (rnErr) {
    if (reconcileAfterRenameFailure({ fs, session, leaf: journal.archive.leaf, qTarget, st: archiveState.stat })) {
      stateRef.fileQuarantined = true;
      stateRef.mutationUncertain = true;
    }
    throw rnErr;
  }
  stateRef.fileQuarantined = true;
  try {
    await asyncRecheck();
  } catch (postRenameErr) {
    try {
      await renameNoReplaceAsyncFn({ srcDirFd: qFdRef.fd, srcLeaf: qEntryLeaf, dstDirFd: session.fd, dstLeaf: journal.archive.leaf, spawn, spawnSync });
      stateRef.fileQuarantined = false;
      journal = { ...journal, archive: { ...journal.archive, status: 'live', quarantine_entry: null } };
      publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: journal });
    } catch (_) {
      stateRef.fileQuarantined = true;
      stateRef.mutationUncertain = true;
    }
    throw postRenameErr;
  }
  unlinkQuarantinedSlotSync({
    fs, session, qFd: qFdRef.fd, qDirInoBig: qIno, qEntry: qEntryLeaf, slot: journal.archive,
    slotKind: 'archive', uid, syncPreUnlinkGuard, stateRef
  });
  stateRef.fileQuarantined = false;
  journal = { ...journal, archive: { ...journal.archive, status: 'unlinked', quarantine_entry: null } };
  publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: journal });
  return { curJournal: journal, dirCreated };
}

async function applyPreparedDestinationRecovery({
  entry, pins, activeAnchors, recheckAllLockedFn, syncGuardFn, onPendingPoint,
  readPinsFn, fs, crypto, uid, signal, spawn, spawnSync, renameNoReplaceAsyncFn
}) {
  const { destination, session, qFdRef, kind, loaded } = entry;
  if (kind === 'clean') {
    return { ok: true, dry_run: false, destination_id: destination.id || null, state: 'clean', surviving_verified: 0, recovered_files: [], reclaimed_bytes: 0 };
  }
  const { rootDir, hasTmp, qDirPath, hasQDir } = loaded;
  if (kind === 'journal_only') {
    await recheckAllLockedFn();
    if (qFdRef.fd !== undefined) { fs.closeSync(qFdRef.fd); qFdRef.fd = undefined; }
    if (hasQDir) fs.rmdirSync(qDirPath);
    unlinkStaleTmpIfPresent({ fs, rootDir, hasTmp, rootDev: session.dev, uid });
    if (!loaded.preparedOnly) fs.unlinkSync(`${rootDir}/${ARCHIVE_JOURNAL_LEAF}`);
    fs.fsyncSync(session.fd);
    return { ok: true, dry_run: false, destination_id: destination.id || null, state: 'journal_only', surviving_verified: 0, recovered_files: [], reclaimed_bytes: 0 };
  }
  const { journalDoc, qDirInoBig } = loaded;
  const { receiptState, archiveState, pointMeta, verified } = entry;
  const stateRef = {
    anyFileUnlinked: false,
    receiptUnlinked: receiptState.location === 'absent',
    archiveUnlinked: archiveState.location === 'absent',
    fileQuarantined: false,
    mutationUncertain: false,
    reclaimedBytes: 0,
    survivingVerified: verified.count,
    recoveredFiles: []
  };
  let latestContention = { restoreAnchors: null, journalAnchors: null };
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
    if (matchesSet(pointMeta, syncProtected)) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  };
  const asyncRecheck = async () => {
    latestContention = await recheckAllLockedFn();
    syncPreUnlinkGuard();
  };
  try {
    await asyncRecheck();
    if (typeof onPendingPoint === 'function') {
      await onPendingPoint({ pointMeta, survivingVerified: stateRef.survivingVerified });
      await asyncRecheck();
    }
    unlinkStaleTmpIfPresent({ fs, rootDir, hasTmp, rootDev: session.dev, uid });
    let curJournal = { ...journalDoc };
    let dirPresent = hasQDir;
    if (receiptState.location === 'quarantined') {
      unlinkQuarantinedSlotSync({
        fs, session, qFd: qFdRef.fd, qDirInoBig, qEntry: receiptState.qEntry, slot: curJournal.receipt,
        slotKind: 'receipt', uid, syncPreUnlinkGuard, stateRef
      });
      curJournal = { ...curJournal, receipt: { ...curJournal.receipt, status: 'unlinked', quarantine_entry: null } };
      publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: curJournal });
    } else if (receiptState.location === 'absent' && curJournal.receipt.status !== 'unlinked') {
      curJournal = { ...curJournal, receipt: { ...curJournal.receipt, status: 'unlinked', quarantine_entry: null } };
      publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: curJournal });
    }
    if (archiveState.location === 'quarantined') {
      await asyncRecheck();
      unlinkQuarantinedSlotSync({
        fs, session, qFd: qFdRef.fd, qDirInoBig, qEntry: archiveState.qEntry, slot: curJournal.archive,
        slotKind: 'archive', uid, syncPreUnlinkGuard, stateRef
      });
      curJournal = { ...curJournal, archive: { ...curJournal.archive, status: 'unlinked', quarantine_entry: null } };
      publishJournalAtomicSync({ fs, session, rootDev: session.dev, uid, record: curJournal });
    } else if (archiveState.location === 'live') {
      const liveOut = await quarantineAndUnlinkLiveArchive({
        fs, crypto, session, rootDir, qDirPath, qFdRef, curJournal, archiveState,
        uid, spawn, spawnSync, renameNoReplaceAsyncFn, asyncRecheck, syncPreUnlinkGuard, stateRef
      });
      curJournal = liveOut.curJournal;
      if (liveOut.dirCreated) dirPresent = true;
    }
    if (qFdRef.fd !== undefined) { fs.closeSync(qFdRef.fd); qFdRef.fd = undefined; }
    if (dirPresent) fs.rmdirSync(qDirPath);
    fs.unlinkSync(`${rootDir}/${ARCHIVE_JOURNAL_LEAF}`);
    fs.fsyncSync(session.fd);
    return {
      ok: true, dry_run: false, destination_id: destination.id || null, state: 'recovered',
      point_id: pointMeta.point_id, sha256: pointMeta.sha256,
      surviving_verified: stateRef.survivingVerified,
      recovered_files: stateRef.recoveredFiles, quarantined_files: [], reclaimed_bytes: stateRef.reclaimedBytes
    };
  } catch (error) {
    const mutatedHere = stateRef.anyFileUnlinked || stateRef.fileQuarantined || stateRef.mutationUncertain;
    const out = mutatedHere ? mapIoError(error)
      : (error?.code?.startsWith('BACKUP_RETENTION_') ? error : retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409));
    if (pointMeta) {
      out.pointId = pointMeta.point_id || null;
      out.sha256 = pointMeta.sha256 || null;
      out.sourceKind = pointMeta.source_kind || 'manual_delivery';
      out.survivingVerified = stateRef.survivingVerified;
      out.receiptUnlinked = Boolean(stateRef.receiptUnlinked);
      out.archiveUnlinked = Boolean(stateRef.archiveUnlinked);
    }
    if (stateRef.anyFileUnlinked) {
      out.fileUnlinked = true;
      out.reclaimedBytes = stateRef.reclaimedBytes;
    }
    if (stateRef.fileQuarantined || stateRef.mutationUncertain) {
      out.fileQuarantined = Boolean(stateRef.fileQuarantined);
      out.mutationUncertain = true;
      if (stateRef.reclaimedBytes > 0 && out.reclaimedBytes === undefined) {
        out.reclaimedBytes = stateRef.reclaimedBytes;
      }
    }
    throw out;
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

async function acquireRecoveryFencesAsync({ restoreStagingDir, scheduleStateDir, fs, path, uid, spawn, spawnSync }) {
  const fences = [];
  try {
    const restFence = await acquireDirectoryFenceAsync({
      root: restoreStagingDir, shared: false, fs, path, effectiveUid: () => uid, spawn, spawnSync,
      allowMissing: false, conflictCode: 'BACKUP_RETENTION_ACTIVE_CONTENTION', conflictStatus: 409,
      unavailableCode: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', unavailableStatus: 409
    });
    restFence._fenceKind = 'restore';
    fences.push(restFence);
    const schedFence = await acquireDirectoryFenceAsync({
      root: scheduleStateDir, shared: true, fs, path, effectiveUid: () => uid, spawn, spawnSync,
      allowMissing: false, conflictCode: 'BACKUP_RETENTION_ACTIVE_CONTENTION', conflictStatus: 409,
      unavailableCode: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', unavailableStatus: 409
    });
    schedFence._fenceKind = 'schedule';
    fences.push(schedFence);
    return fences;
  } catch (err) {
    for (const f of fences.reverse()) { try { f.close(); } catch (_) { /* best effort */ } }
    throw err;
  }
}

async function handleRecoveryDestinationFailure({ destErr, scopeState, anyMutated, applyId, auditStore, makeAudit, nowFn }) {
  const code = destErr?.code?.startsWith('BACKUP_RETENTION_') ? destErr.code : 'BACKUP_RETENTION_APPLY_UNAVAILABLE';
  let mutated = anyMutated;
  const destMutated = Boolean(destErr?.fileUnlinked || destErr?.fileQuarantined || destErr?.mutationUncertain);
  const pointId = destErr?.pointId || scopeState.pending_point?.point_id || scopeState.planned_candidates?.[0]?.point_id || '';
  const pointSha256 = destErr?.sha256 || scopeState.pending_point?.sha256 || scopeState.planned_candidates?.[0]?.sha256 || null;
  const sourceKind = destErr?.sourceKind || scopeState.pending_point?.source_kind || scopeState.planned_candidates?.[0]?.source_kind || 'manual_delivery';
  const slotEvidence = {
    ...(typeof destErr?.receiptUnlinked === 'boolean' ? { receipt_unlinked: destErr.receiptUnlinked } : {}),
    ...(typeof destErr?.archiveUnlinked === 'boolean' ? { archive_unlinked: destErr.archiveUnlinked } : {}),
    ...(Number.isSafeInteger(destErr?.reclaimedBytes) && destErr.reclaimedBytes > 0 ? { reclaimed_bytes: destErr.reclaimedBytes } : {})
  };
  if (destMutated) {
    mutated = true;
    scopeState.pending_point = null;
    scopeState.surviving_verified = destErr.survivingVerified || scopeState.surviving_verified;
    scopeState.reclaimed_bytes = destErr.reclaimedBytes || 0;
    scopeState.status = 'partial_failure';
    scopeState.failed_points.push({
      point_id: pointId, category: 'application_archives', source_kind: sourceKind,
      sha256: pointSha256, manifest_sha256: null, error_code: code, ...slotEvidence, mutation_uncertain: true
    });
  } else if (scopeState.status !== 'applied') {
    scopeState.pending_point = null;
    scopeState.status = 'failed';
    scopeState.failed_points.push({
      point_id: pointId, category: 'application_archives', source_kind: sourceKind,
      sha256: pointSha256, manifest_sha256: null, error_code: code, ...slotEvidence, mutation_uncertain: true
    });
  }
  const finalRec = makeAudit(mutated ? 'partial_failure' : 'failed', code, new Date(nowFn()).toISOString());
  let auditPersisted = false;
  try { await auditStore.recordOutcome(applyId, finalRec); auditPersisted = true; }
  catch (_) { /* preserve primary failure */ }
  const outCode = mutated
    ? (code === 'BACKUP_RETENTION_DISK_FULL' ? 'BACKUP_RETENTION_DISK_FULL' : 'BACKUP_RETENTION_APPLY_PARTIAL')
    : code;
  const outStatus = outCode === 'BACKUP_RETENTION_DISK_FULL' ? 507 : (mutated ? 503 : (destErr?.status || 503));
  const outErr = retentionError(outCode, outStatus);
  outErr.auditPersisted = auditPersisted;
  if (mutated) outErr.partialApply = Object.freeze({ ...finalRec, audit_persisted: auditPersisted });
  return outErr;
}

function buildInitialRecoveryScopeStates(lockedEntries) {
  return lockedEntries.map(entry => ({
    category: 'application_archives', scope_id: `dest:${entry.destination.id || 'none'}`,
    destination_id: entry.destination.id || null, status: 'pending',
    surviving_verified: entry.verified.count || 0, reclaimed_bytes: 0, preserved_shared_links: 0,
    planned_candidates: entry.kind === 'retiring' ? [{
      point_id: entry.pointMeta.point_id || '', category: 'application_archives',
      source_kind: entry.pointMeta.source_kind || 'manual_delivery', sha256: entry.pointMeta.sha256 || null, manifest_sha256: null
    }] : [],
    pending_point: null,
    deleted_points: [], preserved_points: [], failed_points: []
  }));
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
  maxOrdinaryEntries = ORDINARY_ARCHIVE_MAX_ENTRIES,
  fs = defaultFs, path = defaultPath, crypto = defaultCrypto, effectiveUid,
  spawn = defaultSpawn, spawnSync = undefined, renameNoReplaceAsyncFn = renameAt2NoReplaceAsync,
  openApplyRootFn, acquireLockFn, readPinsFn, scrubArchiveFn,
  detectContentionFn, assertSurvivorsIntactAsyncFn, assertSurvivorsIntactSyncFn
}) {
  const rawList = Array.isArray(destinations) ? destinations : (destination ? [destination] : []);
  if (!rawList.length) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  const list = [...rawList].sort((a, b) => String(a?.id || '').localeCompare(String(b?.id || ''), 'en'));
  const uid = typeof effectiveUid === 'function' ? effectiveUid() : process.getuid();
  let fences = [];
  const lockedEntries = [];
  const syncGuardFn = () => {
    for (const f of fences) {
      f.assertPlacement?.();
      if (Number.isInteger(f?.fd)) {
        const markers = f._fenceKind === 'schedule'
          ? ['.backup-schedule.restore-fenced', '.backup-schedule-journal.json.tmp']
          : (f._fenceKind === 'restore' ? ['restore.lock'] : []);
        for (const leaf of markers) {
          try {
            fs.lstatSync(`/proc/self/fd/${f.fd}/${leaf}`);
            throw retentionError('BACKUP_RETENTION_ACTIVE_CONTENTION', 409);
          } catch (err) {
            if (err?.code === 'ENOENT') continue;
            if (err?.code?.startsWith('BACKUP_RETENTION_')) throw err;
            throw retentionError('BACKUP_RETENTION_ACTIVE_CONTENTION', 409);
          }
        }
      }
    }
    if (typeof verifyConfigUnchanged === 'function' && !verifyConfigUnchanged()) {
      throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
    }
    if (typeof assertSurvivorsIntactSyncFn === 'function') {
      for (const item of lockedEntries) {
        if (!item.verified?.verifiedSurvivors?.length) continue;
        assertSurvivorsIntactSyncFn({
          session: item.session, rootDev: item.session.dev,
          survivors: item.verified.verifiedSurvivors,
          requiredLatestPointId: item.requiredScheduledAttemptId || null,
          uid, fs
        });
      }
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
          journalAnchors.scheduleUnavailable || journalAnchors.scheduleRestoreFenced || journalAnchors.scheduleActiveRunUnresolved ||
          journalAnchors.scheduleAppAnchors.length > 0) ? 'active_contention' : null);
    if (contention) throw retentionError('BACKUP_RETENTION_ACTIVE_CONTENTION', 409);
    return { restoreAnchors, journalAnchors };
  };
  if (apply) {
    if (!restoreStagingDir || !scheduleStateDir) throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    assertRootsDisjoint({
      leftRoots: list.map(d => d?.root),
      rightRoots: [restoreStagingDir, scheduleStateDir],
      fs, path
    });
    if (!auditStore || typeof auditStore.recordIntent !== 'function' || typeof auditStore.recordOutcome !== 'function') {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
    fences = await acquireRecoveryFencesAsync({ restoreStagingDir, scheduleStateDir, fs, path, uid, spawn, spawnSync });
  }
  const applyId = apply ? crypto.randomUUID() : null;
  const startedAt = apply ? new Date(nowFn()).toISOString() : null;
  let runLock = null;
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
    // Phase 1: Lock, validate journals/pins, and scrub ALL selected destinations BEFORE deleting any point!
    const initialContention = apply ? await recheckContentionFn() : { restoreAnchors: null, journalAnchors: null };
    for (const dest of list) {
      lockedEntries.push(await lockAndInspectDestinationForRecovery({
        destination: dest, openDestination, apply, pins, activeAnchors, initialContention,
        authorityEnabled, installationTimezone, scrubTimeoutMs, signal, nowFn,
        fs, path, crypto, uid, spawn, spawnSync, maxOrdinaryEntries,
        openApplyRootFn, acquireLockFn, readPinsFn, scrubArchiveFn
      }));
    }
    if (!apply) {
      return Object.freeze({
        ok: true, dry_run: true,
        destinations: Object.freeze(lockedEntries.map(e => (
          e.kind === 'retiring'
            ? {
              ok: true, dry_run: true, destination_id: e.destination.id || null, state: 'quarantined',
              point_id: e.pointMeta.point_id, sha256: e.pointMeta.sha256,
              surviving_verified: 0, recovered_files: [], quarantined_files: e.pendingLeaves, reclaimed_bytes: 0
            }
            : {
              ok: true, dry_run: true, destination_id: e.destination.id || null, state: e.kind,
              surviving_verified: 0, recovered_files: [], reclaimed_bytes: 0
            }
        )))
      });
    }
    // Phase 2: All selected destinations are locked & verified; persist intent and apply mutations!
    const recheckAllLockedFn = async () => {
      if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      const freshContention = await recheckContentionFn();
      if (typeof assertSurvivorsIntactAsyncFn === 'function') {
        for (const item of lockedEntries) {
          if (!item.verified.verifiedSurvivors.length) continue;
          await assertSurvivorsIntactAsyncFn({
            session: item.session, rootDev: item.session.dev, survivors: item.verified.verifiedSurvivors,
            uid, fs, signal, deadlineMs: nowFn() + 30000, nowFn
          });
        }
      }
      if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      syncGuardFn();
      return freshContention;
    };
    await recheckAllLockedFn();
    scopeStates.push(...buildInitialRecoveryScopeStates(lockedEntries));
    if (typeof auditStore.acquireRunLockAsync === 'function') runLock = await auditStore.acquireRunLockAsync(applyId);
    else if (typeof auditStore.acquireRunLock === 'function') runLock = auditStore.acquireRunLock(applyId);
    await auditStore.recordIntent(makeAudit('in_progress'), {
      beforeWrite: () => { if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503); }
    });
    for (const [idx, entry] of lockedEntries.entries()) {
      const scopeState = scopeStates[idx];
      scopeState.status = 'in_progress';
      try {
        const res = await applyPreparedDestinationRecovery({
          entry, pins, activeAnchors, recheckAllLockedFn, syncGuardFn,
          onPendingPoint: async ({ pointMeta, survivingVerified }) => {
            scopeState.surviving_verified = survivingVerified;
            scopeState.pending_point = {
              point_id: pointMeta.point_id || '', category: 'application_archives',
              source_kind: pointMeta.source_kind || 'manual_delivery', sha256: pointMeta.sha256 || null, manifest_sha256: null
            };
            await persistProgress();
          },
          readPinsFn, fs, crypto, uid, signal, spawn, spawnSync, renameNoReplaceAsyncFn
        });
        results.push(res);
        scopeState.pending_point = null;
        scopeState.surviving_verified = res.surviving_verified || 0;
        scopeState.reclaimed_bytes = res.reclaimed_bytes || 0;
        scopeState.status = res.state === 'recovered' ? 'applied' : 'noop';
        if (res.state === 'recovered') {
          scopeState.deleted_points.push({
            point_id: res.point_id || '', category: 'application_archives',
            source_kind: entry.pointMeta?.source_kind || 'manual_delivery',
            sha256: res.sha256 || null, manifest_sha256: null, reclaimed_bytes: res.reclaimed_bytes || 0
          });
        }
        if (res.state === 'recovered' || res.state === 'journal_only') anyMutated = true;
        await persistProgress();
      } catch (destErr) {
        const outErr = await handleRecoveryDestinationFailure({
          destErr, scopeState, anyMutated, applyId, auditStore, makeAudit, nowFn
        });
        if (outErr.auditPersisted) outcomeRecorded = true;
        throw outErr;
      }
    }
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
    return Object.freeze({
      ok: true, dry_run: false, apply_id: applyId, audit_persisted: true,
      destinations: Object.freeze(results)
    });
  } finally {
    for (const item of lockedEntries.reverse()) {
      if (item.qFdRef.fd !== undefined) { try { fs.closeSync(item.qFdRef.fd); } catch (_) { /* best effort */ } }
      try { item.session.close(); } catch (_) { /* best effort */ }
    }
    for (const f of fences.reverse()) { try { f.close(); } catch (_) { /* best effort */ } }
    if (runLock) { try { runLock.close({ unlink: outcomeRecorded }); } catch (_) { /* best effort */ } }
  }
}

module.exports = Object.freeze({
  ARCHIVE_LEAF_RE,
  ARCHIVE_JOURNAL_LEAF,
  ARCHIVE_JOURNAL_TMP_LEAF,
  ARCHIVE_QUARANTINE_DIR_PREFIX,
  openArchiveUnlinkJournal,
  openArchiveUnlinkJournalAsync,
  unlinkPinnedRegularFile,
  unlinkPinnedArchivePoint,
  unlinkPinnedArchivePointAsync,
  recoverArchiveQuarantine
});
