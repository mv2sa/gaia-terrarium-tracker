'use strict';

// EV-03C Keeper Continuity Service
//
// Standalone authority core for the keeper-continuity event log.
// Contract: docs/backup-restore-semantics.md §"Evergreen EV-03 keeper continuity manifest v2"
//
// Authority path: <notesDir>/keeper-continuity/events.json  (outside <notesDir>/auth)
// Lock path:      <notesDir>/keeper-continuity/events.json.mutation-lock
//
// Public API:
//   createKeeperContinuityService(options) → service
//     service.snapshot()                     → Promise<{ events, generatedAt }>
//     service.previewMerge(incomingEvents)   → Promise<{ added, conflicts, noOps, wouldExceedCap }>
//     service.applyMerge(incomingEvents)     → Promise<{ added, noOps }>
//     service.exportSnapshot(generatedAt?)   → Promise<Buffer> (wire manifest JSON)
//
// Dependencies injected (never imported):
//   fs, path, withFileMutationLock, writeFileAtomicDurable
//
// No auth imports; no auth directory creation.

const path = require('path');
const fs = require('fs');
const { withFileMutationLock } = require('../fs-mutation-lock');
const { writeFileAtomicDurable } = require('../atomic-write');
const {
  validateAuthorityDocument,
  validateWireManifest,
  validateEvent,
  emptyAuthority,
  mergeEvents,
  serializeDocument,
  checkDuplicateJsonKeys,
  isInstant,
  WIRE_FORMAT,
  WIRE_VERSION,
  WIRE_SCOPE,
  MAX_EVENTS,
} = require('../keeper-continuity-schema');

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const AUTHORITY_FILE_NAME = 'events.json';
const LOCK_FILE_NAME = 'events.json.mutation-lock';
const RESERVATIONS_FILE_NAME = 'reservations.json';
const RESERVATIONS_FORMAT = 'terrarium-tracker-keeper-continuity-reservations';
const RESERVATIONS_VERSION = 1;

/**
 * Resolve the authority file path from the notesDir.
 * @param {string} notesDir
 * @returns {string}
 */
function authorityFilePath(notesDir) {
  return path.join(notesDir, 'keeper-continuity', AUTHORITY_FILE_NAME);
}

/**
 * Resolve the lock file path from the notesDir.
 * @param {string} notesDir
 * @returns {string}
 */
function lockFilePath(notesDir) {
  return path.join(notesDir, 'keeper-continuity', LOCK_FILE_NAME);
}
function reservationsFilePath(notesDir) { return path.join(notesDir, 'keeper-continuity', RESERVATIONS_FILE_NAME); }
function sameEvent(a, b) { return a && b && ['event_id', 'timestamp', 'transition', 'actor_label', 'subject_label'].every(k => a[k] === b[k]); }
function emptyReservations() { return { format: RESERVATIONS_FORMAT, version: RESERVATIONS_VERSION, reservations: [] }; }
function validateReservationDocument(doc) {
  if (!doc || Array.isArray(doc) || Object.keys(doc).length !== 3 || doc.format !== RESERVATIONS_FORMAT || doc.version !== RESERVATIONS_VERSION || !Array.isArray(doc.reservations) || doc.reservations.length > MAX_EVENTS) throw new Error('Invalid keeper continuity reservations document.');
  const ids = new Set(); for (const event of doc.reservations) { validateEvent(event, 'reservation'); if (ids.has(event.event_id)) throw new Error('Duplicate keeper continuity reservation.'); ids.add(event.event_id); }
  return doc;
}
function readReservations(filePath, fsImpl) {
  let stat; try { stat = fsImpl.lstatSync(filePath); } catch (err) { if (err.code === 'ENOENT') return emptyReservations(); throw err; }
  if (stat.isSymbolicLink()) throw symlinkError();
  const raw = fsImpl.readFileSync(filePath);
  let text; try { text = new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch (_) { throw new Error('Keeper continuity reservations are not valid UTF-8.'); }
  checkDuplicateJsonKeys(text); return validateReservationDocument(JSON.parse(text));
}
function writeReservations(filePath, doc, fsImpl, writeDurable) { writeDurable(fsImpl, filePath, serializeDocument(doc), { mode: 0o600 }); }

function assertSafePath(notesDir, fsImpl) {
  const resolved = path.resolve(notesDir);
  let current = path.parse(resolved).root;
  for (const component of path.relative(current, resolved).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try { if (fsImpl.lstatSync(current).isSymbolicLink()) throw symlinkError(); }
    catch (err) { if (err.code !== 'ENOENT') throw err; break; }
  }
  const keeperDir = path.join(resolved, 'keeper-continuity');
  try { if (fsImpl.lstatSync(keeperDir).isSymbolicLink()) throw symlinkError(); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
}
function symlinkError() { return Object.assign(new Error('Keeper continuity path must not contain symlinks.'), { code: 'KEEPER_CONTINUITY_SYMLINK' }); }

/**
 * Read and validate the authority document from disk.
 * ENOENT → canonical empty document.
 * Symlinks are rejected.
 * Malformed JSON, duplicate keys, unsupported versions, or structural violations throw.
 *
 * @param {string} filePath   absolute path to events.json
 * @param {object} fsImpl     injectable fs implementation
 * @returns {{ format, version, events }}
 */
function readAuthority(filePath, fsImpl) {
  let stat;
  try {
    stat = fsImpl.lstatSync(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') return emptyAuthority();
    throw err;
  }

  if (stat.isSymbolicLink()) {
    const err = new Error('Keeper continuity authority file must not be a symlink.');
    err.code = 'KEEPER_CONTINUITY_SYMLINK';
    throw err;
  }

  const rawBuffer = fsImpl.readFileSync(filePath);

  // Validate UTF-8 using a fatal decoder — any invalid byte sequence throws
  // instead of substituting U+FFFD.
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rawBuffer);
  } catch (_) {
    throw new Error('Keeper continuity authority file is not valid UTF-8.');
  }

  // Reject duplicate JSON keys before parsing for structure.
  checkDuplicateJsonKeys(text);

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Keeper continuity authority file contains invalid JSON: ${err.message}`);
  }

  // Full structural validation.
  validateAuthorityDocument(parsed);
  return parsed;
}

/**
 * Write the authority document atomically with mode 0600.
 * Parent directory must already exist (created by the lock acquisition path in
 * withFileMutationLock which calls mkdirSync(dirname(lock), { recursive: true })).
 *
 * @param {string} filePath
 * @param {object} doc
 * @param {object} fsImpl
 * @param {Function} writeDurableFn  injected writeFileAtomicDurable implementation
 */
function writeAuthority(filePath, doc, fsImpl, writeDurableFn) {
  writeDurableFn(fsImpl, filePath, serializeDocument(doc), { mode: 0o600 });
}

function validateIncomingEvents(incomingEvents, caller) {
  const seenIds = new Map();
  for (let i = 0; i < incomingEvents.length; i++) {
    validateEvent(incomingEvents[i], `${caller} incoming events[${i}]`);
    const id = incomingEvents[i].event_id;
    const content = JSON.stringify(incomingEvents[i]);
    if (seenIds.has(id)) {
      const err = new Error(
        `${caller}: incoming events contain duplicate event_id "${id}".`
      );
      err.code = 'KEEPER_CONTINUITY_DUPLICATE_INCOMING_ID';
      err.event_id = id;
      throw err;
    }
    seenIds.set(id, content);
  }
}

function createReservationOperations({
  reservationsPath, authorityPath, fsImpl, writeDurable,
  readCurrent, queued, locked, crashInjector
}) {
  function reserveEvent(event) { return queued(() => locked(() => {
    validateEvent(event, 'reservation'); const doc = readCurrent(); const reservations = readReservations(reservationsPath, fsImpl);
    const held = reservations.reservations.find(item => item.event_id === event.event_id);
    if (held) { if (!sameEvent(held, event)) throw Object.assign(new Error('Keeper continuity reservation conflict.'), { code: 'KEEPER_CONTINUITY_CONFLICT' }); return event; }
    const published = doc.events.find(item => item.event_id === event.event_id);
    if (published) { if (!sameEvent(published, event)) throw Object.assign(new Error('Keeper continuity event conflict.'), { code: 'KEEPER_CONTINUITY_CONFLICT' }); return event; }
    if (new Set([...doc.events, ...reservations.reservations].map(item => item.event_id)).size >= MAX_EVENTS) throw Object.assign(new Error('Keeper continuity capacity exceeded.'), { code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' });
    writeReservations(reservationsPath, { ...reservations, reservations: [...reservations.reservations, event] }, fsImpl, writeDurable); return event;
  })); }
  function publishReservedEvent(event) { return queued(() => locked(() => {
    validateEvent(event, 'reservation'); const doc = readCurrent(); const reservations = readReservations(reservationsPath, fsImpl); const held = reservations.reservations.find(item => item.event_id === event.event_id); const published = doc.events.find(item => item.event_id === event.event_id);
    if (published && !sameEvent(published, event)) throw Object.assign(new Error('Keeper continuity event conflict.'), { code: 'KEEPER_CONTINUITY_CONFLICT' });
    if (!held) { if (published) return event; throw Object.assign(new Error('Keeper continuity reservation conflict.'), { code: 'KEEPER_CONTINUITY_CONFLICT' }); }
    if (!sameEvent(held, event)) throw Object.assign(new Error('Keeper continuity reservation conflict.'), { code: 'KEEPER_CONTINUITY_CONFLICT' });
    if (!published) writeAuthority(authorityPath, { ...doc, events: mergeEvents(doc.events, [event]) }, fsImpl, writeDurable);
    crashInjector('after_continuity_authority_write'); writeReservations(reservationsPath, { ...reservations, reservations: reservations.reservations.filter(item => item.event_id !== event.event_id) }, fsImpl, writeDurable); return event;
  })); }
  function cancelReservation(event) { return queued(() => locked(() => { const reservations = readReservations(reservationsPath, fsImpl); const held = reservations.reservations.find(item => item.event_id === event.event_id); if (!held) return; if (!sameEvent(held, event)) throw Object.assign(new Error('Keeper continuity reservation conflict.'), { code: 'KEEPER_CONTINUITY_CONFLICT' }); writeReservations(reservationsPath, { ...reservations, reservations: reservations.reservations.filter(item => item.event_id !== event.event_id) }, fsImpl, writeDurable); })); }
  function reconcileReservations(owned) { return queued(() => locked(() => { const doc = readCurrent(); const reservations = readReservations(reservationsPath, fsImpl); const owners = Array.isArray(owned) ? owned : Object.values(owned || {}); const kept = reservations.reservations.filter(item => { const published = doc.events.find(event => event.event_id === item.event_id); const owner = owners.find(event => event.event_id === item.event_id); if ((published && !sameEvent(published, item)) || (owner && !sameEvent(owner, item))) throw Object.assign(new Error('Keeper continuity reservation conflict.'), { code: 'KEEPER_CONTINUITY_CONFLICT' }); return !published && owner; }); if (kept.length !== reservations.reservations.length) writeReservations(reservationsPath, { ...reservations, reservations: kept }, fsImpl, writeDurable); return kept; })); }
  return { reserveEvent, publishReservedEvent, cancelReservation, reconcileReservations };
}

function createSnapshotExporter({ readCurrent, clock, queued }) {
  return function exportSnapshot(generatedAt) {
    return queued(() => {
      const at = generatedAt !== undefined ? generatedAt : clock().toISOString();
      if (!isInstant(at)) {
        throw new Error('exportSnapshot: generatedAt must be a strict UTC millisecond instant.');
      }
      const doc = readCurrent();
      const manifest = {
        format: WIRE_FORMAT,
        version: WIRE_VERSION,
        archive_scope: WIRE_SCOPE,
        generated_at: at,
        events: doc.events
      };
      validateWireManifest(manifest);
      return serializeDocument(manifest);
    });
  };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a keeper continuity service instance.
 *
 * @param {object} options
 * @param {string}   options.notesDir             Absolute path to the notes directory.
 * @param {object}  [options.fs]                  Injectable fs (defaults to Node's fs).
 * @param {Function}[options.withLock]             Injectable withFileMutationLock.
 * @param {Function}[options.writeDurable]         Injectable writeFileAtomicDurable.
 * @param {Function}[options.clock]                Injectable clock: () => Date (for generatedAt).
 * @returns {object} service
 */
function createKeeperContinuityService(options = {}) {
  const {
    notesDir,
    fs: fsImpl = fs,
    withLock = withFileMutationLock,
    writeDurable = writeFileAtomicDurable,
    clock = () => new Date(),
    crashInjector = () => {},
  } = options;

  if (!notesDir || typeof notesDir !== 'string') {
    throw new Error('Keeper continuity service requires a notesDir string.');
  }

  const authorityPath = authorityFilePath(notesDir);
  const lockPath = lockFilePath(notesDir);
  const reservationsPath = reservationsFilePath(notesDir);

  // Single in-process serialization queue — all operations are appended here.
  let queue = Promise.resolve();

  function queued(work) {
    const result = queue.then(work);
    // Never let a rejection propagate into unrelated work items.
    queue = result.then(() => undefined, () => undefined);
    return result;
  }

  // ---------------------------------------------------------------------------
  // Core read (always fresh)
  // ---------------------------------------------------------------------------

  /**
   * Read the current authority document (fresh read, no lock).
   * @returns {{ format, version, events }}
   */
  function readCurrent() {
    assertSafePath(notesDir, fsImpl);
    return readAuthority(authorityPath, fsImpl);
  }
  function locked(work) { return assertSafePath(notesDir, fsImpl), withLock(lockPath, work, { fsImpl }); }
  const { reserveEvent, publishReservedEvent, cancelReservation, reconcileReservations } =
    createReservationOperations({
      reservationsPath, authorityPath, fsImpl, writeDurable,
      readCurrent, queued, locked, crashInjector
    });

  // ---------------------------------------------------------------------------
  // snapshot()
  // ---------------------------------------------------------------------------

  /**
   * Return a point-in-time snapshot of the current authority events.
   * @returns {Promise<{ events: Array, generatedAt: string }>}
   */
  function snapshot() {
    return queued(() => {
      const doc = readCurrent();
      return { events: doc.events, generatedAt: clock().toISOString() };
    });
  }

  // ---------------------------------------------------------------------------
  // previewMerge(incomingEvents)
  // ---------------------------------------------------------------------------

  /**
   * Preview the result of merging `incomingEvents` into the current authority
   * without writing anything.
   *
   * Returns:
   *   added          – events that would be newly added
   *   conflicts      – events whose event_id already exists with different content
   *   noOps          – events that are exact duplicates (idempotent, no change)
   *   wouldExceedCap – true when the merge would push past MAX_EVENTS
   *
   * @param {Array} incomingEvents  pre-validated event objects
   * @returns {Promise<{ added: Array, conflicts: Array, noOps: Array, wouldExceedCap: boolean }>}
   */
  function previewMerge(incomingEvents) {
    return queued(() => {
      if (!Array.isArray(incomingEvents)) {
        throw new Error('previewMerge: incomingEvents must be an array.');
      }

      // Validate and deduplicate incoming events before any classification.
      validateIncomingEvents(incomingEvents, 'previewMerge');

      const doc = readCurrent();
      const existing = doc.events;
      const byId = new Map(existing.map(e => [e.event_id, e]));

      const added = [];
      const conflicts = [];
      const noOps = [];

      for (const event of incomingEvents) {
        const prior = byId.get(event.event_id);
        if (prior) {
          if (
            prior.timestamp !== event.timestamp ||
            prior.transition !== event.transition ||
            prior.actor_label !== event.actor_label ||
            prior.subject_label !== event.subject_label
          ) {
            conflicts.push(event);
          } else {
            noOps.push(event);
          }
        } else {
          added.push(event);
        }
      }

      const reservations = readReservations(reservationsPath, fsImpl);
      const wouldExceedCap = new Set([...existing, ...reservations.reservations, ...added].map(item => item.event_id)).size > MAX_EVENTS;
      return { added, conflicts, noOps, wouldExceedCap };
    });
  }

  // ---------------------------------------------------------------------------
  // applyMerge(incomingEvents)
  // ---------------------------------------------------------------------------

  /**
   * Apply `incomingEvents` into the authority under the install-scoped file-mutation lock.
   * Steps (all under the lock):
   *  1. Fresh read + full merged-document validation.
   *  2. Classify: no-ops pass through, conflicts or cap violations throw.
   *  3. If any events would be added, write atomically with mode 0600.
   *
   * Returns { added, noOps } counts.
   *
   * @param {Array} incomingEvents  pre-validated event objects
   * @returns {Promise<{ added: number, noOps: number }>}
   */
  function applyMerge(incomingEvents) {
    return queued(() =>
      (assertSafePath(notesDir, fsImpl), withLock(lockPath, () => {
        if (!Array.isArray(incomingEvents)) {
          throw new Error('applyMerge: incomingEvents must be an array.');
        }

        // Validate and deduplicate incoming events before mutation.
        validateIncomingEvents(incomingEvents, 'applyMerge');

        // Fresh read under lock.
        const doc = readCurrent();

        // Attempt merge — throws on conflict or cap violation.
        const reservations = readReservations(reservationsPath, fsImpl);
        if (incomingEvents.some(event => reservations.reservations.some(item => item.event_id === event.event_id))) throw Object.assign(new Error('Keeper continuity event is reserved.'), { code: 'KEEPER_CONTINUITY_CONFLICT' });
        const merged = mergeEvents(doc.events, incomingEvents);
        if (new Set([...merged, ...reservations.reservations].map(item => item.event_id)).size > MAX_EVENTS) throw Object.assign(new Error('Keeper continuity capacity exceeded.'), { code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' });

        const noOps = incomingEvents.length - (merged.length - doc.events.length);
        const addedCount = merged.length - doc.events.length;

        if (addedCount > 0) {
          // Revalidate the full merged document before writing.
          const newDoc = { format: doc.format, version: doc.version, events: merged };
          validateAuthorityDocument(newDoc);

          // Ensure parent directory exists (lock acquisition already does mkdirSync for
          // the lock parent, which is the same keeper-continuity directory).
          const dir = path.dirname(authorityPath);
          fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });

          writeAuthority(authorityPath, newDoc, fsImpl, writeDurable);
        }

        return { added: addedCount, noOps };
      }, { fsImpl }))
    );
  }

  function applyMergeAtBoundary(incomingEvents, persistBoundary) {
    return queued(() => locked(async () => {
      if (!Array.isArray(incomingEvents) || typeof persistBoundary !== 'function') {
        throw new Error('applyMergeAtBoundary requires events and a boundary callback.');
      }
      validateIncomingEvents(incomingEvents, 'applyMergeAtBoundary');
      const doc = readCurrent(); const reservations = readReservations(reservationsPath, fsImpl);
      if (incomingEvents.some(event => reservations.reservations.some(item => item.event_id === event.event_id))) {
        throw Object.assign(new Error('Keeper continuity event is reserved.'), { code: 'KEEPER_CONTINUITY_CONFLICT' });
      }
      const merged = mergeEvents(doc.events, incomingEvents);
      if (new Set([...merged, ...reservations.reservations].map(item => item.event_id)).size > MAX_EVENTS) {
        throw Object.assign(new Error('Keeper continuity capacity exceeded.'), { code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' });
      }
      const added = merged.length - doc.events.length; const noOps = incomingEvents.length - added;
      if (added > 0) {
        const next = { format: doc.format, version: doc.version, events: merged };
        validateAuthorityDocument(next); await persistBoundary(); writeAuthority(authorityPath, next, fsImpl, writeDurable);
      }
      return { added, noOps };
    }));
  }

  const exportSnapshot = createSnapshotExporter({ readCurrent, clock, queued });

  // ---------------------------------------------------------------------------
  // Return the public service API
  // ---------------------------------------------------------------------------

  return { snapshot, previewMerge, applyMerge, applyMergeAtBoundary, exportSnapshot, reserveEvent, publishReservedEvent, cancelReservation, reconcileReservations };
}

module.exports = { createKeeperContinuityService };
