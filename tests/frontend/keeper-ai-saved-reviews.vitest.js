import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKeeperApi } from '../../public/app/features/keeper-ai/api.js';
import { createDemoKeeperApi, routeKeeperReviewApi } from '../../public/app/features/keeper-ai/demo.js';
import { bindKeeperReview, enterKeeperReview } from '../../public/app/features/keeper-ai/review.js';
import { createSavedReviewsController } from '../../public/app/features/keeper-ai/saved-reviews.js';
import { canUseKeeperProvider, keeperIdentityKey } from '../../public/app/features/keeper-ai/identity.js';
import { report, snapshot, deferred, changes } from './helpers/reports-test-context.js';

const el = id => document.getElementById(id);
const settle = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
const submit = id => el(id).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

function turnFixture() {
  return {
    review_id: 'review-1',
    snapshot_id: 'snapshot-1',
    turn_index: 0,
    response: {
      answer: 'Humidity held within target across most intervals with a short dry dip.',
      evidence_backed_findings: [{
        title: 'Afternoon humidity dip',
        detail: 'Humidity dipped to 52% RH at 15:00.',
        evidence_ids: ['E-HUM-DIP'],
        review_order: 'Review first',
        confidence: 'High'
      }],
      missing_limited_evidence: ['No substrate probe readings in this report.'],
      manual_questions_checks: ['Check misting nozzle alignment.'],
      approved_source_views: ['E-HUM-DIP']
    },
    provenance: {
      provider: 'Google',
      model: 'gemini-example',
      model_version: 'example-001',
      execution: 'provider',
      generated_at: '2026-10-15T12:00:00Z',
      prompt_version: 'keeper-ai-turn-v6',
      schema_version: 'keeper-ai-response-v2',
      snapshot_id: 'snapshot-1'
    },
    usage: { calls: 1, prompt_tokens: 900, output_tokens: 200, thinking_tokens: 20 },
    remaining_followups: null
  };
}

let ctx, controller, c, auth, requests, status, prepared, turnResponse, saveFail, listResponse, detailResponse, factData, pending, confirmResult, confirmCalls, api, onSavedReviewsChanged, savedController;

beforeEach(() => {
  const template = document.createElement('template');
  template.innerHTML = readFileSync('public/html/06-tab-report.html', 'utf8');
  document.body.replaceChildren(template.content.querySelector('#tab-reports'));
  el('keeper-review').hidden = false;
  controller = new AbortController();
  auth = { enabled: true, authenticated: true, userId: 'owner-1', role: 'owner' };
  c = { snapshot: snapshot(report('orchard', { changes: changes() })), scopeId: 'orchard', blocked: false, demo: false, epoch: 1 };
  status = { configured: true, enabled: true, validated: true, model: 'gemini-example', model_name: 'Gemini example', daily_limit: 20, usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0 }, limits: { input_tokens: 16000, output_tokens: 2000, followups: null, idle_minutes: 30, lifetime_minutes: 120 } };
  prepared = { review_id: 'review-1', manifest: { scope_name: 'Example orchard', period: report().period, model: { id: 'gemini-example', name: 'Gemini example' }, sections: ['Sensors'], evidence_count: 6, record_count: 12, compaction: false, omissions: ['Photos excluded'], notes_included: false, snapshot_id: 'snapshot-1' }, expires_at: new Date(Date.now() + 1800000).toISOString(), limits: status.limits };
  turnResponse = turnFixture();
  saveFail = null;
  pending = null;
  confirmResult = true;
  confirmCalls = [];
  requests = [];
  factData = { id: 'E-HUM-DIP', label: 'Afternoon humidity dip', value: { humidity_pct: 52 }, section: 'Climate' };
  listResponse = {
    max_saved: 12,
    count: 1,
    reviews: [{
      save_id: 'save-1',
      question: 'Why did humidity dip?',
      saved_at: '2026-10-15T12:05:00Z',
      expires_at: '2027-01-07T12:00:00Z',
      provider: 'Google',
      model: 'gemini-example'
    }]
  };
  detailResponse = {
    id: 'save-1',
    question: 'Why did humidity dip?',
    saved_at: '2026-10-15T12:05:00Z',
    expires_at: '2027-01-07T12:00:00Z',
    notes_included: false,
    period: { startDate: '2026-06-11', endDate: '2026-07-10', timezone: 'Etc/UTC' },
    response: turnResponse.response,
    provenance: turnResponse.provenance
  };

  api = createKeeperApi({
    apiPathForTerrarium: (path, scope) => `${path}?terrarium=${encodeURIComponent(scope)}`,
    fetch: vi.fn(async (url, init = {}) => {
      const path = new URL(url, 'http://localhost').pathname;
      const body = init.body ? JSON.parse(init.body) : undefined;
      requests.push({ url, path, method: init.method || 'GET', body, signal: init.signal });
      if (pending && path.endsWith(pending.path)) {
        const override = await pending.promise;
        if (override) return override;
      }
      if (saveFail && path.endsWith('/save')) {
        return { ok: false, status: saveFail.status || 409, json: async () => saveFail.body };
      }
      if (path.endsWith('/status')) return { ok: true, status: 200, json: async () => structuredClone(status) };
      if (path.endsWith('/prepare')) return { ok: true, status: 200, json: async () => structuredClone(prepared) };
      if (path.endsWith('/turn')) return { ok: true, status: 200, json: async () => structuredClone(turnResponse) };
      if (path.endsWith('/save')) return { ok: true, status: 200, json: async () => ({ id: 'save-new-1', expires_at: '2027-01-07T12:00:00Z' }) };
      if (path.endsWith('/saved-reviews')) return { ok: true, status: 200, json: async () => structuredClone(listResponse) };
      if (path.includes('/saved-reviews/') && path.includes('/evidence/')) return { ok: true, status: 200, json: async () => structuredClone(factData) };
      if (path.includes('/saved-reviews/')) return { ok: true, status: 200, json: async () => structuredClone(detailResponse) };
      return { ok: true, status: 200, json: async () => ({ deleted: true }) };
    })
  });

  ctx = {
    state: {
      activeTerrarium: 'orchard',
      demoModeActive: false,
      evidenceEpoch: 1,
      terrariumsRegistry: [
        { id: 'orchard', name: 'Example orchard' },
        { id: 'room', name: 'Room reference', role: 'reference' }
      ],
      auth,
      experimentalFeatures: { features: { keeper_ai: true } }
    },
    deps: { document },
    actions: {}
  };

  savedController = createSavedReviewsController(ctx, {
    api,
    canUseProvider: () => canUseKeeperProvider(auth),
    isDemo: () => c.demo,
    getIdentityKey: () => keeperIdentityKey(auth),
    getActiveTabId: () => 'tab-reports'
  });
  savedController.bind({ signal: controller.signal });

  onSavedReviewsChanged = vi.fn(({ scopeId }) => savedController.refreshForScope(scopeId));
  bindKeeperReview(ctx, {
    api,
    getReportContext: () => c,
    getActiveTabId: () => 'tab-reports',
    canUseProvider: () => canUseKeeperProvider(auth),
    getIdentityKey: () => keeperIdentityKey(auth),
    showConfirmDialog: vi.fn(async opts => { confirmCalls.push(opts); return confirmResult; }),
    onSavedReviewsChanged
  }, { signal: controller.signal });
});

afterEach(() => {
  controller.abort();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function runFirstTurn() {
  await enterKeeperReview(ctx);
  submit('keeper-prepare-form');
  await settle();
  el('keeper-send-consent').checked = true;
  el('keeper-send-consent').dispatchEvent(new Event('change'));
  el('keeper-generate').click();
  await settle();
}

describe('Keeper AI explicit save and Saved AI reviews surface', () => {
  it('keeps an open read-only panel open while switching to an empty scope and back', async () => {
    ctx.state.experimentalFeatures.features.keeper_ai = false;
    el('reports-saved-reviews').open = true;
    el('reports-saved-reviews').dispatchEvent(new Event('toggle'));
    await settle();
    requests.length = 0;
    listResponse = { reviews: [], max_saved: 12 };
    el('reports-saved-reviews-scope-reference').click();
    await settle();
    expect(el('reports-saved-reviews').open).toBe(true);
    expect(el('reports-saved-reviews').hidden).toBe(false);
    expect(requests.filter(r => r.path.endsWith('/saved-reviews'))).toHaveLength(1);
    el('reports-saved-reviews-scope-enclosure').click();
    await settle();
    expect(el('reports-saved-reviews').open).toBe(true);
    expect(requests.filter(r => r.path.endsWith('/saved-reviews'))).toHaveLength(2);
  });

  it('finds saved reference reviews when the enclosure has none with one probe per scope', async () => {
    controller.abort();
    ctx.state.experimentalFeatures.features.keeper_ai = false;
    const listSavedReviews = vi.fn(async ({ scopeId }) => ({
      reviews: scopeId === 'room' ? [{ id: 'saved-reference' }] : [], max_saved: 12
    }));
    savedController = createSavedReviewsController(ctx, {
      api: { listSavedReviews, readSavedReview: vi.fn(), savedReviewEvidence: vi.fn() },
      canUseProvider: () => true, isDemo: () => false, getIdentityKey: () => 'owner',
      getActiveTabId: () => 'tab-reports'
    });
    savedController.setBlocked(false, { sync: false });
    savedController.syncScope();
    await settle();
    expect(listSavedReviews.mock.calls.map(([args]) => args.scopeId)).toEqual(['orchard', 'room']);
    expect(el('reports-saved-reviews').hidden).toBe(false);
    expect(el('reports-saved-reviews-count').textContent).toBe('1/12');
    expect(el('reports-saved-reviews-scope-reference').getAttribute('aria-pressed')).toBe('true');
  });
  it('hides the reference toggle when there are no reference zones', () => {
    ctx.state.terrariumsRegistry = [{ id: 'orchard', name: 'Example orchard' }];
    savedController.syncScope();
    expect(el('reports-saved-reviews-scope-toggle').hidden).toBe(true);
  });

  it('hides saved reviews without probing before the Keeper AI experimental flag resolves', async () => {
    ctx.state.experimentalFeatures.features.keeper_ai = null;
    requests.length = 0;
    savedController.syncAdmission();
    await settle();
    expect(el('reports-saved-reviews').hidden).toBe(true);
    expect(requests.filter(r => r.url.includes('/api/keeper-ai/saved-reviews'))).toEqual([]);
  });

  it('probes saved reviews when Keeper AI is off and only shows nonempty scopes', async () => {
    ctx.state.experimentalFeatures.features.keeper_ai = false;
    listResponse = { items: [], limit: 12 };
    savedController.syncAdmission();
    await settle();
    expect(el('reports-saved-reviews').hidden).toBe(true);
    listResponse = { items: [{ id: 'save-1' }], limit: 12 };
    savedController.syncAdmission();
    await settle();
    expect(el('reports-saved-reviews').hidden).toBe(false);
    expect(el('reports-saved-reviews-count').textContent).toBe('1/12');
    el('reports-saved-reviews').open = true;
    el('reports-saved-reviews').dispatchEvent(new Event('toggle'));
    await settle();
    expect(el('reports-saved-reviews-detail').textContent).toContain('Humidity held within target');
  });
  it('keeps the collapsed disclosure available after an Off-mode probe fails', async () => {
    ctx.state.experimentalFeatures.features.keeper_ai = false;
    el('reports-saved-reviews-count').textContent = '3/12';
    pending = { path: '/saved-reviews', promise: Promise.resolve({ ok: false, status: 503, json: async () => ({}) }) };
    savedController.syncAdmission();
    await settle();
    expect(el('reports-saved-reviews').hidden).toBe(false);
    expect(el('reports-saved-reviews').open).toBe(false);
    expect(el('reports-saved-reviews-count').textContent).toBe('');
    pending = null;
    listResponse = { items: [], limit: 12 };
    savedController.syncAdmission();
    await settle();
    expect(el('reports-saved-reviews').hidden).toBe(true);
  });
  it('confirms saving a live turn, keeps the conversation open, and notifies saved reviews', async () => {
    await runFirstTurn();
    const saveBtn = document.querySelector('[data-keeper-save-turn="0"]');
    expect(saveBtn).not.toBeNull();
    expect(saveBtn.textContent).toBe('Save answer');

    // Cancel makes no save request
    confirmResult = false;
    saveBtn.click();
    await settle();
    expect(confirmCalls).toHaveLength(1);
    expect(requests.filter(r => r.path.endsWith('/save'))).toHaveLength(0);
    expect(saveBtn.disabled).toBe(false);

    // Confirm saves turn 0 and keeps conversation active
    confirmResult = true;
    saveBtn.click();
    await settle();
    const saveReq = requests.find(r => r.path.endsWith('/save'));
    expect(saveReq.url).toBe('/api/keeper-ai/reviews/review-1/save?terrarium=orchard');
    expect(saveReq.body).toEqual({ turn_index: 0 });
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.textContent).toBe('Saved');
    expect(document.querySelector('[data-keeper-save-status="0"]').textContent).toContain('Saved for 12 weeks from generation');
    expect(ctx.state.keeperReview.prepared).not.toBeNull();
    expect(el('keeper-conversation').hidden).toBe(false);
    expect(onSavedReviewsChanged).toHaveBeenCalledWith({ scopeId: 'orchard' });
  });

  it('shows earliest automatic expiry inline on 409 SAVED_REVIEW_LIMIT_REACHED without ending the conversation', async () => {
    await runFirstTurn();
    saveFail = {
      status: 409,
      body: { code: 'SAVED_REVIEW_LIMIT_REACHED', earliest_expiry_at: '2026-12-20T05:00:00Z' }
    };
    const saveBtn = document.querySelector('[data-keeper-save-turn="0"]');
    saveBtn.click();
    await settle();
    expect(saveBtn.disabled).toBe(false);
    expect(document.querySelector('[data-keeper-save-status="0"]').textContent).toContain('12 saved Keeper AI reviews');
    expect(document.querySelector('[data-keeper-save-status="0"]').textContent).toContain('2026-12-20T05:00:00Z');
    expect(ctx.state.keeperReview.prepared).not.toBeNull();
  });

  it('hides Save in Demo mode and rejects demo.saveReviewTurn with DEMO_SAVE_UNAVAILABLE', async () => {
    c.demo = true;
    const demoApi = createDemoKeeperApi(() => c);
    await expect(demoApi.saveReviewTurn({ scopeId: 'demo', reviewId: 'x', turnIndex: 0 })).rejects.toMatchObject({ code: 'DEMO_SAVE_UNAVAILABLE' });

    const routed = routeKeeperReviewApi(api, demoApi, () => c.demo);
    controller.abort();
    controller = new AbortController();
    bindKeeperReview(ctx, {
      api: routed,
      getReportContext: () => c,
      getActiveTabId: () => 'tab-reports',
      canUseProvider: () => false,
      getIdentityKey: () => 'demo',
      showConfirmDialog: vi.fn(async () => true)
    }, { signal: controller.signal });

    await runFirstTurn();
    expect(document.querySelector('[data-keeper-save-turn]')).toBeNull();
    expect(el('keeper-transcript').textContent).toContain('Synthetic demo responses are not saved.');
  });

  it('browses saved reviews independently of header scope, inspects facts, has no delete button, and stays readable when experiment is off', async () => {
    ctx.state.experimentalFeatures = { features: { keeper_ai: false } };
    const disclosure = el('reports-saved-reviews');
    disclosure.open = true;
    disclosure.dispatchEvent(new Event('toggle'));
    await settle();

    expect(el('reports-saved-reviews-count').textContent).toBe('1/12');
    expect(el('reports-saved-reviews-detail').textContent).toContain('Humidity held within target');
    expect(disclosure.textContent).not.toMatch(/delete/i);
    expect(disclosure.querySelectorAll('[data-delete], .danger')).toHaveLength(0);

    // Inspect fact inside saved review detail
    const factBtn = el('reports-saved-reviews-detail').querySelector('[data-keeper-evidence="E-HUM-DIP"]');
    factBtn.click();
    await settle();
    expect(factBtn.nextElementSibling.textContent).toContain('52');
    expect(requests.some(r => r.url === '/api/keeper-ai/saved-reviews/save-1/evidence/E-HUM-DIP?terrarium=orchard')).toBe(true);

    // Switch saved-reviews scope to reference zone without mutating header activeTerrarium
    el('reports-saved-reviews-scope-reference').click();
    await settle();
    expect(ctx.state.activeTerrarium).toBe('orchard');
    expect(requests.some(r => r.url === '/api/keeper-ai/saved-reviews?terrarium=room')).toBe(true);
  });

  it('suppresses Saved AI reviews requests in Demo mode and fences stale scope races', async () => {
    const disclosure = el('reports-saved-reviews');
    const gate = deferred();
    pending = { path: '/saved-reviews', ...gate };
    disclosure.open = true;
    disclosure.dispatchEvent(new Event('toggle'));
    await settle();

    // Switch scope while first request is still pending
    pending = null;
    listResponse = { limit: 12, items: [] };
    el('reports-saved-reviews-scope-reference').click();
    await settle();
    expect(el('reports-saved-reviews-count').textContent).toBe('0/12');

    // Late response for orchard must be discarded
    gate.resolve({ ok: true, status: 200, json: async () => ({ limit: 12, items: [{ id: 'stale-save', question: 'Stale' }] }) });
    await settle();
    expect(el('reports-saved-reviews-count').textContent).toBe('0/12');
    expect(el('reports-saved-reviews-list').hidden).toBe(true);

    // Demo mode makes zero network calls
    const countBeforeDemo = requests.length;
    c.demo = true;
    disclosure.open = false;
    disclosure.dispatchEvent(new Event('toggle'));
    disclosure.open = true;
    disclosure.dispatchEvent(new Event('toggle'));
    await settle();
    expect(requests).toHaveLength(countBeforeDemo);
    expect(el('reports-saved-reviews-status').textContent).toContain('Demo Mode');
  });

  it('preserves keyboard button focus and updates aria-pressed in place when selecting another saved review', async () => {
    listResponse = {
      max_saved: 12,
      count: 2,
      reviews: [
        { save_id: 'save-1', question: 'First review', saved_at: '2026-10-15T12:05:00Z', expires_at: '2027-01-07T12:00:00Z', provider: 'Google', model: 'gemini-example' },
        { save_id: 'save-2', question: 'Second review', saved_at: '2026-10-15T12:10:00Z', expires_at: '2027-01-07T12:05:00Z', provider: 'Google', model: 'gemini-example' }
      ]
    };
    const disclosure = el('reports-saved-reviews');
    disclosure.open = true;
    disclosure.dispatchEvent(new Event('toggle'));
    await settle();

    const secondBtn = el('reports-saved-reviews-list').querySelector('[data-saved-review-id="save-2"]');
    secondBtn.focus();
    secondBtn.click();
    await settle();

    // Same button DOM element stays focused; aria-pressed updated in place without destroying focus.
    expect(el('reports-saved-reviews-list').querySelector('[data-saved-review-id="save-2"]')).toBe(secondBtn);
    expect(document.activeElement).toBe(secondBtn);
    expect(secondBtn.getAttribute('aria-pressed')).toBe('true');
    expect(el('reports-saved-reviews-list').querySelector('[data-saved-review-id="save-1"]').getAttribute('aria-pressed')).toBe('false');
  });

  it('uses the server turn_index for Save and completes Save even while a follow-up turn is sent in the same review', async () => {
    turnResponse = { ...turnFixture(), turn_index: 2 };
    await enterKeeperReview(ctx);
    await settle();
    submit('keeper-prepare-form');
    await settle();
    el('keeper-send-consent').checked = true;
    el('keeper-send-consent').dispatchEvent(new Event('change'));
    el('keeper-generate').click();
    await settle();

    // First displayed turn (v.turns === 0) must use server turn_index 2, never display counter 0.
    expect(document.querySelector('[data-keeper-save-turn="0"]')).toBeNull();
    const saveBtn = document.querySelector('[data-keeper-save-turn="2"]');
    expect(saveBtn).toBeTruthy();

    // Hold the Save request open while submitting an unrelated follow-up in the same review.
    const saveGate = deferred();
    pending = { path: '/save', ...saveGate };
    saveBtn.click();
    await settle();
    expect(saveBtn.disabled).toBe(true);

    // Send a follow-up turn (increments v.generation) while Save is still in flight.
    pending = null;
    turnResponse = { ...turnFixture(), turn_index: 3 };
    el('keeper-followup').value = 'Follow-up question while saving';
    submit('keeper-followup-form');
    await settle();

    // Now resolve the earlier Save request: it MUST settle cleanly instead of being discarded!
    saveGate.resolve({ ok: true, status: 200, json: async () => ({ id: 'save-turn-2', expires_at: '2027-01-07T12:00:00Z' }) });
    await settle();

    const saveReq = requests.find(r => r.path.endsWith('/save'));
    expect(saveReq.body).toEqual({ turn_index: 2 });
    expect(saveBtn.textContent).toBe('Saved');
    expect(saveBtn.hasAttribute('aria-busy')).toBe(false);
    expect(onSavedReviewsChanged).toHaveBeenCalledWith({ scopeId: 'orchard' });
  });
});
