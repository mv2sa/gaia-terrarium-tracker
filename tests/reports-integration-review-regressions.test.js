'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const { createDiagnosticService } = require('../lib/services/diagnostic');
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

function reviewFixture({ registryError = false, acquisitionStatus = 'available', acquisitionId = 'room-a', unit = 'f' } = {}) {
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
  const registry = [{ ...terrarium }, { id: 'room-a', name: 'Room reference', role: 'reference', has_sensors: true }];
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
    getRegistryTerrariums: () => registry, loadRegistry: () => { if (registryError) throw Object.assign(new Error('synthetic'), { code: 'EACCES' }); return registry; },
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
    piClient: { getJson: jest.fn(async () => ({ probes: { room: { temp_c: 18, humidity_pct: 79.96 } } })) } });
  return { tPaths, service, progress, getNoteRead: () => noteRead, query: { timeframe: '7', reportId: 'review-report', temperatureUnit: unit } };
}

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
  expect(fixture.getNoteRead()).toMatchObject({ stage: 'records', completed_units: 0 });
  expect(result.body.telemetry.details.history).toMatchObject({ status: 'ok', error_code: null });
  const records = fixture.progress.filter(item => item.stage === 'records');
  expect(records.at(-1)).toMatchObject({ completed_units: result.body.sections.length, total_units: result.body.sections.length });
  const calculation = fixture.progress.filter(item => item.stage === 'calculation');
  expect(calculation.at(-1).completed_units).toBe(result.body.telemetry.details.evidence.windows.length);
  expect(calculation.at(-1).total_units).toBe(result.body.telemetry.details.evidence.windows.length);
  const formatting = fixture.progress.filter(item => item.stage === 'formatting');
  expect(formatting[0].completed_units).toBe(0);
  expect(formatting.at(-1).completed_units).toBe(1);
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
  expect(map.get('k1')).toMatchObject({ step: 1, total_steps: 4, stage: 'custom', completed_units: 5, pct: null });
  dumpHandler(1, 'act', null, 4, {});
  expect(map.get('k1')).toMatchObject({ stage: null, completed_units: null, total_units: null, unit: null });

  // report-context edge cases
  expect(resolveReferenceZoneContext({}, { referenceZoneId: null, getRegistryTerrariums: () => [] })).toEqual({ referenceZone: null, configurationError: null });
  expect(resolveReferenceZoneContext({}, { referenceZoneId: 'ref', getRegistryTerrariums: () => null })).toEqual({ referenceZone: null, configurationError: null });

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
