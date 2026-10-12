const MAX_ERROR_BODY_BYTES = 4096;
const RANGE_ERROR_CODE = 'DATA_REPORT_RANGE_INVALID';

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

function isRangeErrorResponse(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 2 && keys.includes('error') && keys.includes('code')
    && typeof value.error === 'string' && value.error.length > 0
    && value.code === RANGE_ERROR_CODE;
}

async function decodeResponse(fetch, apiPathForTerrarium, path, scopeId, params, signal, failureMessage, allowRangeError = false) {
  let response;
  try {
    response = await fetch(buildReportUrl(path, scopeId, params, apiPathForTerrarium), { signal });
  } catch {
    throw new Error(failureMessage);
  }
  if (!response?.ok) {
    if (allowRangeError && response?.status === 400) {
      const errorBody = await readBoundedErrorJson(response, signal);
      if (!signal?.aborted && isRangeErrorResponse(errorBody)) {
        throw Object.assign(new Error('The requested report range is invalid.'), { code: RANGE_ERROR_CODE });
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
      'Reports could not be generated for this scope.', true);
  }

  function requestReportProgress({ scopeId, reportId, signal } = {}) {
    const params = new URLSearchParams();
    if (reportId != null) params.set('reportId', String(reportId));
    return decodeResponse(fetch, apiPathForTerrarium, '/api/reports/progress', scopeId, params, signal,
      'Reports progress is unavailable.');
  }

  return { requestReport, requestReportProgress };
}
