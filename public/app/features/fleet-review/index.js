import { renderFleetReviewQueue, renderOverviewCue } from './render.js';

const bindings = new WeakMap();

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

async function fetchSnapshot(model, { clearFeedback = false, keepFeedback = false } = {}) {
  const fetchImpl = getFetch(model);
  if (typeof fetchImpl !== 'function') return null;

  model.controller?.abort();
  model.controller = new AbortController();
  const serial = ++model.serial;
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
      signal: model.controller.signal
    });
    if (serial !== model.serial) return null;
    if (!response?.ok) throw new Error('Fleet review queue is currently unavailable. Retry to check again.');
    const payload = await response.json();
    if (serial !== model.serial) return null;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Fleet review queue response could not be read. Retry to check again.');
    }
    model.snapshot = payload;
    model.error = '';
    return payload;
  } catch (err) {
    if (serial !== model.serial || err?.name === 'AbortError') return null;
    model.error = err?.message || 'Fleet review queue is currently unavailable. Retry to check again.';
    return null;
  } finally {
    if (serial === model.serial) {
      model.loading = false;
      renderFleetReviewQueue(model);
    }
  }
}

async function reviewKa04Item(model, issueKey, evidenceFingerprint) {
  if (model.busy || isReadOnly(model) || !issueKey) return;
  const fetchImpl = getFetch(model);
  if (typeof fetchImpl !== 'function') return;

  const doc = model.doc;
  const hadFocusInQueue = Boolean(doc?.getElementById?.('fleet-review-active')?.contains(doc.activeElement));
  model.busy = true;
  model.feedback = '';
  model.feedbackTone = '';
  renderFleetReviewQueue(model);

  let shouldRefresh = false;
  try {
    const response = await fetchImpl('/api/fleet-review/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        issue_key: issueKey,
        evidence_fingerprint: evidenceFingerprint || ''
      })
    });
    if (response.status === 409) {
      model.feedback = 'Evidence changed since load. Queue refreshed.';
      model.feedbackTone = 'warning';
      shouldRefresh = true;
    } else if (!response.ok) {
      model.feedback = 'Could not save review state. Refresh and try again.';
      model.feedbackTone = 'warning';
    } else {
      const data = await response.json().catch(() => null);
      model.feedback = 'Item marked reviewed.';
      model.feedbackTone = '';
      if (data?.snapshot && typeof data.snapshot === 'object') {
        model.snapshot = data.snapshot;
        model.error = '';
      } else {
        shouldRefresh = true;
      }
    }
  } catch {
    model.feedback = 'Could not save review state. Refresh and try again.';
    model.feedbackTone = 'warning';
  } finally {
    model.busy = false;
    renderFleetReviewQueue(model);
  }

  if (shouldRefresh) {
    await fetchSnapshot(model, { keepFeedback: true });
  }
  if (hadFocusInQueue && !doc?.getElementById?.('fleet-review-active')?.contains(doc.activeElement)) {
    doc?.getElementById?.('fleet-review-queue-heading')?.focus({ preventScroll: true });
  }
}

async function reviewBuzzItem(model, episodeId, revision) {
  if (model.busy || isReadOnly(model) || !episodeId) return;
  const fetchImpl = getFetch(model);
  if (typeof fetchImpl !== 'function') return;

  const doc = model.doc;
  const hadFocusInQueue = Boolean(doc?.getElementById?.('fleet-review-active')?.contains(doc.activeElement));
  const accountId = model.ctx?.state?.auth?.userId || '';
  const headers = { 'Content-Type': 'application/json' };
  if (accountId) headers['X-Gaia-Buzz-Account'] = encodeURIComponent(accountId);

  model.busy = true;
  model.feedback = '';
  model.feedbackTone = '';
  renderFleetReviewQueue(model);

  let shouldRefresh = false;
  try {
    const response = await fetchImpl('/api/buzz/review', {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: episodeId, revision: Number(revision) })
    });
    if (response.status === 409) {
      model.feedback = 'Evidence changed since load. Queue refreshed.';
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
  } catch {
    model.feedback = 'Could not mark incident reviewed. Refresh and try again.';
    model.feedbackTone = 'warning';
  } finally {
    model.busy = false;
    renderFleetReviewQueue(model);
  }

  if (shouldRefresh) {
    await fetchSnapshot(model, { keepFeedback: true });
  }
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
  }
}

export function refreshFleetReview(ctx, options = {}) {
  const model = bindings.get(ctx);
  if (!model) return Promise.resolve(null);
  return fetchSnapshot(model, options);
}

export function syncFleetReviewOverviewCue(ctx, { refresh = false } = {}) {
  const model = bindings.get(ctx);
  if (!model) return Promise.resolve(null);
  if (refresh || (!model.snapshot && !model.loading)) {
    return fetchSnapshot(model);
  }
  renderOverviewCue(model);
  return Promise.resolve(model.snapshot);
}

export function invalidateFleetReview(ctx) {
  const model = bindings.get(ctx);
  if (!model) return;
  model.serial += 1;
  model.controller?.abort();
  model.controller = null;
  model.snapshot = null;
  model.loading = false;
  model.busy = false;
  model.error = '';
  model.feedback = '';
  model.feedbackTone = '';
  renderFleetReviewQueue(model);
}

export function bindFleetReview(ctx, ports = {}, { signal } = {}) {
  const doc = ctx?.deps?.document || (typeof document !== 'undefined' ? document : null);
  const win = ctx?.deps?.window || (typeof window !== 'undefined' ? window : globalThis);
  if (!doc || signal?.aborted || bindings.has(ctx)) return;
  if (!doc.getElementById('fleet-review-queue') && !doc.getElementById('fleet-review-overview-cue')) return;

  const model = {
    ctx,
    doc,
    win,
    ports,
    snapshot: null,
    loading: false,
    busy: false,
    error: '',
    feedback: '',
    feedbackTone: '',
    serial: 0,
    controller: null,
    observer: null
  };
  bindings.set(ctx, model);

  const eventOptions = signal ? { signal } : undefined;
  doc.addEventListener('click', event => handleDocumentClick(model, event), eventOptions);

  const buzzOverview = doc.getElementById('buzz-overview');
  const Observer = win?.MutationObserver || globalThis.MutationObserver;
  if (buzzOverview && typeof Observer === 'function') {
    model.observer = new Observer(() => renderOverviewCue(model));
    model.observer.observe(buzzOverview, { attributes: true, attributeFilter: ['hidden'] });
  }

  signal?.addEventListener('abort', () => {
    model.controller?.abort();
    model.observer?.disconnect();
    bindings.delete(ctx);
  }, { once: true });

  renderFleetReviewQueue(model);
}
