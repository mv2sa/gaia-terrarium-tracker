'use strict';

const { createStateFile } = require('./keeper-ai/state-file');
const STATE_FILENAME = 'fleet-review-state.json';
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;

function fleetReviewStoreError() {
  return Object.assign(new Error('Fleet review state is unavailable.'), { code: 'FLEET_REVIEW_UNAVAILABLE', status: 503 });
}

function validEntry(key, entry) {
  return entry && typeof entry === 'object' && !Array.isArray(entry) && entry.issue_key === key &&
    typeof entry.reviewed_at === 'number' && Number.isFinite(entry.reviewed_at) &&
    typeof entry.reviewed_by === 'string' && typeof entry.evidence_fingerprint === 'string' &&
    (entry.cleared_at === null || (typeof entry.cleared_at === 'number' && Number.isFinite(entry.cleared_at))) &&
    entry.snapshot && typeof entry.snapshot === 'object' && !Array.isArray(entry.snapshot);
}

function prune(state, at) {
  let changed = false;
  for (const [key, entry] of Object.entries(state.entries)) {
    if (entry.cleared_at !== null && at - entry.cleared_at > RETENTION_MS) {
      delete state.entries[key]; changed = true;
    }
  }
  const entries = Object.entries(state.entries);
  entries.sort((a, b) => {
    const ac = a[1].cleared_at, bc = b[1].cleared_at;
    if ((ac === null) !== (bc === null)) return ac === null ? 1 : -1;
    return (ac ?? a[1].reviewed_at) - (bc ?? b[1].reviewed_at) || Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0]));
  });
  for (const [key] of entries.slice(0, Math.max(0, entries.length - MAX_ENTRIES))) {
    delete state.entries[key]; changed = true;
  }
  return changed;
}

function createFleetReviewStore({ fs, path, crypto, notesDir, now = Date.now }) {
  const file = createStateFile({ fs, path, crypto, notesDir, filename: STATE_FILENAME, limit: 2 * 1024 * 1024 });
  function readState() {
    try {
      const text = file.read();
      if (text === null) return { version: 1, entries: {} };
      const state = JSON.parse(text);
      if (!state || state.version !== 1 || !state.entries || typeof state.entries !== 'object' ||
          Array.isArray(state.entries) || !Object.entries(state.entries).every(([key, value]) => validEntry(key, value))) {
        throw new Error('Invalid state');
      }
      return state;
    } catch { throw fleetReviewStoreError(); }
  }
  function writeState(state) {
    try { file.write(JSON.stringify(state)); } catch { throw fleetReviewStoreError(); }
  }
  function recordReview({ issueKey, evidenceFingerprint, actor, snapshot, at = now() }) {
    const state = readState();
    const entry = { issue_key: issueKey, reviewed_at: at, reviewed_by: actor,
      evidence_fingerprint: evidenceFingerprint, cleared_at: null, snapshot };
    if (!validEntry(issueKey, entry) || typeof issueKey !== 'string' || !issueKey) throw fleetReviewStoreError();
    Object.defineProperty(state.entries, issueKey, { value: entry, enumerable: true, configurable: true, writable: true });
    prune(state, at);
    writeState(state);
    return entry;
  }
  function reconcileActiveKeys(activeKeySet, at = now()) {
    const state = readState();
    let changed = false;
    for (const [key, entry] of Object.entries(state.entries)) {
      if (entry.cleared_at === null && !activeKeySet.has(key)) { entry.cleared_at = at; changed = true; }
    }
    changed = prune(state, at) || changed;
    if (changed) writeState(state);
    return state;
  }
  return { readState, recordReview, reconcileActiveKeys };
}

module.exports = { createFleetReviewStore, STATE_FILENAME, RETENTION_MS };
