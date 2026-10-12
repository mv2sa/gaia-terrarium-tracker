'use strict';

const { resolveDescriptor } = require('../sensor-series-adapters');
const { bioactiveState, BIOACTIVE_OFF_NOTICE } = require('../bioactive');
const { renderInventoryMarkdown, SOIL_FIELDS, CREW_FIELDS, PLANT_FIELDS } = require('../inventory-markdown');
const { createDiagnosticTelemetryReport } = require('../diagnostic-telemetry');
const { readWeightEvents } = require('../resident-weight-ledger');
const { residentLengthsMarkdown } = require('../resident-length-report');
const { resolveDataReportPeriod, escapeMarkdownLine, escapeTableCell, escapeMarkdownBlock, isRowEligibleForWindow,
  isDateInRange, formatDataReportHeading, filterObservationFilesByRange } = require('../data-report-period');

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
    normalizeBaselineResidents, formatScheduleEntry, formatChangeValue, cameraLocationLabel,
    renderResidentCareOverridesMarkdown, renderUntrustedCareSheetMarkdown, activeCareProfiles,
    careProfileLabel, careSheetHeadingSubject, markdownHeadingText,
    piClient, referenceZoneId, getSensorTerrariumParam, dateFactory = () => new Date(),
    sensorsService, logicalSeriesResolver, residentContextReader, logger
  } = deps;
  const telemetryReport = createDiagnosticTelemetryReport({
    sensorsService, piClient, logicalSeriesResolver, isReferenceZone, getRegistryTerrariums,
    referenceZoneId, getSensorTerrariumParam, dateFactory
  });

  function renderTimerList(entries) {
    return Array.isArray(entries) && entries.length
      ? entries.map(entry => {
        const text = entry && typeof entry === 'object'
          ? formatScheduleEntry(entry) || formatChangeValue(entry) : formatChangeValue(entry);
        return `- ${escapeMarkdownLine(text)}\n`;
      }).join('') : '- Not configured\n';
  }

  function buildEnvironmentTargetsMarkdown(data, options) {
    const targets = data?.environment_targets;
    if (!targets) return '';
    const isF = options?.temperatureUnit === 'f';
    const unitLabel = isF ? '°F' : '°C';
    const fmt = c => {
      if (!isF) return c;
      const f = (Number(c) * 9 / 5) + 32;
      const nearest = Math.round(f);
      return Math.abs(f - nearest) < 0.09 ? nearest : Math.round(f * 10) / 10;
    };
    const md = '### Environmental Target Ranges\n\n';
    const lines = [];
    if (targets.temperature_day?.min_c != null && targets.temperature_day?.max_c != null) {
      lines.push(`- Day temperature: ${fmt(targets.temperature_day.min_c)}–${fmt(targets.temperature_day.max_c)} ${unitLabel}`);
    }
    if (targets.temperature_night?.min_c != null && targets.temperature_night?.max_c != null) {
      lines.push(`- Night temperature: ${fmt(targets.temperature_night.min_c)}–${fmt(targets.temperature_night.max_c)} ${unitLabel}`);
    }
    if (targets.temperature_basking?.min_c != null && targets.temperature_basking?.max_c != null) {
      lines.push(`- Basking temperature: ${fmt(targets.temperature_basking.min_c)}–${fmt(targets.temperature_basking.max_c)} ${unitLabel}`);
    }
    if (targets.humidity_day?.min_pct != null && targets.humidity_day?.max_pct != null) {
      lines.push(`- Day humidity: ${targets.humidity_day.min_pct}–${targets.humidity_day.max_pct}% RH`);
    }
    if (targets.humidity_night?.min_pct != null && targets.humidity_night?.max_pct != null) {
      lines.push(`- Night humidity: ${targets.humidity_night.min_pct}–${targets.humidity_night.max_pct}% RH`);
    }
    if (!lines.length) return '';
    return md + lines.join('\n') + '\n\n';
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

  function caretakerLogsMarkdown(observationsDir, period) {
    const logs = [];
    if (fs.existsSync(observationsDir)) {
      for (const file of filterObservationFilesByRange(fs.readdirSync(observationsDir), period.startDate, period.endDate)) {
        for (const line of fs.readFileSync(path.join(observationsDir, file), 'utf8').split('\n')) {
          try {
            const entry = JSON.parse(line);
            if (entry?.type === 'caretaker_note' && typeof entry.note === 'string' && isRowEligibleForWindow(entry, period.startMs, period.endMs)) {
              logs.push({ date: file.slice(0, 10), timestamp: entry.timestamp, note: entry.note });
            }
          } catch (_) {}
        }
      }
    }
    let md = `## 🛠️ Caretaker Logs (${period.timeframe} Local Dates)\n\n`;
    logs.sort((a, b) => String(b.timestamp || b.date).localeCompare(String(a.timestamp || a.date)));
    for (const log of logs) {
      const time = typeof log.timestamp === 'string' ? log.timestamp.substring(11, 19) : '';
      md += `### 🗓️ ${log.date}${time ? ` at ${escapeMarkdownLine(time)}` : ''}\n`;
      if (log.note.trim()) md += `**Caretaker Note:** ${escapeMarkdownBlock(log.note.trim())}\n\n`;
      md += '---\n\n';
    }
    return logs.length ? md : md + '*No caretaker notes recorded within the selected local dates.*\n\n';
  }

  function residentWeightsMarkdown(careDir, terrariumId, period) {
    let md = '## ⚖️ Resident Weight History\n\n';
    const weightsFile = path.join(careDir, 'resident-weights.jsonl');
    if (!fs.existsSync(weightsFile)) return md + '*No weight measurements recorded within the selected local dates.*\n\n';
    try {
      const bytes = fs.readFileSync(weightsFile);
      const { events } = readWeightEvents(bytes);
      const inRangeEvents = events.filter(e => isDateInRange(e.measured_date, period.startDate, period.endDate));
      if (!inRangeEvents.length) return md + '*No weight measurements recorded within the selected local dates.*\n\n';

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
      return md + '\n';
    } catch (err) {
      logger.error('Error reading resident weights for report:', err);
      return md + '*Resident weights could not be loaded.*\n\n';
    }
  }

  const activeReportProgress = new Map();

  function reportProgressKey(terrariumId, reportId) {
    if (reportId) return `${terrariumId}:${reportId}`;
    return String(terrariumId);
  }

  function reportProgress(terrariumId, reportId) {
    const keyWithId = reportProgressKey(terrariumId, reportId);
    const keyGeneral = reportProgressKey(terrariumId);
    const record = activeReportProgress.get(keyWithId) || activeReportProgress.get(keyGeneral);
    if (!record) return { status: 'idle' };
    const now = dateFactory().getTime();
    return {
      status: 'generating',
      step: record.step,
      total_steps: record.total_steps,
      action: record.action,
      pct: record.pct,
      elapsed_ms: Math.max(0, now - record.started_at)
    };
  }

  function yieldEventLoop() {
    return new Promise(resolve => setImmediate(resolve));
  }

  function assembleContextDumpMarkdown({
    terrarium, emptyContext, period, baseline, inclusions, temperatureUnit, tPaths, sensorTelemetryMarkdown
  }) {
    let markdown = formatDataReportHeading({
      enclosureName: terrarium.name || 'Active Enclosure',
      residentName: emptyContext ? null : (terrarium.resident || 'resident'),
      period
    });

    if (baselineOverride && (inclusions.legacyBaseline || inclusions.hasGranular)) {
      markdown += emptyContext
        ? baselineOverride({ ...baseline, resident: null, residents: [], care_sheet: null }, { ...terrarium, resident: '' })
        : baselineOverride(baseline, terrarium);
    } else {
      if (inclusions.includeTargets || inclusions.includeSchedules || inclusions.includeSubstrate) {
        markdown += buildHardwareBaselineMarkdown(baseline, {
          includeTargets: inclusions.includeTargets,
          includeSchedules: inclusions.includeSchedules,
          includeSubstrate: inclusions.includeSubstrate,
          temperatureUnit
        });
      }
      if (inclusions.includeSchedules && baseline?.enclosure_change_log) {
        markdown += buildEnclosureChangeLogMarkdown(baseline);
      }
      if (inclusions.includeResidents || inclusions.includeProfiles || inclusions.includePlants || inclusions.includeCleanupCrew) {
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
    if (inclusions.includeWeights) {
      const basePath = tPaths.notesDir || notesDir;
      if (basePath) {
        markdown += residentWeightsMarkdown(path.join(basePath, 'care'), terrarium.id, period);
      }
    }
    if (inclusions.includeLengths) {
      const basePath = tPaths.notesDir || notesDir;
      if (basePath) {
        markdown += residentLengthsMarkdown(path.join(basePath, 'care'), terrarium.id, period, { fs, logger });
      }
    }
    if (inclusions.includeNotes) {
      markdown += caretakerLogsMarkdown(tPaths.observationsDir, period);
    }
    if (inclusions.includeSensors) {
      markdown += sensorTelemetryMarkdown;
    }
    return markdown;
  }

  async function contextDump(tPaths, query) {
    const requestQuery = Object(query);
    const terrarium = tPaths.terrarium || {};
    const currentContext = residentContextReader?.enabled ? residentContextReader.current(tPaths) : null;
    if (currentContext && ['unavailable', 'ambiguous'].includes(currentContext.outcome)) {
      return { status: 503, body: { outcome: currentContext.outcome, code: `RESIDENT_CONTEXT_${currentContext.outcome.toUpperCase()}` } };
    }
    const emptyContext = currentContext?.outcome === 'not_applicable';
    const reportId = requestQuery.reportId || requestQuery.report_id || null;
    const progressKey = reportProgressKey(terrarium.id, reportId);
    const fallbackKey = reportProgressKey(terrarium.id);
    const startedAt = dateFactory().getTime();
    const setProgress = reportId ? (step, action, pct, totalSteps = 5) => {
      const entry = {
        step,
        total_steps: totalSteps,
        action,
        pct,
        started_at: startedAt
      };
      activeReportProgress.set(progressKey, entry);
      activeReportProgress.set(fallbackKey, entry);
    } : null;

    try {
      const period = resolveDataReportPeriod({
        timeframe: requestQuery.timeframe,
        startDate: requestQuery.startDate || requestQuery.start || requestQuery.from,
        endDate: requestQuery.endDate || requestQuery.end || requestQuery.to,
        dateFactory,
        sensorsService
      });
      const baseline = fs.existsSync(tPaths.baselineJsonFile) ? JSON.parse(fs.readFileSync(tPaths.baselineJsonFile, 'utf8')) : null;
      if (baseline && !bioactiveState(baseline).valid) return { status: 503, body: { outcome: 'unavailable', code: 'RESIDENT_CONTEXT_UNAVAILABLE' } };

      const config = loadConfig ? loadConfig(tPaths) : {};
      const temperatureUnit = (requestQuery.temperatureUnit || requestQuery.tempUnit || config.temperatureUnit) === 'f' ? 'f' : 'c';

      const inclusions = resolveContextDumpInclusions(requestQuery);

      let sensorTelemetryMarkdown = '';
      if (inclusions.includeSensors) {
        if (setProgress) {
          setProgress(1, 'Querying historical sensor telemetry from authority database…', 5);
          await yieldEventLoop();
        }
        sensorTelemetryMarkdown = await buildSensorTelemetryMarkdown(terrarium, {
          timeframe: period.timeframe,
          tPaths,
          baseline,
          asOf: new Date(period.endMs).toISOString(),
          period,
          temperatureUnit,
          setProgress,
          yieldEventLoop
        });
      }

      if (setProgress) {
        setProgress(inclusions.includeSensors ? 5 : 1, 'Compiling enclosure records and formatting final Data Report…', inclusions.includeSensors ? 90 : 50, inclusions.includeSensors ? 5 : 2);
        await yieldEventLoop();
      }

      const markdown = assembleContextDumpMarkdown({
        terrarium, emptyContext, period, baseline, inclusions, temperatureUnit, tPaths, sensorTelemetryMarkdown
      });
      if (setProgress) setProgress(inclusions.includeSensors ? 5 : 2, 'Formatting final Data Report Markdown…', 100, inclusions.includeSensors ? 5 : 2);
      return { body: { markdown, period } };
    } catch (err) {
      if (err.code === 'DATA_REPORT_RANGE_INVALID') {
        return { status: 400, body: { error: err.message, code: err.code } };
      }
      logger.error('Error compiling context dump:', err);
      return { status: 500, body: { error: 'Failed to compile Data Report: ' + err.message } };
    } finally {
      if (reportId) {
        activeReportProgress.delete(progressKey);
        activeReportProgress.delete(fallbackKey);
      }
    }
  }

  return { diagnosticsBundle, contextDump, reportProgress, buildContextBaselineMarkdown, buildResidentHusbandryMarkdown, buildSensorTelemetryMarkdown };
}

module.exports = { createDiagnosticService };
