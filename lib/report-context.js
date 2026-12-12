'use strict';

const { reportNumber, attachDisplayMetadata } = require('./report-presentation');
const { buildReportChanges, buildReportChangesAsync } = require('./report-changes');
const { renderReportChangesMarkdown } = require('./report-changes-markdown');
const { buildReportSections } = require('./report-model');
const { withReportRapidChanges } = require('./report-rapid-changes');

function readReportResidentContext({ residentContextReader, structured, isReferenceZone, terrarium, tPaths, failure }) {
  failure.mark('resident_context');
  try {
    return residentContextReader?.enabled && !(structured && typeof isReferenceZone === 'function' && isReferenceZone(terrarium))
      ? residentContextReader.current(tPaths)
      : null;
  } catch (error) { failure.capture(error); throw error; }
}

function buildEnvironmentTargetsMarkdown(data, options = {}) {
  const targets = data?.environment_targets;
  if (!targets) return '';
  const isF = options?.temperatureUnit === 'f';
  const isStructured = Boolean(options?.structured);
  const unitLabel = isF ? '°F' : '°C';
  const md = '### Environmental Target Ranges\n\n';
  const lines = [];

  const fmt = c => {
    if (c == null || !Number.isFinite(Number(c))) return 'Not recorded';
    if (isStructured) {
      const converted = isF ? (Number(c) * 9 / 5) + 32 : Number(c);
      return reportNumber(converted, { thresholds: [] });
    }
    if (!isF) return c;
    const f = (Number(c) * 9 / 5) + 32;
    const nearest = Math.round(f);
    return Math.abs(f - nearest) < 0.09 ? nearest : Math.round(f * 10) / 10;
  };

  if (!isStructured) {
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
      const range = targets.humidity_day;
      lines.push(`- Day humidity: ${range.min_pct}–${range.max_pct}% RH`);
    }
    if (targets.humidity_night?.min_pct != null && targets.humidity_night?.max_pct != null) {
      const range = targets.humidity_night;
      lines.push(`- Night humidity: ${range.min_pct}–${range.max_pct}% RH`);
    }
    if (!lines.length) return '';
    return md + lines.join('\n') + '\n\n';
  }

  const formatTempTargetLine = (label, band) => {
    if (!band || typeof band !== 'object') return null;
    const hasMin = band.min_c != null && typeof band.min_c === 'number' && Number.isFinite(band.min_c);
    const hasMax = band.max_c != null && typeof band.max_c === 'number' && Number.isFinite(band.max_c);
    if (hasMin && hasMax) {
      return `- ${label}: ${fmt(band.min_c)}–${fmt(band.max_c)} ${unitLabel}`;
    }
    if (hasMin) {
      return `- ${label}: Minimum ${fmt(band.min_c)} ${unitLabel}; maximum Not configured`;
    }
    if (hasMax) {
      return `- ${label}: Minimum Not configured; maximum ${fmt(band.max_c)} ${unitLabel}`;
    }
    return null;
  };

  const hasModernDay = targets.humidity_day != null && typeof targets.humidity_day === 'object';
  const hasModernNight = targets.humidity_night != null && typeof targets.humidity_night === 'object';
  const hasLegacyHumidity = targets.humidity != null && typeof targets.humidity === 'object';
  const bandDay = hasModernDay ? targets.humidity_day : (hasLegacyHumidity ? targets.humidity : null);
  const bandNight = hasModernNight ? targets.humidity_night : (hasLegacyHumidity ? targets.humidity : null);

  const formatHumidityTargetLine = (label, band) => {
    if (!band || typeof band !== 'object') return null;
    const rawMin = band.min_pct !== undefined ? band.min_pct : band.min;
    const rawMax = band.max_pct !== undefined ? band.max_pct : band.max;
    const hasMin = rawMin != null && typeof rawMin === 'number' && Number.isFinite(rawMin);
    const hasMax = rawMax != null && typeof rawMax === 'number' && Number.isFinite(rawMax);
    if (hasMin && hasMax) {
      return `- ${label}: ${reportNumber(rawMin, { thresholds: [] })}–${reportNumber(rawMax, { thresholds: [] })}% RH`;
    }
    if (hasMin) {
      return `- ${label}: Minimum ${reportNumber(rawMin, { thresholds: [] })}% RH; maximum Not configured`;
    }
    if (hasMax) {
      return `- ${label}: Minimum Not configured; maximum ${reportNumber(rawMax, { thresholds: [] })}% RH`;
    }
    return null;
  };

  const tDay = formatTempTargetLine('Day temperature', targets.temperature_day);
  if (tDay) lines.push(tDay);
  const tNight = formatTempTargetLine('Night temperature', targets.temperature_night);
  if (tNight) lines.push(tNight);
  const tBasking = formatTempTargetLine('Basking temperature', targets.temperature_basking);
  if (tBasking) lines.push(tBasking);
  const hDay = formatHumidityTargetLine('Day humidity', bandDay);
  if (hDay) lines.push(hDay);
  const hNight = formatHumidityTargetLine('Night humidity', bandNight);
  if (hNight) lines.push(hNight);

  if (!lines.length) return '';
  return md + lines.join('\n') + '\n\n';
}

function resolveReferenceZoneContext(tPaths, { referenceZoneId, getRegistryTerrariums, loadRegistry, isReferenceZone }) {
  if (tPaths?.demo === true) {
    return { referenceZone: null, configurationError: null };
  }
  if (!referenceZoneId || typeof getRegistryTerrariums !== 'function') {
    return { referenceZone: null, configurationError: null };
  }
  try {
    const terrariums = getRegistryTerrariums(typeof loadRegistry === 'function' ? loadRegistry({ strict: true }) : undefined);
    if (!Array.isArray(terrariums)) {
      throw Object.assign(new Error('Reference configuration is unavailable.'), { code: 'REFERENCE_CONFIGURATION_UNAVAILABLE' });
    }
    const match = terrariums.find(t => t && t.id === referenceZoneId && (typeof isReferenceZone === 'function' ? isReferenceZone(t) : false));
    return { referenceZone: match || null, configurationError: null };
  } catch (err) {
    return { referenceZone: null, configurationError: err };
  }
}

function prepareStructuredReportChanges({
  tPaths,
  period,
  baseline,
  baselineUnavailable,
  inclusions,
  terrarium,
  isReferenceReport,
  telemetry,
  temperatureUnit,
  referenceContext
}) {
  const { referenceZone, configurationError } = inclusions.includeSensors
    ? referenceContext
    : { referenceZone: null, configurationError: null };
  let referenceLoadStatus = 'not_configured';
  if (configurationError) {
    referenceLoadStatus = 'unavailable';
  } else if (!referenceZone) {
    referenceLoadStatus = 'not_configured';
  } else {
    const ambientAcq = telemetry?.metadata?.ambient_acquisition;
    if (ambientAcq?.source_id === referenceZone.id) {
      if (ambientAcq.status === 'unavailable') {
        referenceLoadStatus = 'unavailable';
      } else if (ambientAcq.status === 'empty') {
        referenceLoadStatus = 'empty';
      } else if (ambientAcq.status === 'available') {
        referenceLoadStatus = 'available';
      } else {
        referenceLoadStatus = 'unavailable';
      }
    } else {
      referenceLoadStatus = 'unavailable';
    }
  }

  const changeArgs = {
    period,
    baseline,
    baselineUnavailable,
    inclusions,
    terrarium,
    isReference: isReferenceReport,
    evidence: telemetry?.evidence || telemetry?.details?.evidence,
    history: telemetry?.historyEnvelope,
    ambientEvidence: telemetry?.ambientEvidence || null,
    ambientHistory: telemetry?.ambientEnvelope,
    referenceZone,
    referenceLoadStatus
  };

  return { changeArgs, referenceZone, configurationError, telemetry, temperatureUnit };
}

function finalizeStructuredReportChanges(changes, { referenceZone, configurationError, telemetry, temperatureUnit }) {
  // Reference scopes and deselected sources keep their not-included explanation.
  if (changes.reference.status === 'unavailable') {
    if (configurationError) changes.reference.reason = 'reference_configuration_unavailable';
    else if (referenceZone && telemetry?.metadata?.ambient_acquisition?.source_id !== referenceZone.id) {
      changes.reference.reason = 'reference_source_identity_unavailable';
    } else if (referenceZone && telemetry?.metadata?.ambient_acquisition?.status === 'not_acquired') {
      changes.reference.reason = 'reference_not_acquired';
    }
  }

  attachDisplayMetadata(changes?.configuration?.events, { temperatureUnit });
  return { changes };
}

function computeStructuredReportChanges(args) {
  const prepared = prepareStructuredReportChanges(args);
  return finalizeStructuredReportChanges(buildReportChanges(prepared.changeArgs), prepared);
}

async function computeStructuredReportChangesAsync(args, yieldFn) {
  const prepared = prepareStructuredReportChanges(args);
  const changes = await buildReportChangesAsync(prepared.changeArgs, yieldFn);
  return finalizeStructuredReportChanges(changes, prepared);
}

function resolveResidentSuppression({ structured, terrarium, baseline, emptyContext, inclusions, isReferenceZone }) {
  const isReferenceReport = structured && typeof isReferenceZone === 'function' && isReferenceZone(terrarium);
  const baselineResidentless = Boolean(baseline && baseline.resident === null && (!Array.isArray(baseline.residents) || !baseline.residents.length));
  const suppressResidentRecords = structured && (isReferenceReport || emptyContext || baselineResidentless);
  const enclosureInstructionsOnly = suppressResidentRecords && inclusions.includeProfiles &&
    typeof baseline?.general_instructions === 'string' && baseline.general_instructions.length > 0;
  const baselineForMarkdown = suppressResidentRecords
    ? { ...baseline, resident: null, residents: [], care_sheet: null, care_profiles: [] }
    : baseline;
  const renderInclusions = suppressResidentRecords
    ? { ...inclusions, includeResidents: false, includeProfiles: enclosureInstructionsOnly, includeWeights: false, includeLengths: false }
    : inclusions;
  return { isReferenceReport, suppressResidentRecords, enclosureInstructionsOnly, baselineForMarkdown, renderInclusions };
}

function readBaselineData(fs, baselineJsonFile, structured, bioactiveState) {
  let baseline = null;
  let baselineUnavailable = false;
  if (structured) {
    try {
      baseline = JSON.parse(fs.readFileSync(baselineJsonFile, 'utf8'));
      if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
        baseline = null;
        baselineUnavailable = true;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') baselineUnavailable = true;
    }
  } else {
    baseline = fs.existsSync(baselineJsonFile)
      ? JSON.parse(fs.readFileSync(baselineJsonFile, 'utf8'))
      : null;
  }
  const valid = !baseline || bioactiveState(baseline).valid;
  return { baseline, baselineUnavailable, valid };
}

function collectStructuredRecords({
  tPaths, terrarium, period, inclusions, collectors, notesDir, path,
  residentWeightsMarkdown, structuredResidentLengthsMarkdown, caretakerLogsMarkdown,
  kind
}) {
  const basePath = tPaths.notesDir || notesDir;
  const fragments = { weights: '', lengths: '', notes: '' };
  if ((!kind || kind === 'weights') && inclusions.includeWeights && basePath) {
    fragments.weights = residentWeightsMarkdown(path.join(basePath, 'care'), terrarium.id, period, collectors.weights);
  }
  if ((!kind || kind === 'lengths') && inclusions.includeLengths && basePath) {
    fragments.lengths = structuredResidentLengthsMarkdown(tPaths, terrarium, period, collectors.lengths);
  }
  if ((!kind || kind === 'notes') && inclusions.includeNotes) {
    fragments.notes = caretakerLogsMarkdown(tPaths.observationsDir, period, collectors.notes);
    collectors.notes.markdown = fragments.notes;
  }
  return kind ? fragments[kind] : fragments;
}

async function finalizeStructuredDump({
  tPaths, terrarium, period, baseline, baselineUnavailable, inclusions, emptyContext,
  temperatureUnit, collectors, telemetry: acquiredTelemetry, sensorTelemetryMarkdown, setProgress, suppression,
  referenceContext, normalizeBaselineResidents, reportSectionRenderers, structuredReportResponse,
  assembleContextDumpMarkdown, stepFormattingProgress, yieldEventLoop, collectStructuredRecordsFn,
  notesDir, path, residentWeightsMarkdown, structuredResidentLengthsMarkdown, caretakerLogsMarkdown,
  ledger, onOperationComplete, markReportOperation, hardwareCardsEnabled = false
}) {
  const { isReferenceReport, suppressResidentRecords, enclosureInstructionsOnly, baselineForMarkdown, renderInclusions } = suppression;
  markReportOperation?.('changes_compute');
  const telemetry = inclusions.includeSensors && acquiredTelemetry && acquiredTelemetry.summary?.history_status !== 'not_applicable'
    ? await withReportRapidChanges(acquiredTelemetry, { period, temperatureUnit, baseline, baselineUnavailable, terrarium, isReferenceReport, inclusions, yieldEventLoop, hardwareCardsEnabled })
    : acquiredTelemetry;
  const { changes } = await computeStructuredReportChangesAsync({
    tPaths, period, baseline, baselineUnavailable, inclusions, terrarium, isReferenceReport, telemetry, temperatureUnit,
    referenceContext
  }, yieldEventLoop);
  onOperationComplete?.({ id: 'pipeline:changes', action: 'Preparing saved records', step: 3, stage: 'records' });
  await yieldEventLoop();

  const preloadedRecords = { weights: '', lengths: '', notes: '' };
  const basePath = tPaths?.notesDir || notesDir;

  if (renderInclusions.includeWeights && !suppressResidentRecords && basePath) {
    markReportOperation?.('collect_weights');
    preloadedRecords.weights = collectStructuredRecordsFn(renderInclusions, 'weights');
    onOperationComplete?.({ id: 'pipeline:collect_weights', action: 'Preparing saved records', step: 3, stage: 'records' });
    await yieldEventLoop();
  }

  if (renderInclusions.includeLengths && !suppressResidentRecords && basePath) {
    markReportOperation?.('collect_lengths');
    preloadedRecords.lengths = collectStructuredRecordsFn(renderInclusions, 'lengths');
    onOperationComplete?.({ id: 'pipeline:collect_lengths', action: 'Preparing saved records', step: 3, stage: 'records' });
    await yieldEventLoop();
  }

  if (renderInclusions.includeNotes) {
    markReportOperation?.('collect_notes');
    preloadedRecords.notes = collectStructuredRecordsFn(renderInclusions, 'notes');
    onOperationComplete?.({ id: 'pipeline:collect_notes', action: 'Preparing saved records', step: 3, stage: 'records' });
    await yieldEventLoop();
  }

  markReportOperation?.('sections_build');
  const sections = buildReportSections({
    baseline, baselineUnavailable, terrarium, period, inclusions, emptyContext, collectors, telemetry,
    isReference: isReferenceReport, normalizeBaselineResidents,
    render: reportSectionRenderers(temperatureUnit, changes, true),
    changeEvents: changes.configuration.events
  });
  onOperationComplete?.({ id: 'pipeline:sections', action: 'Preparing saved records', step: 3, stage: 'records' });
  await yieldEventLoop();

  if (setProgress) {
    setProgress(3, 'Saved records prepared', null, 4, {
      stage: 'records'
    });
    await yieldEventLoop();
  }
  await stepFormattingProgress(setProgress, true, inclusions, yieldEventLoop);
  markReportOperation?.('markdown_assembly');
  let markdown = assembleContextDumpMarkdown({
    terrarium, emptyContext: emptyContext || suppressResidentRecords, period, baseline: baselineForMarkdown,
    inclusions: renderInclusions, temperatureUnit, tPaths, sensorTelemetryMarkdown: telemetry?.markdown ?? sensorTelemetryMarkdown, sections: collectors,
    enclosureInstructionsOnly, structured: true, preloadedRecords
  });
  markdown += renderReportChangesMarkdown(changes, { temperatureUnit });
  if (suppressResidentRecords) markdown += sections.filter(section => ['residents', 'profiles', 'weights', 'lengths'].includes(section.key) && section.state === 'not_applicable').map(section => section.markdown).join('');
  const profilesSection = sections.find(section => section.key === 'profiles');
  if (profilesSection.state === 'unavailable') markdown += profilesSection.markdown;
  markReportOperation?.('response_construction');
  const response = structuredReportResponse({ terrarium, period, temperatureUnit, sections, telemetry, inclusions, changes, markdown });

  onOperationComplete?.({ id: 'pipeline:format_markdown', action: 'Formatting report', step: 4, stage: 'formatting' });
  await yieldEventLoop();

  if (setProgress) {
    setProgress(4, 'Report formatting complete', null, 4, {
      stage: 'formatting'
    });
    await yieldEventLoop();
  }
  return response;
}

module.exports = {
  buildEnvironmentTargetsMarkdown,
  readReportResidentContext,
  resolveReferenceZoneContext,
  computeStructuredReportChanges,
  resolveResidentSuppression,
  readBaselineData,
  collectStructuredRecords,
  finalizeStructuredDump
};
