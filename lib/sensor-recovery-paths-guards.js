'use strict';

const fs = require('fs');
const {
  validateSnapshotParent
} = require('./sensor-snapshot-paths');

const LEDGER_CONTRACT_VERSION = 'sensor-recovery-target-binding-v1';
const ALLOCATION_CONTRACT_VERSION = 'sensor-recovery-partial-allocation-v2';
const LEGACY_ALLOCATION_CONTRACT_VERSION = 'sensor-recovery-partial-allocation-v1';
const TARGET_DB_FILENAME = 'dla.sqlite';
const TARGET_PARTIAL_FILENAME = 'dla.sqlite.partial';
const TARGET_LEDGER_FILENAME = 'target-binding.json';
const TARGET_ALLOCATION_FILENAME = 'partial-binding.json';
const TARGET_ALLOCATION_ANCHOR_FILENAME = 'dla.sqlite.partial.anchor';

const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const ALLOCATION_TOKEN_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_METADATA_BYTES = 4096;

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

function recoveryError(code, message, status = 500) {
  return Object.assign(new Error(message), {
    code,
    status,
    statusCode: status
  });
}

function matchesPrivateFile(stat, dev, ino, links) {
  return !stat.isSymbolicLink() && stat.isFile() &&
    (stat.mode & 0o777) === FILE_MODE && stat.uid === process.getuid() &&
    stat.dev === dev && stat.ino === ino && stat.nlink === links;
}

function readBoundedFileSync(filePath, fsImpl, maxBytes = MAX_METADATA_BYTES) {
  const stat = fsImpl.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Metadata path is not a regular file.', 500);
  }
  if (stat.size <= 0 || stat.size > maxBytes) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Metadata file size exceeds allowed bound.', 500);
  }
  const raw = fsImpl.readFileSync(filePath, 'utf8');
  const str = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  if (str.length === 0 || str.length > maxBytes) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Metadata file size exceeds allowed bound.', 500);
  }
  return str;
}

function fsyncDirectory(dirPath, fsImpl) {
  const dirFd = fsImpl.openSync(dirPath, 'r');
  try {
    fsImpl.fsyncSync(dirFd);
  } finally {
    fsImpl.closeSync(dirFd);
  }
}

function fsyncFile(filePath, fsImpl) {
  const fd = fsImpl.openSync(filePath, 'r');
  try {
    fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
}

function writeAllSync(fsImpl, fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const written = fsImpl.writeSync(fd, buffer, offset, buffer.length - offset);
    if (typeof written !== 'number' || !Number.isSafeInteger(written) || written <= 0 || written > (buffer.length - offset)) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Short write or zero progress writing ledger file.', 500);
    }
    offset += written;
  }
}

function sanitizeErrorCause(valErr) {
  if (!valErr || typeof valErr !== 'object') {
    return Object.assign(new Error('Validation callback failed.'), { code: 'VALIDATION_FAILED' });
  }
  const msg = typeof valErr.message === 'string' ? valErr.message : '';
  const containsPath = /[\/\\]|\b(home|tmp|var|usr|etc|opt)\b/i.test(msg);
  const safeMsg = (!msg || containsPath) ? 'Validation callback failed.' : msg;
  const err = new Error(safeMsg);
  if (valErr.code) err.code = valErr.code;
  return err;
}

function normalizeProtectedRootsArray(protectedRoots) {
  if (protectedRoots.length === 0) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Protected roots configuration must not be empty.', 500);
  }
  const roots = [];
  let hasLive = false;
  let hasNotes = false;
  let hasAuth = false;

  for (const r of protectedRoots) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.path !== 'string' || r.path.length === 0) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Protected roots configuration contains invalid entry.', 500);
    }
    const allowedKeys = new Set(['name', 'path', 'optional', 'required', 'isLiveAuthority']);
    for (const k of Object.keys(r)) {
      if (!allowedKeys.has(k)) {
        throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `Unknown field ${k} in protected root descriptor.`, 500);
      }
    }
    if (r.path.trim() !== r.path) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Protected root path contains invalid whitespace.', 500);
    }
    if (r.name !== undefined && (typeof r.name !== 'string' || r.name.length === 0 || r.name.trim() !== r.name)) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Protected root name contains invalid whitespace or is empty.', 500);
    }
    if (r.optional !== undefined && typeof r.optional !== 'boolean') {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Protected root optional field must be boolean.', 500);
    }
    if (r.required !== undefined && typeof r.required !== 'boolean') {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Protected root required field must be boolean.', 500);
    }
    if (r.isLiveAuthority !== undefined && typeof r.isLiveAuthority !== 'boolean') {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Protected root isLiveAuthority field must be boolean.', 500);
    }

    const name = typeof r.name === 'string' && r.name.length > 0 ? r.name : 'protectedRoot';
    const isLiveAuthority = Boolean(r.isLiveAuthority || name === 'authorityDir' || name === 'liveDir');
    const isOptional = Boolean(r.optional === true || r.required === false);
    const required = isLiveAuthority ? true : !isOptional;

    if (isLiveAuthority) hasLive = true;
    if (name === 'notesDir' || name === 'notes') hasNotes = true;
    if (name === 'authDir' || name === 'auth') hasAuth = true;

    roots.push({
      name,
      path: r.path,
      required,
      isLiveAuthority
    });
  }

  return { roots, hasLive, hasNotes, hasAuth };
}

function parseProtectedRootDescriptor(key, val, optionalSet, defaultLive = false) {
  if (val === undefined || val === null) return null;
  let pathVal = '';
  let isOpt = optionalSet.has(key);

  if (typeof val === 'string') {
    if (val.length === 0 || val.trim().length === 0) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `Empty path for protected root ${key}.`, 500);
    }
    if (val.trim() !== val) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `Protected root path for ${key} contains invalid whitespace.`, 500);
    }
    pathVal = val;
  } else if (typeof val === 'object' && !Array.isArray(val)) {
    const allowedDescKeys = new Set(['path', 'optional', 'required']);
    for (const dk of Object.keys(val)) {
      if (!allowedDescKeys.has(dk)) {
        throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `Invalid descriptor field ${dk} for ${key}.`, 500);
      }
    }
    if (typeof val.path !== 'string' || val.path.length === 0 || val.path.trim().length === 0) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `Empty path for protected root ${key}.`, 500);
    }
    if (val.path.trim() !== val.path) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `Protected root path for ${key} contains invalid whitespace.`, 500);
    }
    if (val.optional !== undefined && typeof val.optional !== 'boolean') {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `Optional field for ${key} must be boolean.`, 500);
    }
    if (val.required !== undefined && typeof val.required !== 'boolean') {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `Required field for ${key} must be boolean.`, 500);
    }
    pathVal = val.path;
    if (val.optional === true || val.required === false) isOpt = true;
  } else {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `Invalid protected root entry for ${key}.`, 500);
  }

  const isLiveAuthority = defaultLive;
  const required = isLiveAuthority ? true : !isOpt;
  return {
    name: key,
    path: pathVal,
    required,
    isLiveAuthority
  };
}

function normalizeProtectedRootsObject(protectedRoots) {
  const knownKeys = new Set([
    'authorityDir', 'liveDir', 'notesDir', 'authDir',
    'mediaDir', 'webDir', 'staticDir', 'optionalRoots'
  ]);
  for (const k of Object.keys(protectedRoots)) {
    if (!knownKeys.has(k)) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `Protected roots configuration contains unsupported key: ${k}`, 500);
    }
  }

  if (Object.keys(protectedRoots).length === 0) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Protected roots configuration must not be empty.', 500);
  }

  if (protectedRoots.optionalRoots !== undefined) {
    if (!Array.isArray(protectedRoots.optionalRoots)) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'optionalRoots must be an array.', 500);
    }
    for (const item of protectedRoots.optionalRoots) {
      if (typeof item !== 'string' || item.length === 0 || item.trim() !== item) {
        throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'optionalRoots contains malformed entry.', 500);
      }
      if (item === 'authorityDir' || item === 'liveDir') {
        throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Live sensor authority storage cannot be optional.', 500);
      }
      if (protectedRoots[item] === undefined) {
        throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `optionalRoots entry ${item} is not declared in configuration.`, 500);
      }
    }
  }

  const optionalSet = new Set(
    Array.isArray(protectedRoots.optionalRoots) ? protectedRoots.optionalRoots : []
  );

  const roots = [];
  let hasLive = false;
  let hasNotes = false;
  let hasAuth = false;

  const authorityEntry = parseProtectedRootDescriptor('authorityDir', protectedRoots.authorityDir, optionalSet, true);
  const liveEntry = parseProtectedRootDescriptor('liveDir', protectedRoots.liveDir, optionalSet, true);

  if (authorityEntry && liveEntry) {
    if (authorityEntry.path !== liveEntry.path) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Contradictory live authority root alias configuration.', 500);
    }
    roots.push(authorityEntry);
    roots.push(liveEntry);
    hasLive = true;
  } else if (authorityEntry) {
    roots.push(authorityEntry);
    hasLive = true;
  } else if (liveEntry) {
    roots.push(liveEntry);
    hasLive = true;
  }

  const notesEntry = parseProtectedRootDescriptor('notesDir', protectedRoots.notesDir, optionalSet);
  if (notesEntry) {
    roots.push(notesEntry);
    hasNotes = true;
  }
  const authDirEntry = parseProtectedRootDescriptor('authDir', protectedRoots.authDir, optionalSet);
  if (authDirEntry) {
    roots.push(authDirEntry);
    hasAuth = true;
  }

  for (const otherKey of ['mediaDir', 'webDir', 'staticDir']) {
    const otherEntry = parseProtectedRootDescriptor(otherKey, protectedRoots[otherKey], optionalSet);
    if (otherEntry) roots.push(otherEntry);
  }

  return { roots, hasLive, hasNotes, hasAuth };
}

function normalizeRecoveryProtectedRoots(protectedRoots) {
  if (!protectedRoots || typeof protectedRoots !== 'object') {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Protected roots configuration is required and must not be empty.', 500);
  }

  const { roots, hasLive, hasNotes, hasAuth } = Array.isArray(protectedRoots)
    ? normalizeProtectedRootsArray(protectedRoots)
    : normalizeProtectedRootsObject(protectedRoots);

  if (!hasLive || !hasNotes || !hasAuth) {
    throw recoveryError(
      'SENSOR_RECOVERY_STORAGE_INSECURE',
      'Protected roots configuration requires declared live, notes, and auth roots.',
      500
    );
  }

  return roots;
}

function validateRecoveryRoot({ recoveryRoot, protectedRoots, fs: fsImpl = fs }) {
  if (recoveryRoot === undefined || recoveryRoot === null || typeof recoveryRoot !== 'string' || recoveryRoot.trim() === '') {
    throw recoveryError('SENSOR_RECOVERY_ROOT_UNAVAILABLE', 'Sensor authority recovery root is unset or disabled.', 503);
  }
  if (recoveryRoot.trim() !== recoveryRoot) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Recovery root path contains invalid whitespace.', 500);
  }

  const normalizedRoots = normalizeRecoveryProtectedRoots(protectedRoots);

  let result;
  try {
    result = validateSnapshotParent(recoveryRoot, normalizedRoots, fsImpl);
  } catch (err) {
    if (err.code === 'SENSOR_AUTHORITY_STORAGE_INSECURE') {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', err.message, 500);
    }
    throw err;
  }

  return Object.freeze({
    rootPath: recoveryRoot,
    stat: result.stat,
    dev: result.dev,
    ino: result.ino
  });
}

function validateExactLedger(ledger, expectedRecoveryId, expectedJobId, expectedArchiveSha, expectedBoundAtUtc = null) {
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Target binding ledger is corrupt.', 500);
  }

  const keys = Object.keys(ledger).sort();
  const expectedKeys = ['archive_sha256', 'bound_at_utc', 'contract_version', 'job_id', 'recovery_id'];
  if (keys.length !== expectedKeys.length || !keys.every((k, i) => k === expectedKeys[i])) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Target binding ledger fields are divergent or unexpected.', 500);
  }

  if (ledger.contract_version !== LEDGER_CONTRACT_VERSION ||
      typeof ledger.bound_at_utc !== 'string' ||
      !ISO_DATE.test(ledger.bound_at_utc) ||
      Number.isNaN(Date.parse(ledger.bound_at_utc))) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Target binding ledger contract or timestamp is invalid.', 500);
  }

  if (expectedBoundAtUtc && ledger.bound_at_utc !== expectedBoundAtUtc) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Target binding ledger timestamp changed.', 500);
  }

  if (ledger.recovery_id !== expectedRecoveryId ||
      ledger.job_id !== expectedJobId ||
      ledger.archive_sha256 !== expectedArchiveSha) {
    throw recoveryError('SENSOR_RECOVERY_TARGET_DIVERGENT', 'Preexisting recovery target is bound to different job or archive.', 409);
  }
}

function validateExactAllocation(sidecar, expectedRecoveryId, expectedJobId, expectedArchiveSha, expectedToken = null) {
  if (!sidecar || typeof sidecar !== 'object' || Array.isArray(sidecar)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Target allocation sidecar is corrupt.', 500);
  }

  if (sidecar.contract_version !== ALLOCATION_CONTRACT_VERSION) {
    const reason = sidecar.contract_version === LEGACY_ALLOCATION_CONTRACT_VERSION
      ? 'Legacy partial allocation requires manual resolution.'
      : 'Unsupported partial allocation contract requires manual resolution.';
    throw recoveryError('SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', reason, 409);
  }

  const keys = Object.keys(sidecar).sort();
  const expectedKeys = [
    'allocated_at_utc', 'allocation_token', 'anchor_filename', 'archive_sha256',
    'contract_version', 'job_id', 'partial_dev', 'partial_ino', 'recovery_id'
  ];
  if (keys.length !== expectedKeys.length || !keys.every((k, i) => k === expectedKeys[i])) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Target allocation sidecar fields are divergent or unexpected.', 500);
  }

  if (sidecar.contract_version !== ALLOCATION_CONTRACT_VERSION ||
      sidecar.anchor_filename !== TARGET_ALLOCATION_ANCHOR_FILENAME ||
      typeof sidecar.allocated_at_utc !== 'string' ||
      !ISO_DATE.test(sidecar.allocated_at_utc) ||
      Number.isNaN(Date.parse(sidecar.allocated_at_utc)) ||
      typeof sidecar.allocation_token !== 'string' ||
      !ALLOCATION_TOKEN_RE.test(sidecar.allocation_token) ||
      typeof sidecar.partial_dev !== 'number' ||
      !Number.isSafeInteger(sidecar.partial_dev) ||
      typeof sidecar.partial_ino !== 'number' ||
      !Number.isSafeInteger(sidecar.partial_ino)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Target allocation sidecar schema is invalid.', 500);
  }

  if (sidecar.recovery_id !== expectedRecoveryId ||
      sidecar.job_id !== expectedJobId ||
      sidecar.archive_sha256 !== expectedArchiveSha) {
    throw recoveryError('SENSOR_RECOVERY_TARGET_DIVERGENT', 'Preexisting allocation sidecar is bound to different job or archive.', 409);
  }

  if (expectedToken !== null && sidecar.allocation_token !== expectedToken) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Allocation token mismatch against durable sidecar.', 409);
  }
}

module.exports = {
  LEDGER_CONTRACT_VERSION,
  ALLOCATION_CONTRACT_VERSION,
  TARGET_DB_FILENAME,
  TARGET_PARTIAL_FILENAME,
  TARGET_LEDGER_FILENAME,
  TARGET_ALLOCATION_FILENAME,
  TARGET_ALLOCATION_ANCHOR_FILENAME,
  HEX32,
  HEX64,
  UUID4,
  ALLOCATION_TOKEN_RE,
  DIR_MODE,
  FILE_MODE,
  recoveryError,
  matchesPrivateFile,
  readBoundedFileSync,
  fsyncDirectory,
  fsyncFile,
  writeAllSync,
  sanitizeErrorCause,
  normalizeRecoveryProtectedRoots,
  validateRecoveryRoot,
  validateExactLedger,
  validateExactAllocation
};
