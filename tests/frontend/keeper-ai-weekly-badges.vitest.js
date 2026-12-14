import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKeeperApi } from '../../public/app/features/keeper-ai/api.js';
import { createWeeklyBadgesController } from '../../public/app/features/keeper-ai/weekly-badges.js';
import { deferred } from './helpers/reports-test-context.js';

const el = id => document.getElementById(id);

let ctx, requests, summaryPayload, summaryFail, pending, demo, canUse, identityKey, workspace, badges, activeTab;

function renderOverviewCards() {
  el('overview-grid').innerHTML = `
    <article class="glass-card overview-card" data-enclosure="orchard">
      <header class="overview-card-heading"><h3>Example orchard</h3></header>
      <div class="overview-card-body"></div>
      <footer class="overview-card-links"><a class="btn secondary" href="?tab=tab-reports&amp;terrarium=orchard">Reports</a></footer>
    </article>
    <article class="glass-card overview-card" data-enclosure="savannah">
      <header class="overview-card-heading"><h3>Example savannah</h3></header>
      <div class="overview-card-body"></div>
      <footer class="overview-card-links"><a class="btn secondary" href="?tab=tab-reports&amp;terrarium=savannah">Reports</a></footer>
    </article>
  `;
}

beforeEach(() => {
  const template = document.createElement('template');
  template.innerHTML = readFileSync('public/html/06-tab-report.html', 'utf8');
  document.body.replaceChildren(
    template.content.querySelector('#tab-overview'),
    template.content.querySelector('#tab-reports')
  );
  renderOverviewCards();
  requests = [];
  summaryPayload = { scopes: [] };
  summaryFail = null;
  pending = null;
  demo = false;
  canUse = true;
  identityKey = 'owner-1';
  workspace = 'ws-1';
  activeTab = null;
  ctx = {
    state: {
      activeTerrarium: 'orchard',
      terrariumsRegistry: [
        { id: 'orchard', name: 'Example orchard' },
        { id: 'savannah', name: 'Example savannah' },
        { id: 'room', name: 'Room reference', role: 'reference' }
      ]
    },
    deps: { document }
  };
  const api = createKeeperApi({
    apiPathForTerrarium: (path, scope) => `${path}?terrarium=${encodeURIComponent(scope)}`,
    fetch: vi.fn(async (url, init = {}) => {
      requests.push({ url, method: init.method || 'GET', signal: init.signal });
      if (pending) return pending.promise;
      if (summaryFail) return { ok: false, status: summaryFail.status || 500, json: async () => ({ code: 'INTERNAL_ERROR' }) };
      return { ok: true, status: 200, json: async () => structuredClone(summaryPayload) };
    })
  });
  badges = createWeeklyBadgesController(ctx, {
    api,
    canUseProvider: () => canUse,
    getIdentityKey: () => identityKey,
    isDemo: () => demo,
    getWorkspaceKey: () => workspace,
    getActiveTabId: () => activeTab
  });
});

afterEach(() => {
  badges.stopRunningPoll();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('Keeper AI quiet weekly badges', () => {
  it('preserves an explicitly selected reference scope on refresh until cleared', async () => {
    ctx.state.auth = { enabled: true, authenticated: true, role: 'owner' };
    ctx.state.experimentalFeatures = { features: { keeper_ai: true } };
    summaryPayload = { scopes: [{ scope_id: 'orchard', badge: 'needs_review' }, { scope_id: 'room', badge: 'paused', running: true }] };
    await badges.refreshBadges();
    badges.applyReportsBadge('room');
    await badges.refreshBadges();
    expect(el('reports-weekly-badge').textContent).toBe('Keeper AI weekly paused.');
    expect(el('reports-weekly-running-badge').hidden).toBe(false);
    badges.applyReportsBadge(null);
    expect(el('reports-weekly-badge').textContent).toBe('Keeper AI weekly needs review.');
    expect(el('reports-weekly-running-badge').hidden).toBe(true);
  });

  it('polls only while Reports shows a running synthesis and stops when it finishes', async () => {
    vi.useFakeTimers();
    activeTab = 'tab-reports';
    ctx.state.auth = { enabled: true, authenticated: true, role: 'owner' };
    ctx.state.experimentalFeatures = { features: { keeper_ai: true } };
    summaryPayload = { scopes: [{ scope_id: 'orchard', running: true }] };
    await badges.refreshBadges();
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(2500);
    expect(requests).toHaveLength(2);
    summaryPayload = { scopes: [] };
    await vi.advanceTimersByTimeAsync(2500);
    expect(requests).toHaveLength(3);
    expect(el('reports-weekly-running-badge').hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10000);
    expect(requests).toHaveLength(3);
  });

  it('cancels polling on exit and schedules nothing for idle summaries', async () => {
    vi.useFakeTimers();
    activeTab = 'tab-reports';
    ctx.state.auth = { enabled: true, authenticated: true, role: 'owner' };
    ctx.state.experimentalFeatures = { features: { keeper_ai: true } };
    await badges.refreshBadges();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(requests).toHaveLength(1);
    summaryPayload = { scopes: [{ scope_id: 'orchard', running: true }] };
    await badges.refreshBadges();
    activeTab = 'tab-overview';
    badges.stopRunningPoll();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('stops bounded observation at the deadline even if a refresh hangs', async () => {
    vi.useFakeTimers();
    activeTab = 'tab-reports';
    ctx.state.auth = { enabled: true, authenticated: true, role: 'owner' };
    ctx.state.experimentalFeatures = { features: { keeper_ai: true } };
    summaryPayload = { scopes: [{ scope_id: 'orchard', running: true }] };
    await badges.refreshBadges();
    pending = deferred();
    await vi.advanceTimersByTimeAsync(90000);
    expect(requests).toHaveLength(2);
    expect(requests[1].signal.aborted).toBe(true);
    pending.resolve({ ok: true, status: 200, json: async () => summaryPayload });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('clears the deadline when a polling response belongs to a stale workspace', async () => {
    vi.useFakeTimers();
    activeTab = 'tab-reports';
    ctx.state.auth = { enabled: true, authenticated: true, role: 'owner' };
    ctx.state.experimentalFeatures = { features: { keeper_ai: true } };
    summaryPayload = { scopes: [{ scope_id: 'orchard', running: true }] };
    await badges.refreshBadges();
    pending = deferred();
    await vi.advanceTimersByTimeAsync(2500);
    workspace = 'other';
    pending.resolve({ ok: true, status: 200, json: async () => summaryPayload });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('stops polling after a summary refresh fails', async () => {
    vi.useFakeTimers();
    activeTab = 'tab-reports';
    ctx.state.auth = { enabled: true, authenticated: true, role: 'owner' };
    ctx.state.experimentalFeatures = { features: { keeper_ai: true } };
    summaryPayload = { scopes: [{ scope_id: 'orchard', running: true }] };
    await badges.refreshBadges();
    summaryFail = { status: 503 };
    await vi.advanceTimersByTimeAsync(2500);
    expect(requests).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('keeps an external refresh independent from a superseded in-flight poll', async () => {
    vi.useFakeTimers();
    activeTab = 'tab-reports';
    ctx.state.auth = { enabled: true, authenticated: true, role: 'owner' };
    ctx.state.experimentalFeatures = { features: { keeper_ai: true } };
    summaryPayload = { scopes: [{ scope_id: 'orchard', running: true }] };
    const response = { ok: true, status: 200, json: async () => summaryPayload };
    await badges.refreshBadges();
    const oldPoll = deferred();
    pending = oldPoll;
    await vi.advanceTimersByTimeAsync(2500);
    const external = deferred();
    pending = external;
    const refresh = badges.refreshBadges();
    badges.stopRunningPoll();
    expect(requests[2].signal.aborted).toBe(false);
    external.resolve(response);
    await refresh;
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    oldPoll.resolve(response);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(2);
    pending = null;
    await vi.advanceTimersByTimeAsync(2500);
    expect(requests).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(2);
  });
  it('shows AI running without overriding deterministic running', async () => {
    ctx.state.auth = { enabled: true, authenticated: true, role: 'owner' };
    ctx.state.experimentalFeatures = { features: { keeper_ai: true } };
    summaryPayload = { scopes: [{ scope_id: 'orchard', running: true, running_week: '2026-07-11' }] };
    await badges.refreshBadges();
    const running = el('reports-weekly-running-badge');
    const text = el('reports-weekly-running-badge-text');
    expect(running.hidden).toBe(false);
    expect(text.textContent).toBe('Running Keeper AI synthesis…');
    expect(el('reports-weekly-badge').hidden).toBe(true);
    running.dataset.deterministicRunning = 'true';
    text.textContent = 'Deterministic running';
    await badges.refreshBadges();
    expect(running.dataset.aiRunning).toBe('true');
    expect(text.textContent).toBe('Deterministic running');
    badges.clearBadges();
    expect(running.hidden).toBe(false);
    expect(text.textContent).toBe('Deterministic running');
    expect(running.dataset.aiRunning).toBeUndefined();
  });
  it('stays completely silent when all scopes are healthy', async () => {
    summaryPayload = {
      scopes: [
        { scope_id: 'orchard', status: 'healthy', badge: null },
        { scope_id: 'room', kind: 'reference', status: 'completed', badge: null }
      ]
    };
    await badges.refreshBadges();
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('/api/keeper-ai/weekly/summary');
    expect(document.querySelectorAll('.overview-weekly-ai-row')).toHaveLength(0);
    expect(el('overview-weekly-reference-badges').hidden).toBe(true);
    expect(el('reports-weekly-badge').hidden).toBe(true);
  });

  it('renders exact quiet text badges on affected Overview cards, reference-zone row, and Reports summary, then clears when resolved', async () => {
    summaryPayload = {
      scopes: {
        orchard: { scope_kind: 'enclosure', scope_name: 'Example orchard', badge: 'needs_review', status: 'failed_manual_retry' },
        savannah: { scope_kind: 'enclosure', scope_name: 'Example savannah', badge: 'waiting_allowance', status: 'waiting_daily_cap' },
        room: { scope_kind: 'reference', scope_name: 'Room reference', badge: 'paused', status: 'paused_reconfirm' }
      }
    };
    await badges.refreshBadges();

    const orchardCard = document.querySelector('[data-enclosure="orchard"]');
    const orchardBadge = orchardCard.querySelector('.weekly-ai-badge');
    expect(orchardBadge.textContent).toBe('Keeper AI weekly needs review.');
    expect(orchardBadge.dataset.badgeTone).toBe('warning');
    expect(orchardCard.querySelector('.overview-weekly-ai-row').nextElementSibling.className).toBe('overview-card-links');

    const savannahBadge = document.querySelector('[data-enclosure="savannah"] .weekly-ai-badge');
    expect(savannahBadge.textContent).toBe('Keeper AI weekly waiting for allowance.');
    expect(savannahBadge.dataset.badgeTone).toBe('info');

    const refBox = el('overview-weekly-reference-badges');
    expect(refBox.hidden).toBe(false);
    expect(refBox.textContent).toContain('Room reference');
    expect(refBox.textContent).toContain('Keeper AI weekly paused.');
    expect(refBox.querySelector('[data-overview-weekly-reports]')).not.toBeNull();

    expect(el('reports-weekly-badge').hidden).toBe(false);
    expect(el('reports-weekly-badge').textContent).toBe('Keeper AI weekly needs review.');

    // Resolve all issues -> everything goes silent again
    summaryPayload = { scopes: [] };
    await badges.refreshBadges();
    expect(document.querySelectorAll('.overview-weekly-ai-row')).toHaveLength(0);
    expect(el('overview-weekly-reference-badges').hidden).toBe(true);
    expect(el('reports-weekly-badge').hidden).toBe(true);
  });

  it('makes zero requests in Demo mode or when unauthenticated, and discards stale-workspace responses silently', async () => {
    demo = true;
    await badges.refreshBadges();
    expect(requests).toHaveLength(0);

    demo = false;
    canUse = false;
    await badges.refreshBadges();
    expect(requests).toHaveLength(0);

    // Stale workspace fence
    canUse = true;
    const gate = deferred();
    pending = gate;
    const staleCall = badges.refreshBadges();
    workspace = 'ws-2';
    gate.resolve({
      ok: true,
      status: 200,
      json: async () => ({ scopes: [{ scope_id: 'orchard', badge: 'needs_review' }] })
    });
    await staleCall;
    expect(document.querySelectorAll('.overview-weekly-ai-row')).toHaveLength(0);
    expect(el('reports-weekly-badge').hidden).toBe(true);

    // Transient server error is ignored silently without throwing
    pending = null;
    summaryFail = { status: 503 };
    await expect(badges.refreshBadges()).resolves.toBeNull();
    expect(document.querySelectorAll('.overview-weekly-ai-row')).toHaveLength(0);
  });
});
