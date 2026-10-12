'use strict';

const crypto = require('crypto');
const { rowsEvidence, typedSqliteValue, updateFramedHash, updateTypedRow } = require('../lib/sqlite-typed-evidence');
const { logicalSeriesSeedWithinBounds } = require('../lib/sensor-logical-series-canonical');

test('typed SQLite evidence distinguishes every storage class and preserves 64-bit integers', () => {
  const values = [null, undefined, 9007199254740993n, 1.5, -0, '1.5', Buffer.from('1.5')];
  const encodings = values.map(value => typedSqliteValue(value));
  expect(encodings.map(([marker]) => marker)).toEqual(['N', 'N', 'I', 'R', 'R', 'T', 'B']);
  expect(encodings[2][1]).toBe('9007199254740993');
  expect(encodings[3][1]).not.toEqual(encodings[4][1]);
  expect(new Set(values.slice(2).map(value => rowsEvidence([{ value }]).root)).size).toBe(5);
});

test('framing and sorted keys make row evidence deterministic and unambiguous', () => {
  expect(rowsEvidence([{ b: 'c', a: 'bc' }])).toEqual(rowsEvidence([{ a: 'bc', b: 'c' }]));
  expect(rowsEvidence([{ a: 'b', c: '' }]).root).not.toBe(rowsEvidence([{ a: '', c: 'b' }]).root);
  expect(rowsEvidence([])).toEqual({ count: 0, root: crypto.createHash('sha256').digest('hex') });
});

test('typed evidence fails closed for values outside the SQLite adapter contract', () => {
  expect(() => typedSqliteValue(true)).toThrow('Unsupported SQLite value');
});

test('low-level hash helpers encode a complete row', () => {
  const hash = crypto.createHash('sha256');
  updateFramedHash(hash, 'T', 'value');
  const direct = hash.digest('hex');
  expect(direct).toMatch(/^[0-9a-f]{64}$/);
  const rowHash = crypto.createHash('sha256');
  updateTypedRow(rowHash, { value: 1n });
  expect(rowHash.digest('hex')).toBe(rowsEvidence([{ value: 1n }]).root);
});

test('logical series migration bounds accept limits and reject invalid or excessive counts', () => {
  expect(logicalSeriesSeedWithinBounds(4096, 16384)).toBe(true);
  for (const counts of [[4097, 1], [1, 16385], [-1, 0], [0, -1], [1.5, 1], [1, Number.MAX_SAFE_INTEGER + 1]]) {
    expect(logicalSeriesSeedWithinBounds(...counts)).toBe(false);
  }
});
