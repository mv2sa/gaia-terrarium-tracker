"use strict";

const { buildMetricSeries } = require("./sensor-report-series");
const { buildEnvironmentAnalysisOccurrences } = require("./environment-events");
const { buildEventResponseEvidence } = require("./sensor-report-event-response");
const {
  BASELINE_MS,
  BUNDLE_GAP_MS,
  RESPONSE_HORIZON_MS
} = require("./sensor-report-event-bundles");
const { resolveInstallationTimezone, civilDateStartInstant } = require("./trend-window");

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

function eventResponseContext({ baseline, terrarium, envelope, evidence, asOfMs, timezone, activeProbesByWindow }) {
  const windows = evidence?.windows?.map(item => item.window).filter(window =>
    Number.isFinite(window.start_ms) && Number.isFinite(window.end_ms)) || [];
  const unavailable = (scheduleStatus, warnings = []) => ({
    evidence: null,
    windows,
    scheduleStatus,
    warnings
  });
  if (!baseline || typeof baseline !== "object" || !baseline.schedules) {
    return unavailable("no_saved_schedules");
  }
  const schedules = baseline.schedules;
  const configured = [
    schedules.main_lights,
    schedules.uvb_lights?.timer,
    schedules.fogger,
    schedules.mist_king,
    schedules.ventilation?.timer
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
    terrarium: terrarium.id
  });
  if (!occurrenceResult.occurrences.length && occurrenceResult.warnings.length) {
    return {
      evidence: null,
      windows,
      scheduleStatus: "invalid_saved_schedules",
      warnings: occurrenceResult.warnings
    };
  }
  const probes = eventProbes(envelope, evidence.descriptors, analysisWindow, timezone);
  const targets = baseline.environment_targets || {};
  const changeLog = Array.isArray(baseline?.enclosure_change_log) ? baseline.enclosure_change_log : [];
  const windowStartMs = Math.min(...windows.map(w => w.start_ms));
  const scheduleChanges = changeLog.filter(entry => {
    if (entry.category !== 'schedule') return false;
    const t = Date.parse(entry.timestamp);
    return Number.isFinite(t) && t >= windowStartMs && t <= asOfMs;
  });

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
    scheduleChanges
  };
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

module.exports = { buildDiagnosticEventResponseContext };
