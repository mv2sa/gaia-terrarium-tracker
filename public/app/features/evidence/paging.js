import { clearCarePreview } from '../backup-restore/care-preview.js';
import { caretakerAuthorityLost, invalidateCaretakerNote } from '../observations/caretaker-note.js';
import { blockingReasons } from '../../core/unload-guard.js';

// Resident history owns its exact retry payload until the keeper saves or explicitly
// discards it there. A general enclosure switch cannot make that choice for them.
export function recordEditorBlocksNavigation(ctx) {
  const state = ctx?.state;
  const active = blockingReasons().some(name => ['resident-weights', 'resident-notes', 'legacy-profile', 'resident-lifecycle'].includes(name));
  if (!active && !state?.caretakerNoteSaving && !state?.caretakerResidentEditor?.view?.busy &&
    !state?.caretakerResidentEditor?.view?.confirming) return false;
  (ctx?.actions?.showToast || ctx?.deps?.showToast)?.('Finish saving or close the record editor before switching enclosures.', 'info');
  return true;
}

// Each request has an identity, not just an enclosure name: A → B → A and resets
// cannot revive an old page or its retry timer. State remains on appContext.
export function invalidateEvidenceViews(ctx, { scopeChanged = true, accessLost = false, keepDrafts = false, preserveOverviewReading = false } = {}) {
  if (!ctx) return;
  if (scopeChanged) {
    clearCarePreview(ctx.state);
    ctx.state.evidenceEpoch = (ctx.state.evidenceEpoch || 0) + 1;
    if (accessLost) {
      caretakerAuthorityLost(ctx);
      ctx.actions.invalidateSettingsForms?.({ resetOverviewReading: true });
      ctx.deps.document?.getElementById('timeline-context')?.replaceChildren();
    } else invalidateCaretakerNote(ctx, { keepDrafts });
    if (accessLost || !preserveOverviewReading) ctx.actions.resetOverviewReading?.({ scopeChanged: true });
    ctx.state.checklistGeneration = (ctx.state.checklistGeneration || 0) + 1;
    ctx.state.checklistRenderedContext = null;
    ctx.deps.document?.getElementById('onboarding-checklist-items')?.replaceChildren();
    const checklist = ctx.deps.document?.getElementById('onboarding-checklist-card');
    if (checklist) { checklist.hidden = true; delete checklist.dataset.hasTasks; }
    ctx.actions.invalidateLightboxMedia?.();
    ctx.actions.invalidateResidentWeights?.();
    ctx.actions.invalidateResidentNotes?.();
  }
  for (const name of ['overviewView', 'timelineView']) {
    const view = ctx.state[name];
    if (!view) continue;
    view.generation++;
    view.cancelRequest?.();
    view.controller?.abort();
    clearTimeout(view.timer);
    view.cursor = null;
    view.busy = false;
    view.items = [];
    const root = ctx.deps.document?.getElementById(name === 'overviewView' ? 'overview-grid' : 'timeline-list');
    root?.replaceChildren();
    const status = ctx.deps.document?.getElementById(name === 'overviewView' ? 'overview-status' : 'timeline-status');
    if (status) status.textContent = '';
  }
}

export function pageState(ctx, name) {
  return ctx.state[name] ||= { generation: 0, items: [], cursor: null, busy: false, timer: null, controller: null };
}

export function beginPage(ctx, name, append) {
  const view = pageState(ctx, name);
  view.cancelRequest?.();
  view.controller?.abort();
  clearTimeout(view.timer);
  view.controller = new AbortController();
  const generation = ++view.generation;
  const epoch = ctx.state.evidenceEpoch || 0;
  const scope = [ctx.state.activeTerrarium, ctx.state.selectedDate, ctx.state.demoModeActive, ctx.state.demoTerrariumId].join('|');
  view.busy = true;
  if (!append) { view.items = []; view.cursor = null; }
  return {
    view,
    signal: view.controller.signal,
    current: () => generation === view.generation && epoch === (ctx.state.evidenceEpoch || 0)
      && scope === [ctx.state.activeTerrarium, ctx.state.selectedDate, ctx.state.demoModeActive, ctx.state.demoTerrariumId].join('|')
  };
}

// One absolute deadline spans fetch, body decoding and preparation waits. Racing
// the work also settles callers when a transport ignores AbortSignal entirely.
export function pageDeadline(page, root, startedAt, onTimeout, budgetMs = 30000) {
  const { view, current, signal } = page;
  const endsAt = startedAt + budgetMs;
  let finished = false;
  let rejectPending;
  const pending = new Promise((_, reject) => { rejectPending = reject; });
  // Preparation waits do not have an active await, but still own this deadline.
  pending.catch(() => {});
  const observer = new MutationObserver(() => { if (!root.isConnected) cancel(); });
  const cleanup = () => {
    clearTimeout(timer);
    observer.disconnect();
    signal.removeEventListener('abort', cancel);
    if (view.cancelRequest === cancel) view.cancelRequest = null;
  };
  const cancel = () => {
    if (finished) return;
    finished = true;
    cleanup();
    view.generation++;
    view.busy = false;
    clearTimeout(view.timer);
    view.controller.abort();
    rejectPending(new Error('Request cancelled'));
  };
  const expire = () => {
    if (finished) return true;
    if (Date.now() < endsAt) return false;
    const publish = current() && root.isConnected;
    cancel();
    if (publish) onTimeout();
    return true;
  };
  view.cancelRequest = cancel;
  signal.addEventListener('abort', cancel, { once: true });
  observer.observe(root.ownerDocument, { childList: true, subtree: true });
  const timer = setTimeout(expire, Math.max(0, endsAt - Date.now()));
  return {
    expired: expire,
    wait: work => Promise.race([work, pending]),
    finish: () => { if (!finished) { finished = true; cleanup(); } }
  };
}

export function retryDelay(response) {
  const raw = response.headers?.get('Retry-After');
  const seconds = /^\d+(?:\.\d+)?$/.test(raw || '') ? Number(raw) : (Date.parse(raw) - Date.now()) / 1000;
  return Math.min(10000, Math.max(1000, Number.isFinite(seconds) ? seconds * 1000 : 2000));
}

export function appendUnique(view, items) {
  const known = new Set(view.items.map(item => item.id || item.terrarium?.id));
  const added = items.filter(item => {
    const id = item.id || item.terrarium?.id;
    if (!id || known.has(id)) return false;
    known.add(id);
    return true;
  });
  view.items.push(...added);
  return added;
}
