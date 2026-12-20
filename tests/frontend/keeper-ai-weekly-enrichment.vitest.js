import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKeeperApi } from '../../public/app/features/keeper-ai/api.js';
import { createWeeklyPanelController } from '../../public/app/features/keeper-ai/weekly-panel.js';
import { deferred } from './helpers/reports-test-context.js';

const el = id => document.getElementById(id);
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function enrichmentFixture() {
  return {
    revision_id: 'weekly-orchard-2026-07-11',
    period: { startDate: '2026-07-04', endDate: '2026-07-10', timezone: 'Etc/UTC' },
    saved_at: '2026-07-11T05:05:00.000Z',
    expires_at: '2026-10-03T05:05:00.000Z',
    notes_included: false,
    response: {
      answer: 'Weekly air temperature stayed steady across comparable periods with one afternoon sensor gap.',
      evidence_backed_findings: [{
        title: 'Comparable week mean stayed close',
        detail: 'Upper probe mean stayed within 0.4 C of the prior week.',
        evidence_ids: ['E-TEMP-WEEK'],
        review_order: 'Review first',
        confidence: 'Medium'
      }],
      missing_limited_evidence: ['One two-hour gap occurred on Thursday afternoon.'],
      manual_questions_checks: ['Check probe cable seating on the upper ledge.'],
      approved_source_views: ['E-TEMP-WEEK']
    },
    provenance: {
      provider: 'Google',
      model: 'gemini-example',
      model_version: 'example-001',
      generated_at: '2026-07-11T05:04:00.000Z',
      prompt_version: 'keeper-ai-turn-v6',
      schema_version: 'keeper-ai-response-v2'
    }
  };
}

let ctx, controller, requests, scopeState, enrichmentData, factData, failPath, pending, confirmResult, confirmCalls, role, authenticated, demo, onStatusChanged, panel, activeTab;

function buildController() {
  const api = createKeeperApi({
    apiPathForTerrarium: (path, scope) => `${path}?terrarium=${encodeURIComponent(scope)}`,
    isDemoMode: () => demo,
    fetch: vi.fn(async (url, init = {}) => {
      const parsed = new URL(url, 'http://localhost');
      const path = parsed.pathname;
      const body = init.body ? JSON.parse(init.body) : undefined;
      requests.push({ url, path, method: init.method || 'GET', body, signal: init.signal });
      if (pending && path.endsWith(pending.path)) {
        const override = await pending.promise;
        if (override) return override;
      }
      if (failPath && path.endsWith(failPath.path)) {
        return { ok: false, status: failPath.status || 400, json: async () => ({ code: failPath.code || 'REQUEST_FAILED', message: 'PRIVATE_RAW_PROVIDER_TEXT' }) };
      }
      if (path.endsWith('/weekly/scope') && (init.method || 'GET') === 'PUT') {
        const nextPolicy = { ...scopeState.policy };
        if (body.enabled === false) {
          nextPolicy.enabled = false;
          nextPolicy.include_notes = false;
          nextPolicy.needs_reconfirm = false;
          nextPolicy.consent_revision = (nextPolicy.consent_revision || 0) + 1;
        } else if (body.enabled === true && body.confirm_enrichment === true) {
          nextPolicy.enabled = true;
          nextPolicy.needs_reconfirm = false;
          nextPolicy.consented_provider = scopeState.active_provider;
          nextPolicy.consented_connection = scopeState.active_connection;
          nextPolicy.consent_revision = (nextPolicy.consent_revision || 0) + 1;
        }
        if (body.include_notes === true && body.confirm_notes === true) {
          nextPolicy.include_notes = true;
          nextPolicy.notes_needs_reconfirm = false;
          nextPolicy.consent_revision = (nextPolicy.consent_revision || 0) + 1;
        } else if (body.include_notes === false) {
          nextPolicy.include_notes = false;
          nextPolicy.notes_needs_reconfirm = false;
          nextPolicy.consent_revision = (nextPolicy.consent_revision || 0) + 1;
        }
        scopeState = {
          ...scopeState,
          policy: nextPolicy,
          job: null,
          badge: null
        };
        return { ok: true, status: 200, json: async () => structuredClone(scopeState) };
      }
      if (path.endsWith('/weekly/scope')) {
        return { ok: true, status: 200, json: async () => structuredClone(scopeState) };
      }
      if (path.endsWith('/weekly/retry')) {
        scopeState = { ...scopeState, job: { status: 'completed' }, badge: null };
        return { ok: true, status: 200, json: async () => structuredClone(scopeState) };
      }
      if (path.includes('/weekly/enrichments/') && path.includes('/evidence/')) {
        return { ok: true, status: 200, json: async () => structuredClone(factData) };
      }
      if (path.includes('/weekly/enrichments/')) {
        if (!enrichmentData) return { ok: false, status: 404, json: async () => ({ code: 'ENRICHMENT_NOT_FOUND' }) };
        return { ok: true, status: 200, json: async () => structuredClone(enrichmentData) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    })
  });

  return createWeeklyPanelController(ctx, {
    api,
    canUseProvider: () => authenticated && !demo && ['owner', 'keeper'].includes(role),
    isOwner: () => authenticated && !demo && role === 'owner',
    isDemo: () => demo,
    getIdentityKey: () => `${authenticated}|${role}|${demo}`,
    getActiveTabId: () => activeTab,
    showConfirmDialog: vi.fn(async opts => {
      confirmCalls.push(opts);
      return confirmResult;
    }),
    onStatusChanged
  });
}

beforeEach(() => {
  const template = document.createElement('template');
  template.innerHTML = readFileSync('public/html/06-tab-report.html', 'utf8');
  document.body.replaceChildren(template.content.querySelector('#tab-reports'));
  controller = new AbortController();
  requests = [];
  confirmCalls = [];
  confirmResult = true;
  role = 'owner';
  authenticated = true;
  demo = false;
  activeTab = 'tab-reports';
  failPath = null;
  pending = null;
  onStatusChanged = vi.fn();
  scopeState = {
    scope: { id: 'orchard', kind: 'enclosure', name: 'Example orchard' },
    active_provider: 'google',
    active_connection: null,
    provider_config_epoch: 4,
    provider_ready: true,
    policy: { enabled: false, include_notes: false, needs_reconfirm: false, notes_needs_reconfirm: false, consented_provider: null, consent_revision: 0 },
    job: null,
    badge: null
  };
  enrichmentData = enrichmentFixture();
  factData = { id: 'E-TEMP-WEEK', label: 'Weekly upper air mean', value: { temp_c: 24.2 }, section: 'Climate' };
  ctx = {
    state: { experimentalFeatures: { features: { keeper_ai: true } }, terrariumsRegistry: [{ id: 'orchard' }, { id: 'demo-legacy' }] },
    deps: { document },
    actions: {}
  };
  panel = buildController();
  panel.bind({ signal: controller.signal });
});

afterEach(() => {
  controller.abort();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('Keeper AI weekly enrichment panel', () => {
  it('does not poll stale in-flight status when running is explicitly false', async () => {
    vi.useFakeTimers();
    scopeState = { ...scopeState, running: false, job: { status: 'generation_in_flight' } };
    await panel.loadScope({ scopeId: 'orchard', workspace: 'ws-1' });
    await vi.advanceTimersByTimeAsync(10000);
    expect(requests.filter(r => r.path.endsWith('/weekly/scope'))).toHaveLength(1);
    expect(el('reports-weekly-ai-running').hidden).toBe(true);
    vi.useRealTimers();
  });
  it('ignores a scope response after leaving Reports', async () => {
    pending = { path: '/weekly/scope', ...deferred() };
    const work = panel.loadScope({ scopeId: 'orchard', workspace: 'ws-1' });
    activeTab = 'tab-overview';
    pending.resolve({ ok: true, status: 200, json: async () => ({ ...scopeState, running: true }) });
    await work;
    expect(el('reports-weekly-ai-running').hidden).toBe(true);
  });
  it('polls running synthesis gently and reloads the selected saved synthesis on completion', async () => {
    vi.useFakeTimers();
    scopeState = { ...scopeState, running: true, running_week: '2026-07-11', stage: 'counting' };
    enrichmentData = null;
    await panel.loadScope({ scopeId: 'orchard', workspace: 'ws-1' });
    await panel.loadWeekEnrichment({ scopeId: 'orchard', revisionId: 'weekly-orchard-2026-07-11', workspace: 'ws-1' });
    expect(el('reports-weekly-ai-running').hidden).toBe(false);
    expect(el('reports-weekly-ai-running-text').textContent).toBe('Running Keeper AI weekly synthesis for 2026-07-11…');
    await vi.advanceTimersByTimeAsync(2999);
    expect(requests.filter(r => r.path.endsWith('/weekly/scope'))).toHaveLength(1);
    enrichmentData = enrichmentFixture();
    scopeState = { ...scopeState, running: false, job: { status: 'completed' } };
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(el('reports-weekly-ai-running').hidden).toBe(true);
    expect(el('reports-weekly-ai-result').textContent).toContain('Weekly air temperature stayed steady');
    expect(onStatusChanged).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
  it('defaults Owner switches off, confirms enabling and notes separately, reverts on cancel, and preserves saved synthesis when disabled', async () => {
    await panel.loadScope({ scopeId: 'orchard', scopeName: 'Example orchard', workspace: 'ws-1' });
    await panel.loadWeekEnrichment({ scopeId: 'orchard', revisionId: 'weekly-orchard-2026-07-11', workspace: 'ws-1' });
    expect(el('reports-weekly-ai-panel').hidden).toBe(false);
    expect(el('reports-weekly-ai-controls').hidden).toBe(false);
    expect(el('reports-weekly-ai-enabled').checked).toBe(false);
    expect(el('reports-weekly-ai-notes').checked).toBe(false);
    expect(el('reports-weekly-ai-notes').disabled).toBe(true);
    expect(el('reports-weekly-ai-state-badge').hidden).toBe(true);
    expect(el('reports-weekly-ai-status').hidden).toBe(true);
    expect(el('reports-weekly-ai-result').hidden).toBe(false);

    // Cancel enabling weekly AI -> reverts switch, zero PUT calls
    confirmResult = false;
    el('reports-weekly-ai-enabled').checked = true;
    el('reports-weekly-ai-enabled').dispatchEvent(new Event('change'));
    await settle();
    expect(confirmCalls).toHaveLength(1);
    const enableDialogBody = confirmCalls[0].sections.map(s => s.body).join(' ');
    expect(enableDialogBody).toContain('Google');
    expect(enableDialogBody).toContain('Saturday 05:00');
    expect(enableDialogBody.toLowerCase()).not.toContain('guaranteed');
    expect(el('reports-weekly-ai-enabled').checked).toBe(false);
    expect(requests.filter(r => r.method === 'PUT')).toHaveLength(0);

    // Confirm enabling weekly AI
    confirmResult = true;
    el('reports-weekly-ai-enabled').checked = true;
    el('reports-weekly-ai-enabled').dispatchEvent(new Event('change'));
    await settle();
    expect(el('reports-weekly-ai-enabled').checked).toBe(true);
    expect(el('reports-weekly-ai-notes').disabled).toBe(false);
    expect(requests.findLast(r => r.method === 'PUT').body).toEqual({
      enabled: true, confirm_enrichment: true,
      expected_provider: 'google', expected_connection: null, expected_consent_revision: 0,
      expected_scope_kind: 'enclosure', expected_provider_config_epoch: 4
    });
    expect(onStatusChanged).toHaveBeenCalledTimes(1);

    // Cancel enabling notes -> reverts notes switch, zero new PUT calls
    confirmResult = false;
    el('reports-weekly-ai-notes').checked = true;
    el('reports-weekly-ai-notes').dispatchEvent(new Event('change'));
    await settle();
    expect(confirmCalls).toHaveLength(3);
    expect(confirmCalls[2].sections.map(s => s.body).join(' ')).toContain('untrusted context');
    expect(el('reports-weekly-ai-notes').checked).toBe(false);
    expect(requests.filter(r => r.method === 'PUT')).toHaveLength(1);

    // Confirm enabling notes
    confirmResult = true;
    el('reports-weekly-ai-notes').checked = true;
    el('reports-weekly-ai-notes').dispatchEvent(new Event('change'));
    await settle();
    expect(el('reports-weekly-ai-notes').checked).toBe(true);
    expect(requests.findLast(r => r.method === 'PUT').body).toEqual({
      include_notes: true, confirm_notes: true,
      expected_provider: 'google', expected_connection: null, expected_consent_revision: 1,
      expected_scope_kind: 'enclosure', expected_provider_config_epoch: 4
    });

    // Turning weekly AI OFF sends immediately without dialog and keeps saved weekly synthesis readable
    const dialogCountBeforeOff = confirmCalls.length;
    el('reports-weekly-ai-enabled').checked = false;
    el('reports-weekly-ai-enabled').dispatchEvent(new Event('change'));
    await settle();
    expect(confirmCalls).toHaveLength(dialogCountBeforeOff);
    expect(el('reports-weekly-ai-enabled').checked).toBe(false);
    expect(el('reports-weekly-ai-result').hidden).toBe(false);
    expect(el('reports-weekly-ai-result').textContent).toContain('Weekly air temperature stayed steady');
  });

  it('gives Keepers read-only policy text plus confirmed manual retry without exposing raw provider error text', async () => {
    role = 'keeper';
    scopeState = {
      scope: { id: 'orchard', kind: 'enclosure' }, provider_config_epoch: 4,
      can_retry: true,
      active_provider: 'openai',
      provider_ready: true,
      policy: { enabled: true, include_notes: false, needs_reconfirm: false, consented_provider: 'openai', consent_revision: 0 },
      job: {
        status: 'failed_manual_retry',
        revision_id: 'weekly-enclosure-2026-07-11-1783746000000', saturday: '2026-07-11',
        error_code: 'RATE_LIMIT'
      },
      badge: 'needs_review'
    };
    await panel.loadScope({ scopeId: 'orchard', scopeName: 'Example orchard', workspace: 'ws-1' });
    expect(el('reports-weekly-ai-controls').hidden).toBe(true);
    expect(el('reports-weekly-ai-note').textContent).toContain('Only an Owner can change Keeper AI weekly synthesis settings');
    expect(el('reports-weekly-ai-state-badge').textContent).toBe('Keeper AI weekly needs review.');
    expect(el('reports-weekly-ai-status').textContent).toContain('provider is limiting requests');
    expect(el('reports-weekly-ai-status').textContent).not.toContain('PRIVATE_RAW_PROVIDER_TEXT');
    expect(el('reports-weekly-ai-retry').hidden).toBe(false);

    // Cancel retry -> no POST
    confirmResult = false;
    el('reports-weekly-ai-retry').click();
    await settle();
    expect(requests.filter(r => r.path.endsWith('/weekly/retry'))).toHaveLength(0);

    // Confirm retry -> posts exact confirmed retry body compatible with real HTTP API
    confirmResult = true;
    el('reports-weekly-ai-retry').click();
    await settle();
    const retryReq = requests.find(r => r.path.endsWith('/weekly/retry'));
    expect(retryReq).toBeTruthy();
    expect(retryReq.body).toEqual({
      consent: true,
      revision_id: 'weekly-enclosure-2026-07-11-1783746000000',
      expected_consent_revision: 0
    });
    expect(el('reports-weekly-ai-state-badge').hidden).toBe(true);
    expect(onStatusChanged).toHaveBeenCalledTimes(1);
  });

  it('handles provider reconfirm state, Azure connection display/binding, legacy demo-* workspace=registered, and locks notes until Owner reconfirms', async () => {
    scopeState = {
      scope: { id: 'demo-legacy', kind: 'enclosure', name: 'Legacy' },
      active_provider: 'azure_foundry',
      active_connection: { resource: 'my-foundry', deployment: 'gpt-54-mini' },
      provider_config_epoch: 7,
      provider_ready: true,
      policy: { enabled: true, include_notes: false, needs_reconfirm: true, consented_provider: 'google', consent_revision: 3 },
      job: { status: 'paused_reconfirm' },
      badge: 'paused'
    };
    await panel.loadScope({ scopeId: 'demo-legacy', scopeName: 'Legacy', workspace: 'ws-1' });
    expect(requests.at(-1).url).toContain('workspace=registered');
    expect(el('reports-weekly-ai-state-badge').textContent).toBe('Keeper AI weekly paused.');
    expect(el('reports-weekly-ai-notes').disabled).toBe(true);
    expect(el('reports-weekly-ai-reconfirm').hidden).toBe(false);
    expect(el('reports-weekly-ai-reconfirm').textContent).toBe('Reconfirm for Azure AI Foundry');

    el('reports-weekly-ai-reconfirm').click();
    await settle();
    const dialogText = confirmCalls.at(-1).sections.map(s => s.body).join(' ');
    expect(dialogText).toContain('my-foundry');
    expect(dialogText).toContain('gpt-54-mini');
    expect(requests.findLast(r => r.method === 'PUT').body).toEqual({
      enabled: true, confirm_enrichment: true,
      expected_provider: 'azure_foundry',
      expected_connection: { resource: 'my-foundry', deployment: 'gpt-54-mini' },
      expected_consent_revision: 3,
      expected_scope_kind: 'enclosure',
      expected_provider_config_epoch: 7
    });
    expect(el('reports-weekly-ai-reconfirm').hidden).toBe(true);
    expect(el('reports-weekly-ai-state-badge').hidden).toBe(true);
  });

  it('keeps already-saved weekly synthesis and fact inspection readable when keeper_ai experiment is off', async () => {
    ctx.state.experimentalFeatures = { features: { keeper_ai: false } };
    scopeState = {
      active_provider: 'google',
      provider_ready: true,
      policy: { enabled: false, include_notes: false, needs_reconfirm: false, consented_provider: null },
      job: null,
      badge: null
    };
    await panel.loadScope({ scopeId: 'orchard', scopeName: 'Example orchard', workspace: 'ws-1' });
    await panel.loadWeekEnrichment({ scopeId: 'orchard', revisionId: 'weekly-orchard-2026-07-11', workspace: 'ws-1' });
    expect(el('reports-weekly-ai-panel').hidden).toBe(true);
    expect(requests.filter(r => r.url.includes('/weekly/scope'))).toHaveLength(0);
    expect(el('reports-weekly-ai-result').hidden).toBe(false);
    expect(el('reports-weekly-ai-result').textContent).toContain('Weekly air temperature stayed steady');

    const inspectBtn = el('reports-weekly-ai-result').querySelector('[data-keeper-evidence="E-TEMP-WEEK"]');
    inspectBtn.click();
    await settle();
    expect(inspectBtn.nextElementSibling.textContent).toContain('24.2');
    expect(requests.some(r => r.url.includes('/weekly/enrichments/weekly-orchard-2026-07-11/evidence/E-TEMP-WEEK?terrarium=orchard'))).toBe(true);
  });

  it('stays quiet when selected week has no saved enrichment, suppresses Demo/unauth calls, and fences A-B-A races', async () => {
    enrichmentData = null;
    await panel.loadScope({ scopeId: 'orchard', scopeName: 'Example orchard', workspace: 'ws-1' });
    await panel.loadWeekEnrichment({ scopeId: 'orchard', revisionId: 'weekly-orchard-2026-07-11', workspace: 'ws-1' });
    expect(el('reports-weekly-ai-result').hidden).toBe(true);
    expect(el('reports-weekly-ai-result').textContent).toBe('');

    // A -> B -> A race fencing on enrichment load
    enrichmentData = enrichmentFixture();
    const staleGate = deferred();
    pending = { path: '/weekly-orchard-old', ...staleGate };
    const stalePromise = panel.loadWeekEnrichment({ scopeId: 'orchard', revisionId: 'weekly-orchard-old', workspace: 'ws-1' });
    await settle();
    pending = null;
    const replacement = enrichmentFixture();
    replacement.response.answer = 'Fresh replacement week answer.';
    enrichmentData = replacement;
    await panel.loadWeekEnrichment({ scopeId: 'orchard', revisionId: 'weekly-orchard-new', workspace: 'ws-1' });
    staleGate.resolve({ ok: true, status: 200, json: async () => enrichmentFixture() });
    await stalePromise;
    expect(el('reports-weekly-ai-result').textContent).toContain('Fresh replacement week answer.');
    expect(el('reports-weekly-ai-result').textContent).not.toContain('Weekly air temperature stayed steady');

    // Demo mode makes zero requests
    const countBeforeDemo = requests.length;
    demo = true;
    await panel.loadScope({ scopeId: 'demo-arcadia', scopeName: 'Demo', workspace: 'demo' });
    await panel.loadWeekEnrichment({ scopeId: 'demo-arcadia', revisionId: 'rev-1', workspace: 'demo' });
    expect(requests).toHaveLength(countBeforeDemo);
    expect(el('reports-weekly-ai-note').textContent).toContain('Demo Mode');
    expect(el('reports-weekly-ai-controls').hidden).toBe(true);
  });

  it('suppresses stale waiting/paused badges when opted out and prioritizes reconfirmation over allowance waits', async () => {
    // Opted out with a stale waiting_daily_cap job must stay quiet (no waiting badge or guidance).
    scopeState = {
      scope: { id: 'orchard', kind: 'enclosure', name: 'Example orchard' },
      active_provider: 'google',
      active_connection: null,
      provider_config_epoch: 4,
      provider_ready: true,
      policy: { enabled: false, include_notes: false, needs_reconfirm: false, notes_needs_reconfirm: false, consented_provider: null, consent_revision: 2 },
      job: { status: 'waiting_daily_cap', revision_id: 'weekly-orchard-2026-07-11' },
      badge: 'waiting_allowance'
    };
    await panel.loadScope({ scopeId: 'orchard', scopeName: 'Example orchard', workspace: 'ws-1' });
    expect(el('reports-weekly-ai-state-badge').hidden).toBe(true);
    expect(el('reports-weekly-ai-status').hidden).toBe(true);

    // Provider change while job was waiting_daily_cap must show paused/reconfirm rather than waiting_allowance.
    scopeState = {
      ...scopeState,
      active_provider: 'openai',
      policy: { enabled: true, include_notes: false, needs_reconfirm: true, notes_needs_reconfirm: false, consented_provider: 'google', consent_revision: 3 },
      job: { status: 'waiting_daily_cap', revision_id: 'weekly-orchard-2026-07-11' },
      badge: 'waiting_allowance'
    };
    await panel.loadScope({ scopeId: 'orchard', scopeName: 'Example orchard', workspace: 'ws-1' });
    expect(el('reports-weekly-ai-state-badge').hidden).toBe(false);
    expect(el('reports-weekly-ai-state-badge').textContent).toBe('Keeper AI weekly paused.');
    expect(el('reports-weekly-ai-reconfirm').hidden).toBe(false);
  });
});
