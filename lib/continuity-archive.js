'use strict';

// EV-03C Keeper Continuity Archive Helper
//
// Produces and classifies the keeper_continuity manifest-v2 ZIP archive:
//   - classifyKeeperContinuityArchive(source, options) → Promise<{ kind, manifest? }>
//       Returns { kind: 'keeper_continuity', manifest } when the archive is
//       a well-formed, closed, strict EV-03C archive.  All other cases return
//       { kind } without mutation: 'not_archive', 'not_continuity', or 'invalid'
//       with a `code` and human-readable `reason`.
//   - importKeeperContinuityArchive(source, options)
//       → Promise<{ events, added, noOps, conflicts, wouldExceedCap }>
//       Preview-only (no write): classifies, validates closure, reads the
//       manifest, previews the merge against the continuity service.
//   - applyKeeperContinuityArchive(source, continuityService)
//       → Promise<{ added, noOps }>
//       Full apply: repeats archive validation + full preflight under the
//       service's own locked applyMerge.
//
// Dependency injection: archive-helper for ZIP I/O, keeper-continuity-schema
// for validation.  Never imports auth, local-auth, or owner-authority.
//
// Contract: docs/backup-restore-semantics.md §"Evergreen EV-03 keeper continuity manifest v2"

const {
  createZipBuffer,
  listZipEntries,
  readZipEntryBuffer,
} = require('./archive-helper');
const {
  parseStrictJson,
  validateWireManifest,
  WIRE_SCOPE,
} = require('./keeper-continuity-schema');

const MANIFEST_ENTRY = 'backup-manifest.json';
const LIMITS = Object.freeze({
  maxEntries: 5000,
  maxEntryBytes: 50 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
});

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

async function buildKeeperContinuityArchiveForEvents({ continuityService, eventIds, generatedAt }) {
  if (!continuityService || typeof continuityService.snapshot !== 'function') {
    throw new Error('buildKeeperContinuityArchiveForEvents: continuityService with snapshot is required.');
  }
  if (!Array.isArray(eventIds) || eventIds.length > 10000 || new Set(eventIds).size !== eventIds.length) {
    throw Object.assign(new Error('Keeper continuity export event IDs must be unique and contain at most 10,000 IDs.'), { code: 'KEEPER_CONTINUITY_EXPORT_IDS_INVALID' });
  }
  const snapshot = await continuityService.snapshot();
  const byId = new Map(snapshot.events.map(event => [event.event_id, event]));
  const events = eventIds.map(id => byId.get(id));
  if (events.some(event => !event)) {
    throw Object.assign(new Error('Keeper continuity export contains an unknown event ID.'), { code: 'KEEPER_CONTINUITY_EXPORT_EVENT_NOT_FOUND' });
  }
  events.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.event_id.localeCompare(b.event_id));
  const manifest = {
    format: 'terrarium-tracker-backup', version: 2, archive_scope: WIRE_SCOPE,
    generated_at: generatedAt || snapshot.generatedAt, events
  };
  validateWireManifest(manifest);
  const result = await createZipBuffer([{ name: MANIFEST_ENTRY, buffer: Buffer.from(JSON.stringify(manifest), 'utf8') }]);
  return result;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/**
 * Classify an archive source as keeper_continuity, not_archive, not_continuity, or invalid.
 *
 * Checks:
 *   1. Must be a valid ZIP (otherwise → not_archive).
 *   2. Must contain exactly one entry that is not a directory or symlink,
 *      and that entry must be `backup-manifest.json` (otherwise → not_continuity).
 *   3. That entry's content must be strict UTF-8 JSON with no duplicate keys,
 *      pass validateWireManifest(), and have archive_scope === 'keeper_continuity'
 *      (otherwise → invalid with code + reason).
 *
 * @param {Buffer|string} source  Buffer or filesystem path to the ZIP file
 * @param {object} [options]
 * @param {object} [options.limits]  Override default size limits
 * @returns {Promise<{ kind: string, manifest?: object, code?: string, reason?: string }>}
 */
async function classifyKeeperContinuityArchive(source, options = {}) {
  const limits = options.limits || LIMITS;

  // Step 1: list ZIP entries
  let entries;
  try {
    entries = await listZipEntries(source, { limits });
  } catch (error) {
    if (
      error.code === 'INVALID_SOURCE' ||
      /not a zip|central directory|invalid zip/i.test(String(error.message))
    ) {
      return { kind: 'not_archive' };
    }
    if (error.code === 'SYMLINK_ENTRY') {
      return { kind: 'invalid', code: 'KEEPER_CONTINUITY_CLOSURE_INVALID', reason: error.message };
    }
    throw error;
  }

  // Step 2: the closure is exactly one entry, and it must be a regular manifest.
  if (entries.length !== 1 || entries[0].isDirectory || entries[0].isSymlink || entries[0].name !== MANIFEST_ENTRY) {
    // Could be a v1, protected, or entirely different archive — not a continuity archive.
    return { kind: 'not_continuity' };
  }
  // Step 3: read, parse, and validate the manifest
  const raw = await readZipEntryBuffer(source, MANIFEST_ENTRY, { limits });

  let manifest;
  try {
    manifest = parseStrictJson(raw);
  } catch (error) {
    return { kind: 'invalid', code: 'KEEPER_CONTINUITY_MANIFEST_INVALID', reason: error.message };
  }

  // Before full validation: check format/version/scope to distinguish v1 and EV-02 archives.
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    manifest.format !== 'terrarium-tracker-backup' ||
    manifest.version !== 2 ||
    manifest.archive_scope !== WIRE_SCOPE
  ) {
    return { kind: 'not_continuity' };
  }

  // Full structural validation.
  try {
    validateWireManifest(manifest);
  } catch (error) {
    return { kind: 'invalid', code: 'KEEPER_CONTINUITY_MANIFEST_INVALID', reason: error.message };
  }

  return { kind: 'keeper_continuity', manifest, entries };
}

// ---------------------------------------------------------------------------
// Preview (no write)
// ---------------------------------------------------------------------------

/**
 * Preview what applying the archive would do, without writing.
 * Repeats full archive validation then delegates to the continuity service's previewMerge.
 *
 * @param {Buffer|string} source
 * @param {object} continuityService
 * @param {object} [options]
 * @returns {Promise<{
 *   eventCount: number,
 *   added: Array,
 *   noOps: Array,
 *   conflicts: Array,
 *   wouldExceedCap: boolean,
 *   resultCount: number
 * }>}
 */
async function previewKeeperContinuityArchive(source, continuityService, options = {}) {
  const classified = await classifyKeeperContinuityArchive(source, options);
  if (classified.kind !== 'keeper_continuity') {
    const code = classified.code || 'KEEPER_CONTINUITY_ARCHIVE_INVALID';
    const reason = classified.reason || `Archive is not a keeper_continuity archive (kind: ${classified.kind}).`;
    throw Object.assign(new Error(reason), { code });
  }

  const { manifest } = classified;
  const incomingEvents = manifest.events;

  const preview = await continuityService.previewMerge(incomingEvents);

  return {
    events: incomingEvents,
    eventCount: incomingEvents.length,
    added: preview.added,
    noOps: preview.noOps,
    conflicts: preview.conflicts,
    wouldExceedCap: preview.wouldExceedCap,
    resultCount: preview.noOps.length + preview.conflicts.length + preview.added.length,
  };
}

// ---------------------------------------------------------------------------
// Apply (writes)
// ---------------------------------------------------------------------------

/**
 * Apply the archive: repeats full archive validation, previews for conflicts/cap,
 * then calls the continuity service's locked applyMerge.
 * Rejects (before mutation) if there are conflicts or the cap would be exceeded.
 *
 * @param {Buffer|string} source
 * @param {object} continuityService
 * @param {object} [options]
 * @returns {Promise<{ added: number, noOps: number }>}
 */
async function applyKeeperContinuityArchive(source, continuityService, options = {}) {
  const classified = await classifyKeeperContinuityArchive(source, options);
  if (classified.kind !== 'keeper_continuity') {
    const code = classified.code || 'KEEPER_CONTINUITY_ARCHIVE_INVALID';
    const reason = classified.reason || `Archive is not a keeper_continuity archive (kind: ${classified.kind}).`;
    throw Object.assign(new Error(reason), { code });
  }

  const { manifest } = classified;
  const incomingEvents = manifest.events;

  // Full preflight: preview first to surface conflicts/cap before acquiring the write lock.
  const preview = await continuityService.previewMerge(incomingEvents);

  if (preview.conflicts.length > 0) {
    const firstConflict = preview.conflicts[0];
    const err = Object.assign(
      new Error(`Keeper continuity conflict: event_id "${firstConflict.event_id}" already exists with different content.`),
      { code: 'KEEPER_CONTINUITY_CONFLICT', conflicts: preview.conflicts }
    );
    throw err;
  }

  if (preview.wouldExceedCap) {
    throw Object.assign(
      new Error(`Keeper continuity cap exceeded: merging would exceed the 10,000-event cap.`),
      { code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' }
    );
  }

  // Acquire write lock + fresh read + revalidate + atomic write (all inside applyMerge).
  return continuityService.applyMerge(incomingEvents);
}

module.exports = {
  buildKeeperContinuityArchiveForEvents,
  classifyKeeperContinuityArchive,
  previewKeeperContinuityArchive,
  applyKeeperContinuityArchive,
};
