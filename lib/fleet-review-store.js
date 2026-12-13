'use strict';

const { createStateFile } = require('./keeper-ai/state-file');
const STATE_FILENAME = 'fleet-review-state.json';
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;

function fleetReviewStoreError() {
  return Object.assign(new Error('Fleet review state is unavailable.'), { code: 'FLEET_REVIEW_UNAVAILABLE', status: 503 });
}

function fleetReviewConflictError() {
  return Object.assign(new Error('Fleet review item changed before review could be saved.'), { code: 'FLEET_REVIEW_CONFLICT', status: 409 });
}

function validEntry(key, entry) {
  return entry && typeof entry === 'object' && !Array.isArray(entry) && entry.issue_key === key &&
    typeof entry.reviewed_at === 'number' && Number.isFinite(entry.reviewed_at) &&
    typeof entry.reviewed_by === 'string' && typeof entry.evidence_fingerprint === 'string' &&
    (entry.cleared_at === null || (typeof entry.cleared_at === 'number' && Number.isFinite(entry.cleared_at))) &&
    (entry.terrarium_id == null || typeof entry.terrarium_id === 'string') &&
    (entry.domain == null || typeof entry.domain === 'string') &&
    (entry.occurrence_generation === undefined || (Number.isInteger(entry.occurrence_generation) && entry.occurrence_generation >= 1)) &&
    entry.snapshot && typeof entry.snapshot === 'object' && !Array.isArray(entry.snapshot);
}

function prune(state, at) {
  let changed = false;
  const raiseFloor = value => {
    const floor = Math.max(state.generation_floor || 0, Number.isInteger(value) && value >= 1 ? value : 1);
    if (floor > (state.generation_floor || 0)) state.generation_floor = floor;
  };
  for (const [key, entry] of Object.entries(state.entries)) {
    if (entry.cleared_at !== null && at - entry.cleared_at > RETENTION_MS) {
      raiseFloor(entry.occurrence_generation); delete state.entries[key]; changed = true;
    }
  }
  const entries = Object.entries(state.entries);
  entries.sort((a, b) => {
    const ac = a[1].cleared_at, bc = b[1].cleared_at;
    if ((ac === null) !== (bc === null)) return ac === null ? 1 : -1;
    return (ac ?? a[1].reviewed_at) - (bc ?? b[1].reviewed_at) || Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0]));
  });
  for (const [key, entry] of entries.slice(0, Math.max(0, entries.length - MAX_ENTRIES))) {
    raiseFloor(entry.occurrence_generation); delete state.entries[key]; changed = true;
  }
  const occurrences = Object.entries(state.occurrences);
  for (const [key, occurrence] of occurrences) {
    if (!occurrence.active && at - occurrence.updated_at > RETENTION_MS) {
      raiseFloor(occurrence.generation); delete state.occurrences[key]; changed = true;
    }
  }
  const remaining = Object.entries(state.occurrences).sort((a, b) =>
    Number(a[1].active) - Number(b[1].active) || a[1].updated_at - b[1].updated_at);
  for (const [key, occurrence] of remaining.slice(0, Math.max(0, remaining.length - 1000))) {
    raiseFloor(occurrence.generation); delete state.occurrences[key]; changed = true;
  }
  return changed;
}

function createFleetReviewStore({ fs, path, crypto, notesDir, now = Date.now }) {
  const file = createStateFile({ fs, path, crypto, notesDir, filename: STATE_FILENAME, limit: 2 * 1024 * 1024 });
  let generation = 0;
  function readState() {
    try {
      const text = file.read();
      if (text === null) return { version: 1, entries: {}, occurrences: {} };
      const state = JSON.parse(text);
      if (!state || state.version !== 1 || !state.entries || typeof state.entries !== 'object' ||
          Array.isArray(state.entries) || !Object.entries(state.entries).every(([key, value]) => validEntry(key, value))) {
        throw new Error('Invalid state');
      }
      for (const entry of Object.values(state.entries)) entry.occurrence_generation ??= 1;
      state.occurrences ??= {};
      if (state.generation_floor !== undefined && (!Number.isInteger(state.generation_floor) || state.generation_floor < 0)) {
        throw new Error('Invalid generation floor');
      }
      if (typeof state.occurrences !== 'object' || Array.isArray(state.occurrences) ||
          !Object.values(state.occurrences).every(occ => occ && typeof occ.active === 'boolean' &&
            Number.isInteger(occ.generation) && occ.generation >= 1 && Number.isFinite(occ.updated_at) &&
            (occ.terrarium_id == null || typeof occ.terrarium_id === 'string') &&
            (occ.domain == null || typeof occ.domain === 'string'))) throw new Error('Invalid occurrences');
      return state;
    } catch { throw fleetReviewStoreError(); }
  }
  function writeState(state) {
    try { file.write(JSON.stringify(state)); } catch { throw fleetReviewStoreError(); }
  }
  function recordReview({ issueKey, evidenceFingerprint, actor, snapshot, occurrenceGeneration, requireActiveOccurrence = false, terrariumId, terrarium_id, domain, at = now() }) {
    const state = readState();
    const existing = Object.hasOwn(state.entries, issueKey) ? state.entries[issueKey] : null;
    const occ = Object.hasOwn(state.occurrences, issueKey) ? state.occurrences[issueKey] : null;
    if (requireActiveOccurrence && (!occ || occ.active !== true)) throw fleetReviewConflictError();
    if (occurrenceGeneration !== undefined) {
      if (occ && (!occ.active || occ.generation !== occurrenceGeneration)) throw fleetReviewConflictError();
      if (!occ && existing && occurrenceGeneration !== (existing.occurrence_generation || 1) + (existing.cleared_at != null ? 1 : 0)) {
        throw fleetReviewConflictError();
      }
    }
    const entry = { issue_key: issueKey, reviewed_at: at, reviewed_by: actor,
      evidence_fingerprint: evidenceFingerprint, cleared_at: null, snapshot,
      occurrence_generation: state.occurrences[issueKey]?.generation ?? occurrenceGeneration ?? ((existing?.occurrence_generation || 1) + (existing?.cleared_at != null ? 1 : 0)),
      terrarium_id: terrariumId ?? terrarium_id ?? existing?.terrarium_id ?? null, domain: domain ?? existing?.domain ?? null };
    if (!validEntry(issueKey, entry) || typeof issueKey !== 'string' || !issueKey) throw fleetReviewStoreError();
    Object.defineProperty(state.entries, issueKey, { value: entry, enumerable: true, configurable: true, writable: true });
    prune(state, at);
    writeState(state);
    generation++;
    return entry;
  }
  function reconcileConditions(conditionStatesByKey, options = {}) {
    const { expectedGeneration, expectedEpoch, currentEpoch, evaluatedDomainsByTerrarium = {}, metaByKey = {}, at = now() } = options;
    const state = readState();
    let changed = false;
    const disappeared = (key, entry) => entry.terrarium_id && entry.domain &&
      evaluatedDomainsByTerrarium[entry.terrarium_id]?.includes(entry.domain) && !Object.hasOwn(conditionStatesByKey, key);
    for (const [key, entry] of Object.entries(state.entries)) {
      if (entry.cleared_at === null && (conditionStatesByKey[key] === 'resolved' || disappeared(key, entry))) {
        entry.cleared_at = at; changed = true;
      }
    }
    for (const [key, status] of Object.entries(conditionStatesByKey)) {
      if (status !== 'active' && status !== 'resolved') continue;
      let occurrence = Object.hasOwn(state.occurrences, key) ? state.occurrences[key] : null;
      if (!occurrence) {
        const prevEntry = Object.hasOwn(state.entries, key) ? state.entries[key] : null;
        let baseGen;
        if (prevEntry && prevEntry.cleared_at === null) {
          baseGen = prevEntry.occurrence_generation || 1;
        } else {
          const floor = Math.max(prevEntry?.occurrence_generation || 0, state.generation_floor || 0);
          baseGen = status === 'active' ? floor + 1 : Math.max(1, floor);
        }
        occurrence = { active: status === 'active', generation: baseGen, updated_at: at,
          terrarium_id: metaByKey[key]?.terrarium_id ?? prevEntry?.terrarium_id ?? null,
          domain: metaByKey[key]?.domain ?? prevEntry?.domain ?? null };
        Object.defineProperty(state.occurrences, key, { value: occurrence, enumerable: true, configurable: true, writable: true });
        changed = true;
      } else if (occurrence.active !== (status === 'active')) {
        occurrence.active = status === 'active';
        if (occurrence.active) occurrence.generation++;
        occurrence.updated_at = at; changed = true;
      }
      for (const field of ['terrarium_id', 'domain']) {
        if (metaByKey[key]?.[field] != null && occurrence[field] !== metaByKey[key][field]) {
          occurrence[field] = metaByKey[key][field]; changed = true;
        }
      }
    }
    for (const [key, occurrence] of Object.entries(state.occurrences)) {
      if (occurrence.active && disappeared(key, occurrence)) {
        occurrence.active = false; occurrence.updated_at = at; changed = true;
      }
    }
    changed = prune(state, at) || changed;
    if ((expectedGeneration !== undefined && expectedGeneration !== generation) ||
        (expectedEpoch !== undefined && typeof currentEpoch === 'function' && currentEpoch() !== expectedEpoch)) {
      return { applied: false, state: readState() };
    }
    if (changed) { writeState(state); generation++; }
    return { applied: true, state };
  }
  function reconcileActiveKeys(activeKeySet, at = now()) {
    const state = readState();
    const states = Object.fromEntries(Object.keys(state.entries).filter(key => !activeKeySet.has(key)).map(key => [key, 'resolved']));
    return reconcileConditions(states, { at }).state;
  }
  return { readState, recordReview, reconcileActiveKeys, reconcileConditions, getGeneration: () => generation };
}

module.exports = { createFleetReviewStore, STATE_FILENAME, RETENTION_MS };
