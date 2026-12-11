import { escapeHtml } from '../../domain/html-escape.js';
import { downloadReportFile } from './download.js';
import { civilDateNumber, formatEvidenceValue, validateSnapshot } from './view-model.js';
import { workspaceKey } from './state.js';

const labels = { current: 'Report week', previous_week: 'Previous week', previous_month: 'One month ago', previous_3_months: 'Three months ago' };
const e = escapeHtml;

function metricLine(metric, key, unit) {
  if (!Number.isSafeInteger(metric?.samples) || metric.samples < 0 || (metric.samples > 0 && !Number.isFinite(metric.mean)) ||
      !(metric.coverage_pct === null || (Number.isFinite(metric.coverage_pct) && metric.coverage_pct >= 0 && metric.coverage_pct <= 100))) throw new Error();
  if (!metric.samples) return 'No readings';
  const mean = formatEvidenceValue(metric.mean, 'mean', key, unit);
  const coverage = metric.coverage_pct === null ? 'Coverage unknown' : formatEvidenceValue(metric.coverage_pct, 'coverage_pct') + ' coverage';
  return `${e(mean)} <small class="evidence-meta">${metric.samples} ${metric.samples === 1 ? 'sample' : 'samples'} · ${e(coverage)}</small>`;
}

function fullWeek(start, end) {
  const first = civilDateNumber(start), last = civilDateNumber(end);
  return first !== null && last !== null && last - first === 6;
}

function gapDetails(periods) {
  const items = [];
  for (const period of periods) {
    const gaps = period.coverage_gap_provenance;
    if (gaps === undefined) continue; // Earlier revisions did not store a per-period summary.
    if (!Array.isArray(gaps)) throw new Error();
    for (const gap of gaps) {
      if (typeof gap?.reason !== 'string' || !gap.reason.trim() || !Number.isSafeInteger(gap.count) || gap.count < 1 ||
          typeof gap.first_at !== 'string' || typeof gap.last_at !== 'string' || !(Date.parse(gap.first_at) <= Date.parse(gap.last_at))) throw new Error();
      const when = gap.first_at === gap.last_at ? gap.first_at : `${gap.first_at} – ${gap.last_at}`;
      items.push(`<li><strong>${labels[period.key]}</strong> · ${e(gap.reason)} · ${gap.count} ${gap.count === 1 ? 'marker' : 'markers'} · ${e(when)}</li>`);
    }
  }
  return items.length ? `<section aria-labelledby="reports-weekly-gaps-title"><h4 id="reports-weekly-gaps-title">Recorded instrumentation gaps</h4><ul>${items.join('')}</ul></section>` : '';
}

function comparisons(report) {
  const { periods } = report.weekly;
  const keys = Object.keys(labels);
  if (periods.length !== keys.length || periods.some((period, i) => period.key !== keys[i] ||
    !fullWeek(period.startDate, period.endDate) || !Array.isArray(period.probes))) throw new Error();
  if (periods[0].startDate !== report.period.startDate || periods[0].endDate !== report.period.endDate || report.period.finalDatePartial) throw new Error();
  const probes = new Map();
  for (const period of periods) {
    for (const probe of period.probes) {
      if (typeof probe?.label !== 'string' || !probe.label || typeof probe.series_id !== 'string' || !probe.series_id) throw new Error();
      const id = JSON.stringify([probe.label, probe.series_id]);
      if (!probes.has(id)) probes.set(id, { label: probe.label, readings: new Map() });
      probes.get(id).readings.set(period.key, probe);
    }
  }
  const ranges = readings => periods.map(period => {
    const probe = readings.get(period.key);
    const values = probe ? `<dl class="reports-summary-values"><div><dt>Air temperature</dt><dd>${metricLine(probe.temp_c, 'temp_c', report.temperature_unit)}</dd></div>
      <div><dt>Relative humidity</dt><dd>${metricLine(probe.humidity_pct, 'humidity_pct', report.temperature_unit)}</dd></div></dl>`
      : `<p>${period.status === 'unavailable' ? 'Sensor history unavailable.' : period.status === 'not_applicable' ? 'Sensor monitoring is not configured.' : 'No readings in this period.'}</p>`;
    const status = period.status === 'partial' ? '<p>Some retained sensor history could not be read.</p>' : '';
    return `<section class="reports-probe-card"><h5>${labels[period.key]}</h5><p class="evidence-meta">${e(period.startDate)} – ${e(period.endDate)}</p>${status}${values}</section>`;
  }).join('');
  const cards = Array.from(probes.values(), probe => `<section><h4>${e(probe.label)}</h4><div class="reports-probe-grid">${ranges(probe.readings)}</div></section>`);
  if (!cards.length) cards.push(`<div class="reports-probe-grid">${ranges(new Map())}</div>`);
  return `<h3>${e(report.scope.name)} · Weekly climate comparisons</h3><p class="evidence-meta">Sample means by probe. Coverage uses all seven dates in ${e(report.period.timezone)}.</p>${gapDetails(periods)}${cards.join('')}`;
}

function fillScopes(select, registry, selected) {
  select.replaceChildren(new Option('Choose a scope', ''));
  for (const [kind, label] of [['enclosure', 'Enclosures'], ['reference', 'Reference zones']]) {
    const group = select.ownerDocument.createElement('optgroup');
    group.label = label;
    for (const item of registry) {
      if ((item.role === 'reference') === (kind === 'reference')) group.append(new Option(item.name || item.id, item.id));
    }
    if (group.children.length) select.append(group);
  }
  select.value = selected || '';
}

export function bindWeeklyHistory(ctx, request, options, weeklyPorts = {}) {
  const doc = ctx.deps.document;
  const node = key => doc.getElementById('reports-weekly-' + key);
  const panel = node('history');
  if (!panel || !request) return;
  const scope = node('scope'), weeks = node('revision'), result = node('result'), status = node('status');
  const download = node('download'), refresh = node('refresh'), failure = node('failure');
  const weeklyAi = weeklyPorts?.weeklyAi || null;
  const onScopeChange = typeof weeklyPorts?.onScopeChange === 'function' ? weeklyPorts.onScopeChange : null;
  let controller, shown;
  const revisions = new Map();
  function clear() {
    controller?.abort();
    shown = null;
    download.hidden = true;
    result.replaceChildren();
    status.textContent = '';
    weeklyAi?.clearEnrichment?.();
  }
  function resetWeeks() {
    revisions.clear();
    weeks.replaceChildren();
    weeks.disabled = true;
    failure.hidden = true;
  }
  function reset() {
    clear();
    resetWeeks();
    scope.replaceChildren();
    panel.open = false;
    weeklyAi?.reset?.();
    onScopeChange?.(null);
  }
  async function load(list) {
    clear();
    if (list) resetWeeks();
    const scopeId = scope.value;
    const selected = ctx.state.terrariumsRegistry.find(item => item.id === scopeId);
    if (!panel.open || !selected || ctx.state.reportsView.scopeBlocked) {
      if (list) { weeklyAi?.reset?.(); onScopeChange?.(null); }
      return;
    }
    const workspace = workspaceKey(ctx);
    if (list) {
      onScopeChange?.(scopeId);
      void weeklyAi?.loadScope?.({ scopeId, scopeName: selected.name || selected.id, workspace });
    }
    const { signal } = controller = new AbortController();
    const active = () => !signal.aborted && panel.open && scope.value === scopeId &&
      workspace === workspaceKey(ctx) && ctx.state.reportsView.ports.getActiveTabId() === 'tab-reports';
    const kind = selected.role === 'reference' ? 'reference' : 'enclosure';
    const registeredWorkspace = !ctx.state.demoModeActive;
    status.textContent = 'Loading weekly reports…';
    try {
      if (list) {
        const history = await request({ scopeId, signal, registeredWorkspace });
        if (!active()) return;
        if (history.scope?.id !== scopeId || history.scope.kind !== kind || !Array.isArray(history.revisions)) throw new Error();
        failure.textContent = history.failed_week ? `The weekly report scheduled for ${history.failed_week} could not be completed.` : '';
        failure.hidden = !history.failed_week;
        const seenWeeks = new Set();
        for (const rev of history.revisions) {
          if (!fullWeek(rev.startDate, rev.endDate) || !rev.id || !Number.isFinite(Date.parse(rev.saved_at))) throw new Error();
          const when = seenWeeks.has(rev.saturday) ? ' · ' + rev.saved_at : '';
          weeks.add(new Option(`${rev.startDate} – ${rev.endDate}${when}`, rev.id));
          revisions.set(rev.id, rev);
          seenWeeks.add(rev.saturday);
        }
        weeks.disabled = !weeks.length;
        if (!weeks.length) { status.textContent = 'No weekly reports have been saved for this scope yet.'; return; }
      }
      const revision = weeks.value;
      const data = await request({ scopeId, revision, signal, registeredWorkspace });
      if (!active() || revision !== weeks.value) return;
      const snapshot = validateSnapshot(data, scopeId, { latest: true });
      const entry = revisions.get(revision);
      if (snapshot.scope.kind !== kind || snapshot.report_id !== revision || snapshot.status !== 'saved' ||
          snapshot.saved_at !== entry.saved_at || snapshot.report.weekly?.saturday !== entry.saturday ||
          snapshot.report.period.startDate !== entry.startDate || snapshot.report.period.endDate !== entry.endDate ||
          !Array.isArray(snapshot.report.weekly.periods)) throw new Error();
      const report = snapshot.report;
      result.innerHTML = comparisons(report);
      shown = { scope: report.scope, period: report.period, markdown: report.markdown };
      download.hidden = false;
      status.textContent = 'Weekly report ready.';
      void weeklyAi?.loadWeekEnrichment?.({ scopeId, revisionId: revision, workspace });
    } catch {
      if (active()) { clear(); status.textContent = 'Weekly reports could not be loaded. Refresh history to try again.'; }
    }
  }
  panel.addEventListener('toggle', () => {
    if (!panel.open) { clear(); weeklyAi?.reset?.(); onScopeChange?.(null); return; }
    fillScopes(scope, ctx.state.terrariumsRegistry, ctx.state.activeTerrarium);
    void load(true);
  }, options);
  scope.addEventListener('change', () => load(true), options);
  weeks.addEventListener('change', () => load(false), options);
  refresh.addEventListener('click', () => load(true), options);
  download.addEventListener('click', () => {
    if (ctx.state.reportsView.workspace !== workspaceKey(ctx)) { reset(); return; }
    if (shown && shown.scope.id === scope.value) downloadReportFile(ctx, shown);
  }, options);
  return { reset, setBlocked: blocked => { panel.hidden = blocked; } };
}
