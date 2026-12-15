import { renderReport } from './render.js';
import { renderProgress } from './progress.js';

export const workspaceKey = ctx => [ctx.state.evidenceEpoch || 0, ctx.state.demoModeActive,
  ctx.state.demoTerrariumId, ctx.state.activeTerrarium, ctx.state.auth?.userId, ctx.state.auth?.role,
  ctx.state.auth?.authenticated].join('|');

export const isRestoredReadOnly = ctx => !ctx.state.demoModeActive
  && (ctx.state.restoredReadOnly === true || ctx.state.reportsView?.restoredReadOnly === true);

export const isRestoredModeUnknown = ctx => !ctx.state.demoModeActive
  && ctx.state.restoredReadOnly === 'unknown' && ctx.state.reportsView?.restoredReadOnly !== true;

export const scopeReady = ctx => {
  const view = ctx.state.reportsView;
  return Boolean(view && !view.scopeBlocked && view.scopeId === ctx.state.activeTerrarium
    && ctx.state.terrariumsRegistry.some(scope => scope.id === view.scopeId && scope.role !== 'reference'));
};

export const currentAttempt = (ctx, attempt) => Boolean(attempt && ctx.state.reportsView?.pending === attempt
  && attempt.workspace === workspaceKey(ctx) && attempt.scopeId === ctx.state.reportsView.scopeId
  && scopeReady(ctx) && ctx.state.reportsView.ports.getActiveTabId() === 'tab-reports');

export function clearResult(doc) {
  doc.getElementById('reports-result').hidden = true;
  doc.getElementById('btn-download-report').disabled = true;
  for (const id of ['reports-metadata', 'reports-summary']) doc.getElementById(id).replaceChildren();
}

export function updateReportControls(ctx) {
  const view = ctx.state.reportsView;
  const doc = ctx.deps.document;
  if (!view || !doc.getElementById('reports-form')) return;
  const ready = scopeReady(ctx);
  const restored = isRestoredReadOnly(ctx);
  const unknownMode = isRestoredModeUnknown(ctx);
  const checked = Boolean(!restored && view.pending?.checkedUnknown && !view.pending.postInFlight);
  const acknowledgement = doc.getElementById('reports-recovery-ack');
  doc.getElementById('reports-recovery').hidden = !checked;
  const button = doc.getElementById('btn-generate-report');
  button.textContent = restored ? (view.busy ? 'Loading…' : view.retry ? 'Retry report' : 'View historical report')
    : checked ? 'Generate another report…' : view.busy ? 'Generating…'
    : view.retry && !view.pending ? 'Retry report' : 'Generate report';
  button.disabled = !ready || unknownMode || view.busy || Boolean(view.pending?.postInFlight) || Boolean(view.checkCancel)
    || Boolean(view.pending && !(checked && acknowledgement.checked));
  const reload = doc.getElementById('btn-reload-report');
  reload.textContent = view.pending ? 'Check saved report' : 'Reload saved report';
  reload.disabled = restored || !ready || Boolean(view.latestCancel) || Boolean(view.check?.manual);
  doc.getElementById('reports-form').setAttribute('aria-busy', String(Boolean(view.busy || view.check?.manual)));
}

export function publishSnapshot(ctx, snapshot) {
  const view = ctx.state.reportsView;
  renderReport(ctx, snapshot.report, snapshot);
  if (snapshot.status === 'read_only') ctx.deps.document.querySelector('#reports-metadata .reports-snapshot-label').textContent = 'Read-only historical report · not saved.';
  view.result = snapshot.report;
  view.snapshot = snapshot;
  view.installationTimezone = snapshot.report.period.timezone;
  view.ports.onReportSnapshot?.();
}

function releaseAttempt(ctx, attempt, { keepProgress = false } = {}) {
  if (!currentAttempt(ctx, attempt)) return false;
  const view = ctx.state.reportsView;
  view.checkCancel?.();
  attempt.stopObservation?.();
  attempt.stopPost?.();
  view.pending = null;
  view.saveUncertain = false;
  view.busy = false;
  view.cancel = null;
  view.retry = false;
  ctx.state.dataReportGenerating = false;
  const doc = ctx.deps.document;
  doc.getElementById('reports-progress').hidden = !keepProgress;
  doc.getElementById('reports-error').hidden = true;
  const errRow = doc.getElementById('reports-error-troubleshoot');
  if (errRow) errRow.hidden = true;
  return true;
}

export function finishAttempt(ctx, attempt, snapshot) {
  if (!currentAttempt(ctx, attempt)) return;
  publishSnapshot(ctx, snapshot);
  if (!releaseAttempt(ctx, attempt, { keepProgress: snapshot.status === 'saved' })) return;
  const doc = ctx.deps.document;
  if (snapshot.status === 'saved') {
    const view = ctx.state.reportsView;
    const generation = view.generation;
    const panel = doc.getElementById('reports-progress');
    panel.hidden = false;
    // Commit the starting fill before the completed fill, even on a fast POST.
    doc.getElementById('reports-progress-fill').getBoundingClientRect();
    renderProgress(doc, {}, { complete: true, elapsedMs: attempt.elapsed?.() });
    const cancel = () => {
      clearTimeout(timer);
      if (view.completionCancel === cancel) view.completionCancel = null;
    };
    const timer = setTimeout(() => {
      const ownsCompletion = view.completionCancel === cancel;
      cancel();
      if (!ownsCompletion || ctx.state.reportsView !== view || view.generation !== generation
        || view.workspace !== workspaceKey(ctx) || view.ports.getActiveTabId() !== 'tab-reports') return;
      panel.hidden = true;
      updateReportControls(ctx);
    }, 400);
    view.completionCancel = cancel;
  }
  doc.getElementById('reports-snapshot-status').hidden = true;
  const status = doc.getElementById('reports-status');
  status.textContent = snapshot.status === 'saved' ? 'Report ready and saved. Download Markdown for the complete report.'
    : 'Demo report ready. Synthetic reports are not saved.';
  status.hidden = false;
  updateReportControls(ctx);
}

export function finishSavedElsewhere(ctx, attempt, snapshot) {
  if (!currentAttempt(ctx, attempt)) return;
  const pinned = Boolean(ctx.state.reportsView.ports.isReviewBusy?.());
  if (snapshot.status === 'saved' && !pinned) publishSnapshot(ctx, snapshot);
  if (!releaseAttempt(ctx, attempt)) return;
  const doc = ctx.deps.document;
  doc.getElementById('reports-status').textContent = '';
  doc.getElementById('reports-status').hidden = true;
  const status = doc.getElementById('reports-snapshot-status');
  const slot = snapshot.status === 'absent' ? 'no saved report is available now.'
    : snapshot.report_id ? 'the latest saved report is from another request.'
      : 'the latest saved report cannot be matched to it.';
  status.textContent = `This request was saved, but ${slot} Generate again if needed.`;
  if (pinned) status.textContent += ' The Keeper AI review is still using its original report.';
  if (snapshot.status === 'absent' && ctx.state.reportsView.result) status.textContent += ' The report shown can still be downloaded.';
  status.hidden = false;
  updateReportControls(ctx);
}
