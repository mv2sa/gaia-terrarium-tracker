'use strict';

const path = require('node:path');
const { types } = require('node:util');
const {
  LIMITS,
  getLifecycleFailure,
  lifecycleError,
  makeReceipt,
  parseHead,
  parseOperation,
  parseOutcome,
  parseRequest,
  readRecord
} = require('./backup-key-lifecycle-contract');
const { createLifecycleStoreFiles } = require('./backup-key-lifecycle-store-files');
const records = require('./backup-key-lifecycle-store-records');

const APPLICATION_ID = 0x43303743;
const BUSY_TIMEOUT_MS = 1000;
const HEAD_DDL = 'CREATE TABLE lifecycle_head (singleton INTEGER NOT NULL PRIMARY KEY CHECK (singleton = 1), schema_version INTEGER NOT NULL, model_id TEXT NOT NULL, store_revision INTEGER NOT NULL, model_revision INTEGER NOT NULL, snapshot_json TEXT NOT NULL) STRICT';
const OPERATION_DDL = 'CREATE TABLE lifecycle_operations (op_id TEXT NOT NULL PRIMARY KEY, request_json TEXT NOT NULL, phase TEXT NOT NULL, base_revision INTEGER NOT NULL, binding_json TEXT, outcome_json TEXT, terminal_result_json TEXT) STRICT';
const HEAD_COLUMNS = [
  ['singleton', 'INTEGER', 1, 1], ['schema_version', 'INTEGER', 1, 0], ['model_id', 'TEXT', 1, 0],
  ['store_revision', 'INTEGER', 1, 0], ['model_revision', 'INTEGER', 1, 0], ['snapshot_json', 'TEXT', 1, 0]
];
const OPERATION_COLUMNS = [
  ['op_id', 'TEXT', 1, 1], ['request_json', 'TEXT', 1, 0], ['phase', 'TEXT', 1, 0],
  ['base_revision', 'INTEGER', 1, 0], ['binding_json', 'TEXT', 0, 0], ['outcome_json', 'TEXT', 0, 0],
  ['terminal_result_json', 'TEXT', 0, 0]
];
const CLAIM_TYPES = new Set(['CREATE_CANDIDATE', 'EXPORT_RECOVERY', 'LEASE_ENCRYPT', 'LEASE_DECRYPT']);
const PURE_TYPES = new Set(['ACK_EXPORT', 'ACTIVATE_CANDIDATE', 'CANCEL_CANDIDATE', 'REPORT_LOST']);
const UNFINISHED_PHASES = new Set(['INTENT', 'EXPORT_BOUND', 'HOLD']);

function methodRecord(input, fields) { return readRecord(input, fields); }

function isSafeRevision(value) { return records.safeInteger(value); }

function validateFilesystemPort(fsImpl) {
  if (fsImpl === null || typeof fsImpl !== 'object' || types.isProxy(fsImpl)) return false;
  const methods = ['openSync', 'fstatSync', 'lstatSync', 'realpathSync', 'closeSync', 'readdirSync', 'fsyncSync'];
  return methods.every(name => {
    const descriptor = Object.getOwnPropertyDescriptor(fsImpl, name);
    return descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'function';
  });
}

function validateFactoryOptions(options) {
  const config = readRecord(options, ['notesDir', 'storeRoot', 'modelId', 'Database', 'fsImpl']);
  if (typeof config.notesDir !== 'string' || config.notesDir.length === 0 || config.notesDir.includes('\0') ||
      !path.isAbsolute(config.notesDir) || path.resolve(config.notesDir) !== config.notesDir ||
      path.normalize(config.notesDir) !== config.notesDir || typeof config.storeRoot !== 'string' ||
      config.storeRoot !== path.join(config.notesDir, 'auth', 'backup-lifecycle') ||
      typeof config.Database !== 'function' || types.isProxy(config.Database) || !validateFilesystemPort(config.fsImpl)) {
    throw lifecycleError('INVALID_INPUT');
  }
  records.canonicalSnapshot({ schemaVersion: 1, modelId: config.modelId, purpose: 'portable-backup', revision: 0,
    runtimeEnabled: false, keys: [], exports: [] }, config.modelId);
  return config;
}

function checkColumnShape(db, table, expected) {
  const columns = db.pragma(`table_info(${table})`);
  if (!Array.isArray(columns) || columns.length !== expected.length) throw lifecycleError('STORE_CORRUPT');
  for (let index = 0; index < expected.length; index++) {
    const [name, type, notNull, primaryKey] = expected[index];
    const column = columns[index];
    if (column.cid !== index || column.name !== name || column.type !== type || column.notnull !== notNull ||
        column.pk !== primaryKey || column.dflt_value !== null) throw lifecycleError('STORE_CORRUPT');
  }
}

function verifySchema(db) {
  if (db.pragma('application_id', { simple: true }) !== APPLICATION_ID ||
      db.pragma('user_version', { simple: true }) !== 1) throw lifecycleError('STORE_CORRUPT');
  const objects = db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
  if (!Array.isArray(objects) || objects.length !== 2 || objects[0].type !== 'table' ||
      objects[0].name !== 'lifecycle_head' || objects[1].type !== 'table' ||
      objects[1].name !== 'lifecycle_operations') throw lifecycleError('STORE_CORRUPT');
  checkColumnShape(db, 'lifecycle_head', HEAD_COLUMNS);
  checkColumnShape(db, 'lifecycle_operations', OPERATION_COLUMNS);
  const tables = db.pragma('table_list').filter(row => row.schema === 'main' && !row.name.startsWith('sqlite_'));
  if (tables.length !== 2 || tables.some(row => row.type !== 'table' || row.strict !== 1 || row.wr !== 0)) {
    throw lifecycleError('STORE_CORRUPT');
  }
}

function verifySettings(db, initialize) {
  if (initialize) {
    if (db.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
      throw lifecycleError('STORE_UNAVAILABLE');
    }
  }
  db.pragma('synchronous = EXTRA');
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  if (db.pragma('journal_mode', { simple: true }) !== 'delete' ||
      db.pragma('synchronous', { simple: true }) !== 3 ||
      db.pragma('busy_timeout', { simple: true }) !== BUSY_TIMEOUT_MS) throw lifecycleError('STORE_CORRUPT');
}

function readJson(value, limit) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > limit) throw lifecycleError('STORE_CORRUPT');
  try { return JSON.parse(value); }
  catch (_) { throw lifecycleError('STORE_CORRUPT'); }
}

function validMaximum(value, limit, required) {
  if (value === null) return !required;
  return Number.isSafeInteger(value) && value >= 0 && value <= limit;
}

function loadHead(db, modelId) {
  const stats = db.prepare('SELECT COUNT(*) AS count, MAX(LENGTH(CAST(model_id AS BLOB))) AS model_bytes, MAX(LENGTH(CAST(snapshot_json AS BLOB))) AS snapshot_bytes FROM lifecycle_head').get();
  if (!stats || stats.count !== 1 || !validMaximum(stats.model_bytes, 36, true) ||
      !validMaximum(stats.snapshot_bytes, LIMITS.snapshotBytes, true) || stats.snapshot_bytes === 0) {
    throw lifecycleError('STORE_CORRUPT');
  }
  const row = db.prepare('SELECT schema_version, model_id, store_revision, model_revision, snapshot_json FROM lifecycle_head WHERE singleton = 1').get();
  if (!row || row.schema_version !== 1 || typeof row.model_id !== 'string' ||
      !isSafeRevision(row.store_revision) || !isSafeRevision(row.model_revision)) throw lifecycleError('STORE_CORRUPT');
  const snapshot = readJson(row.snapshot_json, LIMITS.snapshotBytes);
  const head = parseHead({ schemaVersion: row.schema_version,
    modelId: row.model_id, storeRevision: row.store_revision, modelRevision: row.model_revision, snapshot }, modelId);
  if (JSON.stringify(head.snapshot) !== row.snapshot_json) throw lifecycleError('STORE_CORRUPT');
  return head;
}

function operationStats(db) {
  return db.prepare('SELECT COUNT(*) AS count, MAX(LENGTH(CAST(op_id AS BLOB))) AS op_id_bytes, MAX(LENGTH(CAST(phase AS BLOB))) AS phase_bytes, MAX(LENGTH(CAST(request_json AS BLOB))) AS request_bytes, MAX(LENGTH(CAST(binding_json AS BLOB))) AS binding_bytes, MAX(LENGTH(CAST(outcome_json AS BLOB))) AS outcome_bytes, MAX(LENGTH(CAST(terminal_result_json AS BLOB))) AS terminal_bytes FROM lifecycle_operations').get();
}

function assertOperationStats(stats) {
  if (!stats || !Number.isSafeInteger(stats.count) || stats.count < 0 || stats.count > LIMITS.operations ||
      !validMaximum(stats.op_id_bytes, 36, stats.count > 0) ||
      !validMaximum(stats.phase_bytes, 16, stats.count > 0) ||
      !validMaximum(stats.request_bytes, LIMITS.recordBytes, stats.count > 0) ||
      !validMaximum(stats.binding_bytes, LIMITS.recordBytes, false) ||
      !validMaximum(stats.outcome_bytes, LIMITS.recordBytes, false) ||
      !validMaximum(stats.terminal_bytes, LIMITS.recordBytes, false)) throw lifecycleError('STORE_CORRUPT');
}

function parseOperationRow(row, modelId) {
  if (typeof row.op_id !== 'string' || typeof row.phase !== 'string' ||
      !isSafeRevision(row.base_revision) || typeof row.request_json !== 'string') {
    throw lifecycleError('STORE_CORRUPT');
  }
  const request = readJson(row.request_json, LIMITS.recordBytes);
  const binding = row.binding_json === null ? null : readJson(row.binding_json, LIMITS.recordBytes);
  const outcome = row.outcome_json === null ? null : readJson(row.outcome_json, LIMITS.recordBytes);
  const terminalResult = row.terminal_result_json === null ? null : readJson(row.terminal_result_json, LIMITS.recordBytes);
  if ((row.binding_json !== null && binding === null) || (row.outcome_json !== null && outcome === null) ||
      (row.terminal_result_json !== null && terminalResult === null)) throw lifecycleError('STORE_CORRUPT');
  const operation = parseOperation({ opId: row.op_id, request, phase: row.phase,
    baseRevision: row.base_revision, binding, outcome, terminalResult }, modelId);
  if (JSON.stringify(operation.request) !== row.request_json ||
      (binding !== null && JSON.stringify(operation.binding) !== row.binding_json) ||
      (outcome !== null && JSON.stringify(operation.outcome) !== row.outcome_json) ||
      (terminalResult !== null && JSON.stringify(operation.terminalResult) !== row.terminal_result_json)) {
    throw lifecycleError('STORE_CORRUPT');
  }
  return operation;
}

function loadOperations(db, modelId) {
  const stats = operationStats(db);
  assertOperationStats(stats);
  const operations = [];
  const rows = db.prepare('SELECT op_id, request_json, phase, base_revision, binding_json, outcome_json, terminal_result_json FROM lifecycle_operations ORDER BY rowid').iterate();
  for (const row of rows) operations.push(parseOperationRow(row, modelId));
  if (operations.length !== stats.count) throw lifecycleError('STORE_CORRUPT');
  return operations;
}

function loadView(db, modelId) {
  const head = loadHead(db, modelId);
  const operations = loadOperations(db, modelId);
  return records.validateStoreView(head, operations, modelId);
}

function serializeOperation(operation) {
  const request = JSON.stringify(operation.request);
  const binding = operation.binding === null ? null : JSON.stringify(operation.binding);
  const outcome = operation.outcome === null ? null : JSON.stringify(operation.outcome);
  const terminalResult = operation.terminalResult === null ? null : JSON.stringify(operation.terminalResult);
  return { request, binding, outcome, terminalResult };
}

function viewResult(view, operation, changed) {
  return Object.freeze({ head: view.head, operation, changed });
}

function viewWithOperation(current, head, operation, action, modelId) {
  const operations = action === 'insert'
    ? [...current.operations, operation]
    : current.operations.map(item => item.opId === operation.opId ? operation : item);
  return records.validateStoreView(head, operations, modelId);
}

function operationRequestSame(left, right) { return JSON.stringify(left) === JSON.stringify(right); }

function keyForRequest(request) { return request.keyId || request.binding.keyId; }

function affectedKeys(request, snapshot) {
  const keys = new Set([keyForRequest(request)]);
  if (request.type === 'ACTIVATE_CANDIDATE') {
    for (const key of snapshot.keys) if (key.role === 'active') keys.add(key.keyId);
  }
  return keys;
}

function assertNoConflictingWork(operations, request, snapshot, exceptOpId = null) {
  const pending = operations.filter(operation => UNFINISHED_PHASES.has(operation.phase) && operation.opId !== exceptOpId);
  if (request.type === 'LEASE_DECRYPT') {
    if (pending.some(operation => keyForRequest(operation.request) === request.keyId)) {
      throw lifecycleError('RECOVERY_REQUIRED');
    }
    return;
  }
  if (request.type === 'LEASE_ENCRYPT' && pending.length > 0) throw lifecycleError('RECOVERY_REQUIRED');
  const blockers = pending.filter(operation => operation.request.type !== 'LEASE_DECRYPT');
  if (blockers.length > 0) throw lifecycleError('RECOVERY_REQUIRED');
  const affected = affectedKeys(request, snapshot);
  if (pending.some(operation => affected.has(keyForRequest(operation.request)))) {
    throw lifecycleError('RECOVERY_REQUIRED');
  }
}

function nextStoreRevision(head) {
  if (head.storeRevision === Number.MAX_SAFE_INTEGER) throw lifecycleError('LIMIT_EXCEEDED');
  return head.storeRevision + 1;
}

function operationForIdempotentReplay(current, request) {
  const existing = records.findOperation(current.operations, request.opId);
  if (!existing) return null;
  if (!operationRequestSame(existing.request, request)) throw lifecycleError('CONFLICT');
  return existing;
}

function assertNewReservation(current, request) {
  if (request.type === 'CREATE_CANDIDATE') {
    if (records.findKey(current.head.snapshot, request.keyId) || current.operations.some(operation =>
      operation.request.type === 'CREATE_CANDIDATE' && operation.request.keyId === request.keyId)) {
      throw lifecycleError('CONFLICT');
    }
    if (current.head.snapshot.keys.length >= 128) throw lifecycleError('LIMIT_EXCEEDED');
    if (current.head.snapshot.keys.some(key => key.role === 'pending')) throw lifecycleError('INVALID_TRANSITION');
  }
  if (request.type === 'EXPORT_RECOVERY') {
    if (current.head.snapshot.exports.some(item => item.exportId === request.exportId) || current.operations.some(operation =>
      operation.request.type === 'EXPORT_RECOVERY' && operation.request.exportId === request.exportId)) {
      throw lifecycleError('CONFLICT');
    }
    if (current.head.snapshot.exports.length >= 512) throw lifecycleError('LIMIT_EXCEEDED');
    const key = records.findKey(current.head.snapshot, request.keyId);
    if (!key || key.role !== 'pending' || key.generation !== current.head.snapshot.keys.length) {
      throw lifecycleError('INVALID_TRANSITION');
    }
  }
  if (request.type === 'LEASE_ENCRYPT' || request.type === 'LEASE_DECRYPT') {
    makeReceipt(request, current.head.snapshot, 'C07C_DONE');
  }
}

function createRuntime(config) {
  return { modelId: config.modelId, files: createLifecycleStoreFiles({ storeRoot: config.storeRoot,
    fsImpl: config.fsImpl, Database: config.Database }), db: undefined, closed: false, quarantinedCode: undefined };
}

function assertUsable(runtime) {
  if (runtime.closed) throw lifecycleError('CLOSED');
  if (runtime.quarantinedCode) throw lifecycleError(runtime.quarantinedCode);
}

function quarantine(runtime, code) { runtime.quarantinedCode ||= code; }

function openExistingDatabase(runtime) {
  assertUsable(runtime);
  if (runtime.db) return runtime.db;
  try {
    runtime.db = runtime.files.openExisting();
    verifySettings(runtime.db, false);
    verifySchema(runtime.db);
    return runtime.db;
  } catch (error) {
    const failure = getLifecycleFailure(error);
    if (failure && failure.code !== 'C07C_NOT_INITIALIZED') quarantine(runtime, failure.code);
    if (failure) throw error;
    quarantine(runtime, 'C07C_STORE_UNAVAILABLE');
    throw lifecycleError('STORE_UNAVAILABLE');
  }
}

function openNewDatabase(runtime) {
  assertUsable(runtime);
  try {
    runtime.db = runtime.files.openNew();
    verifySettings(runtime.db, true);
    return runtime.db;
  } catch (error) {
    const failure = getLifecycleFailure(error);
    if (failure && failure.code !== 'C07C_CONFLICT') quarantine(runtime, failure.code);
    if (failure) throw error;
    quarantine(runtime, 'C07C_STORE_UNAVAILABLE');
    throw lifecycleError('STORE_UNAVAILABLE');
  }
}

function assertFilesSafe(runtime, optionsValue) {
  runtime.files.assertPlacement(optionsValue);
}

function readSnapshot(runtime) {
  openExistingDatabase(runtime);
  assertFilesSafe(runtime);
  let beginAttempted = false;
  let begun = false;
  let rollbackAttempted = false;
  try {
    beginAttempted = true;
    runtime.db.exec('BEGIN');
    begun = true;
    assertFilesSafe(runtime);
    const view = loadView(runtime.db, runtime.modelId);
    assertFilesSafe(runtime);
    runtime.db.exec('COMMIT');
    begun = false;
    assertFilesSafe(runtime);
    return view;
  } catch (error) {
    let rollbackFailed = false;
    if (begun && !rollbackAttempted) {
      rollbackAttempted = true;
      try { runtime.db.exec('ROLLBACK'); begun = false; }
      catch (_) { rollbackFailed = true; }
    }
    const failure = getLifecycleFailure(error);
    if (beginAttempted && !begun && !rollbackAttempted && !failure) rollbackFailed = true;
    if (rollbackFailed) {
      quarantine(runtime, 'C07C_UNSETTLED');
      throw lifecycleError('UNSETTLED');
    }
    if (failure) {
      quarantine(runtime, failure.code);
      throw error;
    }
    quarantine(runtime, 'C07C_STORE_UNAVAILABLE');
    throw lifecycleError('STORE_UNAVAILABLE');
  }
}

function applyStateWrite(runtime, current, plan) {
  const serialized = serializeOperation(plan.operation);
  const snapshotJson = JSON.stringify(plan.head.snapshot);
  const writeOperation = plan.action === 'insert'
    ? runtime.db.prepare('INSERT INTO lifecycle_operations (op_id, request_json, phase, base_revision, binding_json, outcome_json, terminal_result_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
    : runtime.db.prepare('UPDATE lifecycle_operations SET request_json = ?, phase = ?, base_revision = ?, binding_json = ?, outcome_json = ?, terminal_result_json = ? WHERE op_id = ?');
  const writeHead = runtime.db.prepare('UPDATE lifecycle_head SET store_revision = ?, model_revision = ?, snapshot_json = ? WHERE singleton = 1 AND store_revision = ? AND model_revision = ?');
  return { serialized, snapshotJson, writeOperation, writeHead };
}

function executePlan(runtime, current, plan, prepared) {
  const operation = plan.operation;
  if (plan.action === 'insert') {
    const inserted = prepared.writeOperation.run(operation.opId, prepared.serialized.request, operation.phase,
      operation.baseRevision, prepared.serialized.binding, prepared.serialized.outcome,
      prepared.serialized.terminalResult);
    if (!inserted || inserted.changes !== 1) throw lifecycleError('STORE_CORRUPT');
  } else {
    const updated = prepared.writeOperation.run(prepared.serialized.request, operation.phase, operation.baseRevision,
      prepared.serialized.binding, prepared.serialized.outcome, prepared.serialized.terminalResult, operation.opId);
    if (!updated || updated.changes !== 1) throw lifecycleError('STORE_CORRUPT');
  }
  const headUpdate = prepared.writeHead.run(plan.head.storeRevision, plan.head.modelRevision,
    prepared.snapshotJson, current.head.storeRevision, current.head.modelRevision);
  if (!headUpdate || headUpdate.changes !== 1) throw lifecycleError('STORE_CORRUPT');
}

function transact(runtime, planFactory) {
  openExistingDatabase(runtime);
  assertFilesSafe(runtime);
  let beginAttempted = false;
  let begun = false;
  let writeAttempted = false;
  let commitAttempted = false;
  let rollbackAttempted = false;
  try {
    beginAttempted = true;
    runtime.db.exec('BEGIN IMMEDIATE');
    begun = true;
    assertFilesSafe(runtime);
    const current = loadView(runtime.db, runtime.modelId);
    const plan = planFactory(current);
    if (!plan.changed) {
      rollbackAttempted = true;
      try { runtime.db.exec('ROLLBACK'); begun = false; }
      catch (_) { throw lifecycleError('UNSETTLED'); }
      return viewResult(current, plan.operation, false);
    }
    const prepared = applyStateWrite(runtime, current, plan);
    assertFilesSafe(runtime, { allowJournal: true });
    writeAttempted = true;
    executePlan(runtime, current, plan, prepared);
    assertFilesSafe(runtime, { allowJournal: true });
    commitAttempted = true;
    runtime.db.exec('COMMIT');
    begun = false;
    assertFilesSafe(runtime);
    runtime.files.syncDurability();
    return viewResult(plan.view, plan.operation, true);
  } catch (error) {
    let rollbackFailed = false;
    if (begun && !rollbackAttempted) {
      rollbackAttempted = true;
      try { runtime.db.exec('ROLLBACK'); begun = false; }
      catch (_) { rollbackFailed = true; }
    }
    const failure = getLifecycleFailure(error);
    if (beginAttempted && !begun && !rollbackAttempted && !failure && !writeAttempted && !commitAttempted) {
      rollbackFailed = true;
    }
    if (writeAttempted || commitAttempted || rollbackFailed) {
      quarantine(runtime, 'C07C_UNSETTLED');
      throw lifecycleError('UNSETTLED');
    }
    if (failure) {
      if (['C07C_STORE_CORRUPT', 'C07C_UNSAFE_PATH', 'C07C_STORE_UNAVAILABLE', 'C07C_UNSETTLED'].includes(failure.code)) {
        quarantine(runtime, failure.code);
      }
      throw error;
    }
    quarantine(runtime, 'C07C_STORE_UNAVAILABLE');
    throw lifecycleError('STORE_UNAVAILABLE');
  }
}

function writeOperationPlan(runtime, current, snapshot, operation, action) {
  const head = records.makeHead(snapshot, nextStoreRevision(current.head), runtime.modelId);
  const view = viewWithOperation(current, head, operation, action, runtime.modelId);
  return { changed: true, head, operation, action, view };
}

function checkStoreRevision(inputValue, head) {
  if (inputValue !== head.storeRevision) throw lifecycleError('REVISION_MISMATCH');
}

function readStore(runtime, argumentCount) {
  if (argumentCount !== 0) throw lifecycleError('INVALID_INPUT');
  return readSnapshot(runtime);
}

function initializeStore(runtime, input, argumentCount) {
  if (argumentCount !== 1) throw lifecycleError('INVALID_INPUT');
  assertUsable(runtime);
  const record = methodRecord(input, ['snapshot']);
  const snapshot = records.canonicalSnapshot(record.snapshot, runtime.modelId);
  if (snapshot.revision !== 0 || snapshot.keys.length !== 0 || snapshot.exports.length !== 0) {
    throw lifecycleError('INVALID_INPUT');
  }
  if (runtime.db) throw lifecycleError('CONFLICT');
  const connection = openNewDatabase(runtime);
  let beginAttempted = false;
  let begun = false;
  let writeAttempted = false;
  let commitAttempted = false;
  let rollbackAttempted = false;
  try {
    assertFilesSafe(runtime);
    beginAttempted = true;
    connection.exec('BEGIN IMMEDIATE');
    begun = true;
    writeAttempted = true;
    connection.exec(HEAD_DDL);
    connection.exec(OPERATION_DDL);
    connection.pragma(`application_id = ${APPLICATION_ID}`);
    connection.pragma('user_version = 1');
    connection.prepare('INSERT INTO lifecycle_head (singleton, schema_version, model_id, store_revision, model_revision, snapshot_json) VALUES (1, 1, ?, 0, 0, ?)')
      .run(runtime.modelId, JSON.stringify(snapshot));
    assertFilesSafe(runtime, { allowJournal: true });
    commitAttempted = true;
    connection.exec('COMMIT');
    begun = false;
    assertFilesSafe(runtime);
    runtime.files.syncDurability();
    verifySettings(connection, false);
    verifySchema(connection);
    return readSnapshot(runtime);
  } catch (error) {
    let rollbackFailed = false;
    if (begun && !rollbackAttempted) {
      rollbackAttempted = true;
      try { connection.exec('ROLLBACK'); begun = false; }
      catch (_) { rollbackFailed = true; }
    }
    if (writeAttempted || commitAttempted || rollbackFailed || (beginAttempted && !begun)) {
      quarantine(runtime, 'C07C_UNSETTLED');
      throw lifecycleError('UNSETTLED');
    }
    const failure = getLifecycleFailure(error);
    if (failure) {
      quarantine(runtime, failure.code);
      throw error;
    }
    quarantine(runtime, 'C07C_STORE_UNAVAILABLE');
    throw lifecycleError('STORE_UNAVAILABLE');
  }
}

function claimStore(runtime, input, argumentCount) {
  if (argumentCount !== 1) throw lifecycleError('INVALID_INPUT');
  const record = methodRecord(input, ['expectedStoreRevision', 'request']);
  if (!isSafeRevision(record.expectedStoreRevision)) throw lifecycleError('INVALID_INPUT');
  const request = parseRequest(record.request);
  if (!CLAIM_TYPES.has(request.type)) throw lifecycleError('INVALID_TRANSITION');
  return transact(runtime, current => {
    const existing = operationForIdempotentReplay(current, request);
    if (existing) return { changed: false, operation: existing };
    checkStoreRevision(record.expectedStoreRevision, current.head);
    if (request.expectedRevision !== current.head.modelRevision) throw lifecycleError('REVISION_MISMATCH');
    if (current.operations.length >= LIMITS.operations) throw lifecycleError('LIMIT_EXCEEDED');
    assertNoConflictingWork(current.operations, request, current.head.snapshot);
    assertNewReservation(current, request);
    const operation = records.makeOperation(request, 'INTENT', runtime.modelId);
    return writeOperationPlan(runtime, current, current.head.snapshot, operation, 'insert');
  });
}

function bindExportStore(runtime, input, argumentCount) {
  if (argumentCount !== 1) throw lifecycleError('INVALID_INPUT');
  const record = methodRecord(input, ['expectedStoreRevision', 'request', 'snapshot', 'binding']);
  if (!isSafeRevision(record.expectedStoreRevision)) throw lifecycleError('INVALID_INPUT');
  const request = parseRequest(record.request);
  if (request.type !== 'EXPORT_RECOVERY') throw lifecycleError('INVALID_TRANSITION');
  const snapshot = records.canonicalSnapshot(record.snapshot, runtime.modelId);
  const binding = records.canonicalBinding(record.binding, request, runtime.modelId);
  return transact(runtime, current => {
    const existing = operationForIdempotentReplay(current, request);
    if (!existing) throw lifecycleError('INVALID_TRANSITION');
    if (existing.phase !== 'INTENT') {
      if (!existing.binding || !records.sameBinding(existing.binding, binding)) throw lifecycleError('CONFLICT');
      if (existing.phase === 'EXPORT_BOUND') {
        if (JSON.stringify(snapshot) !== JSON.stringify(current.head.snapshot)) throw lifecycleError('CONFLICT');
      } else {
        records.assertBoundSnapshot(snapshot, request, binding, request.expectedRevision + 1);
      }
      return { changed: false, operation: existing };
    }
    checkStoreRevision(record.expectedStoreRevision, current.head);
    assertNoConflictingWork(current.operations, request, current.head.snapshot, request.opId);
    records.assertTransition(current.head.snapshot, request, snapshot, 'begin', binding);
    const operation = records.makeOperation(request, 'EXPORT_BOUND', runtime.modelId, { binding });
    return writeOperationPlan(runtime, current, snapshot, operation, 'update');
  });
}

function finishMaterial(runtime, current, request, snapshot, expectedStoreRevision, existing) {
  const expectedPhase = request.type === 'EXPORT_RECOVERY' ? 'EXPORT_BOUND' : 'INTENT';
  if (!existing || existing.phase !== expectedPhase) {
    if (existing?.phase === 'HOLD') throw lifecycleError('RECOVERY_REQUIRED');
    if (existing?.phase === 'CLEAN_FAILURE') throw lifecycleError('INVALID_TRANSITION');
    throw lifecycleError('INVALID_TRANSITION');
  }
  checkStoreRevision(expectedStoreRevision, current.head);
  assertNoConflictingWork(current.operations, request, current.head.snapshot, request.opId);
  const phase = request.type === 'EXPORT_RECOVERY' ? 'publish' : 'create';
  records.assertTransition(current.head.snapshot, request, snapshot, phase, existing.binding);
  const receipt = makeReceipt(request, snapshot, 'C07C_DONE');
  const operation = records.makeOperation(request, 'DONE', runtime.modelId, {
    binding: existing.binding, terminalResult: receipt
  });
  return writeOperationPlan(runtime, current, snapshot, operation, 'update');
}

function finishLease(runtime, current, request, snapshot, expectedStoreRevision, existing) {
  if (!existing || existing.phase !== 'INTENT') {
    if (existing?.phase === 'HOLD') throw lifecycleError('RECOVERY_REQUIRED');
    if (existing?.phase === 'CLEAN_FAILURE') throw lifecycleError('INVALID_TRANSITION');
    throw lifecycleError('INVALID_TRANSITION');
  }
  checkStoreRevision(expectedStoreRevision, current.head);
  assertNoConflictingWork(current.operations, request, current.head.snapshot, request.opId);
  records.assertTransition(current.head.snapshot, request, snapshot, 'unchanged');
  const receipt = makeReceipt(request, snapshot, 'C07C_DONE');
  const operation = records.makeOperation(request, 'DONE', runtime.modelId, { terminalResult: receipt });
  return writeOperationPlan(runtime, current, current.head.snapshot, operation, 'update');
}

function finishPure(runtime, current, request, snapshot, expectedStoreRevision) {
  checkStoreRevision(expectedStoreRevision, current.head);
  if (request.expectedRevision !== current.head.modelRevision) throw lifecycleError('REVISION_MISMATCH');
  if (current.operations.length >= LIMITS.operations) throw lifecycleError('LIMIT_EXCEEDED');
  assertNoConflictingWork(current.operations, request, current.head.snapshot);
  records.assertTransition(current.head.snapshot, request, snapshot, 'pure');
  const receipt = makeReceipt(request, snapshot, 'C07C_DONE');
  const operation = records.makeOperation(request, 'DONE', runtime.modelId, { terminalResult: receipt });
  return writeOperationPlan(runtime, current, snapshot, operation, 'insert');
}

function finishStore(runtime, input, argumentCount) {
  if (argumentCount !== 1) throw lifecycleError('INVALID_INPUT');
  const record = methodRecord(input, ['expectedStoreRevision', 'request', 'snapshot']);
  if (!isSafeRevision(record.expectedStoreRevision)) throw lifecycleError('INVALID_INPUT');
  const request = parseRequest(record.request);
  const snapshot = records.canonicalSnapshot(record.snapshot, runtime.modelId);
  return transact(runtime, current => {
    const existing = records.findOperation(current.operations, request.opId);
    if (existing && !operationRequestSame(existing.request, request)) throw lifecycleError('CONFLICT');
    if (existing?.phase === 'DONE') {
      const replayReceipt = makeReceipt(request, snapshot, 'C07C_DONE');
      if (JSON.stringify(replayReceipt) !== JSON.stringify(existing.terminalResult)) throw lifecycleError('CONFLICT');
      return { changed: false, operation: existing };
    }
    if (PURE_TYPES.has(request.type)) {
      return finishPure(runtime, current, request, snapshot, record.expectedStoreRevision);
    }
    if (request.type === 'LEASE_ENCRYPT' || request.type === 'LEASE_DECRYPT') {
      return finishLease(runtime, current, request, snapshot, record.expectedStoreRevision, existing);
    }
    return finishMaterial(runtime, current, request, snapshot, record.expectedStoreRevision, existing);
  });
}

function holdStore(runtime, input, argumentCount) {
  if (argumentCount !== 1) throw lifecycleError('INVALID_INPUT');
  const record = methodRecord(input, ['expectedStoreRevision', 'request', 'outcome']);
  if (!isSafeRevision(record.expectedStoreRevision)) throw lifecycleError('INVALID_INPUT');
  const request = parseRequest(record.request);
  const outcome = parseOutcome(record.outcome);
  if (!CLAIM_TYPES.has(request.type)) throw lifecycleError('INVALID_TRANSITION');
  return transact(runtime, current => {
    const existing = operationForIdempotentReplay(current, request);
    if (!existing) throw lifecycleError('INVALID_TRANSITION');
    if (existing.phase === 'HOLD' || existing.phase === 'CLEAN_FAILURE') {
      if (JSON.stringify(existing.outcome) !== JSON.stringify(outcome)) throw lifecycleError('CONFLICT');
      return { changed: false, operation: existing };
    }
    if (existing.phase !== 'INTENT' && existing.phase !== 'EXPORT_BOUND') {
      throw lifecycleError('INVALID_TRANSITION');
    }
    if (outcome.published === true && outcome.durable === true && outcome.quiescent === true &&
        outcome.cleanupComplete === true) return { changed: false, operation: existing };
    checkStoreRevision(record.expectedStoreRevision, current.head);
    const phase = records.isCleanRefusal(outcome) ? 'CLEAN_FAILURE' : 'HOLD';
    const terminalResult = phase === 'CLEAN_FAILURE'
      ? makeReceipt(request, current.head.snapshot, 'C07C_PROVIDER_REFUSED') : null;
    const operation = records.makeOperation(request, phase, runtime.modelId, {
      binding: existing.binding, outcome, terminalResult
    });
    return writeOperationPlan(runtime, current, current.head.snapshot, operation, 'update');
  });
}

function closeStore(runtime, argumentCount) {
  if (argumentCount !== 0) throw lifecycleError('INVALID_INPUT');
  if (runtime.closed) return;
  runtime.closed = true;
  let failed = false;
  if (runtime.db) {
    const connection = runtime.db;
    runtime.db = undefined;
    try { connection.close(); } catch (_) { failed = true; }
  }
  try { runtime.files.closeHandles(); } catch (_) { failed = true; }
  if (failed) {
    quarantine(runtime, 'C07C_UNSETTLED');
    throw lifecycleError('UNSETTLED');
  }
}

function createFixtureLifecycleStore(options) {
  const config = validateFactoryOptions(options);
  const runtime = createRuntime(config);
  return Object.freeze({
    modelId: runtime.modelId,
    initialize(input) { return initializeStore(runtime, input, arguments.length); },
    read() { return readStore(runtime, arguments.length); },
    claim(input) { return claimStore(runtime, input, arguments.length); },
    bindExport(input) { return bindExportStore(runtime, input, arguments.length); },
    finish(input) { return finishStore(runtime, input, arguments.length); },
    hold(input) { return holdStore(runtime, input, arguments.length); },
    close() { return closeStore(runtime, arguments.length); }
  });
}

module.exports = Object.freeze({ createFixtureLifecycleStore });
