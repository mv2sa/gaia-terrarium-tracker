'use strict';

const crypto = require('crypto');
const {
  SPEC,
  INCLUDED_TABLES,
  DROPPED_TABLES,
  getSourceProjectDescriptors,
  getCanonicalSpecDataSha256
} = require('../../../lib/sensor-authority-dla/source-spec');
const {
  installRecorderTables,
  installAllGuards,
  checkExperimentResidue,
  assertNoForbiddenCommands,
  MIGRATION_TABLES
} = require('./db-guards');
const {
  canonicalJson,
  computeSchemaDigest,
  projectTouchedChanges
} = require('./db-projection');

const ZERO_DIGEST = '0'.repeat(64);

function createDbRecorder({ db, incarnation, writers, install = false, fault = () => {}, validateWriterLease = null }) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('Valid database handle required');
  }
  if (!incarnation || typeof incarnation !== 'string') {
    throw new TypeError('incarnation string is required');
  }

  if (!writers) {
    throw new TypeError('writers parameter is required and must not be empty');
  }
  const allowedWriters = new Set(
    Array.isArray(writers) || writers instanceof Set ? writers : [writers]
  );
  if (allowedWriters.size === 0 || [...allowedWriters].some(writer => typeof writer !== 'string' || !writer)) {
    throw new TypeError('At least one authorized writer is required');
  }
  let leaseValidator = validateWriterLease;
  function bindWriterLease(check) {
    if (typeof check !== 'function' || leaseValidator) throw new TypeError('Writer lease validator must be bound once');
    leaseValidator = check;
  }

  const specDigest = getCanonicalSpecDataSha256();
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('recursive_triggers = ON');
  const descriptors = getSourceProjectDescriptors();

  let activeContext = null;

  // Register connection-specific UDF
  db.function('_bw_check_write', (tableName, op) => {
    if (!activeContext || !activeContext.inTransaction) {
      return 0;
    }
    if (tableName === '_bw_tx_touches') {
      if (op === 'insert') return 1;
      return activeContext.internalRecorderAllowed ? 1 : 0;
    }
    if (tableName === '_bw_journal' || tableName === '_bw_meta') {
      return activeContext.internalRecorderAllowed ? 1 : 0;
    }
    if (!allowedWriters.has(activeContext.writerId)) {
      return 0;
    }
    if (tableName.startsWith('sensor_migration_')) {
      return 0;
    }
    return 1;
  });

  let pinnedSchemaDigest = null;

  if (install) {
    checkExperimentResidue(db);

    db.exec('BEGIN IMMEDIATE');
    try {
      installRecorderTables(db);
      installAllGuards(db);

      pinnedSchemaDigest = computeSchemaDigest(db);

      activeContext = { inTransaction: true, internalRecorderAllowed: true, writerId: 'recorder-install' };
      const setMeta = db.prepare('INSERT INTO _bw_meta (key, value) VALUES (?, ?)');
      setMeta.run('incarnation', incarnation);
      setMeta.run('spec_digest', specDigest);
      setMeta.run('schema_digest', pinnedSchemaDigest);
      setMeta.run('last_sequence', '0');
      setMeta.run('last_digest', ZERO_DIGEST);
      setMeta.run('installed_at_ms', String(Date.now()));
      activeContext = null;

      db.exec('COMMIT');
    } catch (err) {
      activeContext = null;
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw err;
    }
  } else {
    // Reopen verification
    const metaTableExists = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='_bw_meta'"
    ).get();
    if (!metaTableExists) {
      const err = new Error('Database is missing recorder installation metadata');
      err.code = 'RECORDER_NOT_INSTALLED';
      throw err;
    }

    const metaRows = db.prepare('SELECT key, value FROM _bw_meta').all();
    const meta = Object.fromEntries(metaRows.map(r => [r.key, r.value]));

    if (!meta.incarnation) {
      const err = new Error('Database is missing recorder installation metadata');
      err.code = 'RECORDER_NOT_INSTALLED';
      throw err;
    }
    if (meta.incarnation !== incarnation) {
      const err = new Error(`Incarnation mismatch: expected ${incarnation}, found ${meta.incarnation}`);
      err.code = 'INCARNATION_MISMATCH';
      throw err;
    }
    if (meta.spec_digest !== specDigest) {
      const err = new Error('Spec digest mismatch');
      err.code = 'SPEC_MISMATCH';
      throw err;
    }

    pinnedSchemaDigest = meta.schema_digest;
    const currentSchemaDigest = computeSchemaDigest(db);
    if (pinnedSchemaDigest !== currentSchemaDigest) {
      const err = new Error(`Schema drift detected: recorded ${pinnedSchemaDigest}, current ${currentSchemaDigest}`);
      err.code = 'SCHEMA_MISMATCH';
      throw err;
    }
  }

  // Wrap db.prepare and db.exec to reject forbidden commands (REPLACE, direct COMMIT/BEGIN/ROLLBACK)
  const origPrepare = db.prepare.bind(db);
  const origExec = db.exec.bind(db);

  db.prepare = function (sql) {
    assertNoForbiddenCommands(sql, Boolean(activeContext && activeContext.inTransaction));
    return origPrepare(sql);
  };

  db.exec = function (sql) {
    assertNoForbiddenCommands(sql, Boolean(activeContext && activeContext.inTransaction));
    return origExec(sql);
  };

  function assertRuntimeHealth() {
    if (db.pragma('user_version', { simple: true }) !== 10) {
      const err = new Error('Database user_version must be 10');
      err.code = 'SCHEMA_MISMATCH';
      throw err;
    }
    if (db.pragma('foreign_keys', { simple: true }) !== 1 || db.pragma('synchronous', { simple: true }) !== 2 ||
        db.pragma('journal_mode', { simple: true }) !== 'wal' || db.pragma('recursive_triggers', { simple: true }) !== 1) {
      const err = new Error('foreign_keys=ON, synchronous=FULL and journal_mode=WAL are required');
      err.code = 'UNSAFE_PRAGMA';
      throw err;
    }
    const currentDigest = computeSchemaDigest(db);
    if (currentDigest !== pinnedSchemaDigest) {
      const err = new Error(`Runtime schema drift detected: expected ${pinnedSchemaDigest}, found ${currentDigest}`);
      err.code = 'SCHEMA_MISMATCH';
      throw err;
    }
  }

  function getMeta() {
    const metaTableExists = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='_bw_meta'"
    ).get();
    if (!metaTableExists) {
      const err = new Error('Recorder metadata table is missing');
      err.code = 'RECORDER_NOT_INITIALIZED';
      throw err;
    }
    const rows = db.prepare('SELECT key, value FROM _bw_meta').all();
    if (rows.length === 0) {
      const err = new Error('Recorder metadata is empty; database not properly instrumented');
      err.code = 'RECORDER_NOT_INITIALIZED';
      throw err;
    }
    const meta = Object.fromEntries(rows.map(r => [r.key, r.value]));
    if (meta.incarnation !== incarnation || meta.spec_digest !== specDigest || meta.schema_digest !== pinnedSchemaDigest ||
        !/^(0|[1-9]\d*)$/.test(meta.last_sequence || '') || !/^[0-9a-f]{64}$/.test(meta.last_digest || '')) {
      throw Object.assign(new Error('Recorder metadata context is incomplete or conflicting'), { code: 'RECORDER_NOT_INITIALIZED' });
    }
    return meta;
  }

  function cursor() {
    assertRuntimeHealth();
    const meta = getMeta();
    return {
      sequence: meta.last_sequence,
      digest: meta.last_digest,
      incarnation,
      schemaDigest: meta.schema_digest,
      specDigest
    };
  }

  function coverage() {
    assertRuntimeHealth();
    const meta = getMeta();
    const dispositions = {};
    for (const tableName of Object.keys(SPEC.tables)) {
      const tableSpec = SPEC.tables[tableName];
      if (tableSpec.action === 'drop') {
        dispositions[tableName] = {
          action: 'drop',
          rowid: null,
          status: 'payload_free_touch'
        };
      } else if (tableName.startsWith('sensor_migration_')) {
        dispositions[tableName] = {
          action: 'include',
          rowid: tableSpec.source_rowid_column,
          status: 'blocked'
        };
      } else {
        dispositions[tableName] = {
          action: 'include',
          rowid: tableSpec.source_rowid_column,
          status: 'guarded'
        };
      }
    }

    const guardCount = db.prepare(
      "SELECT count(*) as count FROM sqlite_master WHERE type='trigger' AND name LIKE '_bw_%'"
    ).get().count;

    const nativeTriggerCount = db.prepare(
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
      dispositions
    };
  }

  function assertEligible() {
    assertRuntimeHealth();
    const lock = db.prepare('SELECT singleton, phase, operation_id FROM sensor_writer_coordinator WHERE singleton=1').get();
    if (lock) {
      const err = new Error(`Sensor authority maintenance active: phase=${lock.phase}`);
      err.code = 'SENSOR_AUTHORITY_MAINTENANCE';
      throw err;
    }

    const unresolvedOp = db.prepare(
      "SELECT operation_id, phase FROM sensor_assignment_operations WHERE phase IN ('requested','published','acknowledged','switched') LIMIT 1"
    ).get();
    if (unresolvedOp) {
      const err = new Error(`Unresolved assignment operation exists: ${unresolvedOp.operation_id} (${unresolvedOp.phase})`);
      err.code = 'UNRESOLVED_ASSIGNMENT';
      throw err;
    }

    const stagedGen = db.prepare(
      "SELECT g.producer_id, g.generation_id FROM sensor_generations g WHERE g.state='staged' AND g.purpose='capture' LIMIT 1"
    ).get();
    if (stagedGen) {
      const err = new Error(`Staged generation pending: ${stagedGen.producer_id} / ${stagedGen.generation_id}`);
      err.code = 'STAGED_GENERATION_PENDING';
      throw err;
    }
    if (db.prepare("SELECT series_id FROM sensor_logical_series WHERE status='staged' LIMIT 1").get()) {
      throw Object.assign(new Error('Staged logical series prevents a coherent cut'), { code: 'STAGED_SERIES_PENDING' });
    }

    return true;
  }

  function transact({ transactionId, writerId, requestDigest, lease }, callback) {
    assertRuntimeHealth();
    if (leaseValidator) leaseValidator(writerId, lease);
    if (typeof callback !== 'function' || callback.constructor?.name === 'AsyncFunction') {
      throw new TypeError('Async transaction callback rejected');
    }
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

    // Check for exact replay BEFORE starting transaction
    const existingTxRow = db.prepare(
      'SELECT sequence, transaction_id, writer_id, request_digest, transaction_json FROM _bw_journal WHERE transaction_id = ?'
    ).get(transactionId);

    if (existingTxRow) {
      if (existingTxRow.writer_id === writerId && existingTxRow.request_digest === requestDigest) {
        // Exact replay: return existing immutable record without rerun
        const parsed = JSON.parse(existingTxRow.transaction_json);
        const { digest, ...wire } = parsed;
        if (digest !== crypto.createHash('sha256').update(canonicalJson(wire)).digest('hex') || parsed.incarnation !== incarnation ||
            parsed.schemaDigest !== pinnedSchemaDigest || parsed.specDigest !== specDigest) throw new Error('Replay evidence is corrupt or belongs to another epoch');
        return { ...parsed, replay: true };
      }
      const err = new Error(`Transaction ID '${transactionId}' was already committed with different writer or request digest`);
      err.code = 'TRANSACTION_ID_CONFLICT';
      throw err;
    }

    assertRuntimeHealth();

    activeContext = { transactionId, writerId, requestDigest, inTransaction: true, internalRecorderAllowed: false };
    let inImmediate = false;
    let committed = false;

    try {
      origExec('BEGIN IMMEDIATE');
      inImmediate = true;

      fault('before_callback');
      const result = callback(db);

      if (result && typeof result.then === 'function') {
        throw new TypeError('Async transaction callback rejected');
      }

      // Assert outer transaction was not committed/closed directly inside callback
      if (!db.inTransaction) {
        const err = new Error('Transaction was terminated prematurely inside callback: missing outer transaction context');
        err.code = 'PREMATURE_TRANSACTION_TERMINATION';
        throw err;
      }

      assertRuntimeHealth();
      if (leaseValidator) leaseValidator(writerId, lease);

      fault('before_finalization');

      // Finalize changes before commit via projection helper
      const touches = db.prepare(
        'SELECT table_name, op, is_dropped, old_key_json, new_key_json FROM _bw_tx_touches ORDER BY id'
      ).all();

      const { changes, droppedTouches } = projectTouchedChanges(db, touches, descriptors);

      const meta = getMeta();
      const nextSeq = BigInt(meta.last_sequence || '0') + 1n;
      const seqStr = nextSeq.toString(10);
      const parentDigest = meta.last_digest || ZERO_DIGEST;

      const txWire = {
        sequence: seqStr,
        transactionId,
        writerId,
        requestDigest,
        incarnation,
        schemaDigest: pinnedSchemaDigest,
        specDigest,
        parentDigest,
        changes,
        droppedTouches
      };

      const digest = crypto.createHash('sha256').update(canonicalJson(txWire), 'utf8').digest('hex');
      txWire.digest = digest;

      fault('before_journal');

      // Allow recorder internal write to experiment tables
      activeContext.internalRecorderAllowed = true;

      origPrepare(`
        INSERT INTO _bw_journal (sequence, transaction_id, writer_id, request_digest, parent_digest, digest, transaction_json, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        nextSeq,
        transactionId,
        writerId,
        requestDigest,
        parentDigest,
        digest,
        JSON.stringify(txWire),
        Date.now()
      );

      origPrepare("UPDATE _bw_meta SET value = ? WHERE key = 'last_sequence'").run(seqStr);
      origPrepare("UPDATE _bw_meta SET value = ? WHERE key = 'last_digest'").run(digest);

      origPrepare('DELETE FROM _bw_tx_touches').run();

      activeContext.internalRecorderAllowed = false;

      fault('before_commit');

      origExec('COMMIT');
      committed = true;
      return { ...txWire, result };
    } catch (err) {
      if (inImmediate && !committed) {
        try {
          origExec('ROLLBACK');
        } catch (_) {}
      }
      throw err;
    } finally {
      activeContext = null;
    }
  }

  function readRange({ after, through }) {
    if (!through || typeof through !== 'object') {
      const err = new Error('through cursor is required');
      err.code = 'INVALID_CURSOR';
      throw err;
    }
    if (through.incarnation !== incarnation) {
      const err = new Error(`through cursor incarnation mismatch: ${through.incarnation} !== ${incarnation}`);
      err.code = 'INCARNATION_MISMATCH';
      throw err;
    }
    if (through.specDigest !== specDigest) {
      const err = new Error('through cursor specDigest mismatch');
      err.code = 'SPEC_MISMATCH';
      throw err;
    }

    assertRuntimeHealth();
    for (const value of [after, through].filter(Boolean)) {
      if (!/^(0|[1-9]\d*)$/.test(value.sequence || '') || !/^[0-9a-f]{64}$/.test(value.digest || '') ||
          value.incarnation !== incarnation || value.specDigest !== specDigest || value.schemaDigest !== pinnedSchemaDigest) {
        throw Object.assign(new Error('Cursor is incomplete or conflicts with source epoch'), { code: 'INVALID_CURSOR' });
      }
      const row = value.sequence === '0' ? { digest: ZERO_DIGEST } : db.prepare('SELECT digest FROM _bw_journal WHERE sequence=?').get(BigInt(value.sequence));
      if (!row || row.digest !== value.digest) throw Object.assign(new Error('Cursor is not an authoritative source commitment'), { code: 'INVALID_CURSOR' });
    }

    let startSeq = 1n;
    let expectedParentDigest = ZERO_DIGEST;

    if (after && after.sequence !== '0') {
      if (after.incarnation !== incarnation) {
        const err = new Error(`after cursor incarnation mismatch: ${after.incarnation} !== ${incarnation}`);
        err.code = 'INCARNATION_MISMATCH';
        throw err;
      }
      if (after.specDigest !== specDigest) {
        const err = new Error('after cursor specDigest mismatch');
        err.code = 'SPEC_MISMATCH';
        throw err;
      }
      if (after.schemaDigest !== pinnedSchemaDigest) {
        const err = new Error('after cursor schemaDigest mismatch');
        err.code = 'SCHEMA_MISMATCH';
        throw err;
      }
      startSeq = BigInt(after.sequence) + 1n;
      expectedParentDigest = after.digest;
    } else if (after && after.sequence === '0') {
      if (after.digest !== ZERO_DIGEST) {
        const err = new Error('Explicit zero after cursor must have zero digest');
        err.code = 'INVALID_CURSOR';
        throw err;
      }
      startSeq = 1n;
      expectedParentDigest = ZERO_DIGEST;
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

    const rows = db.prepare(`
      SELECT sequence, transaction_id, writer_id, request_digest, parent_digest, digest, transaction_json
      FROM _bw_journal
      WHERE sequence >= ? AND sequence <= ?
      ORDER BY sequence
    `).safeIntegers(true).all(startSeq, endSeq);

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

      const { digest: storedDigest, ...txWithoutDigest } = parsed;
      const recomputedDigest = crypto.createHash('sha256').update(canonicalJson(txWithoutDigest), 'utf8').digest('hex');

      if (storedDigest !== row.digest || recomputedDigest !== row.digest) {
        const err = new Error(`Digest verification failed at sequence ${currentSeq}: stored ${storedDigest}, computed ${recomputedDigest}, row ${row.digest}`);
        err.code = 'DIGEST_MISMATCH';
        throw err;
      }

      transactions.push(parsed);
      prevDigest = row.digest;
    }

    if (through.digest !== prevDigest) {
      const err = new Error(`Final transaction digest ${prevDigest} does not match through cursor ${through.digest}`);
      err.code = 'THROUGH_DIGEST_MISMATCH';
      throw err;
    }

    return transactions;
  }

  return Object.freeze({
    bindWriterLease,
    transact,
    cursor,
    readRange,
    coverage,
    assertEligible
  });
}

module.exports = {
  createDbRecorder,
  computeSchemaDigest,
  canonicalJson
};
