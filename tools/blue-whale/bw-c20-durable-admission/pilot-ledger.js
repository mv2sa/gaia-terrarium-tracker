'use strict';

const crypto = require('crypto');
const path = require('path');
const {
  SPEC,
  INCLUDED_TABLES,
  DROPPED_TABLES,
  getSourceProjectDescriptors,
  getCanonicalSpecDataSha256
} = require('../../../lib/sensor-authority-dla/source-spec');
const { MIGRATION_TABLES } = require('./db-guards');
const {
  setupLedgerConnection,
  validateCursorObject,
  validateParsedTransactionEnvelope
} = require('./pilot-ledger-sql');
const {
  canonicalJson,
  projectTouchedChanges
} = require('./db-projection');
const {
  RESEARCH_SCHEMA_VERSION,
  RESEARCH_SCHEMA_LABEL,
  expectedPilotFingerprintDigest,
  actualPilotFingerprintDigest,
  validatePilotSettingsAndSchema
} = require('./pilot-schema');

const ENROLLED_PILOT_LEDGERS = new WeakMap();
const ENROLLED_LEDGERS_BY_DB = new WeakMap();

const ZERO_DIGEST = '0'.repeat(64);

function verifyContiguousJournalRows(rows, startSeq, endSeq, expectedParentDigest, context) {
  const expectedCount = endSeq - startSeq + 1n;
  if (BigInt(rows.length) !== expectedCount) {
    const err = new Error(`Journal sequence gap detected: expected ${expectedCount} entries, found ${rows.length}`);
    err.code = 'SEQUENCE_GAP';
    throw err;
  }

  const transactions = [];
  let prevDigest = expectedParentDigest;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const currentSeq = startSeq + BigInt(i);

    if (row.sequence !== currentSeq) {
      const err = new Error(`Sequence gap detected: expected ${currentSeq}, found ${row.sequence}`);
      err.code = 'SEQUENCE_GAP';
      throw err;
    }
    if (row.parent_digest !== prevDigest) {
      const err = new Error(`Digest chain broken at sequence ${currentSeq}: parent ${row.parent_digest} !== ${prevDigest}`);
      err.code = 'DIGEST_CHAIN_BROKEN';
      throw err;
    }

    let parsed;
    try {
      parsed = JSON.parse(row.transaction_json);
    } catch (parseErr) {
      const err = new Error(`Corrupt transaction JSON at sequence ${currentSeq}: ${parseErr.message}`);
      err.code = 'CORRUPT_JOURNAL';
      throw err;
    }

    validateParsedTransactionEnvelope(parsed, row, context, currentSeq);

    const { digest: storedDigest, ...txWithoutDigest } = parsed;
    const recomputedDigest = crypto.createHash('sha256').update(canonicalJson(txWithoutDigest), 'utf8').digest('hex');

    if (storedDigest !== row.digest || recomputedDigest !== row.digest) {
      const err = new Error(`Digest verification failed at sequence ${currentSeq}: not an authoritative source commitment`);
      err.code = 'DIGEST_MISMATCH';
      throw err;
    }

    transactions.push(parsed);
    prevDigest = row.digest;
  }

  return { transactions, finalDigest: prevDigest };
}

function readRecorderMeta(origPrepare, effectiveEpoch, specDigest) {
  const rows = origPrepare('SELECT key, value FROM _bw_meta').all();
  if (rows.length === 0) {
    const err = new Error('Recorder metadata is empty; database not properly instrumented');
    err.code = 'RECORDER_NOT_INITIALIZED';
    throw err;
  }
  const meta = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const storedEpoch = meta.epoch || meta.incarnation;
  if (storedEpoch !== effectiveEpoch) {
    const err = new Error(`Incarnation mismatch: expected ${effectiveEpoch}, found ${storedEpoch}`);
    err.code = 'INCARNATION_MISMATCH';
    throw err;
  }
  if (meta.spec_digest !== specDigest) {
    const err = new Error('Spec digest mismatch');
    err.code = 'SPEC_MISMATCH';
    throw err;
  }
  if (meta.schema_version !== String(RESEARCH_SCHEMA_VERSION)) {
    const err = new Error(`Schema version mismatch in metadata: expected ${RESEARCH_SCHEMA_VERSION}, found ${meta.schema_version}`);
    err.code = 'SCHEMA_MISMATCH';
    throw err;
  }
  if (meta.schema_label !== RESEARCH_SCHEMA_LABEL) {
    const err = new Error(`Schema label mismatch in metadata: expected ${RESEARCH_SCHEMA_LABEL}, found ${meta.schema_label}`);
    err.code = 'SCHEMA_MISMATCH';
    throw err;
  }
  if (!/^(0|[1-9]\d*)$/.test(meta.last_sequence || '') || !/^[0-9a-f]{64}$/.test(meta.last_digest || '')) {
    const err = new Error('Recorder sequence or digest metadata context is invalid');
    err.code = 'RECORDER_NOT_INITIALIZED';
    throw err;
  }
  return meta;
}

function assertRuntimeHealthOnDb(db, origPrepare, effectiveEpoch, specDigest) {
  const userVersion = db.pragma('user_version', { simple: true });
  if (userVersion !== RESEARCH_SCHEMA_VERSION) {
    const err = new Error(`Database user_version must be ${RESEARCH_SCHEMA_VERSION}, found ${userVersion}`);
    err.code = 'SCHEMA_MISMATCH';
    throw err;
  }
  if (db.pragma('foreign_keys', { simple: true }) !== 1 ||
      db.pragma('synchronous', { simple: true }) !== 2 ||
      db.pragma('journal_mode', { simple: true }) !== 'wal' ||
      db.pragma('recursive_triggers', { simple: true }) !== 1) {
    const err = new Error('foreign_keys=ON, synchronous=FULL, journal_mode=WAL, recursive_triggers=ON are required');
    err.code = 'UNSAFE_PRAGMA';
    throw err;
  }

  const actualDigest = actualPilotFingerprintDigest(db);
  const expectedDigest = expectedPilotFingerprintDigest();
  if (actualDigest !== expectedDigest) {
    const err = new Error('Runtime schema drift detected against independent expected fingerprint');
    err.code = 'SCHEMA_MISMATCH';
    throw err;
  }

  readRecorderMeta(origPrepare, effectiveEpoch, specDigest);
}

function checkReplayUnderLock(origPrepare, origExec, transactionId, writerId, requestDigest, meta, effectiveEpoch, specDigest) {
  const existingTxRow = origPrepare(
    'SELECT sequence, transaction_id, writer_id, request_digest, transaction_json FROM _bw_journal WHERE transaction_id = ?'
  ).get(transactionId);

  if (existingTxRow) {
    if (existingTxRow.writer_id === writerId && existingTxRow.request_digest === requestDigest) {
      origExec('ROLLBACK');
      let parsed;
      try {
        parsed = JSON.parse(existingTxRow.transaction_json);
      } catch (_) {
        throw new Error('Replay transaction JSON parse failure');
      }
      const { digest, ...wire } = parsed;
      if (digest !== crypto.createHash('sha256').update(canonicalJson(wire)).digest('hex') ||
          (parsed.epoch && parsed.epoch !== effectiveEpoch) ||
          parsed.schemaDigest !== meta.schema_digest ||
          parsed.specDigest !== specDigest) {
        throw new Error('Replay evidence is corrupt or belongs to another epoch');
      }
      return { isReplay: true, record: { ...parsed, replay: true } };
    }
    origExec('ROLLBACK');
    const err = new Error(`Transaction ID '${transactionId}' was already committed with different writer or request digest`);
    err.code = 'TRANSACTION_ID_CONFLICT';
    throw err;
  }
  return { isReplay: false };
}

function finalizeAndPersistTransaction({
  txDb,
  origPrepare,
  origExec,
  txContext,
  meta,
  effectiveEpoch,
  specDigest,
  descriptors,
  fault,
  result,
  getMeta
}) {
  fault('before_finalization');

  const touches = origPrepare(
    'SELECT table_name, op, is_dropped, old_key_json, new_key_json FROM _bw_tx_touches ORDER BY id'
  ).all();
  for (const touch of touches) {
    const spec = SPEC.tables[touch.table_name];
    const dropped = spec?.action === 'drop';
    if (!spec || !['insert', 'update', 'delete'].includes(touch.op) ||
        touch.is_dropped !== (dropped ? 1 : 0) || MIGRATION_TABLES.includes(touch.table_name) ||
        (dropped && (touch.old_key_json !== null || touch.new_key_json !== null))) {
      throw new Error('Invalid or credential-bearing transaction touch refuses commit');
    }
  }

  const { changes, droppedTouches } = projectTouchedChanges(txDb, touches, descriptors);

  const latestMeta = getMeta();
  const nextSeq = BigInt(latestMeta.last_sequence || '0') + 1n;
  const seqStr = nextSeq.toString(10);
  const parentDigest = latestMeta.last_digest || ZERO_DIGEST;

  const txWire = {
    sequence: seqStr,
    seq: seqStr,
    transactionId: txContext.transactionId,
    writerId: txContext.writerId,
    requestDigest: txContext.requestDigest,
    epoch: effectiveEpoch,
    incarnation: effectiveEpoch,
    schemaDigest: meta.schema_digest,
    specDigest,
    parentDigest,
    changes,
    droppedTouches
  };

  const wireJson = canonicalJson(txWire);
  const digest = crypto.createHash('sha256').update(wireJson, 'utf8').digest('hex');
  txWire.digest = digest;

  const ledgerBytes = Buffer.byteLength(wireJson, 'utf8');
  const counters = {
    touchesEvaluated: touches.length,
    pointLookupRowsSelected: changes.length,
    projectedChangesCount: changes.length,
    droppedTouchesCount: droppedTouches.length,
    ledgerBytes,
    hashWorkBytes: ledgerBytes,
    noO1Claim: true,
    coupledWriterCostComplete: false
  };

  fault('before_journal');
  txContext.internalRecorderAllowed = true;

  origPrepare(`
    INSERT INTO _bw_journal (sequence, transaction_id, writer_id, request_digest, parent_digest, digest, transaction_json, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    nextSeq,
    txContext.transactionId,
    txContext.writerId,
    txContext.requestDigest,
    parentDigest,
    digest,
    JSON.stringify(txWire),
    Date.now()
  );

  origPrepare("UPDATE _bw_meta SET value = ? WHERE key = 'last_sequence'").run(seqStr);
  origPrepare("UPDATE _bw_meta SET value = ? WHERE key = 'last_digest'").run(digest);
  origPrepare('DELETE FROM _bw_tx_touches').run();

  txContext.internalRecorderAllowed = false;

  fault('before_commit');
  origExec('COMMIT');

  return { ...txWire, result, counters };
}

function validateTransactPreconditions(params, allowedWriters, activeContext, leaseValidator) {
  const { transactionId, writerId, requestDigest, lease = null } = params;

  if (!transactionId || typeof transactionId !== 'string') {
    throw new TypeError('transactionId must be a non-empty string');
  }
  if (!writerId || !allowedWriters.has(writerId)) {
    const err = new Error(`Unauthorized writer: ${writerId}`);
    err.code = 'UNAUTHORIZED_WRITER';
    throw err;
  }
  if (!requestDigest || typeof requestDigest !== 'string' || !/^[0-9a-f]{64}$/.test(requestDigest)) {
    const err = new Error('requestDigest must be a 64-character hex string');
    err.code = 'INVALID_REQUEST_DIGEST';
    throw err;
  }
  if (activeContext !== null) {
    const err = new Error('A transaction is already in progress on this recorder');
    err.code = 'CONCURRENT_TRANSACTION_REJECTED';
    throw err;
  }
  if (leaseValidator) leaseValidator(writerId, lease);
}

function executeCallbackUnderSavepoint({
  db,
  origExec,
  callback,
  fault,
  setActiveContext
}) {
  fault('before_callback');
  let result;
  try {
    result = callback(db);
  } catch (cbErr) {
    setActiveContext(null);
    if (db.inTransaction) {
      try { origExec('ROLLBACK TO _bw_outer_tx'); } catch (_) {}
      try { origExec('ROLLBACK'); } catch (_) {}
    }
    throw cbErr;
  }

  if (result && typeof result.then === 'function') {
    setActiveContext(null);
    if (db.inTransaction) {
      try { origExec('ROLLBACK TO _bw_outer_tx'); } catch (_) {}
      try { origExec('ROLLBACK'); } catch (_) {}
    }
    throw new TypeError('Async transaction callback rejected');
  }

  try {
    origExec('RELEASE _bw_outer_tx');
  } catch (_) {
    setActiveContext(null);
    if (db.inTransaction) {
      try { origExec('ROLLBACK'); } catch (_) {}
    }
    const err = new Error('Outer transaction savepoint was lost or destroyed inside callback: transaction boundary escape detected');
    err.code = 'PREMATURE_TRANSACTION_TERMINATION';
    throw err;
  }

  if (!db.inTransaction) {
    setActiveContext(null);
    const err = new Error('Transaction was terminated prematurely inside callback: missing outer transaction context');
    err.code = 'PREMATURE_TRANSACTION_TERMINATION';
    throw err;
  }

  return result;
}

function runLedgerTransact({
  db,
  origPrepare,
  origExec,
  effectiveEpoch,
  specDigest,
  allowedWriters,
  leaseValidator,
  descriptors,
  fault,
  getActiveContext,
  setActiveContext,
  getMeta,
  assertRuntimeHealth,
  params,
  callback
}) {
  if (typeof callback !== 'function' || callback.constructor?.name === 'AsyncFunction') {
    throw new TypeError('Async transaction callback rejected');
  }
  validateTransactPreconditions(params, allowedWriters, getActiveContext(), leaseValidator);

  const { transactionId, writerId, requestDigest, lease = null } = params;
  let inImmediate = false;
  let committed = false;

  origExec('BEGIN IMMEDIATE');
  inImmediate = true;

  try {
    const touchRow = origPrepare('SELECT count(*) AS count FROM _bw_tx_touches').get();
    if (touchRow && touchRow.count > 0) {
      origExec('ROLLBACK');
      inImmediate = false;
      const err = new Error(`Stale uncommitted residue detected in _bw_tx_touches (${touchRow.count} rows): refusing to transact or absorb corrupted touches`);
      err.code = 'STALE_TOUCHES_RESIDUE_DETECTED';
      throw err;
    }

    const meta = getMeta();
    assertRuntimeHealth();

    const replayCheck = checkReplayUnderLock(origPrepare, origExec, transactionId, writerId, requestDigest, meta, effectiveEpoch, specDigest);
    if (replayCheck.isReplay) {
      inImmediate = false;
      return replayCheck.record;
    }

    origExec('SAVEPOINT _bw_outer_tx');
    const ctx = { transactionId, writerId, requestDigest, inTransaction: true, internalRecorderAllowed: false };
    setActiveContext(ctx);

    const result = executeCallbackUnderSavepoint({
      db,
      origExec,
      callback,
      fault,
      setActiveContext
    });

    assertRuntimeHealth();
    if (leaseValidator) leaseValidator(writerId, lease);

    const finalized = finalizeAndPersistTransaction({
      txDb: db,
      origPrepare,
      origExec,
      txContext: ctx,
      meta,
      effectiveEpoch,
      specDigest,
      descriptors,
      fault,
      result,
      getMeta
    });
    committed = true;
    return finalized;
  } catch (err) {
    if (inImmediate && !committed && db.inTransaction) {
      try { origExec('ROLLBACK'); } catch (_) {}
    }
    throw err;
  } finally {
    setActiveContext(null);
    if (inImmediate && !committed && db.inTransaction) {
      try { origExec('ROLLBACK'); } catch (_) {}
    }
  }
}

function readJournalRange({
  origPrepare,
  effectiveEpoch,
  specDigest,
  descriptors,
  getMeta,
  assertRuntimeHealth,
  after,
  through
}) {
  assertRuntimeHealth();
  const meta = getMeta();

  validateCursorObject(through, {
    epoch: effectiveEpoch,
    specDigest,
    schemaDigest: meta.schema_digest,
    isThrough: true
  });

  if (after) {
    validateCursorObject(after, {
      epoch: effectiveEpoch,
      specDigest,
      schemaDigest: meta.schema_digest,
      isThrough: false
    });
  }

  for (const cur of [after, through].filter(Boolean)) {
    const row = cur.sequence === '0'
      ? { digest: ZERO_DIGEST }
      : origPrepare('SELECT digest FROM _bw_journal WHERE sequence=?').get(BigInt(cur.sequence));
    if (!row || row.digest !== cur.digest) {
      const err = new Error('Cursor is not an authoritative source commitment');
      err.code = 'INVALID_CURSOR';
      throw err;
    }
  }

  let startSeq = 1n;
  let expectedParentDigest = ZERO_DIGEST;

  if (after && after.sequence !== '0') {
    startSeq = BigInt(after.sequence) + 1n;
    expectedParentDigest = after.digest;
  }

  const endSeq = BigInt(through.sequence);

  if (endSeq < startSeq) {
    if (after && after.sequence === through.sequence) {
      if (after.digest !== through.digest) {
        const err = new Error('after and through cursors have same sequence but different digests');
        err.code = 'CONFLICTING_CURSOR';
        throw err;
      }
      return [];
    }
    const err = new Error(`Invalid range: end sequence ${endSeq} is before start sequence ${startSeq}`);
    err.code = 'INVALID_RANGE';
    throw err;
  }

  const rows = origPrepare(`
    SELECT sequence, transaction_id, writer_id, request_digest, parent_digest, digest, transaction_json
    FROM _bw_journal
    WHERE sequence >= ? AND sequence <= ?
    ORDER BY sequence
  `).safeIntegers(true).all(startSeq, endSeq);

  const context = { epoch: effectiveEpoch, specDigest, schemaDigest: meta.schema_digest, descriptors };
  const { transactions, finalDigest } = verifyContiguousJournalRows(rows, startSeq, endSeq, expectedParentDigest, context);

  if (through.digest !== finalDigest) {
    const err = new Error(`Final transaction digest ${finalDigest} does not match through cursor ${through.digest}`);
    err.code = 'THROUGH_DIGEST_MISMATCH';
    throw err;
  }

  return transactions;
}

function computeCoverage(origPrepare, meta, assertRuntimeHealth) {
  assertRuntimeHealth();
  const dispositions = {};
  for (const tableName of Object.keys(SPEC.tables)) {
    const tableSpec = SPEC.tables[tableName];
    if (tableSpec.action === 'drop') {
      dispositions[tableName] = { action: 'drop', rowid: null, status: 'payload_free_touch' };
    } else if (tableName.startsWith('sensor_migration_')) {
      dispositions[tableName] = { action: 'include', rowid: tableSpec.source_rowid_column, status: 'blocked' };
    } else {
      dispositions[tableName] = { action: 'include', rowid: tableSpec.source_rowid_column, status: 'guarded' };
    }
  }

  const guardCount = origPrepare(
    "SELECT count(*) as count FROM sqlite_master WHERE type='trigger' AND name LIKE '_bw_%'"
  ).get().count;

  const nativeTriggerCount = origPrepare(
    "SELECT count(*) as count FROM sqlite_master WHERE type='trigger' AND name NOT LIKE '_bw_%'"
  ).get().count;

  return {
    totalTables: 47,
    includedCount: INCLUDED_TABLES.length,
    droppedCount: DROPPED_TABLES.length,
    historicalBlockedCount: MIGRATION_TABLES.length,
    guardsInstalled: guardCount,
    nativeTriggersRetained: nativeTriggerCount,
    schemaDigest: meta.schema_digest,
    schemaVersion: RESEARCH_SCHEMA_VERSION,
    schemaLabel: RESEARCH_SCHEMA_LABEL,
    dispositions
  };
}

function validateLedgerFactoryInputs(db, epoch, incarnation, writers) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('Valid database handle required');
  }

  const effectiveEpoch = epoch || incarnation;
  if (!effectiveEpoch || typeof effectiveEpoch !== 'string') {
    throw new TypeError('epoch string is required');
  }

  if (!writers) {
    throw new TypeError('writers parameter is required and must not be empty');
  }
  const allowedWriters = new Set(
    Array.isArray(writers) || writers instanceof Set ? writers : [writers]
  );
  if (allowedWriters.size === 0 || [...allowedWriters].some(w => typeof w !== 'string' || !w)) {
    throw new TypeError('At least one authorized writer is required');
  }

  if (db.__bw_pilot_ledger_bound) {
    const err = new Error('Pilot ledger is already bound to this database handle; double ledger instantiation is rejected');
    err.code = 'DOUBLE_LEDGER_BINDING_REJECTED';
    throw err;
  }
  db.__bw_pilot_ledger_bound = true;

  return { effectiveEpoch, allowedWriters };
}

function enrollCreatedLedger(ledger, db, effectiveEpoch, specDigest, schemaDigest, allowedWriters, workflowEnvelope) {
  ENROLLED_PILOT_LEDGERS.set(ledger, Object.freeze({
    ledger,
    db,
    dbPath: db.name,
    epoch: effectiveEpoch,
    specDigest,
    schemaDigest,
    writers: Object.freeze([...allowedWriters].sort()),
    workflowEnvelope: workflowEnvelope || null,
    enrolledAtMs: Date.now()
  }));
  ENROLLED_LEDGERS_BY_DB.set(db, ledger);
}

function createPilotLedger({
  db,
  epoch,
  incarnation,
  writers,
  workflowEnvelope = null,
  fault = () => {},
  validateWriterLease = null
} = {}) {
  const { effectiveEpoch, allowedWriters } = validateLedgerFactoryInputs(db, epoch, incarnation, writers);

  const specDigest = getCanonicalSpecDataSha256();
  validatePilotSettingsAndSchema(db);

  const descriptors = getSourceProjectDescriptors();
  let leaseValidator = validateWriterLease;

  function bindWriterLease(check) {
    if (typeof check !== 'function' || leaseValidator) {
      throw new TypeError('Writer lease validator must be bound once');
    }
    leaseValidator = check;
  }

  let activeContext = null;
  const { origPrepare, origExec } = setupLedgerConnection(db, () => activeContext, allowedWriters);

  const getMeta = () => readRecorderMeta(origPrepare, effectiveEpoch, specDigest);
  const assertRuntimeHealth = () => assertRuntimeHealthOnDb(db, origPrepare, effectiveEpoch, specDigest);

  function cursor() {
    assertRuntimeHealth();
    const meta = getMeta();
    return {
      sequence: meta.last_sequence,
      seq: meta.last_sequence,
      digest: meta.last_digest,
      epoch: effectiveEpoch,
      incarnation: effectiveEpoch,
      schemaDigest: meta.schema_digest,
      specDigest
    };
  }

  function transact(params, callback) {
    return runLedgerTransact({
      db,
      origPrepare,
      origExec,
      effectiveEpoch,
      specDigest,
      allowedWriters,
      leaseValidator,
      descriptors,
      fault,
      getActiveContext: () => activeContext,
      setActiveContext: ctx => { activeContext = ctx; },
      getMeta,
      assertRuntimeHealth,
      params,
      callback
    });
  }

  function readRange({ after = null, through }) {
    return readJournalRange({
      origPrepare,
      effectiveEpoch,
      specDigest,
      descriptors,
      getMeta,
      assertRuntimeHealth,
      after,
      through
    });
  }

  function executeEnvelope(name, callback) {
    if (!workflowEnvelope && (!name || typeof name !== 'string')) {
      const err = new Error('Direct maintenance/autocommit write without named envelope is UNSUPPORTED');
      err.code = 'UNSUPPORTED_DIRECT_MAINTENANCE';
      throw err;
    }
    const env = typeof workflowEnvelope === 'function' ? workflowEnvelope : (n, cb) => cb();
    return env(name, callback);
  }

  const ledger = Object.freeze({
    get db() { return db; },
    transact,
    cursor,
    readRange,
    coverage: () => computeCoverage(origPrepare, getMeta(), assertRuntimeHealth),
    bindWriterLease,
    executeEnvelope
  });

  const meta = getMeta();
  enrollCreatedLedger(ledger, db, effectiveEpoch, specDigest, meta.schema_digest, allowedWriters, workflowEnvelope);

  return ledger;
}

function validateEnrolledPilotLedger(ledger, { expectedPath = null, expectedEpoch = null } = {}) {
  if (!ledger || typeof ledger !== 'object') {
    const err = new Error('Ledger instance is required');
    err.code = 'UNSUPPORTED_NATIVE_SOURCE';
    err.reason = 'FORGED_SOURCE_CONTEXT';
    throw err;
  }
  const enrolled = ENROLLED_PILOT_LEDGERS.get(ledger);
  if (!enrolled) {
    const err = new Error('Database ledger instance is not an approved enrolled ledger');
    err.code = 'UNSUPPORTED_NATIVE_SOURCE';
    err.reason = 'FORGED_SOURCE_CONTEXT';
    throw err;
  }
  if (!enrolled.db || !enrolled.db.open) {
    const err = new Error('Database handle bound to ledger is closed');
    err.code = 'UNSUPPORTED_NATIVE_SOURCE';
    err.reason = 'HANDLE_CLOSED';
    throw err;
  }
  if (expectedPath) {
    const canonicalExpected = path.resolve(expectedPath);
    if (enrolled.dbPath !== canonicalExpected || enrolled.db.name !== canonicalExpected) {
      const err = new Error(`Database path mismatch or drift: expected ${canonicalExpected}, found ${enrolled.dbPath}`);
      err.code = 'UNSUPPORTED_NATIVE_SOURCE';
      err.reason = 'PATH_DRIFT';
      throw err;
    }
  }
  if (expectedEpoch && enrolled.epoch !== expectedEpoch) {
    const err = new Error(`Ledger epoch mismatch: expected ${expectedEpoch}, found ${enrolled.epoch}`);
    err.code = 'UNSUPPORTED_NATIVE_SOURCE';
    err.reason = 'EPOCH_MISMATCH';
    throw err;
  }
  validatePilotSettingsAndSchema(enrolled.db);
  return enrolled;
}

function getEnrolledPilotLedger(ledger) {
  if (!ledger || typeof ledger !== 'object') return null;
  return ENROLLED_PILOT_LEDGERS.get(ledger) || null;
}

function getEnrolledLedgerForDb(db) {
  if (!db || typeof db !== 'object') return null;
  return ENROLLED_LEDGERS_BY_DB.get(db) || null;
}

module.exports = {
  createPilotLedger,
  validateEnrolledPilotLedger,
  getEnrolledPilotLedger,
  getEnrolledLedgerForDb,
  ZERO_DIGEST
};
