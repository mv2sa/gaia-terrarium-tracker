'use strict';

const { readReportHistoryRange } = require('../lib/report-history-range');
const Database = require('better-sqlite3');
const day = 86400000;
const start = '2025-01-01T00:00:00.000Z';
const end = new Date(Date.parse(start) + 367 * day + 1000).toISOString();
const descriptor = { series_id: 'series-a', name: 'Probe A' };

describe('internally widened report history bounds', () => {
  test('retains the unchanged reader for an ordinary request', async () => {
    const read = jest.fn(async () => ({ rows: [] }));
    await expect(readReportHistoryRange(read, 'scope-a', start, '2025-01-02T00:00:00.000Z', {}, 1000))
      .resolves.toEqual({ rows: [] });
    expect(read).toHaveBeenCalledTimes(1);
  });

  test('splits support-day and end-boundary acquisition into adjacent legal half-open ranges', async () => {
    const checkpoints = [];
    const calls = [];
    const cache = new Map();
    const read = async (id, from, to, options) => {
      calls.push({ id, from, to, cache: options.descriptorCache });
      const row = { timestamp: from, readings: {} };
      options.onProgress({ rowCount: 1, currentTimestamp: from, hasMore: false });
      return { rows: [row], probe_series: [descriptor] };
    };
    const result = await readReportHistoryRange(read, 'scope-a', start, end, {
      descriptorCache: cache, onProgress: checkpoint => checkpoints.push(checkpoint)
    }, 100000);
    expect(calls).toHaveLength(2);
    expect(Date.parse(calls[0].to) - Date.parse(calls[0].from)).toBe(366 * day);
    expect(calls[0].to).toBe(calls[1].from);
    expect(calls[1].to).toBe(end);
    expect(calls.every(call => call.id === 'scope-a' && call.cache === cache)).toBe(true);
    expect(result.rows.map(row => row.timestamp)).toEqual([calls[0].from, calls[1].from]);
    expect(result.probe_series).toEqual([descriptor]);
    expect(checkpoints.map(checkpoint => checkpoint.rowCount)).toEqual([1, 2]);
    expect(checkpoints.map(checkpoint => checkpoint.hasMore)).toEqual([true, false]);
    expect(checkpoints.every(checkpoint => checkpoint.startISO === start && checkpoint.endISO === end)).toBe(true);
  });

  test('supports internal reads without a progress subscriber', async () => {
    const read = jest.fn(async () => ({ rows: [], probe_series: [] }));
    await expect(readReportHistoryRange(read, 'scope-a', start, end, {}, 1000))
      .resolves.toMatchObject({ rows: [], probe_series: [] });
    expect(read.mock.calls.map(call => call[3].onProgress)).toEqual([undefined, undefined]);
  });

  test('preserves aggregate resource bounds across chunks', async () => {
    const read = async () => ({ rows: [{ timestamp: start }], probe_series: [descriptor] });
    const oneRowBytes = Buffer.byteLength(JSON.stringify({ timestamp: start }));
    await expect(readReportHistoryRange(read, 'scope-a', start, end, {}, oneRowBytes))
      .rejects.toMatchObject({ code: 'SENSOR_HISTORY_RESULT_TOO_LARGE' });
  });

  test('rejects descriptor disagreement between chunks', async () => {
    let reads = 0;
    const read = async () => ({ rows: [], probe_series: [{ ...descriptor, name: String(++reads) }] });
    await expect(readReportHistoryRange(read, 'scope-a', start, end, {}, 1000))
      .rejects.toMatchObject({ code: 'SENSOR_HISTORY_SERIES_CONFLICT' });
  });

  test.each(['invalid', new Date(Date.parse(start) + 369 * day).toISOString()])('rejects unbounded internal input %s', async invalidEnd => {
    await expect(readReportHistoryRange(jest.fn(), 'scope-a', start, invalidEnd, {}, 1000))
      .rejects.toMatchObject({ code: 'SENSOR_QUERY_RANGE_INVALID' });
  });

  test('rejects an invalid start without entering the reader', async () => {
    await expect(readReportHistoryRange(jest.fn(), 'scope-a', 'invalid', end, {}, 1000))
      .rejects.toMatchObject({ code: 'SENSOR_QUERY_RANGE_INVALID' });
  });

  test('native half-open reads preserve every event exactly once across the 366-day support-window seam', async () => {
    const database = new Database(':memory:');
    const seam = Date.parse(start) + 366 * day;
    const timestamps = [Date.parse(start), seam - 1, seam, seam + 1, Date.parse(end) - 1];
    try {
      database.exec('CREATE TABLE readings (terrarium TEXT NOT NULL, timestamp TEXT NOT NULL)');
      const insert = database.prepare('INSERT INTO readings VALUES (?,?)');
      timestamps.forEach(time => insert.run('scope-a', new Date(time).toISOString()));
      insert.run('scope-a', end);
      insert.run('foreign-scope', new Date(seam).toISOString());
      const read = async (id, from, to) => ({
        rows: database.prepare('SELECT timestamp FROM readings WHERE terrarium=? AND timestamp>=? AND timestamp<? ORDER BY timestamp').all(id, from, to),
        probe_series: []
      });
      const result = await readReportHistoryRange(read, 'scope-a', start, end, {}, 10000);
      expect(result.rows.map(row => row.timestamp)).toEqual(timestamps.map(time => new Date(time).toISOString()));
      expect(result.rows.filter(row => row.timestamp === new Date(seam).toISOString())).toHaveLength(1);
      expect(result.rows.map(row => row.timestamp)).not.toContain(end);
    } finally { database.close(); }
  });
});
