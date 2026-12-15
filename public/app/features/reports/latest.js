import { validateSnapshot } from './view-model.js';
import { clearResult, workspaceKey, publishSnapshot, scopeReady, updateReportControls, isRestoredReadOnly } from './state.js';
import { checkPendingReport, probeActiveReportProgress } from './recovery.js';
import { latestFailureMessage } from './errors.js';
import { isRestoredReadOnlyResponse, latestResponseActivity } from '../../core/report-requests.js';

export function isLatestReportLoading(ctx) {
  // Keeper waits only for an explicit reload, not passive Reports hydration.
  return ctx.state.reportsView?.latestManualReload?.() ?? false;
}

// Hydration never generates. A separate identity plus workspace guards prevent
// a late GET from replacing a newer POST, even through A → B → A navigation.
export async function loadLatestReport(ctx, { signal, manualReload = false } = {}) {
  const view = ctx.state.reportsView;
  if (signal?.aborted) return false;
  if (view.pending) return checkPendingReport(ctx);
  if (view.ports?.isReviewBusy?.()) {
    const status = ctx.deps.document.getElementById('reports-snapshot-status');
    status.textContent = 'A Keeper AI review is in progress. Wait or end that review before reloading the saved report.';
    status.hidden = false;
    return false;
  }
  if (view.busy || view.scopeBlocked || view.scopeId !== ctx.state.activeTerrarium
    || !view.ports || !ctx.state.terrariumsRegistry.some(scope => scope.id === view.scopeId && scope.role !== 'reference')) return false;
  const replacesManualReload = Boolean(view.latestManualReload);
  view.latestCancel?.();
  const identity = (view.latestIdentity || 0) + 1;
  view.latestIdentity = identity;
  const workspace = workspaceKey(ctx);
  const scopeId = view.scopeId;
  const controller = new AbortController();
  let release;
  const interrupted = new Promise(resolve => { release = resolve; });
  const cancel = () => { clearTimeout(deadline); controller.abort(); release(null); };
  view.latestCancel = cancel;
  const active = () => ctx.state.reportsView === view && workspace === workspaceKey(ctx)
    && scopeId === view.scopeId && !view.scopeBlocked
    && view.ports.getActiveTabId() === 'tab-reports';
  const current = () => identity === view.latestIdentity && active();
  const reloadScopeActive = () => active() && view.workspace === workspace && scopeReady(ctx);
  view.latestManualReload = manualReload
    ? () => view.latestCancel === cancel && identity === view.latestIdentity && reloadScopeActive() : null;
  const doc = ctx.deps.document;
  const status = doc.getElementById('reports-snapshot-status');
  const reload = doc.getElementById('btn-reload-report');
  reload.disabled = true;
  status.textContent = 'Checking saved report…';
  status.hidden = false;
  const deadline = setTimeout(cancel, 30000);
  signal?.addEventListener('abort', cancel, { once: true });
  updateReportControls(ctx);
  try {
    if ((manualReload || replacesManualReload) && reloadScopeActive()) view.ports.onLatestReportLoadingChanged?.();
    const snapshot = await Promise.race([view.ports.requestLatestReport({ scopeId, signal: controller.signal }), interrupted]);
    if (!current()) return false;
    if (controller.signal.aborted) throw new Error('LATEST_TIMEOUT');
    if (view.ports.isReviewBusy?.()) {
      status.textContent = 'A Keeper AI review started while loading. Its pinned snapshot has not changed. Reload after the review finishes if needed.';
      return false;
    }
    validateSnapshot(snapshot, scopeId, { latest: true });
    if (!ctx.state.demoModeActive && isRestoredReadOnlyResponse(snapshot)) {
      view.restoredReadOnly = true;
      ctx.state.restoredReadOnly = true;
    } else if (!ctx.state.demoModeActive && ctx.state.restoredReadOnly === 'unknown') {
      ctx.state.restoredReadOnly = false;
    }
    if (snapshot.status === 'absent') {
      view.result = null;
      view.snapshot = null;
      view.ports.onReportSnapshot?.();
      clearResult(doc);
      status.textContent = isRestoredReadOnly(ctx) ? 'Restored read-only installation: saved reports are not stored here. Select a range and choose View historical report to compile a read-only report.'
        : ctx.state.demoModeActive ? 'Demo reports are not saved. Generate a synthetic report when ready.' : 'No saved report for this enclosure. Generate one when ready.';
    } else {
      publishSnapshot(ctx, snapshot);
      status.textContent = 'Latest saved snapshot loaded. Its dates and selections may differ from the controls above.';
    }
    if (!current()) return false;
    const activity = latestResponseActivity(snapshot);
    if (activity?.reportGenerating) probeActiveReportProgress(ctx, activity.reportId);
    if (activity?.weeklyGenerating && !ctx.state.demoModeActive && !view.scopeBlocked && scopeReady(ctx)) {
      view.weeklyHistory?.probeRunning?.();
    }
    view.saveUncertain = false;
    reload.textContent = 'Reload saved report';
    doc.getElementById('btn-generate-report').textContent = 'Generate report';
    doc.getElementById('btn-generate-report').disabled = false;
    doc.getElementById('reports-error').hidden = true;
    const errRow = doc.getElementById('reports-error-troubleshoot');
    if (errRow) errRow.hidden = true;
    return true;
  } catch (error) {
    if (!current()) return false;
    if (!ctx.state.demoModeActive && isRestoredReadOnlyResponse(error)) {
      view.restoredReadOnly = true;
      ctx.state.restoredReadOnly = true;
    }
    status.textContent = latestFailureMessage(error);
    if (view.result) status.textContent += ' The snapshot already shown is still available to download.';
    if (view.saveUncertain) status.textContent += ' The result of the earlier request is still unconfirmed. Any snapshot shown may not be the latest saved report.';
    return false;
  } finally {
    signal?.removeEventListener('abort', cancel);
    clearTimeout(deadline);
    controller.abort();
    if (view.latestCancel === cancel) {
      view.latestCancel = null;
      view.latestManualReload = null;
      if (manualReload && reloadScopeActive()) view.ports.onLatestReportLoadingChanged?.();
    }
    if (current()) updateReportControls(ctx);
  }
}
