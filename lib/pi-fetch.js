'use strict';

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

function fetchWithTimeout(fetchImpl, url, init, timeoutMs, runtimeLifecycle, controllers) {
  const timed = timeoutMs != null && timeoutMs > 0 && typeof AbortController !== 'undefined';
  const controller = (timed || runtimeLifecycle) && typeof AbortController !== 'undefined' ? new AbortController() : null;
  const external = init?.signal;
  const abort = () => controller.abort(external.reason);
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
      return await parseJsonResponse(await (hasInitValues(mergedInit) ? fetchImpl(url, mergedInit) : fetchImpl(url)), runtimeLifecycle);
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
      reject(new PiFetchError('Pi request timed out.', 'PI_TIMEOUT'));
      controller.abort();
    }, timeoutMs);
  });
  // The deadline covers the body too, including transports that ignore abort signals.
  return Promise.race([operation, deadline])
    .finally(() => clearTimeout(timeout));
}

async function parseJsonResponse(response, runtimeLifecycle) {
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
  try { return await response.json(); }
  catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new PiFetchError('Pi response JSON could not be read.', 'PI_BAD_JSON');
  }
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

    const init = requestOptions.init || (method === 'GET' ? null : jsonInit(method, body));
    return fetchWithTimeout(
      currentFetch(fetchImpl),
      buildPiUrl(baseUrl, piPath),
      init,
      requestOptions.timeoutMs,
      runtimeLifecycle,
      controllers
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
