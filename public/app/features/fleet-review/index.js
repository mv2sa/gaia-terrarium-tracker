import { renderFleetReviewQueue, renderOverviewCue } from './render.js';
import {
  bindFleetBriefing,
  closeFleetBriefing,
  createBriefingState,
  handleBriefingClick,
  renderFleetBriefing,
  workspaceIdentity
} from './briefing.js';

const bindings = new WeakMap();
const OVERVIEW_REFRESH_MS = 60000;
const BUZZ_SYNC_MIN_GAP_MS = 5000;

function isCurrent(model, snapEpoch, snapIdentity) {
  return !model.disposed
    && model.epoch === snapEpoch
    && workspaceIdentity(model.ctx) === snapIdentity;
}

function isWorkspaceMismatch(model, snapEpoch, snapIdentity) {
  return !model.disposed
    && model.epoch === snapEpoch
    && workspaceIdentity(model.ctx) !== snapIdentity;
}

function clearStaleWorkspaceSnapshot(model) {
  const currentWorkspace = workspaceIdentity(model.ctx);
  if (model.snapshotWorkspace !== null && model.snapshotWorkspace !== currentWorkspace) {
    model.snapshot = null;
    model.snapshotWorkspace = null;
    model.error = '';
    model.feedback = '';
    model.feedbackTone = '';
    return true;
  }
  return false;
}

function cancelInFlightGet(model) {
  model.serial += 1;
  model.controller?.abort();
  model.controller = null;
  model.loading = false;
}

function isOverviewVisible(doc) {
  const pane = doc?.getElementById?.('tab-overview');
  return Boolean(pane && pane.classList.contains('active') && !pane.hidden);
}

function isDocVisible(doc) {
  return doc?.visibilityState !== 'hidden' && doc?.hidden !== true;
}

function clearTimer(win, timerId) {
  if (timerId == null) return;
  if (typeof win?.clearTimeout === 'function') win.clearTimeout(timerId);
  else clearTimeout(timerId);
}

function startTimer(win, fn, delay) {
  if (typeof win?.setTimeout === 'function') return win.setTimeout(fn, delay);
  return setTimeout(fn, delay);
}

function stopOverviewRefresh(model) {
  clearTimer(model.win, model.overviewTimer);
  model.overviewTimer = null;
  clearTimer(model.win, model.buzzSyncTimer);
  model.buzzSyncTimer = null;
}

function scheduleOverviewRefresh(model, { force = false } = {}) {
  if (model.disposed || !isOverviewVisible(model.doc) || !isDocVisible(model.doc)) {
    clearTimer(model.win, model.overviewTimer);
    model.overviewTimer = null;
    return;
  }
  if (!force && model.overviewTimer != null) return;
  clearTimer(model.win, model.overviewTimer);
  model.overviewTimer = null;

  const snapEpoch = model.epoch;
  const snapIdentity = workspaceIdentity(model.ctx);
  model.overviewTimer = startTimer(model.win, async () => {
    model.overviewTimer = null;
    if (!isCurrent(model, snapEpoch, snapIdentity)) return;
    if (!isOverviewVisible(model.doc) || !isDocVisible(model.doc)) return;
    if (!model.loading && !model.busy) {
      await fetchSnapshot(model);
    }
    if (isCurrent(model, snapEpoch, snapIdentity) && isOverviewVisible(model.doc) && isDocVisible(model.doc)) {
      scheduleOverviewRefresh(model, { force: true });
    }
  }, OVERVIEW_REFRESH_MS);
}

function scheduleBuzzSyncRefresh(model) {
  if (model.disposed || !isOverviewVisible(model.doc) || !isDocVisible(model.doc)) return;
  const elapsed = model.lastFetchedAt > 0
    ? Math.max(0, Date.now() - model.lastFetchedAt)
    : BUZZ_SYNC_MIN_GAP_MS;
  const delay = elapsed >= BUZZ_SYNC_MIN_GAP_MS ? 0 : BUZZ_SYNC_MIN_GAP_MS - elapsed;
  if (delay === 0) {
    clearTimer(model.win, model.buzzSyncTimer);
    model.buzzSyncTimer = null;
    if (!model.loading && !model.busy) {
      void fetchSnapshot(model);
    }
    return;
  }
  if (model.buzzSyncTimer != null) return;
  const snapEpoch = model.epoch;
  const snapIdentity = workspaceIdentity(model.ctx);
  model.buzzSyncTimer = startTimer(model.win, () => {
    model.buzzSyncTimer = null;
    if (!isCurrent(model, snapEpoch, snapIdentity)) return;
    if (!isOverviewVisible(model.doc) || !isDocVisible(model.doc)) return;
    if (!model.loading && !model.busy) {
      void fetchSnapshot(model);
    }
  }, delay);
}

function getFetch(model) {
  return model.ctx?.deps?.fetch || model.win?.fetch?.bind(model.win) || globalThis.fetch;
}

function isReadOnly(model) {
  return Boolean(
    model.ctx?.state?.demoModeActive === true
    || model.snapshot?.scope === 'demo'
    || model.snapshot?.read_only === true
  );
}

function focusHeading(doc, id) {
  const heading = doc?.getElementById?.(id);
  if (!heading) return;
  heading.focus({ preventScroll: true });
  if (typeof heading.scrollIntoView === 'function') {
    const reduced = modelReducedMotion(doc);
    heading.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
  }
}

function modelReducedMotion(doc) {
  try {
    return Boolean(doc?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  } catch {
    return true;
  }
}

async function fetchSnapshot(model, { clearFeedback = false, keepFeedback = false, conflict = false } = {}) {
  if (model.disposed) return null;
  const fetchImpl = getFetch(model);
  if (typeof fetchImpl !== 'function') return null;

  const snapEpoch = model.epoch;
  const snapIdentity = workspaceIdentity(model.ctx);
  clearTimer(model.win, model.buzzSyncTimer);
  model.buzzSyncTimer = null;

  clearStaleWorkspaceSnapshot(model);
  model.controller?.abort();
  const controller = new AbortController();
  model.controller = controller;
  const serial = ++model.serial;
  model.lastFetchedAt = Date.now();
  model.loading = true;
  model.error = '';
  if (clearFeedback && !keepFeedback) {
    model.feedback = '';
    model.feedbackTone = '';
  }
  renderFleetReviewQueue(model);

  try {
    const response = await fetchImpl('/api/fleet-review', {
      cache: 'no-store',
      signal: controller.signal
    });
    if (!isCurrent(model, snapEpoch, snapIdentity) || serial !== model.serial) return null;
    if (!response?.ok) throw new Error('Fleet review queue is currently unavailable. Retry to check again.');
    const payload = await response.json();
    if (!isCurrent(model, snapEpoch, snapIdentity) || serial !== model.serial) return null;
    if (!Array.isArray(payload?.items)) {
      throw new Error('Fleet review queue response could not be read. Retry to check again.');
    }
    model.snapshot = payload;
    if (conflict) model.feedback = 'Evidence changed since load. Queue refreshed.';
    model.snapshotWorkspace = snapIdentity;
    model.error = '';
    model.lastFetchedAt = Date.now();
    return payload;
  } catch (err) {
    if (!isCurrent(model, snapEpoch, snapIdentity) || serial !== model.serial || err?.name === 'AbortError') {
      return null;
    }
    model.error = err?.message || 'Fleet review queue is currently unavailable. Retry to check again.';
    return null;
  } finally {
    if (isCurrent(model, snapEpoch, snapIdentity) && serial === model.serial) {
      if (model.controller === controller) model.controller = null;
      model.loading = false;
      renderFleetReviewQueue(model);
      renderFleetBriefing(model);
    } else if (isWorkspaceMismatch(model, snapEpoch, snapIdentity)) {
      if (serial === model.serial) {
        if (model.controller === controller) model.controller = null;
        model.loading = false;
        if (!model.postController) model.busy = false;
        clearStaleWorkspaceSnapshot(model);
        renderFleetReviewQueue(model);
        renderFleetBriefing(model);
      } else if (clearStaleWorkspaceSnapshot(model)) {
        renderFleetReviewQueue(model);
        renderFleetBriefing(model);
      }
    }
  }
}

async function reviewKa04Item(model, issueKey, evidenceFingerprint) {
  if (model.disposed || model.busy || isReadOnly(model) || !issueKey) return;
  const fetchImpl = getFetch(model);
  if (typeof fetchImpl !== 'function') return;

  const snapEpoch = model.epoch;
  const snapIdentity = workspaceIdentity(model.ctx);
  cancelInFlightGet(model);
  model.postController?.abort();
  const postController = new AbortController();
  model.postController = postController;

  const doc = model.doc;
  const hadFocusInQueue = Boolean(doc?.getElementById?.('fleet-review-active')?.contains(doc.activeElement));
  model.busy = true;
  model.feedback = '';
  model.feedbackTone = '';
  renderFleetReviewQueue(model);

  let shouldRefresh = false, conflict = false;
  try {
    const response = await fetchImpl('/api/fleet-review/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: postController.signal,
      body: JSON.stringify({
        issue_key: issueKey,
        evidence_fingerprint: evidenceFingerprint || ''
      })
    });
    if (!isCurrent(model, snapEpoch, snapIdentity)) return;
    if (response.status === 409) {
      conflict = true;
      model.feedback = 'Evidence changed since load. Review not saved.';
      model.feedbackTone = 'warning';
      shouldRefresh = true;
    } else if (!response.ok) {
      model.feedback = 'Could not save review state. Refresh and try again.';
      model.feedbackTone = 'warning';
    } else {
      const data = await response.json().catch(() => null);
      if (!isCurrent(model, snapEpoch, snapIdentity)) return;
      model.feedback = 'Item marked reviewed.';
      model.feedbackTone = '';
      if (data?.snapshot && typeof data.snapshot === 'object') {
        cancelInFlightGet(model);
        model.snapshot = data.snapshot;
        model.snapshotWorkspace = snapIdentity;
        model.error = '';
        model.lastFetchedAt = Date.now();
      } else {
        shouldRefresh = true;
      }
    }
  } catch (err) {
    if (!isCurrent(model, snapEpoch, snapIdentity) || err?.name === 'AbortError') return;
    model.feedback = 'Could not save review state. Refresh and try again.';
    model.feedbackTone = 'warning';
  } finally {
    if (isCurrent(model, snapEpoch, snapIdentity)) {
      if (model.postController === postController) model.postController = null;
      model.busy = false;
      renderFleetReviewQueue(model);
      renderFleetBriefing(model);
    } else if (isWorkspaceMismatch(model, snapEpoch, snapIdentity)) {
      if (model.postController === postController) {
        model.postController = null;
        model.busy = false;
        if (!model.controller) model.loading = false;
        clearStaleWorkspaceSnapshot(model);
        renderFleetReviewQueue(model);
        renderFleetBriefing(model);
      } else if (clearStaleWorkspaceSnapshot(model)) {
        renderFleetReviewQueue(model);
        renderFleetBriefing(model);
      }
    }
  }

  if (!isCurrent(model, snapEpoch, snapIdentity)) return;
  if (shouldRefresh) {
    await fetchSnapshot(model, { keepFeedback: true, conflict });
  }
  if (!isCurrent(model, snapEpoch, snapIdentity)) return;
  if (hadFocusInQueue && !doc?.getElementById?.('fleet-review-active')?.contains(doc.activeElement)) {
    doc?.getElementById?.('fleet-review-queue-heading')?.focus({ preventScroll: true });
  }
}

async function reviewBuzzItem(model, episodeId, revision) {
  if (model.disposed || model.busy || isReadOnly(model) || !episodeId) return;
  const fetchImpl = getFetch(model);
  if (typeof fetchImpl !== 'function') return;

  const snapEpoch = model.epoch;
  const snapIdentity = workspaceIdentity(model.ctx);
  cancelInFlightGet(model);
  model.postController?.abort();
  const postController = new AbortController();
  model.postController = postController;

  const doc = model.doc;
  const hadFocusInQueue = Boolean(doc?.getElementById?.('fleet-review-active')?.contains(doc.activeElement));
  const accountId = model.ctx?.state?.auth?.userId || '';
  const headers = { 'Content-Type': 'application/json' };
  if (accountId) headers['X-Gaia-Buzz-Account'] = encodeURIComponent(accountId);

  model.busy = true;
  model.feedback = '';
  model.feedbackTone = '';
  renderFleetReviewQueue(model);

  let shouldRefresh = false, conflict = false;
  try {
    const response = await fetchImpl('/api/buzz/review', {
      method: 'POST',
      headers,
      signal: postController.signal,
      body: JSON.stringify({ id: episodeId, revision: Number(revision) })
    });
    if (!isCurrent(model, snapEpoch, snapIdentity)) return;
    if (response.status === 409) {
      conflict = true;
      model.feedback = 'Evidence changed since load. Review not saved.';
      model.feedbackTone = 'warning';
      shouldRefresh = true;
    } else if (!response.ok) {
      model.feedback = 'Could not mark incident reviewed. Refresh and try again.';
      model.feedbackTone = 'warning';
    } else {
      model.feedback = 'Incident marked reviewed for everyone.';
      model.feedbackTone = '';
      model.ports?.onBuzzReviewed?.();
      shouldRefresh = true;
    }
  } catch (err) {
    if (!isCurrent(model, snapEpoch, snapIdentity) || err?.name === 'AbortError') return;
    model.feedback = 'Could not mark incident reviewed. Refresh and try again.';
    model.feedbackTone = 'warning';
  } finally {
    if (isCurrent(model, snapEpoch, snapIdentity)) {
      if (model.postController === postController) model.postController = null;
      model.busy = false;
      renderFleetReviewQueue(model);
    } else if (isWorkspaceMismatch(model, snapEpoch, snapIdentity)) {
      if (model.postController === postController) {
        model.postController = null;
        model.busy = false;
        if (!model.controller) model.loading = false;
        clearStaleWorkspaceSnapshot(model);
        renderFleetReviewQueue(model);
        renderFleetBriefing(model);
      } else if (clearStaleWorkspaceSnapshot(model)) {
        renderFleetReviewQueue(model);
        renderFleetBriefing(model);
      }
    }
  }

  if (!isCurrent(model, snapEpoch, snapIdentity)) return;
  if (shouldRefresh) {
    await fetchSnapshot(model, { keepFeedback: true, conflict });
  }
  if (!isCurrent(model, snapEpoch, snapIdentity)) return;
  if (hadFocusInQueue && !doc?.getElementById?.('fleet-review-active')?.contains(doc.activeElement)) {
    doc?.getElementById?.('fleet-review-queue-heading')?.focus({ preventScroll: true });
  }
}

async function openBuzzMuteDetail(model, episodeId) {
  if (typeof model.ports?.onOpenBuzzInbox === 'function') {
    await model.ports.onOpenBuzzInbox(episodeId);
    return;
  }
  const doc = model.doc;
  const openBtn = doc?.querySelector?.('#buzz-reports button[data-buzz-action="open"]')
    || doc?.getElementById?.('buzz-open-inbox');
  if (openBtn && !openBtn.disabled) {
    openBtn.click();
  }
  await Promise.resolve();
  if (episodeId) {
    const episodeBtn = [...(doc?.querySelectorAll?.('#buzz-groups button[data-buzz-action="episode"]') || [])]
      .find(btn => btn.dataset.buzzValue === episodeId);
    if (episodeBtn) {
      episodeBtn.click();
      return;
    }
  }
  const inbox = doc?.getElementById?.('buzz-inbox');
  if (inbox && !inbox.hidden) {
    (doc.getElementById('buzz-detail-heading') || doc.getElementById('buzz-heading'))?.focus({ preventScroll: true });
  }
}

async function openQueueFromOverview(model) {
  const opener = model.ports?.openReports || model.ctx?.actions?.openReports;
  if (typeof opener === 'function') {
    const opened = await opener();
    if (opened === false) return;
  }
  focusHeading(model.doc, 'fleet-review-queue-heading');
}

function handleDocumentClick(model, event) {
  if (handleBriefingClick(model, event)) return;

  const openCue = event.target?.closest?.('[data-fleet-review-open]');
  if (openCue && !openCue.disabled) {
    void openQueueFromOverview(model);
    return;
  }

  const refreshBtn = event.target?.closest?.('[data-fleet-review-refresh]');
  if (refreshBtn && !refreshBtn.disabled) {
    void fetchSnapshot(model, { clearFeedback: true });
    return;
  }

  const actionBtn = event.target?.closest?.('[data-fleet-review-action]');
  if (!actionBtn || actionBtn.disabled) return;
  const action = actionBtn.dataset.fleetReviewAction;
  if (action === 'review-ka04') {
    void reviewKa04Item(model, actionBtn.dataset.issueKey, actionBtn.dataset.fingerprint);
  } else if (action === 'review-buzz') {
    void reviewBuzzItem(model, actionBtn.dataset.episodeId, Number(actionBtn.dataset.revision));
  } else if (action === 'mute-buzz') {
    void openBuzzMuteDetail(model, actionBtn.dataset.episodeId);
  } else if (action === 'open-report') {
    const opener = model.ports?.openEnclosureReport || model.ctx?.actions?.openReports;
    if (typeof opener === 'function') {
      void Promise.resolve(opener(actionBtn.dataset.terrarium)).then(opened => {
        if (opened !== false) model.doc?.getElementById?.('reports-form')?.scrollIntoView?.({ block: 'nearest' });
      });
    }
  } else if (action === 'open-settings') {
    void model.ports?.openEnclosureSettings?.(actionBtn.dataset.terrarium);
  } else if (action === 'troubleshoot') {
    const launcher = model.ports?.openTroubleshooter || model.ctx?.actions?.openDiagnosticTroubleshooter;
    if (typeof launcher === 'function') {
      void launcher({
        subsystem: actionBtn.dataset.subsystem || 'sensors_pi',
        terrariumId: actionBtn.dataset.terrarium || null,
        triggerCode: actionBtn.dataset.triggerCode || null,
        sourceLabel: 'Fleet review alert'
      });
    }
  }
}

export function refreshFleetReview(ctx, options = {}) {
  const model = bindings.get(ctx);
  if (!model || model.disposed) return Promise.resolve(null);
  return fetchSnapshot(model, options);
}

export async function syncFleetReviewOverviewCue(ctx, { refresh = false } = {}) {
  const model = bindings.get(ctx);
  if (!model || model.disposed) return null;
  const onOverview = isOverviewVisible(model.doc);
  model.overviewActive = onOverview;
  if (!onOverview) stopOverviewRefresh(model);

  const cleared = clearStaleWorkspaceSnapshot(model);

  if (refresh || (!model.snapshot && !model.loading)) {
    const snapEpoch = model.epoch;
    const snapIdentity = workspaceIdentity(model.ctx);
    const payload = await fetchSnapshot(model);
    if (onOverview && isCurrent(model, snapEpoch, snapIdentity) && isOverviewVisible(model.doc)) {
      scheduleOverviewRefresh(model, { force: true });
    }
    return payload;
  }

  if (cleared) {
    renderFleetReviewQueue(model);
    renderFleetBriefing(model);
  } else renderOverviewCue(model);
  if (onOverview) scheduleOverviewRefresh(model);
  return model.snapshot;
}

export function stopFleetReviewOverviewPoll(ctx) {
  const model = bindings.get(ctx);
  if (!model) return;
  model.overviewActive = false;
  stopOverviewRefresh(model);
}

export function invalidateFleetReview(ctx) {
  const model = bindings.get(ctx);
  if (!model) return;
  model.epoch += 1;
  model.serial += 1;
  model.controller?.abort();
  model.controller = null;
  model.postController?.abort();
  model.postController = null;
  model.overviewActive = false;
  stopOverviewRefresh(model);
  model.lastFetchedAt = 0;
  model.snapshot = null;
  model.snapshotWorkspace = null;
  model.loading = false;
  model.busy = false;
  model.error = '';
  model.feedback = '';
  model.feedbackTone = '';
  closeFleetBriefing(model, { render: false });
  renderFleetReviewQueue(model);
  renderFleetBriefing(model);
}

export function closeFleetBriefingForTabExit(ctx) {
  const model = bindings.get(ctx);
  if (!model) return;
  closeFleetBriefing(model, { render: true });
}

export function invalidateFleetBriefing(ctx, options = {}) {
  const model = bindings.get(ctx);
  if (!model) return;
  closeFleetBriefing(model, { keepalive: Boolean(options?.keepalive), render: true });
}

export function syncFleetBriefingAdmission(ctx) {
  const model = bindings.get(ctx);
  if (!model) return;
  renderFleetBriefing(model);
}

export function bindFleetReview(ctx, ports = {}, { signal } = {}) {
  const doc = ctx?.deps?.document || (typeof document !== 'undefined' ? document : null);
  const win = ctx?.deps?.window || (typeof window !== 'undefined' ? window : globalThis);
  if (!doc || signal?.aborted || bindings.has(ctx)) return;
  if (!doc.getElementById('fleet-review-queue') && !doc.getElementById('fleet-review-overview-cue')) return;

  const buzzOverview = doc.getElementById('buzz-overview');
  const overviewPane = doc.getElementById('tab-overview');
  const model = {
    ctx,
    doc,
    win,
    ports,
    snapshot: null,
    snapshotWorkspace: null,
    loading: false,
    busy: false,
    error: '',
    feedback: '',
    feedbackTone: '',
    epoch: 0,
    disposed: false,
    serial: 0,
    controller: null,
    postController: null,
    overviewTimer: null,
    buzzSyncTimer: null,
    overviewActive: false,
    lastFetchedAt: 0,
    lastBuzzOverviewHidden: Boolean(buzzOverview?.hidden),
    observer: null,
    tabObserver: null,
    briefing: createBriefingState(ctx),
    onQueueStaleRefresh: () => { void fetchSnapshot(model, { keepFeedback: true }); }
  };
  bindings.set(ctx, model);

  const eventOptions = signal ? { signal } : undefined;
  doc.addEventListener('click', event => handleDocumentClick(model, event), eventOptions);
  doc.addEventListener('visibilitychange', () => {
    if (model.disposed) return;
    if (!isDocVisible(doc)) {
      stopOverviewRefresh(model);
    } else if (model.overviewActive && isOverviewVisible(doc)) {
      scheduleOverviewRefresh(model);
    }
  }, eventOptions);
  bindFleetBriefing(model, { signal });

  const Observer = win?.MutationObserver || globalThis.MutationObserver;
  if (buzzOverview && typeof Observer === 'function') {
    model.observer = new Observer(() => {
      if (model.disposed) return;
      const nextHidden = Boolean(buzzOverview.hidden);
      const transitioned = nextHidden !== model.lastBuzzOverviewHidden;
      model.lastBuzzOverviewHidden = nextHidden;
      if (clearStaleWorkspaceSnapshot(model)) {
        renderFleetReviewQueue(model);
        renderFleetBriefing(model);
      } else renderOverviewCue(model);
      if (transitioned) {
        scheduleBuzzSyncRefresh(model);
      }
    });
    model.observer.observe(buzzOverview, { attributes: true, attributeFilter: ['hidden'] });
  }

  if (overviewPane && typeof Observer === 'function') {
    model.tabObserver = new Observer(() => {
      if (model.disposed) return;
      if (!isOverviewVisible(doc)) {
        model.overviewActive = false;
        stopOverviewRefresh(model);
      }
    });
    model.tabObserver.observe(overviewPane, { attributes: true, attributeFilter: ['class', 'hidden'] });
  }

  signal?.addEventListener('abort', () => {
    model.disposed = true;
    model.epoch += 1;
    model.serial += 1;
    model.controller?.abort();
    model.controller = null;
    model.postController?.abort();
    model.postController = null;
    model.overviewActive = false;
    stopOverviewRefresh(model);
    model.observer?.disconnect();
    model.observer = null;
    model.tabObserver?.disconnect();
    model.tabObserver = null;
    closeFleetBriefing(model, { keepalive: true, render: false });
    bindings.delete(ctx);
  }, { once: true });

  renderFleetReviewQueue(model);
  renderFleetBriefing(model);
}
