'use strict';

const { reportNumber, attachDisplayMetadata } = require('./report-presentation');
const { buildReportChanges } = require('./report-changes');
const { renderReportChangesMarkdown } = require('./report-changes-markdown');
const { buildReportSections } = require('./report-model');

function buildEnvironmentTargetsMarkdown(data, options = {}) {
  const targets = data?.environment_targets;
  if (!targets) return '';
  const isF = options?.temperatureUnit === 'f';
  const isStructured = Boolean(options?.structured);
  const unitLabel = isF ? '°F' : '°C';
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
    const range = targets.humidity_day;
    lines.push(`- Day humidity: ${isStructured ? reportNumber(range.min_pct) : range.min_pct}–${isStructured ? reportNumber(range.max_pct) : range.max_pct}% RH`);
  }
  if (targets.humidity_night?.min_pct != null && targets.humidity_night?.max_pct != null) {
    const range = targets.humidity_night;
    lines.push(`- Night humidity: ${isStructured ? reportNumber(range.min_pct) : range.min_pct}–${isStructured ? reportNumber(range.max_pct) : range.max_pct}% RH`);
  }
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
  let terrariums = [];
  try {
    terrariums = getRegistryTerrariums(typeof loadRegistry === 'function' ? loadRegistry() : undefined);
  } catch (err) {
    return { referenceZone: null, configurationError: err };
  }
  if (!Array.isArray(terrariums)) {
    return { referenceZone: null, configurationError: null };
  }
  const match = terrariums.find(t => t && t.id === referenceZoneId && (typeof isReferenceZone === 'function' ? isReferenceZone(t) : false));
  return { referenceZone: match || null, configurationError: null };
}

function computeStructuredReportChanges({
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

  const changes = buildReportChanges({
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
  });

  if (configurationError && changes.reference.status !== 'not_included') changes.reference.reason = 'reference_configuration_unavailable';
  else if (referenceZone && telemetry?.metadata?.ambient_acquisition?.source_id !== referenceZone.id) {
    changes.reference.reason = 'reference_source_identity_unavailable';
  } else if (referenceZone && telemetry?.metadata?.ambient_acquisition?.status === 'not_acquired') {
    changes.reference.reason = 'reference_not_acquired';
  }

  attachDisplayMetadata(changes?.configuration?.events, { temperatureUnit });
  return { changes };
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
  residentWeightsMarkdown, structuredResidentLengthsMarkdown, caretakerLogsMarkdown
}) {
  const basePath = tPaths.notesDir || notesDir;
  const fragments = { weights: '', lengths: '', notes: '' };
  if (inclusions.includeWeights && basePath) {
    fragments.weights = residentWeightsMarkdown(path.join(basePath, 'care'), terrarium.id, period, collectors.weights);
  }
  if (inclusions.includeLengths && basePath) {
    fragments.lengths = structuredResidentLengthsMarkdown(tPaths, terrarium, period, collectors.lengths);
  }
  if (inclusions.includeNotes) {
    fragments.notes = caretakerLogsMarkdown(tPaths.observationsDir, period, collectors.notes);
    collectors.notes.markdown = fragments.notes;
  }
  return fragments;
}

async function finalizeStructuredDump({
  tPaths, terrarium, period, baseline, baselineUnavailable, inclusions, emptyContext,
  temperatureUnit, collectors, telemetry, sensorTelemetryMarkdown, setProgress, suppression,
  referenceContext, normalizeBaselineResidents, reportSectionRenderers, structuredReportResponse,
  assembleContextDumpMarkdown, stepFormattingProgress, yieldEventLoop, collectStructuredRecordsFn
}) {
  const { isReferenceReport, suppressResidentRecords, enclosureInstructionsOnly, baselineForMarkdown, renderInclusions } = suppression;
  const { changes } = computeStructuredReportChanges({
    tPaths, period, baseline, baselineUnavailable, inclusions, terrarium, isReferenceReport, telemetry, temperatureUnit,
    referenceContext
  });
  const preloadedRecords = collectStructuredRecordsFn(renderInclusions);
  const sections = buildReportSections({
    baseline, baselineUnavailable, terrarium, period, inclusions, emptyContext, collectors, telemetry,
    isReference: isReferenceReport, normalizeBaselineResidents,
    render: reportSectionRenderers(temperatureUnit, changes, true),
    changeEvents: changes.configuration.events
  });
  if (setProgress) {
    setProgress(3, 'Saved records prepared', null, 4, {
      stage: 'records', completed_units: sections.length, total_units: sections.length, unit: 'sections'
    });
    await yieldEventLoop();
  }
  await stepFormattingProgress(setProgress, true, inclusions, yieldEventLoop);
  let markdown = assembleContextDumpMarkdown({
    terrarium, emptyContext: emptyContext || suppressResidentRecords, period, baseline: baselineForMarkdown,
    inclusions: renderInclusions, temperatureUnit, tPaths, sensorTelemetryMarkdown, sections: collectors,
    enclosureInstructionsOnly, structured: true, preloadedRecords
  });
  markdown += renderReportChangesMarkdown(changes, { temperatureUnit });
  if (suppressResidentRecords) markdown += sections.filter(section => ['residents', 'profiles', 'weights', 'lengths'].includes(section.key) && section.state === 'not_applicable').map(section => section.markdown).join('');
  const profilesSection = sections.find(section => section.key === 'profiles');
  if (profilesSection.state === 'unavailable') markdown += profilesSection.markdown;
  const response = structuredReportResponse({ terrarium, period, temperatureUnit, sections, telemetry, inclusions, changes, markdown });
  if (setProgress) {
    setProgress(4, 'Report formatting complete', null, 4, {
      stage: 'formatting', completed_units: 1, total_units: 1, unit: null
    });
    await yieldEventLoop();
  }
  return response;
}

module.exports = {
  buildEnvironmentTargetsMarkdown,
  resolveReferenceZoneContext,
  computeStructuredReportChanges,
  resolveResidentSuppression,
  readBaselineData,
  collectStructuredRecords,
  finalizeStructuredDump
};
