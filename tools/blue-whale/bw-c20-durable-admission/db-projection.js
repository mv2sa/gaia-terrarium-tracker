'use strict';

const crypto = require('crypto');
const { encodeCell } = require('../../../lib/sensor-authority-dla/codec');

function canonicalJson(obj) {
  if (obj === null || typeof obj !== 'object') {
    if (typeof obj === 'bigint') {
      return JSON.stringify(obj.toString(10));
    }
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map(item => canonicalJson(item)).join(',') + ']';
  }
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

function computeSchemaDigest(db) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('Valid database handle required to compute schema digest');
  }
  const objects = db.prepare(
    "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger', 'view') AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type, name"
  ).all();
  return crypto.createHash('sha256').update(canonicalJson(objects), 'utf8').digest('hex');
}

function projectTouchedChanges(db, touches, descriptors) {
  const droppedTouchesSet = new Set();
  const touchedIncluded = new Map();

  for (const touch of touches) {
    if (touch.is_dropped) {
      droppedTouchesSet.add(touch.table_name);
      continue;
    }

    let tableMap = touchedIncluded.get(touch.table_name);
    if (!tableMap) {
      tableMap = new Map();
      touchedIncluded.set(touch.table_name, tableMap);
    }

    if (touch.old_key_json && touch.new_key_json) {
      // UPDATE
      const oldKey = JSON.parse(touch.old_key_json);
      const newKey = JSON.parse(touch.new_key_json);
      const oldKeyStr = canonicalJson(oldKey);
      const newKeyStr = canonicalJson(newKey);

      if (oldKeyStr !== newKeyStr) {
        // PK changed: record OLD identity for tombstone check, and NEW identity for postimage
        if (!tableMap.has(oldKeyStr)) {
          tableMap.set(oldKeyStr, { key: oldKey, firstOp: 'delete' });
        }
        tableMap.get(oldKeyStr).removed = true;
        if (!tableMap.has(newKeyStr)) {
          tableMap.set(newKeyStr, { key: newKey, firstOp: 'insert' });
        }
      } else {
        if (!tableMap.has(newKeyStr)) {
          tableMap.set(newKeyStr, { key: newKey, firstOp: 'update' });
        }
      }
    } else if (touch.new_key_json) {
      // INSERT
      const newKey = JSON.parse(touch.new_key_json);
      const newKeyStr = canonicalJson(newKey);
      if (!tableMap.has(newKeyStr)) {
        tableMap.set(newKeyStr, { key: newKey, firstOp: 'insert' });
      }
    } else if (touch.old_key_json) {
      // DELETE
      const oldKey = JSON.parse(touch.old_key_json);
      const oldKeyStr = canonicalJson(oldKey);
      if (!tableMap.has(oldKeyStr)) {
        tableMap.set(oldKeyStr, { key: oldKey, firstOp: 'delete' });
      }
      tableMap.get(oldKeyStr).removed = true;
    }
  }

  // Point lookups for final postimages
  const changes = [];

  for (const [tableName, tableMap] of touchedIncluded.entries()) {
    const descriptor = descriptors[tableName];
    if (!descriptor) {
      throw new Error(`No DLA descriptor found for table: ${tableName}`);
    }

    const pkCols = descriptor.pkColumns;
    const whereClause = pkCols.map(c => `${c} = ?`).join(' AND ');
    const selectParts = descriptor.projectedColumns.map(col => {
      if (col.name === descriptor.sourceRowidColumn) {
        return `typeof(rowid) AS __typeof_${col.name}, rowid AS ${col.name}`;
      }
      if (col.type === 'TEXT') {
        return `typeof(${col.name}) AS __typeof_${col.name}, CAST(${col.name} AS BLOB) AS ${col.name}`;
      }
      return `typeof(${col.name}) AS __typeof_${col.name}, ${col.name}`;
    });

    const pointSelectSql = `SELECT ${selectParts.join(', ')} FROM ${tableName} WHERE ${whereClause}`;
    const pointStmt = db.prepare(pointSelectSql).safeIntegers(true);

    for (const { key, firstOp, removed } of tableMap.values()) {
      for (const column of pkCols) {
        const value = key[column];
        const type = descriptor.projectedColumns.find(col => col.name === column)?.type;
        if (value === null || typeof value !== 'string' || (type === 'INTEGER' &&
            (!/^-?(0|[1-9]\d*)$/.test(value) || value === '-0' || BigInt(value) < -(1n << 63n) || BigInt(value) >= (1n << 63n)))) {
          throw new Error(`Unsupported observed primary key ${tableName}.${column}`);
        }
      }
      const params = pkCols.map(c => key[c]);
      const rawRow = pointStmt.get(...params);

      if (!rawRow) {
        if (firstOp === 'insert' && removed) {
          // Inserted and deleted within the same transaction: net no-op
          continue;
        }
        if (firstOp === 'insert') throw new Error('Inserted identity has no transaction-final source row');
        // Pre-existing row deleted: tombstone
        changes.push({
          table: tableName,
          key,
          cells: null
        });
      } else {
        // Positive projection: validate storage classes and encode cells
        const cleanRow = {};
        for (const col of descriptor.projectedColumns) {
          const storageClass = rawRow[`__typeof_${col.name}`];
          const val = rawRow[col.name];

          if (storageClass === 'null') {
            if (col.notnull) {
              throw new Error(`Non-nullable column ${col.name} in table ${tableName} was null`);
            }
            cleanRow[col.name] = null;
          } else {
            const normType = col.type.toUpperCase();
            if (normType === 'TEXT' && storageClass !== 'text') {
              throw new Error(`Storage class mismatch for ${col.name} in ${tableName}: expected text, got ${storageClass}`);
            }
            if (normType === 'INTEGER' && storageClass !== 'integer') {
              throw new Error(`Storage class mismatch for ${col.name} in ${tableName}: expected integer, got ${storageClass}`);
            }
            if (normType === 'REAL' && storageClass !== 'real') {
              throw new Error(`Storage class mismatch for ${col.name} in ${tableName}: expected real, got ${storageClass}`);
            }
            if (normType === 'BLOB' && storageClass !== 'blob') {
              throw new Error(`Storage class mismatch for ${col.name} in ${tableName}: expected blob, got ${storageClass}`);
            }
            cleanRow[col.name] = val;
          }
        }

        const cells = descriptor.projectedColumns.map(col => encodeCell(cleanRow[col.name], col.type));
        changes.push({
          table: tableName,
          key,
          cells
        });
      }
    }
  }

  // Sort changes deterministically by table, then canonical JSON of key
  changes.sort((a, b) => {
    const tCmp = a.table.localeCompare(b.table);
    if (tCmp !== 0) return tCmp;
    return canonicalJson(a.key).localeCompare(canonicalJson(b.key));
  });

  return {
    changes,
    droppedTouches: [...droppedTouchesSet].sort()
  };
}

module.exports = {
  canonicalJson,
  computeSchemaDigest,
  projectTouchedChanges
};
