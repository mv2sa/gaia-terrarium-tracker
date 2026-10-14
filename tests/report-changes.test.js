'use strict';

const {
  ENCLOSURE_CHANGE_ROOTS,
  parseStrictIsoTimestamp,
  isRootIncluded,
  resolveValueState,
  formatDefaultSummary,
  projectConfigurationChanges
} = require('../lib/report-changes');

describe('report-changes module', () => {
  const period = {
    startMs: Date.parse('2026-10-01T00:00:00.000Z'),
    endMs: Date.parse('2026-10-08T00:00:00.000Z'),
    timezone: 'Etc/UTC'
  };

  describe('parseStrictIsoTimestamp', () => {
    test('accepts valid ISO-8601 timestamps with UTC Z offset', () => {
      const res = parseStrictIsoTimestamp('2026-10-02T15:30:00.000Z');
      expect(res).not.toBeNull();
      expect(res.iso).toBe('2026-10-02T15:30:00.000Z');
      expect(res.ms).toBe(Date.parse('2026-10-02T15:30:00.000Z'));
    });

    test('accepts valid ISO-8601 timestamps with numeric offset', () => {
      const res1 = parseStrictIsoTimestamp('2026-10-02T11:30:00-04:00');
      expect(res1).not.toBeNull();
      expect(res1.iso).toBe('2026-10-02T15:30:00.000Z');

      const res2 = parseStrictIsoTimestamp('2026-10-02T17:30:00+0200');
      expect(res2).not.toBeNull();
      expect(res2.iso).toBe('2026-10-02T15:30:00.000Z');
    });

    test('rejects non-strings, numbers, and loose formats', () => {
      expect(parseStrictIsoTimestamp(null)).toBeNull();
      expect(parseStrictIsoTimestamp(undefined)).toBeNull();
      expect(parseStrictIsoTimestamp(1791806400000)).toBeNull();
      expect(parseStrictIsoTimestamp('2026-10-02 10:00:00Z')).toBeNull();
      expect(parseStrictIsoTimestamp('2026-10-02T10:00:00')).toBeNull();
      expect(parseStrictIsoTimestamp('not a date')).toBeNull();
    });

    test('rejects out of range calendar values', () => {
      expect(parseStrictIsoTimestamp('2026-13-01T10:00:00Z')).toBeNull();
      expect(parseStrictIsoTimestamp('2026-00-01T10:00:00Z')).toBeNull();
      expect(parseStrictIsoTimestamp('2026-10-32T10:00:00Z')).toBeNull();
      expect(parseStrictIsoTimestamp('2026-10-00T10:00:00Z')).toBeNull();
      expect(parseStrictIsoTimestamp('2026-10-01T24:00:00Z')).toBeNull();
      expect(parseStrictIsoTimestamp('2026-10-01T10:60:00Z')).toBeNull();
      expect(parseStrictIsoTimestamp('2026-10-01T10:00:61Z')).toBeNull();
    });

    test('rejects rolled-over calendar dates via calendar roundtrip check', () => {
      expect(parseStrictIsoTimestamp('2026-02-30T10:00:00Z')).toBeNull();
      expect(parseStrictIsoTimestamp('2026-04-31T10:00:00Z')).toBeNull();
      expect(parseStrictIsoTimestamp('2026-02-29T10:00:00Z')).toBeNull();
    });
  });

  describe('isRootIncluded', () => {
    test('returns true when inclusions is null or undefined', () => {
      expect(isRootIncluded('enclosure', null)).toBe(true);
      expect(isRootIncluded('enclosure', undefined)).toBe(true);
    });

    test('maps roots to owning section inclusion flags', () => {
      expect(isRootIncluded('enclosure', { includeSchedules: false })).toBe(false);
      expect(isRootIncluded('schedules', { includeSchedules: false })).toBe(false);
      expect(isRootIncluded('schedules', { includeSchedules: true })).toBe(true);

      expect(isRootIncluded('soil', { includeSubstrate: false })).toBe(false);
      expect(isRootIncluded('soil', { includeSubstrate: true })).toBe(true);

      expect(isRootIncluded('cleanup_crew', { includeCleanupCrew: false })).toBe(false);
      expect(isRootIncluded('cleanup_crew', { includeCleanupCrew: true })).toBe(true);

      expect(isRootIncluded('plants', { includePlants: false })).toBe(false);
      expect(isRootIncluded('plants', { includePlants: true })).toBe(true);

      expect(isRootIncluded('unknown_root', {})).toBe(false);
    });
  });

  describe('resolveValueState and formatDefaultSummary', () => {
    test('action added old_value is unset, action removed new_value is unset', () => {
      expect(resolveValueState({}, 'old_value', 'added')).toEqual({ value: null, available: true, state: 'unset' });
      expect(resolveValueState({}, 'new_value', 'removed')).toEqual({ value: null, available: true, state: 'unset' });
    });

    test('missing or undefined property is unavailable', () => {
      expect(resolveValueState({}, 'old_value', 'changed')).toEqual({ value: null, available: false, state: 'unavailable' });
      expect(resolveValueState({ old_value: undefined }, 'old_value', 'changed')).toEqual({ value: null, available: false, state: 'unavailable' });
    });

    test('explicit null is recorded null', () => {
      expect(resolveValueState({ old_value: null }, 'old_value', 'changed')).toEqual({ value: null, available: true, state: 'recorded' });
    });

    test('a fully public value is recorded unchanged', () => {
      expect(resolveValueState({ new_value: { safe: 123 } }, 'new_value', 'changed')).toEqual({
        value: { safe: 123 },
        available: true,
        state: 'recorded'
      });
    });

    test('partly stripped or non-JSON values are withheld rather than claiming the modified object was recorded', () => {
      const cyclic = { safe: 123 };
      cyclic.self = cyclic;
      for (const value of [{ safe: 123, api_key: 'synthetic-secret' }, cyclic]) {
        expect(resolveValueState({ new_value: value }, 'new_value', 'changed')).toEqual({
          value: null, available: false, state: 'withheld'
        });
      }
    });

    test('fully stripped secret object becomes withheld', () => {
      expect(resolveValueState({ new_value: { api_key: 'strip-me' } }, 'new_value', 'changed')).toEqual({
        value: null,
        available: false,
        state: 'withheld'
      });
    });

    test('formatDefaultSummary formats verb and path', () => {
      expect(formatDefaultSummary('added', 'plants[0]')).toBe('Added plants[0]');
      expect(formatDefaultSummary('removed', 'soil.depth')).toBe('Removed soil.depth');
      expect(formatDefaultSummary('changed', 'schedules.light')).toBe('Changed schedules.light');
    });
  });

  describe('projectConfigurationChanges', () => {
    test('returns not_included only if ALL owning sections are deselected', () => {
      const resPartial = projectConfigurationChanges({
        changeLog: [{ timestamp: '2026-10-02T10:00:00Z', category: 'plants', field: 'plants[0]', action: 'added' }],
        period,
        inclusions: { includeSchedules: false, includePlants: true }
      });
      expect(resPartial.status).toBe('available');
      expect(resPartial.events).toHaveLength(1);

      const resAllDeselected = projectConfigurationChanges({
        changeLog: [{ timestamp: '2026-10-02T10:00:00Z', category: 'plants', field: 'plants[0]', action: 'added' }],
        period,
        inclusions: {
          includeSchedules: false,
          includeSubstrate: false,
          includeCleanupCrew: false,
          includePlants: false
        }
      });
      expect(resAllDeselected.status).toBe('not_included');
      expect(resAllDeselected.reason).toBe('deselected');
      expect(resAllDeselected.events).toEqual([]);
    });

    test('returns unavailable when baseline is unavailable', () => {
      const res = projectConfigurationChanges({
        changeLog: null,
        period,
        baselineUnavailable: true
      });
      expect(res).toMatchObject({
        status: 'unavailable',
        reason: 'baseline_unavailable',
        events: []
      });
    });

    test('fails closed when period is invalid', () => {
      const res = projectConfigurationChanges({
        changeLog: [],
        period: { startMs: NaN, endMs: 100 }
      });
      expect(res).toMatchObject({
        status: 'unavailable',
        reason: 'invalid_period',
        events: []
      });
    });

    test('returns empty when no events are recorded in range', () => {
      const res = projectConfigurationChanges({
        changeLog: [],
        period
      });
      expect(res).toMatchObject({
        status: 'empty',
        reason: null,
        events: [],
        provenance: {
          source: 'enclosure_change_log',
          retention_limit: 100,
          retained_count: 0,
          invalid_timestamp_count: 0,
          excluded_count: 0,
          history_completeness: 'unknown'
        }
      });
    });

    test('fromendbounds: startMs is included, endMs is excluded', () => {
      const startMsIso = new Date(period.startMs).toISOString();
      const endMsIso = new Date(period.endMs).toISOString();
      const beforeIso = new Date(period.startMs - 1000).toISOString();
      const insideIso = new Date(period.startMs + 3600000).toISOString();

      const changeLog = [
        { timestamp: beforeIso, category: 'schedule', field: 'schedules.light', action: 'changed' },
        { timestamp: startMsIso, category: 'schedule', field: 'schedules.start', action: 'added' },
        { timestamp: insideIso, category: 'schedule', field: 'schedules.mid', action: 'changed' },
        { timestamp: endMsIso, category: 'schedule', field: 'schedules.end', action: 'changed' }
      ];

      const res = projectConfigurationChanges({ changeLog, period });
      expect(res.status).toBe('available');
      expect(res.events).toHaveLength(2);
      expect(res.events[0].field).toBe('schedules.start');
      expect(res.events[1].field).toBe('schedules.mid');
      expect(res.provenance.retained_count).toBe(4);
    });

    test('excludes unknown roots, mismatched categories, invalid actions, empty fields, and invalid timestamps', () => {
      const changeLog = [
        null,
        'not-an-object',
        { timestamp: 'not-iso-date', category: 'schedule', field: 'schedules.main', action: 'changed' },
        { timestamp: '2026-10-02T10:00:00Z', category: 'schedule' }, // empty field
        { timestamp: '2026-10-02T10:00:00Z', category: 'targets', field: 'targets.temp', action: 'changed' }, // targets root excluded
        { timestamp: '2026-10-02T10:00:00Z', category: 'notes', field: 'care_notes_private', action: 'changed' }, // private notes root excluded
        { timestamp: '2026-10-02T10:00:00Z', category: 'schedule', field: 'schedules.lights', action: 'invalid_action' },
        { timestamp: '2026-10-02T10:00:00Z', category: 'plants', field: 'schedules.lights', action: 'changed' }, // category mismatch with root
        { timestamp: '2026-10-02T10:00:00Z', category: 'schedule', field: 'schedules.lights', action: 'changed' }, // excluded by inclusions
        { timestamp: '2026-10-02T10:00:00Z', category: 'plants', field: 'plants[0]', action: 'added' } // valid
      ];

      const res = projectConfigurationChanges({
        changeLog,
        period,
        inclusions: { includeSchedules: false, includePlants: true }
      });
      expect(res.events).toHaveLength(1);
      expect(res.events[0].field).toBe('plants[0]');
      expect(res.provenance.invalid_timestamp_count).toBe(1);
      expect(res.provenance.excluded_count).toBe(7);
    });

    test('sensitive path segments withhold value and summary for added, removed, and changed actions', () => {
      const changeLog = [
        {
          timestamp: '2026-10-02T10:00:00Z',
          category: 'hardware',
          field: 'enclosure.api_key',
          action: 'added',
          new_value: 'secret-key'
        },
        {
          timestamp: '2026-10-02T10:10:00Z',
          category: 'hardware',
          field: 'enclosure.password',
          action: 'removed',
          old_value: 'secret-pass'
        },
        {
          timestamp: '2026-10-02T10:20:00Z',
          category: 'hardware',
          field: 'enclosure.token',
          action: 'changed',
          old_value: 'secret-old',
          new_value: 'secret-new',
          summary: 'Changed enclosure.token: secret-new'
        }
      ];

      const res = projectConfigurationChanges({ changeLog, period });
      expect(res.events).toHaveLength(3);

      expect(res.events[0].summary).toBe('Added enclosure.api_key: [withheld]');
      expect(res.events[0].old_value_state).toBe('withheld');
      expect(res.events[0].new_value_state).toBe('withheld');

      expect(res.events[1].summary).toBe('Removed enclosure.password: [withheld]');
      expect(res.events[1].old_value_state).toBe('withheld');
      expect(res.events[1].new_value_state).toBe('withheld');

      expect(res.events[2].summary).toBe('Changed enclosure.token: [withheld]');
      expect(res.events[2].old_value_state).toBe('withheld');
      expect(res.events[2].new_value_state).toBe('withheld');
    });

    test('withholds summary when value contains stripped technical fields for added, removed, changed', () => {
      const changeLog = [
        {
          timestamp: '2026-10-02T10:00:00Z',
          category: 'schedule',
          field: 'schedules.main',
          action: 'added',
          new_value: { token: 'secret-token' }
        },
        {
          timestamp: '2026-10-02T10:10:00Z',
          category: 'schedule',
          field: 'schedules.main',
          action: 'removed',
          old_value: { secret: 'secret-val' }
        },
        {
          timestamp: '2026-10-02T10:20:00Z',
          category: 'schedule',
          field: 'schedules.main',
          action: 'changed',
          new_value: { token: 'secret-token' },
          summary: 'Token updated to secret-token'
        }
      ];

      const res = projectConfigurationChanges({ changeLog, period });
      expect(res.events[0].summary).toBe('Added schedules.main: [withheld]');
      expect(res.events[1].summary).toBe('Removed schedules.main: [withheld]');
      expect(res.events[2].summary).toBe('Changed schedules.main: [withheld]');
    });

    test('default summary generation when summary is missing', () => {
      const changeLog = [
        {
          timestamp: '2026-10-02T10:00:00Z',
          category: 'plants',
          field: 'plants[0]',
          action: 'added'
        },
        {
          timestamp: '2026-10-02T10:05:00Z',
          category: 'plants',
          field: 'plants[0]',
          action: 'removed'
        }
      ];
      const res = projectConfigurationChanges({ changeLog, period });
      expect(res.events[0].summary).toBe('Added plants[0]: [unavailable]');
      expect(res.events[1].summary).toBe('Removed plants[0]: [unavailable]');
    });

    test('regenerates a summary from safe values, retaining literal # and <text> without trusting the raw summary', () => {
      const changeLog = [
        {
          timestamp: '2026-10-02T10:00:00.000Z',
          category: 'plants',
          field: 'plants.ground',
          action: 'changed',
          old_value: ['Fern #1'],
          new_value: ['Fern #2 <green>'],
          summary: 'Changed plant #1 to #2 with <green> fronds'
        }
      ];
      const res = projectConfigurationChanges({ changeLog, period });
      expect(res.events[0].summary).toBe('Changed plants.ground: ["Fern #1"] → ["Fern #2 <green>"]');
      expect(res.events[0].summary).not.toContain('fronds');
    });
  });
});
