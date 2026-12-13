"use strict";
const {
  adaptLatestToV2,
} = require("./sensor-series-adapters");
const {
  resolveReportWindows,
  resolveReportWindowsAsync,
  resolveProbeDescriptors,
  analyzeSensorTelemetryEvidence,
  analyzeSensorTelemetryEvidenceAsync,
  RETROSPECTIVE_SCHEDULE_DISCLOSURE,
  formatExclusionAndGapMarkdown,
} = require("./sensor-report-telemetry");
const { civilDate, listIntersectingCivilDates } = require("./trend-window");
const { getSensorRowTimestampMs } = require('./sensor-trends');
const { resolveReferenceZoneContext } = require("./report-context");
const { heaterActive, roomSnapshot } = require('./report-room-snapshot');
const {
  buildDiagnosticEventResponseContext,
  buildDiagnosticEventResponseContextAsync
} = require("./diagnostic-telemetry-event-response");
const { renderEventResponseMarkdown } = require("./sensor-report-event-markdown");
const {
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
const {
  jsonSafeTelemetryValue,
  safeDiagnosticCodes: safeDiagnosticCodesHelper,
  latestRows,
  readingCapture,
  renderTelemetryEvidenceMarkdown: renderTelemetryEvidenceMarkdownHelper,
  createTelemetryProgressTracker
} = require("./diagnostic-telemetry-presentation");
const TELEMETRY_TIMEFRAMES = Object.freeze([3, 7, 14, 30, 90, 365]);
const TELEMETRY_DEFAULT_TIMEFRAME = 30;
// Every other Pi caller passes an explicit deadline. Without one a stalled sensor hub (or a
// flaky Tailscale path) holds the Data Report request open indefinitely, which in turn pins the
// client's beforeunload guard and progress poll forever. Both callers below already treat a
// failed Pi read as "unavailable telemetry", so a timeout degrades instead of hanging.
const REPORT_PI_TIMEOUT_MS = 15_000;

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
    loadRegistry,
    referenceZoneId,
    getSensorTerrariumParam,
    dateFactory,
    hardwareCardsEnabled
  } = deps;
  function isHardwareCardsEnabled(tPaths, explicitFlag) {
    if (tPaths?.demo === true) return false;
    if (typeof explicitFlag === 'boolean') return explicitFlag;
    try { return typeof hardwareCardsEnabled === 'function' ? hardwareCardsEnabled() === true : hardwareCardsEnabled === true; }
    catch (_) { return false; }
  }
  function selectMainLightsScheduleInput(baseline, useHardwareCards) {
    if (useHardwareCards && Array.isArray(baseline?.hardware)) {
      return { hardware: baseline.hardware };
    }
    return { main_lights: baseline?.schedules?.main_lights };
  }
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
    return safeDiagnosticCodesHelper(diagnostics, sensorCode);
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
  async function latestEvidence(terrarium, tPaths) {
    let attempted = false;
    if (tPaths?.demo === true || terrarium.has_sensors === false) {
      return { latest: null, error: false, attempted };
    }
    try {
      if (sensorsService && typeof sensorsService.fetchLatest === "function") {
        attempted = true;
        const rawLatest = await sensorsService.fetchLatest(terrarium, {
          format: "v2",
          noCache: true,
          timeoutMs: REPORT_PI_TIMEOUT_MS,
        });
        return {
          latest: rawLatest?.contract_version === "sensor-telemetry-v2"
            ? rawLatest
            : adaptLatestToV2(rawLatest, {
              terrariumId: terrarium.id,
              logicalSeriesResolver,
              allowLegacy: !logicalSeriesResolver,
            }),
          error: false,
          attempted,
        };
      }
      if (!piClient || typeof piClient.getJson !== 'function') return { latest: null, error: true, attempted };
      const requestPath = `/api/sensors/latest?terrarium=${encodeURIComponent(getSensorTerrariumParam(terrarium))}`;
      attempted = true;
      const raw = await piClient.getJson(
        requestPath,
        { timeoutMs: REPORT_PI_TIMEOUT_MS },
      );
      return {
        latest: adaptLatestToV2(raw, {
          terrariumId: terrarium.id,
          logicalSeriesResolver,
          allowLegacy: !logicalSeriesResolver,
        }),
        error: false,
        attempted,
      };
    } catch (_) {
      return { latest: null, error: true, attempted };
    }
  }
  async function reportHistoryEnvelope(envelope, period, yieldEventLoop) {
    if (!envelope || period?.finalDatePartial !== false) return envelope || null;
    const { descriptors, seriesStatus } = resolveProbeDescriptors(envelope);
    const ids = new Set(descriptors.map(d => d.series_id));
    const labels = new Map();
    for (const { recorded_label, series_id } of descriptors) {
      const previous = labels.get(recorded_label);
      labels.set(recorded_label, previous === undefined || previous === series_id ? series_id : null);
    }
    const recorded = new Set();
    let hasPeriodRow = false;
    const rows = envelope.rows || [];
    for (let index = 0; index < rows.length; index++) {
      if (index && index % 1000 === 0) await yieldEventLoop();
      const row = rows[index];
      const time = getSensorRowTimestampMs(row);
      if (!(time >= period.startMs && time < period.endMs)) continue;
      hasPeriodRow = true;
      for (const [key, reading] of Object.entries(row.readings || row.probes || {})) {
        if (!reading || typeof reading !== 'object' || Array.isArray(reading)) continue;
        const id = row.readings && ids.has(key) ? key : labels.get(key);
        if (id) recorded.add(id);
      }
    }
    // Keep gap markers and adjacent coverage supports. Only series recorded inside the period join its inventory.
    return { ...envelope, rows: hasPeriodRow ? rows : [],
      ...(seriesStatus === 'ok' ? { probe_series: descriptors.filter(d => recorded.has(d.series_id)) } : {}) };
  }
  async function historyEvidence({
    terrarium,
    tPaths,
    timeframe,
    timezone,
    asOfMs,
    asOfIso,
    period,
    onProgress,
    yieldEventLoop,
    referenceContext,
  }) {
    let attempted = false;
    if (
      !sensorsService ||
      typeof sensorsService.loadSensorHistoryWindow !== "function"
    ) {
      return {
        envelope: null,
        source: null,
        diagnostics: [],
        errorCode: "SENSOR_HISTORY_UNAVAILABLE",
        attempted,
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
      const request = {
        query: { as_of: asOfIso },
        window: loadWindow({
          startMs: selectedStartMs - 86400000,
          endMs: asOfMs,
          timezone,
          rangeDays: timeframe,
        }),
        tPaths: tPaths && tPaths.terrarium ? tPaths : { terrarium },
        referenceContext,
        referenceZoneId: referenceContext.referenceZone?.id,
        includeReference: Boolean(referenceContext.referenceZone) && !referenceContext.configurationError,
        allowReferenceScope: true,
        isReferenceZone,
        includeEndBoundary: true,
        ...(period?.finalDatePartial === false ? { cacheOutcomeDates: listIntersectingCivilDates(selectedStartMs, asOfMs, timezone) } : {}),
        onProgress,
        yieldEventLoop
      };
      attempted = true;
      const result = await sensorsService.loadSensorHistoryWindow(request);
      return {
        envelope: await reportHistoryEnvelope(result.terrariumHistory, period, yieldEventLoop),
        ambientEnvelope: await reportHistoryEnvelope(result.ambientHistory, period, yieldEventLoop),
        source: result.source || null,
        metadata: result.metadata || null,
        diagnostics: Array.isArray(result.diagnostics)
          ? result.diagnostics
          : [],
        errorCode: null,
        attempted,
      };
    } catch (error) {
      return {
        envelope: null,
        ambientEnvelope: null,
        source: null,
        metadata: null,
        diagnostics: [],
        errorCode: sensorCode(error),
        attempted,
      };
    }
  }
  async function roomReferenceEvidence(latest, referenceContext, reportInstantMs, baseline, terrarium) {
    try {
      const room = referenceContext.referenceZone;
      const sensorId = typeof getSensorTerrariumParam === 'function' ? getSensorTerrariumParam(room) : room.sensor_id || room.id;
      const ambient = await piClient.getJson(
        `/api/sensors/latest?terrarium=${encodeURIComponent(sensorId)}`,
        { timeoutMs: REPORT_PI_TIMEOUT_MS },
      );
      const roomLatest = adaptLatestToV2(ambient, { terrariumId: room.id, logicalSeriesResolver, allowLegacy: true });
      return roomSnapshot(latest, roomLatest, reportInstantMs, { baskingProbes: baseline?.baskingProbes, terrariumId: terrarium?.id });
    } catch (_) {
      return null;
    }
  }
  function isProbeActiveInWindow(series, window) {
    const tempCount = Number(series?.metrics?.temp_c?.sample_stats?.count || 0);
    const rhCount = Number(series?.metrics?.humidity_pct?.sample_stats?.count || 0);
    const maxCount = Math.max(tempCount, rhCount);
    if (maxCount < 20) return false;

    const windowDurationMs = window.end_ms - window.start_ms;
    const fourteenDaysMs = 14 * 86400000;
    if (windowDurationMs <= fourteenDaysMs) {
      return true;
    }

    const tempCov = Number(series?.metrics?.temp_c?.duration?.coverage_pct || 0);
    const rhCov = Number(series?.metrics?.humidity_pct?.duration?.coverage_pct || 0);
    const maxCov = Math.max(tempCov, rhCov);

    const candidateTimestamps = [
      series?.metrics?.temp_c?.last_sample?.ts_ms,
      series?.metrics?.humidity_pct?.last_sample?.ts_ms
    ].filter(ts => typeof ts === 'number' && Number.isFinite(ts));
    const lastSampleMs = Math.max(0, ...candidateTimestamps);
    const hasRecentReading = lastSampleMs > 0 && (window.end_ms - lastSampleMs) <= fourteenDaysMs;

    return hasRecentReading ? maxCov >= 2.0 : maxCov >= 20.0;
  }
  function partitionWindowProbes(seriesList, window) {
    if (!Array.isArray(seriesList) || seriesList.length === 0) {
      return { primary: [], archived: [] };
    }
    const maxSamples = seriesList.reduce((max, s) => {
      const tempCount = Number(s?.metrics?.temp_c?.sample_stats?.count || 0);
      const rhCount = Number(s?.metrics?.humidity_pct?.sample_stats?.count || 0);
      return Math.max(max, tempCount, rhCount);
    }, 0);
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
  function windowSection(windowEvidence, tempUnit, options) {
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
    md += `#### Coverage\n\n${coverageTable(activeEvidence, tempUnit, options)}\n${formatExclusionAndGapMarkdown(activeEvidence)}`;
    md += `#### Lights-on / lights-off\n\n${dayNightTable(activeEvidence, tempUnit, options)}\n`;
    md += `#### Air temperature bands\n\n${bandTable(activeEvidence, tempUnit, options)}\n`;
    if (window.mode === 'selected_period') {
      const warmTitle = tempUnit === 'f' ? 'Warm opportunity (>=75°F lights-on)' : 'Warm opportunity (>=24°C lights-on)';
      md += `#### ${warmTitle}\n\n${warmOpportunityTable(activeEvidence, tempUnit, options)}\n`;
      md += `#### Daily lights-on humidity consistency\n\n${dailyHumidityConsistencyTable(activeEvidence, options)}\n`;
      md += `#### Daily air-temperature consistency\n\n${dailyAirTemperatureConsistencyTable(activeEvidence, tempUnit, options)}\n`;
      md += `#### Cross-probe air-temperature spread\n\n${crossProbeSpreadTable(activeEvidence, tempUnit, options)}\n`;
      md += `> Consistency medians and ranges use complete local dates. A partial date, when present, remains included in period-wide evidence but is excluded from these summaries.\n\n`;
    }
    md += `#### Lights-on humidity\n\n${humidityTable(activeEvidence, options)}\n`;
    if (window.eligible_profile) {
      const profileTempTitle = tempUnit === 'f' ? '#### Local hourly profile — Temp °F\n\n' : '#### Local hourly profile — Temp °C\n\n';
      md += `${profileTempTitle}${profileTable(activeEvidence, "temp_c", tempUnit, options)}\n`;
      md += `#### Local hourly profile — RH %\n\n${profileTable(activeEvidence, "humidity_pct", tempUnit, options)}\n`;
    }
    if (archivedSeries.length > 0) {
      md += `<details>\n<summary>Archived / Decommissioned Probes (${archivedSeries.length})</summary>\n\n`;
      md += `> The following probes recorded negligible data (<2.0% coverage or no readings in the last 14 days) during this window and are excluded from primary summaries:\n\n`;
      md += `${coverageTable({ ...windowEvidence, series: archivedSeries }, tempUnit, options)}\n`;
      md += `</details>\n\n`;
    }
    return md;
  }
  function renderTelemetryEvidenceMarkdown(context) {
    return renderTelemetryEvidenceMarkdownHelper(context, {
      windowSection,
      renderEventResponseMarkdown,
      sensorCode
    });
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

  function resolveTelemetryStatuses(history, latest, latestError) {
    const hasRows = history.envelope?.rows?.length > 0;
    const partial = history.diagnostics.some(item => item?.code === 'SENSOR_CACHE_INCOMPLETE');
    const errorCode = history.errorCode || (!hasRows && partial ? 'SENSOR_HISTORY_UNAVAILABLE' : null);
    const diagnostics = errorCode ? [{ code: errorCode }] : history.diagnostics;
    let historyStatus = hasRows ? "ok" : "no_rows";
    if (errorCode) historyStatus = "unavailable";
    else if (partial) historyStatus = "partial";
    const latestStatus = latestError ? "unavailable" : latestRows(latest).length ? "ok" : "no_probes";
    return { diagnostics, errorCode, historyStatus, latestStatus };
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
    const rows = heaterActive(context.latest) ? [] : latestRows(context.latest);
    const individualTimes = context.period?.finalDatePartial === false || rows.some(({ reading }) => Object.hasOwn(reading, 'timestamp'));
    const latestReadings = rows.map(({ descriptor, reading }) => {
      const capture = readingCapture(context.latest, reading, context.period?.instantIso || context.asOfIso);
      return {
        series_id: descriptor.series_id,
        name: descriptor.name || descriptor.recorded_label || descriptor.series_id,
        purpose: descriptor.purpose ?? null,
        recorded_label: descriptor.recorded_label,
        metadata_status: descriptor.metadata_status || 'unavailable',
        ...(reading.role === 'reference' ? { role: 'reference' } : {}),
        ...(individualTimes ? { captured_at: capture.observed_at, freshness: capture.freshness } : {}),
        temp_c: reading.temp_c ?? null,
        humidity_pct: reading.humidity_pct ?? null
      };
    });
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
        heater_active: heaterActive(context.latest),
        readings: latestReadings
      },
      room_reference: context.roomReference ? {
        room: context.roomReference.room,
        captured_at: context.roomReference.capturedAt,
        enclosure_captured_at: context.roomReference.enclosureCapturedAt,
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

  async function computeTelemetryEvidence({
    history,
    baseline,
    timeframe,
    timezone,
    asOfMs,
    setProgress,
    yieldEventLoop,
    isStructured,
    windows,
    descriptors,
    descriptorResult,
    onOperationComplete,
    ledger,
    terrariumId,
    useHardwareCards = false
  }) {
    if (history.errorCode) {
      ledger?.prunePrimaryCalculationTasks();
      return null;
    }
    try {
      if (setProgress) {
        if (isStructured) {
          setProgress(2, 'Calculating climate windows', null, 4, {
            stage: 'calculation'
          });
        } else {
          setProgress(5, 'Compiling telemetry evidence and formatting final Data Report…', 90);
        }
        await yieldEventLoop();
      }
      const envelope = history.envelope;
      const targetWindows = windows;

      const onWindowProgress = ({ windowIndex, totalWindows, window: curWin }) => {
        if (!setProgress || !isStructured) return;
        const winLabel = curWin.label;
        setProgress(2, `Calculating climate windows: ${winLabel}`, null, 4, {
          stage: 'calculation'
        });
      };

      const evidence = isStructured
        ? await analyzeSensorTelemetryEvidenceAsync({
          asOf: asOfMs,
          timezone,
          terrariumHistory: envelope,
          windows: targetWindows,
          descriptors,
          descriptorResult,
          // Read only the feature-selected schedule source (hardware cards when active, else legacy main_lights).
          mainLightsSchedule: selectMainLightsScheduleInput(baseline, useHardwareCards),
          baskingProbes: baseline?.baskingProbes,
          terrariumId,
          logicalSeriesResolver,
          yieldEventLoop,
          onProgress: onWindowProgress,
          onOperationComplete
        })
        : analyzeSensorTelemetryEvidence({
          asOf: asOfMs,
          timezone,
          terrariumHistory: envelope,
          windows: targetWindows,
          descriptors,
          descriptorResult,
          mainLightsSchedule: selectMainLightsScheduleInput(baseline, useHardwareCards),
          baskingProbes: baseline?.baskingProbes,
          terrariumId,
          logicalSeriesResolver
        });
      if (setProgress && isStructured) {
        setProgress(2, 'Calculating climate windows complete', null, 4, {
          stage: 'calculation'
        });
        await yieldEventLoop();
      }
      return evidence;
    } catch (error) {
      history.errorCode = sensorCode(error);
      ledger?.prunePrimaryCalculationTasks();
      return null;
    }
  }

  function resolveEventResponse(evidence, { baseline, terrarium, history, asOfMs, timezone, activeProbesByWindow, useHardwareCards = false }) {
    if (evidence) {
      return buildDiagnosticEventResponseContext({
        baseline,
        terrarium,
        envelope: history.envelope,
        evidence,
        asOfMs,
        timezone,
        activeProbesByWindow,
        hardwareCardsEnabled: useHardwareCards
      });
    }
    return {
      evidence: null,
      windows: [],
      scheduleStatus: sensorCode({ code: history.errorCode }),
      warnings: []
    };
  }

  async function analyzeAmbientEvidenceAsync({
    history, asOfMs, timeframe, timezone, yieldEventLoop, onOperationComplete,
    ambientWindows, ambientDescriptors, ambientDescriptorResult
  }) {
    if (!history.ambientEnvelope?.rows?.length || !ambientDescriptorResult) return null;
    try {
      const windows = ambientWindows;
      return await analyzeSensorTelemetryEvidenceAsync({
        asOf: asOfMs,
        timezone,
        terrariumHistory: history.ambientEnvelope,
        windows,
        descriptors: ambientDescriptors,
        descriptorResult: ambientDescriptorResult,
        mainLightsSchedule: null,
        logicalSeriesResolver,
        yieldEventLoop,
        onOperationComplete,
        isAmbient: true
      });
    } catch (_) {
      return null;
    }
  }

  function analyzeAmbientEvidence({ history, asOfMs, timezone, ambientWindows, ambientDescriptors, ambientDescriptorResult }) {
    if (!history.ambientEnvelope?.rows?.length || !ambientDescriptorResult) return null;
    try {
      return analyzeSensorTelemetryEvidence({ asOf: asOfMs, timezone,
        terrariumHistory: history.ambientEnvelope, windows: ambientWindows, descriptors: ambientDescriptors,
        descriptorResult: ambientDescriptorResult, mainLightsSchedule: null, logicalSeriesResolver });
    } catch (_) {
      return null;
    }
  }

  function emptyTelemetryReport(heading, reasonText) {
    return {
      summary: { history_status: 'not_applicable', latest_status: 'not_applicable', probe_count: 0, windows: [] },
      details: { history: { status: 'not_applicable' }, latest: { status: 'not_applicable', readings: [] }, descriptors: [], evidence: null, event_response: null },
      markdown: heading + `- *${reasonText}*\n\n`
    };
  }

  async function computeTelemetryEventAndReference({
    evidence,
    history,
    latest,
    asOfMs,
    reportInstantMs,
    timeframe,
    timezone,
    baseline,
    terrarium,
    referenceContext,
    hasRoomReference,
    setProgress,
    yieldEventLoop,
    isStructured,
    onOperationComplete,
    ledger,
    ambientWindows,
    ambientDescriptors,
    ambientDescriptorResult,
    useHardwareCards = false
  }) {
    if (setProgress && isStructured) {
      setProgress(2, 'Analyzing room reference and event-response', null, 4, {
        stage: 'calculation'
      });
      await yieldEventLoop();
    }
    const activeProbesByWindow = extractActiveProbesByWindow(evidence);
    onOperationComplete?.({ id: 'telemetry:partition_probes', action: 'Analyzing room reference and event-response', step: 2, stage: 'calculation' });
    if (isStructured) await yieldEventLoop();

    const ambientEvidence = isStructured
      ? await analyzeAmbientEvidenceAsync({
          history,
          asOfMs,
          timeframe,
          timezone,
          yieldEventLoop,
          onOperationComplete,
          ambientWindows,
          ambientDescriptors,
          ambientDescriptorResult
        })
      : analyzeAmbientEvidence({ history, asOfMs, timezone, ambientWindows, ambientDescriptors, ambientDescriptorResult });
    if (!ambientEvidence && history.ambientEnvelope?.rows?.length) {
      ledger?.pruneUnstartedPrefix('telemetry:ambient_');
    }
    if (isStructured) await yieldEventLoop();

    const eventResponse = isStructured && evidence
      ? await buildDiagnosticEventResponseContextAsync({
          baseline,
          terrarium,
          envelope: history.envelope,
          evidence,
          asOfMs,
          timezone,
          activeProbesByWindow,
          hardwareCardsEnabled: useHardwareCards,
          yieldEventLoop
        })
      : resolveEventResponse(evidence, {
          baseline,
          terrarium,
          history,
          asOfMs,
          timezone,
          activeProbesByWindow,
          useHardwareCards
        });
    onOperationComplete?.({ id: 'telemetry:event_response', action: 'Analyzing room reference and event-response', step: 2, stage: 'calculation' });
    if (isStructured) await yieldEventLoop();

    let roomReference = null;
    if (hasRoomReference) {
      roomReference = await roomReferenceEvidence(latest, referenceContext, reportInstantMs, baseline, terrarium);
      onOperationComplete?.({ id: 'telemetry:room_latest', action: 'Analyzing room reference and event-response', step: 2, stage: 'calculation' });
    }
    if (isStructured) await yieldEventLoop();

    if (setProgress && isStructured) {
      setProgress(2, 'Room reference and event-response complete', null, 4, {
        stage: 'calculation'
      });
      await yieldEventLoop();
    }
    return { ambientEvidence, eventResponse, roomReference };
  }

  function resolveTelemetryInventory({ history, asOfMs, timeframe, timezone, period }) {
    let envelope = history.envelope;
    if (!envelope) {
      envelope = { contract_version: "sensor-telemetry-v2", probe_series: [], rows: [], source_exclusion_provenance: [] };
      history.envelope = envelope;
    }
    let windows = [];
    let descriptors = [];
    let descriptorResult = null;
    try {
      windows = resolveReportWindows({
        asOf: asOfMs,
        selectedDays: timeframe,
        period,
        timezone,
        terrariumHistory: envelope,
      });
      descriptorResult = resolveProbeDescriptors(envelope);
      descriptors = descriptorResult.descriptors;
    } catch (err) {
      history.errorCode = history.errorCode || sensorCode(err);
      windows = [];
      descriptors = [];
      descriptorResult = { descriptors: [], seriesStatus: 'malformed_probe_series' };
    }

    let ambientWindows = [];
    let ambientDescriptors = [];
    let ambientDescriptorResult = null;
    if (history.ambientEnvelope?.rows?.length) {
      try {
        ambientWindows = resolveReportWindows({
          asOf: asOfMs,
          selectedDays: timeframe,
          period,
          timezone,
          terrariumHistory: history.ambientEnvelope
        });
        ambientDescriptorResult = resolveProbeDescriptors(history.ambientEnvelope);
        ambientDescriptors = ambientDescriptorResult.descriptors;
      } catch (_) {
        ambientWindows = [];
        ambientDescriptors = [];
        ambientDescriptorResult = null;
      }
    }

    return { envelope, windows, descriptors, descriptorResult, ambientWindows, ambientDescriptors, ambientDescriptorResult };
  }

  async function resolveTelemetryInventoryAsync({ history, asOfMs, timeframe, timezone, period, yieldEventLoop }) {
    let envelope = history.envelope;
    if (!envelope) {
      envelope = { contract_version: "sensor-telemetry-v2", probe_series: [], rows: [], source_exclusion_provenance: [] };
      history.envelope = envelope;
    }
    let windows = [];
    let descriptors = [];
    let descriptorResult = null;
    try {
      windows = await resolveReportWindowsAsync({
        asOf: asOfMs,
        selectedDays: timeframe,
        period,
        timezone,
        terrariumHistory: envelope,
        yieldEventLoop
      });
      descriptorResult = resolveProbeDescriptors(envelope);
      descriptors = descriptorResult.descriptors;
    } catch (err) {
      history.errorCode = history.errorCode || sensorCode(err);
      windows = [];
      descriptors = [];
      descriptorResult = { descriptors: [], seriesStatus: 'malformed_probe_series' };
    }

    let ambientWindows = [];
    let ambientDescriptors = [];
    let ambientDescriptorResult = null;
    if (history.ambientEnvelope?.rows?.length) {
      try {
        ambientWindows = await resolveReportWindowsAsync({
          asOf: asOfMs,
          selectedDays: timeframe,
          period,
          timezone,
          terrariumHistory: history.ambientEnvelope,
          yieldEventLoop
        });
        ambientDescriptorResult = resolveProbeDescriptors(history.ambientEnvelope);
        ambientDescriptors = ambientDescriptorResult.descriptors;
      } catch (_) {
        ambientWindows = [];
        ambientDescriptors = [];
        ambientDescriptorResult = null;
      }
    }

    return { envelope, windows, descriptors, descriptorResult, ambientWindows, ambientDescriptors, ambientDescriptorResult };
  }

  function sealTelemetryLedger({ ledger, attemptedAcquisitions, inventory, history, options, hasRoomReference }) {
    if (!ledger || ledger.sealed) return;
    ledger.seal({
      attemptedAcquisitions,
      telemetryOverride: Boolean(options.telemetryOverride),
      includeSensors: true,
      hasSensors: true,
      windows: inventory.windows,
      descriptors: inventory.descriptors,
      ambientRows: history.ambientEnvelope?.rows?.length || 0,
      ambientWindows: inventory.ambientWindows,
      ambientDescriptors: inventory.ambientDescriptors,
      hasRoomReference,
      inclusions: options.inclusions || {},
      suppressResidentRecords: Boolean(options.suppressResidentRecords),
      hasNotesDir: Boolean(options.hasNotesDir),
      forLatestSave: Boolean(options.forLatestSave)
    });
  }

  function assembleTelemetryResultContext({ asOfIso, timezone, timeframe, history, latest, latestError, liveSensors, evidence, eventResponse, roomReference, options, isStructured }) {
    const finalDescriptors = evidence
      ? evidence.descriptors
      : latestRows(latest).map((entry) => entry.descriptor);
    const { diagnostics, errorCode, historyStatus, latestStatus } = resolveTelemetryStatuses(history, latest, latestError);
    return {
      period: options.period,
      asOfIso,
      timezone,
      timeframe,
      history: { source: history.source, errorCode, envelope: history.envelope },
      historyStatus,
      latestStatus: liveSensors ? latestStatus : 'not_applicable',
      diagnostics,
      descriptors: finalDescriptors,
      latest,
      roomReference,
      evidence,
      eventResponse,
      temperatureUnit: options.temperatureUnit || 'c',
      structured: isStructured
    };
  }

  async function acquireTelemetrySources({
    terrarium, tPaths, timeframe, timezone, asOfMs, asOfIso, period,
    onQueryProgress, referenceContext, setProgress, isStructured, yieldEventLoop
  }) {
    const attemptedAcquisitions = [];
    if (setProgress) {
      if (isStructured) {
        setProgress(1, 'Reading latest sensor readings…', 2, 4, {
          stage: 'acquisition',
          completed_units: 0,
          total_units: null,
          unit: 'history_rows'
        });
      } else {
        setProgress(1, 'Querying historical sensor telemetry from authority database…', 5);
      }
      await yieldEventLoop();
    }
    const { latest, error: latestError, attempted: latestAttempted } = await latestEvidence(terrarium, tPaths);
    if (latestAttempted) attemptedAcquisitions.push('acquire:latest');

    if (setProgress && isStructured) {
      setProgress(1, 'Querying historical sensor telemetry…', 5, 4, {
        stage: 'acquisition',
        completed_units: 0,
        total_units: null,
        unit: 'history_rows'
      });
      await yieldEventLoop();
    }

    const history = await historyEvidence({
      terrarium,
      tPaths,
      timeframe,
      timezone,
      asOfMs,
      asOfIso,
      period,
      onProgress: onQueryProgress,
      yieldEventLoop,
      referenceContext
    });
    if (history.attempted) attemptedAcquisitions.push('acquire:history');
    return { latest, latestError, history, attemptedAcquisitions };
  }

  async function buildSensorTelemetryReport(terrarium, options = {}) {
    const allowCustom = Boolean(options.customRange || options.period?.startDate);
    const timeframe = validateTelemetryTimeframe(options.timeframe, allowCustom);
    const tPaths = options.tPaths || { terrarium };
    const baseline = options.baseline || null;
    const heading = `## 🔌 Sensor Data Evidence Report\n\n`;
    const liveSensors = terrarium?.has_sensors !== false;
    if (!terrarium || (!liveSensors && options.period?.finalDatePartial !== false)) {
      return emptyTelemetryReport(heading, 'Sensors are not enabled for this enclosure.');
    }
    if (!options.allowReference && typeof isReferenceZone === "function" && isReferenceZone(terrarium)) {
      return emptyTelemetryReport(heading, 'This is a room-reference zone (ambient only).');
    }
    const isStructured = Boolean(options.structured);
    const setProgress = typeof options.setProgress === 'function' ? options.setProgress : null;
    const ledger = options.ledger || null;
    const onOperationComplete = typeof options.onOperationComplete === 'function' ? options.onOperationComplete : null;
    const yieldEventLoop = typeof options.yieldEventLoop === 'function'
      ? options.yieldEventLoop
      : () => new Promise(resolve => setImmediate(resolve));
    const timezone = telemetryTimezone();
    const asOfMs = telemetryInstant(options.asOf);
    const asOfIso = new Date(asOfMs).toISOString();
    const referenceContext = tPaths.demo === true || isReferenceZone?.(terrarium)
      ? { referenceZone: null, configurationError: null }
      : options.referenceContext || resolveReferenceZoneContext(tPaths, {
        referenceZoneId, getRegistryTerrariums, loadRegistry, isReferenceZone
      });

    const hasReference = Boolean(referenceContext?.referenceZone) && !referenceContext?.configurationError;
    const refZoneId = referenceContext?.referenceZone?.id;
    const onQueryProgress = createTelemetryProgressTracker(setProgress, isStructured, {
      hasReference,
      referenceZoneId: refZoneId
    });

    const { latest, latestError, history, attemptedAcquisitions } = await acquireTelemetrySources({
      terrarium, tPaths, timeframe, timezone, asOfMs, asOfIso, period: options.period,
      onQueryProgress, referenceContext, setProgress, isStructured, yieldEventLoop
    });

    if (history.metadata?.reason === 'no_sensors') {
      return emptyTelemetryReport(heading, 'Sensors are not enabled for this enclosure.');
    }
    const hasRoomReference = liveSensors && hasReference && referenceContext.referenceZone.has_sensors !== false && !heaterActive(latest);
    const inventoryOptions = { history, asOfMs, timeframe, timezone, period: options.period, yieldEventLoop };
    const inventory = isStructured
      ? await resolveTelemetryInventoryAsync(inventoryOptions)
      : resolveTelemetryInventory(inventoryOptions);
    sealTelemetryLedger({ ledger, attemptedAcquisitions, inventory, history, options, hasRoomReference });

    const useHardwareCards = isHardwareCardsEnabled(tPaths, options.hardwareCardsEnabled);
    const evidence = await computeTelemetryEvidence({
      history,
      baseline,
      timeframe,
      timezone,
      asOfMs,
      setProgress,
      yieldEventLoop,
      isStructured,
      windows: inventory.windows,
      descriptors: inventory.descriptors,
      descriptorResult: inventory.descriptorResult,
      onOperationComplete,
      ledger,
      terrariumId: tPaths.terrariumId || terrarium.id,
      useHardwareCards
    });
    const { ambientEvidence, eventResponse, roomReference } = await computeTelemetryEventAndReference({
      evidence,
      history,
      latest,
      asOfMs,
      reportInstantMs: options.period?.instantMs ?? asOfMs,
      timeframe,
      timezone,
      baseline,
      terrarium,
      referenceContext,
      hasRoomReference,
      setProgress,
      yieldEventLoop,
      isStructured,
      onOperationComplete,
      ledger,
      ambientWindows: inventory.ambientWindows,
      ambientDescriptors: inventory.ambientDescriptors,
      ambientDescriptorResult: inventory.ambientDescriptorResult,
      useHardwareCards
    });

    const context = assembleTelemetryResultContext({
      asOfIso, timezone, timeframe, history, latest, latestError, liveSensors, evidence, eventResponse, roomReference,
      options, isStructured
    });
    context.baskingProbes = baseline?.baskingProbes;
    context.terrariumId = terrarium?.id;
    const markdown = renderTelemetryEvidenceMarkdown(context);
    onOperationComplete?.({ id: 'telemetry:render_markdown', action: 'Compiling telemetry evidence', step: 2, stage: 'calculation' });
    if (isStructured) await yieldEventLoop();
    if (options.markdownOnly) return { markdown };
    return {
      summary: summarizeEvidence(context),
      details: telemetryDetails(context),
      evidence: context.evidence,
      ambientEvidence,
      historyEnvelope: history.envelope,
      ambientEnvelope: history.ambientEnvelope,
      metadata: history.metadata,
      diagnostics: context.diagnostics,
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
