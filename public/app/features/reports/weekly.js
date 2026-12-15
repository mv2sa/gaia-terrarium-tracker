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
  const cards = Array.from(probes.values(), probe => `<section class="reports-weekly-probe-group"><h4>${e(probe.label)}</h4><div class="reports-probe-grid">${ranges(probe.readings)}</div></section>`);
  if (!cards.length) cards.push(`<div class="reports-probe-grid">${ranges(new Map())}</div>`);
  return `<h3>${e(report.scope.name)} · Weekly climate comparisons</h3><p class="evidence-meta">Sample means by probe. Coverage uses all seven dates in ${e(report.period.timezone)}.</p>${gapDetails(periods)}${cards.join('')}`;
}

function runningMessage(history) {
  const verb = history.stage === 'queued' ? 'Weekly report queued' : history.stage === 'saving' ? 'Saving weekly report' : 'Generating weekly report';
  return history.running_week ? `${verb} for ${history.running_week}…` : `${verb}…`;
}

export function bindWeeklyHistory(ctx, request, options, weeklyPorts = {}) {
  const doc = ctx.deps.document;
  const node = key => doc.getElementById('reports-weekly-' + key);
  const panel = node('history');
  if (!panel || !request) return;
  const toggle = node('scope-toggle'), encBtn = node('scope-enclosure'), refBtn = node('scope-reference'), refSelect = node('ref-select');
  const weeks = node('revision'), result = node('result'), status = node('status');
  const download = node('download'), refresh = node('refresh'), failure = node('failure');
  const weeklyAi = weeklyPorts?.weeklyAi || null;
  const onScopeChange = typeof weeklyPorts?.onScopeChange === 'function' ? weeklyPorts.onScopeChange : null;
  let controller, shown, mode = 'enclosure', pollController, pollTimer, pollDeadline;
  const revisions = new Map();
  const activeEnclosure = () => ctx.state.terrariumsRegistry.find(item => item.id === ctx.state.activeTerrarium && item.role !== 'reference');
  const referenceZones = () => ctx.state.terrariumsRegistry.filter(item => item.role === 'reference');
  const currentScopeId = () => mode === 'reference' ? (referenceZones().length === 1 ? referenceZones()[0].id : refSelect.value) : activeEnclosure()?.id || '';
  function syncScopeControls() {
    const refs = referenceZones(), enc = activeEnclosure();
    if (!refs.length) mode = 'enclosure';
    toggle.hidden = !refs.length;
    encBtn.textContent = enc?.name || enc?.id || 'Selected enclosure';
    refBtn.textContent = refs.length === 1 ? refs[0].name || refs[0].id : 'Reference zones';
    const selected = refSelect.value;
    refSelect.replaceChildren();
    if (refs.length > 1) {
      for (const ref of refs) refSelect.add(new Option(ref.name || ref.id, ref.id));
      refSelect.value = refs.some(ref => ref.id === selected) ? selected : refs[0].id;
    }
    refSelect.hidden = refs.length <= 1 || mode !== 'reference';
    encBtn.setAttribute('aria-pressed', String(mode !== 'reference'));
    refBtn.setAttribute('aria-pressed', String(mode === 'reference'));
  }
  function applyRunningUi(history) {
    const running = node('running'), badge = node('running-badge');
    running.hidden = history?.running !== true;
    if (history?.running === true) {
      node('running-text').textContent = runningMessage(history);
      badge.dataset.deterministicRunning = 'true';
      node('running-badge-text').textContent = history.running_week ? `Generating ${history.running_week}…` : 'Generating weekly report…';
      badge.hidden = false;
    } else {
      delete badge.dataset.deterministicRunning;
      const aiRunning = badge.dataset.aiRunning === 'true';
      badge.hidden = !aiRunning;
      node('running-badge-text').textContent = aiRunning ? 'Running Keeper AI synthesis…' : '';
    }
  }
  function stopPolling() {
    clearTimeout(pollTimer);
    clearTimeout(pollDeadline);
    pollController?.abort();
    pollController = null;
    applyRunningUi(null);
  }
  function observeRunning(history, scopeId) {
    stopPolling();
    if (history.running !== true) return;
    applyRunningUi(history);
    const controller = pollController = new AbortController(), { signal } = controller;
    const workspace = workspaceKey(ctx), deadline = Date.now() + 20 * 60 * 1000;
    pollDeadline = setTimeout(stopPolling, 20 * 60 * 1000);
    const poll = async () => {
      try {
        const next = await request({ scopeId, signal, registeredWorkspace: !ctx.state.demoModeActive });
        if (signal.aborted) return;
        if (workspace !== workspaceKey(ctx) || currentScopeId() !== scopeId || ctx.state.reportsView.ports.getActiveTabId() !== 'tab-reports') { stopPolling(); return; }
        if (next.scope?.id !== scopeId || next.scope.kind !== history.scope.kind || !Array.isArray(next.revisions)) throw new Error();
        if (next.running !== true) { stopPolling(); if (panel.open) void load(true); return; }
        applyRunningUi(next);
        if (Date.now() < deadline) pollTimer = setTimeout(poll, Math.min(3000, deadline - Date.now()));
        else stopPolling();
      } catch { if (!signal.aborted) stopPolling(); }
    };
    pollTimer = setTimeout(poll, 3000);
  }
  async function probeRunning() {
    if (panel.open) return;
    stopPolling();
    const scopeId = currentScopeId(), selected = activeEnclosure();
    if (!scopeId || !selected || ctx.state.reportsView.scopeBlocked) return;
    const controller = pollController = new AbortController(), { signal } = controller, workspace = workspaceKey(ctx);
    try {
      const history = await request({ scopeId, signal, registeredWorkspace: !ctx.state.demoModeActive });
      if (signal.aborted || panel.open || workspace !== workspaceKey(ctx) || currentScopeId() !== scopeId
        || ctx.state.reportsView.ports.getActiveTabId() !== 'tab-reports') return;
      if (history.scope?.id !== scopeId || history.scope.kind !== 'enclosure' || !Array.isArray(history.revisions)) return;
      observeRunning(history, scopeId);
    } catch { /* Passive probing must not surface an error. */ }
    finally { if (pollController === controller) pollController = null; }
  }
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
    const failRow = doc.getElementById('reports-weekly-failure-troubleshoot');
    if (failRow) failRow.hidden = true;
  }
  function reset() {
    stopPolling();
    clear();
    resetWeeks();
    mode = 'enclosure';
    syncScopeControls();
    panel.open = false;
    weeklyAi?.reset?.();
    onScopeChange?.(null);
  }
  async function load(list) {
    clear();
    if (list) resetWeeks();
    const scopeId = currentScopeId();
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
    const active = () => !signal.aborted && panel.open && currentScopeId() === scopeId &&
      workspace === workspaceKey(ctx) && ctx.state.reportsView.ports.getActiveTabId() === 'tab-reports';
    const kind = selected.role === 'reference' ? 'reference' : 'enclosure';
    const registeredWorkspace = !ctx.state.demoModeActive;
    status.textContent = 'Loading weekly reports…';
    try {
      if (list) {
        const history = await request({ scopeId, signal, registeredWorkspace });
        if (!active()) return;
        if (history.scope?.id !== scopeId || history.scope.kind !== kind || !Array.isArray(history.revisions)) throw new Error();
        observeRunning(history, scopeId);
        failure.textContent = history.failed_week ? `The weekly report scheduled for ${history.failed_week} could not be completed.` : '';
        failure.hidden = !history.failed_week;
        const failRow = doc.getElementById('reports-weekly-failure-troubleshoot');
        if (failRow) failRow.hidden = !history.failed_week;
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
    stopPolling();
    syncScopeControls();
    void load(true);
  }, options);
  encBtn.addEventListener('click', () => { stopPolling(); mode = 'enclosure'; syncScopeControls(); void load(true); }, options);
  refBtn.addEventListener('click', () => { stopPolling(); mode = 'reference'; syncScopeControls(); void load(true); }, options);
  refSelect.addEventListener('change', () => { stopPolling(); void load(true); }, options);
  weeks.addEventListener('change', () => load(false), options);
  refresh.addEventListener('click', () => load(true), options);
  download.addEventListener('click', () => {
    if (ctx.state.reportsView.workspace !== workspaceKey(ctx)) { reset(); return; }
    if (shown && shown.scope.id === currentScopeId()) downloadReportFile(ctx, shown);
  }, options);
  options?.signal?.addEventListener('abort', reset, { once: true });
  const syncHeaderScope = () => { stopPolling(); mode = 'enclosure'; syncScopeControls(); if (panel.open) void load(true); };
  return { reset, syncHeaderScope, probeRunning, setBlocked: blocked => { panel.hidden = blocked; } };
}
