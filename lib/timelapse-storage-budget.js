'use strict';

const PERCENTAGE_RESERVE_CEILING = 4 * (1024 ** 3);
const TARGETS = new Set(['scratch', 'output']);
const STAGES = new Set(['preflight', 'selection', 'copying', 'stabilizing', 'encoding', 'cleanup']);
const REASONS = new Set(['reserve', 'staging_limit', 'enospc', 'edquot', 'probe_unavailable', 'cleanup_pending']);
const BYTE_FIELDS = ['availableBytes', 'reserveBytes', 'requestedBytes', 'reservedBytes', 'limitBytes'];
const LEGACY_SPACE_MESSAGE = 'Server storage is running low and cannot safely prepare this video. Please choose a narrower date range or free up space on the server.';

function sanitizeStorageDiagnostic(value) {
  if (!value || !TARGETS.has(value.target) || !STAGES.has(value.stage) || !REASONS.has(value.reason)) return null;
  const result = { target: value.target, stage: value.stage, reason: value.reason };
  for (const key of BYTE_FIELDS) {
    result[key] = Number.isSafeInteger(value[key]) && value[key] >= 0 ? value[key] : null;
  }
  return result;
}

function createStorageError(diagnostic) {
  const storage = sanitizeStorageDiagnostic(diagnostic);
  const limit = storage?.reason === 'staging_limit';
  return Object.assign(new Error(limit
    ? 'The selected date range contains too many photos to compile at once. Try narrowing the date range or selecting fewer hours per day.'
    : LEGACY_SPACE_MESSAGE), {
    code: limit ? 'TIMELAPSE_STAGING_LIMIT' : 'TIMELAPSE_STAGING_SPACE',
    storage
  });
}

function formatStorageFailure(value) {
  const storage = sanitizeStorageDiagnostic(value);
  if (!storage) return null;
  const location = storage.target === 'scratch' ? 'Temporary render storage' : 'Video output storage';
  if (storage.reason === 'probe_unavailable') return `${location} could not be checked. Retry or ask the server operator to check storage access.`;
  if (storage.reason === 'edquot') return `${location} reached a storage quota. Ask the server operator to check the quota before retrying.`;
  if (storage.reason === 'enospc') return `${location} ran out of space. Free space on that storage before retrying.`;
  if (storage.reason === 'cleanup_pending') return 'Timelapse temporary-file cleanup is pending. Ask the server operator to resolve cleanup before retrying.';
  if (storage.reason === 'staging_limit') return 'The selected photos exceed the shared preparation budget. Try Daily Best or a narrower date range.';
  if (storage.stage === 'preflight' || storage.target === 'output') {
    return `${location} is below the safety reserve after current reservations. Free space or wait for other renders to finish before retrying.`;
  }
  return 'There is not enough temporary space to prepare the selected photos safely. Try Daily Best or a narrower date range, or free temporary storage.';
}

function createTimelapseStorageBudget({ fs, path, stagingRoot, reserveBytes, reserveFraction, maxStagingBytes, getReserved }) {
  function diagnostic(reason, stage, target = 'scratch', requestedBytes = null, observation = {}) {
    return {
      target, stage, reason, requestedBytes,
      reservedBytes: getReserved(),
      limitBytes: target === 'scratch' ? maxStagingBytes : null,
      availableBytes: null, reserveBytes: null,
      ...observation
    };
  }

  function capacity(root) {
    const stat = fs.statfsSync(root);
    const total = stat.blocks * stat.bsize;
    const availableBytes = stat.bavail * stat.bsize;
    if (![stat.blocks, stat.bsize, stat.bavail, total, availableBytes].every(Number.isSafeInteger) ||
        stat.blocks < 0 || stat.bsize <= 0 || stat.bavail < 0 || availableBytes > total) {
      throw new Error('Invalid storage observation.');
    }
    return {
      availableBytes,
      reserveBytes: Math.max(reserveBytes, Math.min(Math.ceil(total * reserveFraction), PERCENTAGE_RESERVE_CEILING))
    };
  }

  function check(root, bytes, { stage, target, requestedBytes = null }) {
    let observation;
    try { observation = capacity(root); }
    catch (_) { throw createStorageError(diagnostic('probe_unavailable', stage, target, requestedBytes)); }
    if (observation.availableBytes - bytes < observation.reserveBytes) {
      throw createStorageError(diagnostic('reserve', stage, target, requestedBytes, observation));
    }
  }

  function checkScratchSpace(bytes, { stage = 'selection', requestedBytes = null } = {}) {
    check(stagingRoot, bytes, { stage, target: 'scratch', requestedBytes });
  }

  function outputDirectory(outputPath, allowMissing) {
    if (typeof outputPath !== 'string' || !path.isAbsolute(outputPath)) throw new Error('Invalid output directory.');
    let directory = path.dirname(outputPath);
    for (;;) {
      try {
        if (!fs.statSync(directory).isDirectory()) throw new Error('Output directory unavailable.');
        return directory;
      } catch (error) {
        if (!allowMissing || error.code !== 'ENOENT' || path.dirname(directory) === directory) throw error;
        directory = path.dirname(directory);
      }
    }
  }

  function checkOutputStorage(outputPath, { stage = 'encoding' } = {}) {
    let directory;
    try { directory = outputDirectory(outputPath, stage === 'preflight'); }
    catch (_) { throw createStorageError(diagnostic('probe_unavailable', stage, 'output')); }
    // Overlay and bind device IDs cannot establish independent backing capacity.
    // Conservatively retain outstanding scratch commitments on this floor too.
    // This is not an output-size estimate or a quota/completion guarantee.
    check(directory, getReserved(), { stage, target: 'output' });
  }

  function allocationError(reason, stage, requestedBytes = null) {
    return createStorageError(diagnostic(reason, stage, 'scratch', requestedBytes));
  }

  return { checkScratchSpace, checkOutputStorage, allocationError };
}

module.exports = { createTimelapseStorageBudget, sanitizeStorageDiagnostic, createStorageError, formatStorageFailure };
