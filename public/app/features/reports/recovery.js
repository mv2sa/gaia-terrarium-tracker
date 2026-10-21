import { validateProgress, validateSnapshot } from './view-model.js';
import { renderProgress } from './progress.js';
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
    renderProgress(doc, progress);
    doc.getElementById('reports-progress').hidden = false;
    doc.getElementById('reports-progress-notice').hidden = true;
    if (check.manual) {
      showCheckStatus(status, 'Report generation is still in progress. You can check again without starting another report.');
    } else clearPassiveStatus(status);
    return true;
  }
  // An unknown receipt can race POST admission. It is not a negative result
  // while the original transport/decoder is still awaiting its own response.
  if (attempt.postInFlight) {
    doc.getElementById('reports-progress').hidden = false;
    if (check.manual) {
      showCheckStatus(status, 'The report request is still waiting for a result. Its server status is not yet confirmed. You can check again without starting another report.');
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
  const slot = snapshot.status === 'saved' ? 'The latest saved snapshot does not confirm this request.' : 'No saved report was found for this enclosure.';
  attempt.checkedUnknown = true;
  const pinnedNotice = pinned ? ' The AI review’s pinned snapshot has not changed. Check the saved report again after the review finishes.' : '';
  showCheckStatus(status, `${slot} The earlier request is still unconfirmed. Check again, or acknowledge the warning before generating another report.${pinnedNotice}`);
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
    check.includeLatest ||= includeLatest;
    if (!manual || check.manual) return;
    check.manual = true;
    attempt.checkedUnknown = false;
    doc.getElementById('reports-recovery-ack').checked = false;
    showCheckStatus(status, 'Checking this report request and the saved report…');
    updateReportControls(ctx);
  };
  if (view.checkPromise) {
    // A user action upgrades the same worker, including a held progress/latest decoder.
    // It must not disappear into a background-only check or start a parallel GET.
    claimManual(view.check);
    return view.checkPromise;
  }
  attempt.stopObservation?.();
  const check = { includeLatest, manual: false };
  view.check = check;
  attempt.checkedUnknown = false;
  doc.getElementById('reports-recovery-ack').checked = false;
  const controller = new AbortController();
  let rejectRead;
  const interrupted = new Promise((_, reject) => { rejectRead = reject; });
  const read = work => Promise.race([work, interrupted]);
  const cancel = () => { clearTimeout(deadline); controller.abort(); rejectRead(new Error('REPORT_CHECK_INTERRUPTED')); };
  view.checkCancel = cancel;
  const deadline = setTimeout(cancel, includeLatest ? CHECK_MS : Math.min(CHECK_MS, attempt.observeUntil - Date.now()));
  claimManual(check);
  updateReportControls(ctx);
  const work = (async () => {
    let observe = true;
    try {
      observe = await reconcile(ctx, attempt, controller.signal, read, check);
    } catch (error) {
      if (!currentAttempt(ctx, attempt)) return;
      const download = view.result ? ' The snapshot already shown is still available to download.' : '';
      if (check.manual) {
        const detail = error?.code ? latestFailureMessage(error) : 'Try checking again. This check did not request a new report.';
        showCheckStatus(status, `The report result could not be checked. ${detail} The earlier request is still unconfirmed.${download}`);
      } else if (doc.getElementById('reports-progress').hidden) {
        showCheckStatus(status, `Report updates are unavailable. The earlier request is still unconfirmed. Use Check saved report to try again without starting another report.${download}`, { passive: true });
      }
      doc.getElementById('reports-progress-notice').hidden = false;
    } finally {
      clearTimeout(deadline);
      controller.abort();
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
