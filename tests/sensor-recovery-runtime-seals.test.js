'use strict';

const Database = require('better-sqlite3');
const { createRecoveryRuntimeSchema } = require('../lib/sensor-recovery-runtime/schema');
const {
  resolveHistoricalSeal,
  computeTailCoverage,
  assertTailReadiness
} = require('../lib/sensor-recovery-runtime/seals');

describe('Recovery Runtime Seals and Tail Coverage', () => {
  let db;
  const hex64 = 'c'.repeat(64);

  beforeEach(() => {
    db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);

    // Seed producer, revisions, generation
    db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', '{}', hex64, 100);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', '{}', hex64, 100);
    db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);
  });

  afterEach(() => {
    if (db) db.close();
  });

  describe('resolveHistoricalSeal', () => {
    test('resolves from sensor_activation_old_watermarks only', () => {
      // In R1/DLA, old watermarks table has (activation_id, producer_id, generation_id, final_sequence)
      db.pragma('foreign_keys = OFF');
      db.prepare('INSERT INTO sensor_activation_old_watermarks VALUES (?, ?, ?, ?)').run(
        'act-1', 'p1', 'gen-1', 42
      );
      db.pragma('foreign_keys = ON');

      const seal = resolveHistoricalSeal(db, { producer_id: 'p1', generation_id: 'gen-1' });
      expect(seal.final_sequence).toBe(42);
      expect(seal.source).toBe('sensor_activation_old_watermarks');
      expect(seal.valueOf()).toBe(42);
      expect(Number(seal)).toBe(42);
    });

    test('resolves from sensor_assignment_closing_watermarks only', () => {
      db.pragma('foreign_keys = OFF');
      db.exec('DROP TRIGGER IF EXISTS sensor_assignment_watermark_lineage_guard');
      db.prepare(
        'INSERT INTO sensor_assignment_closing_watermarks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run('op-1', 1, 'p1', 'gen-1', 'terra-1', 'temp', 1, 'capture', 'cfg-1', hex64, 'cal-1', hex64, 50, 55, 100);
      db.pragma('foreign_keys = ON');

      const seal = resolveHistoricalSeal({ db }, { producerId: 'p1', generationId: 'gen-1' });
      expect(seal.final_sequence).toBe(55);
      expect(seal.source).toBe('sensor_assignment_closing_watermarks');
      expect(seal.valueOf()).toBe(55);
      expect(Number(seal)).toBe(55);
    });

    test('resolves when both sources exist and agree', () => {
      db.pragma('foreign_keys = OFF');
      db.exec('DROP TRIGGER IF EXISTS sensor_assignment_watermark_lineage_guard');
      db.prepare('INSERT INTO sensor_activation_old_watermarks VALUES (?, ?, ?, ?)').run(
        'act-1', 'p1', 'gen-1', 60
      );
      db.prepare(
        'INSERT INTO sensor_assignment_closing_watermarks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run('op-1', 1, 'p1', 'gen-1', 'terra-1', 'temp', 1, 'capture', 'cfg-1', hex64, 'cal-1', hex64, 50, 60, 100);
      db.pragma('foreign_keys = ON');

      const seal = resolveHistoricalSeal({ r1: db }, { producer_id: 'p1', generation_id: 'gen-1' });
      expect(seal.final_sequence).toBe(60);
      expect(seal.source).toBe('both');
    });

    test('fails closed when both sources exist and disagree', () => {
      db.pragma('foreign_keys = OFF');
      db.exec('DROP TRIGGER IF EXISTS sensor_assignment_watermark_lineage_guard');
      db.prepare('INSERT INTO sensor_activation_old_watermarks VALUES (?, ?, ?, ?)').run(
        'act-1', 'p1', 'gen-1', 60
      );
      db.prepare(
        'INSERT INTO sensor_assignment_closing_watermarks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run('op-1', 1, 'p1', 'gen-1', 'terra-1', 'temp', 1, 'capture', 'cfg-1', hex64, 'cal-1', hex64, 50, 61, 100);
      db.pragma('foreign_keys = ON');

      expect(() => {
        resolveHistoricalSeal({ dla: db }, { producer_id: 'p1', generation_id: 'gen-1' });
      }).toThrow(/Historical seal mismatch for p1\/gen-1: activation watermark \(60\) !== assignment closing watermark \(61\)/);
    });

    test('fails closed when neither source exists', () => {
      expect(() => {
        resolveHistoricalSeal(db, { producer_id: 'p1', generation_id: 'gen-1' });
      }).toThrow(/Historical seal not found for p1\/gen-1/);
    });

    test('validates inputs fail-closed', () => {
      expect(() => resolveHistoricalSeal(null, { producer_id: 'p1', generation_id: 'gen-1' })).toThrow(/Database handle must be provided/);
      expect(() => resolveHistoricalSeal(db, { producer_id: '', generation_id: 'gen-1' })).toThrow(/producer_id and generation_id must be non-empty strings/);
      expect(() => resolveHistoricalSeal(db, { producer_id: 'p1', generation_id: null })).toThrow(/producer_id and generation_id must be non-empty strings/);
    });
  });

  describe('computeTailCoverage', () => {
    function insertEvent(seq) {
      db.prepare('INSERT INTO sensor_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'p1', 'gen-1', seq, hex64, 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:00Z',
        20.0, 'C', 20.0, 'C', null, null
      );
    }

    function insertGap(start, end) {
      db.prepare('INSERT INTO sensor_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'p1', 'gen-1', start, hex64, 'gap_marker', 'terra-1', 'temp', 'cfg-1', 'cal-1',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:00Z',
        null, null, null, null, null, null
      );
      db.prepare('INSERT INTO sensor_gap_markers VALUES (?, ?, ?, ?, ?)').run(
        'p1', 'gen-1', start, end, 'gap'
      );
    }

    test('finalSeq === 0 returns complete with empty intervals', () => {
      const cov = computeTailCoverage(db, { producer_id: 'p1', generation_id: 'gen-1' }, 0);
      expect(cov.complete).toBe(true);
      expect(cov.final_sequence).toBe(0);
      expect(cov.covered_count).toBe(0);
      expect(cov.missing_count).toBe(0);
      expect(cov.missing_intervals).toEqual([]);
    });

    test('fully covered with contiguous events', () => {
      for (let s = 1; s <= 5; s++) insertEvent(s);

      const cov = computeTailCoverage(db, { producer_id: 'p1', generation_id: 'gen-1' }, 5);
      expect(cov.complete).toBe(true);
      expect(cov.event_count).toBe(5);
      expect(cov.gap_marker_count).toBe(0);
      expect(cov.covered_count).toBe(5);
      expect(cov.missing_count).toBe(0);
      expect(cov.missing_intervals).toEqual([]);
    });

    test('fully covered with combined events and gap markers', () => {
      insertEvent(1);
      insertEvent(2);
      insertGap(3, 4);
      insertEvent(5);

      const cov = computeTailCoverage(db, 'gen-1', { final_sequence: 5 });
      expect(cov.complete).toBe(true);
      expect(cov.event_count).toBe(4); // 3 readings + 1 gap_marker parent event
      expect(cov.gap_marker_count).toBe(1);
      expect(cov.covered_count).toBe(5);
      expect(cov.missing_count).toBe(0);
      expect(cov.missing_intervals).toEqual([]);
    });

    test('gaps at start (missing prefix)', () => {
      insertEvent(3);
      insertEvent(4);
      insertEvent(5);

      const cov = computeTailCoverage(db, { producer_id: 'p1', generation_id: 'gen-1' }, 5);
      expect(cov.complete).toBe(false);
      expect(cov.covered_count).toBe(3);
      expect(cov.missing_count).toBe(2);
      expect(cov.missing_intervals).toEqual([
        { start: 1, end: 2, length: 2, start_sequence: 1, end_sequence: 2 }
      ]);
    });

    test('gaps in middle', () => {
      insertEvent(1);
      insertEvent(2);
      insertEvent(5);

      const cov = computeTailCoverage(db, { producer_id: 'p1', generation_id: 'gen-1' }, 5);
      expect(cov.complete).toBe(false);
      expect(cov.missing_intervals).toEqual([
        { start: 3, end: 4, length: 2, start_sequence: 3, end_sequence: 4 }
      ]);
    });

    test('gaps at end (missing tail)', () => {
      insertEvent(1);
      insertEvent(2);

      const cov = computeTailCoverage(db, { producer_id: 'p1', generation_id: 'gen-1' }, 5);
      expect(cov.complete).toBe(false);
      expect(cov.missing_intervals).toEqual([
        { start: 3, end: 5, length: 3, start_sequence: 3, end_sequence: 5 }
      ]);
    });

    test('multiple disjoint gaps (start, middle, end)', () => {
      insertEvent(2);
      insertGap(4, 5);
      insertEvent(8);

      const cov = computeTailCoverage(db, { producer_id: 'p1', generation_id: 'gen-1' }, 10);
      expect(cov.complete).toBe(false);
      expect(cov.missing_intervals).toEqual([
        { start: 1, end: 1, length: 1, start_sequence: 1, end_sequence: 1 },
        { start: 3, end: 3, length: 1, start_sequence: 3, end_sequence: 3 },
        { start: 6, end: 7, length: 2, start_sequence: 6, end_sequence: 7 },
        { start: 9, end: 10, length: 2, start_sequence: 9, end_sequence: 10 }
      ]);
      expect(cov.covered_count).toBe(4); // 2, 4, 5, 8
      expect(cov.missing_count).toBe(6);
    });

    test('excess events beyond sealFinal fail complete check', () => {
      insertEvent(1);
      insertEvent(2);
      insertEvent(3);

      const cov = computeTailCoverage(db, { producer_id: 'p1', generation_id: 'gen-1' }, 2);
      expect(cov.complete).toBe(false);
      expect(cov.excess_count).toBe(1);
      expect(cov.missing_intervals).toEqual([]);
    });

    test('validates inputs fail-closed', () => {
      expect(() => computeTailCoverage(null, 'gen-1', 5)).toThrow(/Database handle must be provided/);
      expect(() => computeTailCoverage(db, 'gen-1', -1)).toThrow(/sealFinal must be a non-negative safe integer/);
      expect(() => computeTailCoverage(db, 'gen-1', 1.5)).toThrow(/sealFinal must be a non-negative safe integer/);
      expect(() => computeTailCoverage(db, 'nonexistent-gen', 5)).toThrow(/producer_id and generation_id are required/);
    });
  });

  describe('assertTailReadiness', () => {
    test('passes when tail seals are fully covered', () => {
      // Insert tail seal
      db.prepare('INSERT INTO sensor_recovery_tail_seals VALUES (?, ?, ?, ?, ?, ?)').run(
        'p1', 'gen-1', 'terra-1', 'temp', 2, 100
      );

      // Insert events 1 and 2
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

      expect(assertTailReadiness(db)).toBe(true);
    });

    test('refuses readiness when any tail interval is missing', () => {
      db.prepare('INSERT INTO sensor_recovery_tail_seals VALUES (?, ?, ?, ?, ?, ?)').run(
        'p1', 'gen-1', 'terra-1', 'temp', 3, 100
      );

      db.prepare('INSERT INTO sensor_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'p1', 'gen-1', 1, hex64, 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:00Z',
        20.0, 'C', 20.0, 'C', null, null
      );

      expect(() => assertTailReadiness(db)).toThrow(/Refusing transition to ready: incomplete tail coverage/);
    });

    test('checks explicit seals option and requireSeals flag', () => {
      expect(() => assertTailReadiness(db, { requireSeals: true })).toThrow(/No tail seals found to verify readiness/);

      const explicitSeals = [
        { producer_id: 'p1', generation_id: 'gen-1', final_sequence: 1 }
      ];
      db.prepare('INSERT INTO sensor_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'p1', 'gen-1', 1, hex64, 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:00Z',
        20.0, 'C', 20.0, 'C', null, null
      );

      expect(assertTailReadiness(db, { seals: explicitSeals })).toBe(true);
      expect(assertTailReadiness(db, { tailSeals: explicitSeals })).toBe(true);
      expect(() => assertTailReadiness(null)).toThrow(/Database handle must be provided/);
      expect(() => resolveHistoricalSeal({ invalid: true }, { producer_id: 'p1', generation_id: 'gen-1' })).toThrow(/Database handle must be provided/);
    });
  });
});
