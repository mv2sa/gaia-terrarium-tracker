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

function readEnvelopeCacheFile(fs, filePath, envelope) {
  const before = fs.statSync(filePath);
  envelope.trackBytes(before.size);
  const fd = fs.openSync(filePath, 'r');
  try {
    const pinned = fs.fstatSync(fd);
    if (pinned.size > before.size) throw new Error('Sensor cache file grew during bounded acquisition.');
    const content = Buffer.allocUnsafe(before.size);
    let position = 0;
    while (position < before.size) {
      const count = fs.readSync(fd, content, position, before.size - position, position);
      if (count === 0) break;
      position += count;
    }
    if (position !== before.size) throw new Error('Sensor cache file shrank during bounded acquisition.');
    const extra = Buffer.allocUnsafe(1);
    if (fs.readSync(fd, extra, 0, 1, position) > 0) throw new Error('Sensor cache file grew during bounded acquisition.');
    return content;
  } finally {
    fs.closeSync(fd);
  }
}

// Bounded-mode JSONL parsing scans the bounded buffer one line at a time instead of
// allocating a second array proportional to potentially millions of physical lines.
// Every physical line, including blank and malformed lines, consumes one row attempt;
// a final newline terminates the preceding line and does not create a phantom attempt.
function forEachEnvelopeLine(content, envelope, readLine) {
  let start = 0;
  const consume = end => {
    const rawLine = content.subarray(start, end);
    envelope.checkLine(rawLine.byteLength);
    envelope.trackRows(1);
    readLine(rawLine);
  };
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] === 0x0a) {
      consume(index);
      start = index + 1;
    }
  }
  if (start < content.length) consume(content.length);
}

function readSensorCacheRange(sensorsDir, start, end, { fs, path, getLocalDateStr, envelope }) {
  const expectedDays = dateLabelsBetween(start, end, getLocalDateStr);
  const out = [];
  const daysWithRows = new Set();
  if (!sensorsDir || !fs.existsSync(sensorsDir)) {
    return { rows: out, expectedDays: expectedDays.length, daysWithRows: 0, available: false };
  }
  for (const date of expectedDays) {
    const filePath = path.join(sensorsDir, `${date}-sensors.jsonl`);
    if (!fs.existsSync(filePath)) continue;
    const content = envelope ? readEnvelopeCacheFile(fs, filePath, envelope) : fs.readFileSync(filePath, 'utf8');
    const readLine = rawLine => {
      const line = envelope ? rawLine.toString('utf8') : rawLine;
      if (!line) return;
      let row;
      try { row = JSON.parse(line); } catch (_) { return; }
      const timestamp = row.timestamp || row.ts || row.observed_at_utc;
      const parsed = timestamp ? new Date(timestamp) : null;
      if (!parsed || Number.isNaN(parsed.getTime()) || parsed < start || parsed > end) return;
      out.push(row);
      daysWithRows.add(date);
    };
    if (envelope) forEachEnvelopeLine(content, envelope, readLine);
    else for (const line of content.split('\n').filter(Boolean)) readLine(line);
  }
  return {
    rows: out,
    expectedDays: expectedDays.length,
    daysWithRows: daysWithRows.size,
    available: out.length > 0
  };
}

function isMeasurementMap(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Retain readable probes and explicit gap or heater evidence alongside a damaged measurement map.
function inspectMeasurementMaps(row) {
  let damaged = false;
  for (const key of ['readings', 'probes']) {
    if (!Object.hasOwn(row, key)) continue;
    const map = row[key];
    if (!isMeasurementMap(map)) {
      damaged = true;
      delete row[key];
      continue;
    }
    const entries = Object.entries(map);
    // Older readings maps stored bare numbers without a canonical probe or metric descriptor.
    const readable = entries.filter(([, measurement]) =>
      isMeasurementMap(measurement) || (key === 'readings' && Number.isFinite(measurement)));
    if (readable.length === entries.length) continue;
    damaged = true;
    if (readable.length) row[key] = Object.fromEntries(readable);
    else delete row[key];
  }
  return { damaged, usable: !damaged || Boolean(row.readings || row.probes || row.instrumentation_gap || row.heater_active) };
}

function readSensorCacheForDates(sensorsDir, dates, { fs, path, captureOutcome = false, outcomeDates = dates, observationDate, envelope }) {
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
      const content = envelope ? readEnvelopeCacheFile(fs, filePath, envelope) : fs.readFileSync(filePath, 'utf8');
      const readLine = rawLine => {
        const line = envelope ? rawLine.toString('utf8') : rawLine;
        if (!line) return;
        let row;
        try { row = JSON.parse(line); } catch (_) { return; }
        out.push(row);
        daysWithRows.add(date);
      };
      if (envelope) forEachEnvelopeLine(content, envelope, readLine);
      else for (const line of content.split('\n').filter(Boolean)) readLine(line);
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
  let invalidTimestampRows = 0;
  const outcome = new Set(outcomeDates);
  for (const date of dates) {
    const filePath = path.join(sensorsDir, `${date}-sensors.jsonl`);
    const inReport = outcome.has(date);
    let content;
    try {
      content = envelope ? readEnvelopeCacheFile(fs, filePath, envelope) : fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        continue;
      }
      if (envelope) throw err;
      encounteredFault ||= inReport;
      continue;
    }

    const readLine = rawLine => {
      const line = envelope ? rawLine.toString('utf8').trim() : rawLine;
      if (!line) return;
      let row;
      try {
        row = JSON.parse(line);
      } catch (_) {
        encounteredFault ||= inReport;
        return;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        encounteredFault ||= inReport;
        return;
      }
      const timestamp = row.timestamp || row.ts || row.observed_at_utc;
      const milliseconds = typeof timestamp === 'number' ? timestamp
        : typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
      if (!Number.isFinite(milliseconds)) {
        encounteredFault ||= inReport;
        if (inReport) invalidTimestampRows++;
        return;
      }
      const { damaged, usable } = inspectMeasurementMaps(row);
      if (damaged) encounteredFault ||= observationDate ? outcome.has(observationDate(milliseconds)) : inReport;
      if (!usable) return;
      out.push(row);
      daysWithRows.add(date);
    };
    if (envelope) forEachEnvelopeLine(content, envelope, readLine);
    else for (const line of content.split('\n').map(l => l.trim()).filter(Boolean)) readLine(line);
  }

  const acquisition_status = encounteredFault
    ? 'unavailable'
    : (out.length > 0 ? 'available' : 'empty');

  return {
    rows: out,
    expectedDays,
    daysWithRows: daysWithRows.size,
    available: out.length > 0,
    acquisition_status,
    ...(invalidTimestampRows ? { invalidTimestampRows } : {})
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
