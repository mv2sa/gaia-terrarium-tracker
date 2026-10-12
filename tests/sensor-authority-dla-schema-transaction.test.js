'use strict';

// Real better-sqlite3 coverage for the atomic schema transaction in createDlaSchema.
// The schema test suite proves the exact SQL/objects/identities; this suite proves the
// all-or-nothing contract: one transaction for every owned DDL statement plus the
// application_id/user_version header, savepoint nesting inside a caller transaction,
// no leaked transaction after success or failure, and fail-closed FK handling.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const {
  DLA_APPLICATION_ID,
  DLA_USER_VERSION,
  DLA_TABLE_NAMES,
  DLA_TRIGGER_NAMES,
  DLA_INDEX_NAMES,
  createDlaSchema,
  validateDlaSchema
} = require('../lib/sensor-authority-dla/schema');

const OBJECT_FILTER = "name NOT LIKE 'sqlite@_%' ESCAPE '@'";

function objectNames(db, type) {
  return db.prepare(
    `SELECT name FROM sqlite_master WHERE type = ? AND ${OBJECT_FILTER} ORDER BY name`
  ).all(type).map(row => row.name);
}

function tableNames(db) {
  return objectNames(db, 'table');
}

function failingExec(db, { onCreateTable, message }) {
  const realExec = db.exec.bind(db);
  let createCount = 0;
  db.exec = sql => {
    if (sql.includes('CREATE TABLE')) {
      createCount += 1;
      if (createCount === onCreateTable) throw new Error(message);
    }
    return realExec(sql);
  };
  return realExec;
}

describe('sensor-authority-dla-schema atomic transaction', () => {
  test('rejects a truthy handle without an exec function before opening any transaction', () => {
    expect(() => createDlaSchema({})).toThrow(/Database handle must be provided/);
  });

  test('builds the full schema and identity header in one transaction with no open transaction left', () => {
    const db = new Database(':memory:');
    try {
      createDlaSchema(db);

      expect(db.inTransaction).toBe(false);
      expect(tableNames(db)).toEqual([...DLA_TABLE_NAMES].sort());
      expect(objectNames(db, 'index')).toEqual([...DLA_INDEX_NAMES].sort());
      expect(objectNames(db, 'trigger')).toEqual([...DLA_TRIGGER_NAMES].sort());
      expect(db.pragma('application_id', { simple: true })).toBe(DLA_APPLICATION_ID);
      expect(db.pragma('user_version', { simple: true })).toBe(DLA_USER_VERSION);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(validateDlaSchema(db)).toBe(true);
    } finally {
      db.close();
    }
  });

  test('a mid-DDL failure rolls back every new object and leaves preexisting objects untouched', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE preexisting (id TEXT PRIMARY KEY, note TEXT)');
      db.prepare('INSERT INTO preexisting VALUES (?, ?)').run('keep', 'intact');

      failingExec(db, { onCreateTable: 5, message: 'injected mid-DDL failure' });

      expect(() => createDlaSchema(db)).toThrow(/Failed to create DLA table/);
      expect(db.inTransaction).toBe(false);
      expect(tableNames(db)).toEqual(['preexisting']);
      expect(objectNames(db, 'index')).toEqual([]);
      expect(objectNames(db, 'trigger')).toEqual([]);
      expect(db.pragma('application_id', { simple: true })).toBe(0);
      expect(db.pragma('user_version', { simple: true })).toBe(0);
      expect(db.prepare('SELECT note FROM preexisting WHERE id = ?').get('keep')).toEqual({ note: 'intact' });
    } finally {
      db.close();
    }
  });

  test('a failure while writing the identity header rolls back application_id and user_version too', () => {
    const db = new Database(':memory:');
    try {
      const realPragma = db.pragma.bind(db);
      db.pragma = (source, options) => {
        if (typeof source === 'string' && source.startsWith('user_version =')) {
          throw new Error('injected identity failure');
        }
        return realPragma(source, options);
      };

      expect(() => createDlaSchema(db)).toThrow(/injected identity failure/);
      expect(db.inTransaction).toBe(false);
      expect(tableNames(db)).toEqual([]);
      expect(db.pragma('application_id', { simple: true })).toBe(0);
      expect(db.pragma('user_version', { simple: true })).toBe(0);
    } finally {
      db.close();
    }
  });

  test('nested in a caller transaction uses a savepoint and never commits the caller', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE caller_write (id INTEGER PRIMARY KEY, note TEXT)');
      db.pragma('foreign_keys = ON');
      db.exec('BEGIN IMMEDIATE');
      db.prepare('INSERT INTO caller_write (note) VALUES (?)').run('before-schema');

      createDlaSchema(db);

      expect(db.inTransaction).toBe(true);
      expect(tableNames(db)).toEqual(expect.arrayContaining(['caller_write', 'sensor_producers']));
      expect(db.pragma('application_id', { simple: true })).toBe(DLA_APPLICATION_ID);
      db.prepare('INSERT INTO caller_write (note) VALUES (?)').run('after-schema');
      expect(db.prepare('SELECT COUNT(*) AS count FROM caller_write').get().count).toBe(2);

      db.exec('ROLLBACK');

      expect(db.inTransaction).toBe(false);
      expect(tableNames(db)).toEqual(['caller_write']);
      expect(db.prepare('SELECT COUNT(*) AS count FROM caller_write').get().count).toBe(0);
      expect(db.pragma('application_id', { simple: true })).toBe(0);
      expect(db.pragma('user_version', { simple: true })).toBe(0);
    } finally {
      db.close();
    }
  });

  test('a nested caller that commits keeps the schema and its own writes', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE caller_write (id INTEGER PRIMARY KEY, note TEXT)');
      db.pragma('foreign_keys = ON');
      db.exec('BEGIN');
      db.prepare('INSERT INTO caller_write (note) VALUES (?)').run('kept');

      createDlaSchema(db);
      db.exec('COMMIT');

      expect(db.inTransaction).toBe(false);
      expect(db.pragma('application_id', { simple: true })).toBe(DLA_APPLICATION_ID);
      expect(db.pragma('user_version', { simple: true })).toBe(DLA_USER_VERSION);
      expect(tableNames(db)).toEqual(expect.arrayContaining(['caller_write', 'sensor_producers']));
      expect(db.prepare('SELECT COUNT(*) AS count FROM caller_write').get().count).toBe(1);
    } finally {
      db.close();
    }
  });

  test('a nested failure rolls back only the savepoint and leaves the caller transaction open and usable', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE caller_write (id INTEGER PRIMARY KEY, note TEXT)');
      db.pragma('foreign_keys = ON');
      db.exec('BEGIN IMMEDIATE');
      db.prepare('INSERT INTO caller_write (note) VALUES (?)').run('survives-savepoint');

      failingExec(db, { onCreateTable: 3, message: 'injected nested failure' });

      expect(() => createDlaSchema(db)).toThrow(/Failed to create DLA table/);
      expect(db.inTransaction).toBe(true);
      expect(db.prepare('SELECT COUNT(*) AS count FROM caller_write').get().count).toBe(1);
      expect(tableNames(db)).toEqual(['caller_write']);

      db.exec('ROLLBACK');

      expect(db.inTransaction).toBe(false);
      expect(db.prepare('SELECT COUNT(*) AS count FROM caller_write').get().count).toBe(0);
    } finally {
      db.close();
    }
  });

  test('fails closed when a caller transaction already holds foreign_keys off', () => {
    const db = new Database(':memory:');
    try {
      db.pragma('foreign_keys = OFF');
      expect(db.pragma('foreign_keys', { simple: true })).toBe(0);
      db.exec('BEGIN IMMEDIATE');

      expect(() => createDlaSchema(db))
        .toThrow(/foreign_keys must be enabled before entering a transaction/);
      expect(db.inTransaction).toBe(true);
      expect(tableNames(db)).toEqual([]);
      expect(db.pragma('application_id', { simple: true })).toBe(0);

      db.exec('ROLLBACK');
      expect(db.inTransaction).toBe(false);
    } finally {
      db.close();
    }
  });

  test('a failing target schema never migrates or writes the source authority database', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dla-schema-tx-'));
    const sourcePath = path.join(dir, 'source.sqlite');
    const targetPath = path.join(dir, 'target.sqlite');
    try {
      const source = new Database(sourcePath);
      source.exec('CREATE TABLE authority_marker (id TEXT PRIMARY KEY, note TEXT)');
      source.prepare('INSERT INTO authority_marker VALUES (?, ?)').run('m1', 'source-data');
      source.pragma('application_id = 999');
      source.pragma('user_version = 42');
      source.close();
      const sourceBytesBefore = fs.readFileSync(sourcePath);

      const target = new Database(targetPath);
      try {
        failingExec(target, { onCreateTable: 2, message: 'injected target failure' });
        expect(() => createDlaSchema(target)).toThrow(/Failed to create DLA table/);
        expect(target.inTransaction).toBe(false);
        expect(tableNames(target)).toEqual([]);
      } finally {
        target.close();
      }

      expect(fs.readFileSync(sourcePath)).toEqual(sourceBytesBefore);

      const reopened = new Database(sourcePath, { readonly: true, fileMustExist: true });
      try {
        expect(tableNames(reopened)).toEqual(['authority_marker']);
        expect(reopened.pragma('application_id', { simple: true })).toBe(999);
        expect(reopened.pragma('user_version', { simple: true })).toBe(42);
        expect(reopened.prepare('SELECT note FROM authority_marker WHERE id = ?').get('m1'))
          .toEqual({ note: 'source-data' });
      } finally {
        reopened.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
