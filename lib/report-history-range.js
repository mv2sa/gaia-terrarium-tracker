'use strict';

const MAX_PAGE_RANGE_MS = 366 * 86400000;

// Reports acquire one preceding support day and the existing end-boundary sample.
// Keep every authority request within its unchanged public bound without dropping
// those samples or treating a widened internal window as a public report range.
async function readReportHistoryRange(readAll, terrariumId, startISO, endISO, options, maxProjectedBytes) {
  const start = Date.parse(startISO);
  const end = Date.parse(endISO);
  if (end - start <= MAX_PAGE_RANGE_MS) return readAll(terrariumId, startISO, endISO, options);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end - start > 368 * 86400000) {
    throw Object.assign(new Error('Report history bounds are invalid.'), { code: 'SENSOR_QUERY_RANGE_INVALID' });
  }
  const rows = [];
  const series = new Map();
  let bytes = 0;
  for (let cursor = start; cursor < end; cursor += MAX_PAGE_RANGE_MS) {
    const next = Math.min(end, cursor + MAX_PAGE_RANGE_MS);
    const part = await readAll(terrariumId, new Date(cursor).toISOString(), new Date(next).toISOString(), {
      ...options,
      onProgress: options.onProgress ? progress => options.onProgress({
        ...progress, startISO, endISO,
        rowCount: rows.length + progress.rowCount,
        hasMore: next < end || progress.hasMore
      }) : undefined
    });
    for (const descriptor of part.probe_series) {
      const previous = series.get(descriptor.series_id);
      if (previous && JSON.stringify(previous) !== JSON.stringify(descriptor)) {
        throw Object.assign(new Error('Report history metadata changed.'), { code: 'SENSOR_HISTORY_SERIES_CONFLICT' });
      }
      series.set(descriptor.series_id, descriptor);
    }
    for (const row of part.rows) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (bytes > maxProjectedBytes) {
        throw Object.assign(new Error('Report history exceeds its byte budget.'), { code: 'SENSOR_HISTORY_RESULT_TOO_LARGE' });
      }
      rows.push(row);
    }
  }
  return { contract_version: 'sensor-telemetry-v2', rows, probe_series: [...series.values()] };
}

module.exports = { readReportHistoryRange };
