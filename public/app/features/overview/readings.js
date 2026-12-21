import { escapeAttr, escapeHtml as e } from '../../domain/html-escape.js';
import { factualTime, sourceLabel, probeStatusText } from '../evidence/media.js';
import { summaryShell } from './summary-markup.js';

export function temperature(ctx, value) {
  return Number.isFinite(value) ? `${Math.round(Number(ctx.deps.convertTempC(value)))}${ctx.deps.temperatureUnitLabel()}` : 'Not recorded';
}
function probeMarkup(ctx, probe, timezone, liveBasis) {
  const reported = probe.live_basis || liveBasis;
  const measured = Number.isFinite(probe.temperature_c) || Number.isFinite(probe.humidity_pct);
  const recent = measured && probe.freshness === 'fresh' && Number.isFinite(Date.parse(probe.observed_at));
  const basis = reported && !recent ? 'offline' : reported;
  const statusMeta = basis
    ? probeStatusText(measured ? probe.observed_at : null, basis, timezone)
    : `${factualTime(probe.observed_at, probe.timestamp_basis, timezone)} · ${sourceLabel(probe.freshness)}`;
  const retained = basis === 'live' || basis === 'cycling'
    ? ` data-previous-reading="${escapeAttr(probeStatusText(probe.observed_at, 'logged', timezone))}"` : '';
  return `<li class="overview-probe"><strong>${e(probe.label || probe.recorded_label || 'Unnamed probe')}</strong><span class="evidence-meta">${e(probe.purpose || 'Purpose not recorded')}</span><dl class="overview-readings"><div><dt>Temperature</dt><dd>${e(temperature(ctx, probe.temperature_c))}</dd></div><div><dt>Humidity</dt><dd>${Number.isFinite(probe.humidity_pct) ? `${e(String(Math.round(probe.humidity_pct)))}%` : 'Not recorded'}</dd></div></dl><p class="evidence-meta"${retained}>${e(statusMeta)}</p></li>`;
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
    primary = summaryShell(selection, sensors, timezone);
  } else if (matched) {
    primary = `<ul class="overview-probes">${probeMarkup(ctx, selected, timezone, liveBasis)}</ul>`;
  } else if (legacy) {
    primary = `<p class="evidence-missing">No latest probe readings available. ${e(sourceLabel(sensors.status))}. Historical data has not been substituted.</p>`;
  } else {
    const label = pair?.label ? `Selected probe ${e(pair.label)}` : 'Selected reading';
    primary = `<p class="evidence-missing">${label} unavailable. No historical reading shown.</p>`;
  }
  const others = legacy ? probes.slice(1) : probes;
  return primary + (others.length ? `<details class="overview-probe-disclosure" data-overview-detail="all-probes"><summary>${legacy ? `${others.length} more named ${others.length === 1 ? 'probe' : 'probes'}` : `All probes (${others.length})`}</summary><ul class="overview-probes">${others.map(probe => probeMarkup(ctx, probe, timezone, liveBasis)).join('')}</ul></details>` : '');
}
