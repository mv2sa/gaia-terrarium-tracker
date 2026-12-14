import { requirePorts } from '../../core/ports.js';
import { experimentalFeatureEnabled } from '../../core/experimental-access.js';
import { escapeText } from './presentation.js';

const defaultWorkspaceKey = ctx => [ctx.state?.evidenceEpoch || 0, ctx.state?.demoModeActive,
  ctx.state?.demoTerrariumId, ctx.state?.activeTerrarium, ctx.state?.auth?.userId, ctx.state?.auth?.role,
  ctx.state?.auth?.authenticated].join('|');

const WEEKLY_BADGE_LABELS = Object.freeze({
  needs_review: 'Keeper AI weekly needs review.',
  waiting_allowance: 'Keeper AI weekly waiting for allowance.',
  paused: 'Keeper AI weekly paused.'
});

const BADGE_TONES = Object.freeze({
  needs_review: 'warning',
  waiting_allowance: 'info',
  paused: 'muted'
});

const BADGE_PRIORITY = Object.freeze({ needs_review: 3, paused: 2, waiting_allowance: 1 });
const RUNNING_POLL_MS = 2500;
const RUNNING_POLL_MAX_MS = 90000;

function normalizeBadgeCode(item) {
  const raw = typeof item?.badge === 'string' ? item.badge
    : typeof item?.status === 'string' ? item.status
      : typeof item?.state === 'string' ? item.state : '';
  if (Object.hasOwn(WEEKLY_BADGE_LABELS, raw)) return raw;
  if (['failed_manual_retry', 'failed', 'save_uncertain'].includes(raw)) return 'needs_review';
  if (['deferred_allowance', 'waiting_daily_cap', 'waiting_capacity'].includes(raw)) return 'waiting_allowance';
  if (['needs_reconfirm', 'paused_reconfirm', 'provider_changed'].includes(raw)) return 'paused';
  return null;
}

function parseSummaryScopes(raw, registry = []) {
  let rows = [];
  if (Array.isArray(raw?.scopes)) rows = raw.scopes;
  else if (raw?.scopes && typeof raw.scopes === 'object') {
    rows = Object.entries(raw.scopes).map(([id, entry]) => ({ ...(entry && typeof entry === 'object' ? entry : {}), scope_id: id }));
  } else if (Array.isArray(raw?.items)) rows = raw.items;
  else if (Array.isArray(raw?.badges)) rows = raw.badges;
  const regMap = new Map((registry || []).map(item => [item.id, item]));
  const result = new Map();
  for (const item of rows) {
    const id = typeof item?.scope_id === 'string' && item.scope_id ? item.scope_id
      : typeof item?.id === 'string' && item.id ? item.id : '';
    const badge = normalizeBadgeCode(item);
    if (!id || (!badge && item?.running !== true)) continue;
    const reg = regMap.get(id);
    const kind = item.scope_kind === 'reference' || item.kind === 'reference' || item.role === 'reference' || reg?.role === 'reference'
      ? 'reference' : 'enclosure';
    const name = typeof item.scope_name === 'string' && item.scope_name ? item.scope_name
      : typeof item.name === 'string' && item.name ? item.name
        : reg?.name || id;
    const runningWeek = typeof item.running_week === 'string' && item.running_week ? item.running_week : null;
    result.set(id, Object.freeze({ id, name, kind, badge, running: item.running === true, runningWeek }));
  }
  return result;
}

function highestPriorityEntry(entries) {
  let best = null;
  for (const entry of entries) {
    if (!best || BADGE_PRIORITY[entry.badge] > BADGE_PRIORITY[best.badge]) best = entry;
  }
  return best;
}

export function createWeeklyBadgesController(ctx, rawPorts) {
  const api = requirePorts('Keeper weekly badges API', rawPorts?.api, ['weeklySummary']);
  const basePorts = requirePorts('Keeper weekly badges', rawPorts, [
    'canUseProvider', 'getIdentityKey', 'isDemo'
  ]);
  const ports = Object.freeze({
    ...basePorts,
    api,
    getWorkspaceKey: typeof rawPorts.getWorkspaceKey === 'function' ? rawPorts.getWorkspaceKey : () => defaultWorkspaceKey(ctx),
    getActiveTabId: typeof rawPorts.getActiveTabId === 'function' ? rawPorts.getActiveTabId : () => null
  });

  const state = {
    generation: 0,
    controller: null,
    scopes: new Map(),
    selectedScopeId: null,
    pollTimer: null,
    pollDeadlineTimer: null,
    pollDeadline: null,
    pollController: null,
    pollToken: 0
  };

  function stopRunningPoll() {
    state.pollToken++;
    clearTimeout(state.pollTimer);
    clearTimeout(state.pollDeadlineTimer);
    state.pollTimer = null;
    state.pollDeadlineTimer = null;
    state.pollDeadline = null;
    state.pollController?.abort();
    state.pollController = null;
  }

  function syncRunningPoll(running) {
    if (!running || ports.getActiveTabId() !== 'tab-reports') { stopRunningPoll(); return; }
    if (state.pollTimer !== null || state.pollController !== null) return;
    if (state.pollDeadline === null) {
      state.pollDeadline = Date.now() + RUNNING_POLL_MAX_MS;
      state.pollDeadlineTimer = setTimeout(stopRunningPoll, RUNNING_POLL_MAX_MS);
    }
    const remaining = state.pollDeadline - Date.now();
    if (remaining <= 0) { stopRunningPoll(); return; }
    state.pollTimer = setTimeout(async () => {
      state.pollTimer = null;
      if (ports.getActiveTabId() !== 'tab-reports' || Date.now() >= state.pollDeadline) { stopRunningPoll(); return; }
      const token = state.pollToken;
      const result = await refreshBadges({ surface: 'reports', fromPoll: true });
      if (token === state.pollToken && result === null) stopRunningPoll();
    }, Math.min(RUNNING_POLL_MS, remaining));
  }

  function applyOverviewBadges(root = ctx.deps.document?.getElementById('overview-grid')) {
    const doc = ctx.deps.document;
    if (root) {
      for (const card of root.querySelectorAll('.overview-card[data-enclosure]')) {
        card.querySelectorAll('.overview-weekly-ai-row').forEach(el => el.remove());
        const entry = state.scopes.get(card.dataset.enclosure);
        if (!entry?.badge) continue;
        const row = doc.createElement('div');
        row.className = 'overview-weekly-ai-row';
        const pill = doc.createElement('span');
        pill.className = 'weekly-ai-badge';
        pill.dataset.badgeTone = BADGE_TONES[entry.badge];
        pill.textContent = WEEKLY_BADGE_LABELS[entry.badge];
        row.append(pill);
        const footer = card.querySelector('.overview-card-links');
        if (footer) card.insertBefore(row, footer);
        else card.append(row);
      }
    }
    const refBox = doc?.getElementById('overview-weekly-reference-badges');
    if (!refBox) return;
    const refs = [...state.scopes.values()].filter(entry => entry.kind === 'reference' && entry.badge);
    if (!refs.length) {
      refBox.replaceChildren();
      refBox.hidden = true;
      return;
    }
    const rowsHtml = refs.map(entry => `<li class="overview-weekly-ref-item"><span class="overview-weekly-ref-name">${escapeText(entry.name)}</span><span class="weekly-ai-badge" data-badge-tone="${BADGE_TONES[entry.badge]}">${escapeText(WEEKLY_BADGE_LABELS[entry.badge])}</span></li>`).join('');
    refBox.innerHTML = `<div class="overview-weekly-ref-body"><ul class="overview-weekly-ref-list">${rowsHtml}</ul><a class="btn tertiary small" href="?tab=tab-reports" data-overview-weekly-reports>Open Weekly reports</a></div>`;
    refBox.hidden = false;
  }

  function applyReportsBadge(explicitScopeId) {
    if (explicitScopeId !== undefined) state.selectedScopeId = explicitScopeId || null;
    const doc = ctx.deps.document;
    const badgeEl = doc?.getElementById('reports-weekly-badge');
    if (!badgeEl) return;
    const entries = [...state.scopes.values()];
    const targetScopeId = state.selectedScopeId || ctx.state.activeTerrarium;
    const entry = state.scopes.get(targetScopeId)
      || (!state.selectedScopeId && (highestPriorityEntry(entries.filter(item => item.badge)) || entries.find(item => item.running)));
    const running = doc.getElementById('reports-weekly-running-badge');
    const runningText = doc.getElementById('reports-weekly-running-badge-text');
    const aiRunning = Boolean(entry?.running && experimentalFeatureEnabled(ctx, 'keeper_ai'));
    syncRunningPoll(aiRunning);
    if (running) {
      if (aiRunning) running.dataset.aiRunning = 'true';
      else delete running.dataset.aiRunning;
      if (running.dataset.deterministicRunning !== 'true') {
        running.hidden = !aiRunning;
        if (runningText) runningText.textContent = aiRunning ? 'Running Keeper AI synthesis…' : '';
      }
    }
    if (!entry?.badge) {
      badgeEl.hidden = true;
      badgeEl.textContent = '';
      badgeEl.removeAttribute('data-badge-tone');
      return;
    }
    badgeEl.textContent = WEEKLY_BADGE_LABELS[entry.badge];
    badgeEl.dataset.badgeTone = BADGE_TONES[entry.badge];
    badgeEl.hidden = false;
  }

  function clearBadges() {
    stopRunningPoll();
    state.generation++;
    state.controller?.abort();
    state.controller = null;
    state.scopes = new Map();
    state.selectedScopeId = null;
    applyOverviewBadges();
    applyReportsBadge();
  }

  async function refreshBadges({ surface, fromPoll = false } = {}) {
    if (!fromPoll && state.pollController) {
      state.pollToken++;
      state.pollController = null;
    }
    if (ports.isDemo() || ports.canUseProvider() !== true) {
      clearBadges();
      return null;
    }
    state.controller?.abort();
    const generation = ++state.generation;
    const identity = ports.getIdentityKey();
    const workspace = ports.getWorkspaceKey();
    const controller = new AbortController();
    state.controller = controller;
    if (fromPoll) state.pollController = controller;
    const current = () => generation === state.generation && !controller.signal.aborted
      && identity === ports.getIdentityKey() && workspace === ports.getWorkspaceKey()
      && !ports.isDemo() && ports.canUseProvider() === true;
    try {
      const raw = await ports.api.weeklySummary({ signal: controller.signal });
      if (!current()) return null;
      state.scopes = parseSummaryScopes(raw, ctx.state.terrariumsRegistry);
      if (state.pollController === controller) state.pollController = null;
      if (!surface || surface === 'overview') applyOverviewBadges();
      if (!surface || surface === 'reports') applyReportsBadge();
      return state.scopes;
    } catch {
      if (generation === state.generation) stopRunningPoll();
      if (generation === state.generation && (ports.isDemo() || ports.canUseProvider() !== true || identity !== ports.getIdentityKey() || workspace !== ports.getWorkspaceKey())) {
        clearBadges();
      }
      return null;
    } finally {
      if (state.pollController === controller) state.pollController = null;
      if (state.controller === controller) state.controller = null;
    }
  }

  return Object.freeze({
    refreshBadges,
    applyOverviewBadges,
    applyReportsBadge,
    clearBadges,
    stopRunningPoll,
    getScopeBadge: scopeId => state.scopes.get(scopeId) || null
  });
}
