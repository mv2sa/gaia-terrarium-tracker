import { validateReport } from './view-model.js';
import { renderReport } from './render.js';
import { renderProgress } from './progress.js';

const DEADLINE_MS = 20 * 60 * 1000;
const POLL_MS = 1000;
export const workspaceKey = ctx => [ctx.state.evidenceEpoch || 0, ctx.state.demoModeActive,
  ctx.state.demoTerrariumId, ctx.state.activeTerrarium].join('|');

export function clearResult(doc) {
  doc.getElementById('reports-result').hidden = true;
  doc.getElementById('btn-download-report').disabled = true;
  for (const id of ['reports-metadata', 'reports-summary', 'reports-details-content', 'reports-markdown-text']) {
    doc.getElementById(id).replaceChildren();
  }
}

function elapsed(ms) {
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? `${seconds}s elapsed` : `${Math.floor(seconds / 60)}m ${seconds % 60}s elapsed`;
}

function failureMessage(error) {
  if (error?.code === 'REPORT_TIMEOUT') return 'Report generation timed out after 20 minutes. Nothing was downloaded. Try again or choose a shorter range.';
  if (error?.message === 'REPORT_RESPONSE_INVALID') return 'The report response could not be read. Try again.';
  if (error?.code === 'DATA_REPORT_RANGE_INVALID') return 'The server could not use this date range. Review the dates and try again.';
  return 'The report could not be generated. Your records are unchanged. Try again.';
}

export async function generateReport(ctx, selection) {
  const view = ctx.state.reportsView;
  if (view.busy || view.scopeBlocked || selection.scopeId !== ctx.state.activeTerrarium
    || selection.scopeId !== view.scopeId
    || !ctx.state.terrariumsRegistry.some(scope => scope.id === selection.scopeId && scope.role !== 'reference')) return;
  const doc = ctx.deps.document;
  const ports = view.ports;
  const generation = ++view.generation;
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
  view.result = null;
  ctx.state.dataReportGenerating = true;
  clearResult(doc);
  errorNode.hidden = true;
  errorNode.textContent = '';
  progress.hidden = false;
  renderProgress(doc, { action: 'Preparing report…' });
  doc.getElementById('reports-progress-elapsed').textContent = '0s elapsed';
  doc.getElementById('reports-progress-notice').hidden = true;
  status.textContent = '';
  status.hidden = true;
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
    const report = await wait(ports.requestReport(request));
    if (!current()) return;
    validateReport(report, selection.scopeId);
    renderReport(ctx, report);
    if (!current()) return;
    view.result = report;
    view.installationTimezone = report.period.timezone;
    status.textContent = 'Report ready. Review the summary, expand the full details, or download Markdown.';
    status.hidden = false;
    button.textContent = 'Generate report';
  } catch (error) {
    if (!current() || error?.code === 'REPORT_CANCELLED') return;
    errorNode.textContent = failureMessage(error);
    errorNode.hidden = false;
    status.textContent = 'Report generation failed. Retry is available.';
    status.hidden = false;
    button.textContent = 'Retry report';
  } finally {
    cleanup();
    if (ctx.state.reportsView === view && generation === view.generation) {
      view.busy = false;
      view.cancel = null;
      ctx.state.dataReportGenerating = false;
      progress.hidden = true;
      doc.getElementById('reports-form').setAttribute('aria-busy', 'false');
      button.disabled = view.scopeBlocked || view.scopeId !== ctx.state.activeTerrarium
        || !ctx.state.terrariumsRegistry.some(scope => scope.id === view.scopeId && scope.role !== 'reference');
    }
  }
}
