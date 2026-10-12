'use strict';

const Database = require('better-sqlite3');
const { createRecoveryRuntimeSchema } = require('../lib/sensor-recovery-runtime/schema');
const {
  getRecoveryEpoch,
  initRecoveryEpoch,
  transitionRecoveryEpoch,
  FORWARD_TRANSITIONS
} = require('../lib/sensor-recovery-runtime/epoch');

describe('Recovery Runtime Epoch Lifecycle', () => {
  let db;
  const hex64 = 'd'.repeat(64);

  beforeEach(() => {
    db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
  });

  afterEach(() => {
    if (db) db.close();
  });

  test('FORWARD_TRANSITIONS mapping is correct and forward-only', () => {
    expect(FORWARD_TRANSITIONS).toEqual({
      materialized: 'prepared',
      prepared: 'staged',
      staged: 'activated',
      activated: 'ready'
    });
  });

  test('getRecoveryEpoch returns null when uninitialized, row when initialized', () => {
    expect(getRecoveryEpoch(db)).toBeNull();

    initRecoveryEpoch(db, { phase: 'materialized', now: () => 1000 });
    const epoch = getRecoveryEpoch(db);
    expect(epoch).toEqual({
      epoch_id: 1,
      phase: 'materialized',
      updated_at_ms: 1000
    });
  });

  test('getRecoveryEpoch and initRecoveryEpoch validate input handles', () => {
    expect(() => getRecoveryEpoch(null)).toThrow(/Database handle must be provided/);
    expect(() => initRecoveryEpoch(null)).toThrow(/Database handle must be provided/);
    expect(() => initRecoveryEpoch({ invalid: true })).toThrow(/Database handle must be provided/);
    expect(() => initRecoveryEpoch(db, { phase: 'prepared' })).toThrow(/Initial recovery epoch phase must be materialized/);
  });

  test('initRecoveryEpoch is idempotent when already initialized', () => {
    const first = initRecoveryEpoch(db, { phase: 'materialized', now: 1000 });
    const second = initRecoveryEpoch(db, { phase: 'materialized', now: 2000 });
    expect(first).toEqual(second);
    expect(second.updated_at_ms).toBe(1000);
  });

  test('transitionRecoveryEpoch advances forward-only and refuses READY without all proofs', () => {
    initRecoveryEpoch(db, { phase: 'materialized', now: 1000 });

    // 1. Same-phase transition is idempotent no-op
    const same = transitionRecoveryEpoch(db, 'materialized');
    expect(same.phase).toBe('materialized');

    // 2. materialized -> prepared
    const prep = transitionRecoveryEpoch(db, 'prepared', { now: 2000 });
    expect(prep.phase).toBe('prepared');
    expect(prep.updated_at_ms).toBe(2000);

    // 3. Reject backward transition (prepared -> materialized)
    expect(() => transitionRecoveryEpoch(db, 'materialized')).toThrow(
      /Invalid forward transition from prepared to materialized; expected staged/
    );

    // 4. prepared -> staged
    const staged = transitionRecoveryEpoch(db, 'staged', { now: () => 3000 });
    expect(staged.phase).toBe('staged');
    expect(staged.updated_at_ms).toBe(3000);

    // 5. staged -> activated
    const activated = transitionRecoveryEpoch(db, 'activated', { now: 4000 });
    expect(activated.phase).toBe('activated');

    // 6. activated -> ready enforces tail coverage guard
    // Add tail seal with missing event
    db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
    db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);
    db.prepare('INSERT INTO sensor_recovery_tail_seals VALUES (?, ?, ?, ?, ?, ?)').run(
      'p1', 'gen-1', 'terra-1', 'temp', 2, 100
    );

    // Must refuse ready transition while intervals missing
    expect(() => transitionRecoveryEpoch(db, 'ready', { now: 5000 })).toThrow(
      /Refusing transition to ready: incomplete tail coverage/
    );
    expect(getRecoveryEpoch(db).phase).toBe('activated');

    // Supply required events 1 and 2
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', '{}', hex64, 100);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', '{}', hex64, 100);
    db.prepare('INSERT INTO sensor_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'p1', 'gen-1', 1, hex64, 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
      '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:00Z',
      20.0, 'C', 20.0, 'C', null, null
    );
    db.prepare('INSERT INTO sensor_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'p1', 'gen-1', 2, hex64, 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
      '2026-10-01T00:00:01Z', '2026-10-01T00:00:01Z', 'UTC', '2026-10-01T00:00:01Z',
      20.0, 'C', 20.0, 'C', null, null
    );

    // Tail intervals alone cannot replace activation, prefix, and logical proof ledgers.
    expect(() => transitionRecoveryEpoch(db, 'ready', { now: 5000 })).toThrow(/READY proofs are incomplete/);
    expect(getRecoveryEpoch(db).phase).toBe('activated');
  });

  test('transitionRecoveryEpoch validates inputs and handles uninitialized epoch', () => {
    expect(() => transitionRecoveryEpoch(null, 'prepared')).toThrow(/Database handle must be provided/);
    expect(() => transitionRecoveryEpoch(db, 'invalid_phase')).toThrow(/Invalid recovery epoch target phase/);
    expect(() => transitionRecoveryEpoch(db, 'prepared')).toThrow(/Recovery epoch is not initialized/);
  });
});
