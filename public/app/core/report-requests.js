const MAX_ERROR_BODY_BYTES = 4096;
const RANGE_ERROR_CODE = 'DATA_REPORT_RANGE_INVALID';
const restoredResponses = new WeakSet();
const latestActivityResponses = new WeakMap();
export const latestResponseActivity = value => (value !== null && typeof value === 'object' ? latestActivityResponses.get(value) || null : null);
export function markLatestResponseActivity(value, activity) {
  if (value !== null && typeof value === 'object' && activity && typeof activity === 'object') {
    latestActivityResponses.set(value, activity);
  }
  return value;
}
export const isRestoredReadOnlyResponse = value => value !== null && typeof value === 'object' && restoredResponses.has(value);
const ERROR_CODES = Object.freeze({
  'POST /api/reports': {
    400: [RANGE_ERROR_CODE, 'REPORT_SCOPE_REQUIRED'],
    403: ['RESTORED_INSTALLATION_READ_ONLY'],
    404: ['REPORT_SCOPE_UNAVAILABLE'],
    409: ['REPORT_IN_PROGRESS', 'REPORT_GENERATION_IN_PROGRESS'],
    500: ['REPORT_GENERATION_FAILED', 'REPORT_VALIDATION_FAILED'],
    503: ['REPORT_GENERATION_BUSY', 'REPORT_SAVE_FAILED', 'REPORT_SAVE_TOO_LARGE', 'REPORT_SAVE_UNCERTAIN',
      'REPORT_RESTORE_BLOCKED', 'RESIDENT_CONTEXT_UNAVAILABLE', 'RESIDENT_CONTEXT_AMBIGUOUS']
  },
  'GET /api/reports': {
    400: [RANGE_ERROR_CODE, 'REPORT_SCOPE_REQUIRED'],
    404: ['REPORT_SCOPE_UNAVAILABLE'],
    500: ['REPORT_GENERATION_FAILED', 'REPORT_VALIDATION_FAILED'],
    503: ['REPORT_GENERATION_BUSY', 'REPORT_RESTORE_BLOCKED', 'RESIDENT_CONTEXT_UNAVAILABLE', 'RESIDENT_CONTEXT_AMBIGUOUS', 'REPORT_DEMO_UNAVAILABLE']
  },
  'GET /api/reports/latest': {
    400: ['REPORT_SCOPE_REQUIRED'],
    404: ['REPORT_SCOPE_UNAVAILABLE'],
    503: ['REPORT_LATEST_UNAVAILABLE', 'REPORT_RESTORE_BLOCKED']
  }
});

function cancelReader(reader) {
  try { Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
}

function buildReportUrl(path, scopeId, params, apiPathForTerrarium) {
  params.set('terrarium', scopeId == null ? '' : String(scopeId));
  return apiPathForTerrarium(`${path}?${params.toString()}`, scopeId);
}

async function readBoundedErrorJson(response, signal) {
  if (signal?.aborted) return null;
  let contentLength;
  try { contentLength = response.headers?.get?.('content-length'); } catch { return null; }
  if (/^\d+$/.test(contentLength || '') && Number(contentLength) > MAX_ERROR_BODY_BYTES) return null;
  let reader;
  try { reader = response.body?.getReader?.(); } catch { return null; }
  if (!reader) return null;

  const read = (async () => {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!ArrayBuffer.isView(value)) {
        cancelReader(reader);
        return null;
      }
      bytes += value.byteLength;
      if (bytes > MAX_ERROR_BODY_BYTES) {
        cancelReader(reader);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  })();

  let onAbort;
  const aborted = signal ? new Promise(resolve => {
    onAbort = () => {
      cancelReader(reader);
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  }) : null;
  try {
    const value = await (aborted ? Promise.race([read, aborted]) : read);
    return signal?.aborted ? null : value;
  } catch {
    return null;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch {}
  }
}

function safeErrorCode(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  return keys.length === 2 && keys.includes('error') && keys.includes('code')
    && typeof value.error === 'string' && value.error.length > 0
    && allowed.includes(value.code) ? value.code : null;
}

async function decodeResponse(fetch, apiPathForTerrarium, path, scopeId, params, signal, failureMessage, method = 'GET') {
  let response;
  try {
    response = await fetch(buildReportUrl(path, scopeId, params, apiPathForTerrarium), { signal, method });
  } catch {
    throw new Error(failureMessage);
  }
  if (!response?.ok) {
    const fail = (message, code) => {
      const error = new Error(message);
      if (code) error.code = code;
      if (path === '/api/reports/latest' && response?.headers?.get?.('x-gaia-restored-mode') === 'read-only') restoredResponses.add(error);
      return error;
    };
    const allowed = ERROR_CODES[`${method} ${path}`]?.[response?.status];
    if (allowed) {
      const errorBody = await readBoundedErrorJson(response, signal);
      const code = safeErrorCode(errorBody, allowed);
      if (!signal?.aborted && code) {
        throw fail(code === RANGE_ERROR_CODE ? 'The requested report range is invalid.' : failureMessage, code);
      }
    }
    throw fail(failureMessage);
  }
  try {
    const payload = await response.json();
    if (path === '/api/reports/latest' && response.headers?.get?.('x-gaia-restored-mode') === 'read-only'
      && payload && typeof payload === 'object') restoredResponses.add(payload);
    if (path === '/api/reports/latest' && payload && typeof payload === 'object') {
      const reportGenerating = response.headers?.get?.('x-gaia-report-generating') || '';
      const weeklyGenerating = response.headers?.get?.('x-gaia-weekly-generating') || '';
      if (reportGenerating || weeklyGenerating) markLatestResponseActivity(payload, {
        reportGenerating: Boolean(reportGenerating),
        reportId: reportGenerating && reportGenerating !== '1' ? reportGenerating : null,
        weeklyGenerating: Boolean(weeklyGenerating),
        weeklyWeek: weeklyGenerating && weeklyGenerating !== '1' ? weeklyGenerating : null
      });
    }
    return payload;
  } catch {
    throw Object.assign(new Error('The Reports response could not be read.'), { code: 'REPORT_RESPONSE_UNREADABLE' });
  }
}

export function createReportRequests({ fetch, apiPathForTerrarium }) {
  if (typeof fetch !== 'function') throw new TypeError('Reports requests require fetch.');
  if (typeof apiPathForTerrarium !== 'function') throw new TypeError('Reports requests require apiPathForTerrarium.');

  /** The server receipt's report_id, not the query string, correlates a completed POST. */
  function requestReport({ scopeId, range = {}, sections = {}, reportId, signal, readOnly = false } = {}) {
    const params = new URLSearchParams();
    if (!readOnly && reportId != null) params.set('reportId', String(reportId));
    if (range.startDate && range.endDate) {
      params.set('startDate', range.startDate);
      params.set('endDate', range.endDate);
    } else if (range.timeframe != null) {
      params.set('timeframe', String(range.timeframe));
    }
    for (const [key, selected] of Object.entries(sections)) {
      params.set(key, String(Boolean(selected)));
    }
    return decodeResponse(fetch, apiPathForTerrarium, '/api/reports', scopeId, params, signal,
      'Reports could not be generated for this scope.', readOnly ? 'GET' : 'POST');
  }
  const requestReadOnlyReport = options => requestReport({ ...options, readOnly: true });

  /** @returns {Promise<{contract_version: string, scope: {id: string, kind: string}, status: 'saved'|'absent', saved_at: string|null, report: object|null}>} */
  function requestLatestReport({ scopeId, signal } = {}) {
    return decodeResponse(fetch, apiPathForTerrarium, '/api/reports/latest', scopeId, new URLSearchParams(), signal,
      'The saved report could not be loaded for this enclosure.');
  }

  // v2 binds active/terminal metadata to scope + report_id; callers validate both.
  function requestReportProgress({ scopeId, reportId, signal } = {}) {
    const params = new URLSearchParams();
    if (reportId != null) params.set('reportId', String(reportId));
    return decodeResponse(fetch, apiPathForTerrarium, '/api/reports/progress', scopeId, params, signal,
      'Reports progress is unavailable.');
  }

  function requestWeeklyReport({ scopeId, revision, signal, registeredWorkspace }) {
    const params = new URLSearchParams({ archive: 'weekly' });
    if (registeredWorkspace && scopeId?.startsWith('demo-')) params.set('workspace', 'registered');
    if (revision !== undefined) params.set('revision', revision);
    return decodeResponse(fetch, apiPathForTerrarium, '/api/reports', scopeId, params, signal, 'Weekly reports are unavailable.');
  }
  return { requestReport, requestReadOnlyReport, requestLatestReport, requestReportProgress, requestWeeklyReport };
}
