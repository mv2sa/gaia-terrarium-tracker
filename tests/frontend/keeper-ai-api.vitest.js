import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKeeperApi } from '../../public/app/features/keeper-ai/api.js';
import { keeperError, manifestHtml, turnHtml, usageText, validatePrepared, validateTurn } from '../../public/app/features/keeper-ai/presentation.js';
import { evidenceHtml } from '../../public/app/features/keeper-ai/evidence.js';

const apiWith = fetch => createKeeperApi({ fetch, apiPathForTerrarium: (path, scope) => `${path}?terrarium=${encodeURIComponent(scope)}` });
const status = { configured: true, enabled: false, validated: false, model: null, model_name: null, daily_limit: 20,
  usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0 },
  limits: { input_tokens: 16000, output_tokens: 2000, followups: 10, idle_minutes: 30, lifetime_minutes: 120 } };
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Keeper API bounded response handling', () => {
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
    expect(keeperError({ code: 'QUOTA_EXCEEDED', status: 429 })).toContain('Google is limiting requests');
    const headerApi = apiWith(async () => ({ ok: false, status: 429, headers: { get: () => '12' }, json: async () => ({ code: 'COOLDOWN_ACTIVE' }) }));
    await expect(headerApi.models()).rejects.toMatchObject({ retryAfter: '12' });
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
    for (const text of ['About this question', 'Report findings', 'Missing or limited evidence', 'Questions and manual checks', 'Approved source views', 'No report findings were generated', 'No report facts were cited', 'No Google request']) expect(document.body.textContent).toContain(text);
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
  it('shows plain manifest values without manufacturing dates or provider counts', () => {
    const base = { scope_name: 'Synthetic', model: { id: 'model' }, sections: [], notes_included: false, evidence_count: 0, record_count: 0, compaction: false, omissions: null };
    expect(manifestHtml(base, 'Question')).toContain('No compaction');
    expect(manifestHtml({ ...base, period: 'Exact saved interval', compaction: true, omissions: { missing_records: [], excluded: ['photos'] } }, 'Question')).toContain('Some records summarized');
    expect(manifestHtml({ ...base, period: { start_date: '2026-10-01', end_date: '2026-10-02' }, omissions: {} }, 'Question')).toContain('2026-10-01');
    expect(usageText()).toContain('Provider request count unavailable');
    expect(() => validatePrepared({})).toThrow();
    expect(() => validateTurn({}, { review_id: 'x', manifest: { snapshot_id: 'x' } })).toThrow();
  });
});
