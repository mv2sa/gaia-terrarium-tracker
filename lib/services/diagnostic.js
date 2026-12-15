'use strict';

const { resolveDescriptor } = require('../sensor-series-adapters');
const { bioactiveState, BIOACTIVE_OFF_NOTICE } = require('../bioactive');
const { renderMarkdownHardwareCards } = require('../hardware-cards');
const { renderInventoryMarkdown, SOIL_FIELDS, CREW_FIELDS, PLANT_FIELDS } = require('../inventory-markdown');
const { createDiagnosticTelemetryReport } = require('../diagnostic-telemetry');
const { readWeightEvents } = require('../resident-weight-ledger');
const { residentLengthsMarkdown } = require('../resident-length-report');
const { buildLengthSection } = require('../report-lengths');
const { createWeeklyReports } = require('../weekly-reports');
const { ENCLOSURE_INSTRUCTIONS_NOTE, sanitizeTelemetry } = require('../report-model');
const { validateReport } = require('../report-response-validation');
const { buildReportProjection, withWeeklyNotes } = require('../keeper-ai/report-projection');
const { weeklyRevision } = require('../weekly-report-periods');
const { resolveDataReportPeriod, escapeMarkdownLine, escapeTableCell, escapeMarkdownBlock, isRowEligibleForWindow,
  isDateInRange, formatDataReportHeading, filterObservationFilesByRange } = require('../data-report-period');
const {
  reportProgressKey: reportProgressKeyHelper,
  getReportProgress,
  getReportProgressExact,
  createDumpProgressHandler,
  stepRecordProgress,
  stepFormattingProgress,
  parseReportId,
  FAILURE_CODES,
  publicationFailureOutcome,
  recordTerminalReceipt,
  getTerminalReceipt,
  getReportProgressV2,
  getActiveScopeProgressV2,
  inspectScopeReportDiagnostics
} = require('../report-progress');
const { ReportProgressLedger } = require('../report-work-pipeline');
const { createReportFailureTracker, readReportDiagnosticProperty } = require('../report-failure-diagnostic');
const {
  buildEnvironmentTargetsMarkdown,
  readReportResidentContext,
  resolveReferenceZoneContext,
  resolveResidentSuppression,
  readBaselineData,
  collectStructuredRecords,
  finalizeStructuredDump
} = require('../report-context');

function validReportCivilDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function validateReportDateParameters(query) {
  const hasStart = ['startDate', 'start', 'from'].some(key => Object.prototype.hasOwnProperty.call(query, key));
  const hasEnd = ['endDate', 'end', 'to'].some(key => Object.prototype.hasOwnProperty.call(query, key));
  if (hasStart !== hasEnd || (hasStart && (
    !validReportCivilDate(query.startDate || query.start || query.from) ||
    !validReportCivilDate(query.endDate || query.end || query.to)
  ))) {
    throw Object.assign(new Error('Both valid start and end dates must be provided for a custom date range.'), { code: 'DATA_REPORT_RANGE_INVALID' });
  }
}

function resolveContextDumpInclusions(requestQuery) {
  const hasGranular = [
    'targets', 'schedules', 'residents', 'profiles', 'notes',
    'weights', 'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate'
  ].some(k => k in requestQuery);

  const legacyBaseline = requestQuery.baseline !== 'false';
  const legacyLogs = requestQuery.logs !== 'false';
  const legacyTelemetry = requestQuery.telemetry !== 'false';

  return {
    hasGranular,
    legacyBaseline,
    legacyLogs,
    legacyTelemetry,
    includeTargets: hasGranular ? requestQuery.targets !== 'false' : legacyBaseline,
    includeSchedules: hasGranular ? requestQuery.schedules !== 'false' : legacyBaseline,
    includeResidents: hasGranular ? requestQuery.residents !== 'false' : legacyBaseline,
    includeProfiles: hasGranular ? requestQuery.profiles !== 'false' : legacyBaseline,
    includeNotes: hasGranular ? requestQuery.notes !== 'false' : legacyLogs,
    includeWeights: hasGranular ? requestQuery.weights !== 'false' : true,
    includeLengths: hasGranular ? requestQuery.lengths !== 'false' : true,
    includeSensors: hasGranular ? requestQuery.sensors !== 'false' : legacyTelemetry,
    includePlants: hasGranular ? requestQuery.plants !== 'false' : legacyBaseline,
    includeCleanupCrew: hasGranular ? requestQuery.cleanup_crew !== 'false' : legacyBaseline,
    includeSubstrate: hasGranular ? requestQuery.substrate !== 'false' : legacyBaseline
  };
}

function createDiagnosticService(deps) {
  const {
    fs, path, notesDir, timelapseDir, timelapseHostDir, publicDir, registryFile, env,
    loadRegistry, buildSetupChecks, getRegistryTerrariums, isReferenceZone,
    smtpValidationCheck, createDiagnosticsBundle, getTerrariumPaths, loadConfig, withConfigDefaults,
    buildContextBaselineMarkdown: baselineOverride, buildSensorTelemetryMarkdown: telemetryOverride,
    normalizeBaselineResidents,
    formatScheduleEntry, formatChangeValue, cameraLocationLabel,
    renderResidentCareOverridesMarkdown, renderUntrustedCareSheetMarkdown, activeCareProfiles,
    careProfileLabel, careSheetHeadingSubject, markdownHeadingText,
    piClient, referenceZoneId, getSensorTerrariumParam, dateFactory = () => new Date(),
    sensorsService, logicalSeriesResolver, residentContextReader, logger = console, onReportFailure,
    reportLatestStore, resolveRegisteredReportScope, reportRestoreFence,
    reportExecutor = deps.reportExecutor || null,
    latestMetadataCache = deps.latestMetadataCache || new Map(),
    hardwareCardsEnabled
  } = deps;
  const isHardwareCardsEnabled = (tPaths) => {
    if (tPaths?.demo === true) return false;
    try { return typeof hardwareCardsEnabled === 'function' ? hardwareCardsEnabled() === true : hardwareCardsEnabled === true; }
    catch (_) { return false; }
  };
  const telemetryReport = createDiagnosticTelemetryReport({
    sensorsService, piClient, logicalSeriesResolver, isReferenceZone, getRegistryTerrariums,
    loadRegistry, referenceZoneId, getSensorTerrariumParam, dateFactory, hardwareCardsEnabled
  });

  function renderTimerList(entries) {
    return Array.isArray(entries) && entries.length
      ? entries.map(entry => {
        const text = entry && typeof entry === 'object'
          ? formatScheduleEntry(entry) || formatChangeValue(entry) : formatChangeValue(entry);
        return `- ${escapeMarkdownLine(text)}\n`;
      }).join('') : '- Not configured\n';
  }

  function buildHardwareBaselineMarkdown(data, options = {}) {
    const { includeTargets = true, includeSchedules = true, includeSubstrate = true } = options;
    let md = '## 🧱 Hardware & Structural Baselines\n\n';
    if (!data) return md + '*Baseline specs not found.*\n\n';
    md += '> Current baseline is authoritative for hardware and schedules.\n\n';
    if (data.enclosure) {
      md += '### Enclosure & Monitoring\n';
      for (const [key, label] of [['dimensions', 'Dimensions'], ['door', 'Door/access'], ['camera', 'Camera']]) {
        if (data.enclosure[key]) md += `- ${label}: ${escapeMarkdownLine(data.enclosure[key])}\n`;
      }
      md += `- Camera placement: ${cameraLocationLabel(data.enclosure.camera_location)}\n\n`;
    }
    if (includeTargets) {
      md += buildEnvironmentTargetsMarkdown(data, options);
    }
    if (includeSubstrate && Object.prototype.hasOwnProperty.call(data, 'soil')) {
      md += '### Substrate / Soil / Drainage\n';
      if (!bioactiveState(data).effective) md += `> ${BIOACTIVE_OFF_NOTICE}\n\n`;
      md += renderInventoryMarkdown(data.soil, SOIL_FIELDS, { bullet: '- ', heading: '', labels: true });
      md += '\n';
    }
    if (includeSchedules && Array.isArray(data.hardware) && data.hardware.length > 0) {
      md += renderMarkdownHardwareCards(data.hardware);
    }
    if (includeSchedules && data.schedules) {
      const sch = data.schedules;
      md += '### Environmental Systems & Timers\n';
      for (const [key, label] of [['main_lights', 'Main lights'], ['fogger', 'Fogger'], ['mist_king', 'Misting / rain cycles']]) {
        if (Array.isArray(sch[key]) && sch[key].length) md += `#### ${label}\n${renderTimerList(sch[key])}\n`;
      }
      if (sch.uvb_lights) {
        md += '#### UVB lights\n';
        if (sch.uvb_lights.bulb) md += `- Bulb: ${escapeMarkdownLine(sch.uvb_lights.bulb)}\n`;
        if (sch.uvb_lights.last_changed_date) md += `- Last changed: ${escapeMarkdownLine(sch.uvb_lights.last_changed_date)}\n`;
        md += renderTimerList(sch.uvb_lights.timer) + '\n';
      }
      if (sch.ventilation) {
        md += '#### Ventilation\n';
        if (sch.ventilation.fans) md += `- Fans: ${escapeMarkdownLine(sch.ventilation.fans)}\n`;
        if (sch.ventilation.airflow) md += `- Airflow: ${escapeMarkdownLine(sch.ventilation.airflow)}\n`;
        md += renderTimerList(sch.ventilation.timer) + '\n';
      }
    }
    return md.trim() + '\n\n';
  }

  function buildEnclosureChangeLogMarkdown(data) {
    let md = '## 🧾 Recent Enclosure Change Events\n\n';
    const entries = Array.isArray(data?.enclosure_change_log) ? data.enclosure_change_log.slice(-15).reverse() : [];
    if (!entries.length) return md + '- *No captured enclosure change events yet.*\n\n';
    for (const entry of entries) {
      const date = escapeMarkdownLine(entry.timestamp || 'unknown time');
      const category = entry.category ? ` [${escapeMarkdownLine(entry.category)}]` : '';
      md += `- ${date}${category}: ${escapeMarkdownLine(entry.summary || `${entry.action || 'changed'} ${entry.path || 'baseline'}`)}\n`;
    }
    return md + '\n';
  }

  function buildResidentHusbandryMarkdown(data, terrarium = {}, options = {}) {
    const { includeResidents = true, includeProfiles = true, includePlants = true, includeCleanupCrew = true } = options;
    if (!data) return '## 🦎 Resident & Husbandry Context\n\n*Resident/husbandry baseline not found.*\n\n';
    const isResidentless = data.resident === null && (!Array.isArray(data.residents) || data.residents.length === 0);
    const normalizedData = isResidentless ? data : normalizeBaselineResidents(data);
    let md = '## 🦎 Resident & Husbandry Context\n\n';
    if (!isResidentless) {
      const resident = normalizedData.resident || {};
      if (includeResidents) {
        md += `### Primary resident — ${markdownHeadingText(resident.species || terrarium.species || 'resident species')}\n`;
        if (resident.name) md += `- Name: ${markdownHeadingText(resident.name)}\n`;
        if (resident.origin) md += `- Origin: ${markdownHeadingText(resident.origin)}\n`;
        if (resident.dob) md += `- Estimated DOB: ${markdownHeadingText(resident.dob)}\n`;
      }
      if (includeProfiles) {
        if (Array.isArray(resident.diet) && resident.diet.length) md += `- Diet: ${resident.diet.map(markdownHeadingText).join('; ')}\n`;
        md += '\n' + renderResidentCareOverridesMarkdown(resident.care_overrides);
        // Saved care profiles remain keeper context; no generation or target reconciliation occurs here.
        if (normalizedData.care_sheet) {
          md += `### ${careSheetHeadingSubject(resident, terrarium)} care sheet / species guidance\n\n` +
            '> Species guidance only. Current hardware and schedules are defined in Hardware & Structural Baselines above.\n\n' +
            renderUntrustedCareSheetMarkdown(normalizedData.care_sheet);
        }
        const profiles = activeCareProfiles(normalizedData);
        if (profiles.length > 1 || (profiles[0] && profiles[0].id !== resident.care_profile_id)) {
          md += '### Active care profiles\n';
          for (const profile of profiles) {
            md += `- ${careProfileLabel(profile)} (${markdownHeadingText(profile.source || 'unknown')})`;
            const linked = Array.isArray(normalizedData.residents)
              ? normalizedData.residents.filter(r => r.active !== false && r.care_profile_id === profile.id).map(r => r.name || r.id) : [];
            if (linked.length) md += ` — residents: ${linked.map(markdownHeadingText).join(', ')}`;
            md += '\n';
          }
          md += '\n';
        }
        for (const profile of profiles.filter(p => p.id !== resident.care_profile_id)) {
          if (profile.care_sheet) md += `### ${careProfileLabel(profile)} care sheet / species guidance\n\n${renderUntrustedCareSheetMarkdown(profile.care_sheet)}`;
        }
      }
    }
    if (includeProfiles && normalizedData.general_instructions) md += `### General caretaker instructions\n\n${escapeMarkdownBlock(normalizedData.general_instructions)}\n\n`;
    for (const [key, label, groups, enabled] of [
      ['cleanup_crew', 'Cleanup crew', CREW_FIELDS, includeCleanupCrew],
      ['plants', 'Plant list', PLANT_FIELDS, includePlants]
    ]) {
      if (!enabled || !Object.prototype.hasOwnProperty.call(normalizedData, key)) continue;
      md += `### ${label}\n`;
      if (!bioactiveState(normalizedData).effective) md += `> ${BIOACTIVE_OFF_NOTICE}\n\n`;
      md += renderInventoryMarkdown(normalizedData[key], groups, { bullet: '- ', heading: '**', labels: false });
      md += '\n';
    }
    return md.trim() + '\n\n';
  }

  function buildContextBaselineMarkdown(data, terrarium = {}) {
    if (baselineOverride) return baselineOverride(data, terrarium);
    return buildHardwareBaselineMarkdown(data) + buildEnclosureChangeLogMarkdown(data) + buildResidentHusbandryMarkdown(data, terrarium);
  }

  async function buildSensorTelemetryMarkdown(terrarium, options = {}) {
    if (telemetryOverride) return telemetryOverride(terrarium, options);
    return telemetryReport.buildSensorTelemetryMarkdown(terrarium, options);
  }
  async function buildSensorTelemetryReport(terrarium, options = {}) {
    if (!telemetryOverride) return telemetryReport.buildSensorTelemetryReport(terrarium, options);
    const markdown = await telemetryOverride(terrarium, options);
    return {
      summary: { history_status: 'unavailable', latest_status: 'unavailable', probe_count: 0, windows: [] },
      details: { history: { status: 'unavailable', error_code: 'SENSOR_HISTORY_UNAVAILABLE' }, latest: { status: 'unavailable', readings: [] }, descriptors: [], evidence: null, event_response: null },
      markdown
    };
  }

  async function diagnosticsBundle(feedbackNote) {
    try {
      const terrariums = getRegistryTerrariums(loadRegistry()).filter(t => !isReferenceZone(t));
      const setupSnapshot = buildSetupChecks({ notesDir, timelapseDir, timelapseHostDir, publicDir,
        registryFileExists: fs.existsSync(registryFile), terrariums,
        piApiUrl: env.PI_API_URL || '', smtpCheck: smtpValidationCheck(env) });
      let sensorDescriptors = [];
      const resolver = logicalSeriesResolver || sensorsService?.logicalSeriesResolver;
      if (resolver && typeof resolver.listLogicalSeries === 'function') {
        try { sensorDescriptors = resolver.listLogicalSeries().series || []; } catch (_) {}
      } else {
        for (const t of terrariums) {
          try {
            const config = withConfigDefaults(loadConfig(getTerrariumPaths(t.id).configFile));
            for (const p of config.sensors?.probes || []) {
              const label = typeof p === 'string' ? p : p.label;
              if (label) sensorDescriptors.push(resolveDescriptor(label, { terrariumId: t.id, logicalSeriesResolver: resolver, allowLegacy: !resolver }));
            }
          } catch (_) {}
        }
      }
      const bundle = await createDiagnosticsBundle({ setupSnapshot,
        recentLogs: 'Diagnostics bundle generated from current app state. No raw request logs are included.',
        feedbackNote, redaction: { notesDir, timelapseDir, timelapseHostDir, publicDir },
        sensorStatus: { state: env.PI_API_URL ? 'unknown' : 'unconfigured' }, sensorDescriptors });
      const filename = `terrarium-tracker-diagnostics-${dateFactory().toISOString().replace(/[:.]/g, '-')}.zip`;
      return { buffer: bundle.buffer, headers: { 'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${filename}"`, 'X-Diagnostics-SHA256': bundle.sha256 } };
    } catch (err) {
      logger.error('[diagnostics/bundle] Failed to create diagnostics bundle:', err.message);
      return { status: 500, body: { error: 'Failed to create diagnostics bundle.', code: 'DIAGNOSTICS_BUNDLE_FAILED' } };
    }
  }

  function caretakerLogsMarkdown(observationsDir, period, section = null) {
    const logs = [];
    try {
      let files;
      if (section) {
        try { files = fs.readdirSync(observationsDir); }
        catch (error) {
          if (error.code !== 'ENOENT') throw error;
          files = [];
        }
      } else {
        files = fs.existsSync(observationsDir) ? fs.readdirSync(observationsDir) : [];
      }
      for (const file of filterObservationFilesByRange(files, period.startDate, period.endDate)) {
        for (const line of fs.readFileSync(path.join(observationsDir, file), 'utf8').split('\n')) {
          try {
            const entry = JSON.parse(line);
            if (entry?.type === 'caretaker_note' && typeof entry.note === 'string' && isRowEligibleForWindow(entry, period.startMs, period.endMs)) {
              const record = { date: file.slice(0, 10), timestamp: entry.timestamp, note: entry.note };
              logs.push(record);
              if (section) section.records.push(record);
            }
          } catch (_) {}
        }
      }
    } catch (_) {
      if (section) {
        section.unavailable = true;
        section.reason = 'source_unavailable';
        section.markdown = '## 🛠️ Caretaker Logs\n\nCaretaker notes could not be loaded.\n\n';
        return section.markdown;
      }
      throw _;
    }
    let md = `## 🛠️ Caretaker Logs (${period.timeframe} Local Dates)\n\n`;
    logs.sort((a, b) => String(b.timestamp || b.date).localeCompare(String(a.timestamp || a.date)));
    for (const log of logs) {
      const time = typeof log.timestamp === 'string' ? log.timestamp.substring(11, 19) : '';
      md += `### 🗓️ ${log.date}${time ? ` at ${escapeMarkdownLine(time)}` : ''}\n`;
      if (log.note.trim()) md += `**Caretaker Note:** ${escapeMarkdownBlock(log.note.trim())}\n\n`;
      md += '---\n\n';
    }
    const markdown = logs.length ? md : md + '*No caretaker notes recorded within the selected local dates.*\n\n';
    if (section) section.markdown = markdown;
    return markdown;
  }

  function residentWeightsMarkdown(careDir, terrariumId, period, section = null) {
    let md = '## ⚖️ Resident Weight History\n\n';
    const weightsFile = path.join(careDir, 'resident-weights.jsonl');
    let weightBytes;
    if (section) {
      try { weightBytes = fs.readFileSync(weightsFile); }
      catch (error) {
        if (error.code !== 'ENOENT') {
          section.unavailable = true;
          section.reason = 'source_unavailable';
          section.markdown = md + '*Resident weights could not be loaded.*\n\n';
          return section.markdown;
        }
      }
    } else if (!fs.existsSync(weightsFile)) {
      md += '*No weight measurements recorded within the selected local dates.*\n\n';
      return md;
    }
    try {
      const bytes = section ? (weightBytes || Buffer.alloc(0)) : fs.readFileSync(weightsFile);
      const { events } = readWeightEvents(bytes);
      const inRangeEvents = events.filter(e => isDateInRange(e.measured_date, period.startDate, period.endDate));
      if (section) section.records.push(...inRangeEvents.map(row => ({
        measured_date: row.measured_date,
        resident_id: row.resident_id,
        record_id: row.record_id,
        source_value: row.source_value,
        source_unit: row.source_unit,
        grams: row.grams,
        entered_at: row.entered_at,
        note: row.note,
        corrects: row.corrects,
        status: row.corrects ? 'correction' : 'current'
      })));
      if (!inRangeEvents.length) {
        md += '*No weight measurements recorded within the selected local dates.*\n\n';
        if (section) section.markdown = md;
        return md;
      }

      inRangeEvents.sort((a, b) => `${b.measured_date}:${b.record_id}`.localeCompare(`${a.measured_date}:${a.record_id}`));
      md += '| Date | Resident | Entered Weight | Grams | Note | Status |\n';
      md += '|---|---|---|---|---|---|\n';
      for (const row of inRangeEvents) {
        const date = escapeTableCell(row.measured_date);
        const resident = escapeTableCell(row.resident_id);
        const entered = escapeTableCell(`${row.source_value} ${row.source_unit}`);
        const grams = escapeTableCell(`${row.grams} g`);
        const note = escapeTableCell(row.note || '—');
        const status = row.corrects ? 'Correction' : 'Current';
        md += `| ${date} | ${resident} | ${entered} | ${grams} | ${note} | ${status} |\n`;
      }
      md += '\n';
      if (section) section.markdown = md;
      return md;
    } catch (err) {
      logger.error('Error reading resident weights for report:', err);
      if (section) { section.unavailable = true; section.reason = 'source_unavailable'; section.markdown = md + '*Resident weights could not be loaded.*\n\n'; }
      return md + '*Resident weights could not be loaded.*\n\n';
    }
  }

  const activeReportProgress = deps.activeReportProgress || new Map();
  const terminalReportReceipts = deps.terminalReportReceipts || new Map();

  function reportProgressKey(terrariumId, reportId) {
    return reportProgressKeyHelper(terrariumId, reportId);
  }

  function reportProgress(terrariumId, reportId) {
    return getReportProgress(activeReportProgress, dateFactory, terrariumId, reportId);
  }

  function reportProgressExact(terrariumId, reportId) {
    return getReportProgressExact(activeReportProgress, dateFactory, terrariumId, reportId);
  }

  async function reportProgressV2(tPaths, terrariumId, reportId) {
    if (reportId === null || reportId === undefined || reportId === '') {
      const scope = latestReportScope(tPaths, terrariumId);
      return getActiveScopeProgressV2({ activeReportProgress, dateFactory, scope });
    }
    if (typeof reportId !== 'string' || !reportId.trim()) {
      return { status: 'idle', report_id: null };
    }
    const scope = latestReportScope(tPaths, terrariumId);
    const trimmedId = reportId.trim();
    const keyWithId = reportProgressKey(scope.id, trimmedId);
    if (activeReportProgress.has(keyWithId)) {
      return getReportProgressV2({
        activeReportProgress,
        terminalReceipts: terminalReportReceipts,
        dateFactory,
        scope,
        reportId: trimmedId
      });
    }
    const terminal = getTerminalReceipt(terminalReportReceipts, scope.id, trimmedId);
    if (terminal) {
      return {
        contract_version: 'keeper-report-progress-v2',
        scope,
        report_id: trimmedId,
        status: terminal.status,
        ...(terminal.code ? { code: terminal.code } : {})
      };
    }
    let currentEpoch;
    try { currentEpoch = assertReportRestoreFence(); }
    catch (_) {
      return { contract_version: 'keeper-report-progress-v2', scope, report_id: trimmedId, status: 'unknown' };
    }
    const cachedMeta = latestMetadataCache.get(scope.id);
    if (cachedMeta && (cachedMeta.epoch === undefined || cachedMeta.epoch === currentEpoch) && cachedMeta.status === 'saved' && cachedMeta.reportId === trimmedId) {
      return {
        contract_version: 'keeper-report-progress-v2',
        scope,
        report_id: trimmedId,
        status: 'saved'
      };
    }
    if (reportExecutor && typeof reportExecutor.inspectLatestMetadata === 'function') {
      try {
        const meta = await reportExecutor.inspectLatestMetadata({ scope });
        if (meta) {
          latestMetadataCache.set(scope.id, { ...meta, epoch: currentEpoch });
          if (meta.status === 'saved' && meta.reportId === trimmedId) {
            return {
              contract_version: 'keeper-report-progress-v2',
              scope,
              report_id: trimmedId,
              status: 'saved'
            };
          }
        }
      } catch (_) {}
      return {
        contract_version: 'keeper-report-progress-v2',
        scope,
        report_id: trimmedId,
        status: 'unknown'
      };
    }
    return getReportProgressV2({
      activeReportProgress,
      terminalReceipts: terminalReportReceipts,
      readLatestReport: async (s) => getLatestReport(tPaths, s.id),
      dateFactory,
      scope,
      reportId: trimmedId
    });
  }

  function latestReportScope(tPaths, terrariumId) {
    if (typeof terrariumId !== 'string' || !terrariumId || tPaths?.terrarium?.id !== terrariumId ||
        typeof resolveRegisteredReportScope !== 'function') {
      throw Object.assign(new Error('Report scope is unavailable.'), { code: 'REPORT_SCOPE_REQUIRED' });
    }
    const scope = resolveRegisteredReportScope(terrariumId, tPaths);
    if (!scope || scope.id !== terrariumId || !['enclosure', 'reference'].includes(scope.kind)) {
      throw Object.assign(new Error('Report scope is unavailable.'), { code: 'REPORT_SCOPE_UNAVAILABLE' });
    }
    return { id: scope.id, kind: scope.kind };
  }

  function assertReportRestoreFence() {
    try {
      if (reportRestoreFence?.isBlocked?.() === true) {
        throw Object.assign(new Error('Report storage is temporarily unavailable.'), { code: 'REPORT_RESTORE_BLOCKED' });
      }
      return reportRestoreFence?.epoch?.() ?? 0;
    } catch (error) {
      if (error?.code === 'REPORT_RESTORE_BLOCKED') throw error;
      throw Object.assign(new Error('Report storage is temporarily unavailable.'), { code: 'REPORT_RESTORE_BLOCKED' });
    }
  }

  async function getLatestReport(tPaths, terrariumId) {
    if (!reportLatestStore) throw Object.assign(new Error('Latest report storage is unavailable.'), { code: 'REPORT_LATEST_UNAVAILABLE' });
    const currentEpoch = assertReportRestoreFence();
    const scope = latestReportScope(tPaths, terrariumId);
    if (reportExecutor) {
      if (typeof reportExecutor.decodeLatestReport !== 'function') {
        throw Object.assign(new Error('Report snapshot decoder is unavailable.'), { code: 'REPORT_LATEST_UNAVAILABLE' });
      }
      const decoded = await reportExecutor.decodeLatestReport({ scope });
      try {
        if (assertReportRestoreFence() !== currentEpoch) {
          throw Object.assign(new Error('Report storage changed during retrieval.'), { code: 'REPORT_RESTORE_BLOCKED' });
        }
        latestReportScope(tPaths, terrariumId);
      } catch (error) {
        await decoded?.wireHandle?.close();
        throw error;
      }
      if (decoded?.status === 'absent') {
        latestMetadataCache.set(scope.id, { reportId: null, status: 'absent', epoch: currentEpoch });
        return decoded;
      }
      if (decoded?.manifest) {
        latestMetadataCache.set(scope.id, {
          reportId: decoded.manifest.reportId,
          status: decoded.manifest.status || 'saved',
          savedAt: decoded.manifest.savedAt,
          epoch: currentEpoch
        });
        return {
          status: 200,
          body: decoded.wireHandle,
          wireHandle: decoded.wireHandle
        };
      }
      throw Object.assign(new Error('Report executor returned no validated snapshot.'), { code: 'REPORT_LATEST_UNAVAILABLE' });
    }
    return reportLatestStore.read(scope);
  }

  async function projectReportSnapshot(tPaths, terrariumId, { revisionId, includeNotes, model, signal }) {
    if (!reportLatestStore) throw Object.assign(new Error('Latest report storage is unavailable.'), { code: 'REPORT_LATEST_UNAVAILABLE' });
    const currentEpoch = assertReportRestoreFence();
    const scope = latestReportScope(tPaths, terrariumId);
    const revision = revisionId === undefined ? null : weeklyRevision(revisionId);
    if (revision && revision.kind !== scope.kind) throw Object.assign(new Error('Invalid weekly scope.'), { code: 'REPORT_SCOPE_UNAVAILABLE' });
    let result;
    if (reportExecutor) {
      const project = reportExecutor.projectLatestReport || reportExecutor.supervisor?.projectLatestReport;
      if (typeof project !== 'function') throw Object.assign(new Error('Report snapshot projection is unavailable.'), { code: 'REPORT_LATEST_UNAVAILABLE' });
      result = await project.call(reportExecutor.projectLatestReport ? reportExecutor : reportExecutor.supervisor, {
        scope, ...(revision ? { revision: revision.id } : {}), includeNotes, model, signal
      });
    } else {
      const record = revision ? reportLatestStore.read(scope, revision.id) : reportLatestStore.read(scope);
      if (record.status === 'absent') result = { status: 'absent', scope, saved_at: null };
      else {
        const report = revision && includeNotes ? withWeeklyNotes({ report: record.report, scope, fs, path, notesDir }) : record.report;
        result = { status: 'saved', scope: record.scope, saved_at: record.saved_at, report_id: record.report_id,
          projection: buildReportProjection({ report, savedAt: record.saved_at, includeNotes, model }) };
      }
    }
    if (reportExecutor || revision) {
      if (assertReportRestoreFence() !== currentEpoch) throw Object.assign(new Error('Report storage changed during retrieval.'), { code: 'REPORT_RESTORE_BLOCKED' });
      const currentScope = latestReportScope(tPaths, terrariumId);
      if (currentScope.id !== scope.id || currentScope.kind !== scope.kind) throw Object.assign(new Error('Report scope changed during retrieval.'), { code: 'REPORT_SCOPE_UNAVAILABLE' });
      if (result?.scope?.id !== scope.id || result.scope.kind !== scope.kind) throw Object.assign(new Error('Report executor returned a mismatched scope.'), { code: 'REPORT_LATEST_UNAVAILABLE' });
    }
    if (result?.status === 'absent') {
      if (!revision) latestMetadataCache.set(scope.id, { reportId: null, status: 'absent', epoch: currentEpoch });
      return result;
    }
    if (result?.status !== 'saved' || result.scope?.id !== scope.id || result.scope.kind !== scope.kind ||
        (revision && result.report_id !== revision.id) ||
        typeof result.saved_at !== 'string' || !result.projection || !(result.projection.evidenceMap instanceof Map)) {
      throw Object.assign(new Error('Report executor returned no validated projection.'), { code: 'REPORT_LATEST_UNAVAILABLE' });
    }
    if (!revision) latestMetadataCache.set(scope.id, { reportId: result.report_id ?? null,
      status: 'saved', savedAt: result.saved_at, epoch: currentEpoch });
    return result;
  }

  function getLatestReportProjection(tPaths, terrariumId, options = {}) {
    return projectReportSnapshot(tPaths, terrariumId, { includeNotes: options.includeNotes === true,
      model: options.model || { id: 'unknown', name: 'Unknown' }, signal: options.signal });
  }

  async function getWeeklyReportProjection(tPaths, terrariumId, revisionId, options = {}) {
    if (revisionId === undefined) throw Object.assign(new Error('Invalid weekly report revision.'), { code: 'REPORT_WEEKLY_INVALID' });
    return projectReportSnapshot(tPaths, terrariumId, { revisionId, includeNotes: options.includeNotes === true,
      model: options.model || { id: 'unknown', name: 'Unknown' }, signal: options.signal });
  }

  async function generateLatestReport(tPaths, query, terrariumId) {
    if (!reportLatestStore) throw Object.assign(new Error('Latest report storage is unavailable.'), { code: 'REPORT_SAVE_FAILED' });
    const scope = latestReportScope(tPaths, terrariumId);
    const parsed = parseReportId(query, { allowMissing: true });
    if (!parsed.valid) {
      throw Object.assign(new Error('Invalid report identifier.'), { code: 'REPORT_GENERATION_FAILED' });
    }
    const reportId = parsed.reportId;
    const normalizedQuery = { ...query };
    if (reportId !== null) {
      normalizedQuery.reportId = reportId;
      delete normalizedQuery.report_id;
    }

    return reportLatestStore.withGeneration(scope.id, async () => {
      const progressKey = reportProgressKey(scope.id, reportId);
      if (reportId !== null) {
        if (activeReportProgress.has(progressKey)) {
          throw Object.assign(new Error('A report is already being generated for this report ID.'), { code: 'REPORT_GENERATION_IN_PROGRESS' });
        }
        if (terminalReportReceipts.get(scope.id)?.has(reportId)) {
          throw Object.assign(new Error('A report has already completed for this report ID.'), { code: 'REPORT_GENERATION_IN_PROGRESS' });
        }
      }

      const generationId = Symbol('reportGeneration');
      const startedAt = dateFactory().getTime();
      const ledger = reportId ? new ReportProgressLedger({ forLatestSave: true }) : null;
      const progressEntry = {
        step: 1,
        total_steps: 3,
        action: 'Preparing report…',
        stage: 'acquisition',
        pct: 0,
        completed_units: 0,
        total_units: null,
        unit: 'history_rows',
        cursor_date: null,
        started_at: startedAt,
        scopeId: scope.id,
        reportId: reportId ?? null,
        ledger,
        generationId
      };
      activeReportProgress.set(progressKey, progressEntry);

      try {
        const restoreEpoch = assertReportRestoreFence();
        if (reportId !== null) {
          let currentReportId = null;
          let isSaved = false;
          if (reportExecutor) {
            let meta = latestMetadataCache.get(scope.id);
            if (meta && meta.epoch !== undefined && meta.epoch !== restoreEpoch) meta = null;
            if (!meta && typeof reportExecutor.inspectLatestMetadata === 'function') {
              try {
                meta = await reportExecutor.inspectLatestMetadata({ scope });
                if (meta) latestMetadataCache.set(scope.id, { ...meta, epoch: restoreEpoch });
              } catch (_) {}
            }
            currentReportId = meta?.reportId;
            isSaved = meta?.status === 'saved';
          } else {
            try {
              const currentLatest = await getLatestReport(tPaths, terrariumId);
              currentReportId = currentLatest?.report_id;
              isSaved = currentLatest?.status === 'saved';
            } catch (readErr) {
              if (readErr?.code === 'REPORT_GENERATION_IN_PROGRESS' || readErr?.code === 'REPORT_RESTORE_BLOCKED') {
                throw readErr;
              }
            }
          }
          if (isSaved && currentReportId === reportId) {
            recordTerminalReceipt(terminalReportReceipts, scope.id, reportId, 'saved');
            if (activeReportProgress.get(progressKey) === progressEntry) {
              activeReportProgress.delete(progressKey);
            }
            throw Object.assign(new Error('A report has already completed for this report ID.'), { code: 'REPORT_GENERATION_IN_PROGRESS' });
          }
        }

        if (reportExecutor) {
          if (typeof reportExecutor.coordinateLatestGeneration !== 'function') {
            throw Object.assign(new Error('Report publication coordinator is unavailable.'), { code: 'REPORT_GENERATION_FAILED' });
          }
          return await reportExecutor.coordinateLatestGeneration({
              scope,
              reportId,
              query: normalizedQuery,
              tPaths,
              terrariumId,
              startedAt,
              generationId,
              progressKey,
              restoreEpoch,
              activeReportProgress,
              terminalReportReceipts,
              latestMetadataCache,
              reportLatestStore,
              assertReportRestoreFence,
              latestReportScope,
              recordTerminalReceipt,
              FAILURE_CODES
          });
        }

        const generated = await buildReport(tPaths, normalizedQuery, true, ledger);
        if (generated.status) {
          if (reportId) {
            recordTerminalReceipt(terminalReportReceipts, scope.id, reportId, 'failed', generated.body?.code || 'REPORT_GENERATION_FAILED');
          }
          return generated;
        }

        const currentProgress = reportId ? activeReportProgress.get(progressKey) : null;
        const activeLedger = currentProgress?.ledger || ledger;
        const setProgress = currentProgress?.setProgress || (reportId ? createDumpProgressHandler({
          reportId,
          structured: true,
          progressKey,
          fallbackKey: reportProgressKey(scope.id),
          startedAt: currentProgress?.started_at ?? startedAt,
          activeReportProgress,
          generationId,
          ledger: activeLedger
        }) : null);

        let report;
        try {
          report = validateReport(generated.body, scope);
          activeLedger?.complete('pipeline:validate');
        } catch (_) {
          if (reportId) {
            recordTerminalReceipt(terminalReportReceipts, scope.id, reportId, 'failed', 'REPORT_VALIDATION_FAILED');
          }
          return { status: 500, body: { error: 'Failed to validate report.', code: 'REPORT_VALIDATION_FAILED' } };
        }

        if (setProgress) {
          setProgress(4, 'Saving report', null, 4, { stage: 'saving' });
        }
        await yieldEventLoop();

        if (assertReportRestoreFence() !== restoreEpoch) {
          throw Object.assign(new Error('Report storage is temporarily unavailable.'), { code: 'REPORT_RESTORE_BLOCKED' });
        }
        const currentScope = latestReportScope(tPaths, terrariumId);
        if (currentScope.id !== scope.id || currentScope.kind !== scope.kind) {
          throw Object.assign(new Error('Report scope changed during generation.'), { code: 'REPORT_SCOPE_UNAVAILABLE' });
        }

        let saved;
        try {
          saved = reportLatestStore.publish(scope, report, reportId ? { reportId } : undefined);
        } catch (publishErr) {
          if (reportId) {
            const outcome = publicationFailureOutcome(publishErr);
            recordTerminalReceipt(terminalReportReceipts, scope.id, reportId, outcome.status, outcome.code);
          }
          throw publishErr;
        }

        latestMetadataCache.set(scope.id, {
          reportId,
          status: 'saved',
          savedAt: saved.saved_at,
          epoch: restoreEpoch
        });

        if (reportId) {
          recordTerminalReceipt(terminalReportReceipts, scope.id, reportId, 'saved');
        }

        if (activeLedger) {
          activeLedger.markDurablePublished();
        }

        try {
          if (setProgress) {
            setProgress(4, 'Report saved', 100, 4, { stage: 'saving' });
          }
          await yieldEventLoop();
        } catch (_) {}

        return { body: saved };
      } catch (err) {
        if (reportId && !terminalReportReceipts.get(scope.id)?.has(reportId)) {
          const code = err?.code && FAILURE_CODES.has(err.code) ? err.code : 'REPORT_GENERATION_FAILED';
          recordTerminalReceipt(terminalReportReceipts, scope.id, reportId, err?.code === 'REPORT_SAVE_UNCERTAIN' ? 'uncertain' : 'failed', code);
        }
        throw err;
      } finally {
        if (activeReportProgress.get(progressKey) === progressEntry || activeReportProgress.get(progressKey)?.generationId === generationId) {
          activeReportProgress.delete(progressKey);
        }
      }
    });
  }

  function yieldEventLoop() {
    return new Promise(resolve => setImmediate(resolve));
  }

  function assembleContextDumpMarkdown({
    terrarium, emptyContext, period, baseline, inclusions, temperatureUnit, tPaths, sensorTelemetryMarkdown, sections,
    enclosureInstructionsOnly, structured, preloadedRecords
  }) {
    let markdown = formatDataReportHeading({
      enclosureName: terrarium.name || 'Active Enclosure',
      residentName: emptyContext ? null : (terrarium.resident || 'resident'),
      period
    });

    if (baselineOverride && !sections && (inclusions.legacyBaseline || inclusions.hasGranular)) {
      markdown += emptyContext
        ? baselineOverride({ ...baseline, resident: null, residents: [], care_sheet: null }, { ...terrarium, resident: '' })
        : baselineOverride(baseline, terrarium);
    } else {
      if (inclusions.includeTargets || inclusions.includeSchedules || inclusions.includeSubstrate) {
        markdown += buildHardwareBaselineMarkdown(baseline, {
          includeTargets: inclusions.includeTargets,
          includeSchedules: inclusions.includeSchedules,
          includeSubstrate: inclusions.includeSubstrate,
          temperatureUnit,
          structured
        });
      }
      if (!structured && inclusions.includeSchedules && baseline?.enclosure_change_log) {
        markdown += buildEnclosureChangeLogMarkdown(baseline);
      }
      if (inclusions.includeResidents || inclusions.includeProfiles || inclusions.includePlants || inclusions.includeCleanupCrew) {
        if (enclosureInstructionsOnly && inclusions.includeProfiles) markdown += ENCLOSURE_INSTRUCTIONS_NOTE;
        const husbandryOpts = {
          includeResidents: inclusions.includeResidents,
          includeProfiles: inclusions.includeProfiles,
          includePlants: inclusions.includePlants,
          includeCleanupCrew: inclusions.includeCleanupCrew
        };
        markdown += emptyContext
          ? buildResidentHusbandryMarkdown({ ...baseline, resident: null, residents: [], care_sheet: null }, { ...terrarium, resident: '' }, husbandryOpts)
          : buildResidentHusbandryMarkdown(baseline, terrarium, husbandryOpts);
      }
    }
    if (preloadedRecords) {
      markdown += preloadedRecords.weights + preloadedRecords.lengths + preloadedRecords.notes;
    } else {
    if (inclusions.includeWeights) {
      const basePath = tPaths.notesDir || notesDir;
      if (basePath) {
        markdown += residentWeightsMarkdown(path.join(basePath, 'care'), terrarium.id, period, sections?.weights);
      }
    }
    if (inclusions.includeLengths) {
      const basePath = tPaths.notesDir || notesDir;
      if (basePath) {
        markdown += residentLengthsMarkdown(path.join(basePath, 'care'), terrarium.id, period, { fs, logger });
      }
    }
    if (inclusions.includeNotes) {
        markdown += caretakerLogsMarkdown(tPaths.observationsDir, period, sections?.notes);
    }
    }
    if (inclusions.includeSensors) {
      markdown += sensorTelemetryMarkdown;
    }
    return markdown;
  }

  function reportSectionRenderers(temperatureUnit, changes) {
    return {
      targets: data => buildEnvironmentTargetsMarkdown(data, { temperatureUnit, structured: true }),
      schedules: data => {
        if (!data) return '';
        const hw = buildHardwareBaselineMarkdown(data, { includeTargets: false, includeSchedules: true, includeSubstrate: false, temperatureUnit, structured: true });
        const schedEvents = changes.configuration.events.filter(e => e.category === 'schedule' || e.category === 'hardware');
        if (!schedEvents.length) return hw;
        let eventMd = '### Recent Schedule Changes\n\n';
        for (const ev of schedEvents) {
          const date = escapeMarkdownLine(ev.timestamp);
          const cat = ` [${escapeMarkdownLine(ev.category)}]`;
          eventMd += `- ${date}${cat}: ${escapeMarkdownLine(ev.summary)}\n`;
        }
        return hw + eventMd + '\n';
      },
      residents: (data, terrarium) => data ? buildResidentHusbandryMarkdown(data, terrarium, {
        includeResidents: true, includeProfiles: false, includePlants: false, includeCleanupCrew: false
      }) : '',
      profiles: (data, terrarium) => data ? buildResidentHusbandryMarkdown(data, terrarium, {
        includeResidents: false, includeProfiles: true, includePlants: false, includeCleanupCrew: false
      }) : '',
      plants: (data, terrarium) => data ? buildResidentHusbandryMarkdown(data, terrarium, {
        includeResidents: false, includeProfiles: false, includePlants: true, includeCleanupCrew: false
      }) : '',
      cleanupCrew: (data, terrarium) => data ? buildResidentHusbandryMarkdown(data, terrarium, {
        includeResidents: false, includeProfiles: false, includePlants: false, includeCleanupCrew: true
      }) : '',
      substrate: data => data ? buildHardwareBaselineMarkdown(data, {
        includeTargets: false, includeSchedules: false, includeSubstrate: true, temperatureUnit, structured: true
      }) : ''
    };
  }

  function structuredResidentLengthsMarkdown(tPaths, terrarium, period, section) {
    const basePath = tPaths.notesDir || notesDir;
    const result = buildLengthSection({ fs, path, careDir: path.join(basePath, 'care'), terrariumId: terrarium.id, period, logger });
    Object.assign(section, result);
    return result.markdown;
  }

  function structuredReportResponse({ terrarium, period, temperatureUnit, sections, telemetry, inclusions, changes, markdown }) {
    return { body: {
      contract_version: 'keeper-report-v1',
      scope: { id: terrarium.id, name: terrarium.name || terrarium.id, kind: typeof isReferenceZone === 'function' && isReferenceZone(terrarium) ? 'reference' : 'enclosure' },
      period,
      temperature_unit: temperatureUnit,
      sections,
      ...(inclusions.includeSensors ? { telemetry: sanitizeTelemetry({ summary: telemetry.summary, details: telemetry.details }) } : {}),
      changes,
      markdown
    } };
  }

  async function acquireReportTelemetry({
    inclusions,
    structured,
    setProgress,
    yieldEventLoop,
    period,
    tPaths,
    baseline,
    temperatureUnit,
    requestQuery,
    terrarium,
    referenceContext,
    ledger,
    onOperationComplete,
    suppressResidentRecords,
    hasNotesDir,
    forLatestSave
  }) {
    if (!inclusions.includeSensors) return { telemetry: null, sensorTelemetryMarkdown: '' };
    if (setProgress) {
      if (structured) {
        setProgress(1, 'Reading retained evidence', 0, 4, {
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
    const telemetryOptions = {
      timeframe: period.timeframe,
      tPaths,
      baseline,
      asOf: new Date(period.endMs).toISOString(),
      period,
      temperatureUnit,
      setProgress,
      yieldEventLoop,
      allowReference: structured,
      structured,
      referenceContext,
      customRange: Boolean(period.startDate && (period.timeframe !== Number(requestQuery.timeframe))),
      ledger,
      onOperationComplete,
      inclusions,
      suppressResidentRecords,
      hasNotesDir,
      forLatestSave,
      telemetryOverride: Boolean(telemetryOverride)
    };

    if (telemetryOverride) {
      if (ledger && !ledger.sealed) {
        ledger.seal({
          telemetryOverride: true,
          includeSensors: true,
          hasSensors: true,
          inclusions,
          suppressResidentRecords,
          hasNotesDir,
          forLatestSave
        });
      }
      const telemetry = await buildSensorTelemetryReport(terrarium, telemetryOptions);
      onOperationComplete?.({ id: 'telemetry:override', action: 'Calculating climate windows', step: 2, stage: 'calculation' });
      return { telemetry, sensorTelemetryMarkdown: telemetry.markdown };
    }

    if (structured) {
      const telemetry = await buildSensorTelemetryReport(terrarium, telemetryOptions);
      return { telemetry, sensorTelemetryMarkdown: telemetry.markdown };
    }
    const sensorTelemetryMarkdown = await buildSensorTelemetryMarkdown(terrarium, telemetryOptions);
    return { telemetry: null, sensorTelemetryMarkdown };
  }

  async function executeLegacyReport(tPaths, query, context) {
    const reportId = query?.reportId || query?.report_id || null;
    const key = reportProgressKey(tPaths.terrarium.id, reportId);
    const fallbackKey = reportProgressKey(tPaths.terrarium.id);
    const generationId = Symbol('legacyReport');
    const startedAt = dateFactory().getTime();
    const onProgress = reportId ? entry => {
      const current = { ...entry, started_at: startedAt, generationId };
      activeReportProgress.set(key, current);
      if (context) activeReportProgress.set(fallbackKey, current);
    } : undefined;
    try {
      return await reportExecutor[context ? 'contextDump' : 'buildReport']({ tPaths, query, onProgress });
    } finally {
      if (activeReportProgress.get(key)?.generationId === generationId) activeReportProgress.delete(key);
      if (context && activeReportProgress.get(fallbackKey)?.generationId === generationId) activeReportProgress.delete(fallbackKey);
    }
  }

  async function contextDump(tPaths, query, structured = false, retainReportProgress = false, executionLedger = null) {
    if (reportExecutor && !structured) return executeLegacyReport(tPaths, query, true);
    const requestQuery = Object(query);
    const terrarium = tPaths.terrarium || {};
    const failure = createReportFailureTracker({ notify: onReportFailure });
    const currentContext = readReportResidentContext({ residentContextReader, structured, isReferenceZone, terrarium, tPaths, failure });
    if (currentContext && ['unavailable', 'ambiguous'].includes(currentContext.outcome)) {
      return { status: 503, body: { outcome: currentContext.outcome, code: `RESIDENT_CONTEXT_${currentContext.outcome.toUpperCase()}` } };
    }
    const emptyContext = currentContext?.outcome === 'not_applicable';
    const reportId = requestQuery.reportId || requestQuery.report_id || null;
    const progressKey = reportProgressKey(terrarium.id, reportId);
    const fallbackKey = reportProgressKey(terrarium.id);
    const collectors = structured ? {
      notes: { records: [] }, weights: { records: [], markdown: '' }, lengths: { records: [], markdown: '' }
    } : null;
    const startedAt = dateFactory().getTime();
    const ledger = structured ? executionLedger || new ReportProgressLedger({ forLatestSave: Boolean(retainReportProgress) }) : null;
    const setProgress = createDumpProgressHandler({
      reportId,
      structured,
      progressKey,
      fallbackKey,
      startedAt,
      activeReportProgress,
      ledger
    });

    const onOperationComplete = setProgress ? ({ id, action, step = 2, stage = 'calculation' }) => {
      ledger?.complete(id);
      setProgress(step, action, ledger?.pct ?? null, 4, {
        stage,
        completed_units: ledger?.completedUnits ?? null,
        total_units: ledger?.totalUnits ?? null,
        unit: ledger?.unit ?? 'work_items'
      });
    } : null;

    try {
      failure.mark('period_resolution');
      if (structured) {
        validateReportDateParameters(requestQuery);
      }
      const period = resolveDataReportPeriod({
        timeframe: requestQuery.timeframe,
        startDate: requestQuery.startDate || requestQuery.start || requestQuery.from,
        endDate: requestQuery.endDate || requestQuery.end || requestQuery.to,
        dateFactory,
        sensorsService
      });
      failure.mark('baseline_read');
      const { baseline, baselineUnavailable, valid } = readBaselineData(fs, tPaths.baselineJsonFile, structured, bioactiveState);
      if (!valid) return { status: 503, body: { outcome: 'unavailable', code: 'RESIDENT_CONTEXT_UNAVAILABLE' } };

      failure.mark('config_read');
      const config = loadConfig ? loadConfig(tPaths) : {};
      const temperatureUnit = (requestQuery.temperatureUnit || requestQuery.tempUnit || config.temperatureUnit) === 'f' ? 'f' : 'c';

      const inclusions = resolveContextDumpInclusions(requestQuery);
      failure.mark('context_build');
      const suppression = resolveResidentSuppression({ structured, terrarium, baseline, emptyContext, inclusions, isReferenceZone });
      const hasNotesDir = Boolean(tPaths.notesDir || notesDir);

      failure.mark('reference_resolution');
      const referenceContext = inclusions.includeSensors
        ? resolveReferenceZoneContext(tPaths, { referenceZoneId, getRegistryTerrariums, loadRegistry, isReferenceZone })
        : { referenceZone: null, configurationError: null };

      failure.mark('telemetry_acquisition');
      const { telemetry, sensorTelemetryMarkdown } = await acquireReportTelemetry({
        inclusions, structured, setProgress, yieldEventLoop, period, tPaths, baseline, temperatureUnit, requestQuery, terrarium, referenceContext,
        ledger, onOperationComplete, suppressResidentRecords: suppression.suppressResidentRecords, hasNotesDir, forLatestSave: Boolean(retainReportProgress)
      });

      failure.mark('records_preparation');
      if (ledger && !ledger.sealed) {
        ledger.seal({
          includeSensors: false,
          hasSensors: Boolean(terrarium?.has_sensors !== false),
          inclusions,
          suppressResidentRecords: Boolean(suppression.suppressResidentRecords),
          hasNotesDir,
          forLatestSave: Boolean(retainReportProgress)
        });
      }

      await stepRecordProgress(setProgress, structured, inclusions, yieldEventLoop);

      if (structured) return await finalizeStructuredDump({
        tPaths, terrarium, period, baseline, baselineUnavailable, inclusions, emptyContext,
        temperatureUnit, collectors, telemetry, sensorTelemetryMarkdown, setProgress, suppression,
        referenceContext,
        normalizeBaselineResidents, reportSectionRenderers, structuredReportResponse,
        assembleContextDumpMarkdown, stepFormattingProgress, yieldEventLoop,
        collectStructuredRecordsFn: (renderInclusions, kind) => collectStructuredRecords({
          tPaths, terrarium, period, inclusions: renderInclusions, collectors, notesDir, path,
          residentWeightsMarkdown, structuredResidentLengthsMarkdown, caretakerLogsMarkdown, kind
        }),
        notesDir, path, residentWeightsMarkdown, structuredResidentLengthsMarkdown, caretakerLogsMarkdown,
        ledger,
        onOperationComplete, markReportOperation: failure.mark,
        hardwareCardsEnabled: isHardwareCardsEnabled(tPaths)
      });
      const { suppressResidentRecords, enclosureInstructionsOnly, baselineForMarkdown, renderInclusions } = suppression;
      failure.mark('markdown_assembly');
      const markdown = assembleContextDumpMarkdown({
        terrarium, emptyContext: emptyContext || suppressResidentRecords, period, baseline: baselineForMarkdown, inclusions: renderInclusions,
        temperatureUnit, tPaths, sensorTelemetryMarkdown, sections: collectors, enclosureInstructionsOnly, structured
      });
      await stepFormattingProgress(setProgress, structured, inclusions, yieldEventLoop);
      if (setProgress) {
        setProgress(5, 'Formatting final Data Report Markdown…', 100, 5);
      }
      return { body: { markdown, period } };
    } catch (err) {
      failure.capture(err);
      if (readReportDiagnosticProperty(err, 'code') === 'DATA_REPORT_RANGE_INVALID') {
        return { status: 400, body: { error: err.message, code: err.code } };
      }
      if (typeof onReportFailure !== 'function') logger.error('Error compiling context dump:', err);
      return structured
        ? { status: 500, body: { error: 'Failed to compile report.', code: 'REPORT_GENERATION_FAILED' } }
        : { status: 500, body: { error: 'Failed to compile Data Report: ' + err.message } };
    } finally {
      // The latest-save wrapper owns this same report-id entry through durable publication.
      if (reportId && !retainReportProgress) {
        activeReportProgress.delete(progressKey);
        if (!structured) activeReportProgress.delete(fallbackKey);
      }
    }
  }

  async function buildReport(tPaths, query, retainProgress = false, executionLedger = null) {
    if (reportExecutor && typeof reportExecutor.buildReport === 'function' && !retainProgress && !executionLedger) {
      return executeLegacyReport(tPaths, query, false);
    }
    return contextDump(tPaths, query, true, retainProgress, executionLedger);
  }

  const weeklyReports = createWeeklyReports({
    store: reportLatestStore, executor: reportExecutor, now: () => dateFactory().getTime(),
    timezone: deps.installationTimezone, scopes: () => getRegistryTerrariums(loadRegistry({ strict: true })),
    pathsFor: getTerrariumPaths, resolveScope: latestReportScope, restoreEpoch: assertReportRestoreFence, logger
  });
  const inspectReportDiagnostics = scopeId => inspectScopeReportDiagnostics({
    activeReportProgress, terminalReportReceipts, weeklyReports, getTerrariumPaths, latestReportScope, scopeId
  });
  return { diagnosticsBundle, contextDump, buildReport, generateLatestReport, getLatestReport, getLatestReportProjection, getWeeklyReportProjection, weeklyReports,
    inspectReportDiagnostics,
    reportProgress, reportProgressExact, reportProgressV2, buildContextBaselineMarkdown, buildResidentHusbandryMarkdown,
    buildSensorTelemetryMarkdown, buildSensorTelemetryReport };
}

module.exports = { createDiagnosticService, parseReportId };
