'use strict';

const crypto = require('crypto');
const { dlaEvidenceError } = require('./errors');
const { encodeCell, decodeCell } = require('./codec');
const { DIGEST_CLASSES, SPEC_DATA_SHA256 } = require('./source-spec');
const { hashSensorPayload } = require('../sensor-authority-canonical');
const { canonicalBytes } = require('../sensor-logical-series-canonical');

const ROW_DOMAIN = 'GAIA_DLA_ROW_V1';
const TABLE_DOMAIN = 'GAIA_DLA_TABLE_V1';
const ROOT_DOMAIN = 'GAIA_DLA_ROOT_V1';

const HEX64_REGEX = /^[0-9a-f]{64}$/;

function sha256(value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function updateFramed(hash, marker, bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64BE(BigInt(buf.length), 0);
  hash.update(marker);
  hash.update(lenBuf);
  hash.update(buf);
}

function cellToBytes(cell) {
  const marker = cell[0];
  if (marker === 'N') {
    return { marker: 'N', bytes: Buffer.alloc(0) };
  }
  if (marker === 'I') {
    return { marker: 'I', bytes: Buffer.from(cell[1], 'utf8') };
  }
  if (marker === 'R') {
    return { marker: 'R', bytes: Buffer.from(cell[1], 'hex') };
  }
  if (marker === 'T') {
    return { marker: 'T', bytes: Buffer.from(cell[1], 'base64') };
  }
  return { marker: 'B', bytes: Buffer.from(cell[1], 'base64') };
}

function hashRow(rowOrCells, columnDefs) {
  if (!rowOrCells || typeof rowOrCells !== 'object') {
    throw dlaEvidenceError('Row data must be an object or cell array');
  }
  if (!Array.isArray(columnDefs)) {
    throw dlaEvidenceError('Column definitions must be an array');
  }

  const hash = crypto.createHash('sha256');
  updateFramed(hash, 'D', ROW_DOMAIN);

  const isCellArray = Array.isArray(rowOrCells);
  if (isCellArray) {
    if (rowOrCells.length !== columnDefs.length) {
      throw dlaEvidenceError(
        `Cell count mismatch in hashRow: expected ${columnDefs.length}, got ${rowOrCells.length}`
      );
    }
  } else {
    const expectedCols = new Set(columnDefs.map(c => c.name));
    for (const key of Object.keys(rowOrCells)) {
      if (!expectedCols.has(key)) {
        throw dlaEvidenceError(`Row contains unknown property: ${key}`);
      }
    }
  }

  for (let i = 0; i < columnDefs.length; i += 1) {
    const col = columnDefs[i];
    let cell;
    if (isCellArray) {
      cell = rowOrCells[i];
      const decoded = decodeCell(cell, col.type);
      if (decoded === null && col.notnull) {
        throw dlaEvidenceError(`Column ${col.name} cannot be null`);
      }
    } else {
      if (!Object.hasOwn(rowOrCells, col.name)) {
        throw dlaEvidenceError(`Row is missing required property: ${col.name}`);
      }
      const val = rowOrCells[col.name];
      if (val === null && col.notnull) {
        throw dlaEvidenceError(`Column ${col.name} cannot be null`);
      }
      cell = encodeCell(val, col.type);
    }

    const { marker, bytes } = cellToBytes(cell);
    updateFramed(hash, 'K', col.name);
    updateFramed(hash, marker, bytes);
  }

  return hash.digest('hex');
}

function createTableHasher(tableName, expectedRowCount) {
  if (typeof tableName !== 'string' || !tableName.length) {
    throw dlaEvidenceError('Table name must be a non-empty string');
  }

  let count;
  if (typeof expectedRowCount === 'bigint') {
    if (expectedRowCount < 0n || expectedRowCount > 0xffffffffffffffffn) {
      throw dlaEvidenceError('expectedRowCount out of 64-bit bounds');
    }
    count = expectedRowCount;
  } else if (typeof expectedRowCount === 'number' && Number.isSafeInteger(expectedRowCount) && expectedRowCount >= 0) {
    count = BigInt(expectedRowCount);
  } else {
    throw dlaEvidenceError('Invalid expectedRowCount');
  }

  const hash = crypto.createHash('sha256');
  updateFramed(hash, 'D', TABLE_DOMAIN);
  updateFramed(hash, 'M', tableName);

  const countBuf = Buffer.alloc(8);
  countBuf.writeBigUInt64BE(count, 0);
  updateFramed(hash, 'C', countBuf);

  let seenCount = 0n;
  let finalized = false;

  return {
    update(rowHash) {
      if (finalized) {
        throw dlaEvidenceError('Cannot update finalized table hasher');
      }
      if (typeof rowHash !== 'string' || !HEX64_REGEX.test(rowHash)) {
        throw dlaEvidenceError(`Invalid row hash: ${rowHash}`);
      }
      if (seenCount >= count) {
        throw dlaEvidenceError(`Table hasher saw more rows than declared count (${count})`);
      }
      seenCount += 1n;
      updateFramed(hash, 'H', Buffer.from(rowHash, 'hex'));
    },
    digest() {
      if (finalized) {
        throw dlaEvidenceError('Table hasher already finalized');
      }
      finalized = true;
      if (seenCount !== count) {
        throw dlaEvidenceError(`Table hasher expected ${count} rows, but saw ${seenCount}`);
      }
      return hash.digest('hex');
    }
  };
}

function hashTable(tableName, rowHashes) {
  if (!Array.isArray(rowHashes)) {
    throw dlaEvidenceError('Row hashes must be an array');
  }
  const hasher = createTableHasher(tableName, rowHashes.length);
  for (const h of rowHashes) {
    hasher.update(h);
  }
  return hasher.digest();
}

function hashTableFromIterable(tableName, expectedRowCount, iterable) {
  const hasher = createTableHasher(tableName, expectedRowCount);
  for (const h of iterable) {
    hasher.update(h);
  }
  return hasher.digest();
}

function hashOverallRoot(tables, { specSha256 = SPEC_DATA_SHA256 } = {}) {
  if (!Array.isArray(tables)) {
    throw dlaEvidenceError('Tables must be an array');
  }
  if (typeof specSha256 !== 'string' || !HEX64_REGEX.test(specSha256)) {
    throw dlaEvidenceError('Invalid specSha256 bound into root');
  }

  const sorted = [...tables].sort((a, b) =>
    Buffer.compare(Buffer.from(a.tableName, 'utf8'), Buffer.from(b.tableName, 'utf8'))
  );

  const tableNames = new Set();
  for (const t of sorted) {
    if (!t || typeof t.tableName !== 'string' || typeof t.tableRoot !== 'string') {
      throw dlaEvidenceError('Invalid table descriptor in hashOverallRoot');
    }
    if (!HEX64_REGEX.test(t.tableRoot)) {
      throw dlaEvidenceError(`Invalid table root hex in hashOverallRoot: ${t.tableRoot}`);
    }
    if (t.rowCount === undefined || t.rowCount === null) {
      throw dlaEvidenceError(`Missing explicit rowCount for table ${t.tableName}`);
    }
    let isValidCount = false;
    if (typeof t.rowCount === 'bigint' && t.rowCount >= 0n && t.rowCount <= 0xffffffffffffffffn) {
      isValidCount = true;
    } else if (typeof t.rowCount === 'number' && Number.isSafeInteger(t.rowCount) && t.rowCount >= 0) {
      isValidCount = true;
    }
    if (!isValidCount) {
      throw dlaEvidenceError(`Invalid rowCount for table ${t.tableName}`);
    }

    if (tableNames.has(t.tableName)) {
      throw dlaEvidenceError(`Duplicate table name in hashOverallRoot: ${t.tableName}`);
    }
    tableNames.add(t.tableName);
  }

  const hash = crypto.createHash('sha256');
  updateFramed(hash, 'D', ROOT_DOMAIN);
  updateFramed(hash, 'S', Buffer.from(specSha256, 'hex'));

  const countBuf = Buffer.alloc(8);
  countBuf.writeBigUInt64BE(BigInt(sorted.length), 0);
  updateFramed(hash, 'C', countBuf);

  for (let i = 0; i < sorted.length; i += 1) {
    const t = sorted[i];
    updateFramed(hash, 'M', t.tableName);

    const rowCount = typeof t.rowCount === 'bigint' ? t.rowCount : BigInt(t.rowCount);
    const rowCountBuf = Buffer.alloc(8);
    rowCountBuf.writeBigUInt64BE(rowCount, 0);
    updateFramed(hash, 'C', rowCountBuf);
    updateFramed(hash, 'H', Buffer.from(t.tableRoot, 'hex'));
  }

  return hash.digest('hex');
}

const RECOMPUTABLE_REGISTRY = Object.freeze({
  sensor_config_revisions: (row, options) => {
    if (typeof row.payload_json !== 'string' || typeof row.payload_hash !== 'string') {
      return { valid: false, reason: 'Missing payload_json or payload_hash' };
    }
    const computed = sha256(Buffer.from(row.payload_json, 'utf8'));
    if (computed !== row.payload_hash) {
      return { valid: false, reason: `Hash mismatch: expected ${row.payload_hash}, got ${computed}` };
    }
    return { valid: true, recomputable: true };
  },

  sensor_calibration_revisions: (row, options) => {
    if (typeof row.payload_json !== 'string' || typeof row.payload_hash !== 'string') {
      return { valid: false, reason: 'Missing payload_json or payload_hash' };
    }
    const computed = sha256(Buffer.from(row.payload_json, 'utf8'));
    if (computed !== row.payload_hash) {
      return { valid: false, reason: `Hash mismatch: expected ${row.payload_hash}, got ${computed}` };
    }
    return { valid: true, recomputable: true };
  },

  sensor_events: (row, options) => {
    if (!row.payload_hash) {
      return { valid: false, reason: 'Missing payload_hash on event' };
    }
    const gapRangeEnd = options?.gap_range_end !== undefined
      ? options.gap_range_end
      : (row.gap_range_end !== undefined ? row.gap_range_end : null);
    const gapReason = options?.gap_reason !== undefined
      ? options.gap_reason
      : (row.gap_reason !== undefined ? row.gap_reason : null);

    const payload = {
      version: 'sensor-event-payload-v1',
      event_type: row.event_type !== undefined ? row.event_type : null,
      producer_id: row.producer_id !== undefined ? row.producer_id : null,
      generation_id: row.generation_id !== undefined ? row.generation_id : null,
      sequence: row.sequence !== undefined ? (typeof row.sequence === 'bigint' ? Number(row.sequence) : row.sequence) : null,
      terrarium_id: row.terrarium_id !== undefined ? row.terrarium_id : null,
      label: row.label !== undefined ? row.label : null,
      config_revision_id: row.config_revision_id !== undefined ? row.config_revision_id : null,
      calibration_revision_id: row.calibration_revision_id !== undefined ? row.calibration_revision_id : null,
      observed_at_utc: row.observed_at_utc !== undefined ? row.observed_at_utc : null,
      original_timestamp: row.original_timestamp !== undefined ? row.original_timestamp : null,
      source_timezone: row.source_timezone !== undefined ? row.source_timezone : null,
      raw_value: row.raw_value !== undefined ? row.raw_value : null,
      raw_unit: row.raw_unit !== undefined ? row.raw_unit : null,
      calibrated_value: row.calibrated_value !== undefined ? row.calibrated_value : null,
      calibrated_unit: row.calibrated_unit !== undefined ? row.calibrated_unit : null,
      heater_state: row.heater_state !== undefined ? row.heater_state : null,
      heater_reason: row.heater_reason !== undefined ? row.heater_reason : null,
      gap_range_end: gapRangeEnd !== null ? (typeof gapRangeEnd === 'bigint' ? Number(gapRangeEnd) : gapRangeEnd) : null,
      gap_reason: gapReason
    };
    try {
      const computed = hashSensorPayload(payload);
      if (computed !== row.payload_hash) {
        return { valid: false, reason: `Event payload_hash mismatch: expected ${row.payload_hash}, got ${computed}` };
      }
      return { valid: true, recomputable: true };
    } catch (_err) {
      return { valid: false, reason: 'Invalid event payload structure' };
    }
  },

  sensor_logical_purpose_requests: (row, options) => {
    if (!row.request_blob || !row.request_sha256) {
      return { valid: false, reason: 'Missing request_blob or request_sha256' };
    }
    const computed = sha256(row.request_blob);
    if (computed !== row.request_sha256) {
      return { valid: false, reason: `Purpose request_sha256 mismatch: expected ${row.request_sha256}, got ${computed}` };
    }
    return { valid: true, recomputable: true };
  },

  sensor_logical_purpose_events: (row, options) => {
    if (!row.entry_sha256) {
      return { valid: false, reason: 'Missing entry_sha256 on purpose event' };
    }
    const payload = {
      event_id: row.event_id,
      operation_id: row.operation_id,
      series_id: row.series_id,
      prior_purpose: row.prior_purpose,
      new_purpose: row.new_purpose,
      prior_version: typeof row.prior_version === 'bigint' ? Number(row.prior_version) : row.prior_version,
      new_version: typeof row.new_version === 'bigint' ? Number(row.new_version) : row.new_version,
      request_sha256: row.request_sha256,
      created_at_ms: typeof row.created_at_ms === 'bigint' ? Number(row.created_at_ms) : row.created_at_ms
    };
    const computed = sha256(canonicalBytes(payload));
    if (computed !== row.entry_sha256) {
      return { valid: false, reason: `Purpose event entry_sha256 mismatch: expected ${row.entry_sha256}, got ${computed}` };
    }
    return { valid: true, recomputable: true };
  },

  sensor_logical_name_events: (row, options) => {
    if (!row.entry_sha256) {
      return { valid: false, reason: 'Missing entry_sha256 on name event' };
    }
    const payload = {
      event_id: row.event_id,
      operation_id: row.operation_id,
      series_id: row.series_id,
      prior_name: row.prior_name,
      new_name: row.new_name,
      prior_version: typeof row.prior_version === 'bigint' ? Number(row.prior_version) : row.prior_version,
      new_version: typeof row.new_version === 'bigint' ? Number(row.new_version) : row.new_version,
      request_sha256: row.request_sha256,
      created_at_ms: typeof row.created_at_ms === 'bigint' ? Number(row.created_at_ms) : row.created_at_ms
    };
    const computed = sha256(canonicalBytes(payload));
    if (computed !== row.entry_sha256) {
      return { valid: false, reason: `Name event entry_sha256 mismatch: expected ${row.entry_sha256}, got ${computed}` };
    }
    return { valid: true, recomputable: true };
  },

  sensor_logical_intents: (row, options) => {
    if (!row.intent_blob || !row.intent_hash) {
      return { valid: false, reason: 'Missing intent_blob or intent_hash' };
    }
    const computed = sha256(row.intent_blob);
    if (computed !== row.intent_hash) {
      return { valid: false, reason: `Hash mismatch for intent_blob: expected ${row.intent_hash}, got ${computed}` };
    }
    return { valid: true, recomputable: true };
  },

  sensor_logical_import_applications: (row, options) => {
    if (!row.result_blob || !row.result_hash) {
      return { valid: false, reason: 'Missing result_blob or result_hash' };
    }
    const computed = sha256(row.result_blob);
    if (computed !== row.result_hash) {
      return { valid: false, reason: `Hash mismatch for result_blob: expected ${row.result_hash}, got ${computed}` };
    }
    return { valid: true, recomputable: true };
  },

  sensor_migration_premap_exclusions: (row, options) => {
    if (typeof row.payload_hash !== 'string' || !HEX64_REGEX.test(row.payload_hash)) {
      return { valid: false, reason: 'Invalid exclusion payload_hash format' };
    }
    return { valid: true, recomputable: false, opaque: true };
  },

  sensor_migration_lineage: (row, options) => {
    if (typeof row.payload_hash !== 'string' || !HEX64_REGEX.test(row.payload_hash)) {
      return { valid: false, reason: 'Invalid lineage payload_hash format' };
    }
    return { valid: true, recomputable: false, opaque: true };
  },

  sensor_migration_mapped_baseline: (row, options) => {
    if (typeof row.payload_hash !== 'string' || !HEX64_REGEX.test(row.payload_hash)) {
      return { valid: false, reason: 'Invalid mapped_baseline payload_hash format' };
    }
    return { valid: true, recomputable: false, opaque: true };
  },

  // Remaining retained tables are opaque or non-hash evidence
  sensor_producers: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_generations: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_generation_revisions: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_provisioning_acknowledgments: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_staged_acknowledgments: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_gap_markers: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_activation_authorizations: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_activation_transitions: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_activation_old_watermarks: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_activation_new_generations: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_migration_checkpoints: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_migration_checkpoint_watermarks: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_migration_allocations: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_migration_chunk_checkpoints: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_assignment_node_maps: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_assignment_requests: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_assignment_request_probes: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_assignment_request_resets: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_assignment_operations: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_assignment_entries: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_assignment_scope_reservations: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_assignment_state_events: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_assignment_publications: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_assignment_artifacts: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_assignment_receipts: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_assignment_closing_watermarks: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_logical_series: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_logical_name_reservations: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_logical_memberships: () => ({ valid: true, recomputable: false, opaque: true }),
  sensor_logical_rename_requests: () => ({ valid: true, recomputable: false, opaque: true })
});

function verifyRecomputableContentHash(tableName, row, options = {}) {
  if (!row || typeof row !== 'object') {
    throw dlaEvidenceError('Row must be an object');
  }

  const verifier = RECOMPUTABLE_REGISTRY[tableName];
  if (!verifier) {
    throw dlaEvidenceError(`Unknown table in verifyRecomputableContentHash: ${tableName}`);
  }

  return verifier(row, options);
}

function isOpaqueDigest(digestClass) {
  return digestClass === DIGEST_CLASSES.OPAQUE_SOURCE;
}

module.exports = {
  ROW_DOMAIN,
  TABLE_DOMAIN,
  ROOT_DOMAIN,
  sha256,
  hashRow,
  createTableHasher,
  hashTable,
  hashTableFromIterable,
  hashOverallRoot,
  verifyRecomputableContentHash,
  isOpaqueDigest
};
