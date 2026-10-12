'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/db-fixtures');

describe('parent source-cursor and durability obligations', () => {
  let root, fixture;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-db-reconciled-')); fixture = createDbFixture({ scratchRoot: root }); });
  afterEach(() => { fixture.close(); fs.rmSync(root, { recursive: true }); });
  test('a forged empty range cannot authenticate its own through commitment', () => {
    fixture.applyDelta(1);
    const forged = { ...fixture.recorder.cursor(), digest: 'f'.repeat(64) };
    expect(() => fixture.recorder.readRange({ after: forged, through: forged })).toThrow(/authoritative source commitment/);
  });
  test('a zero cursor cannot omit or substitute its source epoch', () => {
    const cursor = fixture.recorder.cursor();
    expect(() => fixture.recorder.readRange({ after: { ...cursor, incarnation: 'another-source' }, through: cursor })).toThrow();
    expect(() => fixture.recorder.readRange({ after: cursor, through: { ...cursor, schemaDigest: undefined } })).toThrow();
  });
  test('FULL sync is explicit at open and lowering it prevents capture', () => {
    expect(fixture.db.pragma('synchronous', { simple: true })).toBe(2);
    expect(fixture.db.pragma('journal_mode', { simple: true })).toBe('wal');
    fixture.db.pragma('synchronous = OFF');
    expect(() => fixture.recorder.cursor()).toThrow(/synchronous=FULL/);
  });
  test('a NULL SQLite primary key cannot be committed without its changed identity', () => {
    const before = fixture.recorder.cursor();
    expect(() => fixture.applyDelta(1, { customTx: db => db.prepare('INSERT INTO sensor_producers VALUES (NULL,?,?,?,?)').run('node-a', 'terra', 'unused-label', 1) }))
      .toThrow(/primary key|NOT NULL/);
    expect(fixture.db.prepare('SELECT count(*) n FROM sensor_producers WHERE producer_id IS NULL').get().n).toBe(0);
    expect(fixture.recorder.cursor()).toEqual(before);
  });
  test('replay cannot bypass a changed runtime epoch or a missing generated writer lease', () => {
    const options = { transactionId: 'lease-bound', requestDigest: '1'.repeat(64), writerId: 'sensor-authority' };
    fixture.applyDelta(1, options);
    fixture.recorder.bindWriterLease((_writer, lease) => { if (lease?.token !== 'active') throw new Error('Missing writer lease'); });
    expect(() => fixture.applyDelta(1, options)).toThrow(/lease/);
    expect(fixture.applyDelta(1, { ...options, lease: { token: 'active' } }).replay).toBe(true);
    fixture.db.pragma('recursive_triggers = OFF');
    expect(() => fixture.applyDelta(1, { ...options, lease: { token: 'active' } })).toThrow(/required/);
  });
});
