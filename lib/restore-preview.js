'use strict';

const fs = require('fs');
const path = require('path');
const { BACKUP_MANIFEST_ENTRY, BACKUP_FORMAT_VERSION, includeNotesRelativePath, isReservedOperationalRootName } = require('./backup-export');
const { sha256Hex } = require('./archive-helper');
const {
  readRestoreEntryBuffer: readZipEntryBuffer,
  listRestoreEntries: listZipEntries,
  hashRestoreEntry
} = require('./restore-archive-source');
const { isAuthProtectedPath, isMisplacedSecretPath } = require('./auth-data-protection');
const { residentCareTerrarium, careSnapshot, validateCareRestorePlan, retainedCareSnapshots, isCareRestoreValidationError } = require('./resident-care-backup');
const { bioactiveState } = require('./bioactive');
const { validateSelectiveManifest, parseSelectiveManifestBytes } = require('./backup-manifest-v2-validation');
const {
  assertRestoreApplyAllowed,
  validateSensorAuthorityRestorePreview
} = require('./backup-sensor-authority-restore');

const RESERVED_RESTORE_ROOTS = new Set([
  'scripts',
  '.venv',
  'cache',
  '.cache',
  'staging_photos',
  'misc',
  'observations',
  'diagnoses',
  'auth'
]);
const RESERVED_RESTORE_FILES = new Set([
  'setup-token.txt',
  'safety-acceptance.json',
  'onboarding-checklist.json'
]);
const REGISTRY_PUBLICATION_JOURNAL = 'terrariums.json.publication-journal';
const RESTORE_TERRARIUM_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const OBSERVATION_FILE_RE = /^\d{4}-\d{2}-\d{2}-observations\.jsonl$/;

// Snapshot the current on-disk state of an observation-log target so restore-apply can compare-and-swap
// under the shared observation lock: a concurrent live/Python append that lands after this snapshot but
// before the lock is acquired must be detected (conflict) rather than silently overwritten. Returns the
// baseline for observation files only; other files keep the plain replace/write semantics.
function observationBaseline(targetPath) {
  if (!OBSERVATION_FILE_RE.test(path.basename(targetPath))) return undefined;
  let current;
  try {
    current = fs.readFileSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, sha256: null };
    throw err;
  }
  return { exists: true, sha256: sha256Hex(current) };
}

function baselineJsonSnapshot(targetPath) {
  if (path.basename(targetPath) !== 'enclosure_baseline.json') return undefined;
  let current;
  try { current = fs.readFileSync(targetPath); }
  catch (err) { if (err && err.code === 'ENOENT') return { exists: false, sha256: null }; throw err; }
  return { exists: true, sha256: sha256Hex(current) };
}

function effectiveBaselineManifestFiles(files) {
  const groups = new Map(); const ordinary = [];
  for (const file of files) {
    const match = String(file.path).replace(/\\/g, '/').match(/^notes\/([^/]+)\/enclosure_baseline\.(json|txt(?:\.regeneration-required)?)$/);
    if (!match) { ordinary.push(file); continue; }
    if (!groups.has(match[1])) groups.set(match[1], []);
    groups.get(match[1]).push(file);
  }
  for (const group of groups.values()) {
    const json = group.find(file => file.path.endsWith('enclosure_baseline.json'));
    const marker = group.find(file => file.path.endsWith('.regeneration-required'));
    const markdown = group.find(file => file.path.endsWith('enclosure_baseline.txt'));
    if (json) { ordinary.push(json); if (!marker && markdown) ordinary.push(markdown); }
    else if (!marker && markdown) ordinary.push(markdown);
  }
  return ordinary;
}

class RestorePreviewError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'RestorePreviewError';
    this.code = code;
  }
}

function decodeBackupBase64(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new RestorePreviewError('Backup archive is required.', 'ARCHIVE_REQUIRED');
  }
  return Buffer.from(value, 'base64');
}

function validateManifest(manifest) {
  if (!manifest || manifest.format !== 'terrarium-tracker-backup') {
    throw new RestorePreviewError('Backup manifest is not a supported Gaia Terrarium Tracker backup.', 'UNSUPPORTED_MANIFEST');
  }
  if (manifest.version !== BACKUP_FORMAT_VERSION && !(manifest.version === 2 && manifest.archive_scope === 'selective')) {
    throw new RestorePreviewError('Backup manifest is not a supported Gaia Terrarium Tracker backup.', 'UNSUPPORTED_MANIFEST');
  }
  return manifest;
}

async function readBackupManifest(buffer, options = {}) {
  const raw = await readZipEntryBuffer(buffer, BACKUP_MANIFEST_ENTRY, options);
  let manifest;
  try {
    manifest = JSON.parse(raw.toString('utf8'));
  } catch (_) {
    throw new RestorePreviewError('Backup manifest is not valid JSON.', 'UNSUPPORTED_MANIFEST');
  }
  if (manifest?.format === 'terrarium-tracker-backup' && manifest.version === 2 && manifest.archive_scope === 'selective') {
    let parsedV2;
    try {
      parsedV2 = parseSelectiveManifestBytes(raw);
    } catch (err) {
      throw new RestorePreviewError(`Selective backup manifest invalid: ${err.message}`, 'UNSUPPORTED_MANIFEST');
    }
    const validated = validateSelectiveManifest(parsedV2, null, raw.length, options);
    if (!validated.valid) {
      throw new RestorePreviewError(`Selective backup manifest invalid: ${validated.error}`, 'UNSUPPORTED_MANIFEST');
    }
    if (options.forApply && validated.value.sensor_authority !== null && validated.value.sensor_authority !== undefined) {
      assertRestoreApplyAllowed(validated.value, options);
    }
    return validated.value;
  }
  return validateManifest(manifest);
}

function fileTargetPath(notesDir, manifestPath) {
  if (typeof manifestPath !== 'string' || !manifestPath.startsWith('notes/')) {
    throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
  }
  if (manifestPath.includes('\\')) {
    throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
  }
  const relativePath = manifestPath.slice('notes/'.length);
  const parts = relativePath.split('/');
  if (!relativePath || parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
  }
  const targetPath = path.resolve(notesDir, relativePath);
  const relative = path.relative(notesDir, targetPath);
  /* istanbul ignore if -- segment validation above rejects traversal; this is a final defense-in-depth guard. */
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
  }
  return targetPath;
}

function assertRestoreManifestPathAllowed(manifestPath, manifest = {}) {
  if (typeof manifestPath !== 'string' || !manifestPath.startsWith('notes/')) {
    throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
  }
  if (manifestPath.includes('\\')) {
    throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
  }
  const relativePath = manifestPath.slice('notes/'.length);
  const parts = relativePath.split('/');
  if (!relativePath || parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
  }
  const root = parts[0];
  const rootKey = root.toLowerCase();
  if (parts.some(part => /^(?:enclosure_baseline\.json)\.lifecycle-(?:journals|replays)$/i.test(part))) {
    throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
  }
  if (parts.some(part => /^(?:enclosure_baseline\.json)\.restore-repair-journals$/i.test(part))) {
    throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
  }
  if (relativePath === REGISTRY_PUBLICATION_JOURNAL) {
    throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
  }
  if (RESERVED_RESTORE_FILES.has(rootKey) ||
      RESERVED_RESTORE_ROOTS.has(rootKey) ||
      isReservedOperationalRootName(rootKey)) {
    throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
  }
  for (const terrarium of (Array.isArray(manifest.terrariums) ? manifest.terrariums : [])) {
    const idKey = typeof terrarium?.id === 'string' ? terrarium.id.toLowerCase() : '';
    if (terrarium && (
        typeof terrarium.id !== 'string' ||
        !RESTORE_TERRARIUM_ID_PATTERN.test(terrarium.id) ||
        isReservedOperationalRootName(idKey) ||
        RESERVED_RESTORE_ROOTS.has(idKey)
    )) {
      throw new RestorePreviewError(`Unsupported terrarium id: ${terrarium.id}`, 'UNSUPPORTED_TERRARIUM_ID');
    }
  }
  if (manifest.version === 2 && manifest.archive_scope === 'selective') {
    const terrariums = Array.isArray(manifest.terrariums) ? manifest.terrariums : [];
    const terrariumIds = new Set(terrariums.map(t => t?.id).filter(Boolean));
    if (parts.length < 2) {
      if (parts[0] !== 'terrariums.json') {
        throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
      }
      return true;
    }
    if (!terrariumIds.has(parts[0])) {
      throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
    }
    if (isMisplacedSecretPath(parts.slice(1))) {
      throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
    }
    return true;
  }
  if (!includeNotesRelativePath(relativePath, manifest)) {
    throw new RestorePreviewError(`Unsupported manifest path: ${manifestPath}`, 'UNSUPPORTED_MANIFEST_PATH');
  }
  return true;
}

async function verifyManifestChecksums(buffer, manifest, options = {}) {
  const results = [];
  for (const file of Array.isArray(manifest.files) ? manifest.files : []) {
    const digest = await hashRestoreEntry(buffer, file.path, options, readZipEntryBuffer);
    const actual = digest.sha256;
    results.push({
      path: file.path,
      expected: file.sha256,
      actual,
      ok: actual === file.sha256
    });
  }
  return results;
}

function roomReferenceChanges(manifest = {}) {
  return (Array.isArray(manifest.terrariums) ? manifest.terrariums : [])
    .filter(item => item && item.role === 'reference')
    .map(item => ({ id: item.id, name: item.name || item.id, role: 'reference' }));
}

function validateRestoreTerrariumIds(manifest = {}) {
  for (const terrarium of (Array.isArray(manifest.terrariums) ? manifest.terrariums : [])) {
    const idKey = typeof terrarium?.id === 'string' ? terrarium.id.toLowerCase() : '';
    if (terrarium && (
        typeof terrarium.id !== 'string' ||
        !RESTORE_TERRARIUM_ID_PATTERN.test(terrarium.id) ||
        isReservedOperationalRootName(idKey) ||
        RESERVED_RESTORE_ROOTS.has(idKey)
    )) {
      throw new RestorePreviewError(`Unsupported terrarium id: ${terrarium.id}`, 'UNSUPPORTED_TERRARIUM_ID');
    }
  }
  return true;
}

async function buildRestorePreview({ buffer, notesDir, existingRegistry = {}, options = {} }) {
  const limits = options.limits || { maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024 };
  const entries = await listZipEntries(buffer, { limits });
  for (const entry of entries) {
    const name = entry.name;
    if (typeof name === 'string' && name.split('/').some(part => /^(?:enclosure_baseline\.json)\.lifecycle-(?:journals|replays)$/i.test(part))) {
      throw new RestorePreviewError(`Unsupported archive path: ${name}`, 'UNSUPPORTED_MANIFEST_PATH');
    }
    if (typeof name === 'string' && name.split('/').some(part => /^(?:enclosure_baseline\.json)\.restore-repair-journals$/i.test(part))) {
      throw new RestorePreviewError(`Unsupported archive path: ${name}`, 'UNSUPPORTED_MANIFEST_PATH');
    }
  }
  const manifest = await readBackupManifest(buffer, { ...options, limits });
  let sensorAuthoritySummary = null;
  if (manifest.sensor_authority !== null && manifest.sensor_authority !== undefined) {
    sensorAuthoritySummary = await validateSensorAuthorityRestorePreview({
      buffer,
      manifest,
      limits,
      options
    });
  }
  validateRestoreTerrariumIds(manifest);
  const checksums = await verifyManifestChecksums(buffer, manifest, { limits });
  const checksumFailures = checksums.filter(item => !item.ok);
  if (checksumFailures.length) {
    throw new RestorePreviewError('Backup archive checksum verification failed.', 'CHECKSUM_MISMATCH');
  }

  const existingTerrariums = new Set((Array.isArray(existingRegistry.terrariums) ? existingRegistry.terrariums : []).map(item => item && item.id).filter(Boolean));
  const archiveTerrariums = (Array.isArray(manifest.terrariums) ? manifest.terrariums : []).filter(item => item && item.id);
  const manifestFiles = Array.isArray(manifest.files) ? manifest.files : [];
  manifestFiles.forEach(file => assertRestoreManifestPathAllowed(file.path, manifest));
  for (const file of manifestFiles) {
    if (!/^notes\/[^/]+\/enclosure_baseline\.json$/.test(file.path.replace(/\\/g, '/'))) continue;
    const value = JSON.parse((await readZipEntryBuffer(buffer, file.path, { limits })).toString('utf8'));
    if (value && !bioactiveState(value).valid) throw new RestorePreviewError('Baseline Bioactive must be a boolean.', 'BASELINE_BIOACTIVE_INVALID');
  }
  const effectiveManifestFiles = effectiveBaselineManifestFiles(manifestFiles);
  try {
    await validateCareRestorePlan({ fs, files: effectiveManifestFiles, notesDir, fileTargetPath,
      readIncoming: name => readZipEntryBuffer(buffer, name, { limits }) });
  } catch (error) {
    if (!isCareRestoreValidationError(error)) throw error;
    throw Object.assign(new RestorePreviewError(error.message, error.code), { status: 409 });
  }
  const files = effectiveManifestFiles.map(file => {
    const targetPath = fileTargetPath(notesDir, file.path);
    const isRegistry = file.path === 'notes/terrariums.json';
    // For an observation file, derive BOTH the action and the compare-and-swap baseline from the SAME
    // snapshot: computing existence separately (fs.existsSync) from the baseline read opens a TOCTOU
    // where a writer that creates the file between the two reads leaves action='write' while the
    // baseline records the new bytes — additive restore would then CAS-succeed and overwrite the append.
    const observationSnapshot = isRegistry ? undefined : observationBaseline(targetPath);
    const baselineSnapshot = isRegistry ? undefined : baselineJsonSnapshot(targetPath);
    const careSnap = residentCareTerrarium(file.path) ? careSnapshot(fs, targetPath) : undefined;
    const retainedSnaps = retainedCareSnapshots(fs, notesDir, file.path, fileTargetPath);
    let action;
    if (isRegistry) {
      action = 'registry_merge';
    } else if (careSnap) {
      action = careSnap.exists ? 'replace_conflict' : 'write';
    } else if (observationSnapshot) {
      action = observationSnapshot.exists ? 'replace_conflict' : 'write';
    } else {
      action = fs.existsSync(targetPath) ? 'replace_conflict' : 'write';
    }
    return {
      path: file.path,
      action,
      auth_protected: isAuthProtectedPath(notesDir, targetPath),
      observation_baseline: observationSnapshot,
      baseline_json_snapshot: baselineSnapshot,
      ...(retainedSnaps?.retained_weight_snapshot ? { retained_weight_snapshot: retainedSnaps.retained_weight_snapshot } : {}),
      ...(retainedSnaps?.retained_length_snapshot ? { retained_length_snapshot: retainedSnaps.retained_length_snapshot } : {}),
      ...(careSnap ? { care_file_snapshot: careSnap } : {})
    };
  });

  return {
    source: 'restore_dry_run',
    live_writes_performed: false,
    archive: {
      entries: entries.length,
      files: files.length
    },
    terrariums: archiveTerrariums.map(item => ({
      id: item.id,
      name: item.name || item.id,
      role: item.role || 'animal',
      action: existingTerrariums.has(item.id) ? 'conflict' : 'create'
    })),
    room_reference: roomReferenceChanges(manifest),
    files,
    auth_exclusions: [],
    checksum_verified: true,
    legacy_path_candidates: [],
    ...(sensorAuthoritySummary ? { sensor_authority: sensorAuthoritySummary } : {}),
    ...(manifest.archive_scope === 'selective' ? {
      archive_scope: 'selective',
      selection: manifest.selection,
      categories: manifest.categories,
      omissions: manifest.omissions,
      exclusions_summary: manifest.exclusions_summary,
      unclassified_counts: manifest.files.reduce(
        (acc, file) => {
          if (file?.candidate_filter?.unclassified) {
            for (const k of ['oversize', 'invalid_utf8', 'unparseable']) {
              acc[k] += file.candidate_filter.unclassified[k] || 0;
            }
          }
          return acc;
        },
        { oversize: 0, invalid_utf8: 0, unparseable: 0 }
      )
    } : {})
  };
}


module.exports = {
  RestorePreviewError,
  assertRestoreApplyAllowed,
  decodeBackupBase64,
  validateManifest,
  readBackupManifest,
  fileTargetPath,
  assertRestoreManifestPathAllowed,
  verifyManifestChecksums,
  roomReferenceChanges,
  validateRestoreTerrariumIds,
  buildRestorePreview,
  effectiveBaselineManifestFiles,
  observationBaseline,
  baselineJsonSnapshot
};
