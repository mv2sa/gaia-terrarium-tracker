"use strict";
const {
  escapeMarkdownText,
  adaptLatestToV2,
} = require("./sensor-series-adapters");
const {
  resolveReportWindows,
  analyzeSensorTelemetryEvidence,
  PROBE_SAFETY_DISCLOSURE,
  RETROSPECTIVE_SCHEDULE_DISCLOSURE,
  formatExclusionAndGapMarkdown,
  sanitizeMarkdownInline,
  normalizeSourceExclusionProvenance,
  compareUtf8
} = require("./sensor-report-telemetry");
const { civilDate, listIntersectingCivilDates } = require("./trend-window");
const {
  buildDiagnosticEventResponseContext
} = require("./diagnostic-telemetry-event-response");
const { renderEventResponseMarkdown } = require("./sensor-report-event-markdown");
const {
  fmtNumber,
  fmtDuration,
  coverageTable,
  dayNightTable,
  bandTable,
  warmOpportunityTable,
  dailyHumidityConsistencyTable,
  dailyAirTemperatureConsistencyTable,
  crossProbeSpreadTable,
  humidityTable,
  profileTable
} = require("./diagnostic-telemetry-tables");
const TELEMETRY_TIMEFRAMES = Object.freeze([3, 7, 14, 30, 90, 365]);
const TELEMETRY_DEFAULT_TIMEFRAME = 30;
// Every other Pi caller passes an explicit deadline. Without one a stalled sensor hub (or a
// flaky Tailscale path) holds the Data Report request open indefinitely, which in turn pins the
// client's beforeunload guard and progress poll forever. Both callers below already treat a
// failed Pi read as "unavailable telemetry", so a timeout degrades instead of hanging.
const REPORT_PI_TIMEOUT_MS = 15_000;

function jsonSafeTelemetryValue(value, ancestors = new WeakSet()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Map) {
    if (ancestors.has(value)) return {};
    ancestors.add(value);
    const result = Object.fromEntries([...value.entries()].map(([key, item]) => [String(key), jsonSafeTelemetryValue(item, ancestors)]));
    ancestors.delete(value);
    return result;
  }
  if (value instanceof Set) {
    if (ancestors.has(value)) return [];
    ancestors.add(value);
    const result = [...value.values()].map(item => jsonSafeTelemetryValue(item, ancestors));
    ancestors.delete(value);
    return result;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return [];
    ancestors.add(value);
    const result = value.map(item => jsonSafeTelemetryValue(item, ancestors));
    ancestors.delete(value);
    return result;
  }
  if (!value || typeof value !== 'object') return undefined;
  if (ancestors.has(value)) return {};
  ancestors.add(value);
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    const safeItem = jsonSafeTelemetryValue(item, ancestors);
    if (safeItem !== undefined) result[key] = safeItem;
  }
  ancestors.delete(value);
  return result;
}

const SAFE_HISTORY_DIAGNOSTIC_CODES = new Set([
  "LIVE_PI_UNAVAILABLE",
  "NO_ROWS",
  "NO_SENSOR_HISTORY",
  "NO_SENSORS",
  "PARTIAL_CACHE",
  "REFERENCE_ZONE",
  "TIMESTAMP_PARSE_FAILURE"
]);
function validateTelemetryTimeframe(value, allowCustom = false) {
  const n = Math.floor(Number(value));
  if (TELEMETRY_TIMEFRAMES.includes(n)) return n;
  if (allowCustom && Number.isFinite(n) && n >= 1 && n <= 366) return n;
  return TELEMETRY_DEFAULT_TIMEFRAME;
}
function createDiagnosticTelemetryReport(deps) {
  const {
    sensorsService,
    piClient,
    logicalSeriesResolver,
    isReferenceZone,
    getRegistryTerrariums,
    referenceZoneId,
    getSensorTerrariumParam,
    dateFactory,
  } = deps;
  function telemetryTimezone() {
    try {
      return sensorsService?.trendWindowResolver?.getTimezone?.() || "Etc/UTC";
    } catch (_) {
      return "Etc/UTC";
    }
  }
  function telemetryInstant(asOf) {
    if (asOf !== undefined && asOf !== null && asOf !== "") {
      const ms = typeof asOf === "number" ? asOf : Date.parse(asOf);
      if (Number.isFinite(ms)) return ms;
    }
    const now = dateFactory();
    const ms = now instanceof Date ? now.getTime() : Date.parse(now);
    return Number.isFinite(ms) ? ms : Date.now();
  }
  function sensorCode(error) {
    const code = error && typeof error.code === "string" ? error.code : "";
    return /^SENSOR_[A-Z0-9_]+$/.test(code)
      ? code
      : "SENSOR_HISTORY_UNAVAILABLE";
  }
  function safeDiagnosticCodes(diagnostics) {
    return diagnostics.map(diagnostic => {
      const code = diagnostic && typeof diagnostic.code === "string" ? diagnostic.code : "";
      return SAFE_HISTORY_DIAGNOSTIC_CODES.has(code) ? code : sensorCode(diagnostic);
    });
  }
  function loadWindow({ startMs, endMs, timezone, rangeDays }) {
    const startAt = new Date(startMs).toISOString();
    const endAt = new Date(endMs).toISOString();
    return {
      id: `telemetry-evidence-load:${rangeDays}d:${startAt}:${endAt}:${timezone}`,
      mode: "evidence_load",
      range: `${rangeDays}d`,
      range_days: rangeDays,
      is_rolling: false,
      start_at: startAt,
      end_at: endAt,
      start_ms: startMs,
      end_ms: endMs,
      duration_ms: endMs - startMs,
      anchor_at: endAt,
      timezone,
      selected_date: civilDate(endMs, timezone),
      civil_start_date: civilDate(startMs, timezone),
      civil_end_date: civilDate(endMs - 1, timezone),
      intersecting_dates: listIntersectingCivilDates(startMs, endMs, timezone),
    };
  }
  function latestRows(latest) {
    if (!latest || !Array.isArray(latest.probe_series)) return [];
    const readings =
      latest.readings && typeof latest.readings === "object"
        ? latest.readings
        : {};
    return latest.probe_series.map((descriptor) => ({
      descriptor,
      reading: readings[descriptor.series_id] || {},
    }));
  }
  async function latestEvidence(terrarium) {
    try {
      if (sensorsService && typeof sensorsService.fetchLatest === "function") {
        const rawLatest = await sensorsService.fetchLatest(terrarium, { format: "v2", noCache: true });
        return {
          latest: rawLatest?.contract_version === "sensor-telemetry-v2"
            ? rawLatest
            : adaptLatestToV2(rawLatest, {
              terrariumId: terrarium.id,
              logicalSeriesResolver,
              allowLegacy: !logicalSeriesResolver,
            }),
          error: false,
        };
      }
      const raw = await piClient.getJson(
        `/api/sensors/latest?terrarium=${encodeURIComponent(getSensorTerrariumParam(terrarium))}`,
        { timeoutMs: REPORT_PI_TIMEOUT_MS },
      );
      return {
        latest: adaptLatestToV2(raw, {
          terrariumId: terrarium.id,
          logicalSeriesResolver,
          allowLegacy: !logicalSeriesResolver,
        }),
        error: false,
      };
    } catch (_) {
      return { latest: null, error: true };
    }
  }
  async function historyEvidence({
    terrarium,
    tPaths,
    timeframe,
    timezone,
    asOfMs,
    asOfIso,
    onProgress,
  }) {
    if (
      !sensorsService ||
      typeof sensorsService.loadSensorHistoryWindow !== "function"
    ) {
      return {
        envelope: null,
        source: null,
        diagnostics: [],
        errorCode: "SENSOR_HISTORY_UNAVAILABLE",
      };
    }
    let selectedStartMs = asOfMs - timeframe * 86400000;
    try {
      const windows = resolveReportWindows({
        asOf: asOfMs,
        selectedDays: timeframe,
        timezone,
        terrariumHistory: null,
      });
      const selected = windows.find((window) =>
        window.id.startsWith("selected_"),
      );
      selectedStartMs = selected.start_ms;
    } catch (_) {}
    try {
      const result = await sensorsService.loadSensorHistoryWindow({
        query: { as_of: asOfIso },
        window: loadWindow({
          startMs: selectedStartMs - 86400000,
          endMs: asOfMs,
          timezone,
          rangeDays: timeframe,
        }),
        tPaths: tPaths && tPaths.terrarium ? tPaths : { terrarium },
        referenceZoneId,
        isReferenceZone,
        includeEndBoundary: true,
        onProgress
      });
      return {
        envelope: result.terrariumHistory || null,
        source: result.source || null,
        diagnostics: Array.isArray(result.diagnostics)
          ? result.diagnostics
          : [],
        errorCode: null,
      };
    } catch (error) {
      return {
        envelope: null,
        source: null,
        diagnostics: [],
        errorCode: sensorCode(error),
      };
    }
  }
  function meanProbeValue(probes, key) {
    const values = Object.values(probes)
      .map((probe) => probe && probe[key])
      .filter((value) => value != null && Number.isFinite(Number(value)))
      .map(Number);
    return values.length
      ? values.reduce((sum, value) => sum + value, 0) / values.length
      : null;
  }
  async function roomReferenceEvidence(latest) {
    if (
      typeof getRegistryTerrariums !== "function" ||
      !getRegistryTerrariums().some((terrarium) => isReferenceZone(terrarium))
    )
      return null;
    try {
      const ambient = await piClient.getJson(
        `/api/sensors/latest?terrarium=${encodeURIComponent(referenceZoneId)}`,
        { timeoutMs: REPORT_PI_TIMEOUT_MS },
      );
      const probes = ambient && ambient.probes ? ambient.probes : {};
      const labels = Object.keys(probes);
      if (!labels.length) return null;
      const enclosure = {};
      for (const entry of latestRows(latest))
        enclosure[entry.descriptor.series_id] = entry.reading;
      return {
        room: probes[labels[0]] || {},
        enclMean: meanProbeValue(enclosure, "temp_c"),
        roomMean: meanProbeValue(probes, "temp_c"),
        enclRhMean: meanProbeValue(enclosure, "humidity_pct"),
        roomRhMean: meanProbeValue(probes, "humidity_pct"),
      };
    } catch (_) {
      return null;
    }
  }
  function isProbeActiveInWindow(series, window) {
    const tempCount = series.metrics.temp_c.sample_stats.count;
    const rhCount = series.metrics.humidity_pct.sample_stats.count;
    const maxCount = Math.max(tempCount, rhCount);
    if (maxCount < 20) return false;

    const windowDurationMs = window.end_ms - window.start_ms;
    const fourteenDaysMs = 14 * 86400000;
    if (windowDurationMs <= fourteenDaysMs) {
      return true;
    }

    const tempCov = Number(series.metrics.temp_c.duration.coverage_pct || 0);
    const rhCov = Number(series.metrics.humidity_pct.duration.coverage_pct || 0);
    const maxCov = Math.max(tempCov, rhCov);

    const lastSampleMs = Math.max(
      series.metrics.temp_c.last_sample.ts_ms,
      series.metrics.humidity_pct.last_sample.ts_ms
    );
    const hasRecentReading = lastSampleMs > 0 && (window.end_ms - lastSampleMs) <= fourteenDaysMs;

    return hasRecentReading ? maxCov >= 2.0 : maxCov >= 20.0;
  }
  function partitionWindowProbes(seriesList, window) {
    if (!Array.isArray(seriesList) || seriesList.length === 0) {
      return { primary: [], archived: [] };
    }
    const maxSamples = Math.max(...seriesList.map(s =>
      Math.max(s.metrics.temp_c.sample_stats.count, s.metrics.humidity_pct.sample_stats.count)
    ));
    if (maxSamples < 10) {
      return { primary: seriesList, archived: [] };
    }
    const active = seriesList.filter(s => isProbeActiveInWindow(s, window));
    if (active.length > 0 && active.length < seriesList.length) {
      return {
        primary: active,
        archived: seriesList.filter(s => !isProbeActiveInWindow(s, window))
      };
    }
    return { primary: seriesList, archived: [] };
  }
  function windowSection(windowEvidence, tempUnit) {
    const window = windowEvidence.window;
    const { primary: primarySeries, archived: archivedSeries } = partitionWindowProbes(windowEvidence.series, window);
    const activeEvidence = archivedSeries.length > 0 ? { ...windowEvidence, series: primarySeries } : windowEvidence;
    let md = `### ${window.label}\n\n`;
    md += `- Window: ${window.start_at || "unavailable"} to ${window.end_at || "unavailable"}`;
    if (window.anchor_at) md += `; anchor ${window.anchor_at}`;
    if (Number.isFinite(window.duration_hours)) md += `; elapsed ${window.duration_hours}h`;
    if (!window.is_rolling && window.range_days) {
      const sDate = window.start_date;
      const eDate = window.end_date;
      const finalDateStatus = window.final_date_partial ? ', final date partial through report instant' : '';
      md += ` (${window.range_days} local dates: ${sDate} to ${eDate}${finalDateStatus})`;
    }
    md += `\n`;
    md += windowEvidence.schedule.available
      ? `- Schedule: lights-on (day) ${windowEvidence.schedule.photoperiod_hours}h / lights-off (night) ${windowEvidence.schedule.night_hours}h. ${RETROSPECTIVE_SCHEDULE_DISCLOSURE}\n\n`
      : `- Schedule: unavailable (${windowEvidence.schedule.reason})\n\n`;
    md += `#### Coverage\n\n${coverageTable(activeEvidence, tempUnit)}\n${formatExclusionAndGapMarkdown(activeEvidence)}`;
    md += `#### Lights-on / lights-off\n\n${dayNightTable(activeEvidence, tempUnit)}\n`;
    md += `#### Air temperature bands\n\n${bandTable(activeEvidence, tempUnit)}\n`;
    if (window.mode === 'selected_period') {
      const warmTitle = tempUnit === 'f' ? 'Warm opportunity (>=75°F lights-on)' : 'Warm opportunity (>=24°C lights-on)';
      md += `#### ${warmTitle}\n\n${warmOpportunityTable(activeEvidence, tempUnit)}\n`;
      md += `#### Daily lights-on humidity consistency\n\n${dailyHumidityConsistencyTable(activeEvidence)}\n`;
      md += `#### Daily air-temperature consistency\n\n${dailyAirTemperatureConsistencyTable(activeEvidence, tempUnit)}\n`;
      md += `#### Cross-probe air-temperature spread\n\n${crossProbeSpreadTable(activeEvidence, tempUnit)}\n`;
      md += `> Consistency medians and ranges use complete local dates. A partial date, when present, remains included in period-wide evidence but is excluded from these summaries.\n\n`;
    }
    md += `#### Lights-on humidity\n\n${humidityTable(activeEvidence)}\n`;
    if (window.eligible_profile) {
      const profileTempTitle = tempUnit === 'f' ? '#### Local hourly profile — Temp °F\n\n' : '#### Local hourly profile — Temp °C\n\n';
      md += `${profileTempTitle}${profileTable(activeEvidence, "temp_c", tempUnit)}\n`;
      md += `#### Local hourly profile — RH %\n\n${profileTable(activeEvidence, "humidity_pct", tempUnit)}\n`;
    }
    if (archivedSeries.length > 0) {
      md += `<details>\n<summary>Archived / Decommissioned Probes (${archivedSeries.length})</summary>\n\n`;
      md += `> The following probes recorded negligible data (<2.0% coverage or no readings in the last 14 days) during this window and are excluded from primary summaries:\n\n`;
      md += `${coverageTable({ ...windowEvidence, series: archivedSeries }, tempUnit)}\n`;
      md += `</details>\n\n`;
    }
    return md;
  }
  function inventorySection(descriptors) {
    let md = `### Probe inventory\n\n`;
    if (!descriptors.length)
      return md + `- *No historical sensor series available.*\n\n`;
    md += `| Name | Purpose / microclimate context |\n|---|---|\n`;
    for (const descriptor of descriptors) {
      const name = descriptor.name || descriptor.recorded_label || descriptor.series_id;
      const purpose = descriptor.purpose ? escapeMarkdownText(descriptor.purpose) : "Unavailable";
      md += `| ${escapeMarkdownText(name)} | ${purpose} |\n`;
    }
    return md + `\n`;
  }
  function latestSection(latest, roomReference, asOfIso, tempUnit) {
    let md = `### Latest readings\n\n`;
    const entries = latestRows(latest);
    const isF = tempUnit === 'f';
    const unitLabel = isF ? '°F' : '°C';
    const cvt = c => (isF ? (Number(c) * 9 / 5) + 32 : Number(c));
    const cvtDelta = c => (isF ? Number(c) * 9 / 5 : Number(c));

    if (latest?.timestamp) {
      const ageMs = Date.parse(asOfIso) - Date.parse(latest.timestamp);
      const age = Number.isFinite(ageMs) && ageMs >= 0 ? ` (${fmtDuration(ageMs)} before report instant)` : '';
      md += `- Captured: ${escapeMarkdownText(latest.timestamp)}${age}\n`;
    }
    if (latest?.heater_active) {
      md += `- *Latest readings withheld because the sensor heater was active; historical ambient evidence remains below.*\n\n`;
    } else if (!entries.length) {
      md += `- *Latest readings unavailable — no live telemetry.*\n\n`;
    } else {
      for (const { descriptor, reading } of entries) {
        const temperature =
          reading.temp_c != null && Number.isFinite(Number(reading.temp_c))
            ? `${fmtNumber(cvt(reading.temp_c))} ${unitLabel}`
            : "n/a";
        const humidity =
          reading.humidity_pct != null &&
          Number.isFinite(Number(reading.humidity_pct))
            ? `${fmtNumber(Number(reading.humidity_pct))}% RH`
            : "n/a";
        md +=
          `- **${escapeMarkdownText(descriptor.name || descriptor.recorded_label)}**` +
          `${descriptor.purpose ? ` (Purpose: ${escapeMarkdownText(descriptor.purpose)})` : ""} — ` +
          `${temperature}, ${humidity}\n`;
      }
      md += `\n`;
    }
    const computed = latest?.computed || {};
    if (!latest?.heater_active && (computed.vertical_temp_gradient_c != null || computed.humidity_spread_pct != null)) {
      md += `- Cross-probe air-temperature spread: ${computed.vertical_temp_gradient_c != null ? `${fmtNumber(cvtDelta(computed.vertical_temp_gradient_c))} ${unitLabel}` : "n/a"}; ` +
        `humidity spread: ${computed.humidity_spread_pct != null ? `${fmtNumber(Number(computed.humidity_spread_pct))}%` : "n/a"}\n\n`;
    }
    if (!roomReference) return md;
    const room = roomReference.room;
    const temperature =
      room.temp_c != null && Number.isFinite(Number(room.temp_c))
        ? `${fmtNumber(cvt(room.temp_c))} ${unitLabel}`
        : "n/a";
    const humidity =
      room.humidity_pct != null && Number.isFinite(Number(room.humidity_pct))
        ? `${fmtNumber(Number(room.humidity_pct))}% RH`
        : "n/a";
    md += `**Room reference (ambient):** ${temperature}, ${humidity}`;
    if (roomReference.enclMean != null && roomReference.roomMean != null) {
      md += ` — enclosure averages ${fmtNumber(cvtDelta(roomReference.enclMean - roomReference.roomMean))} ${unitLabel} vs room.`;
    }
    if (roomReference.enclRhMean != null && roomReference.roomRhMean != null) {
      md += ` RH delta ${fmtNumber(roomReference.enclRhMean - roomReference.roomRhMean)}%.`;
    }
    return md + `\n\n`;
  }

  function renderTelemetryEvidenceMarkdown(context) {
    let md =
      `## 🔌 Sensor Data Evidence Report\n\n` +
      `**Report instant:** ${context.asOfIso}\n**Timezone:** ${context.timezone}\n` +
      `**Selected period:** ${context.timeframe} local dates through the report instant\n` +
      `**History source:** ${context.history.source || "unavailable"}\n` +
      `**History status:** ${context.historyStatus}\n**Latest status:** ${context.latestStatus}\n`;
    if (context.diagnostics.length) {
      md += `**Diagnostics:** ${safeDiagnosticCodes(context.diagnostics).join(", ")}\n`;
    }
    const rawSourceExclusions = context.evidence?.source_exclusion_provenance ||
      context.history?.envelope?.source_exclusion_provenance || [];
    const sourceExclusions = normalizeSourceExclusionProvenance(rawSourceExclusions);
    const reportLevelExclusions = sourceExclusions.filter(e => e.scope?.type === 'report' && Number.isSafeInteger(e.count) && e.count > 0);
    if (reportLevelExclusions.length > 0) {
      const grouped = new Map();
      for (const entry of reportLevelExclusions) {
        const key = `${entry.reason}::${entry.source_stage}`;
        if (!grouped.has(key)) {
          grouped.set(key, { reason: entry.reason, source_stage: entry.source_stage, count: 0 });
        }
        grouped.get(key).count += entry.count;
      }
      const sortedGroups = Array.from(grouped.values()).sort(
        (a, b) => compareUtf8(a.reason, b.reason) || compareUtf8(a.source_stage, b.source_stage)
      );
      for (const item of sortedGroups) {
        const stage = sanitizeMarkdownInline(item.source_stage);
        const reason = sanitizeMarkdownInline(item.reason);
        if (item.reason === 'unparseable_time') {
          md += `**Source exclusions (load level):** ${item.count} row(s) with unparseable timestamps excluded before window analysis (${stage}).\n`;
        } else {
          md += `**Source exclusions (load level):** ${item.count} reading(s) excluded at ${stage} (reason: ${reason}).\n`;
        }
      }
    }
    const clampedWindow = context.evidence?.windows?.map(w => w.window)?.find(w => w.is_clamped);
    if (clampedWindow) {
      md += `> ℹ️ **Note on Data Window:** Requested window is ${clampedWindow.range_days} days, but data recording began on **${clampedWindow.effective_start_date}**.\n` +
        `> Effective coverage span is **${clampedWindow.effective_days} days** (${clampedWindow.effective_start_date} – ${clampedWindow.end_date}). Aggregate calculations are clamped to this active window.\n\n`;
    }
    md += `> Note: Duplicate or non-finite readings collapsed upstream before ingestion cannot be quantified when source provenance does not supply them.\n\n`;
    md += `> ${PROBE_SAFETY_DISCLOSURE}\n\n`;
    const usedSchedule = context.evidence?.windows?.some(window => window.schedule?.available);
    if (!usedSchedule) {
      md += `> Lights-on/lights-off and lights-on humidity analysis is unavailable because no usable current lighting schedule was found.\n\n`;
    }
    md += inventorySection(context.descriptors);
    const tempUnit = context.temperatureUnit === 'f' ? 'f' : 'c';
    md += latestSection(context.latest, context.roomReference, context.asOfIso, tempUnit);
    if (
      !context.evidence ||
      !context.evidence.descriptors ||
      !context.evidence.descriptors.length
    ) {
      md +=
        `### Historical evidence\n\n` +
        (context.history.errorCode
          ? `- *History unavailable — ${context.history.errorCode}.*\n\n`
          : `- *No historical sensor series in the selected period.*\n\n`);
      return md + renderEventResponseMarkdown({ ...context.eventResponse, scheduleChanges: context.eventResponse?.scheduleChanges || [] });
    }
    for (const windowEvidence of context.evidence.windows)
      md += windowSection(windowEvidence, tempUnit);
    md += renderEventResponseMarkdown({ ...context.eventResponse, scheduleChanges: context.eventResponse?.scheduleChanges || [] });
    return md;
  }
  function extractActiveProbesByWindow(evidence) {
    const activeProbesByWindow = {};
    if (evidence?.windows) {
      for (const winEv of evidence.windows) {
        const { primary } = partitionWindowProbes(winEv.series, winEv.window);
        activeProbesByWindow[winEv.window.id] = primary.map(s => s.series_id);
      }
    }
    return activeProbesByWindow;
  }

  function createTelemetryProgressTracker(setProgress) {
    if (!setProgress) return null;
    return ({ rowCount, currentTimestamp, startISO, endISO }) => {
      const startMs = Date.parse(startISO);
      const endMs = Date.parse(endISO);
      const curMs = currentTimestamp ? Date.parse(currentTimestamp) : NaN;
      const ratio = (Number.isFinite(startMs) && Number.isFinite(endMs) && Number.isFinite(curMs) && endMs > startMs)
        ? Math.max(0, Math.min(1, (curMs - startMs) / (endMs - startMs)))
        : 0;
      let step = 1;
      if (ratio >= 0.75) step = 4;
      else if (ratio >= 0.5) step = 3;
      else if (ratio >= 0.25) step = 2;

      const pct = Math.min(89, Math.round(5 + ratio * 84));
      const countMsg = rowCount > 0 ? ` (${rowCount.toLocaleString()} readings loaded…)` : '…';
      setProgress(step, `Querying historical sensor telemetry${countMsg}`, pct, 5);
    };
  }

  function resolveTelemetryStatuses(history, latest, latestError) {
    const diagnostics = history.errorCode ? [{ code: history.errorCode }] : history.diagnostics;
    const historyStatus = history.errorCode ? "unavailable" : history.envelope?.rows?.length ? "ok" : "no_rows";
    const latestStatus = latestError ? "unavailable" : latestRows(latest).length ? "ok" : "no_probes";
    return { diagnostics, historyStatus, latestStatus };
  }

  function summarizeEvidence(context) {
    const isFahrenheit = context.temperatureUnit === 'f';
    const windows = (context.evidence?.windows || []).map(windowEvidence => ({
      window: windowEvidence.window,
      schedule: windowEvidence.schedule,
      probes: windowEvidence.series.map(series => ({
        series_id: series.series_id,
        name: series.name,
        purpose: series.purpose,
        recorded_label: series.recorded_label,
        metrics: Object.fromEntries(Object.entries(series.metrics).map(([metric, metricEvidence]) => [metric, {
          sample_count: metricEvidence.sample_stats.count,
          sample_stats: metricEvidence.sample_stats,
          cadence: metricEvidence.cadence,
          duration: metricEvidence.duration,
          latest: metricEvidence.last_sample,
          first: metricEvidence.first_sample
        }]))
      }))
    }));
    return {
      as_of: context.asOfIso,
      timezone: context.timezone,
      selected_days: context.timeframe,
      temperature_unit: isFahrenheit ? 'f' : 'c',
      history_status: context.historyStatus,
      latest_status: context.latestStatus,
      probe_count: context.descriptors.length,
      windows: jsonSafeTelemetryValue(windows)
    };
  }
  function telemetryDetails(context) {
    const latestReadings = latestRows(context.latest).map(({ descriptor, reading }) => ({
      series_id: descriptor.series_id,
      name: descriptor.name || descriptor.recorded_label || descriptor.series_id,
      purpose: descriptor.purpose ?? null,
      recorded_label: descriptor.recorded_label,
      metadata_status: descriptor.metadata_status || 'unavailable',
      temp_c: reading.temp_c ?? null,
      humidity_pct: reading.humidity_pct ?? null
    }));
    return jsonSafeTelemetryValue({
      history: {
        source: context.history.source || null,
        status: context.historyStatus,
        error_code: context.history.errorCode || null,
        diagnostics: safeDiagnosticCodes(context.diagnostics)
      },
      latest: {
        status: context.latestStatus,
        captured_at: context.latest?.timestamp || null,
        heater_active: context.latest?.heater_active === true,
        readings: latestReadings
      },
      room_reference: context.roomReference ? {
        room: context.roomReference.room,
        enclosure_mean_temp_c: context.roomReference.enclMean,
        room_mean_temp_c: context.roomReference.roomMean,
        enclosure_mean_humidity_pct: context.roomReference.enclRhMean,
        room_mean_humidity_pct: context.roomReference.roomRhMean
      } : null,
      descriptors: context.descriptors,
      evidence: context.evidence,
      event_response: context.eventResponse,
      source_exclusion_provenance: context.evidence?.source_exclusion_provenance || context.history.envelope?.source_exclusion_provenance || []
    });
  }

  async function buildSensorTelemetryReport(terrarium, options = {}) {
    const allowCustom = Boolean(options.customRange || options.period?.startDate);
    const timeframe = validateTelemetryTimeframe(options.timeframe, allowCustom);
    const tPaths = options.tPaths || { terrarium };
    const baseline = options.baseline || null;
    const heading = `## 🔌 Sensor Data Evidence Report\n\n`;
    if (!terrarium || terrarium.has_sensors === false) {
      return { summary: { history_status: 'not_applicable', latest_status: 'not_applicable', probe_count: 0, windows: [] }, details: { history: { status: 'not_applicable' }, latest: { status: 'not_applicable', readings: [] }, descriptors: [], evidence: null, event_response: null }, markdown: heading + `- *Sensors are not enabled for this enclosure.*\n\n` };
    }
    if (!options.allowReference && typeof isReferenceZone === "function" && isReferenceZone(terrarium)) {
      return { summary: { history_status: 'not_applicable', latest_status: 'not_applicable', probe_count: 0, windows: [] }, details: { history: { status: 'not_applicable' }, latest: { status: 'not_applicable', readings: [] }, descriptors: [], evidence: null, event_response: null }, markdown: heading + `- *This is a room-reference zone (ambient only).*\n\n` };
    }
    const setProgress = typeof options.setProgress === 'function' ? options.setProgress : null;
    const yieldEventLoop = typeof options.yieldEventLoop === 'function'
      ? options.yieldEventLoop
      : () => new Promise(resolve => setImmediate(resolve));
    const timezone = telemetryTimezone();
    const asOfMs = telemetryInstant(options.asOf);
    const asOfIso = new Date(asOfMs).toISOString();

    const onQueryProgress = createTelemetryProgressTracker(setProgress);

    if (setProgress) {
      setProgress(1, 'Querying historical sensor telemetry from authority database…', 5);
      await yieldEventLoop();
    }
    const { latest, error: latestError } = await latestEvidence(terrarium);
    const history = await historyEvidence({
      terrarium,
      tPaths,
      timeframe,
      timezone,
      asOfMs,
      asOfIso,
      onProgress: onQueryProgress
    });
    let evidence = null;
    if (!history.errorCode) {
      try {
        if (setProgress) {
          setProgress(5, 'Compiling telemetry evidence and formatting final Data Report…', 90);
          await yieldEventLoop();
        }
        const envelope = history.envelope || {
          contract_version: "sensor-telemetry-v2",
          probe_series: [],
          rows: [],
        };
        history.envelope = envelope;
        const windows = resolveReportWindows({
          asOf: asOfMs,
          selectedDays: timeframe,
          timezone,
          terrariumHistory: envelope,
        });
        evidence = analyzeSensorTelemetryEvidence({
          asOf: asOfMs,
          timezone,
          terrariumHistory: envelope,
          windows,
          mainLightsSchedule: baseline?.schedules?.main_lights || null,
          logicalSeriesResolver,
        });
      } catch (error) {
        history.errorCode = sensorCode(error);
      }
    }
    const activeProbesByWindow = extractActiveProbesByWindow(evidence);
    const eventResponse = evidence ? buildDiagnosticEventResponseContext({
      baseline,
      terrarium,
      envelope: history.envelope,
      evidence,
      asOfMs,
      timezone,
      activeProbesByWindow
    }) : {
      evidence: null,
      windows: [],
      scheduleStatus: sensorCode({ code: history.errorCode }),
      warnings: []
    };
    const currentScopeIsReference = typeof isReferenceZone === 'function' && isReferenceZone(terrarium);
    const roomReference = latest?.heater_active || (options.allowReference && currentScopeIsReference)
      ? null
      : await roomReferenceEvidence(latest);
    const descriptors =
      evidence?.descriptors ||
      latestRows(latest).map((entry) => entry.descriptor);
    const { diagnostics, historyStatus, latestStatus } = resolveTelemetryStatuses(history, latest, latestError);
    const context = {
      asOfIso,
      timezone,
      timeframe,
      history: { source: history.source, errorCode: history.errorCode, envelope: history.envelope },
      historyStatus,
      latestStatus,
      diagnostics,
      descriptors,
      latest,
      roomReference,
      evidence,
      eventResponse,
      temperatureUnit: options.temperatureUnit || 'c',
    };
    const markdown = renderTelemetryEvidenceMarkdown(context);
    if (options.markdownOnly) return { markdown };
    return {
      summary: summarizeEvidence(context),
      details: telemetryDetails(context),
      markdown
    };
  }
  async function buildSensorTelemetryMarkdown(terrarium, options = {}) {
    return (await buildSensorTelemetryReport(terrarium, { ...options, markdownOnly: true })).markdown;
  }
  return { buildSensorTelemetryMarkdown, buildSensorTelemetryReport, renderTelemetryEvidenceMarkdown };
}
module.exports = {
  validateTelemetryTimeframe,
  jsonSafeTelemetryValue,
  createDiagnosticTelemetryReport,
};
