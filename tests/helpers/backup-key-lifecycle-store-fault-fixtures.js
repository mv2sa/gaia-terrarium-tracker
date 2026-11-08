'use strict';

const fs = require('node:fs');
const { LIMITS, makeReceipt, parseRequest } = require('../../lib/backup-key-lifecycle-contract');
const { makeDatabaseConstructor, uuid, digest, prepareCreate, finishCreate } = require('./backup-key-lifecycle-store-fixtures');

function rawDatabase(created) {
  const Database = makeDatabaseConstructor();
  return new Database(created.databasePath, { fileMustExist: true });
}

function faultDatabase(control) {
  return makeDatabaseConstructor(database => ({
    exec(sql) {
      if (sql === 'COMMIT' && control.commitThenThrow) {
        control.commitThenThrow = false;
        database.exec(sql);
        throw new Error(control.marker);
      }
      if (sql === 'COMMIT' && control.commitThrow) {
        control.commitThrow = false;
        throw new Error(control.marker);
      }
      if (sql === 'ROLLBACK' && control.rollbackThenThrow) {
        control.rollbackThenThrow = false;
        database.exec(sql);
        throw new Error(control.marker);
      }
      if (sql === 'BEGIN IMMEDIATE' && control.beginThrow) {
        control.beginThrow = false;
        throw new Error(control.marker);
      }
      if (sql.startsWith('CREATE TABLE lifecycle_head') && control.initializationDdlThrow) {
        control.initializationDdlThrow = false;
        throw new Error(control.marker);
      }
      if (sql === 'BEGIN' && control.readBeginThrow) {
        control.readBeginThrow = false;
        throw new Error(control.marker);
      }
      return database.exec(sql);
    },
    pragma(...args) {
      if (control.pragmaThenThrow && args[0] === control.pragmaThenThrow.statement) {
        control.pragmaThenThrow = false;
        throw new Error(control.marker);
      }
      if (control.pragmaOverride && args[0] === control.pragmaOverride.statement) return control.pragmaOverride.value;
      return database.pragma(...args);
    },
    prepare(sql) {
      const statement = database.prepare(sql);
      return {
        get(...args) {
          if (control.readThenThrow && sql.startsWith('SELECT COUNT(*) AS count')) {
            control.readThenThrow = false;
            throw new Error(control.marker);
          }
          const result = statement.get(...args);
          return control.getTransform && control.getTransform.match(sql, result)
            ? control.getTransform.transform(result) : result;
        },
        all(...args) { return statement.all(...args); },
        iterate(...args) {
          if (control.emptyOperationIterator && sql.startsWith('SELECT op_id, request_json')) return [][Symbol.iterator]();
          const iterator = statement.iterate(...args);
          if (control.iterateTransform && control.iterateTransform.match(sql)) {
            return control.iterateTransform.transform(iterator);
          }
          return iterator;
        },
        run(...args) {
          if (control.zeroOperationUpdate && sql.startsWith('UPDATE lifecycle_operations')) {
            control.zeroOperationUpdate = false;
            return { changes: 0 };
          }
          if (control.zeroOperationChanges && sql.startsWith('INSERT INTO lifecycle_operations')) {
            control.zeroOperationChanges = false;
            return { changes: 0 };
          }
          if (control.zeroHeadChanges && sql.startsWith('UPDATE lifecycle_head')) {
            control.zeroHeadChanges = false;
            return { changes: 0 };
          }
          if (sql.startsWith('INSERT INTO lifecycle_operations') && control.writeThenThrow) {
            control.writeThenThrow = false;
            statement.run(...args);
            throw new Error(control.marker);
          }
          return statement.run(...args);
        }
      };
    },
    close() {
      if (control.closeThenThrow) {
        control.closeThenThrow = false;
        database.close();
        throw new Error(control.marker);
      }
      return database.close();
    }
  }));
}

function modeChangeAfterSettings(control) {
  return makeDatabaseConstructor(database => new Proxy(database, { get(target, key, receiver) {
    if (key === 'pragma') return (...args) => {
      const result = target.pragma(...args);
      if (control.storeRoot && args[0] === 'busy_timeout') {
        const storeRoot = control.storeRoot;
        control.storeRoot = null;
        fs.chmodSync(storeRoot, 0o750);
      }
      return result;
    };
    const value = Reflect.get(target, key, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  } }));
}

function faultFilesystem(control) {
  const fsImpl = Object.create(fs);
  const fdPaths = new Map();
  const methods = ['openSync', 'fstatSync', 'lstatSync', 'realpathSync', 'closeSync', 'readdirSync', 'fsyncSync'];
  for (const name of methods) {
    const original = fs[name].bind(fs);
    Object.defineProperty(fsImpl, name, { value(...args) {
      const failure = control.failure;
      if (failure && failure.method === name && (!failure.match || failure.match(args, fdPaths))) {
        control.failure = null;
        throw failure.error;
      }
      if (name === 'openSync' && control.openRoot && args[0] === '/') {
        control.openRoot = false;
        throw new Error(control.marker);
      }
      if (name === 'openSync' && control.createRace && String(args[0]).endsWith('/lifecycle.sqlite') &&
          (args[1] & fs.constants.O_EXCL) !== 0) {
        control.createRace = false;
        const raceFd = fs.openSync(args[0], fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        fs.closeSync(raceFd);
      }
      if (name === 'fsyncSync' && control.fsyncThenThrow) {
        control.fsyncThenThrow = false;
        throw new Error(control.marker);
      }
      if (name === 'readdirSync') {
        control.readdirCalls = (control.readdirCalls || 0) + 1;
        if (control.readdirCalls === control.readdirProxyAt) {
          return new Proxy([], { get(target, key, receiver) {
            if (key === Symbol.iterator) throw new Error(control.marker);
            return Reflect.get(target, key, receiver);
          } });
        }
        if (control.readdirValue !== undefined) return control.readdirValue;
      }
      if (name === 'closeSync' && control.closeThenThrow) {
        control.closeThenThrow = false;
        original(...args);
        fdPaths.delete(args[0]);
        throw new Error(control.marker);
      }
      let result = original(...args);
      if (name === 'openSync') fdPaths.set(result, args[0]);
      if (name === 'closeSync') fdPaths.delete(args[0]);
      const override = control.statOverride;
      if (override && name === override.method && (!override.match || override.match(args, fdPaths))) {
        result = new Proxy(result, { get(target, key, receiver) {
          if (Object.hasOwn(override.values, key)) return override.values[key];
          return Reflect.get(target, key, receiver);
        } });
      }
      return result;
    } });
  }
  return fsImpl;
}

function addLeaseHistory(created, active, count) {
  const db = rawDatabase(created);
  let begun = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    begun = true;
    const insert = db.prepare('INSERT INTO lifecycle_operations (op_id, request_json, phase, base_revision, binding_json, outcome_json, terminal_result_json) VALUES (?, ?, ?, ?, NULL, NULL, ?)');
    for (let index = 0; index < count; index++) {
      const lease = parseRequest({ opId: uuid(30000 + index), expectedRevision: active.state.revision,
        type: 'LEASE_DECRYPT', keyId: uuid(101) });
      const receipt = makeReceipt(lease, active.snapshot, 'C07C_DONE');
      insert.run(lease.opId, JSON.stringify(lease), 'DONE', lease.expectedRevision, JSON.stringify(receipt));
    }
    db.prepare('UPDATE lifecycle_head SET store_revision = ? WHERE singleton = 1').run(count + 7);
    db.exec('COMMIT');
    begun = false;
  } finally {
    if (begun) db.exec('ROLLBACK');
    db.close();
  }
}

function addModelLimitHistory(created) {
  const keys = Array.from({ length: 128 }, (_, index) => ({ keyId: uuid(101 + index),
    fingerprint: digest(101 + index), generation: index + 1, role: 'retired', reason: 'cancelled-pending' }));
  const exports = Array.from({ length: 512 }, (_, index) => {
    const key = keys[index % keys.length];
    return { modelId: created.modelId, purpose: 'portable-backup', keyId: key.keyId,
      fingerprint: key.fingerprint, keyGeneration: key.generation, exportId: uuid(7000 + index),
      exportGeneration: index + 1, descriptorVersion: 1, descriptorSha256: digest(7000 + index),
      status: 'acknowledged' };
  });
  const snapshot = { schemaVersion: 1, modelId: created.modelId, purpose: 'portable-backup',
    revision: 514, runtimeEnabled: false, keys, exports };
  const db = rawDatabase(created);
  let begun = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    begun = true;
    const insert = db.prepare('INSERT INTO lifecycle_operations (op_id, request_json, phase, base_revision, binding_json, outcome_json, terminal_result_json) VALUES (?, ?, ?, ?, ?, NULL, ?)');
    for (let index = 0; index < keys.length; index++) {
      const requestValue = parseRequest({ opId: uuid(60000 + index), expectedRevision: index,
        type: 'CREATE_CANDIDATE', keyId: keys[index].keyId });
      const previous = keys.slice(0, index).map(key => ({ ...key }));
      const candidateSnapshot = { schemaVersion: 1, modelId: created.modelId, purpose: 'portable-backup',
        revision: index + 1, runtimeEnabled: false, keys: [...previous,
          { ...keys[index], role: 'pending', reason: null }], exports: [] };
      insert.run(requestValue.opId, JSON.stringify(requestValue), 'DONE', index, null,
        JSON.stringify(makeReceipt(requestValue, candidateSnapshot, 'C07C_DONE')));
    }
    for (let index = 0; index < exports.length; index++) {
      const item = exports[index];
      const requestValue = parseRequest({ opId: uuid(70000 + index), expectedRevision: 512,
        type: 'EXPORT_RECOVERY', keyId: item.keyId, exportId: item.exportId });
      const binding = { modelId: item.modelId, purpose: item.purpose, keyId: item.keyId,
        fingerprint: item.fingerprint, keyGeneration: item.keyGeneration, exportId: item.exportId,
        exportGeneration: item.exportGeneration, descriptorVersion: item.descriptorVersion,
        descriptorSha256: item.descriptorSha256 };
      insert.run(requestValue.opId, JSON.stringify(requestValue), 'DONE', 512, JSON.stringify(binding),
        JSON.stringify(makeReceipt(requestValue, snapshot, 'C07C_DONE')));
    }
    db.prepare('UPDATE lifecycle_head SET store_revision = 640, model_revision = 514, snapshot_json = ? WHERE singleton = 1')
      .run(JSON.stringify(snapshot));
    db.exec('COMMIT');
    begun = false;
  } finally {
    if (begun) db.exec('ROLLBACK');
    db.close();
  }
}

function rawUpdateOperation(created, opId, column, value) {
  const db = rawDatabase(created);
  try { db.prepare(`UPDATE lifecycle_operations SET ${column} = ? WHERE op_id = ?`).run(value, opId); }
  finally { db.close(); }
}

function exerciseBoundedReadFaults({ fixture, initialize, reopen, expectCode }) {
  const nonString = fixture();
  initialize(nonString);
  nonString.store.close();
  const nonStringDatabase = faultDatabase({ marker: 'row type sentinel', getTransform: {
    match: sql => sql.startsWith('SELECT schema_version'),
    transform: row => ({ ...row, snapshot_json: 7 })
  } });
  expectCode(() => reopen(nonString, nonStringDatabase).read(), 'STORE_CORRUPT');

  const largeString = fixture();
  initialize(largeString);
  largeString.store.close();
  const largeDatabase = faultDatabase({ marker: 'row size sentinel', getTransform: {
    match: sql => sql.startsWith('SELECT schema_version'),
    transform: row => ({ ...row, snapshot_json: 'x'.repeat(1048577) })
  } });
  expectCode(() => reopen(largeString, largeDatabase).read(), 'STORE_CORRUPT');

  const missingLength = fixture();
  initialize(missingLength);
  missingLength.store.close();
  const missingLengthDatabase = faultDatabase({ marker: 'aggregate sentinel', getTransform: {
    match: sql => sql.includes('model_bytes'),
    transform: row => ({ ...row, model_bytes: null })
  } });
  expectCode(() => reopen(missingLength, missingLengthDatabase).read(), 'STORE_CORRUPT');

  const countMismatch = fixture();
  initialize(countMismatch);
  countMismatch.store.close();
  const countDatabase = faultDatabase({ marker: 'count sentinel',
    getTransform: { match: sql => sql.includes('op_id_bytes'), transform: () => ({ count: 1,
      op_id_bytes: 36, phase_bytes: 6, request_bytes: 100, binding_bytes: null,
      outcome_bytes: null, terminal_bytes: null }) }, emptyOperationIterator: true });
  expectCode(() => reopen(countMismatch, countDatabase).read(), 'STORE_CORRUPT');
}

function exerciseHeadRowCorruption({ fixture, initialize, reopen, expectCode }) {
  const defaultColumn = fixture();
  initialize(defaultColumn);
  defaultColumn.store.close();
  let db = rawDatabase(defaultColumn);
  db.exec('DROP TABLE lifecycle_head; CREATE TABLE lifecycle_head (singleton INTEGER NOT NULL PRIMARY KEY CHECK (singleton = 1), schema_version INTEGER NOT NULL, model_id TEXT NOT NULL, store_revision INTEGER NOT NULL DEFAULT 0, model_revision INTEGER NOT NULL, snapshot_json TEXT NOT NULL) STRICT');
  db.close();
  expectCode(() => reopen(defaultColumn).read(), 'STORE_CORRUPT');

  const negativeRevision = fixture();
  initialize(negativeRevision);
  negativeRevision.store.close();
  db = rawDatabase(negativeRevision);
  db.prepare('UPDATE lifecycle_head SET store_revision = -1 WHERE singleton = 1').run();
  db.close();
  expectCode(() => reopen(negativeRevision).read(), 'STORE_CORRUPT');

  const spaced = fixture();
  initialize(spaced);
  spaced.store.close();
  db = rawDatabase(spaced);
  const row = db.prepare('SELECT snapshot_json FROM lifecycle_head WHERE singleton = 1').get();
  db.prepare('UPDATE lifecycle_head SET snapshot_json = ? WHERE singleton = 1')
    .run(JSON.stringify(JSON.parse(row.snapshot_json), null, 2));
  db.close();
  expectCode(() => reopen(spaced).read(), 'STORE_CORRUPT');
}

function exerciseRawInitGuard({ fixture, initialize, expectCode }) {
  const brokenFs = faultFilesystem({ marker: 'enumeration sentinel', readdirProxyAt: 4 });
  const created = fixture({ fsImpl: brokenFs });
  expectCode(() => initialize(created), 'STORE_UNAVAILABLE');
}

function exerciseDatabaseUncertainty({ fixture, initialize, reopen, expectCode, request, uuid }) {
  const control = { marker: 'read commit sentinel', commitThenThrow: false, commitThrow: false,
    rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readThenThrow: false, zeroOperationChanges: false };
  const created = fixture({ Database: faultDatabase(control) });
  initialize(created);
  control.commitThenThrow = true;
  expectCode(() => created.store.read(), 'UNSETTLED');
  expectCode(() => created.store.read(), 'UNSETTLED');
  created.store.close();
  expect(reopen(created).read().head.modelRevision).toBe(0);

  const initializeCommitControl = { marker: 'initialize commit sentinel', commitThenThrow: true,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readThenThrow: false, zeroOperationChanges: false };
  const uncertainInitialize = fixture({ Database: faultDatabase(initializeCommitControl) });
  expectCode(() => initialize(uncertainInitialize), 'UNSETTLED');
  uncertainInitialize.store.close();
  expect(reopen(uncertainInitialize).read().head.modelRevision).toBe(0);

  const initializeBeginControl = { marker: 'initialize begin sentinel', commitThenThrow: false,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: true, readThenThrow: false, zeroOperationChanges: false };
  const initializeBegin = fixture({ Database: faultDatabase(initializeBeginControl) });
  expectCode(() => initialize(initializeBegin), 'UNSETTLED');
  initializeBegin.store.close();
  expectCode(() => reopen(initializeBegin).read(), 'STORE_CORRUPT');

  const initializeDdlControl = { marker: 'initialize ddl sentinel', commitThenThrow: false,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, initializationDdlThrow: true, readThenThrow: false, zeroOperationChanges: false };
  const initializeDdl = fixture({ Database: faultDatabase(initializeDdlControl) });
  expectCode(() => initialize(initializeDdl), 'UNSETTLED');
  initializeDdl.store.close();
  expectCode(() => reopen(initializeDdl).read(), 'STORE_CORRUPT');

  const abortedControl = { marker: 'pre-commit sentinel', commitThenThrow: false, commitThrow: false,
    rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readThenThrow: false, zeroOperationChanges: false };
  const aborted = fixture({ Database: faultDatabase(abortedControl) });
  initialize(aborted);
  abortedControl.commitThrow = true;
  expectCode(() => aborted.store.claim({ expectedStoreRevision: 0,
    request: request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(9381)) }), 'UNSETTLED');
  aborted.store.close();
  expect(reopen(aborted).read().operations).toHaveLength(0);

  const rawInitializeControl = { marker: 'raw initialize pragma sentinel', commitThenThrow: false,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readBeginThrow: false, readThenThrow: false, zeroOperationChanges: false,
    zeroHeadChanges: false, zeroOperationUpdate: false,
    pragmaThenThrow: { statement: 'synchronous = EXTRA' } };
  const rawInitialize = fixture({ Database: faultDatabase(rawInitializeControl) });
  expectCode(() => initialize(rawInitialize), 'STORE_UNAVAILABLE');
  rawInitialize.store.close();

  const rawOpenControl = { marker: 'raw existing pragma sentinel', commitThenThrow: false,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readBeginThrow: false, readThenThrow: false, zeroOperationChanges: false,
    zeroHeadChanges: false, zeroOperationUpdate: false,
    pragmaThenThrow: { statement: 'synchronous = EXTRA' } };
  const rawOpen = fixture();
  initialize(rawOpen);
  rawOpen.store.close();
  expectCode(() => reopen(rawOpen, faultDatabase(rawOpenControl)).read(), 'STORE_UNAVAILABLE');

  const headWriteControl = { marker: 'head update sentinel', commitThenThrow: false,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readBeginThrow: false, readThenThrow: false, zeroOperationChanges: false,
    zeroHeadChanges: true, zeroOperationUpdate: false };
  const headWrite = fixture({ Database: faultDatabase(headWriteControl) });
  initialize(headWrite);
  expectCode(() => headWrite.store.claim({ expectedStoreRevision: 0,
    request: request('CREATE_CANDIDATE', 0, { keyId: uuid(101) }, uuid(9382)) }), 'UNSETTLED');
  headWrite.store.close();
  expect(reopen(headWrite).read().operations).toHaveLength(0);

  const operationUpdateControl = { marker: 'operation update sentinel', commitThenThrow: false,
    commitThrow: false, rollbackThenThrow: false, writeThenThrow: false, closeThenThrow: false,
    beginThrow: false, readBeginThrow: false, readThenThrow: false, zeroOperationChanges: false,
    zeroHeadChanges: false, zeroOperationUpdate: true };
  const operationUpdate = fixture({ Database: faultDatabase(operationUpdateControl) });
  initialize(operationUpdate);
  const updateCandidate = prepareCreate(operationUpdate, 1, uuid(9383));
  expectCode(() => finishCreate(operationUpdate, updateCandidate), 'UNSETTLED');
  operationUpdate.store.close();
  expect(reopen(operationUpdate).read().operations[0].phase).toBe('INTENT');
  exerciseRawInitGuard({ fixture, initialize, expectCode });
}

module.exports = Object.freeze({ rawDatabase, faultDatabase, faultFilesystem, addLeaseHistory,
  addModelLimitHistory, rawUpdateOperation, exerciseBoundedReadFaults, exerciseHeadRowCorruption,
  exerciseDatabaseUncertainty, exerciseRawInitGuard, modeChangeAfterSettings });
