const PREFIX = '/api/keeper-ai';

function statusResponse(data) {
  if (!data || !['configured', 'enabled', 'validated'].every(key => typeof data[key] === 'boolean')
    || !(data.model === null || typeof data.model === 'string')
    || !Number.isInteger(data.daily_limit) || data.daily_limit < 1
    || !Number.isInteger(data.usage?.calls) || data.usage.calls < 0) {
    throw Object.assign(new Error('Unreadable configuration'), { code: 'RESPONSE_INVALID' });
  }
  return data;
}

// Setup is installation-wide; review acquisition always pins an explicit enclosure.
export function createKeeperApi({ fetch, apiPathForTerrarium }) {
  async function request(path, { scopeId, method = 'GET', body, signal, keepalive = false } = {}) {
    const url = scopeId ? apiPathForTerrarium(`${PREFIX}${path}`, scopeId) : `${PREFIX}${path}`;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) controller.abort();
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => {
      controller.abort(); reject(Object.assign(new Error('Request deadline'), { code: 'TIMEOUT' }));
    }, 120000); });
    const acquire = async () => {
      const response = await fetch(url, { method, signal: controller.signal, cache: 'no-store', keepalive,
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
      if (response.ok && response.status === 204) return null;
      let data;
      try { data = await response.json(); } catch { throw Object.assign(new Error('Unreadable response'), { code: 'RESPONSE_INVALID' }); }
      if (!response.ok) throw Object.assign(new Error('Keeper request failed'), {
        code: typeof data?.code === 'string' ? data.code.slice(0, 100) : 'REQUEST_FAILED', status: response.status,
        retryAfter: data?.retry_after ?? response.headers?.get?.('Retry-After') ?? undefined
      });
      return data;
    };
    try { return await Promise.race([acquire(), timeout]); }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }
  return Object.freeze({
    status: async options => statusResponse(await request('/status', options)),
    settings: async options => statusResponse(await request('/settings', options)),
    updateSettings: (body, { signal } = {}) => request('/settings', { method: 'PUT', body, signal }),
    saveKey: (body, { signal } = {}) => request('/key', { method: 'PUT', body, signal }),
    removeKey: ({ signal } = {}) => request('/key', { method: 'DELETE', signal }),
    models: ({ signal } = {}) => request('/models', { method: 'POST', body: {}, signal }),
    test: ({ signal } = {}) => request('/test', { method: 'POST', body: {}, signal }),
    prepare: ({ scopeId, body, signal }) => request('/reviews/prepare', { scopeId, method: 'POST', body, signal }),
    turn: ({ scopeId, reviewId, question, signal }) => request(`/reviews/${encodeURIComponent(reviewId)}/turn`, {
      scopeId, method: 'POST', body: { question, consent: true }, signal
    }),
    evidence: ({ scopeId, reviewId, evidenceId, signal }) => request(`/reviews/${encodeURIComponent(reviewId)}/evidence/${encodeURIComponent(evidenceId)}`, { scopeId, signal }),
    end: ({ scopeId, reviewId }) => request(`/reviews/${encodeURIComponent(reviewId)}`, { scopeId, method: 'DELETE', keepalive: true })
  });
}
