import { validateProgress, validateSnapshot } from './view-model.js';
import { hasProgress, renderProgress } from './progress.js';
import { latestFailureMessage, reportFailure, showReportFailure } from './errors.js';
import { currentAttempt, finishAttempt, finishSavedElsewhere, publishSnapshot, updateReportControls } from './state.js';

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
  const failure = reportFailure(error);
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
  if (!currentAttempt(ctx, attempt) || Date.now() >= attempt.observeUntil) return;
  const timer = setTimeout(() => { checkPendingReport(ctx, { includeLatest: false, manual: false }); }, Math.min(1000, attempt.observeUntil - Date.now()));
  attempt.stopObservation = () => clearTimeout(timer);
}

export function observeAttempt(ctx, attempt) {
  attempt.observeUntil ||= attempt.startedAt + OBSERVE_MS;
  scheduleCheck(ctx, attempt);
}

async function reconcile(ctx, attempt, signal, read, check) {
  const view = ctx.state.reportsView;
  const args = { scopeId: attempt.scopeId, reportId: attempt.reportId, signal };
  const progress = validateProgress(await read(view.ports.requestReportProgress(args)), attempt.scopeId, attempt.reportId);
  if (!currentAttempt(ctx, attempt)) return;
  const status = ctx.deps.document.getElementById('reports-snapshot-status');
  if ((progress.status === 'generating' && hasProgress(progress)) || ['saved', 'failed'].includes(progress.status)) {
    attempt.lastProgressAt = Date.now();
    const notice = ctx.deps.document.getElementById('reports-progress-notice');
    if (!notice.hidden) notice.hidden = true;
  }
  if (progress.status === 'saved') attempt.savedReceipt = true;
  if (progress.status === 'failed') {
    clearPassiveStatus(status);
    failAttempt(ctx, attempt, { code: progress.code });
    return;
  }
  let snapshot;
  if (check.includeLatest || attempt.savedReceipt || (!attempt.postInFlight && progress.status !== 'generating')) {
    snapshot = validateSnapshot(await read(view.ports.requestLatestReport(args)), attempt.scopeId, { latest: true });
    if (!currentAttempt(ctx, attempt)) return;
    if (snapshot.status === 'saved' && snapshot.report_id === attempt.reportId) {
      delete status.dataset.passiveFailure;
      finishAttempt(ctx, attempt, snapshot);
      return;
    }
  }
  const doc = ctx.deps.document;
  if (attempt.savedReceipt) {
    delete status.dataset.passiveFailure;
    finishSavedElsewhere(ctx, attempt, snapshot);
    return false;
  }
  if (progress.status === 'generating') {
    if (hasProgress(progress)) renderProgress(doc, progress, { elapsedMs: attempt.elapsed?.() });
    doc.getElementById('reports-progress').hidden = false;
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
  const pinnedNotice = pinned ? ' The AI review is still using its original report.' : '';
  showCheckStatus(status, `${slot} This request is still unconfirmed. Check again or confirm below to generate another report.${pinnedNotice}`);
  return false;
}

// One bounded, GET-only check per view. Cancellation races the entire read/decoder,
// not only fetch headers, so a suspended or non-cooperative decoder cannot lock UI.
export function checkPendingReport(ctx, { includeLatest = true, manual = true } = {}) {
  const view = ctx.state.reportsView;
  const attempt = view.pending;
  if (!currentAttempt(ctx, attempt)) return Promise.resolve();
  if (!includeLatest && Date.now() >= attempt.observeUntil) return Promise.resolve();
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
  if (view.checkPromise) {
    // A user action upgrades the same worker, including a held progress/latest decoder.
    // It must not disappear into a background-only check or start a parallel GET.
    claimManual(view.check);
    return view.checkPromise;
  }
  attempt.stopObservation?.();
  const progressOnly = !manual && !includeLatest;
  const check = { includeLatest, manual: false, progressOnly };
  view.check = check;
  attempt.checkedUnknown = false;
  doc.getElementById('reports-recovery-ack').checked = false;
  const controller = new AbortController();
  let rejectRead;
  const interrupted = new Promise((_, reject) => { rejectRead = reject; });
  const read = work => Promise.race([work, interrupted]);
  let deadline;
  const cancel = () => { clearTimeout(deadline); controller.abort(); rejectRead(new Error('REPORT_CHECK_INTERRUPTED')); };
  const resetDeadline = (ms = CHECK_MS) => {
    clearTimeout(deadline);
    deadline = setTimeout(cancel, ms);
  };
  check.extendDeadline = () => resetDeadline(CHECK_MS);
  attempt.stopProgress = cancel;
  view.checkCancel = cancel;
  const budget = progressOnly
    ? (attempt.postInFlight ? 2000 : Math.min(CHECK_MS, attempt.observeUntil - Date.now()))
    : CHECK_MS;
  resetDeadline(budget);
  claimManual(check);
  updateReportControls(ctx);
  const work = (async () => {
    let observe = true;
    try {
      observe = await reconcile(ctx, attempt, controller.signal, read, check);
    } catch (error) {
      if (!currentAttempt(ctx, attempt)) return;
      if (check.manual) {
        const specific = ['REPORT_SCOPE_REQUIRED', 'REPORT_SCOPE_UNAVAILABLE', 'REPORT_RESTORE_BLOCKED'].includes(error?.code);
        showCheckStatus(status, specific ? latestFailureMessage(error) : 'Could not check the saved report. Try again.');
      } else if (doc.getElementById('reports-progress').hidden) {
        showCheckStatus(status, 'Report status unavailable.', { passive: true });
      }
      if (!attempt.postInFlight) doc.getElementById('reports-progress-notice').hidden = false;
    } finally {
      clearTimeout(deadline);
      controller.abort();
      if (attempt.stopProgress === cancel) attempt.stopProgress = null;
      const ownsCheck = view.checkCancel === cancel;
      if (ownsCheck) { view.checkCancel = null; view.checkPromise = null; view.check = null; }
      if (ownsCheck && observe && currentAttempt(ctx, attempt)) scheduleCheck(ctx, attempt);
      if (ctx.state.reportsView === view && (currentAttempt(ctx, attempt)
        || (!view.pending && view.workspace === attempt.workspace && view.ports.getActiveTabId() === 'tab-reports'))) updateReportControls(ctx);
    }
  })();
  view.checkPromise = work;
  return work;
}

export function cancelReportCheck(view) {
  view.checkCancel?.();
  view.checkCancel = null;
  view.checkPromise = null;
  view.check = null;
  view.pending?.stopObservation?.();
}
