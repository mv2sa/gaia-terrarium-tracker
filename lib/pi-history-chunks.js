'use strict';

const { civilDateAdd, listIntersectingCivilDates } = require('./trend-window');
const { waitForAllStarted } = require('./runtime-fanout');

// Per-chunk deadline for the report progress lane's bounded Pi range reads. Matches the report
// telemetry Pi read budget (REPORT_PI_TIMEOUT_MS) so a stalled chunk degrades to unavailable
// instead of pinning the whole report; it is a per-chunk budget, never a total report timeout.
const PI_HISTORY_CHUNK_TIMEOUT_MS = 15_000;

// The Pi compares ISO text and its synchronized cache partitions by the written date.
// Any ISO offset has magnitude below 24 hours. These UTC dates therefore contain every
// spelling of an eligible instant, including the exact endpoint used for coverage.
function reportPiStorageDates(window) {
  if (window.mode !== 'evidence_load') return null;
  const dayMs = 86400000;
  return listIntersectingCivilDates(window.start_ms - dayMs, window.end_ms + dayMs, 'Etc/UTC');
}

// Keep adjacent chunks disjoint and report progress on the requested local dates.
// Widen only the outer query bounds. The sensor service filters the result by instant.
function computePiHistoryChunks(window, options = {}) {
  const startDate = window.civil_start_date;
  const endDatePlusOne = civilDateAdd(window.civil_end_date, 1);
  const storageDates = reportPiStorageDates(window);
  const widenedStart = storageDates ? storageDates[0] : `${startDate}T00:00:00`;
  const widenedEnd = storageDates ? civilDateAdd(storageDates.at(-1), 1)
    : `${endDatePlusOne}T00:00:${options.includeEndBoundary ? '01' : '00'}`;

  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDatePlusOne}T00:00:00Z`);
  const rangeDays = Math.max(1, Math.round((endMs - startMs) / 86400000));
  const chunkDays = Math.max(1, Math.ceil(rangeDays / 30));

  const chunks = [];
  let curr = startDate;
  while (curr < endDatePlusOne) {
    const next = civilDateAdd(curr, chunkDays);
    const isFirst = chunks.length === 0;
    if (next >= endDatePlusOne) {
      chunks.push({
        startISO: isFirst ? widenedStart : `${curr}T00:00:00`,
        endISO: widenedEnd,
        cursorDate: window.civil_end_date,
        isLast: true
      });
      break;
    } else {
      chunks.push({
        startISO: isFirst ? widenedStart : `${curr}T00:00:00`,
        endISO: `${next}T00:00:00`,
        cursorDate: civilDateAdd(next, -1),
        isLast: false
      });
      curr = next;
    }
  }
  return { widenedStart, widenedEnd, chunks };
}

async function collectPiHistoryChunks({ terrariumParam, referenceZoneId, window, options = {}, readPi }) {
  const { widenedStart, widenedEnd, chunks } = computePiHistoryChunks(window, options);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  let ambientFailed = false;

  // Non-progress callers (unrelated trend/history reads) keep the original single unpaginated
  // fetch, so their behavior and Pi compatibility are untouched.
  if (!onProgress) {
    const hasOpts = Boolean(options.chunkTimeoutMs !== undefined || options.signal || options.envelope);
    const readRange = (id, start, end) => hasOpts
      ? readPi(id, start, end, {
          ...(options.chunkTimeoutMs !== undefined ? { timeoutMs: options.chunkTimeoutMs } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.envelope ? { envelope: options.envelope } : {})
        })
      : readPi(id, start, end);
    const [terrarium, ambient] = await waitForAllStarted([
      () => readRange(terrariumParam, widenedStart, widenedEnd),
      async () => {
        if (!referenceZoneId) return [];
        try {
          return await readRange(referenceZoneId, widenedStart, widenedEnd);
        } catch (_) {
          ambientFailed = true;
          return [];
        }
      }
    ]);
    return { terrarium, ambient, widenedStart, widenedEnd, ambientFailed };
  }

  // Report progress lane only. Each Pi GET keeps its own chunk-local half-open bounds, but every
  // progress event spans the whole selected range so the percentage reflects overall scan
  // position (cursor_date) rather than the individual chunk.
  const yieldFn = typeof options.yieldEventLoop === 'function'
    ? options.yieldEventLoop
    : () => new Promise(resolve => setImmediate(resolve));
  const chunkTimeoutMs = options.chunkTimeoutMs !== undefined
    ? options.chunkTimeoutMs
    : (options.summary || options.readMode === 'summary' ? 0 : PI_HISTORY_CHUNK_TIMEOUT_MS);
  const readChunk = (terrariumId, chunk) => readPi(terrariumId, chunk.startISO, chunk.endISO,
    (options.signal || options.envelope)
      ? { timeoutMs: chunkTimeoutMs, ...(options.signal ? { signal: options.signal } : {}), ...(options.envelope ? { envelope: options.envelope } : {}) }
      : { timeoutMs: chunkTimeoutMs });
  const emitProgress = (target, rows, chunk, failed = false) => {
    onProgress({
      rowCount: rows.length,
      currentTimestamp: failed ? null : chunk.cursorDate,
      startISO: widenedStart,
      endISO: widenedEnd,
      hasMore: failed ? false : !chunk.isLast,
      cursor_date: failed ? null : chunk.cursorDate,
      target,
      terrariumId: target === 'reference' ? referenceZoneId : terrariumParam,
      ...(failed ? { failed: true } : {})
    });
  };

  const terrariumRows = [];
  const ambientRows = [];

  for (const chunk of chunks) {
    if (options.signal?.aborted) throw Object.assign(new Error('Pi sensor history request was cancelled.'), { code: 'SENSOR_HISTORY_CANCELLED' });
    // Enclosure and reference advance in lockstep per chunk so both cursors move together. A
    // reference failure is contained here and never interrupts the enclosure scan.
    const [enclosureRows, referenceOutcome] = await waitForAllStarted([
      () => readChunk(terrariumParam, chunk),
      async () => {
        if (!referenceZoneId || ambientFailed) return { skipped: true };
        try {
          return { ok: true, rows: await readChunk(referenceZoneId, chunk) };
        } catch (_) {
          return { ok: false };
        }
      }
    ]);

    if (Array.isArray(enclosureRows)) terrariumRows.push(...enclosureRows);
    emitProgress('enclosure', terrariumRows, chunk);

    if (referenceZoneId && !ambientFailed) {
      if (referenceOutcome && referenceOutcome.ok) {
        if (Array.isArray(referenceOutcome.rows)) ambientRows.push(...referenceOutcome.rows);
        emitProgress('reference', ambientRows, chunk);
      } else {
        ambientFailed = true;
        // Discard any partial reference rows; only enclosure data is published.
        ambientRows.length = 0;
        emitProgress('reference', [], chunk, true);
      }
    }

    await yieldFn();
  }

  return { terrarium: terrariumRows, ambient: ambientRows, widenedStart, widenedEnd, ambientFailed };
}

module.exports = {
  reportPiStorageDates,
  computePiHistoryChunks,
  collectPiHistoryChunks
};
