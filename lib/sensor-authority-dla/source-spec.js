'use strict';

const crypto = require('crypto');
const specData = require('./spec.json');
const {
  ERROR_CODES,
  createDlaError,
  dlaSpecError
} = require('./errors');
const {
  validateV10
} = require('../sensor-authority-schema-v10');

function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    deepFreeze(obj[key]);
  }
  return obj;
}

const SPEC = deepFreeze(JSON.parse(JSON.stringify(specData)));

function canonicalJson(obj) {
  if (obj === null || typeof obj !== 'object') {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map(canonicalJson).join(',') + ']';
  }
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

const SPEC_DATA_SHA256 = crypto
  .createHash('sha256')
  .update(canonicalJson(SPEC), 'utf8')
  .digest('hex');

function getCanonicalSpecDataSha256() {
  return SPEC_DATA_SHA256;
}

const DIGEST_CLASSES = Object.freeze({
  RECOMPUTABLE_ROOT: 'recomputable_root',
  RECOMPUTABLE_CONTENT: 'recomputable_content',
  OPAQUE_SOURCE: 'opaque_source',
  NONE: 'none'
});

const INCLUDED_TABLES = Object.freeze(
  Object.keys(SPEC.tables).filter(t => SPEC.tables[t].action === 'include')
);

const DROPPED_TABLES = Object.freeze(
  Object.keys(SPEC.tables).filter(t => SPEC.tables[t].action === 'drop')
);

function getTableSpec(tableName) {
  if (typeof tableName !== 'string' || !Object.hasOwn(SPEC.tables, tableName)) {
    throw createDlaError(
      ERROR_CODES.DLA_SOURCE_UNKNOWN_TABLE,
      `Unknown table: ${tableName}`
    );
  }
  return SPEC.tables[tableName];
}

function buildTableDescriptors(tableName, tableSpec) {
  const isIncluded = tableSpec.action === 'include';
  if (!isIncluded) {
    return null;
  }

  const dlaTable = tableSpec.dla_table || tableName;
  const colEntries = Object.entries(tableSpec.columns);
  const includedCols = colEntries.filter(([_, def]) => def.action !== 'drop');

  const sourceSelectParts = [];
  const dlaColNames = [];
  const projectedColumns = [];
  const digestClasses = {};

  if (tableSpec.source_rowid_column) {
    sourceSelectParts.push(`typeof(rowid) AS __typeof_${tableSpec.source_rowid_column}`);
    sourceSelectParts.push(`rowid AS ${tableSpec.source_rowid_column}`);
    dlaColNames.push(tableSpec.source_rowid_column);
    projectedColumns.push({
      name: tableSpec.source_rowid_column,
      type: 'INTEGER',
      action: 'codec',
      digest_class: DIGEST_CLASSES.NONE,
      notnull: true,
      pk: 0
    });
    digestClasses[tableSpec.source_rowid_column] = DIGEST_CLASSES.NONE;
  }

  for (const [colName, def] of includedCols) {
    const colType = def.dla_type || def.source_type;
    sourceSelectParts.push(`typeof(${colName}) AS __typeof_${colName}`);
    if (colType === 'TEXT') {
      sourceSelectParts.push(`CAST(${colName} AS BLOB) AS ${colName}`);
    } else {
      sourceSelectParts.push(colName);
    }
    dlaColNames.push(colName);
    projectedColumns.push({
      name: colName,
      type: colType,
      action: def.action,
      digest_class: def.digest_class,
      notnull: def.notnull,
      pk: def.pk
    });
    digestClasses[colName] = def.digest_class;
  }

  const sourceSelectSql = `SELECT ${sourceSelectParts.join(', ')} FROM ${tableName} ORDER BY ${tableSpec.orderBy}`;
  const placeholders = dlaColNames.map(() => '?').join(', ');
  const dlaInsertSql = `INSERT INTO ${dlaTable} (${dlaColNames.join(', ')}) VALUES (${placeholders})`;

  return Object.freeze({
    tableName,
    dlaTable,
    orderBy: tableSpec.orderBy,
    sourceRowidColumn: tableSpec.source_rowid_column,
    sourceColumns: Object.freeze(includedCols.map(([name]) => name)),
    dlaColumns: Object.freeze(dlaColNames),
    projectedColumns: Object.freeze(projectedColumns),
    pkColumns: Object.freeze([...tableSpec.pk]),
    digestClasses: Object.freeze(digestClasses),
    sourceSelectSql,
    dlaInsertSql
  });
}

function getSourceProjectDescriptors() {
  const descriptors = {};
  for (const tableName of INCLUDED_TABLES) {
    descriptors[tableName] = buildTableDescriptors(tableName, SPEC.tables[tableName]);
  }
  return Object.freeze(descriptors);
}

function* readSourceRows(db, tableDescriptor) {
  if (!db || typeof db.prepare !== 'function') {
    throw dlaSpecError('Database handle must be provided to readSourceRows');
  }
  if (!tableDescriptor || typeof tableDescriptor.sourceSelectSql !== 'string') {
    throw dlaSpecError('Valid tableDescriptor must be provided to readSourceRows');
  }

  const stmt = db.prepare(tableDescriptor.sourceSelectSql).safeIntegers(true);
  for (const rawRow of stmt.iterate()) {
    const cleanRow = {};
    for (const col of tableDescriptor.projectedColumns) {
      const storageClass = rawRow[`__typeof_${col.name}`];
      const val = rawRow[col.name];

      if (storageClass === 'null') {
        if (col.notnull) {
          throw createDlaError(
            ERROR_CODES.DLA_CODEC_INVALID_VALUE,
            `Column ${col.name} cannot be null`
          );
        }
        cleanRow[col.name] = null;
      } else {
        const normType = col.type.toUpperCase();
        if (normType === 'TEXT') {
          if (storageClass !== 'text') {
            throw createDlaError(
              ERROR_CODES.DLA_CODEC_INVALID_TYPE,
              `Storage class mismatch for ${col.name}: expected text, got ${storageClass}`
            );
          }
          cleanRow[col.name] = val;
        } else if (normType === 'INTEGER') {
          if (storageClass !== 'integer') {
            throw createDlaError(
              ERROR_CODES.DLA_CODEC_INVALID_TYPE,
              `Storage class mismatch for ${col.name}: expected integer, got ${storageClass}`
            );
          }
          cleanRow[col.name] = val;
        } else if (normType === 'REAL') {
          if (storageClass !== 'real') {
            throw createDlaError(
              ERROR_CODES.DLA_CODEC_INVALID_TYPE,
              `Storage class mismatch for ${col.name}: expected real, got ${storageClass}`
            );
          }
          cleanRow[col.name] = val;
        } else {
          if (storageClass !== 'blob') {
            throw createDlaError(
              ERROR_CODES.DLA_CODEC_INVALID_TYPE,
              `Storage class mismatch for ${col.name}: expected blob, got ${storageClass}`
            );
          }
          cleanRow[col.name] = val;
        }
      }
    }
    yield cleanRow;
  }
}

function normalizeTypeName(typeStr) {
  const upper = String(typeStr || '').toUpperCase();
  if (upper.includes('INT')) return 'INTEGER';
  if (upper.includes('REAL') || upper.includes('FLOA') || upper.includes('DOUB')) return 'REAL';
  if (upper.includes('BLOB')) return 'BLOB';
  return 'TEXT';
}

function validateSourceInventory(db) {
  if (!db || typeof db.pragma !== 'function') {
    throw dlaSpecError('Database handle must be provided with pragma function.');
  }

  const version = db.pragma('user_version', { simple: true });
  if (version !== 10) {
    throw createDlaError(
      ERROR_CODES.DLA_SPEC_INVALID,
      `Expected V10 source database (user_version 10), found ${version}.`
    );
  }

  const actualTables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map(r => r.name);

  const actualTableSet = new Set(actualTables);
  const specTableSet = new Set(Object.keys(SPEC.tables));

  for (const expectedName of specTableSet) {
    if (!actualTableSet.has(expectedName)) {
      throw createDlaError(
        ERROR_CODES.DLA_SOURCE_MISSING_TABLE,
        `Source database is missing expected table: ${expectedName}`
      );
    }
  }

  for (const actualName of actualTables) {
    if (!specTableSet.has(actualName)) {
      throw createDlaError(
        ERROR_CODES.DLA_SOURCE_UNKNOWN_TABLE,
        `Source database contains unclassified table: ${actualName}`
      );
    }
  }

  for (const tableName of actualTables) {
    const tableSpec = SPEC.tables[tableName];
    const actualCols = db.prepare(`PRAGMA table_info(${tableName})`).all();
    const actualColMap = new Map(actualCols.map(c => [c.name, c]));
    const specColNames = Object.keys(tableSpec.columns);

    for (const actualCol of actualCols) {
      if (!Object.hasOwn(tableSpec.columns, actualCol.name)) {
        throw createDlaError(
          ERROR_CODES.DLA_SOURCE_UNKNOWN_COLUMN,
          `Source table ${tableName} contains unclassified column: ${actualCol.name}`
        );
      }
    }

    for (const specColName of specColNames) {
      const actualCol = actualColMap.get(specColName);
      if (!actualCol) {
        throw createDlaError(
          ERROR_CODES.DLA_SOURCE_MISSING_COLUMN,
          `Source table ${tableName} missing expected column: ${specColName}`
        );
      }
      const expectedDef = tableSpec.columns[specColName];
      const actualType = normalizeTypeName(actualCol.type);
      if (actualType !== expectedDef.source_type) {
        throw createDlaError(
          ERROR_CODES.DLA_SPEC_INVALID,
          `Type mismatch for ${tableName}.${specColName}: expected ${expectedDef.source_type}, got ${actualType}`
        );
      }
    }
  }

  validateV10(db, msg => {
    throw createDlaError(ERROR_CODES.DLA_SPEC_INVALID, msg);
  });

  return true;
}

module.exports = {
  SPEC,
  SPEC_DATA_SHA256,
  canonicalJson,
  getCanonicalSpecDataSha256,
  DIGEST_CLASSES,
  INCLUDED_TABLES,
  DROPPED_TABLES,
  getTableSpec,
  buildTableDescriptors,
  getSourceProjectDescriptors,
  readSourceRows,
  validateSourceInventory,
  normalizeTypeName
};
