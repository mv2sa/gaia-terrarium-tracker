import { escapeHtml as e } from '../../domain/html-escape.js';
import { factualTime, sourceLabel, probeStatusText } from '../evidence/media.js';
const exclusions = { missing_probe: 'Selected probe unavailable', reference: 'Room reference excluded', heater_active: 'Sensor heater active', reported_fault: 'Sensor reported a fault', metadata_unavailable: 'Probe context unavailable', stale: 'Reading is too old', timestamp_unavailable: 'Reading time unavailable', incompatible_unit: 'Different measurement unit', missing_reading: 'No reading recorded', out_of_range: 'Reading outside sensor limits', source_unavailable: 'Sensor source unavailable', ambiguous_probe: 'Probe identity is ambiguous' };

export function temperature(ctx, value) {
  return Number.isFinite(value) ? `${Math.round(Number(ctx.deps.convertTempC(value)))}${ctx.deps.temperatureUnitLabel()}` : 'Not recorded';
}
function probeMarkup(ctx, probe, timezone, liveBasis) {
  const basis = probe.live_basis || liveBasis;
  const statusMeta = basis
    ? probeStatusText(probe.observed_at, basis, timezone)
    : `${factualTime(probe.observed_at, probe.timestamp_basis, timezone)} · ${sourceLabel(probe.freshness)}`;
  return `<li class="overview-probe"><strong>${e(probe.label || probe.recorded_label || 'Unnamed probe')}</strong><span class="evidence-meta">${e(probe.purpose || 'Purpose not recorded')}</span><dl class="overview-readings"><div><dt>Temperature</dt><dd>${e(temperature(ctx, probe.temperature_c))}</dd></div><div><dt>Humidity</dt><dd>${Number.isFinite(probe.humidity_pct) ? `${e(String(Math.round(probe.humidity_pct)))}%` : 'Not recorded'}</dd></div></dl><p class="evidence-meta">${e(statusMeta)}</p></li>`;
}
function metricMarkup(ctx, mean, metric) {
  const data = mean?.[metric] || {};
  const label = metric === 'temperature' ? 'Temperature' : 'Humidity';
  const format = value => metric === 'temperature' ? temperature(ctx, value) : Number.isFinite(value) ? `${Math.round(value)}%` : 'Not recorded';
  const value = mean?.[metric === 'temperature' ? 'temperature_c' : 'humidity_pct'];
  return `<div class="overview-mean-metric"><dl class="overview-readings"><div><dt>${label} mean</dt><dd>${e(format(value))}</dd></div></dl><p class="evidence-meta">${e(sourceLabel(data.status || 'unavailable'))} · ${e(String(data.count ?? 0))} of ${e(String(data.expected ?? 0))} selected probes contributing</p><p class="evidence-meta">Range: ${e(format(data.min))} (${e(data.min_probe?.label || 'Probe unavailable')}) – ${e(format(data.max))} (${e(data.max_probe?.label || 'Probe unavailable')})</p></div>`;
}
export function sensorReadings(ctx, sensors, timezone) {
  const probes = Array.isArray(sensors.probes) ? sensors.probes : [];
  const selection = sensors.overview;
  const legacy = !Object.hasOwn(sensors, 'overview');
  const selected = legacy ? probes[0] : selection?.probe;
  const pair = selection?.selected_probe;
  const matched = selected && (!pair || selected.recorded_label === pair.label)
    && (legacy || !['missing', 'unavailable', 'not_configured'].includes(selection?.status));
  const mean = selection?.mode === 'mean';
  const liveBasis = sensors.live_basis;
  let primary;
  if (mean) {
    const meanStatus = liveBasis
      ? probeStatusText(sensors.observed_at, liveBasis, timezone)
      : sourceLabel(selection.status);
    primary = `<strong>Selected probe mean</strong><p class="evidence-meta">${e(meanStatus)}</p>${metricMarkup(ctx, selection.mean, 'temperature')}${metricMarkup(ctx, selection.mean, 'humidity')}`;
    const excluded = selection.mean?.excluded || [];
    if (excluded.length) primary += `<details class="photo-details"><summary>Excluded readings (${excluded.length})</summary><ul>${excluded.map(item => `<li class="evidence-meta">${e(item.label)} · ${e(item.metric)} · ${e(exclusions[item.reason] || 'Reading unavailable')}</li>`).join('')}</ul></details>`;
  } else primary = matched ? `<ul class="overview-probes">${probeMarkup(ctx, selected, timezone, liveBasis)}</ul>` : `<p class="evidence-missing">${pair ? `Selected probe ${e(pair.label)} unavailable.` : legacy ? 'No latest probe readings available.' : 'No selected probe reading available.'} ${e(sourceLabel(selection?.status || sensors.status))}. Historical data has not been substituted.</p>`;
  const others = legacy ? probes.slice(1) : probes;
  return primary + (others.length ? `<details class="overview-probe-disclosure"><summary>${legacy ? `${others.length} more named ${others.length === 1 ? 'probe' : 'probes'}` : `All probes (${others.length})`}</summary><ul class="overview-probes">${others.map(probe => probeMarkup(ctx, probe, timezone, liveBasis)).join('')}</ul></details>` : '');
}
