'use strict';

// Test-only feasibility policy. Nothing here is an application archive codec or key service.
const fs = require('node:fs');
const path = require('node:path');
const { assertSafeEntryName } = require('../../lib/archive-helper');
const { MAX_TOTAL_ENTRIES, MAX_FILE_BYTES, MAX_TOTAL_BYTES } = require('../../lib/backup-manifest-v2-validation');
const { MAX_BACKUP_UPLOAD_BYTES } = require('../../lib/backup-upload-limit');

const DEFAULT_LIMITS = Object.freeze({ maxEntries: MAX_TOTAL_ENTRIES, maxFileBytes: MAX_FILE_BYTES,
  maxTotalBytes: MAX_TOTAL_BYTES, maxArchiveBytes: MAX_BACKUP_UPLOAD_BYTES });
const CHUNK_BYTES = 64 * 1024;
const MAX_READ_BYTES = 1024 * 1024;

class C05ProbeError extends Error {
  constructor(code) {
    super(`Isolated C05 probe stopped (${code}).`);
    this.name = 'C05ProbeError';
    this.code = code;
  }
}
const fail = code => { throw new C05ProbeError(code); };

function safeFailure(error, signal) {
  if (error instanceof C05ProbeError) return error;
  return new C05ProbeError(signal?.aborted ? 'C05_CANCELLED' : 'C05_CANDIDATE_REJECTED');
}

function resolveLimits(lower = {}) {
  const limits = {};
  for (const [key, maximum] of Object.entries(DEFAULT_LIMITS)) {
    const requested = lower[key] ?? maximum;
    if (!Number.isSafeInteger(requested) || requested < 0) fail('C05_INVALID_LIMITS');
    limits[key] = Math.min(requested, maximum);
  }
  return limits;
}

function safeName(value) {
  let name;
  try { name = assertSafeEntryName(value); }
  catch (_) { fail('C05_UNSAFE_ENTRY'); }
  if (/^[A-Za-z]:/.test(name)) fail('C05_UNSAFE_ENTRY');
  name = path.posix.normalize(name).replace(/\/$/, '');
  if (!name || name === '.') fail('C05_UNSAFE_ENTRY');
  return name;
}

function privateDirectory(directory) {
  try {
    const stat = fs.lstatSync(directory);
    if (!path.isAbsolute(directory) || path.resolve(directory) !== directory || fs.realpathSync(directory) !== directory ||
        !stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077)) fail('C05_PROFILE_BLOCKED');
  } catch (error) {
    if (error instanceof C05ProbeError) throw error;
    fail('C05_PROFILE_BLOCKED');
  }
}

function createAdmission(lower) {
  const limits = resolveLimits(lower), names = new Map();
  let count = 0, declaredTotal = 0, actualTotal = 0;
  function admit(entry, requireEncryption = true) {
    const name = safeName(entry.filename);
    const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
    if (entry.symlink || mode === 0o120000) fail('C05_UNSAFE_ENTRY');
    const size = entry.uncompressedSize;
    if (!Number.isSafeInteger(size) || size < 0) fail('C05_QUOTA_EXCEEDED');
    if (names.has(name)) fail('C05_UNSAFE_ENTRY');
    for (const [existing, directory] of names) {
      if ((!directory && name.startsWith(`${existing}/`)) || (!entry.directory && existing.startsWith(`${name}/`))) fail('C05_UNSAFE_ENTRY');
    }
    if (++count > limits.maxEntries || size > limits.maxFileBytes || declaredTotal + size > limits.maxTotalBytes) fail('C05_QUOTA_EXCEEDED');
    if (entry.directory && size !== 0) fail('C05_UNSAFE_ENTRY');
    if (requireEncryption && !entry.directory &&
        (!entry.encrypted || entry.zipCrypto || entry.extraFieldAES?.strength !== 3)) fail('C05_UNSUPPORTED_ENCRYPTION');
    declaredTotal += size; names.set(name, Boolean(entry.directory));
    let written = 0;
    return { name, size, account(chunk) {
      written += chunk.length; actualTotal += chunk.length;
      if (written > size || written > limits.maxFileBytes || actualTotal > limits.maxTotalBytes) fail('C05_QUOTA_EXCEEDED');
    }, finish() { if (written !== size) fail('C05_FIDELITY_FAILED'); } };
  }
  return { limits, admit };
}

function cleanupOwned(directory, primary, remove = fs.rmSync) {
  try { remove(directory, { recursive: true }); }
  catch (_) {
    if (primary) { primary.cleanupCode = 'C05_CLEANUP_FAILED'; return primary; }
    return new C05ProbeError('C05_CLEANUP_FAILED');
  }
  return primary;
}

module.exports = { DEFAULT_LIMITS, CHUNK_BYTES, MAX_READ_BYTES, C05ProbeError, fail,
  safeFailure, resolveLimits, safeName, privateDirectory, createAdmission, cleanupOwned };
