import { validateSnapshot } from './view-model.js';
import { renderProgress } from './progress.js';
import { currentAttempt, finishAttempt, scopeReady, updateReportControls, workspaceKey } from './state.js';
import { failAttempt, observeAttempt } from './recovery.js';
import { estimateLabel, initialEstimate, installationDate } from './estimates.js';

export { clearResult, workspaceKey } from './state.js';
const DEADLINE_MS = 20 * 60 * 1000;

export async function generateReport(ctx, selection, { acknowledged = false } = {}) {
  const view = ctx.state.reportsView;
  if (view.busy || view.checkCancel || view.pending?.postInFlight || !scopeReady(ctx) || selection.scopeId !== view.scopeId
    || view.ports.getActiveTabId() !== 'tab-reports'
    || (view.pending && !(acknowledged && view.pending.checkedUnknown))) return;
  view.pending?.stopObservation?.();
  view.pending?.stopPost?.();
  view.latestIdentity = (view.latestIdentity || 0) + 1;
  view.latestCancel?.();
  const generation = ++view.generation;
  const startedAt = Date.now();
  const attempt = { scopeId: selection.scopeId, workspace: workspaceKey(ctx), startedAt, lastProgressAt: startedAt, postInFlight: true,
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
    const outage = Date.now() - attempt.lastProgressAt >= 15000;
    const notice = doc.getElementById('reports-progress-notice');
    if (notice.hidden === outage) notice.hidden = !outage;
    renderProgress(doc, {}, { activityMs: attempt.elapsed(), outage });
  }, 250);
  const cleanup = () => { clearTimeout(deadline); clearInterval(clock); };
  attempt.stopPost = () => { attempt.postInFlight = false; cleanup(); rejectWait(Object.assign(new Error('Report interrupted'), { code: 'REPORT_CANCELLED' })); };
  view.cancel = () => { attempt.stopObservation?.(); attempt.stopPost(); };
  doc.getElementById('reports-error').hidden = true;
  doc.getElementById('reports-error').textContent = '';
  doc.getElementById('reports-progress').hidden = false;
  renderProgress(doc, {}, { reset: true, range: selection.range, sensors: selection.sections.sensors !== false,
    today: installationDate(startedAt, view.installationTimezone) });
  const estimate = doc.getElementById('reports-generation-help');
  estimate.textContent = estimateLabel(initialEstimate(selection.range));
  estimate.hidden = true;
  doc.getElementById('reports-progress-notice').hidden = true;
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
