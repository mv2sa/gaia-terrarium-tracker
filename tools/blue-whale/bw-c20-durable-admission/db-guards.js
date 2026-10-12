'use strict';

const {
  SPEC
} = require('../../../lib/sensor-authority-dla/source-spec');

const MIGRATION_TABLES = Object.freeze(
  Object.keys(SPEC.tables).filter(t => t.startsWith('sensor_migration_'))
);

function stripSqlComments(sql) {
  if (typeof sql !== 'string') return '';
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--.*$/gm, ' ')
    .trim();
}

function assertNoForbiddenCommands(sql, inActiveTransact = false) {
  const clean = stripSqlComments(sql);
  if (/\b(?:INSERT\s+OR\s+REPLACE|REPLACE\s+INTO|UPDATE\s+OR\s+REPLACE)\b/i.test(clean)) {
    const err = new Error('REPLACE is forbidden in supported writer contract: ambiguous delete/insert semantics');
    err.code = 'REPLACE_FORBIDDEN';
    throw err;
  }
  // Allow SAVEPOINT, RELEASE, and ROLLBACK TO; forbid direct COMMIT, BEGIN, or raw ROLLBACK inside active callback
  if (inActiveTransact) {
    const hasBegin = /\bBEGIN\b/i.test(clean);
    const hasCommit = /\b(?:COMMIT|END\s+TRANSACTION)\b/i.test(clean);
    const hasRawRollback = /\bROLLBACK\b/i.test(clean) && !/\bROLLBACK\s+TO\b/i.test(clean);
    if (hasBegin || hasCommit || hasRawRollback) {
      const err = new Error('Direct transaction control commands (COMMIT/ROLLBACK/BEGIN) are forbidden within transact callback');
      err.code = 'DIRECT_TRANSACTION_CONTROL_FORBIDDEN';
      throw err;
    }
  }
}

function checkExperimentResidue(db) {
  const residue = db.prepare(
    "SELECT name, type FROM sqlite_master WHERE (name LIKE '_bw_%' OR tbl_name LIKE '_bw_%') AND name NOT LIKE 'sqlite_%'"
  ).all();
  if (residue.length > 0) {
    const err = new Error(`Pre-existing experiment residue detected (${residue.length} objects): refused to reseed or overwrite`);
    err.code = 'EXPERIMENT_RESIDUE_EXISTS';
    throw err;
  }
}

function installRecorderTables(db) {
  db.exec(`
    CREATE TABLE _bw_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE _bw_journal (
      sequence INTEGER PRIMARY KEY,
      transaction_id TEXT NOT NULL UNIQUE,
      writer_id TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      parent_digest TEXT NOT NULL,
      digest TEXT NOT NULL,
      transaction_json TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    );

    CREATE TABLE _bw_tx_touches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      op TEXT NOT NULL,
      is_dropped INTEGER NOT NULL,
      old_key_json TEXT,
      new_key_json TEXT
    );
  `);
}

function installAllGuards(db) {
  // 1. Guard experiment tables from ordinary/direct DML
  const expTables = ['_bw_journal', '_bw_meta', '_bw_tx_touches'];
  for (const t of expTables) {
    db.exec(`
      CREATE TRIGGER _bw_guard_${t}_ins
      BEFORE INSERT ON ${t}
      BEGIN
        SELECT CASE WHEN _bw_check_write('${t}', 'insert') = 0
          THEN RAISE(ABORT, 'protected experiment table: unauthorized direct mutation forbidden')
        END;
      END;

      CREATE TRIGGER _bw_guard_${t}_upd
      BEFORE UPDATE ON ${t}
      BEGIN
        SELECT CASE WHEN _bw_check_write('${t}', 'update') = 0
          THEN RAISE(ABORT, 'protected experiment table: unauthorized direct mutation forbidden')
        END;
      END;

      CREATE TRIGGER _bw_guard_${t}_del
      BEFORE DELETE ON ${t}
      BEGIN
        SELECT CASE WHEN _bw_check_write('${t}', 'delete') = 0
          THEN RAISE(ABORT, 'protected experiment table: unauthorized direct mutation forbidden')
        END;
      END;
    `);
  }

  // 2. Guard all 47 native authority tables
  const allTableNames = Object.keys(SPEC.tables);

  for (const tableName of allTableNames) {
    const tableSpec = SPEC.tables[tableName];

    if (tableName.startsWith('sensor_migration_')) {
      // 7 historical migration tables: blocked by default
      db.exec(`
        CREATE TRIGGER _bw_guard_${tableName}_ins
        BEFORE INSERT ON ${tableName}
        BEGIN
          SELECT RAISE(ABORT, 'historical migration table write blocked: no active V10 writer');
        END;

        CREATE TRIGGER _bw_guard_${tableName}_upd
        BEFORE UPDATE ON ${tableName}
        BEGIN
          SELECT RAISE(ABORT, 'historical migration table write blocked: no active V10 writer');
        END;

        CREATE TRIGGER _bw_guard_${tableName}_del
        BEFORE DELETE ON ${tableName}
        BEGIN
          SELECT RAISE(ABORT, 'historical migration table write blocked: no active V10 writer');
        END;
      `);
      continue;
    }

    if (tableSpec.action === 'drop') {
      // 6 dropped tables: payload-free table-touch markers
      db.exec(`
        CREATE TRIGGER _bw_guard_${tableName}_ins
        BEFORE INSERT ON ${tableName}
        BEGIN
          SELECT CASE WHEN _bw_check_write('${tableName}', 'insert') = 0
            THEN RAISE(ABORT, 'unauthorized write: no active transaction context or unsafe connection')
          END;
        END;

        CREATE TRIGGER _bw_guard_${tableName}_upd
        BEFORE UPDATE ON ${tableName}
        BEGIN
          SELECT CASE WHEN _bw_check_write('${tableName}', 'update') = 0
            THEN RAISE(ABORT, 'unauthorized write: no active transaction context or unsafe connection')
          END;
        END;

        CREATE TRIGGER _bw_guard_${tableName}_del
        BEFORE DELETE ON ${tableName}
        BEGIN
          SELECT CASE WHEN _bw_check_write('${tableName}', 'delete') = 0
            THEN RAISE(ABORT, 'unauthorized write: no active transaction context or unsafe connection')
          END;
        END;

        CREATE TRIGGER _bw_touch_${tableName}_ins
        AFTER INSERT ON ${tableName}
        BEGIN
          INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json)
          VALUES ('${tableName}', 'insert', 1, NULL, NULL);
        END;

        CREATE TRIGGER _bw_touch_${tableName}_upd
        AFTER UPDATE ON ${tableName}
        BEGIN
          INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json)
          VALUES ('${tableName}', 'update', 1, NULL, NULL);
        END;

        CREATE TRIGGER _bw_touch_${tableName}_del
        AFTER DELETE ON ${tableName}
        BEGIN
          INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json)
          VALUES ('${tableName}', 'delete', 1, NULL, NULL);
        END;
      `);
      continue;
    }

    // 34 included active tables: full PK tracking and postimage encoding
    const pkCols = tableSpec.pk;
    const newKeyParts = pkCols.map(col => {
      const colDef = tableSpec.columns[col];
      if (colDef && colDef.source_type === 'INTEGER') {
        return `'${col}', CAST(NEW.${col} AS TEXT)`;
      }
      return `'${col}', NEW.${col}`;
    }).join(', ');

    const oldKeyParts = pkCols.map(col => {
      const colDef = tableSpec.columns[col];
      if (colDef && colDef.source_type === 'INTEGER') {
        return `'${col}', CAST(OLD.${col} AS TEXT)`;
      }
      return `'${col}', OLD.${col}`;
    }).join(', ');

    db.exec(`
      CREATE TRIGGER _bw_guard_${tableName}_ins
      BEFORE INSERT ON ${tableName}
      BEGIN
        SELECT CASE WHEN _bw_check_write('${tableName}', 'insert') = 0
          THEN RAISE(ABORT, 'unauthorized write: no active transaction context or unsafe connection')
        END;
      END;

      CREATE TRIGGER _bw_guard_${tableName}_upd
      BEFORE UPDATE ON ${tableName}
      BEGIN
        SELECT CASE WHEN _bw_check_write('${tableName}', 'update') = 0
          THEN RAISE(ABORT, 'unauthorized write: no active transaction context or unsafe connection')
        END;
      END;

      CREATE TRIGGER _bw_guard_${tableName}_del
      BEFORE DELETE ON ${tableName}
      BEGIN
        SELECT CASE WHEN _bw_check_write('${tableName}', 'delete') = 0
          THEN RAISE(ABORT, 'unauthorized write: no active transaction context or unsafe connection')
        END;
      END;

      CREATE TRIGGER _bw_touch_${tableName}_ins
      AFTER INSERT ON ${tableName}
      BEGIN
        INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json)
        VALUES ('${tableName}', 'insert', 0, NULL, json_object(${newKeyParts}));
      END;

      CREATE TRIGGER _bw_touch_${tableName}_upd
      AFTER UPDATE ON ${tableName}
      BEGIN
        INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json)
        VALUES ('${tableName}', 'update', 0, json_object(${oldKeyParts}), json_object(${newKeyParts}));
      END;

      CREATE TRIGGER _bw_touch_${tableName}_del
      AFTER DELETE ON ${tableName}
      BEGIN
        INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json)
        VALUES ('${tableName}', 'delete', 0, json_object(${oldKeyParts}), NULL);
      END;
    `);
  }
}

module.exports = {
  installRecorderTables,
  installAllGuards,
  checkExperimentResidue,
  assertNoForbiddenCommands,
  stripSqlComments,
  MIGRATION_TABLES
};
