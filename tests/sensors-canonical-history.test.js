'use strict';

const { createCanonicalHistoryReader } = require('../lib/sensors-canonical-history');

const start = '2026-06-01T00:00:00.000Z';
const end = '2026-06-02T00:00:00.000Z';
const row = { rowid: 1, observed_at_utc: start, event_type: 'reading', label: 'top',
  producer_id: 'node', metric: 'temperature', value: 23 };

function reader(sensorAuthority, extra = {}) {
  return createCanonicalHistoryReader({
    sensorAuthority, resolveCanonicalAllowLegacy: () => false, ...extra
  });
}

test('projects markers and rejects invalid and conflicting events', () => {
  const { projectCanonicalRows } = reader();
  expect(projectCanonicalRows([{ ...row, event_type: 'heater_marker', heater_state: 'on' }]))
    .toEqual([{ timestamp: start, heater_active: true, probes: {} }]);
  expect(() => projectCanonicalRows([{ ...row, observed_at_utc: 'bad' }]))
    .toThrow('Canonical sensor row is invalid.');
  expect(() => projectCanonicalRows([{ ...row, event_type: 'unknown' }]))
    .toThrow('Canonical event type is unsupported.');
});

test('paginates through injected authority and validates page and limits', async () => {
  const authority = jest.fn().mockResolvedValue({
    rows: [{ ...row, event_type: 'heater_marker', heater_state: 'on' }], nextCursor: null
  });
  const history = reader(authority);
  expect((await history.fetchCanonicalHistory('tank', start, end)).rows).toHaveLength(1);
  expect(await history.fetchAllCanonicalHistory('tank', start, end)).toHaveLength(1);
  await expect(history.fetchCanonicalHistory('tank', start, end, { limit: 0 }))
    .rejects.toMatchObject({ code: 'SENSOR_QUERY_PAGE_INVALID' });
  await expect(reader(async () => ({})).fetchCanonicalHistory('tank', start, end))
    .rejects.toMatchObject({ code: 'SENSOR_HISTORY_INVALID_PAGE' });
});
