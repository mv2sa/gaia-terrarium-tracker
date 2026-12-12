"use strict";

const { buildMetricSeries, buildMetricSeriesAsync } = require("./sensor-report-series");
const { buildEnvironmentAnalysisOccurrences } = require("./environment-events");
const { buildEventResponseEvidence, buildEventResponseEvidenceAsync } = require("./sensor-report-event-response");
const {
  BASELINE_MS,
  BUNDLE_GAP_MS,
  RESPONSE_HORIZON_MS
} = require("./sensor-report-event-bundles");
const { resolveInstallationTimezone, civilDateStartInstant } = require("./trend-window");
const { baskingLabelSet } = require("./basking-probes");

function eventWindows(windows, asOfMs, activeProbesByWindow, allProbes) {
  return windows.filter(window => window.available !== false).map(window => {
    const tz = resolveInstallationTimezone(window.timezone);
    const effectiveStartMs = (window.is_clamped && window.effective_start_date)
      ? civilDateStartInstant(window.effective_start_date, tz)
      : window.start_ms;
    const windowObj = {
      id: window.id,
      start_ms: effectiveStartMs,
      end_ms: window.end_ms,
      evidence_end_ms: asOfMs
    };
    if (activeProbesByWindow && activeProbesByWindow[window.id] && Array.isArray(allProbes)) {
      const activeSet = new Set(activeProbesByWindow[window.id]);
      windowObj.probes = allProbes.filter(p => activeSet.has(p.series_id));
    }
    return windowObj;
  });
}

function eventAnalysisWindow(windows, asOfMs) {
  const startMs = Math.min(...windows.map(window => window.start_ms));
  return {
    start_ms: startMs - BASELINE_MS,
    end_ms: asOfMs + RESPONSE_HORIZON_MS,
    duration_ms: asOfMs + RESPONSE_HORIZON_MS - (startMs - BASELINE_MS),
    is_rolling: false
  };
}

function eventProbes(envelope, descriptors, analysisWindow, timezone) {
  return descriptors.map(descriptor => ({
    series_id: descriptor.series_id,
    name: descriptor.name || descriptor.recorded_label || descriptor.series_id,
    metrics: Object.fromEntries(["temp_c", "humidity_pct"].map(metric => [metric,
      buildMetricSeries({
        history: envelope,
        seriesId: descriptor.series_id,
        recordedLabel: descriptor.recorded_label,
        metric,
        window: analysisWindow,
        timezone
      })
    ]))
  }));
}

async function eventProbesAsync(envelope, descriptors, analysisWindow, timezone, yieldFn) {
  const probes = [];
  for (const descriptor of descriptors) {
    const tempSeries = await buildMetricSeriesAsync({
      history: envelope,
      seriesId: descriptor.series_id,
      recordedLabel: descriptor.recorded_label,
      metric: "temp_c",
      window: analysisWindow,
      timezone,
      yieldEventLoop: yieldFn
    });
    if (typeof yieldFn === 'function') await yieldFn();
    const humiditySeries = await buildMetricSeriesAsync({
      history: envelope,
      seriesId: descriptor.series_id,
      recordedLabel: descriptor.recorded_label,
      metric: "humidity_pct",
      window: analysisWindow,
      timezone,
      yieldEventLoop: yieldFn
    });
    if (typeof yieldFn === 'function') await yieldFn();
    probes.push({
      series_id: descriptor.series_id,
      name: descriptor.name || descriptor.recorded_label || descriptor.series_id,
      metrics: {
        temp_c: tempSeries,
        humidity_pct: humiditySeries
      }
    });
  }
  return probes;
}

function eventCadences(probes) {
  return new Map(probes.map(probe => {
    const temp = probe.metrics.temp_c.cadence;
    const humidity = probe.metrics.humidity_pct.cadence;
    const tempMs = temp.available ? temp.cadence_ms : null;
    const humidityMs = humidity.available ? humidity.cadence_ms : null;
    return [probe.series_id, {
      temp_c: tempMs,
      humidity_pct: humidityMs,
      dew_point_c: tempMs && humidityMs ? Math.max(tempMs, humidityMs) : null
    }];
  }));
}

function prepareEventResponseOccurrences({ baseline, terrarium, evidence, asOfMs, timezone, hardwareCardsEnabled = false }) {
  const windows = evidence?.windows?.map(item => item.window).filter(window =>
    Number.isFinite(window.start_ms) && Number.isFinite(window.end_ms)) || [];
  const unavailable = (scheduleStatus, warnings = []) => ({
    status: 'unavailable',
    result: { evidence: null, windows, scheduleStatus, warnings }
  });
  const useHardwareCards = hardwareCardsEnabled === true && Array.isArray(baseline?.hardware);
  if (!baseline || typeof baseline !== "object" || (!useHardwareCards && !baseline.schedules)) {
    return unavailable("no_saved_schedules");
  }
  const configured = useHardwareCards
    ? baseline.hardware.some(card => card && (card.mode === 'timer' || card.mode === 'timer_and_trigger') && Array.isArray(card.timers) && card.timers.length > 0)
    : [
      baseline.schedules.main_lights,
      baseline.schedules.uvb_lights?.timer,
      baseline.schedules.fogger,
      baseline.schedules.mist_king,
      baseline.schedules.ventilation?.timer
    ].some(entries => Array.isArray(entries) && entries.length);
  if (!configured) return unavailable("no_saved_schedules");
  if (!windows.length || !evidence.descriptors.length) {
    return unavailable("no_series_or_windows");
  }
  const analysisWindow = eventAnalysisWindow(windows, asOfMs);
  const occurrenceResult = buildEnvironmentAnalysisOccurrences(baseline, {
    start_ms: analysisWindow.start_ms - BUNDLE_GAP_MS,
    end_ms: asOfMs,
    timezone,
    terrarium: terrarium.id,
    hardwareCardsEnabled: useHardwareCards
  });
  if (!occurrenceResult.occurrences.length && occurrenceResult.warnings.length) {
    return {
      status: 'invalid_schedules',
      result: {
        evidence: null,
        windows,
        scheduleStatus: "invalid_saved_schedules",
        warnings: occurrenceResult.warnings
      }
    };
  }
  return { status: 'ready', windows, analysisWindow, occurrenceResult };
}

function scheduleChangesInWindow(baseline, windows, endMs) {
  const changeLog = Array.isArray(baseline?.enclosure_change_log) ? baseline.enclosure_change_log : [];
  const windowStartMs = Math.min(...windows.map(w => w.start_ms));
  return changeLog.filter(entry => {
    if (entry?.category !== 'schedule') return false;
    const t = Date.parse(entry.timestamp);
    return Number.isFinite(t) && t >= windowStartMs && t < endMs;
  });
}

function buildEventResponseResult({ windows, occurrenceResult, probes, baseline, asOfMs, activeProbesByWindow }) {
  const targets = baseline.environment_targets || {};

  return {
    evidence: buildEventResponseEvidence({
      occurrences: occurrenceResult.occurrences,
      windows: eventWindows(windows, asOfMs, activeProbesByWindow, probes),
      probes,
      evidence_end_ms: asOfMs,
      environment_targets: targets
    }),
    windows,
    scheduleStatus: occurrenceResult.warnings.length
      ? "partial_saved_schedules"
      : "ok",
    warnings: occurrenceResult.warnings,
    cadences: eventCadences(probes),
    targetAvailability: {
      lights_on: Number.isFinite(targets?.temperature_day?.min_c),
      lights_off: Number.isFinite(targets?.temperature_night?.max_c)
    },
    scheduleChanges: scheduleChangesInWindow(baseline, windows, asOfMs)
  };
}

function eventResponseContext({ baseline, terrarium, envelope, evidence, asOfMs, timezone, activeProbesByWindow, hardwareCardsEnabled = false }) {
  const prep = prepareEventResponseOccurrences({ baseline, terrarium, evidence, asOfMs, timezone, hardwareCardsEnabled });
  if (prep.status !== 'ready') return prep.result;
  const probes = eventProbes(envelope, evidence.descriptors, prep.analysisWindow, timezone);
  const baskingSet = baskingLabelSet(baseline?.baskingProbes, terrarium?.id);
  probes.forEach((probe, index) => { probe.is_basking = baskingSet.has(evidence.descriptors[index].recorded_label); });
  return buildEventResponseResult({
    windows: prep.windows,
    occurrenceResult: prep.occurrenceResult,
    probes,
    baseline,
    asOfMs,
    activeProbesByWindow
  });
}

function buildDiagnosticEventResponseContext(options) {
  try {
    return eventResponseContext(options);
  } catch (_) {
    return {
      evidence: null,
      windows: options.evidence?.windows?.map(item => item.window) || [],
      scheduleStatus: "event_response_unavailable",
      warnings: []
    };
  }
}

async function buildEventResponseResultAsync({ windows, occurrenceResult, probes, baseline, asOfMs, activeProbesByWindow, yieldFn }) {
  const targets = baseline.environment_targets || {};

  const evidence = await buildEventResponseEvidenceAsync({
    occurrences: occurrenceResult.occurrences,
    windows: eventWindows(windows, asOfMs, activeProbesByWindow, probes),
    probes,
    evidence_end_ms: asOfMs,
    environment_targets: targets
  }, yieldFn);
  if (typeof yieldFn === 'function') await yieldFn();

  return {
    evidence,
    windows,
    scheduleStatus: occurrenceResult.warnings.length
      ? "partial_saved_schedules"
      : "ok",
    warnings: occurrenceResult.warnings,
    cadences: eventCadences(probes),
    targetAvailability: {
      lights_on: Number.isFinite(targets?.temperature_day?.min_c),
      lights_off: Number.isFinite(targets?.temperature_night?.max_c)
    },
    scheduleChanges: scheduleChangesInWindow(baseline, windows, asOfMs)
  };
}

async function eventResponseContextAsync(options = {}) {
  const { baseline, terrarium, envelope, evidence, asOfMs, timezone, activeProbesByWindow, hardwareCardsEnabled = false, yieldEventLoop: yieldFn } = options;
  const prep = prepareEventResponseOccurrences({ baseline, terrarium, evidence, asOfMs, timezone, hardwareCardsEnabled });
  if (prep.status !== 'ready') return prep.result;
  if (typeof yieldFn === 'function') await yieldFn();
  const probes = await eventProbesAsync(envelope, evidence.descriptors, prep.analysisWindow, timezone, yieldFn);
  const baskingSet = baskingLabelSet(baseline?.baskingProbes, terrarium?.id);
  probes.forEach((probe, index) => { probe.is_basking = baskingSet.has(evidence.descriptors[index].recorded_label); });
  if (typeof yieldFn === 'function') await yieldFn();
  return buildEventResponseResultAsync({
    windows: prep.windows,
    occurrenceResult: prep.occurrenceResult,
    probes,
    baseline,
    asOfMs,
    activeProbesByWindow,
    yieldFn
  });
}

async function buildDiagnosticEventResponseContextAsync(options) {
  try {
    return await eventResponseContextAsync(options);
  } catch (_) {
    return {
      evidence: null,
      windows: options.evidence?.windows?.map(item => item.window) || [],
      scheduleStatus: "event_response_unavailable",
      warnings: []
    };
  }
}

module.exports = {
  buildDiagnosticEventResponseContext,
  buildDiagnosticEventResponseContextAsync
};
