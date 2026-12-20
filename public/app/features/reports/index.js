import { requirePorts } from '../../core/ports.js';
import { registerUnloadGuard } from '../../core/unload-guard.js';
import { applyFieldValidity, clearFieldValidity } from '../../core/form-validation.js';
import { REPORT_SECTION_KEYS, loadSectionPreferences, saveSectionPreferences, rangeErrors } from './view-model.js';
import { clearResult, generateReport, workspaceKey } from './request.js';
import { downloadReportFile } from './download.js';
import { bindWeeklyHistory } from './weekly.js';
import { loadLatestReport } from './latest.js';
import { scopeReady, updateReportControls } from './state.js';
import { cancelActiveProgressProbe, cancelReportCheck, checkPendingReport } from './recovery.js';

const REQUIRED_PORTS = ['requestReport', 'requestLatestReport', 'requestReportProgress', 'syncReportsScopeToUrl', 'getActiveTabId'];
const controlId = key => `chk-report-${key.replace('_', '-')}`;
const node = (ctx, id) => ctx.deps.document.getElementById(id);
const storage = ctx => { try { return ctx.deps.window?.localStorage || globalThis.localStorage; } catch { return null; } };

const reportScopeReady = scopeReady;

export function init(ctx) {
  ctx.state.reportsView ||= { generation: 0, scopeId: null, busy: false, result: null, cancel: null };
  registerUnloadGuard('data-report', () => Boolean(ctx.state.reportsView.busy));
  return ctx;
}

function sections(ctx) {
  return Object.fromEntries(REPORT_SECTION_KEYS.map(key => [key, node(ctx, controlId(key)).checked]));
}

function restoreSections(ctx) {
  const saved = loadSectionPreferences(storage(ctx), ctx.state.reportsView.scopeId);
  for (const key of REPORT_SECTION_KEYS) node(ctx, controlId(key)).checked = saved[key];
  updateSectionCount(ctx);
}

function updateSectionCount(ctx) {
  const count = node(ctx, 'reports-sections-count');
  if (count) count.textContent = `${Object.values(sections(ctx)).filter(Boolean).length}/${REPORT_SECTION_KEYS.length} selected`;
}

export function invalidateReports(ctx, { reason = 'changed' } = {}) {
  init(ctx);
  const view = ctx.state.reportsView;
  if (reason !== 'controls') view.weeklyBadges?.stopRunningPoll?.();
  if (reason === 'controls' && view.workspace === workspaceKey(ctx)) {
    updateReportControls(ctx);
    const status = node(ctx, 'reports-status');
    status.textContent = view.pending ? 'Selections changed. The current request still uses its original choices.'
      : `Selections changed. Generate a report for the new choices.${view.result ? ' The snapshot shown has not changed.' : ''}`;
    status.hidden = Boolean(view.pending && !view.busy);
    return;
  }
  view.idleReloadGen = null;
  if (reason !== 'scope' || view.ports?.getActiveTabId() !== 'tab-reports') {
    view.weeklyHistory?.reset();
    view.savedReviews?.reset?.();
  }
  cancelReportCheck(view);
  view.generation++;
  view.cancel?.();
  if (reason !== 'controls') {
    view.latestIdentity = (view.latestIdentity || 0) + 1;
    view.latestCancel?.();
  }
  view.cancel = null;
  view.busy = false;
  const preserve = ['controls', 'tab-exit', 'pagehide'].includes(reason) && view.workspace === workspaceKey(ctx);
  if (reason === 'unbind' || ctx.state.demoModeActive) view.restoredReadOnly = false;
  if (!preserve) { view.result = null; view.snapshot = null; view.pending = null; view.saveUncertain = false; }
  if (view.pending) view.saveUncertain = true;
  ctx.state.dataReportGenerating = false;
  if (reason !== 'controls') view.ports?.onReportInvalidated?.({ reason });
  if (!node(ctx, 'reports-form')) return;
  if (!preserve) clearResult(ctx.deps.document);
  node(ctx, 'reports-form').setAttribute('aria-busy', 'false');
  node(ctx, 'reports-progress').hidden = true;
  if (!view.saveUncertain) {
    node(ctx, 'reports-error').hidden = true;
    node(ctx, 'reports-error').textContent = '';
    const errRow = node(ctx, 'reports-error-troubleshoot');
    if (errRow) errRow.hidden = true;
  }
  updateReportControls(ctx);
  if (reason !== 'controls') node(ctx, 'reports-snapshot-status').hidden = true;
  const draftStatus = reason === 'controls' && !view.saveUncertain;
  node(ctx, 'reports-status').textContent = draftStatus ? `Selections changed. Generate a report for the new choices.${view.result ? ' The snapshot shown has not changed.' : ''}` : '';
  node(ctx, 'reports-status').hidden = !draftStatus;
}

function renderScopeContext(ctx) {
  const view = ctx.state.reportsView;
  const scope = ctx.state.terrariumsRegistry.find(scope => scope.id === view.scopeId && scope.role !== 'reference');
  const message = !scope ? 'The selected header enclosure is unavailable. Select a registered enclosure in the header before generating a report.'
    : view.scopeBlocked ? `This link requests a different or unavailable report scope (${view.legacyScopeId || 'empty scope'}). Reports only follows the selected header enclosure. No report has been generated.` : '';
  const name = scope?.name || scope?.id;
  node(ctx, 'reports-active-scope').textContent = name ? `Selected enclosure: ${name}` : '';
  node(ctx, 'reports-manual-scope').textContent = message ? '' : ctx.state.demoModeActive
    ? `${name} · Demo reports are not saved.`
    : `${name} · Each saved manual report replaces the previous one. Weekly history is separate.`;
  node(ctx, 'reports-scope-message').textContent = message;
  node(ctx, 'reports-scope-blocked').hidden = !message;
  const resolve = node(ctx, 'btn-resolve-report-scope');
  resolve.hidden = !scope || !view.scopeBlocked;
  resolve.textContent = `Use selected enclosure: ${scope?.name || view.scopeId || ''}`;
  updateReportControls(ctx);
}

export function enterReports(ctx, { scopeId } = {}) {
  init(ctx);
  const view = ctx.state.reportsView;
  const nextId = ctx.state.activeTerrarium;
  const blocked = scopeId !== undefined && scopeId !== nextId;
  if (view.scopeId !== nextId || view.workspace !== workspaceKey(ctx) || view.scopeBlocked !== blocked) invalidateReports(ctx, { reason: 'scope' });
  view.scopeId = nextId;
  view.scopeBlocked = blocked;
  view.legacyScopeId = blocked ? scopeId : null;
  view.workspace = workspaceKey(ctx);
  view.weeklyHistory?.setBlocked(blocked);
  view.savedReviews?.setBlocked?.(blocked, { sync: false });
  view.weeklyHistory?.syncHeaderScope?.();
  view.savedReviews?.syncScope?.();
  view.weeklyBadges?.applyReportsBadge?.();
  view.fleetReview?.refresh?.();
  renderScopeContext(ctx);
  restoreSections(ctx);
  if (view.pending) checkPendingReport(ctx, { includeLatest: false, manual: false });
  else loadLatestReport(ctx);
  return ctx;
}

function range(ctx) {
  const timeframe = node(ctx, 'reports-timeframe').value;
  return timeframe === 'custom'
    ? { timeframe, startDate: node(ctx, 'reports-start-date').value, endDate: node(ctx, 'reports-end-date').value }
    : { timeframe };
}

function dateIssues(ctx, focus = false) {
  const timezone = ctx.state.reportsView.installationTimezone;
  const parts = timezone ? new Intl.DateTimeFormat('en', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()) : [];
  const civil = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const today = timezone ? `${civil.year}-${civil.month}-${civil.day}` : null;
  const errors = rangeErrors(range(ctx), today);
  let first;
  for (const [key, id] of [['startDate', 'reports-start-date'], ['endDate', 'reports-end-date']]) {
    const field = node(ctx, id);
    applyFieldValidity(field, errors[key] || '');
    if (errors[key] && !first) first = field;
  }
  if (focus && first) first.focus();
  return !first;
}

function downloadReport(ctx) {
  const view = ctx.state.reportsView;
  if (!view.result || view.workspace !== workspaceKey(ctx) || view.ports.getActiveTabId() !== 'tab-reports') return;
  downloadReportFile(ctx, view.result);
  node(ctx, 'reports-status').textContent = 'Markdown download started. It contains the evidence shown in this report.';
  node(ctx, 'reports-status').hidden = false;
}

export function bindReports(ctx, ports = ctx.deps, { signal } = {}) {
  init(ctx);
  const view = ctx.state.reportsView;
  const optional = ['onReportSnapshot', 'onReportInvalidated', 'onLatestReportLoadingChanged', 'isReviewBusy'].filter(name => typeof ports[name] === 'function');
  view.ports = requirePorts('reports', ports, [...REQUIRED_PORTS, ...optional]);
  const form = node(ctx, 'reports-form');
  if (!form || signal?.aborted || view.bound) return ctx;
  view.bound = true;
  const options = signal ? { signal } : undefined;
  view.weeklyAi = ports.weeklyAi || null;
  view.savedReviews = ports.savedReviews || null;
  view.weeklyBadges = ports.weeklyBadges || null;
  view.fleetReview = ports.fleetReview || null;
  view.weeklyHistory = bindWeeklyHistory(ctx, ports.requestWeeklyReport, options, {
    weeklyAi: view.weeklyAi,
    onScopeChange: scopeId => view.weeklyBadges?.applyReportsBadge?.(scopeId)
  });
  view.weeklyAi?.bind?.({ signal });
  view.savedReviews?.bind?.({ signal });
  signal?.addEventListener('abort', () => { view.bound = false; invalidateReports(ctx, { reason: 'unbind' }); }, { once: true });
  const changed = event => {
    if (!event.target.matches('input, select')) return;
    if (event.target.id === 'reports-recovery-ack') { updateReportControls(ctx); return; }
    updateSectionCount(ctx);
    invalidateReports(ctx, { reason: 'controls' });
    node(ctx, 'reports-custom-range').hidden = node(ctx, 'reports-timeframe').value !== 'custom';
    saveSectionPreferences(storage(ctx), view.scopeId, sections(ctx));
    const dateFields = ['reports-start-date', 'reports-end-date'];
    if (node(ctx, 'reports-timeframe').value !== 'custom') {
      for (const id of dateFields) clearFieldValidity(node(ctx, id));
    } else if (dateFields.some(id => node(ctx, id).hasAttribute('aria-invalid'))) dateIssues(ctx);
  };
  form.addEventListener('input', changed, options);
  form.addEventListener('change', changed, options);
  form.addEventListener('focusout', event => {
    if (['reports-start-date', 'reports-end-date'].includes(event.target.id)) dateIssues(ctx);
  }, options);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!reportScopeReady(ctx) || view.ports.getActiveTabId() !== 'tab-reports') return;
    const acknowledged = Boolean(view.pending?.checkedUnknown && node(ctx, 'reports-recovery-ack').checked);
    if (view.pending && !acknowledged) return;
    if (!dateIssues(ctx, true)) return;
    cancelActiveProgressProbe(view);
    saveSectionPreferences(storage(ctx), view.scopeId, sections(ctx));
    generateReport(ctx, { scopeId: view.scopeId, range: range(ctx), sections: sections(ctx) }, { acknowledged });
  }, options);
  node(ctx, 'btn-download-report').addEventListener('click', () => downloadReport(ctx), options);
  node(ctx, 'btn-reload-report').addEventListener('click', () => loadLatestReport(ctx, { manualReload: true }), options);
  node(ctx, 'btn-reports-error-troubleshoot')?.addEventListener('click', event => {
    void ctx.actions?.openDiagnosticTroubleshooter?.({
      subsystem: 'reports',
      terrariumId: view.scopeId || ctx.state.activeTerrarium || null,
      triggerCode: event.currentTarget?.dataset?.triggerCode || null,
      sourceLabel: 'Data Report failure'
    });
  }, options);
  node(ctx, 'btn-reports-weekly-troubleshoot')?.addEventListener('click', event => {
    void ctx.actions?.openDiagnosticTroubleshooter?.({
      subsystem: 'reports',
      terrariumId: view.weeklyHistory?.currentScopeId() || view.scopeId,
      triggerCode: event.currentTarget?.dataset?.triggerCode || 'REPORT_WEEKLY_FAILED',
      sourceLabel: 'Weekly report failure'
    });
  }, options);
  const foreground = () => {
    if (ctx.deps.document.visibilityState === 'hidden' || view.ports.getActiveTabId() !== 'tab-reports') return;
    if (view.workspace !== workspaceKey(ctx)) { invalidateReports(ctx, { reason: 'workspace' }); return; }
    if (!view.pending || Date.now() - (view.foregroundCheckedAt || 0) < 500) return;
    view.foregroundCheckedAt = Date.now();
    checkPendingReport(ctx, { includeLatest: false, manual: false });
  };
  ctx.deps.document.addEventListener('visibilitychange', foreground, options);
  for (const event of ['focus', 'pageshow']) ctx.deps.window?.addEventListener(event, foreground, options);
  node(ctx, 'btn-resolve-report-scope').addEventListener('click', () => {
    if (!ctx.state.terrariumsRegistry.some(scope => scope.id === ctx.state.activeTerrarium && scope.role !== 'reference')) return;
    enterReports(ctx);
    view.ports.syncReportsScopeToUrl(view.scopeId);
    node(ctx, 'reports-status').textContent = 'Report scope resolved to the selected enclosure. Generate when ready.';
    node(ctx, 'reports-status').hidden = false;
    node(ctx, 'btn-generate-report').focus();
  }, options);
  return ctx;
}
