import { validateActiveScopeProgress, validateProgress, validateSnapshot } from './view-model.js';
import { hasProgress, renderProgress } from './progress.js';
import { latestFailureMessage, reportFailure, showReportFailure } from './errors.js';
import { currentAttempt, finishAttempt, finishSavedElsewhere, isRestoredReadOnly, publishSnapshot, scopeReady, updateReportControls, workspaceKey } from './state.js';
import { loadLatestReport } from './latest.js';

const CHECK_MS = 10000;
const OBSERVE_MS = 20 * 60 * 1000;

function showCheckStatus(status, message, { passive = false } = {}) {
  if (status.textContent !== message) status.textContent = message;
  if (status.hidden) status.hidden = false;
  if (passive) {
    if (!status.dataset.passiveFailure) status.dataset.passiveFailure = 'true';
  } else delete status.dataset.passiveFailure;
}

function clearPassiveStatus(status) {
  if (!status.dataset.passiveFailure) return;
  delete status.dataset.passiveFailure;
  if (!status.hidden) status.hidden = true;
}

export function failAttempt(ctx, attempt, error) {
  if (!currentAttempt(ctx, attempt)) return;
  const view = ctx.state.reportsView;
  // A 409 alone may be an ID replay. Only an exact failed progress receipt
  // proves that this attempt was refused rather than already running/saved.
  const refused = error === attempt.progressReceipt && error?.status === 'failed' && error.code === 'REPORT_GENERATION_IN_PROGRESS';
  const failure = refused
    ? { message: 'Another report is running. This one didn’t start. Wait for it to finish, then try again.', supportCode: error.code, checkFirst: false }
    : reportFailure(error);
  if (refused) ctx.deps.document.getElementById('reports-snapshot-status').hidden = true;
  const observing = failure.checkFirst && Date.now() < attempt.observeUntil;
  showReportFailure(ctx.deps.document.getElementById('reports-error'), failure);
  attempt.stopPost?.();
  if (!observing) { attempt.stopObservation?.(); view.checkCancel?.(); }
  view.busy = false;
  view.saveUncertain = failure.checkFirst;
  if (!failure.checkFirst) { view.checkCancel?.(); view.pending = null; view.retry = true; }
  ctx.state.dataReportGenerating = false;
  ctx.deps.document.getElementById('reports-progress').hidden = !observing;
  if (observing && !view.checkCancel) scheduleCheck(ctx, attempt);
  updateReportControls(ctx);
}

function scheduleCheck(ctx, attempt) {
  attempt.stopObservation?.();
  if (!currentAttempt(ctx, attempt) || attempt.observationPaused || Date.now() >= attempt.observeUntil) return;
  const timer = setTimeout(() => {
    if (Date.now() < attempt.observeUntil) checkPendingReport(ctx, { includeLatest: false, manual: false });
  }, Math.min(1000, attempt.observeUntil - Date.now()));
  attempt.stopObservation = () => clearTimeout(timer);
}

export function observeAttempt(ctx, attempt) {
  attempt.observeUntil ||= attempt.startedAt + OBSERVE_MS;
  attempt.observationPaused = false;
  scheduleCheck(ctx, attempt);
}

async function latestAfterSaveReceipt(ctx, attempt, args, read) {
  let snapshot, savedReceiptSequence;
  do {
    savedReceiptSequence = attempt.savedReceiptSequence || 0;
    snapshot = validateSnapshot(await read(ctx.state.reportsView.ports.requestLatestReport(args)), attempt.scopeId, { latest: true });
    if (!currentAttempt(ctx, attempt) || args.signal.aborted) return;
    if (snapshot.status === 'saved' && snapshot.report_id === attempt.reportId) return snapshot;
    // A mismatched body captured before the first durable receipt cannot prove
    // supersession. Read again only after that body settles, within this check's
    // unchanged deadline. Repeated saved receipts do not create more reads.
  } while (savedReceiptSequence !== (attempt.savedReceiptSequence || 0));
  return snapshot;
}

async function reconcile(ctx, attempt, signal, read, check, flight, secondary) {
  const view = ctx.state.reportsView;
  const args = { scopeId: attempt.scopeId, reportId: attempt.reportId, signal };
  let progress;
  try {
    progress = validateProgress(await read(view.ports.requestReportProgress(args)), attempt.scopeId, attempt.reportId);
  } finally {
    // Release the small-read slot before any latest read/decoder is awaited.
    if (view.progressFlight === flight) view.progressFlight = null;
  }
  if (!currentAttempt(ctx, attempt) || signal.aborted) return;
  attempt.progressReceipt = progress;
  const status = ctx.deps.document.getElementById('reports-snapshot-status');
  if (progress.status === 'saved' && !attempt.savedReceipt) {
    attempt.savedReceiptSequence = (attempt.savedReceiptSequence || 0) + 1;
    attempt.savedReceipt = true;
  }
  if (progress.status === 'failed') {
    clearPassiveStatus(status);
    failAttempt(ctx, attempt, progress);
    return;
  }
  const doc = ctx.deps.document;
  // A latest read may stall or fail independently of this validated progress.
  // Paint first, then keep observing independently of the large body decoder.
  if (progress.status === 'generating') {
    if (hasProgress(progress)) renderProgress(doc, progress, { elapsedMs: attempt.elapsed?.() });
    doc.getElementById('reports-progress').hidden = false;
    if (!view.check?.manual) clearPassiveStatus(status);
  }
  // A latest-inclusive worker already owns reconciliation. Fresh passive reads
  // may update progress/saved receipts, but cannot duplicate latest or its UI.
  if (secondary) return true;
  let snapshot;
  if (check.includeLatest || attempt.savedReceipt || (!attempt.postInFlight && progress.status !== 'generating')) {
    if (check.progressOnly) {
      check.progressOnly = false;
      const remaining = attempt.observeUntil - Date.now();
      check.extendDeadline(remaining > 0 ? Math.min(CHECK_MS, remaining) : CHECK_MS);
    }
    scheduleCheck(ctx, attempt);
    snapshot = await latestAfterSaveReceipt(ctx, attempt, args, read);
    if (!snapshot) return;
    if (snapshot.status === 'saved' && snapshot.report_id === attempt.reportId) {
      delete status.dataset.passiveFailure;
      finishAttempt(ctx, attempt, snapshot);
      return;
    }
    // A newer small receipt may have arrived while this body was held.
    progress = attempt.progressReceipt;
  }
  if (attempt.savedReceipt) {
    delete status.dataset.passiveFailure;
    finishSavedElsewhere(ctx, attempt, snapshot);
    return false;
  }
  if (progress.status === 'generating') {
    if (check.manual) {
      showCheckStatus(status, 'Preparing report…');
    } else clearPassiveStatus(status);
    return true;
  }
  // An unknown receipt can race POST admission. It is not a negative result
  // while the original transport/decoder is still awaiting its own response.
  if (attempt.postInFlight) {
    doc.getElementById('reports-progress').hidden = false;
    if (check.manual) {
      showCheckStatus(status, 'Waiting for report…');
    } else clearPassiveStatus(status);
    return true;
  }
  attempt.stopPost?.();
  view.busy = false;
  ctx.state.dataReportGenerating = false;
  view.saveUncertain = true;
  doc.getElementById('reports-progress').hidden = true;
  const pinned = Boolean(view.ports.isReviewBusy?.());
  if (snapshot.status === 'saved' && !pinned) publishSnapshot(ctx, snapshot);
  const slot = snapshot.status !== 'saved' ? 'No saved report found.' : snapshot.report_id
    ? 'The saved report is from another request.' : 'The saved report cannot confirm this request.';
  attempt.checkedUnknown = true;
  const pinnedNotice = pinned ? ' The Keeper AI review is still using its original report.' : '';
  showCheckStatus(status, `${slot} This request is still unconfirmed. Check again or confirm below to generate another report.${pinnedNotice}`);
  return false;
}

// Independent bounded GET flights: one progress body and one latest body. The
// latest-inclusive worker retains manual joining/deadlines without holding the
// progress slot. Cancellation races decoding as well as fetch headers.
export function checkPendingReport(ctx, { includeLatest = true, manual = true } = {}) {
  const view = ctx.state.reportsView;
  const attempt = view.pending;
  if (!currentAttempt(ctx, attempt)) return Promise.resolve();
  if (!includeLatest && attempt.postInFlight && Date.now() >= attempt.observeUntil) return Promise.resolve();
  const doc = ctx.deps.document;
  const status = doc.getElementById('reports-snapshot-status');
  const claimManual = check => {
    if (check.progressOnly && (manual || includeLatest)) {
      check.progressOnly = false;
      check.extendDeadline?.();
    }
    check.includeLatest ||= includeLatest;
    if (!manual || check.manual) return;
    check.manual = true;
    attempt.checkedUnknown = false;
    doc.getElementById('reports-recovery-ack').checked = false;
    showCheckStatus(status, 'Checking saved report…');
    updateReportControls(ctx);
  };
  if (view.checkPromise && (manual || includeLatest)) {
    // A user action upgrades/joins reconciliation, never another latest GET.
    claimManual(view.check);
    return view.checkPromise;
  }
  if (view.progressFlight) return view.progressFlight.promise;
  const secondary = Boolean(view.checkPromise);
  const parentCheck = view.check;
  attempt.stopObservation?.();
  const progressOnly = !manual && !includeLatest;
  const check = { includeLatest, manual: false, progressOnly };
  if (!secondary) {
    view.check = check;
    attempt.observationPaused = false;
    attempt.checkedUnknown = false;
    doc.getElementById('reports-recovery-ack').checked = false;
  }
  const controller = new AbortController();
  let rejectRead;
  const interrupted = new Promise((_, reject) => { rejectRead = reject; });
  const read = work => Promise.race([work, interrupted]);
  let deadline;
  const cancel = () => { clearTimeout(deadline); controller.abort(); rejectRead(new Error('REPORT_CHECK_INTERRUPTED')); };
  const cancelAll = () => { cancel(); view.progressFlight?.cancel(); };
  const resetDeadline = (ms = CHECK_MS) => {
    clearTimeout(deadline);
    deadline = setTimeout(secondary ? cancel : cancelAll, ms);
  };
  check.extendDeadline = (ms = CHECK_MS) => resetDeadline(ms);
  const flight = { cancel, promise: null };
  view.progressFlight = flight;
  if (!secondary) {
    attempt.stopProgress = cancelAll;
    view.checkCancel = cancelAll;
  }
  const remaining = attempt.observeUntil - Date.now();
  const budget = progressOnly ? (remaining > 0 ? Math.min(2000, remaining) : 2000) : CHECK_MS;
  resetDeadline(budget);
  claimManual(check);
  updateReportControls(ctx);
  const work = (async () => {
    let observe = true;
    try {
      observe = await reconcile(ctx, attempt, controller.signal, read, check, flight, secondary);
    } catch (error) {
      const ownsWorker = secondary ? view.check === parentCheck : view.checkCancel === cancelAll;
      if (!currentAttempt(ctx, attempt) || !ownsWorker) return;
      if (check.manual) {
        const specific = ['REPORT_SCOPE_REQUIRED', 'REPORT_SCOPE_UNAVAILABLE', 'REPORT_RESTORE_BLOCKED'].includes(error?.code);
        showCheckStatus(status, specific ? latestFailureMessage(error) : 'Could not check the saved report. Try again.');
      } else if (!view.check?.manual && doc.getElementById('reports-progress').hidden) {
        showCheckStatus(status, 'This request is still unconfirmed. Check saved report before generating another report.', { passive: true });
      }
    } finally {
      clearTimeout(deadline);
      controller.abort();
      if (view.progressFlight === flight) view.progressFlight = null;
      if (attempt.stopProgress === cancelAll) attempt.stopProgress = null;
      const ownsCheck = view.checkCancel === cancelAll;
      if (ownsCheck && view.progressFlight) {
        view.progressFlight.cancel();
        view.progressFlight = null;
      }
      if (ownsCheck && observe === false) {
        attempt.observationPaused = true;
        attempt.stopObservation?.();
      }
      if (ownsCheck) { view.checkCancel = null; view.checkPromise = null; view.check = null; }
      if ((ownsCheck || (secondary && view.check === parentCheck)) && observe && currentAttempt(ctx, attempt)) scheduleCheck(ctx, attempt);
      if (ctx.state.reportsView === view && (currentAttempt(ctx, attempt)
        || (!view.pending && view.workspace === attempt.workspace && view.ports.getActiveTabId() === 'tab-reports'))) updateReportControls(ctx);
    }
  })();
  flight.promise = work;
  if (!secondary) view.checkPromise = work;
  return work;
}

export function cancelReportCheck(view) {
  cancelActiveProgressProbe(view);
  view.completionCancel?.();
  view.checkCancel?.();
  view.progressFlight?.cancel();
  view.progressFlight = null;
  view.checkCancel = null;
  view.checkPromise = null;
  view.check = null;
  view.pending?.stopObservation?.();
}

export function cancelActiveProgressProbe(view) {
  view.activeProgressCancel?.();
  view.activeProgressCancel = null;
}

export function probeActiveReportProgress(ctx, initialReportId = null) {
  const view = ctx.state.reportsView;
  if (view.pending || view.busy || !scopeReady(ctx) || ctx.state.demoModeActive || isRestoredReadOnly(ctx) || ctx.state.restoredReadOnly === 'unknown'
    || typeof view.ports?.requestReportProgress !== 'function') return;
  cancelActiveProgressProbe(view);
  const generation = view.generation, workspace = workspaceKey(ctx), scopeId = view.scopeId;
  const deadline = Date.now() + OBSERVE_MS;
  const controller = new AbortController(), { signal } = controller;
  let timer, observed = false;
  const detach = () => {
    clearTimeout(timer); clearTimeout(deadlineTimer); controller.abort();
    if (view.activeProgressCancel === cancel) view.activeProgressCancel = null;
  };
  const cancel = () => detach();
  view.activeProgressCancel = cancel;
  const stillActive = () => ctx.state.reportsView === view && view.generation === generation && view.workspace === workspace
    && workspaceKey(ctx) === workspace && view.scopeId === scopeId && !view.pending && !view.busy
    && scopeReady(ctx) && view.ports.getActiveTabId() === 'tab-reports';
  const finish = reload => {
    if (view.activeProgressCancel !== cancel) return;
    cancelActiveProgressProbe(view);
    ctx.deps.document.getElementById('reports-progress').hidden = true;
    if (reload) void loadLatestReport(ctx);
  };
  const deadlineTimer = setTimeout(() => finish(false), OBSERVE_MS);
  const step = async trackedReportId => {
    try {
      const data = await view.ports.requestReportProgress({ scopeId, ...(trackedReportId ? { reportId: trackedReportId } : {}), signal });
      if (!stillActive() || signal.aborted) { detach(); return; }
      const progress = trackedReportId ? validateProgress(data, scopeId, trackedReportId) : validateActiveScopeProgress(data, scopeId);
      if (progress.status !== 'generating') {
        const anonymousIdle = progress.status === 'idle' && !trackedReportId && !observed && view.idleReloadGen !== generation;
        if (anonymousIdle) view.idleReloadGen = generation;
        finish(Boolean(trackedReportId) || observed || anonymousIdle);
        return;
      }
      if (!observed) renderProgress(ctx.deps.document, {}, { reset: true });
      observed = true;
      view.idleReloadGen = null;
      ctx.deps.document.getElementById('reports-progress').hidden = false;
      renderProgress(ctx.deps.document, progress, { elapsedMs: progress.elapsed_ms });
      if (Date.now() >= deadline) { finish(false); return; }
      timer = setTimeout(() => step(progress.report_id || null), Math.min(1500, deadline - Date.now()));
    } catch {
      if (!stillActive() || signal.aborted) detach();
      else finish(false);
    }
  };
  void step(initialReportId || null);
}
