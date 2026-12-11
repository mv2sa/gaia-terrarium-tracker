import { knownProvider } from './providers.js';

const PREFIX = '/api/keeper-ai';
const SERVER_REJECTIONS = Object.freeze({
  provider_output: ['OUTPUT_TRUNCATED', 'INVALID_OUTPUT_JSON', 'INVALID_OUTPUT_PARTS', 'INVALID_OUTPUT_USAGE'],
  schema: ['INVALID_SCHEMA'], citation: ['UNKNOWN_CITATION'], quantity: ['UNSUPPORTED_QUANTITY'], policy: ['POLICY_BOUNDARY']
});

export function sanitizeServerRejection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { stage, reason } = value;
  if (typeof stage !== 'string' || typeof reason !== 'string' || !Object.hasOwn(SERVER_REJECTIONS, stage)
    || !SERVER_REJECTIONS[stage].includes(reason)) return undefined;
  return Object.freeze({ stage, reason });
}

const PREPARATION_REASONS = new Set(['saved_report_changed', 'saved_report_missing', 'saved_report_unavailable',
  'settings_changed', 'restore_changed', 'workspace_changed']);

export function sanitizeServerPreparation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'reason')
    || typeof value.reason !== 'string' || !PREPARATION_REASONS.has(value.reason)) return undefined;
  return Object.freeze({ reason: value.reason });
}

export function clientContractError(message) {
  return Object.assign(new Error(message), { code: 'RESPONSE_INVALID',
    rejection: Object.freeze({ stage: 'client_contract', reason: 'CLIENT_CONTRACT' }) });
}

function retryAfterValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined;
  if (typeof value === 'string' && value.length <= 32 && /^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value))) return value;
  return undefined;
}

// A question cap is absent (null) when the server imposes none. Numeric values are legacy
// servers' caps and stay recognized; undefined, NaN, fractions, negatives and other types are invalid.
const validFollowupCap = value => value === null || (Number.isSafeInteger(value) && value > 0);
export const validRemainingFollowups = value => value === null || (Number.isSafeInteger(value) && value >= 0);
export const validLimits = limits => !limits || typeof limits !== 'object' || Array.isArray(limits)
  || ((!Object.hasOwn(limits, 'followups') || validFollowupCap(limits.followups))
    && (!Object.hasOwn(limits, 'request_bytes') || (Number.isSafeInteger(limits.request_bytes) && limits.request_bytes > 0)));

function statusResponse(data) {
  if (!data || !['configured', 'enabled', 'validated'].every(key => typeof data[key] === 'boolean')
    || (Object.hasOwn(data, 'provider') && !knownProvider(data.provider))
    || !(data.model === null || typeof data.model === 'string')
    || !Number.isInteger(data.daily_limit) || data.daily_limit < 1
    || !Number.isInteger(data.usage?.calls) || data.usage.calls < 0
    || !validLimits(data.limits)) {
    throw clientContractError('Unreadable configuration');
  }
  if ((Object.hasOwn(data, 'validation_state') && !['validated', 'not_tested', 'contract_changed', 'key_changed', 'model_changed'].includes(data.validation_state))
    || (Object.hasOwn(data, 'cooldown_remaining_seconds') && (!Number.isSafeInteger(data.cooldown_remaining_seconds) || data.cooldown_remaining_seconds < 0))) {
    throw clientContractError('Unreadable setup state');
  }
  return data;
}

const REGISTERED_DEMO_SCOPE_PATH = /^\/(?:weekly\/(?:scope|retry|enrichments\/[^/]+(?:\/evidence\/[^/]+)?)|saved-reviews(?:\/[^/]+(?:\/evidence\/[^/]+)?)?|reviews\/[^/]+\/save)$/;

// Setup is installation-wide; review acquisition always pins an explicit enclosure.
export function createKeeperApi({ fetch, apiPathForTerrarium, isDemoMode = () => false }) {
  async function request(path, { scopeId, method = 'GET', body, signal, keepalive = false } = {}) {
    let url = scopeId ? apiPathForTerrarium(`${PREFIX}${path}`, scopeId) : `${PREFIX}${path}`;
    if (scopeId && /^demo-/i.test(scopeId) && !isDemoMode() && REGISTERED_DEMO_SCOPE_PATH.test(path)) {
      url += `${url.includes('?') ? '&' : '?'}workspace=registered`;
    }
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
      try { data = await response.json(); }
      catch { throw Object.assign(clientContractError('Unreadable response'), { status: response.status }); }
      const rejection = sanitizeServerRejection(data?.rejection);
      const preparation = path === '/reviews/prepare' && response.status === 409 && data?.code === 'SNAPSHOT_MISMATCH'
        ? sanitizeServerPreparation(data.preparation) : undefined;
      const earliestExpiry = typeof data?.earliest_expiry_at === 'string' && data.earliest_expiry_at.length <= 64
        && Number.isFinite(Date.parse(data.earliest_expiry_at)) ? data.earliest_expiry_at : undefined;
      if (!response.ok) throw Object.assign(new Error('Keeper request failed'), {
        code: typeof data?.code === 'string' ? data.code.slice(0, 100) : 'REQUEST_FAILED', status: response.status,
        ...(rejection ? { rejection } : {}),
        ...(preparation ? { preparation } : {}),
        ...(earliestExpiry ? { earliest_expiry_at: earliestExpiry } : {}),
        retryAfter: retryAfterValue(data?.retry_after) ?? retryAfterValue(response.headers?.get?.('Retry-After'))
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
    removeKey: ({ signal, provider = 'google' } = {}) => request(`/key?provider=${provider}`, { method: 'DELETE', signal }),
    cachedModels: ({ signal, provider = 'google' } = {}) => request(`/models?provider=${provider}`, { signal }),
    models: ({ signal, provider = 'google' } = {}) => request('/models', { method: 'POST', body: { provider }, signal }),
    test: ({ signal, provider = 'google' } = {}) => request('/test', { method: 'POST', body: { provider }, signal }),
    testCare: ({ signal, provider = 'google' } = {}) => request('/care/test', { method: 'POST', body: { provider }, signal }),
    draftCare: ({ scopeId, body, signal }) => request('/care/draft', { scopeId, method: 'POST', body, signal }),
    compareCare: ({ scopeId, body, signal }) => request('/care/compare', { scopeId, method: 'POST', body, signal }),
    prepare: ({ scopeId, body, signal }) => request('/reviews/prepare', { scopeId, method: 'POST', body, signal }),
    turn: ({ scopeId, reviewId, question, signal }) => request(`/reviews/${encodeURIComponent(reviewId)}/turn`, {
      scopeId, method: 'POST', body: { question, consent: true }, signal
    }),
    evidence: ({ scopeId, reviewId, evidenceId, signal }) => request(`/reviews/${encodeURIComponent(reviewId)}/evidence/${encodeURIComponent(evidenceId)}`, { scopeId, signal }),
    end: ({ scopeId, reviewId }) => request(`/reviews/${encodeURIComponent(reviewId)}`, { scopeId, method: 'DELETE', keepalive: true }),
    weeklySummary: ({ signal } = {}) => request('/weekly/summary', { signal }),
    weeklyScope: ({ scopeId, signal }) => request('/weekly/scope', { scopeId, signal }),
    updateWeeklyScope: ({ scopeId, body, signal }) => request('/weekly/scope', { scopeId, method: 'PUT', body, signal }),
    weeklyEnrichment: ({ scopeId, revisionId, signal }) => request(`/weekly/enrichments/${encodeURIComponent(revisionId)}`, { scopeId, signal }),
    weeklyEnrichmentEvidence: ({ scopeId, revisionId, evidenceId, signal }) => request(`/weekly/enrichments/${encodeURIComponent(revisionId)}/evidence/${encodeURIComponent(evidenceId)}`, { scopeId, signal }),
    retryWeeklyEnrichment: ({ scopeId, body, signal }) => request('/weekly/retry', { scopeId, method: 'POST', body, signal }),
    saveReviewTurn: ({ scopeId, reviewId, turnIndex, signal }) => request(`/reviews/${encodeURIComponent(reviewId)}/save`, { scopeId, method: 'POST', body: { turn_index: turnIndex }, signal }),
    listSavedReviews: ({ scopeId, signal }) => request('/saved-reviews', { scopeId, signal }),
    readSavedReview: ({ scopeId, saveId, signal }) => request(`/saved-reviews/${encodeURIComponent(saveId)}`, { scopeId, signal }),
    savedReviewEvidence: ({ scopeId, saveId, evidenceId, signal }) => request(`/saved-reviews/${encodeURIComponent(saveId)}/evidence/${encodeURIComponent(evidenceId)}`, { scopeId, signal })
  });
}
