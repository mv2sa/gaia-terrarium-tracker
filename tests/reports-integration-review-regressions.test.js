'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const { createDiagnosticService } = require('../lib/services/diagnostic');
const { createDiagnosticTelemetryReport } = require('../lib/diagnostic-telemetry');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { analyzeSensorTelemetryEvidence, resolveReportWindows } = require('../lib/sensor-report-telemetry');
const { createTelemetryProgressTracker, renderTelemetryEvidenceMarkdown, safeDiagnosticCodes } = require('../lib/diagnostic-telemetry-presentation');
const { createDumpProgressHandler } = require('../lib/report-progress');
const { resolveReferenceZoneContext, computeStructuredReportChanges } = require('../lib/report-context');
const tables = require('../lib/diagnostic-telemetry-tables');

const AS_OF = '2026-10-12T12:00:00Z';
let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-review-')); });
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

test('structured target Markdown shares legacy single-band humidity semantics without changing legacy default bytes', () => {
  const { buildEnvironmentTargetsMarkdown } = require('../lib/report-context');
  const baseline = { environment_targets: { humidity: { min_pct: 50, max_pct: 75 } } };
  const before = JSON.stringify(baseline);
  const structured = buildEnvironmentTargetsMarkdown(baseline, { structured: true });
  expect(structured).toContain('Day humidity: 50–75% RH');
  expect(structured).toContain('Night humidity: 50–75% RH');
  expect(buildEnvironmentTargetsMarkdown(baseline)).toBe('');
  expect(JSON.stringify(baseline)).toBe(before);
  baseline.environment_targets.humidity_night = { min_pct: null, max_pct: null };
  expect(buildEnvironmentTargetsMarkdown(baseline, { structured: true })).not.toContain('Night humidity:');
});

test('trusted Demo scope overrides a supplied real-workspace reference context in the standalone telemetry helper', async () => {
  const terrarium = { id: 'example-demo', has_sensors: true };
  const tPaths = { terrarium, demo: true };
  const empty = { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] };
  const loadSensorHistoryWindow = jest.fn(async () => ({ terrariumHistory: empty, ambientHistory: empty,
    source: 'demo_session_cache', metadata: { ambient_acquisition: { source_id: null, status: 'not_acquired' } } }));
  const fetchLatest = jest.fn();
  const piClient = { getJson: jest.fn() };
  const loadRegistry = jest.fn();
  const getRegistryTerrariums = jest.fn();
  const helper = createDiagnosticTelemetryReport({ sensorsService: { loadSensorHistoryWindow, fetchLatest }, piClient,
    referenceZoneId: 'room-a', loadRegistry, getRegistryTerrariums, isReferenceZone: scope => scope?.role === 'reference' });
  const result = await helper.buildSensorTelemetryReport(terrarium, { tPaths, structured: true, asOf: AS_OF,
    referenceContext: { referenceZone: { id: 'room-a', role: 'reference' }, configurationError: null } });
  expect(piClient.getJson).not.toHaveBeenCalled();
  expect(fetchLatest).not.toHaveBeenCalled();
  expect(loadRegistry).not.toHaveBeenCalled();
  expect(getRegistryTerrariums).not.toHaveBeenCalled();
  expect(loadSensorHistoryWindow).toHaveBeenCalledTimes(1);
  expect(loadSensorHistoryWindow).toHaveBeenCalledWith(expect.objectContaining({ includeReference: false, referenceZoneId: undefined }));
  expect(result.details.room_reference).toBeNull();
});

function reviewFixture({ registryError = false, registryReaderError = false, registeredReferenceId = 'room-a',
  acquisitionStatus = 'available', acquisitionId = 'room-a', unit = 'f' } = {}) {
  const terrarium = { id: 'habitat-a', name: 'Example enclosure', has_sensors: true };
  const tPaths = { notesDir: root, observationsDir: path.join(root, 'observations'), baselineJsonFile: path.join(root, 'baseline.json'), terrarium };
  fs.mkdirSync(tPaths.observationsDir);
  fs.writeFileSync(path.join(tPaths.observationsDir, '2026-10-08-observations.jsonl'), '{}\n');
  fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify({ environment_targets: {
    temperature_day: { min_c: 22.22, max_c: 26.67 }, humidity_day: { min_pct: 79.96, max_pct: 85.123 }
  }, schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } }));
  const pageReader = jest.fn(async ({ terrariumId, from, to }) => {
    const rows = [];
    let rowid = 1;
    for (let time = Date.parse(from); time < Date.parse(to); time += 3600000) {
      for (const [raw_unit, calibrated_value] of [['C', 24.04], ['%', 79.96]]) rows.push({
        rowid: rowid++, event_type: 'reading', observed_at_utc: new Date(time).toISOString(), label: 'Probe', raw_unit,
        calibrated_unit: raw_unit, calibrated_value, producer_id: `producer-${terrariumId}`, calibration_revision_id: 'revision-a'
      });
    }
    return { rows, nextCursor: null };
  });
  const resolver = { resolveDescriptor: input => ({ series_id: `${input.terrariumId}-probe`,
    name: 'Recorded probe', recorded_label: input.recordedLabel, metadata_status: 'resolved' }) };
  const sensors = createSensorsService({ selectedSource: 'server', fs, path, notesDir: root,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    canonicalPageReader: pageReader, logicalSeriesResolver: resolver,
    trendWindowResolver: createTrendWindowResolver({ timezone: 'UTC' }) });
  const realLoad = sensors.loadSensorHistoryWindow;
  sensors.loadSensorHistoryWindow = async options => {
    const result = await realLoad(options);
    result.metadata.ambient_acquisition = { source_id: acquisitionId, status: acquisitionStatus };
    return result;
  };
  sensors.fetchLatest = jest.fn(async () => ({ timestamp: AS_OF, contract_version: 'sensor-telemetry-v2',
    probe_series: [{ series_id: 'habitat-a-probe', name: 'Recorded probe', recorded_label: 'Probe' }],
    readings: { 'habitat-a-probe': { temp_c: 24.04, humidity_pct: 79.96 } } }));
  const registry = [{ ...terrarium }, { id: registeredReferenceId, name: 'Room reference', role: 'reference', has_sensors: true }];
  const getRegistryTerrariums = jest.fn(() => {
    if (registryReaderError) throw Object.assign(new Error('synthetic registry failure'), { code: 'EACCES' });
    return registry;
  });
  const loadRegistry = jest.fn(() => {
    if (registryError) throw Object.assign(new Error('synthetic'), { code: 'EACCES' });
    return registry;
  });
  const piClient = { getJson: jest.fn(async () => ({ timestamp: AS_OF, probes: { room: { temp_c: 18, humidity_pct: 79.96 } } })) };
  let service;
  let noteRead;
  const progress = [];
  const io = { ...fs, readFileSync: (filename, ...args) => {
    if (String(filename).endsWith('-observations.jsonl')) noteRead = service.reportProgressExact(terrarium.id, 'review-report');
    return fs.readFileSync(filename, ...args);
  } };
  const originalImmediate = setImmediate;
  jest.spyOn(global, 'setImmediate').mockImplementation(callback => originalImmediate(() => {
    if (service) progress.push(service.reportProgressExact(terrarium.id, 'review-report'));
    callback();
  }));
  service = createDiagnosticService({ fs: io, path, notesDir: root, sensorsService: sensors,
    dateFactory: () => new Date(AS_OF), referenceZoneId: 'room-a', isReferenceZone: scope => scope?.role === 'reference',
    getRegistryTerrariums, loadRegistry,
    getSensorTerrariumParam: scope => scope.id, logger: { error: jest.fn() },
    formatScheduleEntry: entry => entry?.time || JSON.stringify(entry),
    formatChangeValue: entry => entry?.action || String(entry || ''),
    cameraLocationLabel: () => 'Unavailable',
    renderResidentCareOverridesMarkdown: () => '',
    renderUntrustedCareSheetMarkdown: () => '',
    activeCareProfiles: () => [],
    careProfileLabel: profile => profile?.name || 'Care profile',
    careSheetHeadingSubject: () => 'Resident',
    markdownHeadingText: value => String(value || ''),
    normalizeBaselineResidents: value => value,
    piClient });
  return { tPaths, service, progress, pageReader, piClient, loadRegistry, getRegistryTerrariums,
    getNoteRead: () => noteRead, query: { timeframe: '7', reportId: 'review-report', temperatureUnit: unit } };
}

test('an unrelated registered reference cannot authorize current or historical reads of the configured room', async () => {
  const fixture = reviewFixture({ registeredReferenceId: 'different-room' });
  const result = await fixture.service.buildReport(fixture.tPaths, fixture.query);
  expect(result.status).toBeUndefined();
  expect(result.body.changes.reference).toMatchObject({ status: 'not_measured', reason: 'not_configured' });
  expect(result.body.telemetry.details.room_reference).toBeNull();
  expect(fixture.piClient.getJson).not.toHaveBeenCalled();
  expect(fixture.pageReader.mock.calls.map(([options]) => options.terrariumId)).toEqual(['habitat-a']);
  expect(result.body.markdown).not.toContain('Room reference (ambient)');
});

test.each(['registryError', 'registryReaderError'])('a %s suppresses only room context without guessed queries or a failed enclosure report', async key => {
  const fixture = reviewFixture({ [key]: true });
  const result = await fixture.service.buildReport(fixture.tPaths, fixture.query);
  expect(result.status).toBeUndefined();
  expect(result.body.changes.reference).toMatchObject({ status: 'unavailable', reason: 'reference_configuration_unavailable', source_id: null });
  expect(result.body.telemetry.details.room_reference).toBeNull();
  expect(fixture.piClient.getJson).not.toHaveBeenCalled();
  expect(fixture.pageReader.mock.calls.map(([options]) => options.terrariumId)).toEqual(['habitat-a']);
});

test('one strict reference resolution authorizes both latest-room and acquired-history context', async () => {
  const fixture = reviewFixture();
  const result = await fixture.service.buildReport(fixture.tPaths, fixture.query);
  expect(result.status).toBeUndefined();
  expect(fixture.loadRegistry).toHaveBeenCalledTimes(1);
  expect(fixture.loadRegistry).toHaveBeenCalledWith({ strict: true });
  expect(fixture.getRegistryTerrariums).toHaveBeenCalledTimes(1);
  expect(fixture.piClient.getJson).toHaveBeenCalledTimes(1);
  expect(fixture.piClient.getJson).toHaveBeenCalledWith('/api/sensors/latest?terrarium=room-a', expect.any(Object));
  expect(fixture.pageReader.mock.calls.map(([options]) => options.terrariumId).sort()).toEqual(['habitat-a', 'room-a']);
  expect(result.body.telemetry.details.room_reference.room.temp_c).toBe(18);
  expect(result.body.changes.reference.source_id).toBe('room-a');
});

test.each([['different-room', 'available'], ['room-a', 'not_acquired']])('reference %s/%s cannot be published as acquired configured evidence', async (acquisitionId, acquisitionStatus) => {
  const fixture = reviewFixture({ acquisitionId, acquisitionStatus });
  const result = await fixture.service.buildReport(fixture.tPaths, fixture.query);
  expect(result.body.changes.reference.status).toBe('unavailable');
  expect(result.body.changes.reference.comparisons).toEqual([]);
  expect(result.body.changes.reference.reason).not.toBe('not_configured');
});

test('configuration access failure never fabricates a registered reference identity', async () => {
  const fixture = reviewFixture({ registryError: true });
  const result = await fixture.service.buildReport(fixture.tPaths, fixture.query);
  expect(result.body.changes.reference).toMatchObject({ status: 'unavailable', source_id: null, source_name: null });
  expect(result.body.changes.reference.reason).toBe('reference_configuration_unavailable');
});

test('real-reader structured output uses measured RH thresholds and plain saved target precision', async () => {
  const fixture = reviewFixture();
  const result = await fixture.service.buildReport(fixture.tPaths, fixture.query);
  expect(result.body.markdown).toContain('Day humidity: 80–85.1% RH');
  expect(result.body.markdown).toContain('&lt;80% RH');
  expect(result.body.markdown).toContain('75.3 °F');
  expect(result.body.markdown).toContain('percentage points');
});

test('work counts are observed after real collection/construction, with correct windows and formatting order', async () => {
  const fixture = reviewFixture();
  const result = await fixture.service.buildReport(fixture.tPaths, fixture.query);
  expect(fixture.getNoteRead()).toMatchObject({ stage: 'assembly', unit: 'work_items' });
  expect(result.body.telemetry.details.history).toMatchObject({ status: 'ok', error_code: null });
  const assembly = fixture.progress.filter(item => item.stage === 'assembly');
  expect(assembly.length).toBeGreaterThan(0);
  const records = assembly.filter(item => /records/i.test(item.action));
  const formatting = assembly.filter(item => /formatting/i.test(item.action));
  const assemblyTotal = assembly.at(-1).total_units;
  expect(assemblyTotal).toBeGreaterThan(0);
  // Records complete before formatting starts, and the aggregate never regresses.
  expect(records.at(-1).total_units).toBe(assemblyTotal);
  expect(records.at(-1).completed_units).toBeLessThan(assemblyTotal);
  expect(formatting.at(-1).completed_units).toBe(assemblyTotal);
  for (let i = 1; i < assembly.length; i++) {
    expect(assembly[i].completed_units).toBeGreaterThanOrEqual(assembly[i - 1].completed_units);
  }
  const calculation = fixture.progress.filter(item => item.stage === 'calculation');
  expect(calculation.at(-1).completed_units).toBe(calculation.at(-1).total_units);
  expect(calculation.at(-1).total_units).toBeGreaterThan(0);
  expect(fixture.progress.indexOf(records.at(-1))).toBeLessThan(fixture.progress.indexOf(formatting[0]));
});

test('legacy table defaults retain exact accepted-base bytes while structured output fixes units and missing values', () => {
  const history = { contract_version: 'sensor-telemetry-v2', probe_series: [{ series_id: 'probe-one', name: 'Recorded probe', recorded_label: 'Probe' }], rows: [] };
  for (let time = Date.parse('2026-10-01T00:00:00Z'); time <= Date.parse('2026-10-04T00:00:00Z'); time += 3600000) {
    history.rows.push({ timestamp: new Date(time).toISOString(), readings: { 'probe-one': { temp_c: 24.04, humidity_pct: 79.96 } } });
  }
  const evidence = analyzeSensorTelemetryEvidence({ asOf: '2026-10-04T00:00:00Z', timezone: 'UTC', terrariumHistory: history,
    windows: resolveReportWindows({ asOf: '2026-10-04T00:00:00Z', timezone: 'UTC', selectedDays: 3, terrariumHistory: history }),
    mainLightsSchedule: [{ start_time: '08:00', end_time: '20:00' }] });
  const oldModule = { exports: {} };
  const filename = path.resolve('lib/diagnostic-telemetry-tables.js');
  const source = execFileSync('git', ['show', 'ffef585d765b980dad48b2ec08585c0ab2a9afde:lib/diagnostic-telemetry-tables.js'], { encoding: 'utf8' });
  vm.runInNewContext(source, { module: oldModule, exports: oldModule.exports, require: name => require(path.resolve(path.dirname(filename), name)) });
  const window = evidence.windows[0];
  for (const series of window.series) {
    if (!series.metrics.temp_c.warm_opportunity) series.metrics.temp_c.warm_opportunity = { available: false, reason: 'synthetic_not_configured' };
  }
  for (const unit of ['c', 'f']) for (const helper of ['coverageTable', 'dayNightTable', 'bandTable', 'warmOpportunityTable', 'dailyAirTemperatureConsistencyTable', 'crossProbeSpreadTable']) {
    expect(tables[helper](window, unit)).toBe(oldModule.exports[helper](window, unit));
  }
  window.series[0].metrics.temp_c.local_hourly_profile = { available: true, bins: Array.from({ length: 24 }, () => ({ mean: 24.04 })) };
  const structured = tables.profileTable(window, 'temp_c', 'f', { structured: true });
  expect(structured).toContain('75.3 °F');
  window.series[0].metrics.temp_c.day_night.day.mean = null;
  expect(tables.dayNightTable(window, 'f')).toBe(oldModule.exports.dayNightTable(window, 'f'));
  expect(tables.dayNightTable(window, 'f', { structured: true })).toContain('Not recorded');
});

test('presentation and context edge cases achieve full branch coverage', () => {
  // diagnostic-telemetry-presentation: heater_active and load exclusions
  const latestHeater = { timestamp: '2026-10-12T10:00:00Z', heater_active: true };
  const mdHeater = renderTelemetryEvidenceMarkdown({
    asOfIso: AS_OF, timezone: 'UTC', timeframe: 7, history: { source: 'test' },
    historyStatus: 'ok', latestStatus: 'ok', diagnostics: [], descriptors: [],
    evidence: { descriptors: [], source_exclusion_provenance: [
      { scope: { type: 'report' }, count: 1, reason: 'unparseable_time', source_stage: 'stage_b' },
      { scope: { type: 'report' }, count: 2, reason: 'unparseable_time', source_stage: 'stage_a' }
    ] },
    latest: latestHeater, roomReference: null, temperatureUnit: 'c', structured: true
  }, { windowSection: () => '', renderEventResponseMarkdown: () => '', sensorCode: c => c });
  expect(mdHeater).toContain('sensor heater was active');
  expect(mdHeater).toContain('unparseable timestamps excluded before window analysis (stage\\_a)');

  const mdGradientA = renderTelemetryEvidenceMarkdown({
    asOfIso: AS_OF, timezone: 'UTC', timeframe: 7, history: { source: 'test' },
    historyStatus: 'ok', latestStatus: 'ok', diagnostics: [], descriptors: [],
    evidence: { descriptors: [] },
    latest: { computed: { vertical_temp_gradient_c: 2.5, humidity_spread_pct: null } },
    roomReference: null, temperatureUnit: 'c', structured: true
  }, { windowSection: () => '', renderEventResponseMarkdown: () => '', sensorCode: c => c });
  expect(mdGradientA).toContain('humidity spread: n/a');

  const mdGradientB = renderTelemetryEvidenceMarkdown({
    asOfIso: AS_OF, timezone: 'UTC', timeframe: 7, history: { source: 'test' },
    historyStatus: 'ok', latestStatus: 'ok', diagnostics: [], descriptors: [],
    evidence: { descriptors: [] },
    latest: { computed: { vertical_temp_gradient_c: null, humidity_spread_pct: 15 } },
    roomReference: null, temperatureUnit: 'c', structured: true
  }, { windowSection: () => '', renderEventResponseMarkdown: () => '', sensorCode: c => c });
  expect(mdGradientB).toContain('air-temperature spread: n/a');

  expect(safeDiagnosticCodes(null)).toEqual([]);
  expect(safeDiagnosticCodes([{ code: 'UNKNOWN' }])).toEqual(['SENSOR_HISTORY_UNAVAILABLE']);
  expect(safeDiagnosticCodes([{ code: 'TIMESTAMP_PARSE_FAILURE' }])).toEqual(['TIMESTAMP_PARSE_FAILURE']);
  expect(createTelemetryProgressTracker(null)).toBeNull();
  const structuredProgressCalls = [];
  const sTracker = createTelemetryProgressTracker((...args) => structuredProgressCalls.push(args), true);
  sTracker({ rowCount: 0 });
  expect(structuredProgressCalls[0][4]).toMatchObject({ stage: 'acquisition', completed_units: 0 });

  // legacy progress tracker
  const legacyCalls = [];
  const tracker = createTelemetryProgressTracker((...args) => legacyCalls.push(args), false);
  tracker({ rowCount: 100, currentTimestamp: '2026-10-01T00:00:00Z', startISO: '2026-10-01T00:00:00Z', endISO: '2026-10-05T00:00:00Z' }); // 0%
  tracker({ rowCount: 100, currentTimestamp: '2026-10-02T00:00:00Z', startISO: '2026-10-01T00:00:00Z', endISO: '2026-10-05T00:00:00Z' }); // 25%
  tracker({ rowCount: 100, currentTimestamp: '2026-10-03T00:00:00Z', startISO: '2026-10-01T00:00:00Z', endISO: '2026-10-05T00:00:00Z' }); // 50%
  tracker({ rowCount: 0, currentTimestamp: '2026-10-04T12:00:00Z', startISO: '2026-10-01T00:00:00Z', endISO: '2026-10-05T00:00:00Z' }); // 87.5%
  expect(legacyCalls.map(c => c[0])).toEqual([1, 2, 3, 4]);

  // report-progress overloaded object step
  const map = new Map();
  const dumpHandler = createDumpProgressHandler({ reportId: 'r1', structured: true, progressKey: 'k1', fallbackKey: 'k2', startedAt: 0, activeReportProgress: map });
  dumpHandler(1, 'act', 50, { stage: 'custom', completed_units: 5 });
  expect(map.get('k1')).toMatchObject({ step: 1, total_steps: 3, stage: 'custom', completed_units: 5, pct: 50 });
  dumpHandler(1, 'act', null, 4, {});
  expect(map.get('k1')).toMatchObject({ stage: null, completed_units: null, total_units: null, unit: null });

  // report-context edge cases
  expect(resolveReferenceZoneContext({}, { referenceZoneId: null, getRegistryTerrariums: () => [] })).toEqual({ referenceZone: null, configurationError: null });
  expect(resolveReferenceZoneContext({}, { referenceZoneId: 'ref', getRegistryTerrariums: () => null }))
    .toMatchObject({ referenceZone: null, configurationError: { code: 'REFERENCE_CONFIGURATION_UNAVAILABLE' } });
  expect(resolveReferenceZoneContext({}, { referenceZoneId: 'ref', getRegistryTerrariums: () => [{ id: 'ref' }],
    isReferenceZone: () => { throw Object.assign(new Error('synthetic predicate failure'), { code: 'EACCES' }); } }))
    .toMatchObject({ referenceZone: null, configurationError: { code: 'EACCES' } });

  const changesUnavail = computeStructuredReportChanges({
    tPaths: {}, period: { startMs: 0, endMs: 100, timezone: 'UTC' }, baseline: null,
    baselineUnavailable: false, inclusions: { includeSensors: true }, terrarium: { id: 't1' },
    isReferenceReport: false,
    telemetry: { metadata: { ambient_acquisition: { source_id: 'ref', status: 'unavailable' } } },
    temperatureUnit: 'c',
    referenceContext: { referenceZone: { id: 'ref', name: 'Ref Zone' }, configurationError: null }
  });
  expect(changesUnavail.changes.reference.status).toBe('unavailable');

  // report-context targets and reference branches
  const { buildEnvironmentTargetsMarkdown, readBaselineData } = require('../lib/report-context');
  const targetsMd = buildEnvironmentTargetsMarkdown({
    environment_targets: {
      temperature_day: { min_c: NaN, max_c: 24 },
      humidity_day: { min_pct: 60, max_pct: 80 },
      humidity_night: { min_pct: 50, max_pct: 70 }
    }
  });
  expect(targetsMd).toContain('Day temperature: Not recorded–24 °C');
  expect(targetsMd).toContain('Day humidity: 60–80% RH');
  expect(targetsMd).toContain('Night humidity: 50–70% RH');
  const structuredTargetsMd = buildEnvironmentTargetsMarkdown({
    environment_targets: { humidity_night: { min_pct: 50, max_pct: 70 } }
  }, { structured: true });
  expect(structuredTargetsMd).toContain('Night humidity: 50–70% RH');
  expect(resolveReferenceZoneContext({}, { referenceZoneId: 'ref', getRegistryTerrariums: () => [{ id: 'ref' }] })).toEqual({ referenceZone: null, configurationError: null });

  // readBaselineData unstructured
  const fsMock = { existsSync: () => false };
  expect(readBaselineData(fsMock, 'missing.json', false, () => ({ valid: true }))).toEqual({ baseline: null, baselineUnavailable: false, valid: true });

  // report-progress unstructured branches
  const { stepRecordProgress, stepFormattingProgress, getReportProgressExact, getReportProgress } = require('../lib/report-progress');
  const legacyMap = new Map();
  const legacyDumpHandler = createDumpProgressHandler({ reportId: 'r2', structured: false, progressKey: 'k2', fallbackKey: 'k2_fallback', startedAt: 0, activeReportProgress: legacyMap });
  stepRecordProgress(legacyDumpHandler, false, { includeSensors: false }, () => {});
  expect(legacyMap.get('k2')).toMatchObject({ step: 1, total_steps: 5, action: expect.stringContaining('Compiling enclosure records') });
  stepFormattingProgress(legacyDumpHandler, false, { includeSensors: false }, () => {});
  expect(legacyMap.get('k2')).toMatchObject({ step: 2, total_steps: 2, pct: 100 });
  expect(getReportProgressExact(legacyMap, () => new Date(), 't1', '')).toEqual({ status: 'idle' });
  expect(getReportProgress(legacyMap, () => new Date(), 'unknown')).toEqual({ status: 'idle' });
  legacyMap.set('k2', { step: 1, total_steps: 5, started_at: 0, completed_units: null, total_units: null, unit: null });
  legacyMap.set('k2:r2', { step: 1, total_steps: 5, started_at: 0, completed_units: null, total_units: null, unit: null });
  expect(getReportProgress(legacyMap, () => new Date(), 'k2')).toMatchObject({ completed_units: null, total_units: null });
  expect(getReportProgressExact(legacyMap, () => new Date(), 'k2', 'r2')).toMatchObject({ completed_units: null, total_units: null });
});
