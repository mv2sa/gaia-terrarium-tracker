'use strict';

const Database = require('better-sqlite3');
const { createRecoveryRuntimeSchema } = require('../../lib/sensor-recovery-runtime/schema');
const { initialPurposeStates, rowsMatchByColumns, copyPurposeHistory } = require('../../lib/sensor-recovery-runtime/materialize-purpose');

const series = (overrides = {}) => ({ series_id: 'series-a', terrarium_id: 'terra', recorded_label: 'temp',
  name: 'Climate', purpose: 'Climate', name_version: 1, status: 'active', created_at_ms: 1,
  updated_at_ms: 1, purpose_version: 1, ...overrides });
const request = (overrides = {}) => ({ series_id: 'series-a', operation_id: 'operation-a',
  base_purpose_version: 1, result: 'updated', purpose: 'Other', purpose_version: 2, ...overrides });
const event = (overrides = {}) => ({ series_id: 'series-a', operation_id: 'operation-a',
  prior_version: 1, new_version: 2, prior_purpose: 'Climate', new_purpose: 'Other', ...overrides });

describe('R1 purpose history planning and application integrity', () => {
  test('row comparison preserves bytes and rejects mismatched counts, bytes and values', () => {
    expect(rowsMatchByColumns([{ cell: Buffer.from('a') }], [{ cell: Buffer.from('a') }], 'cell')).toBe(true);
    expect(rowsMatchByColumns([{ cell: Buffer.from('a') }], [{ cell: Buffer.from('b') }], 'cell')).toBe(false);
    expect(rowsMatchByColumns([{ cell: 1 }], [{ cell: 2 }], 'cell')).toBe(false);
    expect(rowsMatchByColumns([{ cell: 1 }], [], 'cell')).toBe(false);
  });

  test('unstarted series require version one and may not be staged', () => {
    expect(() => initialPurposeStates([series({ status: 'staged' })], [], [])).toThrow(/staged/);
    expect(() => initialPurposeStates([series({ purpose_version: 2 })], [], [])).toThrow(/no purpose history/);
    expect(initialPurposeStates([series()], [], []).get('series-a')).toEqual({ purpose: 'Climate', version: 1 });
  });

  test('historical seed must exist and every operation at its version must agree', () => {
    expect(() => initialPurposeStates([series()], [request()], [])).toThrow(/no valid historical purpose seed/);
    const noChange = request({ result: 'no_change', purpose: 'Climate', purpose_version: 1 });
    expect(initialPurposeStates([series()], [noChange], []).get('series-a').purpose).toBe('Climate');
    expect(initialPurposeStates([series()], [noChange], [event()]).get('series-a').purpose).toBe('Climate');
    expect(() => initialPurposeStates([series()], [noChange], [event({ prior_purpose: 'Other' })])).toThrow(/conflicting purpose history/);
    expect(() => initialPurposeStates([series()], [], [event(), event({ prior_purpose: 'Other' })])).toThrow(/conflicting purpose history/);
    expect(() => initialPurposeStates([series()], [noChange, request({ result: 'no_change', purpose: 'Other' })], [])).toThrow(/conflicting purpose history/);
    expect(initialPurposeStates([series()], [], [event()]).get('series-a').purpose).toBe('Climate');
  });

  function refusal(history, expression) {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    const input = { series: [series()], requests: [], events: [], replayed: false,
      seeds: new Map([['series-a', { purpose: 'Climate', version: 1 }]]), ...history };
    try {
      const apply = db.transaction(() => copyPurposeHistory(db, input));
      expect(apply).toThrow(expression);
      expect(db.prepare('SELECT count(*) n FROM sensor_logical_series').get().n).toBe(0);
      expect(db.prepare('SELECT count(*) n FROM sensor_logical_purpose_requests').get().n).toBe(0);
      expect(db.prepare('SELECT count(*) n FROM sensor_logical_purpose_events').get().n).toBe(0);
    } finally { db.close(); }
  }

  test('request must continue an existing non-staged series at the exact version', () => {
    refusal({ requests: [request({ series_id: 'absent' })] }, /does not continue/);
    refusal({ requests: [request({ base_purpose_version: 2 })] }, /does not continue/);
    refusal({ series: [series({ status: 'staged' })], requests: [request()] }, /does not continue/);
  });

  test('no-change requests cannot change purpose, advance version, or carry an update event', () => {
    refusal({ requests: [request({ result: 'no_change' })] }, /No-change purpose request/);
    refusal({ requests: [request({ result: 'no_change', purpose: 'Climate' })] }, /No-change purpose request/);
    refusal({ requests: [request({ result: 'no_change', purpose: 'Climate', purpose_version: 1 })], events: [event()] }, /No-change purpose request/);
  });

  test('updated requests require a matching forward event for every persisted field', () => {
    refusal({ requests: [request({ result: 'invalid' })] }, /lacks an exact forward event/);
    refusal({ requests: [request({ purpose: 'Climate' })] }, /lacks an exact forward event/);
    refusal({ requests: [request({ purpose_version: 3 })] }, /lacks an exact forward event/);
    refusal({ requests: [request()] }, /lacks an exact forward event/);
    for (const changes of [{ series_id: 'other' }, { prior_purpose: 'Other' }, { new_purpose: 'Wrong' },
      { prior_version: 0 }, { new_version: 3 }, { request_sha256: 'different' }, { created_at_ms: 2 }]) {
      refusal({ requests: [request()], events: [event(changes)] }, /lacks an exact forward event/);
    }
  });

  test('unpaired events and histories not reaching the archived final state roll back', () => {
    refusal({ events: [event()] }, /unpaired historical purpose event/);
    refusal({ series: [series({ purpose: 'Other' })] }, /does not reach final DLA state/);
    refusal({ series: [series({ purpose_version: 2 })] }, /does not reach final DLA state/);
    refusal({ series: [series({ updated_at_ms: 0 })] }, /does not reach final DLA state/);
  });
});
