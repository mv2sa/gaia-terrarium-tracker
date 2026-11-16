'use strict';

const {
  MAX_PAYLOAD_ENTRIES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, normalizeRecoveryLimits
} = require('../../../lib/backup-recovery/resources');

// Metadata-only preparation. No file inspection, JPEG generation, engine import or execution.
// Declared hashes/mtimes are future independent expectations, not evidence that bytes exist.
const QUOTA_MAXIMA = Object.freeze({
  maxEntries: MAX_PAYLOAD_ENTRIES, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES
});
const BLOCKERS = Object.freeze([
  'parent-delivery-reconciliation', 'approved-target-topology', 'execution-safety-envelope',
  'target-measurement-method', 'performance-acceptance-criteria'
]);
const LIMITATIONS = Object.freeze([
  'declared-metadata-only-not-jpeg-byte-validation',
  'no-filesystem-identity-capacity-or-fault-domain-proof',
  'no-owner-authorization-or-qualification-receipt',
  'delivered-adapter-force-does-not-prove-source-read-savings'
]);

function exactRecord(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (required.some(key => !keys.includes(key))) return false;
  return keys.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return (required.includes(key) || optional.includes(key)) &&
      Object.hasOwn(descriptor, 'value') && descriptor.enumerable;
  });
}

function payloadQuotas(input) {
  if (!exactRecord(input, [], Object.keys(QUOTA_MAXIMA))) return null;
  for (const [key, value] of Object.entries(input)) {
    if (!Number.isSafeInteger(value) || value < 1 || value > QUOTA_MAXIMA[key]) return null;
  }
  // The shared normalizer clamps upper bounds; this profile rejects them above instead.
  const normalized = normalizeRecoveryLimits(input);
  return Object.freeze({ maxEntries: normalized.maxEntries,
    maxFileBytes: normalized.maxFileBytes, maxTotalBytes: normalized.maxTotalBytes });
}

function validFramePath(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\\\x00-\x1f\x7f]/.test(value)) return false;
  const parts = /^timelapse\/(\d{4})\/(\d{2})\/(\d{2})\/([^/]+)_(\d{14})\.jpg$/.exec(value);
  if (!parts) return false;
  const [, year, month, day, , stamp] = parts;
  if (stamp.slice(0, 8) !== `${year}${month}${day}`) return false;
  const iso = `${year}-${month}-${day}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}.000Z`;
  const instant = new Date(iso);
  return Number.isFinite(instant.getTime()) && instant.toISOString() === iso;
}

function frameRefusal(frame, quotas, seen) {
  if (!exactRecord(frame, ['path', 'size', 'sha256', 'mtimeMs'])) return 'INVALID_FRAME';
  if (!validFramePath(frame.path)) return 'INVALID_FRAME_PATH';
  if (!Number.isSafeInteger(frame.size) || frame.size < 1) return 'INVALID_FRAME_SIZE';
  if (frame.size > quotas.maxFileBytes) return 'FILE_QUOTA_EXCEEDED';
  if (typeof frame.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(frame.sha256)) return 'INVALID_FRAME_HASH';
  if (!Number.isSafeInteger(frame.mtimeMs) || frame.mtimeMs < 0 || frame.mtimeMs > 8640000000000000) {
    return 'INVALID_FRAME_MTIME';
  }
  if (seen.has(frame.path)) return 'DUPLICATE_FRAME_PATH';
  seen.add(frame.path);
  return null;
}

function dataFrames(array) {
  if (Object.getPrototypeOf(array) !== Array.prototype ||
      Reflect.ownKeys(array).length !== array.length + 1) return null;
  const frames = [];
  for (let index = 0; index < array.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(array, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) return null;
    frames.push(descriptor.value);
  }
  return frames;
}

function inventory(spec, quotas) {
  if (!Array.isArray(spec.initial) || !Array.isArray(spec.append) ||
      spec.initial.length === 0 || spec.append.length === 0) return { code: 'INVALID_WORKLOAD' };
  if (spec.initial.length + spec.append.length > quotas.maxEntries) return { code: 'ENTRY_QUOTA_EXCEEDED' };
  const prepared = { initial: dataFrames(spec.initial), append: dataFrames(spec.append) };
  if (!prepared.initial || !prepared.append) return { code: 'INVALID_WORKLOAD' };
  const seen = new Set();
  const states = {};
  let totalBytes = 0;
  for (const name of ['initial', 'append']) {
    let bytes = 0;
    for (const frame of prepared[name]) {
      const code = frameRefusal(frame, quotas, seen);
      if (code) return { code };
      bytes += frame.size;
      totalBytes += frame.size;
      if (totalBytes > quotas.maxTotalBytes) return { code: 'PAYLOAD_QUOTA_EXCEEDED' };
    }
    states[name] = Object.freeze({ files: prepared[name].length, bytes });
  }
  return { code: null, totals: Object.freeze({ ...states,
    combined: Object.freeze({ files: seen.size, bytes: totalBytes }) }) };
}

function unmeasuredPhase(id) {
  return Object.freeze({ id, elapsed_ms: null, node_peak_rss_bytes: null,
    restic_peak_rss_bytes: null, repository_allocated_delta_bytes: null,
    source_content_read_bytes: null });
}

function preparationReport(code, quotas, totals = null) {
  return Object.freeze({ milestone: 'BW-C12-a', status: 'PREPARATION_ONLY',
    workload: Object.freeze({ status: code ? 'refused' : 'metadata-admissible',
      refusal_code: code, totals, payload_limits: quotas }),
    benchmark: Object.freeze({ status: 'NOT_RUN', phases: Object.freeze(
      ['initialize', 'initial', 'no-change', 'append', 'verify', 'readback'].map(unmeasuredPhase)) }),
    decision: 'INCOMPLETE', execution_allowed: false, missing_prerequisites: BLOCKERS,
    limitations: LIMITATIONS });
}

function prepareC12JpegBenchmark(spec) {
  if (!exactRecord(spec, ['initial', 'append'], ['limits'])) return preparationReport('INVALID_SPEC', null);
  const quotas = payloadQuotas(Object.hasOwn(spec, 'limits') ? spec.limits : {});
  if (!quotas) return preparationReport('INVALID_LIMITS', null);
  const result = inventory(spec, quotas);
  return preparationReport(result.code, quotas, result.totals);
}

module.exports = { prepareC12JpegBenchmark };
