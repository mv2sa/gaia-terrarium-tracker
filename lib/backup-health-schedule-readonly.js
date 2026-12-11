'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const { openPrivateStagingRoot, assertRootPlacement } = require('./backup-managed-export-staging');
const {
  JOURNAL_FILE, JOURNAL_TEMP, RESTORE_FENCE_FILE, MAX_JOURNAL_BYTES,
  validateState, readExactPrivateFile, sameRootIdentity, closePinnedRoot
} = require('./backup-schedule-journal');

const UNAVAILABLE = 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE';

function result(ok, stateDirExists, state, restoreFenceMarker, reason) {
  return Object.freeze({ ok, stateDirExists, state, restoreFenceMarker, reason });
}

function exists(fsImpl, filePath) {
  try {
    fsImpl.lstatSync(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function readScheduleJournalReadOnly({
  stateDir, fs: fsImpl = defaultFs, path: pathImpl = defaultPath,
  effectiveUid = () => process.getuid()
}) {
  let root;
  try {
    root = openPrivateStagingRoot(fsImpl, pathImpl, stateDir, false);
  } catch (_) {
    // The staging helper masks open errors, so identify an absent target separately.
    try { fsImpl.lstatSync(stateDir); } catch (probeError) {
      if (probeError?.code === 'ENOENT') return result(true, false, null, false, null);
    }
    return result(false, true, null, false, UNAVAILABLE);
  }
  let marker = false;
  let answer;
  try {
    const anchored = name => `/proc/self/fd/${root.fd}/${name}`;
    marker = exists(fsImpl, anchored(RESTORE_FENCE_FILE));
    if (exists(fsImpl, anchored(JOURNAL_TEMP))) {
      answer = result(false, true, null, marker, 'BACKUP_SCHEDULE_JOURNAL_TEMP_PRESENT');
    } else if (!exists(fsImpl, anchored(JOURNAL_FILE))) {
      answer = result(true, true, null, marker, null);
    } else {
      const uid = effectiveUid();
      const { bytes } = readExactPrivateFile(fsImpl, anchored(JOURNAL_FILE), uid, MAX_JOURNAL_BYTES, UNAVAILABLE);
      const state = validateState(JSON.parse(bytes.toString('utf8')), uid);
      if (!state || !sameRootIdentity(state.rootIdentity, root.identity) ||
          !Buffer.from(`${JSON.stringify(state)}\n`).equals(bytes)) throw new Error(UNAVAILABLE);
      assertRootPlacement(fsImpl, root);
      answer = result(true, true, state, marker, null);
    }
  } catch (_) {
    answer = result(false, true, null, marker, UNAVAILABLE);
  } finally {
    try { closePinnedRoot(fsImpl, root); } catch (_) {
      answer = result(false, true, null, marker, UNAVAILABLE);
    }
  }
  return answer;
}

module.exports = Object.freeze({ readScheduleJournalReadOnly });
