'use strict';

const MAX_FRAMES = 10000;
const MAX_PIXELS = 8294400; // 3840 * 2160 (exact 4K)
const MAX_RECORD_BYTES = 16384; // 16 KiB
const MAX_OUTPUT_BYTES = 8388608; // 8 MiB
const MAX_STDERR_BYTES = 8192; // 8 KiB
const ABSOLUTE_TIMEOUT_MS = 120000; // 120 s
const STALL_TIMEOUT_MS = 5000; // 5 s
const CONTROL_OVERHEAD_BYTES = 65536; // 64 KiB
const MIN_RETAINED_AREA = 0.90;
const RETAINED_AREA_TOLERANCE = 1e-9;

const ALLOWED_STATUSES = new Set(['aligned', 'bypassed']);
const ALLOWED_REASONS = new Set([
  'unsupported_frames',
  'crop_budget_exceeded',
  'runner_busy',
  'timed_out',
  'worker_unavailable',
  'worker_failed',
  'budget_exceeded'
]);
const UNSAFE_ERROR_CODES = new Set(['source_changed', 'source_unsafe', 'scratch_unsafe']);

const SAFE_UNSAFE_ERROR_MESSAGES = Object.freeze({
  source_changed: 'Staged source photo was modified during stabilization.',
  source_unsafe: 'Staged source photo permissions or path unsafe.',
  scratch_unsafe: 'Timelapse scratch storage is unsafe or unavailable. Check the runtime scratch configuration.'
});

function getSafeUnsafeMessage(code) {
  if (code && typeof code === 'string' && Object.prototype.hasOwnProperty.call(SAFE_UNSAFE_ERROR_MESSAGES, code)) {
    return SAFE_UNSAFE_ERROR_MESSAGES[code];
  }
  return SAFE_UNSAFE_ERROR_MESSAGES.scratch_unsafe;
}

function computeWorstPngBytes(dimensions) {
  if (!Array.isArray(dimensions) || dimensions.length === 0) return 0;
  let total = CONTROL_OVERHEAD_BYTES;
  for (const dim of dimensions) {
    if (!dim || !Number.isSafeInteger(dim.width) || !Number.isSafeInteger(dim.height) || dim.width <= 0 || dim.height <= 0) {
      throw new Error('Invalid dimensions array.');
    }
    total += 4 * dim.width * dim.height + 65536;
  }
  return total;
}

function frameStatIdentity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

function isPositiveSafeDimension(dim) {
  return Boolean(dim) && Number.isSafeInteger(dim.width) && dim.width > 0
    && Number.isSafeInteger(dim.height) && dim.height > 0;
}

// Derive the real retained area from the actual output raster geometry, never from the worker's
// self-reported value. Every output and admitted frame must share one geometry, and the outputs may
// only ever be a crop of the admitted source. Returns a fraction in (0, 1].
function computeRetainedArea(outputDimensions, admittedDimensions) {
  if (!Array.isArray(admittedDimensions) || admittedDimensions.length === 0) {
    throw new Error('Invalid admitted dimensions.');
  }
  const reference = admittedDimensions[0];
  if (!isPositiveSafeDimension(reference)) {
    throw new Error('Invalid admitted dimensions.');
  }
  for (const dim of admittedDimensions) {
    if (!isPositiveSafeDimension(dim) || dim.width !== reference.width || dim.height !== reference.height) {
      throw new Error('Admitted frame geometry differs across frames.');
    }
  }

  if (!Array.isArray(outputDimensions) || outputDimensions.length === 0) {
    throw new Error('Invalid output dimensions.');
  }
  const outputReference = outputDimensions[0];
  if (!isPositiveSafeDimension(outputReference)) {
    throw new Error('Invalid output dimensions.');
  }

  let area = 0;
  for (const dim of outputDimensions) {
    if (!isPositiveSafeDimension(dim) || dim.width !== outputReference.width || dim.height !== outputReference.height) {
      throw new Error('Output frame geometry differs across frames.');
    }
    if (dim.width > reference.width || dim.height > reference.height) {
      throw new Error('Output frame dimensions exceed admitted source.');
    }
    area = (dim.width * dim.height) / (reference.width * reference.height);
  }
  return area;
}

function mapPublicReason(reason) {
  if (ALLOWED_REASONS.has(reason)) return reason;
  if (reason === 'geometry_mismatch' || reason === 'poor_reference' || reason === 'insufficient_inliers') {
    return 'unsupported_frames';
  }
  if (
    reason === 'large_displacement' ||
    reason === 'poor_crop' ||
    reason === 'insufficient_retained_area' ||
    reason === 'crop_budget_exceeded' ||
    reason === 'translation_out_of_bounds' ||
    reason === 'scale_out_of_bounds' ||
    reason === 'rotation_out_of_bounds'
  ) {
    return 'crop_budget_exceeded';
  }
  return 'unsupported_frames';
}

function createIsolationError(message = 'Timelapse scratch storage is unsafe or unavailable. Check the runtime scratch configuration.') {
  return Object.assign(new Error(message), { code: 'TIMELAPSE_STAGING_ISOLATION' });
}

function createSpaceError(message = 'Server storage is running low and cannot safely prepare this video. Please choose a narrower date range or free up space on the server.') {
  return Object.assign(new Error(message), { code: 'TIMELAPSE_STAGING_SPACE' });
}

function validateAdmission(msg, expectedCount) {
  if (!msg || msg.type !== 'admission' || !Array.isArray(msg.dimensions) || msg.dimensions.length !== expectedCount) {
    return false;
  }
  if (msg.frameCount !== expectedCount) return false;
  for (const dim of msg.dimensions) {
    if (
      !dim ||
      !Number.isSafeInteger(dim.width) ||
      dim.width < 4 ||
      !Number.isSafeInteger(dim.height) ||
      dim.height < 4 ||
      dim.width * dim.height > MAX_PIXELS
    ) {
      return false;
    }
  }
  return true;
}

function validateProgress(msg, totalCount) {
  if (!msg || msg.type !== 'progress') return false;
  if (msg.phase !== 'planning' && msg.phase !== 'rendering') return false;
  if (!Number.isSafeInteger(msg.current) || msg.current < 0 || msg.current > totalCount) return false;
  if (msg.total !== totalCount) return false;
  return true;
}

function validateOutput(msg, expectedIndex) {
  if (!msg || msg.type !== 'output') return false;
  if (msg.index !== expectedIndex) return false;
  const expectedName = `frame-${String(expectedIndex).padStart(5, '0')}.png`;
  if (msg.relativeName !== expectedName) return false;
  if (!Number.isSafeInteger(msg.size) || msg.size <= 0) return false;
  if (typeof msg.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(msg.sha256)) return false;
  if (!Number.isSafeInteger(msg.width) || msg.width < 4) return false;
  if (!Number.isSafeInteger(msg.height) || msg.height < 4) return false;
  return true;
}

function validateComplete(msg) {
  if (!msg || msg.type !== 'complete' || !ALLOWED_STATUSES.has(msg.status)) return false;
  if (msg.status === 'aligned') {
    if (msg.reason !== null) return false;
    if (!Number.isSafeInteger(msg.alignedFrames) || msg.alignedFrames < 0) return false;
    if (typeof msg.retainedArea !== 'number' || !Number.isFinite(msg.retainedArea) || msg.retainedArea < 0 || msg.retainedArea > 1) {
      return false;
    }
    return true;
  }
  // msg.status === 'bypassed'
  if (typeof msg.reason !== 'string' || !msg.reason) return false;
  if (msg.alignedFrames !== 0) return false;
  if (typeof msg.retainedArea !== 'number' || !Number.isFinite(msg.retainedArea) || msg.retainedArea !== 1) return false;
  return true;
}

module.exports = {
  MAX_FRAMES,
  MAX_PIXELS,
  MAX_RECORD_BYTES,
  MAX_OUTPUT_BYTES,
  MAX_STDERR_BYTES,
  ABSOLUTE_TIMEOUT_MS,
  STALL_TIMEOUT_MS,
  MIN_RETAINED_AREA,
  RETAINED_AREA_TOLERANCE,
  UNSAFE_ERROR_CODES,
  getSafeUnsafeMessage,
  computeWorstPngBytes,
  frameStatIdentity,
  computeRetainedArea,
  mapPublicReason,
  createIsolationError,
  createSpaceError,
  validateAdmission,
  validateProgress,
  validateOutput,
  validateComplete
};
