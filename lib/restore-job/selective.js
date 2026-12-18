'use strict';

const fs = require('fs');
const {
  readRestoreEntryBuffer: readZipEntryBuffer,
  listRestoreEntries: listZipEntries,
  hashRestoreEntry
} = require('../restore-archive-source');
const { isAuthProtectedPath } = require('../auth-data-protection');
const {
  residentCareTerrarium,
  careSnapshot,
  validateCareRestorePlan,
  retainedCareSnapshots,
  isCareRestoreValidationError
} = require('../resident-care-backup');
const { bioactiveState } = require('../bioactive');
const {
  fileTargetPath: defaultFileTargetPath,
  observationBaseline,
  baselineJsonSnapshot,
  effectiveBaselineManifestFiles,
  roomReferenceChanges,
  RestorePreviewError
} = require('../restore-preview');
const { validateSensorAuthorityRestorePreview } = require('../backup-sensor-authority-restore');
const { validateSelectiveManifest } = require('../backup-manifest-v2-validation');
const { readSelectiveArchivedRegistry } = require('../restore-selective-registry');
const { requiresRestoreBaseline, reviewRestoreZones } = require('./zone-policy');

const DEFAULT_LIMITS = { maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024 };

async function verifySelectiveChecksums(source, files, limits) {
  for (const file of files) {
    const digest = await hashRestoreEntry(source, file.path, { limits }, readZipEntryBuffer);
    if (digest.sha256 !== file.sha256 || digest.size !== file.size) {
      throw new RestorePreviewError(`Checksum mismatch for file ${file.path}`, 'CHECKSUM_MISMATCH');
    }
  }
}

async function validateSelectiveBaselines(source, files, limits) {
  for (const file of files) {
    if (!/^notes\/[^/]+\/enclosure_baseline\.json$/.test(file.path.replace(/\\/g, '/'))) continue;
    const raw = await readZipEntryBuffer(source, file.path, { limits });
    let value;
    try {
      value = JSON.parse(raw.toString('utf8'));
    } catch (_) {
      throw new RestorePreviewError('Baseline JSON is malformed.', 'BASELINE_MALFORMED');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new RestorePreviewError('Baseline JSON must be an object.', 'BASELINE_MALFORMED');
    }
    if (!bioactiveState(value).valid) {
      throw new RestorePreviewError('Baseline Bioactive must be a boolean.', 'BASELINE_BIOACTIVE_INVALID');
    }
  }
}

function buildSelectiveFilePreviewItem(file, notesDir, fileTargetPathImpl, fsImpl) {
  const targetPath = fileTargetPathImpl(notesDir, file.path);
  const isRegistry = file.path === 'notes/terrariums.json';
  const observationSnapshot = isRegistry ? undefined : observationBaseline(targetPath);
  const baselineSnapshot = isRegistry ? undefined : baselineJsonSnapshot(targetPath);
  const careSnap = residentCareTerrarium(file.path) ? careSnapshot(fsImpl, targetPath) : undefined;
  const retainedSnaps = retainedCareSnapshots(fsImpl, notesDir, file.path, fileTargetPathImpl);

  let action;
  if (isRegistry) {
    action = 'registry_merge';
  } else if (careSnap) {
    action = careSnap.exists ? 'replace_conflict' : 'write';
  } else if (observationSnapshot) {
    action = observationSnapshot.exists ? 'replace_conflict' : 'write';
  } else {
    action = fsImpl.existsSync(targetPath) ? 'replace_conflict' : 'write';
  }

  return {
    path: file.path,
    category: file.category,
    action,
    auth_protected: isAuthProtectedPath(notesDir, targetPath),
    observation_baseline: observationSnapshot,
    baseline_json_snapshot: baselineSnapshot,
    ...(retainedSnaps?.retained_weight_snapshot ? { retained_weight_snapshot: retainedSnaps.retained_weight_snapshot } : {}),
    ...(retainedSnaps?.retained_length_snapshot ? { retained_length_snapshot: retainedSnaps.retained_length_snapshot } : {}),
    ...(careSnap ? { care_file_snapshot: careSnap } : {})
  };
}

async function integrateArchivedRegistry(source, manifest, limits) {
  const registry = await readSelectiveArchivedRegistry(source, manifest, { limits });
  return registry.terrariums;
}

async function buildSelectiveRestorePlan({
  source,
  entries = [],
  manifest,
  notesDir,
  existingRegistry = {},
  limits = DEFAULT_LIMITS,
  fileTargetPathImpl = defaultFileTargetPath,
  fsImpl = fs,
  options = {}
}) {
  const archiveEntries = entries.length ? entries : await listZipEntries(source, { limits });
  const entryNames = archiveEntries.map(e => (typeof e === 'string' ? e : e.name));
  const validated = validateSelectiveManifest(manifest, entryNames, null, options);
  if (!validated.valid) {
    throw new RestorePreviewError(`Backup manifest is invalid: ${validated.error}`, 'UNSUPPORTED_MANIFEST');
  }

  let sensorAuthoritySummary = null;
  if (manifest.sensor_authority !== null && manifest.sensor_authority !== undefined) {
    sensorAuthoritySummary = await validateSensorAuthorityRestorePreview({
      buffer: source,
      manifest,
      limits,
      options
    });
  }

  const manifestFiles = manifest.files;
  await verifySelectiveChecksums(source, manifestFiles, limits);
  await validateSelectiveBaselines(source, manifestFiles, limits);

  const effectiveFiles = effectiveBaselineManifestFiles(manifestFiles);
  try {
    await validateCareRestorePlan({
      fs: fsImpl,
      files: effectiveFiles,
      notesDir,
      fileTargetPath: fileTargetPathImpl,
      readIncoming: name => readZipEntryBuffer(source, name, { limits })
    });
  } catch (error) {
    if (!isCareRestoreValidationError(error)) throw error;
    throw Object.assign(new RestorePreviewError(error.message, error.code), { status: 409 });
  }

  const fullTerrariums = await integrateArchivedRegistry(source, manifest, limits);
  if (options.authorityRestoreEnabled) {
    const paths = new Set(effectiveFiles.map(file => file.path));
    for (const item of fullTerrariums) {
      if (requiresRestoreBaseline(item) && !paths.has(`notes/${item.id}/enclosure_baseline.json`)) {
        throw new RestorePreviewError(`Terrarium ${item.id} is missing enclosure_baseline.json.`, 'BASELINE_MISSING');
      }
    }
  }

  if (!existingRegistry || typeof existingRegistry !== 'object' || Array.isArray(existingRegistry) ||
      (existingRegistry.terrariums !== undefined && !Array.isArray(existingRegistry.terrariums))) {
    throw new RestorePreviewError('Destination registry is malformed.', 'RESTORE_REGISTRY_CONFLICT', 409);
  }
  const existingTerrariums = new Set((existingRegistry.terrariums || []).map(item => {
    if (!item || typeof item.id !== 'string') throw new RestorePreviewError('Destination enclosure identity is malformed.', 'RESTORE_REGISTRY_CONFLICT', 409);
    return item.id;
  }));

  const previewFiles = effectiveFiles.map(file =>
    buildSelectiveFilePreviewItem(file, notesDir, fileTargetPathImpl, fsImpl)
  );

  const terrariumActions = fullTerrariums.map(item => ({
    ...item,
    id: item.id,
    name: item.name || item.id,
    role: item.role || 'animal',
    action: existingTerrariums.has(item.id) ? 'conflict' : 'create'
  }));

  const unclassified_counts = { oversize: 0, invalid_utf8: 0, unparseable: 0 };
  for (const file of manifestFiles) {
    if (file.candidate_filter?.unclassified) {
      for (const k of ['oversize', 'invalid_utf8', 'unparseable']) {
        unclassified_counts[k] += file.candidate_filter.unclassified[k];
      }
    }
  }

  const publicPreview = {
    source: 'restore_dry_run',
    live_writes_performed: false,
    archive_scope: 'selective',
    selection: manifest.selection,
    categories: manifest.categories,
    omissions: manifest.omissions,
    exclusions_summary: manifest.exclusions_summary,
    unclassified_counts,
    archive: {
      entries: archiveEntries.length,
      files: previewFiles.length
    },
    terrariums: terrariumActions,
    room_reference: roomReferenceChanges(manifest),
    files: previewFiles,
    auth_exclusions: [],
    checksum_verified: true,
    legacy_path_candidates: [],
    ...(sensorAuthoritySummary ? { sensor_authority: sensorAuthoritySummary } : {})
  };

  reviewRestoreZones(publicPreview, fullTerrariums, existingRegistry);
  const selectivePlan = {
    archive_scope: 'selective',
    manifest,
    selection: manifest.selection,
    ...(sensorAuthoritySummary ? { sensor_authority: sensorAuthoritySummary } : {})
  };

  return {
    publicPreview,
    selectivePlan,
    engineInput: {
      preview: publicPreview,
      manifest,
      files: previewFiles,
      terrariums: fullTerrariums
    }
  };
}

module.exports = {
  validateSelectiveBaselines,
  buildSelectiveFilePreviewItem,
  integrateArchivedRegistry,
  buildSelectiveRestorePlan
};
