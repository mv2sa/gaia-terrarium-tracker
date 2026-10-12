'use strict';

// Independent source reader: shares only the data specification, not exporter SQL or codecs.
const spec = require('../../../lib/sensor-authority-dla/spec.json');

function identifier(name) {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error('Invalid specification identifier');
  return `"${name}"`;
}

function verifySourceSchema(database) {
  const names = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name).sort();
  const expected = Object.keys(spec.tables).sort();
  if (JSON.stringify(names) !== JSON.stringify(expected)) throw new Error('Unknown or missing source table');
  for (const table of expected) {
    const actualColumns = database.prepare(`PRAGMA table_info(${identifier(table)})`).all().map(row => row.name).sort();
    if (JSON.stringify(actualColumns) !== JSON.stringify(Object.keys(spec.tables[table].columns).sort())) {
      throw new Error(`Unknown or missing source column: ${table}`);
    }
  }
}

function encodeExpectedCell(value, storageClass, definition) {
  if (storageClass === 'null') {
    if (definition.notnull) throw new Error('Required source cell is NULL');
    return ['N'];
  }
  const type = (definition.dla_type || definition.source_type).toUpperCase();
  const expectedStorage = { INTEGER: 'integer', REAL: 'real', TEXT: 'text', BLOB: 'blob' }[type];
  if (storageClass !== expectedStorage) throw new Error(`Unexpected source storage class: ${storageClass}`);
  if (type === 'INTEGER') {
    if (typeof value !== 'bigint') throw new Error('Source integer was not read losslessly');
    return ['I', value.toString()];
  }
  if (type === 'REAL') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid source REAL');
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value);
    return ['R', bytes.toString('hex')];
  }
  if (!Buffer.isBuffer(value)) throw new Error('Source byte cell was not read as bytes');
  if (type === 'TEXT') {
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
    return ['T', value.toString('base64')];
  }
  return ['B', value.toString('base64')];
}

function expectedSourceRows(database, tableName) {
  const table = spec.tables[tableName];
  if (!table || table.action !== 'include') throw new Error('Unclassified or excluded source table');
  const columns = [];
  if (table.source_rowid_column) {
    columns.push({ expression: 'rowid', definition: { source_type: 'INTEGER', notnull: true } });
  }
  for (const [name, definition] of Object.entries(table.columns)) {
    if (definition.action === 'drop') continue;
    columns.push({ expression: identifier(name), definition });
  }
  const selects = columns.flatMap(({ expression, definition }, index) => {
    const type = (definition.dla_type || definition.source_type).toUpperCase();
    const value = type === 'TEXT' ? `CAST(${expression} AS BLOB)` : expression;
    return [`typeof(${expression}) AS cell_type_${index}`, `${value} AS cell_value_${index}`];
  });
  const statement = database.prepare(
    `SELECT ${selects.join(', ')} FROM ${identifier(tableName)} ORDER BY ${table.orderBy}`
  ).safeIntegers(true);
  return [...statement.iterate()].map(row => columns.map(({ definition }, index) =>
    encodeExpectedCell(row[`cell_value_${index}`], row[`cell_type_${index}`], definition)
  ));
}

function expectedTableBytes(database, tableName) {
  const rows = expectedSourceRows(database, tableName);
  return Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join(''), 'utf8');
}

module.exports = { encodeExpectedCell, expectedSourceRows, expectedTableBytes, verifySourceSchema };
