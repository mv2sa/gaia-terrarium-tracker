import { escapeHtml as e } from '../../domain/html-escape.js';
import { humidityPeriod } from '../../domain/environment-targets.js';
import { formatEvidenceValue, SECTION_STATES } from './view-model.js';

function targetMetric(label, range, key, unit) {
  const temperature = key === 'temp_c';
  const values = ['min', 'max'].map(bound => range?.[`${bound}_${temperature ? 'c' : 'pct'}`] ?? range?.[bound]);
  const value = entry => Number.isFinite(entry) ? formatEvidenceValue(entry, 'value', `targets.${key}`, unit) : 'Not configured';
  return `<section class="reports-summary-metric"><h5>${label}</h5><dl class="reports-summary-values"><div><dt>Minimum</dt><dd>${e(value(values[0]))}</dd></div><div><dt>Maximum</dt><dd>${e(value(values[1]))}</dd></div></dl></section>`;
}

export function targetsSummary(report) {
  const section = report.sections.find(section => section.key === 'targets');
  const usable = ['included', 'partial', 'empty'].includes(section.state);
  const records = section.records.length ? section.records : [{}];
  const cards = usable ? records.map(targets => {
    const card = (title, temperature, humidity, basking = false) => `<article class="reports-probe-card reports-target-card" data-report-target="${title.toLowerCase()}"><h4>${title}</h4>${targetMetric('Air temperature', temperature, 'temp_c', report.temperature_unit)}${basking ? '' : targetMetric('Relative humidity', humidity, 'humidity_pct', report.temperature_unit)}</article>`;
    const basking = targets.temperature_basking;
    const configured = basking && ['min_c', 'max_c', 'min', 'max'].some(key => Number.isFinite(basking[key]));
    return card('Day', targets.temperature_day, humidityPeriod(targets, 'humidity_day'))
      + card('Night', targets.temperature_night, humidityPeriod(targets, 'humidity_night'))
      + (configured ? card('Basking', basking, null, true) : '');
  }).join('') : '';
  const state = usable && section.state !== 'partial' ? '' : `<p class="reports-section-state">${e(SECTION_STATES[section.state])}${section.reason ? ` · ${e(section.reason.replace(/_/g, ' '))}` : ''}</p>`;
  return `<section class="reports-summary-window reports-targets"><h3>Saved target ranges</h3>${state}<details class="reports-info"><summary>About saved targets</summary><p class="evidence-meta">Keeper-saved context, not welfare thresholds. Historical measurements are separate evidence. Day and night follow the saved lighting context. An optional basking temperature applies only to a configured basking zone, not every air probe.</p></details>${cards ? `<div class="reports-target-grid">${cards}</div>` : ''}</section>`;
}
