import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKeeperApi } from '../../public/app/features/keeper-ai/api.js';
import { bindKeeperReview, enterKeeperReview } from '../../public/app/features/keeper-ai/review.js';
import { validateTurn } from '../../public/app/features/keeper-ai/presentation.js';
import { createDemoKeeperApi, routeKeeperReviewApi } from '../../public/app/features/keeper-ai/demo.js';
import { canUseKeeperProvider, keeperIdentityKey } from '../../public/app/features/keeper-ai/identity.js';
import { report, snapshot, deferred, changes } from './helpers/reports-test-context.js';

const el = id => document.getElementById(id);
const settle = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
const submit = id => el(id).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
let ctx, controller, c, api, requests, status, prepared, response, fact, fail, pending, auth;
const reviewPorts = (adapter = api) => ({ api: adapter, getReportContext: () => c, getActiveTabId: () => 'tab-reports',
  canUseProvider: () => canUseKeeperProvider(auth), getIdentityKey: () => keeperIdentityKey(auth) });

function responseFixture() {
  return { review_id: 'review-1', snapshot_id: 'snapshot-1', response: {
    answer: 'The upper probe’s small mean change needs the coverage context: only two complete dates are comparable. A stable mean does not establish stable conditions during the gaps.',
    evidence_backed_findings: [{ title: 'Read the mean alongside coverage', detail: 'The mean changed by 0.04 °C while coverage increased from 50% to 75%. Check the missing intervals before comparing the dates.', evidence_ids: ['probe-coverage'], review_order: 'Review first', confidence: 'Medium' }],
    missing_limited_evidence: ['Only two complete dates are comparable; the report cannot explain conditions in missing intervals.'],
    manual_questions_checks: ['Check whether the evening gaps coincide with a probe connectivity issue.'],
    approved_source_views: ['probe-coverage'] },
    provenance: { provider: 'Google', model: 'gemini-example', model_version: 'example-001', execution: 'provider', generated_at: '2026-10-15T12:00:00Z', prompt_version: 'v1', schema_version: 'v1', snapshot_id: 'snapshot-1' },
    usage: { prompt_tokens: 1200, output_tokens: 250, thinking_tokens: 30, total_tokens: 1480 }, remaining_followups: 10 };
}

beforeEach(() => {
  const template = document.createElement('template');
  template.innerHTML = readFileSync('public/html/06-tab-report.html', 'utf8');
  document.body.replaceChildren(template.content.querySelector('#tab-reports'));
  controller = new AbortController();
  auth = { enabled: true, authenticated: true, userId: 'synthetic-owner', role: 'owner' };
  c = { snapshot: snapshot(report('orchard', { changes: changes() })), scopeId: 'orchard', blocked: false, demo: false, epoch: 1 };
  status = { configured: true, enabled: true, validated: true, model: 'gemini-example', model_name: 'Gemini example', daily_limit: 20, usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0 }, limits: { input_tokens: 16000, output_tokens: 2000, followups: 10, idle_minutes: 30, lifetime_minutes: 120 } };
  prepared = { review_id: 'review-1', manifest: { scope_name: 'Example orchard', period: report().period, model: { id: 'gemini-example', name: 'Gemini example' }, sections: ['Sensors', 'Targets'], evidence_count: 12, record_count: 24, compaction: true, omissions: ['Photos excluded'], notes_included: false, snapshot_id: 'snapshot-1' }, expires_at: new Date(Date.now() + 1800000).toISOString(), limits: status.limits };
  response = responseFixture();
  fact = { id: 'probe-coverage', label: 'Upper air comparable-date coverage', value: '50% → 75%; 2 comparable dates', section: 'Sensors' };
  fail = null;
  pending = null;
  requests = [];
  api = createKeeperApi({ apiPathForTerrarium: (path, scope) => `${path}?terrarium=${encodeURIComponent(scope)}`, fetch: vi.fn(async (url, init) => {
    const path = new URL(url, 'http://localhost').pathname;
    requests.push({ url, ...init, body: init.body ? JSON.parse(init.body) : undefined });
    if (fail && path.endsWith(fail.path)) return { ok: false, status: fail.status || 400, json: async () => ({ code: fail.code, message: '<script>private raw provider text</script>', rejection: fail.rejection }) };
    if (pending && path.endsWith(pending.path)) {
      const override = await pending.promise;
      if (override) return override;
    }
    if (path.endsWith('/turn') && response.provenance.execution !== 'local_boundary') {
      status.usage.calls += 2;
      for (const key of ['prompt_tokens', 'output_tokens', 'thinking_tokens']) status.usage[key] = (status.usage[key] || 0) + response.usage[key];
    }
    let data = path.endsWith('/status') ? status : path.endsWith('/prepare') ? prepared : path.endsWith('/turn') ? response
      : path.includes('/evidence/') ? fact : { deleted: true };
    return { ok: true, json: async () => structuredClone(data) };
  }) });
  ctx = { state: { experimentalFeatures: { features: { keeper_ai: true } } }, deps: { document }, actions: {} };
  bindKeeperReview(ctx, reviewPorts(), { signal: controller.signal });
});
afterEach(() => { controller.abort(); vi.restoreAllMocks(); vi.useRealTimers(); document.body.replaceChildren(); });

async function prepareReview() {
  await enterKeeperReview(ctx);
  submit('keeper-prepare-form');
  await settle();
}
async function generate() {
  await prepareReview();
  el('keeper-send-consent').checked = true;
  el('keeper-send-consent').dispatchEvent(new Event('change'));
  el('keeper-generate').click();
  await settle();
}

describe('Keeper AI review capacity, limits, and error handling', () => {
  it.each(['INVALID_RESPONSE', 'INVALID_EVIDENCE_CITATION', 'SAFETY_POLICY_VIOLATION', 'RESPONSE_REJECTED', 'DAILY_LIMIT', 'PROVIDER_COOLDOWN', 'REVIEW_EXPIRED', 'PROVIDER_ERROR', 'MODEL_INCOMPATIBLE', 'TEST_FAILED', 'CONCURRENT_TURN', 'CAPACITY_EXCEEDED'])('shows bounded explicit errors without raw rejected output: %s', async code => {
    await prepareReview(); fail = { path: '/turn', code };
    el('keeper-send-consent').click(); el('keeper-generate').click(); await settle();
    expect(el('keeper-error').hidden).toBe(false);
    expect(el('keeper-error').textContent).not.toContain('private raw');
    expect(el('keeper-transcript').textContent).toBe('');
    expect(requests.filter(r => r.url.includes('/turn'))).toHaveLength(1);
    expect(el('keeper-review').getAttribute('aria-busy')).toBe('false');
  });

  it.each([
    ['provider_output', 'OUTPUT_TRUNCATED', 'response limit before finishing'],
    ['provider_output', 'INVALID_OUTPUT_JSON', 'required report format'],
    ['provider_output', 'INVALID_OUTPUT_PARTS', 'did not contain a readable report'],
    ['provider_output', 'INVALID_OUTPUT_USAGE', 'usage information could not be validated'],
    ['schema', 'INVALID_SCHEMA', 'did not match the required report format'],
    ['citation', 'UNKNOWN_CITATION', 'cited evidence that is not in this report'],
    ['quantity', 'UNSUPPORTED_QUANTITY', 'value that could not be matched to its cited evidence'],
    ['policy', 'POLICY_BOUNDARY', 'monitoring-only boundary']
  ])('shows only static rejection detail for %s/%s and leaves Change question available', async (stage, reason, copy) => {
    await prepareReview();
    fail = { path: '/turn', status: 422, code: 'INVALID_RESPONSE', rejection: { stage, reason, path: 'RAW_SENTINEL_PRIVATE_PATH', value: 'RAW_SENTINEL_PRIVATE_VALUE' } };
    el('keeper-send-consent').click(); el('keeper-generate').click(); await settle();
    expect(el('keeper-error').textContent).toContain(copy);
    expect(el('keeper-error').textContent).toContain(`Reference: ${stage}/${reason}`);
    expect(el('keeper-error').textContent).not.toContain('RAW_SENTINEL');
    expect(el('keeper-error').textContent).not.toContain('private raw provider');
    expect(el('keeper-error').textContent).not.toMatch(/try again/i);
    expect(el('keeper-transcript').textContent).toBe('');
    expect(el('keeper-manifest').hidden).toBe(false);
    expect(document.querySelector('#keeper-manifest [data-keeper-restart]').textContent).toBe('Change question');
    expect(requests.filter(request => request.url.includes('/turn?'))).toHaveLength(1);
  });

  it('treats a successful response with the wrong notes choice as a local client contract failure before any provider turn', async () => {
    prepared.manifest.notes_included = true;
    await prepareReview();
    expect(el('keeper-error').textContent).toContain('Reference: client_contract/CLIENT_CONTRACT');
    expect(el('keeper-manifest').hidden).toBe(true);
    expect(requests.some(request => request.url.includes('/turn?'))).toBe(false);
    expect(requests.at(-1).method).toBe('DELETE');
  });

  it('does not display a malformed successful fact and labels the failure as client-side rather than a model rejection', async () => {
    await generate();
    fact = { id: 'wrong-fact', label: 'RAW_SENTINEL', value: 'RAW_SENTINEL', section: 'Sensors' };
    const button = document.querySelector('[data-keeper-evidence]');
    button.click(); await settle();
    expect(button.nextElementSibling.textContent).toContain('Reference: client_contract/CLIENT_CONTRACT');
    expect(button.nextElementSibling.textContent).not.toContain('RAW_SENTINEL');
    expect(el('keeper-transcript').textContent).toContain('only two complete dates');
  });

  it('rejects a malformed or wrong-model response before any portion is displayed', async () => {
    response.provenance.model = 'silent-fallback';
    response.response.answer = 'MUST NOT BE SHOWN';
    await generate();
    expect(el('keeper-error').textContent).toContain('could not be read by this version of the app');
    expect(el('keeper-error').textContent).toContain('client_contract/CLIENT_CONTRACT');
    expect(el('keeper-transcript').textContent).not.toContain('MUST NOT');
    expect(() => validateTurn(response, prepared)).toThrow();
  });

  it('refreshes request totals when the turn returns only per-response token usage', async () => {
    response.usage = { prompt_tokens: 1200, output_tokens: 250, thinking_tokens: 30 };
    status.usage = { calls: 1, prompt_tokens: 100, output_tokens: 20, thinking_tokens: 10 };
    await generate();
    expect(requests.filter(r => r.url.endsWith('/status'))).toHaveLength(2);
    expect(el('keeper-usage').textContent).toContain('3 / 20 provider requests');
    expect(el('keeper-usage').textContent).toContain('40 thinking tokens');
  });

  it('cleans up an unreadable prepare manifest without showing it or sending provider requests', async () => {
    prepared.manifest.evidence_count = 'not a count';
    await prepareReview();
    expect(el('keeper-manifest').hidden).toBe(true);
    expect(el('keeper-error').textContent).toContain('could not be read by this version of the app');
    expect(el('keeper-error').textContent).toContain('client_contract/CLIENT_CONTRACT');
    expect(requests.at(-1).method).toBe('DELETE');
    expect(requests.some(r => r.url.endsWith('/turn'))).toBe(false);
  });

  it('has a real deadline and does not automatically retry a stalled provider request', async () => {
    vi.useFakeTimers();
    await prepareReview();
    const gate = deferred(); pending = { path: '/turn', ...gate };
    el('keeper-send-consent').click(); el('keeper-generate').click(); await settle();
    await vi.advanceTimersByTimeAsync(120001);
    expect(el('keeper-error').textContent).toContain('did not finish in time');
    expect(el('keeper-working').hidden).toBe(true);
    expect(requests.filter(r => r.url.includes('/turn'))).toHaveLength(1);
    gate.resolve(); await settle();
    expect(el('keeper-transcript').textContent).toBe('');
  });

  it('expires the conversation, releases server context and clears private text', async () => {
    vi.useFakeTimers();
    await generate();
    el('keeper-followup').value = 'Private draft';
    el('keeper-followup').focus();
    await vi.advanceTimersByTimeAsync(30 * 60000 + 1);
    expect(el('keeper-transcript').textContent).toBe('');
    expect(el('keeper-followup').value).toBe('');
    expect(el('keeper-error').textContent).toContain('expired');
    expect(document.activeElement).toBe(el('keeper-review-heading'));
    expect(requests.at(-1).method).toBe('DELETE');
  });

  it('still stops follow-ups when an older server sends an explicit remaining count of 0, and shows no count', async () => {
    response.remaining_followups = 0;
    await generate();
    expect(el('keeper-send-followup').disabled).toBe(true);
    expect(el('keeper-followup-context').textContent).toMatch(/not opted in.*Other selected text can still be sent/);
    document.querySelector('#keeper-followup-form [data-keeper-restart]').click();
    expect(document.activeElement).toBe(el('keeper-review-heading'));
    expect(el('keeper-prepare-form').hidden).toBe(false);
  });

  it.each([[32000, '32000 input-token'], [1048576, '1048576 input-token'], [undefined, 'Input limit unavailable'], [0, 'Input limit unavailable'], [-5, 'Input limit unavailable']])('displays the selected model input capacity %s from the review DTO in the conversation limits', async (capacity, shown) => {
    const limits = { input_tokens: capacity, output_tokens: 2000, followups: 10, idle_minutes: 30, lifetime_minutes: 120 };
    status.limits = limits; prepared.limits = limits;
    await generate();
    const text = el('keeper-conversation-limits').textContent;
    expect(text.startsWith(`${shown} `) || text.startsWith(`${shown} /`)).toBe(true);
    expect(text).toContain('2000 output-token limit · 30 minutes idle / 120 minutes total.');
    if (capacity === 32000 || capacity === 1048576) expect(text).not.toContain('16000');
    else expect(text).not.toMatch(/16000|16,000/);
  });

  it('never invents a 16,000 input limit when both review DTO limit sources are absent', async () => {
    delete status.limits; delete prepared.limits;
    await generate();
    expect(el('keeper-conversation-limits').textContent).toMatch(/^Input limit unavailable \/ 2000 output-token limit/);
    expect(el('keeper-conversation-limits').textContent).not.toMatch(/16000|16,000/);
  });

  it.each([
    ['INPUT_TOKEN_LIMIT_EXCEEDED', 'This review is too large for this model. Choose a model with a larger input limit.'],
    ['MAX_FOLLOWUPS_EXCEEDED', 'This review has reached its question limit. Start a new review.'],
    ['DAILY_LIMIT_EXCEEDED', 'The daily provider request limit has been reached.']
  ])('shows %s as its own outcome without a retest or shorter-question instruction', async (code, copy) => {
    await prepareReview();
    fail = { path: '/turn', code, status: code === 'DAILY_LIMIT_EXCEEDED' ? 429 : 400 };
    el('keeper-send-consent').click(); el('keeper-generate').click(); await settle();
    const alert = el('keeper-error');
    expect(alert.textContent).toContain(copy);
    expect(alert.textContent).not.toMatch(/shorter|retest|saved model|test the|private raw provider text/i);
    expect(alert.getAttribute('role')).toBe('alert');
    expect(document.querySelector('.keeper-turn')).toBeNull();
    expect(requests.filter(request => new URL(request.url, 'http://localhost').pathname.endsWith('/turn'))).toHaveLength(1);
  });
});

describe('Keeper AI review with no per-review question cap', () => {
  const turnRequests = () => requests.filter(r => new URL(r.url, 'http://localhost').pathname.endsWith('/turn'));
  const followUp = async text => { el('keeper-followup').value = text; submit('keeper-followup-form'); await settle(); };
  // The server states "no cap" with explicit nulls; it never sends an invented count.
  const noCap = () => { status.limits = { ...status.limits, followups: null }; prepared.limits = status.limits; response.remaining_followups = null; };

  it('accepts twelve follow-ups, never stops on a count, and shows only the free-text choice', async () => {
    noCap(); await generate();
    for (let i = 1; i <= 12; i++) {
      expect(el('keeper-send-followup').disabled).toBe(false);
      await followUp(`Which recorded gap should I inspect next, question ${i}?`);
      expect(document.querySelectorAll('.keeper-turn')).toHaveLength(i + 1);
      expect(el('keeper-error').hidden).toBe(true);
    }
    expect(turnRequests()).toHaveLength(13);
    expect(ctx.state.keeperReview.remaining).toBeNull();
    expect(ctx.state.keeperReview.sendBlocked).toBeFalsy();
    expect(el('keeper-followup-context').textContent).toMatch(/not opted in.*Other selected text can still be sent/);
    expect(el('keeper-review').textContent).not.toMatch(/remaining|of 10|unlimited|infinite|per day/i);
    expect(el('keeper-send-followup').disabled).toBe(false);
  });

  it('keeps the free-text choice accurate and shows no count when opted in', async () => {
    noCap(); prepared.manifest.notes_included = true;
    await prepareReview();
    el('keeper-include-notes').checked = true; el('keeper-include-notes').dispatchEvent(new Event('change'));
    await generate();
    expect(el('keeper-followup-context').textContent).toBe('Notes, care sheets, and instructions may be included.');
  });

  it.each([9, 3, 1])('keeps working with an older server that still sends %s remaining, showing no count', async remaining => {
    response.remaining_followups = remaining;
    await generate();
    expect(el('keeper-send-followup').disabled).toBe(false);
    expect(el('keeper-followup-context').textContent).toMatch(/not opted in.*Other selected text can still be sent/);
    await followUp('Another question for an older server?');
    expect(document.querySelectorAll('.keeper-turn')).toHaveLength(2);
  });

  it.each([
    ['DAILY_LIMIT_EXCEEDED', 429, 'daily provider request limit has been reached'],
    ['INPUT_TOKEN_LIMIT_EXCEEDED', 400, 'too large for this model']
  ])('stops sending after %s on a later follow-up without an extra request or a retest prompt', async (code, httpStatus, copy) => {
    noCap(); await generate();
    await followUp('First follow-up.'); await followUp('Second follow-up.');
    expect(turnRequests()).toHaveLength(3);
    fail = { path: '/turn', code, status: httpStatus };
    await followUp('Third follow-up.');
    expect(turnRequests()).toHaveLength(4);
    expect(el('keeper-error').textContent).toContain(copy);
    expect(el('keeper-error').textContent).not.toMatch(/retest|test the saved model|shorter|question limit|private raw provider text/i);
    expect(el('keeper-send-followup').disabled).toBe(true);
    expect(document.querySelectorAll('.keeper-turn')).toHaveLength(3);
    el('keeper-send-followup').click(); submit('keeper-followup-form'); await settle();
    expect(turnRequests()).toHaveLength(4);
    expect(document.querySelectorAll('.keeper-turn')).toHaveLength(3);
  });

  it('ends an idle conversation after the server idle limit, not after a question count', async () => {
    vi.useFakeTimers(); noCap(); await generate();
    for (let i = 1; i <= 3; i++) await followUp(`Follow-up ${i}.`);
    expect(turnRequests()).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(30 * 60000 + 1000); await settle();
    expect(el('keeper-error').textContent).toContain('expired');
    expect(el('keeper-conversation').hidden).toBe(true);
    expect(el('keeper-prepare-form').hidden).toBe(false);
    expect(document.querySelectorAll('.keeper-turn')).toHaveLength(0);
    expect(turnRequests()).toHaveLength(4);
  });

  it('ends a long conversation at the total lifetime limit while it keeps accepting questions before it', async () => {
    vi.useFakeTimers(); noCap(); await generate();
    for (let i = 1; i <= 11; i++) { await vi.advanceTimersByTimeAsync(10 * 60000); await followUp(`Follow-up ${i}.`); }
    expect(turnRequests()).toHaveLength(12);
    expect(el('keeper-send-followup').disabled).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * 60000 + 1000); await settle();
    expect(el('keeper-error').textContent).toContain('expired');
    expect(document.querySelectorAll('.keeper-turn')).toHaveLength(0);
    expect(turnRequests()).toHaveLength(12);
  });

  it.each([[1048576, '1048576 input-token'], [32000, '32000 input-token'], [undefined, 'Input limit unavailable']])('keeps the model input capacity %s independent of the missing question cap', async (capacity, shown) => {
    status.limits = { input_tokens: capacity, output_tokens: 2000, followups: null, idle_minutes: 30, lifetime_minutes: 120 };
    prepared.limits = status.limits; response.remaining_followups = null;
    await generate();
    expect(el('keeper-conversation-limits').textContent.startsWith(shown)).toBe(true);
    expect(el('keeper-conversation-limits').textContent).toContain('2000 output-token limit · 30 minutes idle / 120 minutes total.');
    expect(el('keeper-conversation-limits').textContent).not.toMatch(/16000|16,000/);
  });

  it.each([-1, 1.5, NaN, Infinity, '10', undefined])('rejects an invalid remaining count %s before showing the turn', async remaining => {
    await prepareReview();
    response.remaining_followups = remaining;
    if (remaining === undefined) delete response.remaining_followups;
    el('keeper-send-consent').click(); el('keeper-generate').click(); await settle();
    expect(document.querySelectorAll('.keeper-turn')).toHaveLength(0);
    expect(el('keeper-error').textContent).toContain('client_contract/CLIENT_CONTRACT');
  });

  it('runs more than ten local Demo questions with no cap, no provider request and no invented model input limit', async () => {
    c.demo = true;
    const real = Object.fromEntries(['status', 'prepare', 'turn', 'evidence', 'end'].map(key => [key, vi.fn()]));
    controller.abort(); controller = new AbortController();
    auth = { enabled: false, authenticated: false, userId: null, role: 'owner' };
    bindKeeperReview(ctx, reviewPorts(routeKeeperReviewApi(real, createDemoKeeperApi(() => c), () => c.demo)), { signal: controller.signal });
    await generate();
    for (let i = 1; i <= 12; i++) {
      expect(el('keeper-send-followup').disabled).toBe(false);
      await followUp(`Which local synthetic gap is next, question ${i}?`);
    }
    expect(document.querySelectorAll('.keeper-turn')).toHaveLength(13);
    expect(el('keeper-followup-context').textContent).toBe('Local Demo review. Nothing is sent to a provider.');
    expect(el('keeper-conversation-limits').textContent).toMatch(/^Input limit unavailable \/ 2000 output-token limit · 30 minutes idle \/ 120 minutes total\.$/);
    expect(el('keeper-usage').textContent).toContain('0 provider requests');
    expect(requests).toHaveLength(0);
    for (const method of Object.values(real)) expect(method).not.toHaveBeenCalled();
  });
});
