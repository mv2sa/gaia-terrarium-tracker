'use strict';

const fs = require('fs');
const crypto = require('crypto');

const EXERCISED_TABLES = Object.freeze([
  'sensor_events',
  'sensor_logical_series',
  'sensor_logical_purpose_requests',
  'sensor_logical_purpose_events',
  'sensor_logical_rename_requests',
  'sensor_logical_name_events',
  'sensor_logical_name_reservations'
]);

const PK_COLUMNS = Object.freeze({
  sensor_events: Object.freeze(['producer_id', 'generation_id', 'sequence']),
  sensor_logical_series: Object.freeze(['series_id']),
  sensor_logical_purpose_requests: Object.freeze(['operation_id']),
  sensor_logical_purpose_events: Object.freeze(['event_id']),
  sensor_logical_rename_requests: Object.freeze(['operation_id']),
  sensor_logical_name_events: Object.freeze(['event_id']),
  sensor_logical_name_reservations: Object.freeze(['terrarium_id', 'name'])
});

const ALLOWED_OPERATIONS = Object.freeze(['insert', 'update', 'delete']);
const ALLOWED_FILE_CATEGORIES = Object.freeze(['care', 'observations', 'profile', 'continuity', 'media']);

const MAX_WITNESS_BYTES = 10 * 1024 * 1024;
const MAX_CHANGES = 50000;
const MAX_FILES = 1000;
const MAX_MEDIA = 1000;
const MAX_KEY_BYTES = 1024;

function canonicalJson(obj) {
  if (obj === null || typeof obj !== 'object') {
    if (typeof obj === 'bigint') {
      return JSON.stringify(obj.toString());
    }
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map(canonicalJson).join(',') + ']';
  }
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

function computeWitnessDigest(witness) {
  if (!witness || typeof witness !== 'object') {
    throw new TypeError('Witness must be a non-null object');
  }
  const { digest: _ignored, ...rest } = witness;
  const canonicalStr = canonicalJson(rest);
  return crypto.createHash('sha256').update(canonicalStr, 'utf8').digest('hex');
}

function computeSchemaDigest(db) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('Valid database handle required');
  }
  // All main-schema objects must be included, even with prefix _bw_. Only ignore sqlite internal objects.
  const tables = db.prepare(
    "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger', 'view') AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type, name"
  ).all();
  return crypto.createHash('sha256').update(canonicalJson(tables), 'utf8').digest('hex');
}

function computeFilterDigest() {
  const filterPath = require.resolve('../../../lib/backup-export-line-filter');
  const filterBytes = fs.readFileSync(filterPath);
  return crypto.createHash('sha256').update(filterBytes).digest('hex');
}

function computeSourceIdentity(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return null;
  }
  const stat = fs.statSync(filePath, { bigint: true });
  return {
    ino: stat.ino.toString(),
    size: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString()
  };
}

function computeDbIdentity(dbPath, db) {
  const fileId = dbPath && fs.existsSync(dbPath) ? computeSourceIdentity(dbPath) : null;
  const userVersion = db && typeof db.pragma === 'function'
    ? db.pragma('user_version', { simple: true })
    : null;
  const schemaDigest = db ? computeSchemaDigest(db) : null;
  return {
    file: fileId,
    userVersion,
    schemaDigest
  };
}

function installObserverTriggers(db) {
  if (!db || typeof db.exec !== 'function') {
    throw new TypeError('Database handle required to install observer triggers');
  }

  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS _bw_observer_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      operation TEXT NOT NULL,
      key_json TEXT NOT NULL
    );
  `);

  for (const table of EXERCISED_TABLES) {
    const pkCols = PK_COLUMNS[table];
    if (!pkCols) {
      throw new Error(`Missing PK columns for table: ${table}`);
    }

    const insKeyPairs = pkCols.map(col => {
      if (col === 'sequence') {
        return `'${col}', CAST(NEW.${col} AS TEXT)`;
      }
      return `'${col}', NEW.${col}`;
    }).join(', ');

    const updKeyPairs = pkCols.map(col => {
      if (col === 'sequence') {
        return `'${col}', CAST(NEW.${col} AS TEXT)`;
      }
      return `'${col}', NEW.${col}`;
    }).join(', ');

    const delKeyPairs = pkCols.map(col => {
      if (col === 'sequence') {
        return `'${col}', CAST(OLD.${col} AS TEXT)`;
      }
      return `'${col}', OLD.${col}`;
    }).join(', ');

    db.exec(`
      CREATE TEMP TRIGGER IF NOT EXISTS _bw_trg_${table}_ins
      AFTER INSERT ON ${table}
      BEGIN
        INSERT INTO _bw_observer_log (table_name, operation, key_json)
        VALUES ('${table}', 'insert', json_object(${insKeyPairs}));
      END;

      CREATE TEMP TRIGGER IF NOT EXISTS _bw_trg_${table}_upd
      AFTER UPDATE ON ${table}
      BEGIN
        INSERT INTO _bw_observer_log (table_name, operation, key_json)
        VALUES ('${table}', 'update', json_object(${updKeyPairs}));
      END;

      CREATE TEMP TRIGGER IF NOT EXISTS _bw_trg_${table}_del
      AFTER DELETE ON ${table}
      BEGIN
        INSERT INTO _bw_observer_log (table_name, operation, key_json)
        VALUES ('${table}', 'delete', json_object(${delKeyPairs}));
      END;
    `);
  }
}

function drainObserverLog(db, { retain = false } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('Database handle required to drain observer log');
  }

  const rows = db.prepare(
    'SELECT seq, table_name, operation, key_json FROM _bw_observer_log ORDER BY seq'
  ).all();

  if (rows.length === 0) {
    return [];
  }

  if (!retain) {
    const maxSeq = rows[rows.length - 1].seq;
    db.prepare('DELETE FROM _bw_observer_log WHERE seq <= ?').run(maxSeq);
  }

  // Coalesce multiple modifications for the same row within this cut into NET row semantics
  const order = [];
  const entriesByKey = new Map();

  for (const row of rows) {
    const parsedKey = JSON.parse(row.key_json);
    const keyFingerprint = row.table_name + '::' + canonicalJson(parsedKey);

    if (!entriesByKey.has(keyFingerprint)) {
      const entry = {
        table: row.table_name,
        operation: row.operation,
        key: parsedKey
      };
      entriesByKey.set(keyFingerprint, entry);
      order.push(keyFingerprint);
    } else {
      const existing = entriesByKey.get(keyFingerprint);
      const prevOp = existing.operation;
      const nextOp = row.operation;

      if (prevOp === 'insert') {
        if (nextOp === 'update') {
          // Row was inserted then updated in this cut -> net is insert
          existing.operation = 'insert';
        } else if (nextOp === 'delete') {
          // Row was inserted then deleted in this cut -> net NO-OP
          existing.operation = 'noop';
        }
      } else if (prevOp === 'update') {
        if (nextOp === 'update') {
          existing.operation = 'update';
        } else if (nextOp === 'delete') {
          existing.operation = 'delete';
        }
      } else if (prevOp === 'delete') {
        if (nextOp === 'insert') {
          // Re-inserted -> net update
          existing.operation = 'update';
        }
      } else if (prevOp === 'noop') {
        if (nextOp === 'insert') {
          existing.operation = 'insert';
        }
      }
    }
  }

  const netChanges = [];
  for (const keyFingerprint of order) {
    const entry = entriesByKey.get(keyFingerprint);
    if (entry.operation !== 'noop') {
      netChanges.push(entry);
    }
  }

  return netChanges;
}

function createWitness({
  incarnation,
  schemaDigest,
  specDigest,
  filterDigest,
  cut,
  changes = [],
  files = [],
  media = []
}) {
  if (!incarnation || typeof incarnation !== 'string') {
    throw new Error('Witness requires a non-empty incarnation string');
  }
  if (!schemaDigest || typeof schemaDigest !== 'string') {
    throw new Error('Witness requires schemaDigest');
  }
  if (!specDigest || typeof specDigest !== 'string') {
    throw new Error('Witness requires specDigest');
  }
  if (!filterDigest || typeof filterDigest !== 'string') {
    throw new Error('Witness requires filterDigest');
  }
  if (!cut || typeof cut.ordinal !== 'number' || typeof cut.parentOrdinal !== 'number') {
    throw new Error('Witness requires cut with ordinal and parentOrdinal numbers');
  }

  const witness = {
    version: 1,
    incarnation,
    schemaDigest,
    specDigest,
    filterDigest,
    cut: {
      ordinal: cut.ordinal,
      parentOrdinal: cut.parentOrdinal
    },
    changes,
    files,
    media
  };

  witness.digest = computeWitnessDigest(witness);
  return witness;
}

module.exports = {
  EXERCISED_TABLES,
  PK_COLUMNS,
  ALLOWED_OPERATIONS,
  ALLOWED_FILE_CATEGORIES,
  MAX_WITNESS_BYTES,
  MAX_CHANGES,
  MAX_FILES,
  MAX_MEDIA,
  MAX_KEY_BYTES,
  canonicalJson,
  computeWitnessDigest,
  computeSchemaDigest,
  computeFilterDigest,
  computeSourceIdentity,
  computeDbIdentity,
  installObserverTriggers,
  drainObserverLog,
  createWitness
};
