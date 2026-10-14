'use strict';

function dateLabelsBetween(start, end, getLocalDateStr) {
  const labels = [];
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const last = new Date(end.getFullYear(), end.getMonth(), end.getDate());
  while (cursor <= last) {
    labels.push(getLocalDateStr(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return labels;
}

function readSensorCacheRange(sensorsDir, start, end, { fs, path, getLocalDateStr }) {
  const expectedDays = dateLabelsBetween(start, end, getLocalDateStr);
  const out = [];
  const daysWithRows = new Set();
  if (!sensorsDir || !fs.existsSync(sensorsDir)) {
    return { rows: out, expectedDays: expectedDays.length, daysWithRows: 0, available: false };
  }
  for (const date of expectedDays) {
    const filePath = path.join(sensorsDir, `${date}-sensors.jsonl`);
    if (!fs.existsSync(filePath)) continue;
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch (_) { continue; }
      const timestamp = row.timestamp || row.ts || row.observed_at_utc;
      const parsed = timestamp ? new Date(timestamp) : null;
      if (!parsed || Number.isNaN(parsed.getTime()) || parsed < start || parsed > end) continue;
      out.push(row);
      daysWithRows.add(date);
    }
  }
  return {
    rows: out,
    expectedDays: expectedDays.length,
    daysWithRows: daysWithRows.size,
    available: out.length > 0
  };
}

function readSensorCacheForDates(sensorsDir, dates, { fs, path, captureOutcome = false }) {
  const out = [];
  const daysWithRows = new Set();
  const expectedDays = Array.isArray(dates) ? dates.length : 0;

  if (!captureOutcome) {
    if (!sensorsDir || !fs.existsSync(sensorsDir) || !Array.isArray(dates)) {
      return { rows: out, expectedDays, daysWithRows: 0, available: false };
    }
    for (const date of dates) {
      const filePath = path.join(sensorsDir, `${date}-sensors.jsonl`);
      if (!fs.existsSync(filePath)) continue;
      const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        let row;
        try { row = JSON.parse(line); } catch (_) { continue; }
        out.push(row);
        daysWithRows.add(date);
      }
    }
    return {
      rows: out,
      expectedDays,
      daysWithRows: daysWithRows.size,
      available: out.length > 0
    };
  }

  if (!sensorsDir || !Array.isArray(dates)) {
    return {
      rows: out,
      expectedDays,
      daysWithRows: 0,
      available: false,
      acquisition_status: 'unavailable'
    };
  }

  let encounteredFault = false;
  for (const date of dates) {
    const filePath = path.join(sensorsDir, `${date}-sensors.jsonl`);
    let content;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        continue;
      }
      encounteredFault = true;
      continue;
    }

    const lines = content.split('\n').map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      let row;
      try {
        row = JSON.parse(line);
      } catch (_) {
        encounteredFault = true;
        continue;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        encounteredFault = true;
        continue;
      }
      const timestamp = row.timestamp || row.ts || row.observed_at_utc;
      const milliseconds = typeof timestamp === 'number' ? timestamp
        : typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
      if (!Number.isFinite(milliseconds)) {
        encounteredFault = true;
        continue;
      }
      out.push(row);
      daysWithRows.add(date);
    }
  }

  const acquisition_status = encounteredFault
    ? 'unavailable'
    : (out.length > 0 ? 'available' : 'empty');

  return {
    rows: out,
    expectedDays,
    daysWithRows: daysWithRows.size,
    available: out.length > 0,
    acquisition_status
  };
}

function addSensorCacheMetadata(payload, cacheInfo, ambientCacheInfo, extra = {}) {
  const expectedDays = cacheInfo?.expectedDays || 0;
  const daysWithRows = cacheInfo?.daysWithRows || 0;
  return {
    ...payload,
    source: payload.source || 'sensor_telemetry',
    metadata: {
      ...(payload.metadata || {}),
      source_policy: extra.sourcePolicy || extra.source_policy || 'local_sensor_cache',
      source_detail: extra.sourceDetail || extra.source_detail || 'restored_local_cache',
      cache_available: cacheInfo?.available === true,
      cache_days: daysWithRows,
      cache_expected_days: expectedDays,
      cache_partial: expectedDays > 0 && daysWithRows > 0 && daysWithRows < expectedDays,
      live_pi_available: extra.livePiAvailable === true || extra.live_pi_available === true,
      live_pi_unavailable: extra.livePiUnavailable === true || extra.live_pi_unavailable === true,
      live_pi_error: extra.livePiError || extra.live_pi_error || null,
      ambient_available: ambientCacheInfo?.available === true || ambientCacheInfo?.ambient_available === true,
      ambient_source: (ambientCacheInfo?.available || ambientCacheInfo?.ambient_available) ? 'local_sensor_cache' : 'unavailable'
    }
  };
}

module.exports = {
  dateLabelsBetween,
  readSensorCacheRange,
  readSensorCacheForDates,
  addSensorCacheMetadata
};
