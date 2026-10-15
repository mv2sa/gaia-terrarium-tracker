const MAX_ERROR_BODY_BYTES = 4096;
const RANGE_ERROR_CODE = 'DATA_REPORT_RANGE_INVALID';
const ERROR_CODES = Object.freeze({
  400: [RANGE_ERROR_CODE],
  409: ['REPORT_IN_PROGRESS', 'REPORT_GENERATION_IN_PROGRESS'],
  503: ['REPORT_SAVE_FAILED', 'REPORT_SAVE_UNCERTAIN']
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
    const decoder = new TextDecoder();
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

function safeErrorCode(value, status) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  return keys.length === 2 && keys.includes('error') && keys.includes('code')
    && typeof value.error === 'string' && value.error.length > 0
    && ERROR_CODES[status]?.includes(value.code) ? value.code : null;
}

async function decodeResponse(fetch, apiPathForTerrarium, path, scopeId, params, signal, failureMessage, method = 'GET') {
  let response;
  try {
    response = await fetch(buildReportUrl(path, scopeId, params, apiPathForTerrarium), { signal, method });
  } catch {
    throw new Error(failureMessage);
  }
  if (!response?.ok) {
    if (method === 'POST' && ERROR_CODES[response?.status]) {
      const errorBody = await readBoundedErrorJson(response, signal);
      const code = safeErrorCode(errorBody, response.status);
      if (!signal?.aborted && code) {
        throw Object.assign(new Error(code === RANGE_ERROR_CODE ? 'The requested report range is invalid.' : failureMessage), { code });
      }
    }
    throw new Error(failureMessage);
  }
  try {
    return await response.json();
  } catch {
    throw new Error('The Reports response could not be read.');
  }
}

export function createReportRequests({ fetch, apiPathForTerrarium }) {
  if (typeof fetch !== 'function') throw new TypeError('Reports requests require fetch.');
  if (typeof apiPathForTerrarium !== 'function') throw new TypeError('Reports requests require apiPathForTerrarium.');

  /** @returns {Promise<{contract_version: string, scope: {id: string, kind: string}, status: 'saved'|'synthetic', saved_at: string|null, report: object}>} */
  function requestReport({ scopeId, range = {}, sections = {}, reportId, signal } = {}) {
    const params = new URLSearchParams();
    if (reportId != null) params.set('reportId', String(reportId));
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
      'Reports could not be generated for this scope.', 'POST');
  }

  /** @returns {Promise<{contract_version: string, scope: {id: string, kind: string}, status: 'saved'|'absent', saved_at: string|null, report: object|null}>} */
  function requestLatestReport({ scopeId, signal } = {}) {
    return decodeResponse(fetch, apiPathForTerrarium, '/api/reports/latest', scopeId, new URLSearchParams(), signal,
      'The saved report could not be loaded for this enclosure.');
  }

  function requestReportProgress({ scopeId, reportId, signal } = {}) {
    const params = new URLSearchParams();
    if (reportId != null) params.set('reportId', String(reportId));
    return decodeResponse(fetch, apiPathForTerrarium, '/api/reports/progress', scopeId, params, signal,
      'Reports progress is unavailable.');
  }

  return { requestReport, requestLatestReport, requestReportProgress };
}
