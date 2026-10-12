'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { contained } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/capture-worker');
const { encodeExpectedCell, expectedSourceRows, verifySourceSchema } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/source-oracle');
const { buildSyntheticAuthorityDatabase } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/fixtures');

describe('BW-C20 independent source oracle and worker path bounds', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-capture-unit-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true }); });
  test('worker rejects escaping paths and symlinked source components', () => {
    expect(() => contained(root, path.join(root, '../escape'))).toThrow(/escapes/);
    const link = path.join(root, 'link');
    fs.symlinkSync(os.tmpdir(), link);
    expect(() => contained(root, path.join(link, 'file'))).toThrow(/symlink/);
  });
  test('independent encoder preserves int64, BLOB bytes, BOM text and signed-zero bits', () => {
    expect(encodeExpectedCell(9223372036854775807n, 'integer', { source_type: 'INTEGER' })).toEqual(['I', '9223372036854775807']);
    expect(encodeExpectedCell(Buffer.from([0xff, 0, 0x80]), 'blob', { source_type: 'BLOB' })).toEqual(['B', '/wCA']);
    const bom = Buffer.from('\ufeffsource');
    expect(encodeExpectedCell(bom, 'text', { source_type: 'TEXT' })).toEqual(['T', bom.toString('base64')]);
    expect(encodeExpectedCell(-0, 'real', { source_type: 'REAL' })).toEqual(['R', '8000000000000000']);
    expect(() => encodeExpectedCell(null, 'null', { source_type: 'TEXT', notnull: true })).toThrow(/NULL/);
    expect(() => encodeExpectedCell(Buffer.from([0xff]), 'text', { source_type: 'TEXT' })).toThrow();
  });
  test('actual committed V10 event rowid above 2^53 is independently read exactly', () => {
    const fixture = buildSyntheticAuthorityDatabase({ eventCount: 2 });
    try {
      verifySourceSchema(fixture.db);
      const rows = expectedSourceRows(fixture.db, 'sensor_events');
      expect(rows[0][0]).toEqual(['I', '9007199254740993']);
      expect(rows[1][0]).toEqual(['I', '9007199254740994']);
      fixture.db.exec('CREATE TABLE unclassified_fixture_table(value TEXT)');
      expect(() => verifySourceSchema(fixture.db)).toThrow(/Unknown or missing source table/);
    } finally { fixture.db.close(); }
  });
});
