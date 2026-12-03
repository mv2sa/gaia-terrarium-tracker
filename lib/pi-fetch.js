'use strict';

const { finished: streamFinished } = require('stream/promises');

const DEFAULT_PI_API_URL = '';

class PiFetchError extends Error {
  constructor(message, code = 'PI_FETCH_FAILED', status = null) {
    super(message);
    this.name = 'PiFetchError';
    this.code = code;
    this.status = status;
  }
}

function normalizeBaseUrl(baseUrl = DEFAULT_PI_API_URL) {
  if (baseUrl === undefined || baseUrl === null) return DEFAULT_PI_API_URL;
  return String(baseUrl).trim().replace(/\/+$/, '');
}

function normalizePiPath(piPath) {
  if (typeof piPath !== 'string' || !piPath.trim()) {
    throw new PiFetchError('Pi request path is required.', 'INVALID_PI_PATH');
  }
  return piPath.startsWith('/') ? piPath : `/${piPath}`;
}

function piOfflinePayload(message = 'Pi sensors offline') {
  return { error: message, code: 'PI_OFFLINE' };
}

function buildPiUrl(baseUrl, piPath) {
  return `${normalizeBaseUrl(baseUrl)}${normalizePiPath(piPath)}`;
}

function currentFetch(fetchImpl) {
  const impl = fetchImpl || global.fetch;
  if (typeof impl !== 'function') {
    throw new PiFetchError('No fetch implementation is available for Pi requests.', 'FETCH_UNAVAILABLE');
  }
  return impl;
}

function hasInitValues(init) {
  return init && Object.keys(init).length > 0;
}

function fetchWithTimeout(fetchImpl, url, init, timeoutMs, runtimeLifecycle, controllers, options) {
  const timed = timeoutMs != null && timeoutMs > 0 && typeof AbortController !== 'undefined';
  const external = init?.signal;
  const controller = (timed || runtimeLifecycle || external) && typeof AbortController !== 'undefined' ? new AbortController() : null;
  const abort = () => controller?.abort(external?.reason);
  let responseStatus = null;
  const execute = async () => {
    if (controller) {
      controllers.add(controller);
      if (external) {
        external.addEventListener('abort', abort, { once: true });
        if (external.aborted) abort();
      }
    }
    try {
      const mergedInit = controller ? { ...(init || {}), signal: controller.signal } : init;
      const response = await (hasInitValues(mergedInit) ? fetchImpl(url, mergedInit) : fetchImpl(url));
      responseStatus = response.status;
      return await parseJsonResponse(response, runtimeLifecycle, options);
    } finally {
      if (controller) {
        controllers.delete(controller);
        external?.removeEventListener('abort', abort);
      }
    }
  };
  // Reserve the real transport/body owner before racing its caller-facing budget.
  // A timeout or abort is only a cancellation request, never evidence of settlement.
  const operation = runtimeLifecycle ? runtimeLifecycle.run('pi-transport', execute) : execute();
  if (!timed) return operation;
  let timeout;
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      reject(new PiFetchError('Pi request timed out.', 'PI_TIMEOUT', responseStatus));
      controller.abort();
    }, timeoutMs);
  });
  // The deadline covers the body too, including transports that ignore abort signals.
  return Promise.race([operation, deadline])
    .finally(() => clearTimeout(timeout));
}

async function parseJsonResponse(response, runtimeLifecycle, options) {
  const envelope = options?.envelope;
  if (!response.ok) {
    // Error headers do not mean the transport is finished. Dispose rather than
    // buffering an arbitrary error body, retaining ownership until cancellation
    // actually settles (including when the caller's deadline has already fired).
    try { if (response.body) await response.body.cancel(); }
    catch (_) {
      runtimeLifecycle?.reportFailure('pi-body-disposal');
      throw new PiFetchError('Pi response body disposal failed.', 'PI_BODY_DISPOSAL_FAILED', response.status);
    }
    throw new PiFetchError(`Pi responded with status ${response.status}`, 'PI_BAD_STATUS', response.status);
  }

  if (envelope) {
    let rawText;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const bytes = boundedByteView(value);
          if (!bytes) throw new PiFetchError('Pi stream yielded a non-byte chunk.', 'SENSOR_HISTORY_SOURCE_UNSUPPORTED_BODY');
          envelope.trackBytes(bytes.byteLength);
          chunks.push(bytes);
        }
      } catch (err) {
        try { await reader.cancel(); } catch (_) { /* ignore */ }
        throw err;
      }
      rawText = Buffer.concat(chunks).toString('utf8');
    } else if (response.body && typeof response.body.on === 'function' && typeof response.body.destroy === 'function') {
      const completion = streamFinished(response.body).catch(() => undefined);
      response.body.destroy();
      await completion;
      throw new PiFetchError('Pi stream body type cannot provide bounded summary reads.', 'SENSOR_HISTORY_SOURCE_UNSUPPORTED_BODY', response.status);
    } else {
      if (typeof response.body?.cancel === 'function') {
        try { await response.body.cancel(); }
        catch (_) {
          runtimeLifecycle?.reportFailure('pi-body-disposal');
          throw new PiFetchError('Pi response body disposal failed.', 'PI_BODY_DISPOSAL_FAILED', response.status);
        }
      }
      throw new PiFetchError('Pi response does not expose a bounded streaming body.', 'SENSOR_HISTORY_SOURCE_UNBOUNDED', response.status);
    }

    countTopLevelArrayRows(rawText, envelope);
    let data;
    try { data = JSON.parse(rawText); }
    catch (_) {
      throw new PiFetchError('Pi response JSON could not be read.', 'PI_BAD_JSON');
    }
    return data;
  }

  try { return await response.json(); }
  catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new PiFetchError('Pi response JSON could not be read.', 'PI_BAD_JSON');
  }
}

function boundedByteView(value) {
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') return Buffer.from(value);
  return null;
}

function countTopLevelArrayRows(text, envelope) {
  let start = 0;
  while (start < text.length && /\s/.test(text[start])) start += 1;
  if (text[start] !== '[') {
    throw new PiFetchError('Pi history payload must be a JSON array.', 'SENSOR_HISTORY_SOURCE_INVALID');
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  let hasCurrentItem = false;
  let rows = 0;
  const charge = () => {
    rows += 1;
    envelope.trackRows(1);
  };

  for (let index = start + 1; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      if (depth === 0) hasCurrentItem = true;
      inString = true;
    } else if (character === '{' || character === '[') {
      if (depth === 0) hasCurrentItem = true;
      depth += 1;
    } else if (character === '}' || (character === ']' && depth > 0)) {
      if (depth > 0) depth -= 1;
    } else if (character === ',' && depth === 0) {
      if (hasCurrentItem) charge();
      hasCurrentItem = false;
    } else if (character === ']' && depth === 0) {
      if (hasCurrentItem) charge();
      return rows;
    } else if (depth === 0 && !/\s/.test(character)) {
      hasCurrentItem = true;
    }
  }
  // Syntax validity is still JSON.parse's responsibility; this scan only preflights row count.
  if (hasCurrentItem) charge();
  return rows;
}

function jsonInit(method, body) {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  };
}

function createPiClient(options = {}) {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const fetchImpl = options.fetchImpl;
  const fixtureResolver = options.fixtureResolver;
  const defaultLive = options.live;
  const runtimeLifecycle = options.runtimeLifecycle;
  const controllers = new Set();
  runtimeLifecycle?.registerCancellation('pi-transports', () => {
    for (const controller of controllers) controller.abort();
  });

  async function requestJson(piPath, requestOptions = {}) {
    const execute = () => resolveRequest(piPath, requestOptions);
    return runtimeLifecycle ? runtimeLifecycle.run('pi-request', execute) : execute();
  }

  async function resolveRequest(piPath, requestOptions) {
    const method = requestOptions.method || 'GET';
    const body = requestOptions.body;
    const live = requestOptions.live !== undefined ? requestOptions.live : defaultLive;
    if (live === false && !fixtureResolver) {
      throw new PiFetchError('Live Pi calls are disabled for this request.', 'PI_LIVE_DISABLED');
    }
    if (fixtureResolver) {
      const fixture = await fixtureResolver({
        path: normalizePiPath(piPath),
        method,
        body
      });
      if (fixture !== undefined) return fixture;
      if (live === false) {
        throw new PiFetchError('Live Pi calls are disabled for this request.', 'PI_LIVE_DISABLED');
      }
    }

    let init = requestOptions.init || (method === 'GET' ? null : jsonInit(method, body));
    if (requestOptions.signal) {
      init = init ? { ...init, signal: requestOptions.signal } : { signal: requestOptions.signal };
    }
    return fetchWithTimeout(
      currentFetch(fetchImpl),
      buildPiUrl(baseUrl, piPath),
      init,
      requestOptions.timeoutMs,
      runtimeLifecycle,
      controllers,
      { envelope: requestOptions.envelope }
    );
  }

  return {
    baseUrl,
    url: (piPath) => buildPiUrl(baseUrl, piPath),
    getJson: (piPath, requestOptions = {}) => requestJson(piPath, { ...requestOptions, method: 'GET' }),
    postJson: (piPath, body, requestOptions = {}) => requestJson(piPath, { ...requestOptions, method: 'POST', body }),
    putJson: (piPath, body, requestOptions = {}) => requestJson(piPath, { ...requestOptions, method: 'PUT', body }),
    requestJson
  };
}

module.exports = {
  DEFAULT_PI_API_URL,
  PiFetchError,
  buildPiUrl,
  createPiClient,
  normalizeBaseUrl,
  normalizePiPath,
  piOfflinePayload
};
