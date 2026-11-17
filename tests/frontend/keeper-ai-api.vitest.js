import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientContractError, createKeeperApi, sanitizeServerPreparation, sanitizeServerRejection } from '../../public/app/features/keeper-ai/api.js';
import { keeperError, keeperPreparationError, limitsText, manifestHtml, turnHtml, usageText, validatePrepared, validateTurn } from '../../public/app/features/keeper-ai/presentation.js';
import { evidenceHtml } from '../../public/app/features/keeper-ai/evidence.js';
import { createDemoKeeperApi } from '../../public/app/features/keeper-ai/demo.js';
import { report, snapshot } from './helpers/reports-test-context.js';

const apiWith = fetch => createKeeperApi({ fetch, apiPathForTerrarium: (path, scope) => `${path}?terrarium=${encodeURIComponent(scope)}` });
const status = { configured: true, enabled: false, validated: false, model: null, model_name: null, daily_limit: 20,
  usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0 },
  limits: { input_tokens: 16000, output_tokens: 2000, followups: 10, idle_minutes: 30, lifetime_minutes: 120 } };
const REJECTIONS = [
  ['provider_output', 'OUTPUT_TRUNCATED', 'The model reached the response limit before finishing. Nothing was shown.'],
  ['provider_output', 'INVALID_OUTPUT_JSON', 'The model response could not be read as the required report format and was not shown.'],
  ['provider_output', 'INVALID_OUTPUT_PARTS', 'The model response did not contain a readable report and was not shown.'],
  ['provider_output', 'INVALID_OUTPUT_USAGE', 'The response usage information could not be validated. Nothing was shown.'],
  ['schema', 'INVALID_SCHEMA', 'The response did not match the required report format and was not shown.'],
  ['citation', 'UNKNOWN_CITATION', 'The response cited evidence that is not in this report and was not shown.'],
  ['quantity', 'UNSUPPORTED_QUANTITY', 'The response included a value that could not be matched to its cited evidence and was not shown.'],
  ['policy', 'POLICY_BOUNDARY', 'The response crossed the monitoring-only boundary and was not shown.']
];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Keeper API bounded response handling', () => {
  it.each(['saved_report_changed', 'saved_report_missing', 'saved_report_unavailable', 'settings_changed', 'restore_changed', 'workspace_changed'])('allows only the static preparation reason %s on prepare 409 SNAPSHOT_MISMATCH', async reason => {
    const raw = 'RAW_SENTINEL_PRIVATE_CONTEXT';
    const payload = { code: 'SNAPSHOT_MISMATCH', message: raw, preparation: { reason, error: raw, path: raw, question: raw } };
    let error;
    try { await apiWith(async () => ({ ok: false, status: 409, json: async () => payload })).prepare({ scopeId: 'orchard', body: {} }); }
    catch (caught) { error = caught; }
    expect(error.preparation).toEqual({ reason });
    expect(Object.keys(error.preparation)).toEqual(['reason']);
    expect(Object.isFrozen(error.preparation)).toBe(true);
    expect(error.preparation).not.toBe(payload.preparation);
    expect(JSON.stringify(error)).not.toContain(raw);
    expect(keeperPreparationError(error).message).not.toContain(raw);
    expect(keeperPreparationError(error).message).toContain('Your question and notes choice are unchanged.');
  });

  it.each([undefined, null, [], 'RAW_SENTINEL', {}, { reason: 'RAW_SENTINEL' }, { reason: 'Saved_report_changed' },
    { reason: '__proto__' }, { reason: {} }, { reason: ['saved_report_changed'] }, Object.create({ reason: 'saved_report_changed' })])('drops unknown or unsafe preparation metadata %j', async preparation => {
    let error;
    try { await apiWith(async () => ({ ok: false, status: 409, json: async () => ({ code: 'SNAPSHOT_MISMATCH', preparation }) })).prepare({ scopeId: 'orchard', body: {} }); }
    catch (caught) { error = caught; }
    expect(sanitizeServerPreparation(preparation)).toBeUndefined();
    expect(error).not.toHaveProperty('preparation');
    expect(keeperPreparationError(error)).toMatchObject({ reload: true });
    expect(keeperPreparationError(error).message).toContain('could not be matched');
    expect(keeperPreparationError(error).message).not.toContain('RAW_SENTINEL');
  });

  it.each([['prepare', 400, 'SNAPSHOT_MISMATCH'], ['prepare', 409, 'CONTEXT_CHANGED'], ['turn', 409, 'SNAPSHOT_MISMATCH'],
    ['status', 409, 'SNAPSHOT_MISMATCH'], ['test', 409, 'SNAPSHOT_MISMATCH']])('does not attach preparation metadata to %s %s/%s', async (method, status, code) => {
    const api = apiWith(async () => ({ ok: false, status, json: async () => ({ code, preparation: { reason: 'saved_report_changed' } }) }));
    let error;
    try { await api[method]({ scopeId: 'orchard', reviewId: 'review', body: {}, question: 'Question' }); }
    catch (caught) { error = caught; }
    expect(error).not.toHaveProperty('preparation');
  });

  it('loads saved choices through an unscoped, no-store GET without a provider refresh', async () => {
    const catalog = { models: [], cached: true };
    const fetch = vi.fn(async () => ({ ok: true, json: async () => catalog }));
    await expect(apiWith(fetch).cachedModels()).resolves.toEqual(catalog);
    expect(fetch).toHaveBeenCalledWith('/api/keeper-ai/models?provider=google', expect.objectContaining({ method: 'GET', cache: 'no-store' }));
  });
  it.each(['validated', 'not_tested', 'contract_changed', 'key_changed', 'model_changed'])('accepts the closed optional validation state %s', async validation_state => {
    const data = { ...status, validation_state, cooldown_remaining_seconds: 12 };
    await expect(apiWith(async () => ({ ok: true, json: async () => data })).status()).resolves.toEqual(data);
  });
  it.each([{ validation_state: null }, { validation_state: 'PRIVATE_SENTINEL' }, { cooldown_remaining_seconds: -1 }, { cooldown_remaining_seconds: '12' }, { cooldown_remaining_seconds: 1.5 }, { cooldown_remaining_seconds: null }])('fails safely for malformed optional setup metadata %j', async invalid => {
    await expect(apiWith(async () => ({ ok: true, json: async () => ({ ...status, ...invalid }) })).settings()).rejects.toMatchObject({ code: 'RESPONSE_INVALID' });
  });
  it.each(REJECTIONS)('propagates only the closed server diagnostic %s/%s and renders static copy', async (stage, reason, copy) => {
    const raw = 'RAW_SENTINEL_PRIVATE_PROMPT_OR_VALUE';
    const payload = { code: 'INVALID_RESPONSE', message: raw, stack: raw, retry_after: { private: raw }, rejection: { stage, reason, path: raw, value: raw, text: raw, id: raw } };
    let error;
    try { await apiWith(async () => ({ ok: false, status: 422, json: async () => payload })).turn({ scopeId: 'orchard', reviewId: 'review', question: 'Recorded patterns?' }); }
    catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: 'INVALID_RESPONSE', status: 422, message: 'Keeper request failed' });
    expect(error.rejection).toEqual({ stage, reason });
    expect(Object.keys(error.rejection)).toEqual(['stage', 'reason']);
    expect(Object.isFrozen(error.rejection)).toBe(true);
    expect(error.rejection).not.toBe(payload.rejection);
    expect(JSON.stringify(error)).not.toContain(raw);
    expect(keeperError(error)).toBe(`${copy} Reference: ${stage}/${reason}.`);
    expect(keeperError(error)).not.toMatch(/try again/i);
  });

  it.each([undefined, null, [], 'RAW_SENTINEL', {}, { stage: 'schema', reason: 'RAW_SENTINEL' },
    { stage: 'RAW_SENTINEL', reason: 'INVALID_SCHEMA' }, { stage: 'Schema', reason: 'INVALID_SCHEMA' },
    { stage: 'schema', reason: 'invalid_schema' }, { stage: 'quantity', reason: 'UNKNOWN_CITATION' },
    { stage: '__proto__', reason: 'INVALID_SCHEMA' }, { stage: 'schema', reason: {} },
    { stage: {}, reason: 'INVALID_SCHEMA' }, { stage: 'client_contract', reason: 'CLIENT_CONTRACT' }])('drops invalid or client-only wire diagnostics %j without leaking them into legacy copy', async rejection => {
    const api = apiWith(async () => ({ ok: false, status: 422, json: async () => ({ code: 'INVALID_RESPONSE', message: 'RAW_SENTINEL', rejection }) }));
    let error;
    try { await api.test(); } catch (caught) { error = caught; }
    expect(sanitizeServerRejection(rejection)).toBeUndefined();
    expect(error).not.toHaveProperty('rejection');
    expect(keeperError(error)).toContain('could not be validated');
    expect(keeperError(error)).not.toContain('RAW_SENTINEL');
    expect(keeperError(error)).not.toContain('Reference:');
  });

  it('marks unreadable successful JSON and malformed configuration as local client-contract failures', async () => {
    for (const read of [async () => { throw new Error('RAW_SENTINEL'); }, async () => ({ configured: 'RAW_SENTINEL' })]) {
      let error;
      try { await apiWith(async () => ({ ok: true, status: 200, json: read })).settings(); } catch (caught) { error = caught; }
      expect(error).toMatchObject({ code: 'RESPONSE_INVALID', rejection: { stage: 'client_contract', reason: 'CLIENT_CONTRACT' } });
      expect(keeperError(error)).toContain('could not be read by this version of the app');
      expect(keeperError(error)).toContain('Reference: client_contract/CLIENT_CONTRACT');
      expect(keeperError(error)).not.toContain('RAW_SENTINEL');
    }
  });

  it.each([401, 403])('preserves HTTP %s priority even when an authorization response is not readable JSON', async httpStatus => {
    let error;
    try { await apiWith(async () => ({ ok: false, status: httpStatus, json: async () => { throw new Error('RAW_SENTINEL'); } })).status(); }
    catch (caught) { error = caught; }
    expect(error.status).toBe(httpStatus);
    expect(keeperError(error)).toContain('your access');
    expect(keeperError(error)).not.toContain('CLIENT_CONTRACT');
  });

  it.each([{ status: 401 }, { status: 403 }, { code: 'AUTH_REQUIRED' }, { code: 'AUTHORIZATION_REQUIRED' }, { code: 'FORBIDDEN' }, { code: 'CONTEXT_EXPIRED' }, { code: 'SNAPSHOT_MISMATCH' }, { status: 410 }])('keeps access/context failures ahead of rejection details: %j', failure => {
    const copy = keeperError({ ...failure, rejection: { stage: 'schema', reason: 'INVALID_SCHEMA' }, message: 'RAW_SENTINEL' });
    expect(copy).not.toContain('required report format');
    expect(copy).not.toContain('Reference:');
    expect(copy).not.toContain('RAW_SENTINEL');
  });

  it('ignores unknown rejection pairs in direct formatting and preserves legacy no-detail response codes', () => {
    for (const code of ['INVALID_RESPONSE', 'RESPONSE_INVALID', 'SAFETY_POLICY_VIOLATION']) {
      const copy = keeperError({ code, message: 'RAW_SENTINEL', rejection: { stage: 'policy', reason: 'RAW_SENTINEL' } });
      expect(copy).toContain('could not be validated');
      expect(copy).not.toContain('RAW_SENTINEL');
      expect(copy).not.toContain('Reference:');
      expect(copy).not.toMatch(/try again/i);
    }
    expect(keeperError(clientContractError('Static internal message'))).toContain('client_contract/CLIENT_CONTRACT');
  });
  it('accepts a successful empty 204 delete without attempting JSON decoding', async () => {
    const json = vi.fn(() => { throw new Error('No body'); });
    const fetch = vi.fn(async () => ({ ok: true, status: 204, json }));
    const api = apiWith(fetch);
    await expect(api.end({ scopeId: 'arbitrary / enclosure', reviewId: 'ephemeral/id' })).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledWith('/api/keeper-ai/reviews/ephemeral%2Fid?terrarium=arbitrary%20%2F%20enclosure', expect.objectContaining({ method: 'DELETE', keepalive: true, cache: 'no-store' }));
    await expect(api.removeKey()).resolves.toBeNull();
    expect(json).not.toHaveBeenCalled();
  });

  it('preserves the server cooldown duration and distinguishes account pauses from Google quota', async () => {
    const api = apiWith(async () => ({ ok: false, status: 429, json: async () => ({ code: 'COOLDOWN_ACTIVE', retry_after: 17.5, error: 'private provider text' }) }));
    let error;
    try { await api.turn({ scopeId: 'orchard', reviewId: 'review', question: 'Which gap?' }); } catch (caught) { error = caught; }
    expect(error.retryAfter).toBe(17.5);
    expect(keeperError(error)).toContain('Wait 17.5 seconds between AI requests');
    expect(keeperError(error)).not.toContain('Google');
    expect(keeperError({ code: 'COOLDOWN_ACTIVE', retryAfter: 1 })).toContain('Wait 1 second between');
    expect(keeperError({ code: 'COOLDOWN_ACTIVE' })).toContain('Wait a little between AI requests');
    expect(keeperError({ code: 'QUOTA_EXCEEDED', status: 429 })).toContain('The provider is limiting requests');
    const headerApi = apiWith(async () => ({ ok: false, status: 429, headers: { get: () => '12' }, json: async () => ({ code: 'COOLDOWN_ACTIVE' }) }));
    await expect(headerApi.models()).rejects.toMatchObject({ retryAfter: '12' });
  });

  it.each([{ private: 'RAW_SENTINEL' }, 'RAW_SENTINEL', -1, Infinity, '9'.repeat(40)])('does not copy an invalid cooldown value into the error: %j', async retry_after => {
    let error;
    try { await apiWith(async () => ({ ok: false, status: 429, json: async () => ({ code: 'COOLDOWN_ACTIVE', retry_after }) })).models(); }
    catch (caught) { error = caught; }
    expect(error.retryAfter).toBeUndefined();
    expect(keeperError(error)).not.toContain('RAW_SENTINEL');
    expect(keeperError(error)).toContain('Wait a little between AI requests');
  });

  it('bounds unknown errors, rejects unreadable JSON and malformed settings, and never echoes server messages', async () => {
    await expect(apiWith(async () => ({ ok: false, status: 502, json: async () => ({ message: 'private', code: 'X'.repeat(200) }) })).test()).rejects.toMatchObject({ code: 'X'.repeat(100), message: 'Keeper request failed' });
    await expect(apiWith(async () => ({ ok: false, status: 500, json: async () => ({ error: 'private' }) })).test()).rejects.toMatchObject({ code: 'REQUEST_FAILED' });
    await expect(apiWith(async () => ({ ok: true, json: async () => { throw new Error('private'); } })).models()).rejects.toMatchObject({ code: 'RESPONSE_INVALID' });
    for (const invalid of [null, {}, { ...status, daily_limit: 0 }, { ...status, model: {} }, { ...status, enabled: 1 }, { ...status, usage: { calls: -1 } }]) {
      await expect(apiWith(async () => ({ ok: true, json: async () => invalid })).settings()).rejects.toMatchObject({ code: 'RESPONSE_INVALID' });
    }
    await expect(apiWith(async () => ({ ok: true, json: async () => status })).status()).resolves.toEqual(status);
  });

  it('forwards a caller abort and cleans up its listener, including an already-aborted caller', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const fetch = vi.fn((_url, options) => new Promise((_resolve, reject) => {
      if (options.signal.aborted) reject(new DOMException('Aborted', 'AbortError'));
      options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }));
    const api = apiWith(fetch);
    const pending = api.prepare({ scopeId: 'orchard', body: {}, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    await expect(api.prepare({ scopeId: 'orchard', body: {}, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('has a real client deadline even if a transport ignores AbortSignal', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(() => new Promise(() => {}));
    const pending = apiWith(fetch).models();
    const rejection = expect(pending).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(120001);
    await rejection;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('Keeper presentation fallbacks remain explicit and safe', () => {
  it('bounds generic and HTTP access errors rather than echoing arbitrary server messages', () => {
    expect(keeperError({ message: 'secret', status: 403 })).toContain('access');
    expect(keeperError({ message: 'secret' })).not.toContain('secret');
  });
  const prepared = { review_id: 'review', manifest: { snapshot_id: 'snapshot', model: { id: 'gemini-example' } } };
  const turn = execution => ({ review_id: 'review', snapshot_id: 'snapshot', response: { answer: 'Review the recorded facts, not an assumed diagnosis.',
    evidence_backed_findings: [], missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: [] },
    provenance: { provider: 'Google', model: 'gemini-example', model_version: 'example-001', execution, generated_at: '2026-10-15T12:00:00Z', snapshot_id: 'snapshot', prompt_version: 'v1', schema_version: 'v1' },
    usage: { prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 }, remaining_followups: 10 });

  it.each([undefined, 'provider', 'local_boundary'])('accepts the declared execution marker %s, including legacy provider responses', execution => {
    const data = turn(execution);
    expect(validateTurn(data, prepared)).toBe(data);
  });
  it.each([null, false, 'Google', 'unrecognized_execution'])('rejects unknown execution markers rather than silently claiming Google: %s', execution => {
    expect(() => validateTurn(turn(execution), prepared)).toThrow('Invalid review response');
  });
  it.each([undefined, 'provider'])('retains actual Google provenance and model version for provider execution %s', execution => {
    document.body.innerHTML = turnHtml(turn(execution), 'What stands out?', 0);
    expect(document.querySelector('.keeper-provenance > summary').textContent).toBe('Google · gemini-example · 2026-10-15T12:00:00Z');
    expect(document.querySelector('.keeper-provenance').textContent).toContain('example-001');
  });
  it('shows purposeful local five-part empty states without model-authored limits or borrowed confidence', () => {
    const data = turn('local_boundary');
    document.body.innerHTML = turnHtml(data, 'Could the report diagnose an illness?', 0);
    for (const text of ['About this question', 'Report findings', 'Missing or limited evidence', 'Questions and manual checks', 'Approved source views', 'No report findings were generated', 'No report facts were cited', 'No provider request']) expect(document.body.textContent).toContain(text);
    expect(document.body.textContent).not.toContain('listed by the model');
    expect(document.querySelector('.keeper-provenance > summary').textContent).not.toContain('gemini-example');
    expect(document.querySelector('.keeper-provenance').textContent).toContain('Configured model (not used for this response)gemini-example');
    data.response.evidence_backed_findings = [{ title: '<script>untrusted</script>', detail: 'A fixed local boundary, not a model assessment.', evidence_ids: ['fact-1'], review_order: 'Context', confidence: 'High' }];
    document.body.innerHTML = turnHtml(data, 'Question', 1);
    expect(document.body.textContent).not.toContain('Model confidence');
    expect(document.body.textContent).toContain('<script>untrusted</script>');
    expect(document.querySelector('script')).toBeNull();
    expect(document.querySelector('[data-keeper-evidence]').dataset.keeperEvidence).toBe('fact-1');
  });
  it('preserves empty collections, absent fields, booleans and custom labels in structured evidence', () => {
    const html = evidenceHtml({ label: '<img src=x>', value: { empty_rows: [], empty_fields: {}, missing: null, enabled: true, required: false, sourceState: 'unavailable', duration_ms: 0, custom_value: 'not_measured' } });
    document.body.innerHTML = html;
    expect(document.body.querySelector('img')).toBeNull();
    for (const text of ['<img src=x>', 'Section not provided', 'No entries', 'No fields recorded', 'Not recorded', 'Yes', 'No', 'Unavailable', 'Duration (ms)', '0', 'not_measured']) expect(document.body.textContent).toContain(text);
  });
  it.each(['EVIDENCE_NOT_FOUND', 'AUTH_REQUIRED', 'TERRARIUM_REQUIRED', 'CONSENT_REQUIRED', 'INVALID_SETTINGS', 'INPUT_TOKEN_LIMIT_EXCEEDED', 'KEEPER_AI_DISABLED', 'KEEPER_AI_UNCONFIGURED', 'MODEL_NOT_VALIDATED', 'KEY_REQUIRED', 'CONTEXT_EXPIRED'])('has a bounded message for %s', code => {
    const copy = keeperError({ code, message: '<private>', status: code === 'AUTH_REQUIRED' ? 401 : 400 });
    expect(copy).not.toContain('<private>');
    expect(copy.length).toBeGreaterThan(30);
  });
  it('shows shorter-question advice nowhere: input size, question count and daily requests are three distinct outcomes', () => {
    const input = 'This review is too large for this model. Choose a model with a larger input limit.';
    const followups = 'This review has reached its question limit. Start a new review.';
    for (const code of ['INPUT_TOKEN_LIMIT_EXCEEDED', 'INPUT_TOO_LARGE']) expect(keeperError({ code, message: 'RAW_SENTINEL' })).toBe(input);
    for (const code of ['MAX_FOLLOWUPS_EXCEEDED', 'TURN_LIMIT_EXCEEDED']) expect(keeperError({ code, message: 'RAW_SENTINEL' })).toBe(followups);
    const daily = keeperError({ code: 'DAILY_LIMIT_EXCEEDED', message: 'RAW_SENTINEL' });
    expect(daily).toContain('daily provider request limit');
    expect(new Set([input, followups, daily]).size).toBe(3);
    for (const copy of [input, followups]) expect(copy).not.toMatch(/shorter|retest|test (the|this)|saved model|daily|token limit/i);
    expect(input).not.toMatch(/question/i);
    expect(followups).not.toMatch(/model|input/i);
    expect(daily).not.toMatch(/token|model|question/i);
    expect(`${input}${followups}${daily}`).not.toContain('RAW_SENTINEL');
  });
  it('keeps access, scope, static rejection, genuine validation and setup failures ahead of the size and question limits', () => {
    expect(keeperError({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', status: 403 })).toContain('your access');
    expect(keeperError({ code: 'MAX_FOLLOWUPS_EXCEEDED', status: 401 })).toContain('your access');
    expect(keeperError({ code: 'CONTEXT_EXPIRED' })).toContain('has ended');
    const rejected = keeperError({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', rejection: { stage: 'quantity', reason: 'UNSUPPORTED_QUANTITY' } });
    expect(rejected).toContain('Reference: quantity/UNSUPPORTED_QUANTITY');
    expect(keeperError({ code: 'RESPONSE_INVALID' })).toContain('could not be validated');
    expect(keeperError({ code: 'MODEL_NOT_VALIDATED' })).toBe('Keeper AI could not be enabled. Test the saved model first.');
    expect(keeperError({ code: 'MODEL_INCOMPATIBLE' })).toContain('needs a new test');
    expect(keeperError({ code: 'KEY_REQUIRED' })).toContain('have not passed the required test');
  });
  it.each([[16000, '16000'], [32000, '32000'], [1048576, '1048576'], [2_000_000, '2000000']])('displays the selected model input capacity %s as received, never a fixed fallback', (capacity, shown) => {
    const text = limitsText({ input_tokens: capacity, output_tokens: 2000, followups: 10, idle_minutes: 30, lifetime_minutes: 120 });
    expect(text).toBe(`${shown} input-token / 2000 output-token limit · 30 minutes idle / 120 minutes total.`);
  });
  it.each([undefined, null, 0, -1, 1.5, NaN, Infinity, '32000', Number.MAX_SAFE_INTEGER + 2])('shows an unavailable input limit instead of inventing 16,000 for %s', value => {
    const text = limitsText({ input_tokens: value, output_tokens: 2000, idle_minutes: 30, lifetime_minutes: 120 });
    expect(text).toBe('Input limit unavailable / 2000 output-token limit · 30 minutes idle / 120 minutes total.');
    expect(text).not.toMatch(/16000|16,000/);
    expect(limitsText()).toContain('Input limit unavailable');
  });
  it('shows plain manifest values without manufacturing dates or provider counts', () => {
    const base = { scope_name: 'Synthetic', model: { id: 'model' }, sections: [], notes_included: false, evidence_count: 0, record_count: 0, compaction: false, omissions: null };
    expect(manifestHtml(base, 'Question')).toContain('No compaction');
    expect(manifestHtml({ ...base, period: 'Exact saved interval', compaction: true, omissions: { missing_records: [], excluded: ['photos'] } }, 'Question')).toContain('Some records summarized');
    expect(manifestHtml({ ...base, period: { start_date: '2026-10-01', end_date: '2026-10-02' }, omissions: {} }, 'Question')).toContain('2026-10-01');
    expect(usageText()).toContain('Provider request count unavailable');
    expect(() => validatePrepared({})).toThrow();
    expect(() => validateTurn({}, { review_id: 'x', manifest: { snapshot_id: 'x' } })).toThrow();
    for (const validate of [() => validatePrepared({}), () => validateTurn({}, { review_id: 'x', manifest: { snapshot_id: 'x' } })]) {
      let error;
      try { validate(); } catch (caught) { error = caught; }
      expect(error).toMatchObject({ code: 'RESPONSE_INVALID', rejection: { stage: 'client_contract', reason: 'CLIENT_CONTRACT' } });
    }
  });
});

describe('Keeper per-review question cap protocol (null means no cap)', () => {
  const preparedBase = { review_id: 'r', manifest: { scope_name: 'S', model: { id: 'm' }, sections: [], evidence_count: 1, record_count: 1, notes_included: false, snapshot_id: 'snap' },
    expires_at: '2026-10-15T10:30:00.000Z' };
  const turnBase = (extra = {}) => ({ review_id: 'r', snapshot_id: 'snap', response: { answer: 'A', evidence_backed_findings: [], missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: [] },
    provenance: { provider: 'Google', model: 'm', generated_at: '2026-10-15T10:14:32.000Z', snapshot_id: 'snap' }, ...extra });
  const prepared = preparedBase;
  const invalidCaps = [0, -1, 1.5, NaN, Infinity, '10', undefined, true, {}, []];

  it.each([null, 1, 10, 25, Number.MAX_SAFE_INTEGER])('status accepts followups %s', async followups => {
    const data = { ...status, limits: { ...status.limits, followups } };
    await expect(apiWith(async () => ({ ok: true, json: async () => data })).status()).resolves.toMatchObject({ limits: { followups } });
  });
  it('status accepts limits that omit followups or are absent entirely', async () => {
    const { followups, ...rest } = status.limits;
    for (const data of [{ ...status, limits: rest }, (({ limits, ...others }) => others)(status)]) {
      await expect(apiWith(async () => ({ ok: true, json: async () => data })).status()).resolves.toBeTruthy();
    }
  });
  it.each(invalidCaps)('status rejects an invalid followups cap %s as a client contract failure', async followups => {
    const data = { ...status, limits: { ...status.limits, followups } };
    await expect(apiWith(async () => ({ ok: true, json: async () => data })).status()).rejects.toMatchObject({ code: 'RESPONSE_INVALID', rejection: { reason: 'CLIENT_CONTRACT' } });
  });

  it.each([null, 10])('a prepared review accepts limits.followups %s', followups => {
    expect(() => validatePrepared({ ...prepared, limits: { input_tokens: 32000, output_tokens: 2000, followups } })).not.toThrow();
  });
  it.each(invalidCaps)('a prepared review rejects limits.followups %s', followups => {
    expect(() => validatePrepared({ ...prepared, limits: { followups } })).toThrow();
  });
  it('a prepared review without any limits stays valid', () => {
    expect(() => validatePrepared(prepared)).not.toThrow();
  });

  it.each([null, 0, 1, 9, 10, 11])('a turn accepts remaining_followups %s', remaining => {
    expect(() => validateTurn(turnBase({ remaining_followups: remaining }), prepared)).not.toThrow();
  });
  it.each([-1, 1.5, NaN, Infinity, '9', true, {}, [], undefined])('a turn rejects remaining_followups %s', remaining => {
    expect(() => validateTurn(turnBase({ remaining_followups: remaining }), prepared)).toThrow();
  });
  it('a turn without remaining_followups is invalid rather than silently uncapped', () => {
    expect(() => validateTurn(turnBase(), prepared)).toThrow();
  });

  it('the local Demo adapter states no question cap and validates through the same contracts', async () => {
    const c = { snapshot: snapshot(report('orchard')), scopeId: 'orchard', demo: true };
    const demo = createDemoKeeperApi(() => c);
    const data = await demo.prepare({ body: { include_notes: false } });
    expect(data.limits.followups).toBeNull();
    expect(data.limits).not.toHaveProperty('input_tokens');
    expect(() => validatePrepared(data)).not.toThrow();
    for (let i = 0; i < 12; i++) {
      const turn = await demo.turn({ reviewId: data.review_id });
      expect(turn.remaining_followups).toBeNull();
      expect(() => validateTurn(turn, data)).not.toThrow();
    }
  });
});
