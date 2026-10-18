import { validateSnapshot } from './view-model.js';
import { renderReport } from './render.js';
import { renderProgress } from './progress.js';
import { reportFailure, showReportFailure } from './errors.js';

const DEADLINE_MS = 20 * 60 * 1000;
const POLL_MS = 1000;
export const workspaceKey = ctx => [ctx.state.evidenceEpoch || 0, ctx.state.demoModeActive,
  ctx.state.demoTerrariumId, ctx.state.activeTerrarium, ctx.state.auth?.userId, ctx.state.auth?.role,
  ctx.state.auth?.authenticated].join('|');

export function clearResult(doc) {
  doc.getElementById('reports-result').hidden = true;
  doc.getElementById('btn-download-report').disabled = true;
  for (const id of ['reports-metadata', 'reports-summary']) {
    doc.getElementById(id).replaceChildren();
  }
}

function elapsed(ms) {
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? `${seconds}s elapsed` : `${Math.floor(seconds / 60)}m ${seconds % 60}s elapsed`;
}

export async function generateReport(ctx, selection) {
  const view = ctx.state.reportsView;
  if (view.busy || view.saveUncertain || view.scopeBlocked || selection.scopeId !== ctx.state.activeTerrarium
    || selection.scopeId !== view.scopeId
    || !ctx.state.terrariumsRegistry.some(scope => scope.id === selection.scopeId && scope.role !== 'reference')) return;
  const doc = ctx.deps.document;
  const ports = view.ports;
  const generation = ++view.generation;
  view.latestIdentity = (view.latestIdentity || 0) + 1;
  view.latestCancel?.();
  const workspace = workspaceKey(ctx);
  const controller = new AbortController();
  const startedAt = Date.now();
  const current = () => ctx.state.reportsView === view && generation === view.generation && selection.scopeId === view.scopeId
    && workspace === workspaceKey(ctx) && ports.getActiveTabId() === 'tab-reports';
  const request = { ...selection, reportId: globalThis.crypto?.randomUUID?.() || `${startedAt.toString(36)}-${generation}-${Math.random().toString(36).slice(2)}`, signal: controller.signal };
  const button = doc.getElementById('btn-generate-report');
  const status = doc.getElementById('reports-status');
  const progress = doc.getElementById('reports-progress');
  const errorNode = doc.getElementById('reports-error');
  let rejectWait;
  let pollTimer;
  let pollController;
  const interrupted = new Promise((_, reject) => { rejectWait = reject; });
  const wait = work => Promise.race([work, interrupted]);
  const stop = error => { controller.abort(); pollController?.abort(); rejectWait(error); };
  const deadline = setTimeout(() => stop(Object.assign(new Error('Report deadline'), { code: 'REPORT_TIMEOUT' })), DEADLINE_MS);
  const clock = setInterval(() => {
    if (current()) doc.getElementById('reports-progress-elapsed').textContent = elapsed(Date.now() - startedAt);
  }, POLL_MS);
  const cleanup = () => { clearTimeout(deadline); clearTimeout(pollTimer); clearInterval(clock); controller.abort(); pollController?.abort(); };
  view.cancel = () => { cleanup(); stop(Object.assign(new Error('Report cancelled'), { code: 'REPORT_CANCELLED' })); };
  view.busy = true;
  ctx.state.dataReportGenerating = true;
  errorNode.hidden = true;
  errorNode.textContent = '';
  progress.hidden = false;
  renderProgress(doc, {}, { reset: true });
  doc.getElementById('reports-progress-elapsed').textContent = '0s elapsed';
  doc.getElementById('reports-progress-notice').hidden = true;
  status.textContent = '';
  status.hidden = true;
  doc.getElementById('reports-snapshot-status').hidden = true;
  doc.getElementById('btn-reload-report').disabled = true;
  doc.getElementById('reports-form').setAttribute('aria-busy', 'true');
  button.disabled = true;
  button.textContent = 'Generating…';

  async function poll() {
    if (!current() || !view.busy) return;
    pollController = new AbortController();
    const pollDeadline = setTimeout(() => pollController.abort(), 10000);
    let rejectPoll;
    const aborted = new Promise((_, reject) => { rejectPoll = reject; });
    const abort = () => rejectPoll(new Error('Progress unavailable'));
    pollController.signal.addEventListener('abort', abort, { once: true });
    try {
      const data = await Promise.race([
        ports.requestReportProgress({ scopeId: selection.scopeId, reportId: request.reportId, signal: pollController.signal }), aborted
      ]);
      if (!current() || !view.busy) return;
      if (data?.status === 'generating') {
        renderProgress(doc, data);
        doc.getElementById('reports-progress-notice').hidden = true;
      }
    } catch {
      if (current() && view.busy) doc.getElementById('reports-progress-notice').hidden = false;
    } finally {
      clearTimeout(pollDeadline);
      pollController.signal.removeEventListener('abort', abort);
      if (current() && view.busy) pollTimer = setTimeout(poll, POLL_MS);
    }
  }
  pollTimer = setTimeout(poll, POLL_MS);
  try {
    const snapshot = await wait(ports.requestReport(request));
    if (!current()) return;
    validateSnapshot(snapshot, selection.scopeId);
    const report = snapshot.report;
    renderReport(ctx, report, snapshot);
    if (!current()) return;
    view.result = report;
    view.snapshot = snapshot;
    ports.onReportSnapshot?.();
    view.saveUncertain = false;
    view.installationTimezone = report.period.timezone;
    renderProgress(doc, {}, { complete: snapshot.status === 'saved' });
    status.textContent = snapshot.status === 'saved' ? 'Report ready and saved. Download Markdown for the complete report.' : 'Demo report ready. Synthetic reports are not saved.';
    status.hidden = false;
    button.textContent = 'Generate report';
  } catch (error) {
    if (!current() || error?.code === 'REPORT_CANCELLED') return;
    const failure = reportFailure(error);
    showReportFailure(errorNode, failure);
    // Also gates unknown POST outcomes: losing a response does not undo a save.
    view.saveUncertain = failure.checkFirst;
    doc.getElementById('btn-reload-report').textContent = view.saveUncertain ? 'Check saved report' : 'Reload saved report';
    status.textContent = '';
    status.hidden = true;
    button.textContent = view.saveUncertain ? 'Generate report' : 'Retry report';
  } finally {
    cleanup();
    if (ctx.state.reportsView === view && generation === view.generation) {
      view.busy = false;
      view.cancel = null;
      ctx.state.dataReportGenerating = false;
      progress.hidden = true;
      doc.getElementById('reports-form').setAttribute('aria-busy', 'false');
      button.disabled = view.saveUncertain || view.scopeBlocked || view.scopeId !== ctx.state.activeTerrarium
        || !ctx.state.terrariumsRegistry.some(scope => scope.id === view.scopeId && scope.role !== 'reference');
      doc.getElementById('btn-reload-report').disabled = view.scopeBlocked || view.scopeId !== ctx.state.activeTerrarium;
    }
  }
}
