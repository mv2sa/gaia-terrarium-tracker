'use strict';
const {
  buildEventBundles,
  bundleBelongsToWindow
} = require('./sensor-report-event-bundles');
const {
  prepareProbe,
  analyzeBundleForProbe
} = require('./sensor-report-event-metrics');
const {
  aggregateEventResponses
} = require('./sensor-report-event-aggregation');

function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(String(left), 'utf8'), Buffer.from(String(right), 'utf8'));
}

function probesFromMetricSeries(options, window) {
  const source = window.metric_series || options.metric_series;
  if (Array.isArray(source)) return source;
  if (!source || typeof source !== 'object') return [];
  return Object.entries(source).map(([seriesId, value]) => ({
    series_id: seriesId,
    ...(value && typeof value === 'object' && value.metrics
      ? value
      : { metrics: value })
  }));
}

function probesForWindow(options, window) {
  if (Array.isArray(window.probes)) return window.probes;
  if (options.series_by_window && Array.isArray(options.series_by_window[window.id])) {
    return options.series_by_window[window.id];
  }
  if (Array.isArray(options.probes)) return options.probes;
  return probesFromMetricSeries(options, window);
}

function stableProbeId(probe) {
  for (const key of ['series_id', 'probe_id']) {
    if (typeof probe?.[key] === 'string' && probe[key].trim()) return probe[key].trim();
  }
  const error = new Error('Event response analysis requires a non-empty stable probe identity.');
  error.code = 'EVENT_RESPONSE_PROBE_ID_REQUIRED';
  throw error;
}

function prepareWindowProbes(options, window) {
  const seen = new Set();
  return probesForWindow(options, window)
    .map(probe => ({ ...probe, series_id: stableProbeId(probe) }))
    .sort((left, right) => compareUtf8(left.series_id, right.series_id))
    .map(probe => {
      if (seen.has(probe.series_id)) {
        const error = new Error(`Duplicate event-response probe identity: ${probe.series_id}`);
        error.code = 'EVENT_RESPONSE_DUPLICATE_PROBE_ID';
        throw error;
      }
      seen.add(probe.series_id);
      return prepareProbe(probe);
    });
}

function requestedEvidenceEnd(window, fallback) {
  if (Number.isFinite(window.evidence_end_ms)) return window.evidence_end_ms;
  if (Number.isFinite(fallback)) return fallback;
  return window.end_ms;
}

/**
 * Pure event-response API. Callers supply normalized occurrences plus existing
 * buildMetricSeries composites in `probes` (or `series_by_window[window.id]`).
 * This module never reads or reparses sensor history.
 */
function buildEventResponseEvidence(options = {}) {
  const bundles = buildEventBundles(options.occurrences);
  const windows = Array.isArray(options.windows) ? options.windows : [];
  return {
    contract_version: 'sensor-report-event-response-v1',
    windows: windows.map(window => {
      const selectedBundles = bundles.filter(bundle => bundleBelongsToWindow(bundle, window));
      const probes = prepareWindowProbes(options, window);
      const evidenceEndMs = requestedEvidenceEnd(window, options.evidence_end_ms);
      const observations = selectedBundles.flatMap(bundle => probes.map(probe => analyzeBundleForProbe({
        bundle,
        probe,
        evidenceEndMs,
        environmentTargets: options.environment_targets || options.environmentTargets || {}
      })));
      return {
        window: { id: window.id || null, start_ms: window.start_ms, end_ms: window.end_ms },
        scheduled_bundle_count: selectedBundles.length,
        bundles: selectedBundles,
        observations,
        signatures: aggregateEventResponses(observations)
      };
    })
  };
}

async function buildEventResponseEvidenceAsync(options = {}, yieldFn) {
  const bundles = buildEventBundles(options.occurrences);
  const windows = Array.isArray(options.windows) ? options.windows : [];
  const evaluatedWindows = [];
  for (const window of windows) {
    const selectedBundles = bundles.filter(bundle => bundleBelongsToWindow(bundle, window));
    const probes = prepareWindowProbes(options, window);
    const evidenceEndMs = requestedEvidenceEnd(window, options.evidence_end_ms);
    const observations = [];
    for (const bundle of selectedBundles) {
      for (const probe of probes) {
        observations.push(analyzeBundleForProbe({
          bundle,
          probe,
          evidenceEndMs,
          environmentTargets: options.environment_targets || options.environmentTargets || {}
        }));
      }
      if (typeof yieldFn === 'function') await yieldFn();
    }
    if (typeof yieldFn === 'function') await yieldFn();
    evaluatedWindows.push({
      window: { id: window.id || null, start_ms: window.start_ms, end_ms: window.end_ms },
      scheduled_bundle_count: selectedBundles.length,
      bundles: selectedBundles,
      observations,
      signatures: aggregateEventResponses(observations)
    });
  }
  return {
    contract_version: 'sensor-report-event-response-v1',
    windows: evaluatedWindows
  };
}

module.exports = {
  buildEventResponseEvidence,
  buildEventResponseEvidenceAsync
};
