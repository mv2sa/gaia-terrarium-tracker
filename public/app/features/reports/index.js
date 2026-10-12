import { requirePorts } from '../../core/ports.js';
import { registerUnloadGuard } from '../../core/unload-guard.js';
import { applyFieldValidity, clearFieldValidity } from '../../core/form-validation.js';
import { REPORT_SECTION_KEYS, loadSectionPreferences, saveSectionPreferences, rangeErrors, reportFilename } from './view-model.js';
import { clearResult, generateReport, workspaceKey } from './request.js';

const REQUIRED_PORTS = ['requestReport', 'requestReportProgress', 'syncReportsScopeToUrl', 'getActiveTabId'];
const controlId = key => `chk-report-${key.replace('_', '-')}`;
const node = (ctx, id) => ctx.deps.document.getElementById(id);
const storage = ctx => { try { return ctx.deps.window?.localStorage || globalThis.localStorage; } catch { return null; } };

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
}

export function invalidateReports(ctx, { reason = 'changed' } = {}) {
  init(ctx);
  const view = ctx.state.reportsView;
  view.generation++;
  view.cancel?.();
  view.cancel = null;
  view.busy = false;
  view.result = null;
  ctx.state.dataReportGenerating = false;
  if (!node(ctx, 'reports-form')) return;
  clearResult(ctx.deps.document);
  node(ctx, 'reports-form').setAttribute('aria-busy', 'false');
  node(ctx, 'reports-progress').hidden = true;
  node(ctx, 'reports-error').hidden = true;
  node(ctx, 'reports-error').textContent = '';
  node(ctx, 'btn-generate-report').textContent = 'Generate report';
  node(ctx, 'btn-generate-report').disabled = !ctx.state.terrariumsRegistry.some(scope => scope.id === view.scopeId);
  node(ctx, 'reports-status').textContent = reason === 'controls' ? 'Selections changed. Generate a report for the new choices.' : '';
}

function renderScopes(ctx, scopeId) {
  const doc = ctx.deps.document;
  const select = node(ctx, 'reports-scope');
  select.replaceChildren();
  for (const [role, label] of [['enclosure', 'Enclosures'], ['reference', 'Reference zones']]) {
    const scopes = ctx.state.terrariumsRegistry.filter(scope => (scope.role === 'reference' ? 'reference' : 'enclosure') === role);
    if (!scopes.length) continue;
    const group = doc.createElement('optgroup');
    group.label = label;
    for (const scope of scopes) {
      const option = doc.createElement('option');
      option.value = scope.id;
      option.textContent = scope.name || scope.id;
      group.append(option);
    }
    select.append(group);
  }
  const known = ctx.state.terrariumsRegistry.some(scope => scope.id === scopeId);
  if (!known) {
    const missing = doc.createElement('option');
    missing.value = scopeId || '';
    missing.textContent = scopeId ? `Unavailable scope: ${scopeId}` : 'No report scope available';
    select.prepend(missing);
  }
  select.value = scopeId || '';
  node(ctx, 'btn-generate-report').disabled = !known;
  const message = known ? '' : 'This report scope is unavailable. Choose a registered enclosure or reference zone.';
  applyFieldValidity(select, message);
}

export function enterReports(ctx, { scopeId } = {}) {
  init(ctx);
  const view = ctx.state.reportsView;
  const nextId = scopeId ?? ctx.state.activeTerrarium;
  if (view.scopeId !== nextId || view.workspace !== workspaceKey(ctx)) invalidateReports(ctx, { reason: 'scope' });
  view.scopeId = nextId;
  view.workspace = workspaceKey(ctx);
  renderScopes(ctx, nextId);
  restoreSections(ctx);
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
  const report = view.result;
  const urlApi = ctx.deps.window?.URL || globalThis.URL;
  const url = urlApi.createObjectURL(new Blob([report.markdown], { type: 'text/markdown;charset=utf-8' }));
  const link = ctx.deps.document.createElement('a');
  link.href = url;
  link.download = reportFilename(report);
  ctx.deps.document.body.append(link);
  try { link.click(); }
  finally { link.remove(); urlApi.revokeObjectURL(url); }
  node(ctx, 'reports-status').textContent = 'Markdown download started. It contains the evidence shown in this report.';
}

export function bindReports(ctx, ports = ctx.deps, { signal } = {}) {
  init(ctx);
  const view = ctx.state.reportsView;
  view.ports = requirePorts('reports', ports, REQUIRED_PORTS);
  const form = node(ctx, 'reports-form');
  if (!form || signal?.aborted || view.bound) return ctx;
  view.bound = true;
  const options = signal ? { signal } : undefined;
  signal?.addEventListener('abort', () => { view.bound = false; invalidateReports(ctx, { reason: 'unbind' }); }, { once: true });
  const changed = event => {
    if (!event.target.matches('input, select')) return;
    invalidateReports(ctx, { reason: 'controls' });
    if (event.target.id === 'reports-scope') {
      view.scopeId = event.target.value;
      view.workspace = workspaceKey(ctx);
      restoreSections(ctx);
      renderScopes(ctx, view.scopeId);
      view.ports.syncReportsScopeToUrl(view.scopeId);
    }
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
    if (!ctx.state.terrariumsRegistry.some(scope => scope.id === view.scopeId) || view.ports.getActiveTabId() !== 'tab-reports') return;
    if (!dateIssues(ctx, true)) return;
    saveSectionPreferences(storage(ctx), view.scopeId, sections(ctx));
    generateReport(ctx, { scopeId: view.scopeId, range: range(ctx), sections: sections(ctx) });
  }, options);
  node(ctx, 'btn-download-report').addEventListener('click', () => downloadReport(ctx), options);
  return ctx;
}
