import { experimentalFeatureEnabled } from '../../core/experimental-access.js';
import { requirePorts } from '../../core/ports.js';
import { clientContractError } from './api.js';
import { evidenceHtml } from './evidence.js';
import { escapeText, keeperError, savedAnalysisHtml, validateSavedAnalysis } from './presentation.js';

const DEFAULT_LIMIT = 12;
const node = (ctx, id) => ctx.deps.document.getElementById(id);
const defaultWorkspaceKey = ctx => [ctx.state?.evidenceEpoch || 0, ctx.state?.demoModeActive,
  ctx.state?.demoTerrariumId, ctx.state?.activeTerrarium, ctx.state?.auth?.userId, ctx.state?.auth?.role,
  ctx.state?.auth?.authenticated].join('|');

function normalizeList(raw) {
  if (!raw || typeof raw !== 'object') throw clientContractError('Invalid saved reviews list');
  const rows = Array.isArray(raw.items) ? raw.items : Array.isArray(raw.reviews) ? raw.reviews : null;
  if (!rows) throw clientContractError('Invalid saved reviews list');
  const limit = Number.isSafeInteger(raw.max_saved) && raw.max_saved > 0
    ? raw.max_saved
    : Number.isSafeInteger(raw.limit) && raw.limit > 0 ? raw.limit : DEFAULT_LIMIT;
  const items = rows.map(item => {
    const id = typeof item?.id === 'string' && item.id ? item.id
      : typeof item?.save_id === 'string' && item.save_id ? item.save_id : '';
    if (!id) throw clientContractError('Invalid saved review entry');
    return {
      id,
      question: typeof item.question === 'string' ? item.question : '',
      savedAt: typeof item.saved_at === 'string' ? item.saved_at : (typeof item.generated_at === 'string' ? item.generated_at : ''),
      expiresAt: typeof item.expires_at === 'string' ? item.expires_at : '',
      provider: typeof item.provider === 'string' ? item.provider : '',
      model: typeof item.model === 'string' ? item.model : ''
    };
  });
  return { items, limit };
}

function extractSavedRecord(raw) {
  const record = raw?.review && typeof raw.review === 'object' ? raw.review : raw;
  return validateSavedAnalysis(record);
}

function renderListItems(listEl, items, selectedId) {
  listEl.innerHTML = items.map(item => {
    const title = item.question || 'Saved Keeper AI review';
    const meta = [item.savedAt ? `Saved ${item.savedAt}` : '', item.expiresAt ? `Expires ${item.expiresAt}` : '', item.provider && item.model ? `${item.provider} · ${item.model}` : ''].filter(Boolean).join(' · ');
    return `<button type="button" class="saved-review-item" data-saved-review-id="${escapeText(item.id)}" aria-pressed="${String(item.id === selectedId)}"><span class="saved-review-item-title">${escapeText(title)}</span>${meta ? `<span class="evidence-meta">${escapeText(meta)}</span>` : ''}</button>`;
  }).join('');
  listEl.hidden = items.length === 0;
}

export function createSavedReviewsController(ctx, rawPorts) {
  const api = requirePorts('Keeper saved reviews API', rawPorts?.api, [
    'listSavedReviews', 'readSavedReview', 'savedReviewEvidence'
  ]);
  const basePorts = requirePorts('Keeper saved reviews', rawPorts, [
    'canUseProvider', 'isDemo', 'getIdentityKey', 'getActiveTabId'
  ]);
  const ports = Object.freeze({
    ...basePorts,
    api,
    getWorkspaceKey: typeof rawPorts.getWorkspaceKey === 'function' ? rawPorts.getWorkspaceKey : () => defaultWorkspaceKey(ctx)
  });

  const state = {
    bound: false,
    blocked: false,
    mode: 'enclosure',
    probeGen: 0,
    probeController: null,
    listGen: 0,
    detailGen: 0,
    scopeId: null,
    selectedId: null,
    items: [],
    limit: DEFAULT_LIMIT,
    listController: null,
    detailController: null,
    evidenceControllers: new Set()
  };

  function activeScopeId() {
    const registry = ctx.state.terrariumsRegistry || [];
    if (state.mode === 'reference') {
      const selected = node(ctx, 'reports-saved-reviews-ref-select')?.value;
      return registry.find(item => item.role === 'reference' && item.id === selected)?.id
        || registry.find(item => item.role === 'reference')?.id || '';
    }
    return registry.find(item => item.id === ctx.state.activeTerrarium && item.role !== 'reference')?.id || '';
  }

  function updateControls() {
    const refs = (ctx.state.terrariumsRegistry || []).filter(item => item.role === 'reference');
    if (!refs.length) state.mode = 'enclosure';
    const toggle = node(ctx, 'reports-saved-reviews-scope-toggle');
    const enclosure = node(ctx, 'reports-saved-reviews-scope-enclosure');
    const reference = node(ctx, 'reports-saved-reviews-scope-reference');
    const select = node(ctx, 'reports-saved-reviews-ref-select');
    if (toggle) toggle.hidden = !refs.length;
    if (enclosure) {
      enclosure.textContent = (ctx.state.terrariumsRegistry || []).find(item => item.id === ctx.state.activeTerrarium)?.name || ctx.state.activeTerrarium || 'Enclosure';
      enclosure.setAttribute('aria-pressed', String(state.mode === 'enclosure'));
    }
    if (reference) {
      reference.textContent = refs.length === 1 ? (refs[0].name || refs[0].id) : 'Reference zones';
      reference.setAttribute('aria-pressed', String(state.mode === 'reference'));
    }
    if (select) {
      const previous = select.value;
      select.replaceChildren(...refs.map(item => new Option(item.name || item.id, item.id)));
      if (refs.some(item => item.id === previous)) select.value = previous;
      select.hidden = state.mode !== 'reference' || refs.length <= 1;
    }
  }

  function syncVisibility() {
    const panel = node(ctx, 'reports-saved-reviews');
    if (!panel) return;
    state.probeGen++;
    state.probeController?.abort();
    state.probeController = null;
    if (state.blocked) { panel.hidden = true; return; }
    if (experimentalFeatureEnabled(ctx, 'keeper_ai')) { panel.hidden = false; return; }
    if (ctx?.state?.experimentalFeatures?.features?.keeper_ai !== false) {
      panel.hidden = true;
      panel.open = false;
      return;
    }
    const enclosureId = (ctx.state.terrariumsRegistry || []).find(item => item.id === ctx.state.activeTerrarium && item.role !== 'reference')?.id;
    const refs = (ctx.state.terrariumsRegistry || []).filter(item => item.role === 'reference');
    const candidates = [...new Set([enclosureId, ...refs.map(item => item.id)].filter(Boolean))];
    if (ports.isDemo() || ports.canUseProvider() !== true || !candidates.length || ports.getActiveTabId() !== 'tab-reports') {
      panel.hidden = true;
      panel.open = false;
      return;
    }
    if (panel.open) return;
    panel.hidden = true;
    const count = node(ctx, 'reports-saved-reviews-count');
    if (count) count.textContent = '';
    const gen = state.probeGen, workspace = ports.getWorkspaceKey(), identity = ports.getIdentityKey();
    const controller = new AbortController();
    state.probeController = controller;
    const current = () => gen === state.probeGen && !controller.signal.aborted && !state.blocked
      && !experimentalFeatureEnabled(ctx, 'keeper_ai') && !panel.open
      && workspace === ports.getWorkspaceKey() && identity === ports.getIdentityKey()
      && !ports.isDemo() && ports.canUseProvider() === true && ports.getActiveTabId() === 'tab-reports';
    void (async () => {
      let failed = false;
      for (const scopeId of candidates) {
        if (!current()) return;
        try {
          const { items, limit } = normalizeList(await ports.api.listSavedReviews({ scopeId, signal: controller.signal }));
          if (!current()) return;
          if (!items.length) continue;
          panel.hidden = false;
          if (count) count.textContent = `${items.length}/${limit}`;
          if (scopeId !== enclosureId) {
            state.mode = 'reference';
            const select = node(ctx, 'reports-saved-reviews-ref-select');
            if (select) select.value = scopeId;
            updateControls();
          }
          return;
        } catch { if (!current()) return; failed = true; }
      }
      if (current()) {
        panel.hidden = !failed;
        if (!failed) panel.open = false;
      }
    })().finally(() => {
      if (state.probeController === controller) state.probeController = null;
    });
  }

  function syncScope() {
    state.mode = 'enclosure';
    updateControls();
    syncVisibility();
    if (node(ctx, 'reports-saved-reviews')?.open) void loadList();
  }

  function abortEvidence() {
    state.evidenceControllers.forEach(controller => controller.abort());
    state.evidenceControllers.clear();
  }

  function clearDetail() {
    state.detailGen++;
    state.detailController?.abort();
    state.detailController = null;
    state.selectedId = null;
    abortEvidence();
    const detail = node(ctx, 'reports-saved-reviews-detail');
    if (detail) { detail.replaceChildren(); detail.hidden = true; }
  }

  function clearList() {
    state.listGen++;
    state.listController?.abort();
    state.listController = null;
    state.items = [];
    clearDetail();
    const listEl = node(ctx, 'reports-saved-reviews-list');
    if (listEl) { listEl.replaceChildren(); listEl.hidden = true; }
    const countEl = node(ctx, 'reports-saved-reviews-count');
    if (countEl) countEl.textContent = '';
    const errEl = node(ctx, 'reports-saved-reviews-error');
    if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
  }

  function reset() {
    state.probeGen++;
    state.probeController?.abort();
    state.probeController = null;
    state.mode = 'enclosure';
    clearList();
    state.scopeId = null;
    const panel = node(ctx, 'reports-saved-reviews');
    const status = node(ctx, 'reports-saved-reviews-status');
    if (status) status.textContent = '';
    if (panel) panel.open = false;
  }

  function setError(message) {
    const errEl = node(ctx, 'reports-saved-reviews-error');
    if (!errEl) return;
    errEl.textContent = message;
    errEl.hidden = !message;
  }

  async function openDetail(saveId) {
    const panel = node(ctx, 'reports-saved-reviews');
    const detailEl = node(ctx, 'reports-saved-reviews-detail');
    const listEl = node(ctx, 'reports-saved-reviews-list');
    clearDetail();
    const scopeId = state.scopeId;
    if (!panel?.open || !scopeId || !saveId || ports.isDemo() || ports.canUseProvider() !== true) return;
    state.selectedId = saveId;
    if (listEl) {
      const buttons = listEl.querySelectorAll('[data-saved-review-id]');
      if (buttons.length === state.items.length) {
        buttons.forEach(btn => {
          btn.setAttribute('aria-pressed', String(btn.dataset.savedReviewId === saveId));
        });
      } else {
        renderListItems(listEl, state.items, saveId);
      }
    }
    const gen = ++state.detailGen, workspace = ports.getWorkspaceKey(), identity = ports.getIdentityKey();
    const controller = new AbortController();
    state.detailController = controller;
    const active = () => gen === state.detailGen && !controller.signal.aborted && panel.open
      && state.scopeId === scopeId && state.selectedId === saveId
      && workspace === ports.getWorkspaceKey() && identity === ports.getIdentityKey()
      && !ports.isDemo() && ports.canUseProvider() === true && ports.getActiveTabId() === 'tab-reports';
    setError('');
    if (detailEl) { detailEl.textContent = 'Loading saved Keeper AI review…'; detailEl.hidden = false; }
    try {
      const raw = await ports.api.readSavedReview({ scopeId, saveId, signal: controller.signal });
      if (!active()) return;
      const record = extractSavedRecord(raw);
      if (detailEl) {
        detailEl.innerHTML = savedAnalysisHtml(record, { kind: 'saved-review', headingId: 'reports-saved-review-detail-heading' });
        detailEl.hidden = false;
      }
    } catch (error) {
      if (!active()) return;
      if (detailEl) { detailEl.replaceChildren(); detailEl.hidden = true; }
      setError(keeperError(error));
    } finally {
      if (state.detailController === controller) state.detailController = null;
    }
  }

  async function loadList() {
    const panel = node(ctx, 'reports-saved-reviews');
    const statusEl = node(ctx, 'reports-saved-reviews-status');
    const refreshBtn = node(ctx, 'reports-saved-reviews-refresh');
    const countEl = node(ctx, 'reports-saved-reviews-count');
    const listEl = node(ctx, 'reports-saved-reviews-list');
    clearList();
    if (!panel?.open) return;
    if (ports.isDemo()) {
      if (refreshBtn) refreshBtn.disabled = true;
      if (statusEl) statusEl.textContent = 'Saved Keeper AI reviews are unavailable in Demo Mode.';
      return;
    }
    if (ports.canUseProvider() !== true) {
      if (refreshBtn) refreshBtn.disabled = true;
      if (statusEl) statusEl.textContent = 'Sign in as an Owner or Keeper to view saved Keeper AI reviews.';
      return;
    }
    if (refreshBtn) refreshBtn.disabled = false;
    const scopeId = activeScopeId();
    const registry = ctx.state.terrariumsRegistry || [];
    if (!scopeId || !registry.some(item => item.id === scopeId) || ctx.state.reportsView?.scopeBlocked) {
      state.scopeId = null;
      if (statusEl) statusEl.textContent = 'Choose a scope to browse saved Keeper AI reviews.';
      return;
    }
    state.scopeId = scopeId;
    const gen = ++state.listGen, workspace = ports.getWorkspaceKey(), identity = ports.getIdentityKey();
    const controller = new AbortController();
    state.listController = controller;
    const active = () => gen === state.listGen && !controller.signal.aborted && panel.open
      && state.scopeId === scopeId && activeScopeId() === scopeId && workspace === ports.getWorkspaceKey()
      && identity === ports.getIdentityKey() && !ports.isDemo()
      && ports.canUseProvider() === true && ports.getActiveTabId() === 'tab-reports';
    if (statusEl) statusEl.textContent = 'Loading saved Keeper AI reviews…';
    try {
      const raw = await ports.api.listSavedReviews({ scopeId, signal: controller.signal });
      if (!active()) return;
      const { items, limit } = normalizeList(raw);
      state.items = items;
      state.limit = limit;
      if (countEl) countEl.textContent = `${items.length}/${limit}`;
      if (!items.length) {
        if (statusEl) statusEl.textContent = 'No Keeper AI reviews have been saved for this scope yet.';
        return;
      }
      if (listEl) renderListItems(listEl, items, items[0].id);
      if (statusEl) statusEl.textContent = `${items.length} of ${limit} saved Keeper AI ${items.length === 1 ? 'review' : 'reviews'} for this scope.`;
      await openDetail(items[0].id);
    } catch (error) {
      if (!active()) return;
      if (statusEl) statusEl.textContent = '';
      setError(keeperError(error));
    } finally {
      if (state.listController === controller) state.listController = null;
    }
  }

  async function inspectFact(button) {
    const scopeId = state.scopeId, saveId = state.selectedId;
    if (!scopeId || !saveId || button.disabled || ports.isDemo() || ports.canUseProvider() !== true) return;
    const gen = state.detailGen, workspace = ports.getWorkspaceKey(), identity = ports.getIdentityKey();
    const current = () => gen === state.detailGen && state.scopeId === scopeId && state.selectedId === saveId
      && workspace === ports.getWorkspaceKey() && identity === ports.getIdentityKey()
      && !ports.isDemo() && ports.canUseProvider() === true;
    const target = button.nextElementSibling;
    const controller = new AbortController();
    state.evidenceControllers.add(controller);
    button.disabled = true;
    target.hidden = false;
    target.textContent = 'Loading the pinned fact…';
    try {
      const fact = await ports.api.savedReviewEvidence({
        scopeId, saveId, evidenceId: button.dataset.keeperEvidence, signal: controller.signal
      });
      if (!current()) return;
      if (fact?.id !== button.dataset.keeperEvidence || typeof fact.label !== 'string') {
        throw clientContractError('Invalid fact');
      }
      target.innerHTML = evidenceHtml(fact);
    } catch (error) {
      if (current()) target.textContent = keeperError(error);
    } finally {
      state.evidenceControllers.delete(controller);
      if (button.isConnected) button.disabled = false;
    }
  }

  function bind({ signal } = {}) {
    if (state.bound || signal?.aborted) return;
    const panel = node(ctx, 'reports-saved-reviews');
    if (!panel) return;
    state.bound = true;
    const opts = signal ? { signal } : undefined;
    panel.addEventListener('toggle', () => {
      if (!panel.open) { clearList(); return; }
      updateControls();
      void loadList();
    }, opts);
    for (const mode of ['enclosure', 'reference']) {
      node(ctx, `reports-saved-reviews-scope-${mode}`)?.addEventListener('click', () => {
        state.mode = mode;
        updateControls();
        if (panel.open) void loadList(); else syncVisibility();
      }, opts);
    }
    node(ctx, 'reports-saved-reviews-ref-select')?.addEventListener('change', () => {
      updateControls();
      if (panel.open) void loadList(); else syncVisibility();
    }, opts);
    node(ctx, 'reports-saved-reviews-refresh')?.addEventListener('click', () => { void loadList(); }, opts);
    node(ctx, 'reports-saved-reviews-list')?.addEventListener('click', event => {
      const itemBtn = event.target.closest('[data-saved-review-id]');
      if (itemBtn && itemBtn.dataset.savedReviewId !== state.selectedId) {
        void openDetail(itemBtn.dataset.savedReviewId);
      }
    }, opts);
    node(ctx, 'reports-saved-reviews-detail')?.addEventListener('click', event => {
      const button = event.target.closest('[data-keeper-evidence]');
      if (button) void inspectFact(button);
    }, opts);
    signal?.addEventListener('abort', () => { state.bound = false; reset(); }, { once: true });
    syncScope();
  }

  function refreshForScope(scopeId) {
    const panel = node(ctx, 'reports-saved-reviews');
    if (!panel?.open) return;
    if (!scopeId || activeScopeId() === scopeId) void loadList();
  }

  return Object.freeze({
    bind,
    refreshForScope,
    reset,
    syncScope,
    syncAdmission: syncVisibility,
    setBlocked: (blocked, { sync = true } = {}) => {
      state.blocked = Boolean(blocked);
      if (state.blocked) {
        const panel = node(ctx, 'reports-saved-reviews');
        if (panel) panel.hidden = true;
      } else if (sync) syncVisibility();
    }
  });
}
