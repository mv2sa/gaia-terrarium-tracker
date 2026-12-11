import { requirePorts } from '../../core/ports.js';
import { clientContractError } from './api.js';
import { evidenceHtml } from './evidence.js';
import { escapeText, keeperError, savedAnalysisHtml, validateSavedAnalysis } from './presentation.js';

const DEFAULT_LIMIT = 12;
const node = (ctx, id) => ctx.deps.document.getElementById(id);
const defaultWorkspaceKey = ctx => [ctx.state?.evidenceEpoch || 0, ctx.state?.demoModeActive,
  ctx.state?.demoTerrariumId, ctx.state?.activeTerrarium, ctx.state?.auth?.userId, ctx.state?.auth?.role,
  ctx.state?.auth?.authenticated].join('|');

function fillScopeOptions(select, registry, selected) {
  select.replaceChildren(new Option('Choose a scope', ''));
  for (const [kind, label] of [['enclosure', 'Enclosures'], ['reference', 'Reference zones']]) {
    const group = select.ownerDocument.createElement('optgroup');
    group.label = label;
    for (const item of registry) {
      if ((item.role === 'reference') === (kind === 'reference')) group.append(new Option(item.name || item.id, item.id));
    }
    if (group.children.length) select.append(group);
  }
  select.value = selected && registry.some(item => item.id === selected) ? selected : '';
}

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
    const title = item.question || 'Saved AI review';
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
    clearList();
    state.scopeId = null;
    const panel = node(ctx, 'reports-saved-reviews');
    const scope = node(ctx, 'reports-saved-reviews-scope');
    const status = node(ctx, 'reports-saved-reviews-status');
    if (scope) scope.replaceChildren();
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
    const scopeEl = node(ctx, 'reports-saved-reviews-scope');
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
      && scopeEl?.value === scopeId && state.scopeId === scopeId && state.selectedId === saveId
      && workspace === ports.getWorkspaceKey() && identity === ports.getIdentityKey()
      && !ports.isDemo() && ports.canUseProvider() === true && ports.getActiveTabId() === 'tab-reports';
    setError('');
    if (detailEl) { detailEl.textContent = 'Loading saved AI review…'; detailEl.hidden = false; }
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
    const scopeEl = node(ctx, 'reports-saved-reviews-scope');
    const statusEl = node(ctx, 'reports-saved-reviews-status');
    const refreshBtn = node(ctx, 'reports-saved-reviews-refresh');
    const countEl = node(ctx, 'reports-saved-reviews-count');
    const listEl = node(ctx, 'reports-saved-reviews-list');
    clearList();
    if (!panel?.open) return;
    if (ports.isDemo()) {
      if (refreshBtn) refreshBtn.disabled = true;
      if (statusEl) statusEl.textContent = 'Saved AI reviews are unavailable in Demo Mode.';
      return;
    }
    if (ports.canUseProvider() !== true) {
      if (refreshBtn) refreshBtn.disabled = true;
      if (statusEl) statusEl.textContent = 'Sign in as an Owner or Keeper to view saved AI reviews.';
      return;
    }
    if (refreshBtn) refreshBtn.disabled = false;
    const scopeId = scopeEl?.value || '';
    const registry = ctx.state.terrariumsRegistry || [];
    if (!scopeId || !registry.some(item => item.id === scopeId) || ctx.state.reportsView?.scopeBlocked) {
      state.scopeId = null;
      if (statusEl) statusEl.textContent = 'Choose a scope to browse saved AI reviews.';
      return;
    }
    state.scopeId = scopeId;
    const gen = ++state.listGen, workspace = ports.getWorkspaceKey(), identity = ports.getIdentityKey();
    const controller = new AbortController();
    state.listController = controller;
    const active = () => gen === state.listGen && !controller.signal.aborted && panel.open
      && scopeEl.value === scopeId && workspace === ports.getWorkspaceKey()
      && identity === ports.getIdentityKey() && !ports.isDemo()
      && ports.canUseProvider() === true && ports.getActiveTabId() === 'tab-reports';
    if (statusEl) statusEl.textContent = 'Loading saved AI reviews…';
    try {
      const raw = await ports.api.listSavedReviews({ scopeId, signal: controller.signal });
      if (!active()) return;
      const { items, limit } = normalizeList(raw);
      state.items = items;
      state.limit = limit;
      if (countEl) countEl.textContent = `${items.length}/${limit}`;
      if (!items.length) {
        if (statusEl) statusEl.textContent = 'No AI reviews have been saved for this scope yet.';
        return;
      }
      if (listEl) renderListItems(listEl, items, items[0].id);
      if (statusEl) statusEl.textContent = `${items.length} of ${limit} saved AI ${items.length === 1 ? 'review' : 'reviews'} for this scope.`;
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
    const scopeEl = node(ctx, 'reports-saved-reviews-scope');
    if (!panel || !scopeEl) return;
    state.bound = true;
    const opts = signal ? { signal } : undefined;
    panel.addEventListener('toggle', () => {
      if (!panel.open) { clearList(); return; }
      const preferred = state.scopeId || ctx.state.activeTerrarium;
      fillScopeOptions(scopeEl, ctx.state.terrariumsRegistry || [], preferred);
      void loadList();
    }, opts);
    scopeEl.addEventListener('change', () => { void loadList(); }, opts);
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
  }

  function refreshForScope(scopeId) {
    const panel = node(ctx, 'reports-saved-reviews');
    const scopeEl = node(ctx, 'reports-saved-reviews-scope');
    if (!panel?.open) return;
    if (!scopeId || scopeEl?.value === scopeId) void loadList();
  }

  return Object.freeze({
    bind,
    refreshForScope,
    reset,
    setBlocked: blocked => {
      const panel = node(ctx, 'reports-saved-reviews');
      if (panel) panel.hidden = Boolean(blocked);
    }
  });
}
