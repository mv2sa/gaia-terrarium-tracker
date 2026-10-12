'use strict';

const path = require('path');
const specData = require('../../../lib/sensor-authority-dla/spec.json');
const {
  EXERCISED_TABLES,
  PK_COLUMNS,
  ALLOWED_OPERATIONS,
  ALLOWED_FILE_CATEGORIES,
  MAX_WITNESS_BYTES,
  MAX_CHANGES,
  MAX_FILES,
  MAX_MEDIA,
  MAX_KEY_BYTES,
  computeWitnessDigest,
  computeSourceIdentity,
  computeSchemaDigest,
  computeDbIdentity
} = require('./witness');

const MIN_INT64 = -9223372036854775808n;
const MAX_INT64 = 9223372036854775807n;
const DECIMAL_REGEX = /^-?(0|[1-9][0-9]*)$/;

function createAdmissionError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function validatePath(relPath, category = null) {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw createAdmissionError('ADMISSION_INVALID_PATH', 'Path must be a non-empty string');
  }
  if (path.isAbsolute(relPath) || relPath.startsWith('/') || relPath.startsWith('\\')) {
    throw createAdmissionError('ADMISSION_ABSOLUTE_PATH', `Relative path required, got absolute: ${relPath}`);
  }
  const normalized = path.normalize(relPath);
  if (normalized.startsWith('..') || path.isAbsolute(normalized)) {
    throw createAdmissionError('ADMISSION_PATH_ESCAPE', `Path escapes root: ${relPath}`);
  }
  const parts = normalized.split(path.sep);
  if (parts.some(p => p === '.' || p === '..')) {
    throw createAdmissionError('ADMISSION_PATH_ESCAPE', `Path contains invalid components: ${relPath}`);
  }

  // Namespace checks
  if (category === 'care') {
    if (parts[0] !== 'care' || !normalized.endsWith('.jsonl')) {
      throw createAdmissionError('ADMISSION_NAMESPACE_MISMATCH', `Care path must reside in care/ namespace: ${relPath}`);
    }
  } else if (category === 'observations') {
    if (parts[0] !== 'N' || parts[2] !== 'observations' || !normalized.endsWith('.jsonl')) {
      throw createAdmissionError('ADMISSION_NAMESPACE_MISMATCH', `Observation path must reside in N/<terrarium>/observations/: ${relPath}`);
    }
  } else if (category === 'profile') {
    if (parts[0] !== 'R' || !normalized.endsWith('.json')) {
      throw createAdmissionError('ADMISSION_NAMESPACE_MISMATCH', `Profile path must reside in R/<terrarium>/: ${relPath}`);
    }
  } else if (category === 'continuity') {
    if (parts[0] !== 'N' || parts[1] !== 'keeper-continuity' || !normalized.endsWith('.json')) {
      throw createAdmissionError('ADMISSION_NAMESPACE_MISMATCH', `Continuity path must reside in N/keeper-continuity/: ${relPath}`);
    }
  } else if (category === 'media') {
    if (parts[0] !== 'media') {
      throw createAdmissionError('ADMISSION_NAMESPACE_MISMATCH', `Media path must reside in media/ namespace: ${relPath}`);
    }
  }

  return normalized;
}

function validateKey(table, key) {
  if (!key || typeof key !== 'object' || Array.isArray(key)) {
    throw createAdmissionError('ADMISSION_MISSING_KEY', `Key must be an object for table ${table}`);
  }

  const expectedPks = PK_COLUMNS[table];
  if (!expectedPks) {
    throw createAdmissionError('ADMISSION_UNKNOWN_TABLE', `Unknown table for key validation: ${table}`);
  }

  const keyProps = Object.keys(key);
  if (keyProps.length !== expectedPks.length) {
    throw createAdmissionError(
      'ADMISSION_MISSING_KEY',
      `Key property count mismatch for ${table}: expected ${expectedPks.length}, got ${keyProps.length}`
    );
  }

  const tableSpec = specData.tables[table];

  for (const col of expectedPks) {
    if (!Object.hasOwn(key, col) || key[col] === null || key[col] === undefined) {
      throw createAdmissionError(
        'ADMISSION_MISSING_KEY',
        `Missing required key column ${col} for table ${table}`
      );
    }

    const val = key[col];
    const colDef = tableSpec && tableSpec.columns ? tableSpec.columns[col] : null;
    const colType = colDef ? (colDef.dla_type || colDef.source_type).toUpperCase() : (col === 'sequence' ? 'INTEGER' : 'TEXT');

    if (colType === 'INTEGER') {
      // Must be a canonical int64 decimal string
      if (typeof val !== 'string' || !DECIMAL_REGEX.test(val) || val === '-0') {
        throw createAdmissionError(
          'ADMISSION_INVALID_KEY_INTEGER',
          `Integer key column ${col} must be a canonical decimal integer string, got: ${val}`
        );
      }
      try {
        const bi = BigInt(val);
        if (bi < MIN_INT64 || bi > MAX_INT64) {
          throw createAdmissionError('ADMISSION_KEY_OUT_OF_BOUNDS', `Integer key ${col} out of int64 bounds`);
        }
      } catch (_) {
        throw createAdmissionError('ADMISSION_INVALID_KEY_INTEGER', `Invalid integer in key ${col}`);
      }
    } else {
      // TEXT key column: must be string, preserved exactly
      if (typeof val !== 'string') {
        throw createAdmissionError(
          'ADMISSION_INVALID_KEY_TEXT',
          `Text key column ${col} must be an exact string, got: ${typeof val}`
        );
      }
      if (Buffer.byteLength(val, 'utf8') > MAX_KEY_BYTES) {
        throw createAdmissionError('ADMISSION_KEY_TOO_LARGE', `Key column ${col} exceeds maximum bytes`);
      }
    }
  }

  for (const col of keyProps) {
    if (!expectedPks.includes(col)) {
      throw createAdmissionError(
        'ADMISSION_INVALID_KEY',
        `Unexpected key column ${col} for table ${table}`
      );
    }
  }
}

function validateIdentityObject(idObj, label) {
  if (!idObj || typeof idObj !== 'object') {
    throw createAdmissionError('ADMISSION_INVALID_IDENTITY', `${label} must be a non-null object`);
  }
  const req = ['ino', 'size', 'mtimeNs', 'ctimeNs'];
  for (const r of req) {
    if (!Object.hasOwn(idObj, r) || idObj[r] === null || idObj[r] === undefined) {
      throw createAdmissionError('ADMISSION_INVALID_IDENTITY', `${label} missing required field ${r}`);
    }
  }
}

function matchIdentities(a, b) {
  if (!a || !b) return false;
  return a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function admitWitness({
  witness,
  context,
  lastCut,
  containedSourceRoots = null,
  freshSourceCheck = true
} = {}) {
  if (!witness || typeof witness !== 'object' || Array.isArray(witness)) {
    throw createAdmissionError('ADMISSION_INVALID_SHAPE', 'Witness must be a non-null object');
  }

  const serialized = JSON.stringify(witness);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_WITNESS_BYTES) {
    throw createAdmissionError('ADMISSION_PAYLOAD_TOO_LARGE', 'Witness exceeds maximum size');
  }

  if (witness.version !== 1) {
    throw createAdmissionError('ADMISSION_INVALID_VERSION', `Expected version 1, got ${witness.version}`);
  }

  if (!context || typeof context !== 'object') {
    throw createAdmissionError('ADMISSION_CONTEXT_REQUIRED', 'Context must be provided for admission');
  }

  if (witness.incarnation !== context.incarnation) {
    throw createAdmissionError(
      'ADMISSION_INCARNATION_MISMATCH',
      `Witness incarnation ${witness.incarnation} does not match context ${context.incarnation}`
    );
  }

  if (witness.schemaDigest !== context.schemaDigest) {
    throw createAdmissionError(
      'ADMISSION_SCHEMA_INVALIDATED',
      'Schema changes invalidate trusted seed'
    );
  }

  if (witness.specDigest !== context.specDigest) {
    throw createAdmissionError(
      'ADMISSION_SPEC_MISMATCH',
      'Witness spec digest does not match context'
    );
  }

  if (witness.filterDigest !== context.filterDigest) {
    throw createAdmissionError(
      'ADMISSION_FILTER_MISMATCH',
      'Witness filter digest does not match context'
    );
  }

  // Digest verification (always strictly recomputed, never self-asserted)
  const computedDigest = computeWitnessDigest(witness);
  if (computedDigest !== witness.digest) {
    throw createAdmissionError(
      'ADMISSION_DIGEST_MISMATCH',
      `Witness digest mismatch: computed ${computedDigest} !== declared ${witness.digest}`
    );
  }

  // Mandatory trusted parent cut requirement
  if (!lastCut || typeof lastCut !== 'object') {
    throw createAdmissionError('ADMISSION_PARENT_CUT_REQUIRED', 'An explicit trusted parent cut is required');
  }
  if (typeof lastCut.digest !== 'string' || !/^[0-9a-f]{64}$/.test(lastCut.digest) ||
      !lastCut.seriesTips || Array.isArray(lastCut.seriesTips) || typeof lastCut.seriesTips !== 'object' ||
      !lastCut.fileIdentities || Array.isArray(lastCut.fileIdentities) || typeof lastCut.fileIdentities !== 'object') {
    throw createAdmissionError('ADMISSION_TRUST_INPUT_REQUIRED', 'Parent digest, series tips and file identities are mandatory trust inputs');
  }

  // Non-negative safe-integer cut numbers only
  if (!Number.isSafeInteger(witness.cut.ordinal) || witness.cut.ordinal < 0 ||
      !Number.isSafeInteger(witness.cut.parentOrdinal) || witness.cut.parentOrdinal < 0) {
    throw createAdmissionError('ADMISSION_INVALID_CUT', 'Cut ordinals must be non-negative safe integers');
  }

  let isReplay = false;

  if (witness.cut.ordinal === lastCut.ordinal) {
    if (witness.cut.parentOrdinal !== lastCut.parentOrdinal) {
      throw createAdmissionError(
        'ADMISSION_CONFLICTING_REPLAY',
        'Cut ordinal matches lastCut but parentOrdinal differs'
      );
    }
    if (computedDigest !== lastCut.digest) {
      throw createAdmissionError(
        'ADMISSION_CONFLICTING_REPLAY',
        `Conflicting cut ordinal ${witness.cut.ordinal} with different digest`
      );
    }
    isReplay = true;
  } else {
    if (witness.cut.parentOrdinal !== lastCut.ordinal) {
      throw createAdmissionError(
        'ADMISSION_PARENT_ORDINAL_MISMATCH',
        `Cut parentOrdinal ${witness.cut.parentOrdinal} does not match last cut ordinal ${lastCut.ordinal}`
      );
    }
    if (witness.cut.ordinal !== lastCut.ordinal + 1) {
      throw createAdmissionError(
        'ADMISSION_ORDINAL_GAPPED',
        `Cut ordinal ${witness.cut.ordinal} is gapped from last cut ${lastCut.ordinal}`
      );
    }
  }

  // Changes validation
  if (!Array.isArray(witness.changes)) {
    throw createAdmissionError('ADMISSION_INVALID_CHANGES', 'Witness changes must be an array');
  }
  if (witness.changes.length > MAX_CHANGES) {
    throw createAdmissionError('ADMISSION_TOO_MANY_CHANGES', 'Changes count exceeds maximum');
  }

  for (const change of witness.changes) {
    if (!change || typeof change !== 'object') {
      throw createAdmissionError('ADMISSION_INVALID_CHANGE', 'Each change must be an object');
    }
    if (!EXERCISED_TABLES.includes(change.table)) {
      throw createAdmissionError('ADMISSION_UNKNOWN_TABLE', `Unsupported table in witness: ${change.table}`);
    }
    if (!ALLOWED_OPERATIONS.includes(change.operation)) {
      throw createAdmissionError('ADMISSION_UNKNOWN_OPERATION', `Unsupported operation in witness: ${change.operation}`);
    }
    validateKey(change.table, change.key);
  }

  // Files validation
  if (!Array.isArray(witness.files)) {
    throw createAdmissionError('ADMISSION_INVALID_FILES', 'Witness files must be an array');
  }
  if (witness.files.length > MAX_FILES) {
    throw createAdmissionError('ADMISSION_TOO_MANY_FILES', 'Files count exceeds maximum');
  }

  const parentFileIdentities = lastCut.fileIdentities;

  for (const file of witness.files) {
    if (!file || typeof file !== 'object') {
      throw createAdmissionError('ADMISSION_INVALID_FILE', 'Each file change must be an object');
    }
    validatePath(file.relativePath, file.category);
    if (!ALLOWED_FILE_CATEGORIES.includes(file.category)) {
      throw createAdmissionError('ADMISSION_UNKNOWN_FILE_CATEGORY', `Unsupported file category: ${file.category}`);
    }

    // Profile and continuity MUST be replacement, care and observations MUST be append
    if (file.category === 'profile' || file.category === 'continuity') {
      if (file.operation !== 'replace') {
        throw createAdmissionError('ADMISSION_INVALID_OPERATION', `${file.category} changes must be explicit replacement, not ${file.operation}`);
      }
    } else if (file.category === 'care' || file.category === 'observations') {
      if (file.operation !== 'append') {
        throw createAdmissionError('ADMISSION_INVALID_OPERATION', `${file.category} changes must be append, not ${file.operation}`);
      }
    }

    // Validate beforeIdentity vs parentCut
    validateIdentityObject(file.afterIdentity, `File ${file.relativePath} afterIdentity`);

    if (file.operation !== 'create') {
      validateIdentityObject(file.beforeIdentity, `File ${file.relativePath} beforeIdentity`);
      if (!Object.hasOwn(parentFileIdentities, file.relativePath)) {
        throw createAdmissionError('ADMISSION_TRUST_INPUT_REQUIRED', 'Changed file is absent from the trusted parent');
      }
      if (parentFileIdentities[file.relativePath]) {
        const expectedBefore = parentFileIdentities[file.relativePath];
        if (!matchIdentities(isReplay ? file.afterIdentity : file.beforeIdentity, expectedBefore)) {
          throw createAdmissionError(
            'ADMISSION_SOURCE_DRIFT',
            `Source drift on beforeIdentity for file: ${file.relativePath}`
          );
        }
      }
    }

    // Fresh source check against disk if roots provided
    if (freshSourceCheck && containedSourceRoots && containedSourceRoots.appDir) {
      const diskPath = path.join(containedSourceRoots.appDir, file.relativePath);
      const currentStat = computeSourceIdentity(diskPath);
      if (!currentStat || !matchIdentities(currentStat, file.afterIdentity)) {
        throw createAdmissionError(
          'ADMISSION_SOURCE_DRIFT',
          `Current filesystem state does not match afterIdentity for file: ${file.relativePath}`
        );
      }
    }
  }

  // Media validation
  if (!Array.isArray(witness.media)) {
    throw createAdmissionError('ADMISSION_INVALID_MEDIA', 'Witness media must be an array');
  }
  if (witness.media.length > MAX_MEDIA) {
    throw createAdmissionError('ADMISSION_TOO_MANY_MEDIA', 'Media count exceeds maximum');
  }

  for (const item of witness.media) {
    if (!item || typeof item !== 'object') {
      throw createAdmissionError('ADMISSION_INVALID_MEDIA_ITEM', 'Each media item must be an object');
    }
    validatePath(item.relativePath, 'media');
    if (!['create', 'replace', 'delete'].includes(item.operation)) {
      throw createAdmissionError('ADMISSION_INVALID_MEDIA_OPERATION', `Unsupported media operation: ${item.operation}`);
    }

    if (item.operation !== 'create') {
      validateIdentityObject(item.beforeIdentity, `Media ${item.relativePath} beforeIdentity`);
      if (!Object.hasOwn(parentFileIdentities, item.relativePath)) {
        throw createAdmissionError('ADMISSION_TRUST_INPUT_REQUIRED', 'Changed media is absent from the trusted parent');
      }
      if (parentFileIdentities[item.relativePath]) {
        const expectedBefore = parentFileIdentities[item.relativePath];
        if (!matchIdentities(isReplay ? item.afterIdentity : item.beforeIdentity, expectedBefore)) {
          throw createAdmissionError(
            'ADMISSION_SOURCE_DRIFT',
            `Source drift on beforeIdentity for media: ${item.relativePath}`
          );
        }
      }
    }
    if (isReplay && (!Object.hasOwn(parentFileIdentities, item.relativePath) ||
        !matchIdentities(item.afterIdentity, parentFileIdentities[item.relativePath]))) {
      throw createAdmissionError('ADMISSION_SOURCE_DRIFT', 'Replay media differs from the trusted cut');
    }

    if (item.operation !== 'delete') {
      validateIdentityObject(item.afterIdentity, `Media ${item.relativePath} afterIdentity`);
      if (freshSourceCheck && containedSourceRoots && containedSourceRoots.root) {
        const diskPath = path.join(containedSourceRoots.root, item.relativePath);
        const currentStat = computeSourceIdentity(diskPath);
        if (!currentStat || !matchIdentities(currentStat, item.afterIdentity)) {
          throw createAdmissionError(
            'ADMISSION_SOURCE_DRIFT',
            `Current filesystem state does not match afterIdentity for media: ${item.relativePath}`
          );
        }
      }
    }
  }

  return {
    admitted: true,
    replay: isReplay
  };
}

module.exports = {
  createAdmissionError,
  validatePath,
  validateKey,
  validateIdentityObject,
  matchIdentities,
  admitWitness,
  EXERCISED_TABLES,
  computeWitnessDigest,
  computeSourceIdentity,
  computeSchemaDigest,
  computeDbIdentity
};
