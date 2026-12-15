import { validateReport, validateSnapshot } from './view-model.js';
import { renderProgress } from './progress.js';
import { currentAttempt, finishAttempt, isRestoredModeUnknown, isRestoredReadOnly, publishSnapshot, scopeReady, updateReportControls, workspaceKey } from './state.js';
import { cancelActiveProgressProbe, failAttempt, observeAttempt } from './recovery.js';
import { installationDate } from './estimates.js';
import { reportFailure, showReportFailure } from './errors.js';

export { clearResult, workspaceKey } from './state.js';
const DEADLINE_MS = 20 * 60 * 1000;

async function viewHistoricalReport(ctx, selection) {
  const view = ctx.state.reportsView;
  view.latestIdentity = (view.latestIdentity || 0) + 1;
  view.latestCancel?.();
  const generation = ++view.generation;
  const workspace = workspaceKey(ctx);
  const controller = new AbortController();
  const doc = ctx.deps.document;
  view.busy = true;
  view.retry = false;
  ctx.state.dataReportGenerating = true;
  let rejectWait;
  const interrupted = new Promise((_, reject) => { rejectWait = reject; });
  view.cancel = () => {
    controller.abort();
    rejectWait(Object.assign(new Error('Report interrupted'), { code: 'REPORT_CANCELLED' }));
  };
  doc.getElementById('reports-error').hidden = true;
  const errRow1 = doc.getElementById('reports-error-troubleshoot');
  if (errRow1) errRow1.hidden = true;
  doc.getElementById('reports-status').hidden = true;
  doc.getElementById('reports-snapshot-status').hidden = true;
  updateReportControls(ctx);
  const current = () => ctx.state.reportsView === view && view.generation === generation
    && workspace === workspaceKey(ctx) && scopeReady(ctx) && view.ports.getActiveTabId() === 'tab-reports';
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    controller.abort();
    rejectWait(Object.assign(new Error('Historical report timed out'), { code: 'HISTORICAL_REPORT_TIMEOUT' }));
  }, DEADLINE_MS);
  try {
    const report = await Promise.race([view.ports.requestReport({ ...selection, readOnly: true, signal: controller.signal }), interrupted]);
    if (!current() || controller.signal.aborted) return;
    validateReport(report, selection.scopeId);
    publishSnapshot(ctx, { contract_version: 'keeper-report-latest-v1', scope: report.scope, status: 'read_only', saved_at: null, report });
    const status = doc.getElementById('reports-status');
    status.textContent = 'Read-only historical report ready. Restored installations do not save snapshots; download Markdown for the complete report.';
    status.hidden = false;
  } catch (error) {
    if (!current() || error?.code === 'REPORT_CANCELLED') return;
    view.retry = true;
    const failure = timedOut
      ? { message: 'The historical report timed out. No report was saved. Try again.' }
      : reportFailure(error);
    if (failure.checkFirst) {
      failure.message = 'The historical report could not be loaded. No report was saved. Try again.';
      failure.supportCode = null;
    }
    showReportFailure(doc.getElementById('reports-error'), failure);
  } finally {
    clearTimeout(deadline);
    if (current()) {
      view.busy = false;
      view.cancel = null;
      ctx.state.dataReportGenerating = false;
      updateReportControls(ctx);
    }
  }
}

export async function generateReport(ctx, selection, { acknowledged = false } = {}) {
  cancelActiveProgressProbe(ctx.state.reportsView);
  if (isRestoredModeUnknown(ctx)) return;
  const view = ctx.state.reportsView;
  if (view.busy || view.checkCancel || view.pending?.postInFlight || !scopeReady(ctx) || selection.scopeId !== view.scopeId
    || view.ports.getActiveTabId() !== 'tab-reports'
    || (view.pending && !(acknowledged && view.pending.checkedUnknown))) return;
  if (isRestoredReadOnly(ctx)) return viewHistoricalReport(ctx, selection);
  view.completionCancel?.();
  view.pending?.stopObservation?.();
  view.pending?.stopPost?.();
  view.latestIdentity = (view.latestIdentity || 0) + 1;
  view.latestCancel?.();
  const generation = ++view.generation;
  const startedAt = Date.now();
  const attempt = { scopeId: selection.scopeId, workspace: workspaceKey(ctx), startedAt, postInFlight: true,
    reportId: globalThis.crypto?.randomUUID?.() || `${startedAt.toString(36)}-${generation}-${Math.random().toString(36).slice(2)}` };
  view.pending = attempt;
  view.saveUncertain = true;
  view.busy = true;
  ctx.state.dataReportGenerating = true;
  const doc = ctx.deps.document;
  const clockStartedAt = doc.defaultView.performance.now();
  attempt.elapsed = () => Math.max(0, doc.defaultView.performance.now() - clockStartedAt);
  // Local cancellation detaches the waiter, not the already-dispatched generation POST.
  // Every bounded progress/check GET owns a separate, abortable controller.
  const controller = new AbortController();
  let rejectWait;
  const interrupted = new Promise((_, reject) => { rejectWait = reject; });
  const deadline = setTimeout(() => {
    if (currentAttempt(ctx, attempt)) failAttempt(ctx, attempt, { code: 'REPORT_TIMEOUT' });
    else attempt.stopPost();
  }, DEADLINE_MS);
  const clock = setInterval(() => {
    if (!currentAttempt(ctx, attempt)) {
      attempt.stopObservation?.();
      attempt.stopProgress?.();
      attempt.stopPost();
      return;
    }
    renderProgress(doc, {}, { activityMs: attempt.elapsed() });
  }, 250);
  const cleanup = () => { clearTimeout(deadline); clearInterval(clock); };
  attempt.stopPost = () => { attempt.postInFlight = false; cleanup(); rejectWait(Object.assign(new Error('Report interrupted'), { code: 'REPORT_CANCELLED' })); };
  view.cancel = () => { attempt.stopObservation?.(); attempt.stopPost(); };
  doc.getElementById('reports-error').hidden = true;
  doc.getElementById('reports-error').textContent = '';
  const errRow2 = doc.getElementById('reports-error-troubleshoot');
  if (errRow2) errRow2.hidden = true;
  doc.getElementById('reports-progress').hidden = false;
  renderProgress(doc, {}, { reset: true, range: selection.range, sensors: selection.sections.sensors !== false,
    today: installationDate(startedAt, view.installationTimezone) });
  doc.getElementById('reports-status').textContent = '';
  doc.getElementById('reports-status').hidden = true;
  doc.getElementById('reports-snapshot-status').hidden = true;
  doc.getElementById('reports-recovery-ack').checked = false;
  updateReportControls(ctx);
  observeAttempt(ctx, attempt);
  try {
    const snapshot = await Promise.race([
      view.ports.requestReport({ ...selection, reportId: attempt.reportId, signal: controller.signal }), interrupted
    ]);
    attempt.postInFlight = false;
    if (!currentAttempt(ctx, attempt)) return;
    validateSnapshot(snapshot, selection.scopeId);
    if (snapshot.report_id !== attempt.reportId) throw new Error('REPORT_RESPONSE_INVALID');
    finishAttempt(ctx, attempt, snapshot);
  } catch (error) {
    attempt.postInFlight = false;
    if (!currentAttempt(ctx, attempt) || error?.code === 'REPORT_CANCELLED') return;
    if (error?.code === 'RESTORED_INSTALLATION_READ_ONLY' && !ctx.state.demoModeActive) {
      view.restoredReadOnly = true;
      ctx.state.restoredReadOnly = true;
    }
    failAttempt(ctx, attempt, error);
  } finally {
    attempt.postInFlight = false;
    cleanup();
    if (ctx.state.reportsView === view && view.generation === generation) {
      view.busy = false;
      view.cancel = null;
      ctx.state.dataReportGenerating = false;
      if (attempt.workspace === workspaceKey(ctx) && view.ports.getActiveTabId() === 'tab-reports') updateReportControls(ctx);
    }
  }
}
