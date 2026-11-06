'use strict';

const { sha256Hex } = require('./archive-helper');
const { readRestoreEntryBuffer: readZipEntryBuffer, listRestoreEntries: listZipEntries } = require('./restore-archive-source');
const { validateDlaManifest } = require('./sensor-authority-dla');

class RestorePreviewError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'RestorePreviewError';
    this.code = code;
  }
}

function assertRestoreApplyAllowed(manifest, options = {}) {
  if (manifest && manifest.sensor_authority !== null && manifest.sensor_authority !== undefined) {
    const port = options.recoveryPort || options.sensorRecoveryPort || options.sensorAuthorityRecovery;
    const root = port?.recoveryRoot || (typeof options.recoveryRoot === 'string' ? options.recoveryRoot : null);
    const isPortOperational = Boolean(
      port &&
      typeof root === 'string' &&
      root.trim().length > 0 &&
      port.enabled !== false
    );

    if (!options.sensorAuthorityArchiveEnabled || !isPortOperational) {
      const error = new Error('Applying an archive containing sensor_authority is not supported; sensor authority recovery is offline and dormant.');
      error.code = 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED';
      error.status = 400;
      throw error;
    }

    validateAuthorityScope(manifest);

    if (options.confirmationSha256 !== undefined && options.archiveSha256 !== undefined) {
      if (options.confirmationSha256 !== options.archiveSha256) {
        const error = new Error('Restore job apply must confirm the exact staged archive hash returned by upload/preview.');
        error.code = 'RESTORE_JOB_HASH_MISMATCH';
        error.status = 409;
        throw error;
      }
    }
  }
}

function validateAuthorityScope(manifest) {
  const selection = manifest?.selection;
  const categories = Array.isArray(selection?.categories) ? selection.categories : [];
  const selectedTerrariums = Array.isArray(selection?.terrariums) ? selection.terrariums : [];
  const manifestTerrariums = Array.isArray(manifest?.terrariums) ? manifest.terrariums : [];

  if (!categories.includes('sensor_authority') || !categories.includes('core')) {
    throw new RestorePreviewError(
      'Sensor authority archive requires full terrarium scope and core category.',
      'SENSOR_AUTHORITY_SCOPE_INVALID'
    );
  }

  if (manifestTerrariums.length === 0 || selectedTerrariums.length !== manifestTerrariums.length) {
    throw new RestorePreviewError(
      'Sensor authority archive requires full terrarium scope and core category.',
      'SENSOR_AUTHORITY_SCOPE_INVALID'
    );
  }

  const selectedSet = new Set(selectedTerrariums);
  for (const terrarium of manifestTerrariums) {
    if (!terrarium || typeof terrarium.id !== 'string' || !selectedSet.has(terrarium.id)) {
      throw new RestorePreviewError(
        'Sensor authority archive requires full terrarium scope and core category.',
        'SENSOR_AUTHORITY_SCOPE_INVALID'
      );
    }
  }

  const contextTerrariums = manifest.sensor_authority?.context?.terrariums;
  if (!Array.isArray(contextTerrariums) || contextTerrariums.length !== selectedTerrariums.length ||
      !contextTerrariums.every((id, idx) => id === selectedTerrariums[idx])) {
    throw new RestorePreviewError(
      'Sensor authority archive requires full terrarium scope and core category.',
      'SENSOR_AUTHORITY_SCOPE_INVALID'
    );
  }
}

async function validateSensorAuthorityRestorePreview({
  buffer,
  manifest,
  limits,
  options = {}
}) {
  if (!options.sensorAuthorityArchiveEnabled) {
    throw new RestorePreviewError(
      'Sensor authority archive restore is not enabled.',
      'SENSOR_AUTHORITY_RESTORE_DISABLED'
    );
  }

  validateAuthorityScope(manifest);

  let innerRaw;
  try {
    innerRaw = await readZipEntryBuffer(buffer, 'sensor-authority/manifest.json', { limits });
  } catch (_) {
    throw new RestorePreviewError(
      'Backup manifest sensor_authority inner manifest entry is missing.',
      'SENSOR_AUTHORITY_MANIFEST_MISMATCH'
    );
  }

  const expectedInner = Buffer.from(JSON.stringify(manifest.sensor_authority) + '\n', 'utf8');
  if (!innerRaw.equals(expectedInner)) {
    throw new RestorePreviewError(
      'Backup manifest sensor_authority inner and outer subdocuments do not match.',
      'SENSOR_AUTHORITY_MANIFEST_MISMATCH'
    );
  }

  const allEntries = await listZipEntries(buffer, { limits });
  const authorityZipEntries = [];

  for (const entry of allEntries) {
    if (typeof entry.name === 'string' && entry.name.startsWith('sensor-authority/')) {
      const entryBuffer = await readZipEntryBuffer(buffer, entry.name, { limits });
      authorityZipEntries.push({
        path: entry.name,
        size: entryBuffer.length,
        sha256: sha256Hex(entryBuffer)
      });
    }
  }

  try {
    validateDlaManifest(manifest.sensor_authority, { limits, entries: authorityZipEntries });
  } catch (err) {
    throw new RestorePreviewError(
      `Sensor authority archive validation failed: ${err.message}`,
      'SENSOR_AUTHORITY_INVALID'
    );
  }

  const physicalCounts = manifest.sensor_authority.context.physical_counts;
  return {
    status: 'dormant',
    dla_root: manifest.sensor_authority.dla_root,
    historical_sensor_events_count: physicalCounts.sensor_events,
    logical_series_count: physicalCounts.sensor_logical_series,
    notice: 'dormant — requires offline Owner recovery tooling',
    activation_action: null
  };
}

module.exports = {
  assertRestoreApplyAllowed,
  validateAuthorityScope,
  validateSensorAuthorityRestorePreview
};
