'use strict';

const { SPEC, INCLUDED_TABLES, getSourceProjectDescriptors } = require('../../../lib/sensor-authority-dla/source-spec');
const { decodeRow, encodeCell } = require('../../../lib/sensor-authority-dla/codec');
const { canonicalJson } = require('./contracts');
const { parseStrict } = require('./core-artifacts');

function validateRow(cells, descriptor) {
  const row = decodeRow(cells, descriptor.projectedColumns);
  const indices = Object.fromEntries(descriptor.projectedColumns.map((col, index) => [col.name, index]));
  for (const col of descriptor.projectedColumns) if (row[col.name] === null && col.notnull) throw new Error('NULL in required typed source column');
  for (const col of descriptor.pkColumns) if (row[col] === null) throw new Error('Unsupported NULL primary key in restored source');
  return { key: canonicalJson(descriptor.pkColumns.map(col => cells[indices[col]])), indices };
}

function keyForChange(key, descriptor) {
  if (!key || Object.keys(key).length !== descriptor.pkColumns.length) throw new Error('Incomplete or extra changed primary key');
  return canonicalJson(descriptor.pkColumns.map(column => {
    const value = key[column];
    const type = descriptor.projectedColumns.find(col => col.name === column).type;
    if (typeof value !== 'string') throw new Error('Changed key type is unsupported');
    return encodeCell(type === 'INTEGER' ? BigInt(value) : value, type);
  }));
}

function compareCells(a, b) {
  if (a[0] === 'N' || b[0] === 'N') return a[0] === b[0] ? 0 : a[0] === 'N' ? -1 : 1;
  if (a[0] !== b[0]) throw new Error('Different storage classes in typed ordering');
  if (a[0] === 'I') return BigInt(a[1]) < BigInt(b[1]) ? -1 : BigInt(a[1]) > BigInt(b[1]) ? 1 : 0;
  if (a[0] === 'R') {
    const av = Buffer.from(a[1], 'hex').readDoubleBE(), bv = Buffer.from(b[1], 'hex').readDoubleBE();
    return av < bv ? -1 : av > bv ? 1 : 0;
  }
  return Buffer.compare(Buffer.from(a[1], 'base64'), Buffer.from(b[1], 'base64'));
}

function foldTables({ artifacts, transactions }) {
  const descriptors = getSourceProjectDescriptors();
  const maps = new Map();
  const seed = new Map();
  for (const object of artifacts.manifest.seed_tables) {
    if (!INCLUDED_TABLES.includes(object.table) || seed.has(object.table)) throw new Error('Unknown or duplicate seed table');
    seed.set(object.table, object);
  }
  if (seed.size !== INCLUDED_TABLES.length) throw new Error('All 41 seed table inventories are required');
  for (const table of INCLUDED_TABLES) {
    const bytes = artifacts.get('app', seed.get(table).path);
    if (bytes.length && bytes.at(-1) !== 10) throw new Error('Torn typed seed table');
    const map = new Map();
    const lines = bytes.length ? new TextDecoder('utf-8', { fatal: true }).decode(bytes).slice(0, -1).split('\n') : [];
    for (const line of lines) {
      if (!line) throw new Error('Blank line in typed seed table');
      const cells = parseStrict(Buffer.from(line));
      const { key } = validateRow(cells, descriptors[table]);
      if (map.has(key)) throw new Error('Duplicate seed primary key');
      map.set(key, cells);
    }
    maps.set(table, map);
  }
  for (const tx of transactions) {
    if (!Array.isArray(tx.changes) || !Array.isArray(tx.droppedTouches)) throw new Error('Invalid transaction projection');
    if (tx.droppedTouches.some(table => SPEC.tables[table]?.action !== 'drop')) throw new Error('Unknown dropped table touch');
    const changedKeys = new Set();
    for (const change of tx.changes) {
      const descriptor = descriptors[change.table];
      if (!descriptor || !INCLUDED_TABLES.includes(change.table)) throw new Error('Unknown or dropped table in transaction');
      const key = keyForChange(change.key, descriptor);
      const identity = `${change.table}:${key}`;
      if (changedKeys.has(identity)) throw new Error('Duplicate transaction-final identity');
      changedKeys.add(identity);
      const map = maps.get(change.table);
      if (change.cells === null) {
        if (!map.delete(key)) throw new Error('Tombstone has no predecessor identity');
      } else {
        if (validateRow(change.cells, descriptor).key !== key) throw new Error('Changed PK differs from typed row PK');
        map.set(key, change.cells);
      }
    }
  }
  const result = new Map();
  for (const table of INCLUDED_TABLES) {
    const descriptor = descriptors[table];
    const indices = Object.fromEntries(descriptor.projectedColumns.map((col, index) => [col.name, index]));
    const order = SPEC.tables[table].orderBy.split(',').map(clause => {
      const [raw, direction = 'ASC'] = clause.trim().split(/\s+/);
      const column = raw === 'rowid' ? descriptor.sourceRowidColumn : raw;
      if (!Object.hasOwn(indices, column)) throw new Error('Unsupported typed source ordering');
      return { index: indices[column], sign: direction === 'DESC' ? -1 : 1 };
    });
    const rows = [...maps.get(table).values()].sort((a, b) => {
      for (const clause of order) { const delta = compareCells(a[clause.index], b[clause.index]); if (delta) return clause.sign * delta; }
      return 0;
    });
    result.set(table, Buffer.from(rows.length ? rows.map(row => JSON.stringify(row)).join('\n') + '\n' : ''));
  }
  return result;
}

module.exports = { foldTables, validateRow, keyForChange, compareCells };
