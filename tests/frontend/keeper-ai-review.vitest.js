import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKeeperApi } from '../../public/app/features/keeper-ai/api.js';
import { bindKeeperReview, enterKeeperReview, invalidateKeeperReview, keeperSnapshotChanged } from '../../public/app/features/keeper-ai/review.js';
import { createDemoKeeperApi, routeKeeperReviewApi } from '../../public/app/features/keeper-ai/demo.js';
import { canUseKeeperProvider, keeperIdentityKey } from '../../public/app/features/keeper-ai/identity.js';
import { report, snapshot, deferred, changes } from './helpers/reports-test-context.js';

const el = id => document.getElementById(id);
const settle = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
const submit = id => el(id).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
const PATTERN_PRESET = 'Find meaningful patterns and connections in this saved report, explain the supporting facts and evidence limits, and point out what I might have overlooked. Do not invent statistics or assume causes.';
const VETERINARIAN_PRESET = 'Prepare a factual handoff I could share with a veterinarian using only this saved report: recorded observations, dates, measurements, gaps, and questions. Do not diagnose. Do not recommend treatment. Keep this handoff factual; environmental monitoring is not veterinary advice.';
const rejectedStatus = (status, code) => ({ ok: false, status, json: async () => ({ code, message: 'Synthetic private error details must not render' }) });
let ctx, controller, c, api, requests, status, prepared, response, fact, fail, pending, storageSpy, auth;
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
  document.getElementById('keeper-review').hidden = false;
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
    if (fail && path.endsWith(fail.path)) return { ok: false, status: fail.status || 400, json: async () => ({ code: fail.code, message: '<script>private raw provider text</script>', rejection: fail.rejection, preparation: fail.preparation }) };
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
  storageSpy = vi.spyOn(Storage.prototype, 'setItem');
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

async function postTurnStatusGate(followup = false) {
  if (followup) await generate();
  else await prepareReview();
  response.response.answer = 'VALIDATED TURN STILL WAITING FOR STATUS';
  const gate = deferred(); pending = { path: '/status', ...gate };
  if (followup) {
    el('keeper-followup').value = 'Which recorded gaps matter most?';
    submit('keeper-followup-form');
  } else {
    el('keeper-send-consent').click(); el('keeper-generate').click();
  }
  await settle();
  expect(requests.at(-1).url).toBe('/api/keeper-ai/status');
  expect(el('keeper-transcript').textContent).not.toContain('VALIDATED TURN STILL WAITING FOR STATUS');
  return { gate, signal: ctx.state.keeperReview.controller.signal };
}

describe('Keeper AI API-wired review', () => {
  it('pins the review identity for a numeric deployment and refuses a later change before sending', async () => {
    const alias = 'review:synthetic-a';
    Object.assign(status, { provider: 'azure_foundry', model: '1234567890', review_model_id: alias });
    Object.assign(prepared.manifest, { provider: 'azure_foundry', model: { id: alias, name: '[redacted-phone]' } });
    await prepareReview();
    expect(ctx.state.keeperReview.prepared?.manifest.model.id).toBe(alias);
    expect(el('keeper-manifest').textContent).not.toContain('1234567890');
    status.review_model_id = 'review:synthetic-b';
    el('keeper-send-consent').click(); el('keeper-generate').click(); await settle();
    expect(requests.filter(r => r.url.includes('/turn?'))).toHaveLength(0);
    expect(ctx.state.keeperReview.prepared).toBeNull();
  });

  it('keeps a prepared review and typed follow-up when the reveal flag goes off', async () => {
    await generate();
    el('keeper-followup').value = 'Which gap should I inspect first?';
    const before = requests.length;
    ctx.state.experimentalFeatures = { features: { keeper_ai: false } };
    await enterKeeperReview(ctx);
    expect(ctx.state.keeperReview.prepared).not.toBeNull();
    expect(el('keeper-followup').value).toBe('Which gap should I inspect first?');
    el('keeper-send-followup').click();
    await settle();
    expect(requests.length).toBe(before);
    expect(requests.some(item => item.url.endsWith('/end'))).toBe(false);
  });

  it.each([
    ['saved_report_changed', 'The saved report changed'],
    ['saved_report_missing', 'The saved report is no longer available'],
    ['saved_report_unavailable', 'The saved report could not be read'],
    ['settings_changed', 'AI settings changed'],
    ['restore_changed', 'The workspace was restored'],
    ['workspace_changed', 'The workspace changed'],
    [undefined, 'could not be matched'],
    ['PRIVATE_UNSAFE_REASON', 'could not be matched']
  ])('keeps a preparation %s failure action-local and preserves the custom question, preset and notes choice', async (reason, copy) => {
    await enterKeeperReview(ctx);
    fail = { path: '/prepare', status: 409, code: 'SNAPSHOT_MISMATCH', preparation: { reason, private: 'PRIVATE_SENTINEL' } };
    el('keeper-preset').value = 'custom'; el('keeper-preset').dispatchEvent(new Event('change'));
    el('keeper-question').value = 'What do the recorded gaps mean?'; el('keeper-include-notes').checked = true;
    el('keeper-prepare').focus();
    const pinned = c.snapshot;
    submit('keeper-prepare-form'); await settle();
    expect(el('keeper-error').closest('form')).toBe(el('keeper-prepare-form'));
    expect(el('keeper-error').querySelector('[data-keeper-outcome]').textContent).toBe('Could not prepare review.');
    expect(el('keeper-error').textContent).toContain(copy);
    expect(el('keeper-error').textContent).toContain('Nothing was sent to a provider.');
    expect(el('keeper-error').textContent).not.toMatch(/review has ended|expired|private|PRIVATE_/);
    expect(el('keeper-error').querySelector('details').open).toBe(false);
    expect(el('keeper-question').value).toBe('What do the recorded gaps mean?');
    expect(el('keeper-preset').value).toBe('custom');
    expect(el('keeper-include-notes').checked).toBe(true);
    expect(el('keeper-custom-field').hidden).toBe(false);
    expect(el('keeper-prepare').disabled).toBe(false);
    expect(document.activeElement).toBe(el('keeper-prepare'));
    expect(ctx.state.keeperReview.prepared).toBeUndefined();
    expect(el('keeper-manifest').hidden).toBe(true);
    expect(c.snapshot).toBe(pinned);
    expect(requests.map(request => request.method)).toEqual(['GET', 'POST']);
    expect(requests.some(request => request.url.includes('/turn'))).toBe(false);
    expect(storageSpy).not.toHaveBeenCalled();
  });

  it.each(['CONTEXT_EXPIRED', 'SNAPSHOT_MISMATCH', 'CONTEXT_CHANGED', 'RESPONSE_INVALID', 'TIMEOUT', 'REQUEST_FAILED'])('labels old-server or transport preparation failure %s without ending a nonexistent review', async code => {
    await enterKeeperReview(ctx);
    fail = { path: '/prepare', code };
    el('keeper-preset').value = 'missing'; el('keeper-preset').dispatchEvent(new Event('change'));
    el('keeper-question').value = 'A retained custom draft';
    el('keeper-include-notes').checked = true;
    submit('keeper-prepare-form'); await settle();
    expect(el('keeper-error').querySelector('[data-keeper-outcome]').textContent).toBe('Could not prepare review.');
    expect(el('keeper-error').textContent).not.toMatch(/This review has ended|response could not|private/);
    expect(el('keeper-question').value).toBe('A retained custom draft');
    expect(el('keeper-preset').value).toBe('missing');
    expect(el('keeper-include-notes').checked).toBe(true);
    expect(requests).toHaveLength(2);
  });

  it.each(['success', 'failure', 'scope-change'])('reloads a stale saved report once on explicit action, with no review retry (%s)', async result => {
    const gate = deferred();
    const reload = vi.fn(() => gate.promise);
    controller.abort(); controller = new AbortController();
    bindKeeperReview(ctx, { ...reviewPorts(), reloadSavedReport: reload }, { signal: controller.signal });
    await enterKeeperReview(ctx);
    fail = { path: '/prepare', status: 409, code: 'SNAPSHOT_MISMATCH', preparation: { reason: 'saved_report_changed' } };
    el('keeper-preset').value = 'custom'; el('keeper-preset').dispatchEvent(new Event('change'));
    el('keeper-question').value = 'Keep this question'; el('keeper-include-notes').checked = true;
    submit('keeper-prepare-form'); await settle();
    const button = document.querySelector('[data-keeper-reload-report]');
    expect(button.textContent).toBe('Reload saved report');
    button.click(); button.click(); await settle();
    expect(reload).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledWith({ scopeId: 'orchard', signal: expect.any(AbortSignal) });
    expect(button.disabled).toBe(true);
    submit('keeper-prepare-form'); await settle();
    expect(requests.filter(request => request.url.includes('/prepare'))).toHaveLength(1);
    if (result === 'scope-change') {
      c = { ...c, scopeId: 'other', epoch: 2 }; invalidateKeeperReview(ctx, { reason: 'scope' });
      expect(reload.mock.calls[0][0].signal.aborted).toBe(true);
    } else if (result === 'success') {
      c.snapshot = structuredClone(c.snapshot); keeperSnapshotChanged(ctx);
    }
    gate.resolve(result !== 'failure'); await settle();
    if (result === 'scope-change') expect(el('keeper-working').hidden).toBe(true);
    else {
      expect(el('keeper-question').value).toBe('Keep this question');
      expect(el('keeper-preset').value).toBe('custom');
      expect(el('keeper-include-notes').checked).toBe(true);
      expect(el('keeper-prepare').disabled).toBe(false);
      if (result === 'success') expect(el('keeper-working').textContent).toContain('Saved report reloaded.');
      else expect(el('keeper-error').textContent).toContain('Could not reload saved report.');
    }
    expect(requests.some(request => request.url.includes('/turn'))).toBe(false);
    expect(storageSpy).not.toHaveBeenCalled();
  });

  it('continues to clear the question, notes and conversation when an existing review expires on a turn', async () => {
    await generate();
    el('keeper-question').value = 'Private question'; el('keeper-include-notes').checked = true;
    el('keeper-followup').value = 'Private follow-up';
    fail = { path: '/turn', status: 410, code: 'CONTEXT_EXPIRED' };
    submit('keeper-followup-form'); await settle();
    expect(ctx.state.keeperReview.prepared).toBeNull();
    expect(el('keeper-question').value).toBe('');
    expect(el('keeper-followup').value).toBe('');
    expect(el('keeper-include-notes').checked).toBe(false);
    expect(el('keeper-preset').value).toBe('overview');
    expect(el('keeper-transcript').textContent).toBe('');
    expect(el('keeper-error').textContent).toContain('This review has ended.');
  });

  it('keeps a pending follow-up and its busy state beside the composer, then appends the response chronologically without focusing the card top', async () => {
    await generate();
    const gate = deferred(); pending = { path: '/turn', ...gate };
    el('keeper-followup').value = 'Which missing interval matters most?';
    el('keeper-send-followup').focus();
    const focus = vi.spyOn(el('keeper-answer-0'), 'focus');
    submit('keeper-followup-form'); await settle();
    expect(el('keeper-pending-question').textContent).toBe('Which missing interval matters most?');
    expect(el('keeper-working').closest('form')).toBe(el('keeper-followup-form'));
    expect(el('keeper-error').closest('form')).toBe(el('keeper-followup-form'));
    expect(el('keeper-followup-form').getAttribute('aria-busy')).toBe('true');
    expect(el('keeper-send-followup').getAttribute('aria-busy')).toBe('true');
    expect(el('keeper-review').textContent).not.toMatch(/no automatic retry will run/i);
    gate.resolve(); await settle();
    const turns = [...document.querySelectorAll('.keeper-turn')];
    expect(turns).toHaveLength(2);
    expect(turns[1].textContent).toContain('Which missing interval matters most?');
    expect(turns[1].compareDocumentPosition(el('keeper-followup-form')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(el('keeper-response-ready').hidden).toBe(false);
    expect(el('keeper-send-followup').getAttribute('aria-busy')).toBe('false');
    expect(document.activeElement).toBe(el('keeper-send-followup'));
    expect(focus).not.toHaveBeenCalled();
    document.querySelector('[data-keeper-read-latest]').click();
    expect(document.activeElement).toBe(el('keeper-answer-1'));
  });

  it.each(['RESPONSE_REJECTED', 'DAILY_LIMIT'])('keeps follow-up %s errors at the active composer and preserves the question', async code => {
    await generate();
    fail = { path: '/turn', code };
    el('keeper-followup').value = 'Which gaps should I inspect?';
    submit('keeper-followup-form'); await settle();
    expect(el('keeper-error').closest('form')).toBe(el('keeper-followup-form'));
    expect(el('keeper-error').hidden).toBe(false);
    expect(el('keeper-followup').value).toBe('Which gaps should I inspect?');
    expect(el('keeper-error').querySelector('details').open).toBe(false);
    expect(el('keeper-error').querySelector('[data-keeper-outcome]').textContent).toBe(code === 'DAILY_LIMIT' ? 'Daily request limit reached.' : 'Response could not be shown.');
    expect(document.querySelectorAll('.keeper-turn')).toHaveLength(1);
    expect(el('keeper-working').hidden).toBe(true);
    expect(el('keeper-send-followup').disabled).toBe(code === 'DAILY_LIMIT');
    expect(el('keeper-error').textContent).not.toContain('private');
  });

  it('keeps an initial-send error with the send consent and actions instead of the top of the long review', async () => {
    await prepareReview(); fail = { path: '/turn', code: 'DAILY_LIMIT' };
    el('keeper-send-consent').click(); el('keeper-generate').click(); await settle();
    expect(el('keeper-error').closest('#keeper-manifest')).not.toBeNull();
    expect(el('keeper-error').textContent).toContain('daily provider request limit');
    expect(el('keeper-generate').disabled).toBe(true);
    expect(document.querySelectorAll('.keeper-turn')).toHaveLength(0);
  });

  it('fails closed rather than reusing prior availability when optional status metadata is malformed', async () => {
    await generate();
    status.validation_state = 'PRIVATE_SENTINEL';
    await enterKeeperReview(ctx);
    expect(ctx.state.keeperReview.status).toBeNull();
    expect(ctx.state.keeperReview.prepared).toBeNull();
    expect(el('keeper-prepare-form').hidden).toBe(true);
    expect(el('keeper-error').textContent).toContain('client_contract/CLIENT_CONTRACT');
    expect(document.body.textContent).not.toContain('PRIVATE_SENTINEL');
    const count = requests.length;
    submit('keeper-followup-form'); await settle();
    expect(requests).toHaveLength(count);
  });

  it.each([['status', 401, 'AUTH_REQUIRED'], ['status', 403, 'FORBIDDEN'], ['evidence', 401, 'AUTH_REQUIRED'], ['evidence', 403, 'FORBIDDEN']])('ends the current review on authoritative %s denial %s/%s despite unchanged cached identity', async (surface, httpStatus, code) => {
    await generate();
    el('keeper-followup').value = 'Private pending question';
    fail = { path: surface === 'status' ? '/status' : '/evidence/probe-coverage', status: httpStatus, code };
    if (surface === 'status') await enterKeeperReview(ctx);
    else { document.querySelector('[data-keeper-evidence]').click(); await settle(); }
    expect(canUseKeeperProvider(auth)).toBe(true);
    expect(ctx.state.keeperReview.prepared).toBeNull();
    expect(ctx.state.keeperReview.status).toBeNull();
    expect(el('keeper-transcript').textContent).toBe('');
    expect(el('keeper-followup').value).toBe('');
    expect(el('keeper-followup-form').closest('[hidden]')).not.toBeNull();
    expect(el('keeper-error').textContent).toContain('access could not be verified');
    const turns = requests.filter(request => request.url.includes('/turn?')).length;
    el('keeper-followup').value = 'Must not dispatch after access loss'; submit('keeper-followup-form'); await settle();
    expect(requests.filter(request => request.url.includes('/turn?'))).toHaveLength(turns);
    expect(requests.filter(request => request.method === 'DELETE').map(request => request.url)).toEqual(['/api/keeper-ai/reviews/review-1?terrarium=orchard']);
  });

  it.each(['status', 'evidence'])('clears current conversation context after genuine %s expiry', async surface => {
    await generate();
    fail = { path: surface === 'status' ? '/status' : '/evidence/probe-coverage', status: 410, code: 'CONTEXT_EXPIRED' };
    if (surface === 'status') await enterKeeperReview(ctx);
    else { document.querySelector('[data-keeper-evidence]').click(); await settle(); }
    expect(ctx.state.keeperReview.prepared).toBeNull();
    expect(el('keeper-transcript').textContent).toBe('');
    expect(el('keeper-conversation').hidden).toBe(true);
    expect(el('keeper-error').textContent).toContain('review has ended');
    const turns = requests.filter(request => request.url.includes('/turn?')).length;
    el('keeper-followup').value = 'Must not dispatch after expiry'; submit('keeper-followup-form'); await settle();
    expect(requests.filter(request => request.url.includes('/turn?'))).toHaveLength(turns);
  });

  it('keeps a missing pinned fact error local without discarding the valid review or follow-up', async () => {
    await generate();
    const current = ctx.state.keeperReview.prepared;
    fail = { path: '/evidence/probe-coverage', status: 404, code: 'EVIDENCE_NOT_FOUND' };
    const button = document.querySelector('[data-keeper-evidence]'); button.click(); await settle();
    expect(button.nextElementSibling.textContent).toContain('This pinned fact could not be retrieved');
    expect(ctx.state.keeperReview.prepared).toBe(current);
    expect(el('keeper-transcript').textContent).toContain('only two complete dates');
    expect(el('keeper-conversation').hidden).toBe(false);
    expect(el('keeper-send-followup').disabled).toBe(false);
    expect(requests.some(request => request.method === 'DELETE')).toBe(false);
  });

  it.each([['status', 'new-owner'], ['status', 'scope-A-B-A'], ['evidence', 'new-owner'], ['evidence', 'scope-A-B-A'], ['evidence', 'snapshot']])('does not let a stale %s denial clear replacement review context after %s', async (surface, transition) => {
    await generate();
    const gate = deferred(); pending = { path: surface === 'status' ? '/status' : '/evidence/probe-coverage', ...gate };
    const oldLoading = surface === 'status' ? enterKeeperReview(ctx) : null;
    if (surface === 'evidence') document.querySelector('[data-keeper-evidence]').click();
    await settle();
    if (transition === 'new-owner') auth = { ...auth, userId: 'replacement-owner' };
    else if (transition === 'scope-A-B-A') {
      c = { ...c, scopeId: 'other', epoch: 2 }; invalidateKeeperReview(ctx, { reason: 'scope' });
      c = { ...c, scopeId: 'orchard', epoch: 3 }; invalidateKeeperReview(ctx, { reason: 'scope' });
    } else { c.snapshot = structuredClone(c.snapshot); keeperSnapshotChanged(ctx); }
    pending = null;
    await enterKeeperReview(ctx);
    submit('keeper-prepare-form'); await settle();
    const replacement = ctx.state.keeperReview.prepared;
    expect(replacement).not.toBeNull();
    const deletes = requests.filter(request => request.method === 'DELETE').length;
    gate.resolve(rejectedStatus(403, 'FORBIDDEN'));
    if (oldLoading) await oldLoading;
    await settle();
    expect(ctx.state.keeperReview.prepared).toBe(replacement);
    expect(ctx.state.keeperReview.status).not.toBeNull();
    expect(el('keeper-manifest').hidden).toBe(false);
    expect(el('keeper-error').hidden).toBe(true);
    expect(requests.filter(request => request.method === 'DELETE')).toHaveLength(deletes);
  });

  it.each([[401, 'AUTH_REQUIRED', false], [403, 'FORBIDDEN', false], [401, 'AUTH_REQUIRED', true], [403, 'FORBIDDEN', true]])('does not publish a valid turn when its usage refresh proves access lost (%s, %s, follow-up %s)', async (httpStatus, code, followup) => {
    const { gate, signal } = await postTurnStatusGate(followup);
    expect(canUseKeeperProvider(auth)).toBe(true); // Cached display identity has not learned of the lost server session.
    gate.resolve(rejectedStatus(httpStatus, code)); await settle();
    expect(signal.aborted).toBe(true);
    expect(ctx.state.keeperReview.prepared).toBeNull();
    expect(ctx.state.keeperReview.status).toBeNull();
    expect(ctx.state.keeperReview.question).toBe('');
    expect(el('keeper-transcript').textContent).toBe('');
    expect(el('keeper-followup').value).toBe('');
    expect(el('keeper-conversation').hidden).toBe(true);
    expect(el('keeper-error').textContent).toContain('access could not be verified');
    expect(el('keeper-error').textContent).not.toContain('Synthetic private');
    expect(requests.filter(request => request.url.includes('/turn?'))).toHaveLength(followup ? 2 : 1);
    expect(requests.filter(request => request.url.endsWith('/status'))).toHaveLength(followup ? 3 : 2);
    expect(requests.filter(request => request.method === 'DELETE').map(request => request.url)).toEqual(['/api/keeper-ai/reviews/review-1?terrarium=orchard']);
  });

  it.each(['AUTH_REQUIRED', 'FORBIDDEN', 'AUTHORIZATION_REQUIRED', 'UNAUTHORIZED', 'CONTEXT_EXPIRED', 'CONTEXT_INVALIDATED', 'CONTEXT_CHANGED', 'SNAPSHOT_MISMATCH', 'STALE_CONTEXT'])('propagates authoritative status-refresh error code %s even without a 401/403 status', async code => {
    const { gate } = await postTurnStatusGate();
    gate.resolve(rejectedStatus(400, code)); await settle();
    expect(ctx.state.keeperReview.prepared).toBeNull();
    expect(el('keeper-transcript').textContent).toBe('');
    expect(el('keeper-error').hidden).toBe(false);
    expect(requests.filter(request => request.url.includes('/turn?'))).toHaveLength(1);
  });

  it.each(['network', 500, 503])('retains a validated turn after a usage-only %s failure without inventing installation totals', async failure => {
    const { gate } = await postTurnStatusGate();
    if (failure === 'network') gate.reject(new TypeError('Synthetic network failure'));
    else gate.resolve(rejectedStatus(failure, 'SERVICE_UNAVAILABLE'));
    await settle();
    expect(el('keeper-transcript').textContent).toContain('VALIDATED TURN STILL WAITING FOR STATUS');
    expect(ctx.state.keeperReview.prepared).not.toBeNull();
    expect(el('keeper-error').hidden).toBe(true);
    expect(el('keeper-usage').textContent).toContain('Daily provider usage totals are unavailable. This response:');
    for (const value of ['1200 prompt tokens', '250 output tokens', '30 thinking tokens']) expect(el('keeper-usage').textContent).toContain(value);
    expect(el('keeper-usage').textContent).not.toMatch(/\d+\s*\/\s*20/);
    expect(requests.filter(request => request.url.includes('/turn?'))).toHaveLength(1);
    expect(requests.filter(request => request.url.endsWith('/status'))).toHaveLength(2);
  });

  it('still invalidates a valid turn when refreshed model validation is revoked', async () => {
    const { gate } = await postTurnStatusGate();
    status.validated = false;
    gate.resolve(); await settle();
    expect(ctx.state.keeperReview.prepared).toBeNull();
    expect(el('keeper-transcript').textContent).toBe('');
    expect(el('keeper-error').textContent).toContain('review has ended');
  });

  it.each(['new-owner', 'scope-A-B-A'])('a late usage-refresh denial cannot clear or delete the new review after %s', async transition => {
    const { gate, signal } = await postTurnStatusGate();
    if (transition === 'new-owner') auth = { ...auth, userId: 'new-synthetic-owner' };
    else {
      c = { ...c, scopeId: 'another-enclosure', epoch: 2 };
      invalidateKeeperReview(ctx, { reason: 'scope' });
      c = { ...c, scopeId: 'orchard', epoch: 3 };
      invalidateKeeperReview(ctx, { reason: 'scope' });
    }
    pending = null;
    await enterKeeperReview(ctx);
    submit('keeper-prepare-form'); await settle();
    const currentPrepared = ctx.state.keeperReview.prepared;
    expect(currentPrepared).not.toBeNull();
    expect(signal.aborted).toBe(true);
    const deletes = requests.filter(request => request.method === 'DELETE').length;
    expect(deletes).toBe(transition === 'new-owner' ? 0 : 1);
    gate.resolve(rejectedStatus(403, 'FORBIDDEN')); await settle();
    expect(ctx.state.keeperReview.prepared).toBe(currentPrepared);
    expect(ctx.state.keeperReview.status).not.toBeNull();
    expect(el('keeper-manifest').hidden).toBe(false);
    expect(el('keeper-transcript').textContent).toBe('');
    expect(requests.filter(request => request.method === 'DELETE')).toHaveLength(deletes);
    expect(el('keeper-error').hidden).toBe(true);
  });

  it('aborts evidence on replacement, preserves current status, and cannot paint a late fact into the new snapshot', async () => {
    await generate();
    const oldPrepared = ctx.state.keeperReview.prepared;
    const gate = deferred(); pending = { path: '/evidence/probe-coverage', ...gate };
    document.querySelector('[data-keeper-evidence]').click(); await settle();
    const evidenceSignal = requests.at(-1).signal;
    const statusCount = requests.filter(request => request.url.endsWith('/status')).length;
    c.snapshot = structuredClone(c.snapshot);
    keeperSnapshotChanged(ctx);
    expect(evidenceSignal.aborted).toBe(true);
    expect(ctx.state.keeperReview.status).not.toBeNull();
    expect(requests.filter(request => request.url.endsWith('/status'))).toHaveLength(statusCount);
    expect(el('keeper-availability').textContent).toContain('previous Keeper AI review has ended');
    await enterKeeperReview(ctx);
    expect(el('keeper-availability').textContent).toContain('previous Keeper AI review has ended');
    pending = null;
    submit('keeper-prepare-form'); await settle();
    expect(ctx.state.keeperReview.prepared).not.toBe(oldPrepared);
    expect(el('keeper-availability').textContent).not.toContain('previous Keeper AI review has ended');
    gate.resolve(); await settle();
    expect(el('keeper-transcript').textContent).toBe('');
    expect(el('keeper-manifest').hidden).toBe(false);
    expect(requests.some(request => request.method === 'DELETE' && request.url.endsWith('?terrarium=orchard'))).toBe(true);
  });

  it('an old status promise cannot clear or overwrite a new pending verified-account request', async () => {
    const gate = deferred(); pending = { path: '/status', ...gate };
    const oldLoading = enterKeeperReview(ctx); await settle();
    const oldSignal = requests[0].signal;
    auth = { ...auth, userId: 'another-synthetic-owner' };
    const newGate = deferred(); pending = { path: '/status', ...newGate };
    const newLoading = enterKeeperReview(ctx); await settle();
    const newPending = ctx.state.keeperReview.statusRequest;
    expect(oldSignal.aborted).toBe(true);
    gate.resolve(); await oldLoading;
    expect(ctx.state.keeperReview.statusRequest).toBe(newPending);
    expect(ctx.state.keeperReview.status).toBeNull();
    newGate.resolve(); await newLoading;
    expect(ctx.state.keeperReview.statusRequest).toBeNull();
    expect(el('keeper-prepare-form').hidden).toBe(false);
    expect(requests.filter(request => request.url.endsWith('/status'))).toHaveLength(2);
  });

  it('keeps the newest pending status through A–B–A navigation even when old ports ignore abort', async () => {
    const oldA = deferred(); pending = { path: '/status', ...oldA };
    const oldLoading = enterKeeperReview(ctx); await settle();
    c = { ...c, scopeId: 'another-enclosure', epoch: 2 };
    invalidateKeeperReview(ctx, { reason: 'scope' });
    const scopeB = deferred(); pending = { path: '/status', ...scopeB };
    const loadingB = enterKeeperReview(ctx); await settle();
    c = { ...c, scopeId: 'orchard', epoch: 3 };
    invalidateKeeperReview(ctx, { reason: 'scope' });
    const currentA = deferred(); pending = { path: '/status', ...currentA };
    const currentLoading = enterKeeperReview(ctx); await settle();
    const newest = ctx.state.keeperReview.statusRequest;
    expect(requests[0].signal.aborted).toBe(true);
    expect(requests[1].signal.aborted).toBe(true);
    oldA.resolve(); await oldLoading;
    scopeB.resolve(); await loadingB;
    expect(ctx.state.keeperReview.statusRequest).toBe(newest);
    expect(ctx.state.keeperReview.status).toBeNull();
    currentA.resolve(); await currentLoading;
    expect(ctx.state.keeperReview.statusRequest).toBeNull();
    expect(el('keeper-prepare-form').hidden).toBe(false);
    expect(requests.filter(request => request.url.endsWith('/status'))).toHaveLength(3);
  });

  it('rechecks genuine availability after settings invalidation without generating a review', async () => {
    await enterKeeperReview(ctx);
    invalidateKeeperReview(ctx, { reason: 'settings' });
    status.enabled = false;
    await enterKeeperReview(ctx);
    expect(requests.filter(request => request.url.endsWith('/status'))).toHaveLength(2);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
    expect(el('keeper-availability').textContent).toContain('Keeper AI is off');
  });

  it('renders the validated local clinical boundary as local, not as a Google/model-authored review', async () => {
    response.provenance.execution = 'local_boundary';
    response.response = { answer: 'This report cannot establish a diagnosis. A qualified veterinarian can assess medical concerns.',
      evidence_backed_findings: [], missing_limited_evidence: ['No veterinary examination is recorded in this report.'],
      manual_questions_checks: ['Bring the recorded dates, measurements and keeper observations to a qualified veterinarian.'], approved_source_views: [] };
    response.usage = { prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 };
    await generate();
    const transcript = el('keeper-transcript');
    for (const text of ['About this question', 'Report findings', 'Missing or limited evidence', 'Questions and manual checks', 'Approved source views', 'Handled locally', 'No provider request', 'Configured model (not used for this response)']) expect(transcript.textContent).toContain(text);
    expect(transcript.textContent).not.toContain('Google · gemini-example');
    expect(transcript.textContent).not.toContain('Model confidence');
    expect(transcript.textContent).not.toContain('listed by the model');
    expect(status.usage.calls).toBe(0);
    expect(el('keeper-review').textContent).toContain('AI can make mistakes. Check important findings against the evidence.');
  });

  it.each([undefined, null, { enabled: false, authenticated: false, userId: null, role: 'owner' }, { enabled: true, authenticated: false, userId: 'owner', role: 'owner' }])('never calls real Keeper APIs for an unverified identity %j', async identity => {
    auth = identity;
    const pinned = c.snapshot;
    await enterKeeperReview(ctx);
    submit('keeper-prepare-form');
    expect(el('keeper-recheck')).toBeNull();
    el('keeper-generate').dispatchEvent(new Event('click'));
    submit('keeper-followup-form'); await settle();
    expect(requests).toEqual([]);
    expect(el('keeper-availability').textContent).toContain('requires sign-in');
    expect(el('keeper-prepare-form').hidden).toBe(true);
    expect(c.snapshot).toBe(pinned);
  });

  it('allows an authenticated synthetic Keeper to use the real review ports', async () => {
    auth = { enabled: true, authenticated: true, userId: 'synthetic-keeper', role: 'keeper' };
    await generate();
    expect(requests.some(request => request.url.endsWith('/status'))).toBe(true);
    expect(requests.some(request => request.url.includes('/turn'))).toBe(true);
    expect(el('keeper-transcript').textContent).toContain('only two complete dates');
  });

  it('requires the verified-identity port explicitly rather than defaulting unknown authority to true', () => {
    const ports = reviewPorts();
    delete ports.canUseProvider;
    expect(() => bindKeeperReview(ctx, ports)).toThrow('missing required port canUseProvider');
  });

  it('aborts a pending status load on logout without repainting or making cleanup calls as an unauthenticated user', async () => {
    const gate = deferred(); pending = { path: '/status', ...gate };
    const loading = enterKeeperReview(ctx); await settle();
    const signal = requests[0].signal;
    auth = { enabled: true, authenticated: false, userId: null, role: 'owner' };
    await enterKeeperReview(ctx);
    expect(signal.aborted).toBe(true);
    gate.resolve(); await loading;
    expect(requests).toHaveLength(1);
    expect(ctx.state.keeperReview.status).toBeNull();
    expect(el('keeper-availability').textContent).toContain('requires sign-in');
  });

  it('clears results and drafts and aborts a follow-up on logout; a late response cannot repaint or refresh protected status', async () => {
    await generate();
    const gate = deferred(); pending = { path: '/turn', ...gate };
    el('keeper-followup').value = 'Private synthetic question';
    submit('keeper-followup-form'); await settle();
    const count = requests.length, signal = requests.at(-1).signal;
    auth = undefined;
    await enterKeeperReview(ctx);
    expect(signal.aborted).toBe(true);
    expect(el('keeper-transcript').textContent).toBe('');
    expect(el('keeper-followup').value).toBe('');
    expect(ctx.state.keeperReview.question).toBe('');
    expect(el('keeper-pending-question').textContent).toBe('');
    gate.resolve(); await settle();
    expect(requests).toHaveLength(count);
    expect(el('keeper-transcript').textContent).toBe('');
  });

  it('aborts evidence inspection on demotion and does not display a late pinned fact', async () => {
    await generate();
    const gate = deferred(); pending = { path: '/evidence/probe-coverage', ...gate };
    const button = document.querySelector('[data-keeper-evidence]');
    button.click(); await settle();
    const signal = requests.at(-1).signal;
    auth = { enabled: true, authenticated: true, userId: 'synthetic-owner', role: 'viewer' };
    await enterKeeperReview(ctx);
    expect(signal.aborted).toBe(true);
    gate.resolve(); await settle();
    expect(el('keeper-transcript').textContent).toBe('');
  });

  it('inspects approved source IDs through the same explicitly scoped pinned-fact API', async () => {
    await generate();
    const sources = document.querySelector('[data-keeper-approved-sources]');
    sources.open = true;
    sources.querySelector('[data-keeper-evidence]').click();
    await settle();
    expect(requests.at(-1).url).toBe('/api/keeper-ai/reviews/review-1/evidence/probe-coverage?terrarium=orchard');
    expect(sources.querySelector('[data-keeper-fact]').textContent).toContain('50% → 75%; 2 comparable dates');
  });

  it('renders typed object evidence as labelled groups with units, windows, coverage and missing states intact', async () => {
    fact = { id: 'probe-coverage', label: 'Upper air target and coverage context', section: 'Sensors', value: {
      targets: { temperature_day: { min_c: 22, max_c: 26 }, humidity_day: { min_pct: 50, max_pct: 75 } },
      windows: [{ start_at: '2026-10-01T00:00:00Z', end_at: '2026-10-02T00:00:00Z', coverage_pct: 75, sample_count: 24, excluded_count: 0, status: 'partial', temperature: { value: 23.5, unit: 'C' } }],
      room_reference: { value: null, status: 'not_measured' }, keeper_text: '<svg onload="alert(1)">', applicable: false
    } };
    await generate();
    const finding = document.querySelector('.keeper-finding');
    finding.querySelector('details').open = true;
    finding.querySelector('[data-keeper-evidence]').click(); await settle();
    const result = finding.querySelector('[data-keeper-fact]');
    expect(result.querySelectorAll('dl').length).toBeGreaterThan(3);
    for (const expected of ['Targets', 'Temperature day', 'Minimum (°C)', '22', 'Maximum (%)', '75', 'Measurement coverage (%)', 'Contributing samples', '24', 'Excluded count', '0', '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z', 'Partial evidence', '23.5', '°C', 'Not recorded', 'Not measured', 'No']) expect(result.textContent).toContain(expected);
    expect(result.textContent).not.toContain('{"');
    expect(result.textContent).toContain('<svg onload="alert(1)">');
    expect(result.querySelector('svg')).toBeNull();
    expect(requests.at(-1).url).toBe('/api/keeper-ai/reviews/review-1/evidence/probe-coverage?terrarium=orchard');
  });

  it.each(['changed', 'review', 'missing', 'comparison', 'veterinarian'])('prepares the retained %s preset without fetching another period or sending to a provider', async preset => {
    await enterKeeperReview(ctx);
    expect([...el('keeper-preset').options].map(option => option.value)).toEqual(['overview', 'changed', 'review', 'missing', 'comparison', 'veterinarian', 'custom']);
    el('keeper-preset').value = preset;
    el('keeper-preset').dispatchEvent(new Event('change', { bubbles: true }));
    submit('keeper-prepare-form'); await settle();
    expect(requests).toHaveLength(2);
    expect(requests[1].body.question.length).toBeLessThanOrEqual(1500);
    if (preset === 'comparison') expect(requests[1].body.question).toContain('do not fetch or invent another period');
    if (preset === 'veterinarian') {
      expect(requests[1].body.question).toBe(VETERINARIAN_PRESET);
      expect(el('keeper-manifest-content').textContent).toContain(VETERINARIAN_PRESET);
    }
  });
  it('describes each outcome through intent-focused labels and help, with a clearly secondary Change question action', async () => {
    await enterKeeperReview(ctx);
    expect([...el('keeper-preset').options].map(option => option.textContent)).toEqual(['Find meaningful patterns', 'Explain recorded changes', 'Explain review priorities', 'Identify evidence gaps', 'Compare supported periods', 'Prepare a factual vet handoff', 'Ask my own question']);
    expect(el('keeper-preset-help').textContent).toContain('supporting facts and clear limits');
    el('keeper-preset').value = 'comparison'; el('keeper-preset').dispatchEvent(new Event('change'));
    expect(el('keeper-preset-help').textContent).toContain('No other period is fetched');
    submit('keeper-prepare-form'); await settle();
    const restart = document.querySelector('#keeper-manifest [data-keeper-restart]');
    expect(restart.textContent).toBe('Change question');
    expect(restart.classList.contains('secondary')).toBe(true);
    expect(restart.classList.contains('tertiary')).toBe(false);
    restart.click();
    expect(el('keeper-preset').value).toBe('overview');
    expect(el('keeper-preset-help').textContent).toContain('supporting facts and clear limits');
  });
  it('prepares the exact displayed snapshot, waits for consent, shows synthesis, retrieves a fact, and follows up without storage', async () => {
    await prepareReview();
    expect(requests.map(r => r.url)).toEqual(['/api/keeper-ai/status', '/api/keeper-ai/reviews/prepare?terrarium=orchard']);
    expect(requests[1].body).toEqual({ saved_at: c.snapshot.saved_at, question: PATTERN_PRESET, include_notes: false });
    expect(el('keeper-manifest-content').textContent).toContain('12');
    expect(el('keeper-manifest-content').textContent).toContain('Google · Gemini example (gemini-example)');
    expect(el('keeper-manifest-content').textContent).toContain('Some records summarized or bounded');
    expect(document.activeElement).toBe(el('keeper-manifest-heading'));
    expect(el('keeper-generate').disabled).toBe(true);
    expect(el('keeper-transcript').textContent).toBe('');
    el('keeper-send-consent').click();
    el('keeper-generate').click();
    await settle();
    expect(requests[2].body).toEqual({ question: requests[1].body.question, consent: true });
    expect(el('keeper-transcript').textContent).toContain('only two complete dates are comparable');
    expect(document.activeElement).toBe(el('keeper-answer-0'));
    const disclosure = document.querySelector('.keeper-finding details');
    expect(disclosure.open).toBe(false);
    disclosure.open = true;
    document.querySelector('[data-keeper-evidence]').click();
    await settle();
    expect(document.querySelector('[data-keeper-fact]').textContent).toContain('50% → 75%; 2 comparable dates');
    expect(el('keeper-transcript').textContent).toContain('Model confidence: Medium · uncalibrated');
    el('keeper-followup').value = '  Which gaps make that comparison weaker?  ';
    response.remaining_followups = 9;
    submit('keeper-followup-form');
    await settle();
    expect(requests.findLast(request => request.url.includes('/turn?')).body.question).toBe('Which gaps make that comparison weaker?');
    expect(document.querySelectorAll('.keeper-turn')).toHaveLength(2);
    expect(el('keeper-response-ready').hidden).toBe(false);
    expect(document.activeElement).not.toBe(el('keeper-answer-1'));
    expect(el('keeper-usage').textContent).toContain('4 / 20 provider requests');
    expect(el('keeper-usage').textContent).toContain('60 thinking tokens');
    expect(storageSpy).not.toHaveBeenCalled();
    expect(location.search).not.toContain('review-1');
  });

  it.each([
    [{ configured: false }, 'Keeper AI is not available, set it up in Keeper AI Settings.'], [{ validated: false }, 'successful test'], [{ enabled: false }, 'Keeper AI is off'],
    [{ usage: { calls: 20 } }, 'limit has been reached']
  ])('keeps unavailable states useful and never generates: %j', async (overrides, copy) => {
    Object.assign(status, overrides);
    await enterKeeperReview(ctx);
    expect(el('keeper-availability').textContent).toContain(copy);
    if (overrides.configured === false) expect(el('keeper-availability').textContent).toBe(copy);
    expect(el('keeper-prepare-form').hidden).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it('blocks absent and conflicting report scope without using staged controls as the snapshot', async () => {
    c.snapshot = null;
    await enterKeeperReview(ctx);
    expect(el('keeper-availability').textContent).toContain('saved report');
    c.snapshot = snapshot(report()); c.blocked = true;
    await enterKeeperReview(ctx);
    expect(el('keeper-availability').textContent).toContain('Resolve the report scope');
    expect(el('keeper-prepare-form').hidden).toBe(true);
  });

  it('shows that the opt-in can share notes and other saved report text, and pins the choice for follow-ups', async () => {
    await enterKeeperReview(ctx);
    expect(el('keeper-include-notes').checked).toBe(false);
    expect(el('keeper-include-notes').labels[0].textContent).toContain('Allow notes, care sheets, and instructions');
    expect(el('keeper-notes-help').textContent).toContain('notes, saved care sheets, general instructions, and similar note fields');
    expect(el('keeper-notes-help').textContent).toContain('if they’re in this saved report and fit the review limits');
    expect(el('keeper-notes-help').textContent).toContain('resident origin');
    expect(el('keeper-notes-help').textContent).toContain('redaction is limited');
    prepared.manifest.notes_included = true;
    el('keeper-include-notes').click();
    submit('keeper-prepare-form'); await settle();
    expect(requests[1].body.include_notes).toBe(true);
    const reportTextChoice = [...el('keeper-manifest-content').querySelectorAll('dt')].find(label => label.textContent === 'Notes, care sheets, and instructions');
    expect(reportTextChoice.nextElementSibling.textContent).toBe('Allowed if present and within review limits');
    expect(el('keeper-send-description').textContent).toContain('may include notes, saved care sheets, general instructions, and similar text');
    expect(el('keeper-send-description').textContent).toContain('Redaction is limited');
    el('keeper-send-consent').click(); el('keeper-generate').click(); await settle();
    const choice = el('keeper-followup-context').textContent;
    expect(choice).toBe('Notes, care sheets, and instructions may be included.');
    el('keeper-followup').value = 'Which gaps matter most?';
    submit('keeper-followup-form'); await settle();
    expect(requests.findLast(request => request.url.includes('/turn?')).body).toEqual({ question: 'Which gaps matter most?', consent: true });
    expect(el('keeper-followup-context').textContent).toBe(choice);
  });

  it('validates and focuses a custom question without generation on entry', async () => {
    await enterKeeperReview(ctx);
    expect(requests).toHaveLength(1);
    el('keeper-preset').value = 'custom'; el('keeper-preset').dispatchEvent(new Event('change'));
    el('keeper-question').value = ' \n ';
    submit('keeper-prepare-form'); await settle();
    expect(el('keeper-question').getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(el('keeper-question'));
    expect(requests).toHaveLength(1);
    el('keeper-question').value = 'x'.repeat(1501);
    submit('keeper-prepare-form'); await settle(); expect(requests).toHaveLength(1);
    el('keeper-question').value = '  How does coverage change the interpretation?  ';
    submit('keeper-prepare-form'); await settle();
    expect(requests[1].body.question).toBe('How does coverage change the interpretation?');
  });

  it('escapes provider and record text, never turning authored source views into links', async () => {
    response.response.answer = '<img src=x onerror="alert(1)">';
    response.response.evidence_backed_findings[0].title = '<script>bad()</script>';
    response.response.approved_source_views = ['https://untrusted.invalid/<script>'];
    await generate();
    expect(el('keeper-transcript').textContent).toContain('<img src=x');
    expect(el('keeper-transcript').querySelectorAll('img, script, a')).toHaveLength(0);
  });

  it('cannot repaint after A–B–A, account/restore invalidation, or full snapshot replacement', async () => {
    await prepareReview();
    const gate = deferred(); pending = { path: '/turn', ...gate };
    el('keeper-send-consent').click(); el('keeper-generate').click(); await settle();
    expect(el('keeper-working').textContent).toContain('Reviewing the selected report');
    c = { ...c, scopeId: 'other', epoch: 2 };
    invalidateKeeperReview(ctx, { reason: 'scope' });
    c = { ...c, scopeId: 'orchard', epoch: 3 };
    keeperSnapshotChanged(ctx);
    gate.resolve(); await settle();
    expect(el('keeper-transcript').textContent).toBe('');
    expect(requests.some(r => r.method === 'DELETE' && r.url.endsWith('terrarium=orchard'))).toBe(true);
    pending = null;
    await generate();
    c.snapshot = structuredClone(c.snapshot);
    keeperSnapshotChanged(ctx);
    expect(el('keeper-conversation').hidden).toBe(true);
    expect(el('keeper-transcript').textContent).toBe('');
    for (const reason of ['evidence-reset', 'settings', 'tab-exit', 'pagehide']) {
      invalidateKeeperReview(ctx, { reason });
      expect(el('keeper-followup').value).toBe('');
    }
  });

  it('deletes a prepared context that arrives too late, even if the port ignores AbortSignal', async () => {
    await enterKeeperReview(ctx);
    const gate = deferred(); pending = { path: '/prepare', ...gate };
    submit('keeper-prepare-form'); await settle();
    invalidateKeeperReview(ctx, { reason: 'tab-exit' });
    gate.resolve(); await settle();
    expect(el('keeper-manifest').hidden).toBe(true);
    expect(requests.at(-1).method).toBe('DELETE');
  });

  it('keeps Demo Mode fully local, with correct cleanup routing after leaving demo', async () => {
    c.demo = true;
    const real = Object.fromEntries(['status', 'prepare', 'turn', 'evidence', 'end'].map(key => [key, vi.fn()]));
    const demo = createDemoKeeperApi(() => c);
    const routed = routeKeeperReviewApi(real, demo, () => c.demo);
    controller.abort(); controller = new AbortController();
    auth = { enabled: false, authenticated: false, userId: null, role: 'owner' };
    bindKeeperReview(ctx, reviewPorts(routed), { signal: controller.signal });
    await generate();
    expect(el('keeper-transcript').textContent).toContain('Local synthetic demo');
    expect(el('keeper-usage').textContent).toContain('0 provider requests');
    expect(el('keeper-send-description').textContent).toContain('Nothing is sent to a provider');
    c.demo = false;
    invalidateKeeperReview(ctx, { reason: 'scope' }); await settle();
    for (const method of Object.values(real)) expect(method).not.toHaveBeenCalled();
  });
});
