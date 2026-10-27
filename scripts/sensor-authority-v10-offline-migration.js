'use strict';

// Explicit offline recovery only: never imported by current schema or store modules.
const { validateV9 } = require('../lib/sensor-authority-schema-v9');
const { createV10Objects, validateV10, tableEvidence } = require('../lib/sensor-authority-schema-v10');
const { rowsEvidence } = require('../lib/sqlite-typed-evidence');
const path = require('path');
const { authorityError, DB_MODE, DIR_MODE } = require('../lib/sensor-authority-config');
const { inspectPath, exactMode, applySidecarModes } = require('../lib/sensor-authority-store-v10');
const SAFE = Number.MAX_SAFE_INTEGER;

function seriesV9Evidence(db) {
  const statement = db.prepare('SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms FROM sensor_logical_series ORDER BY rowid').safeIntegers(true);
  return rowsEvidence(statement.iterate());
}

function snapshotV9Rows(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
  const values = new Map();
  for (const name of names) {
    if (name === 'sensor_logical_series') {
      values.set(name, seriesV9Evidence(db));
    } else {
      values.set(name, tableEvidence(db, name));
    }
  }
  return values;
}

function assertV9RowsUnchanged(db, before, reject) {
  for (const [name, expected] of before) {
    const actual = name === 'sensor_logical_series' ? seriesV9Evidence(db) : tableEvidence(db, name);
    if (actual.count !== expected.count || actual.root !== expected.root) {
      reject(`V9 table changed during V10 migration: ${name}.`);
    }
  }
}

function migrateV9ToV10(db, reject = message => { throw new Error(message); }, step = () => {}, options = {}) {
  validateV9(db, reject);
  const prior = {
    foreign_keys: db.pragma('foreign_keys', { simple: true }),
    legacy: db.pragma('legacy_alter_table', { simple: true }),
    synchronous: db.pragma('synchronous', { simple: true })
  };
  db.pragma('foreign_keys=OFF');
  db.pragma('legacy_alter_table=ON');
  db.pragma('synchronous=FULL');
  try {
    /* istanbul ignore next -- better-sqlite3 pragma writes always take effect */
    if (db.pragma('foreign_keys', { simple: true }) !== 0 || db.pragma('synchronous', { simple: true }) !== 2) {
      reject('V10 migration pragmas did not take effect.');
    }
    db.exec('BEGIN IMMEDIATE');
    step('v10-locked', db);
    validateV9(db, reject);
    if (db.prepare("SELECT 1 FROM sensor_logical_series WHERE status='staged' LIMIT 1").get()) {
      reject('V10 migration refuses staged logical series.');
    }
    if (db.prepare("SELECT 1 FROM sensor_assignment_operations WHERE phase IN ('requested','published','acknowledged','switched') LIMIT 1").get()) {
      reject('V10 migration refuses unresolved assignment operations.');
    }
    if (db.prepare("SELECT 1 FROM sensor_generations WHERE state='staged' AND purpose='capture' LIMIT 1").get()) {
      reject('V10 migration refuses staged capture generations.');
    }
    const hasCoordinator = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_writer_coordinator'").get();
    /* istanbul ignore else -- sensor_writer_coordinator table is part of standard schema */
    if (hasCoordinator) {
      if (db.prepare("SELECT 1 FROM sensor_writer_coordinator LIMIT 1").get()) {
        reject('V10 migration refuses existing writer coordinator.');
      }
    }
    /* istanbul ignore next -- validateV9 already enforces integrity_check and foreign_key_check */
    if (db.pragma('integrity_check')[0].integrity_check !== 'ok' || db.pragma('foreign_key_check').length) {
      reject('V9 health check failed.');
    }
    if (typeof options.expectedPreflightCheck === 'function') options.expectedPreflightCheck(db);
    const before = snapshotV9Rows(db);

    db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
    db.exec(`ALTER TABLE sensor_logical_series ADD COLUMN purpose_version INTEGER NOT NULL DEFAULT 1 CHECK(typeof(purpose_version)='integer' AND purpose_version BETWEEN 1 AND ${SAFE})`);
    step('v10-series-altered', db);

    createV10Objects(db);
    step('v10-objects-created', db);

    const nonOneCount = db.prepare('SELECT COUNT(*) count FROM sensor_logical_series WHERE purpose_version <> 1').get().count;
    /* istanbul ignore next -- ALTER TABLE ADD COLUMN DEFAULT 1 guarantees purpose_version=1 */
    if (nonOneCount !== 0) reject('V10 migration seeded invalid purpose_version.');
    assertV9RowsUnchanged(db, before, reject);
    step('v10-purpose-seeded', db);

    db.pragma('user_version=10');
    step('v10-version-set', db);

    validateV10(db, reject);
    step('v10-before-commit', db);

    db.exec('COMMIT');
    step('v10-after-commit', db);
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.pragma(`legacy_alter_table=${prior.legacy ? 'ON' : 'OFF'}`);
    db.pragma(`foreign_keys=${prior.foreign_keys ? 'ON' : 'OFF'}`);
    db.pragma(`synchronous=${prior.synchronous}`);
  }
}

function migrateSensorAuthorityStoreV9ToV10({ dbPath, Database, fs, schemaMigrationStep = () => {}, expectedPreflightCheck }) {
  const fail = message => { throw authorityError('SENSOR_AUTHORITY_SCHEMA_INVALID', message); };
  if (!dbPath || !Database || !fs) fail('V10 store dependencies are required.');
  inspectPath(dbPath, fs);
  let db;
  try {
    db = new Database(dbPath, { fileMustExist: true });
    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys=ON');
    exactMode(path.dirname(dbPath), DIR_MODE, fs);
    exactMode(dbPath, DB_MODE, fs);
    db.pragma('journal_mode=WAL');
    db.pragma('synchronous=FULL');
    migrateV9ToV10(db, fail, schemaMigrationStep, { expectedPreflightCheck });
    validateV10(db, fail);
    db.pragma('foreign_keys=ON');
    db.pragma('busy_timeout = 5000');
    applySidecarModes(dbPath, fs);
    return db;
  } catch (error) {
    if (db) db.close();
    throw error;
  }
}

module.exports = { migrateV9ToV10, migrateSensorAuthorityStoreV9ToV10, snapshotV9Rows, assertV9RowsUnchanged, seriesV9Evidence };
