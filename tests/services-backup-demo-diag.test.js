'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createBackupService } = require('../lib/services/backup');
const { createDiagnosticService } = require('../lib/services/diagnostic');
const { createDiagnosticRouter } = require('../routes/diagnostic');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'services-backup-demo-diag-'));

function cleanRoot() {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
}

function quietLogger() {
  return { log: jest.fn(), error: jest.fn(), warn: jest.fn() };
}

function fakeResponse() {
  const res = {
    status: jest.fn(() => res),
    json: jest.fn(() => res)
  };
  return res;
}

function backupServiceWithUpload(uploadImpl) {
  const single = jest.fn(() => uploadImpl);
  const multer = jest.fn(options => ({ single }));
  multer.memoryStorage = jest.fn(() => ({ memory: true }));
  const service = createBackupService({ multer });
  return { service, multer, single };
}

function diagnosticDeps(overrides = {}) {
  const notesDir = path.join(root, 'notes');
  const diagnosticsDir = path.join(notesDir, 'diagnostics');
  const baselineJsonFile = path.join(notesDir, 'primary', 'baseline.json');
  const observationsDir = path.join(notesDir, 'primary', 'observations');
  return {
    fs,
    path,
    notesDir,
    timelapseDir: path.join(root, 'timelapse'),
    timelapseHostDir: path.join(root, 'host-timelapse'),
    publicDir: path.join(root, 'public'),
    registryFile: path.join(notesDir, 'terrariums.json'),
    env: {},
    loadRegistry: jest.fn(() => ({ terrariums: [] })),
    buildSetupChecks: jest.fn(input => ({ source: 'checks', input })),
    getRegistryTerrariums: jest.fn(() => []),
    isReferenceZone: jest.fn(terrarium => !!terrarium && (terrarium.role === 'reference' || terrarium.id === 'ambient')),
    aiStatusPayload: jest.fn(() => ({ status: 'ok' })),
    smtpValidationCheck: jest.fn(() => ({ severity: 'info', summary: 'smtp off', missing: [] })),
    createDiagnosticsBundle: jest.fn(async () => ({ buffer: Buffer.from('zip'), sha256: 'f'.repeat(64) })),
    piOfflinePayload: jest.fn(() => ({ error: 'offline' })),
    fetchPiHistoryRange: jest.fn(async () => []),
    getSensorTerrariumParam: jest.fn(terrarium => terrarium.id),
    referenceZoneId: 'ambient',
    getTerrariumPaths: jest.fn(() => ({ baselineJsonFile })),
    deriveDayWindowFromBaseline: jest.fn(() => null),
    aggregateSensorStats: jest.fn(() => ({ coverage: { days_covered: 0, coverage_pct: 0 } })),
    readObservationsRange: jest.fn(() => []),
    loadConfig: jest.fn(() => ({})),
    withConfigDefaults: jest.fn(config => ({ ...config, temperatureUnit: config.temperatureUnit || 'c' })),
    aggregateBehavior: jest.fn(() => ({ available: false, activity: { total_episodes: 0 }, regime: 'unknown' })),
    diagnosticMinDays: 7,
    diagnosticTimeoutMs: 150,
    buildDiagnosticPrompt: jest.fn(() => 'prompt'),
    stableHash: jest.fn(() => 'hash'),
    getOracleCachedValue: jest.fn(() => null),
    runAiAgent: jest.fn(async () => ({ text: '# AI', modeId: 'mode' })),
    setOracleCachedValue: jest.fn(),
    setAiStatus: jest.fn(),
    renderFallbackReport: jest.fn(() => '# fallback'),
    diagnosticIdRe: /^[0-9A-Za-z-]+$/,
    normalizeBaselineResidents: jest.fn(data => data),
    formatScheduleEntry: jest.fn(entry => (entry && entry.label ? [entry.label, entry.start_time, entry.end_time].filter(Boolean).join(' ') : '')),
    formatChangeValue: jest.fn(value => {
      if (value === undefined) return 'unset';
      if (value === null) return 'null';
      if (typeof value === 'string') return value || 'empty';
      return JSON.stringify(value);
    }),
    cameraLocationLabel: jest.fn(value => value || 'Not specified'),
    renderResidentCareOverridesMarkdown: jest.fn(overrides => overrides ? 'OVERRIDES\n' : ''),
    renderUntrustedCareSheetMarkdown: jest.fn(content => `CARE:${content}\n`),
    activeCareProfiles: jest.fn(data => data._profiles || []),
    careProfileLabel: jest.fn(profile => profile.common_name || profile.species || profile.id || 'Care profile'),
    careSheetHeadingSubject: jest.fn((resident, terrarium) => resident.name || resident.species || terrarium.resident || 'Primary resident'),
    markdownHeadingText: jest.fn(value => String(value ?? '')),
    piClient: { getJson: jest.fn(async () => ({ probes: {} })) },
    residentSighted: jest.fn(entry => !!entry.sighted),
    residentConfirmed: jest.fn(entry => !!entry.confirmed),
    residentNotes: jest.fn(entry => entry.notes || ''),
    dateFactory: () => new Date('2026-07-10T12:00:00Z'),
    logger: quietLogger(),
    tPaths: { notesDir, observationsDir, baselineJsonFile, terrarium: { id: 'primary', name: 'Primary', resident: 'Gaia', has_sensors: true } },
    diagnosticsDir,
    observationsDir,
    baselineJsonFile,
    ...overrides
  };
}

beforeEach(() => {
  cleanRoot();
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('backup service', () => {
  test('builds restore upload middleware and skips non-multipart requests', () => {
    const upload = jest.fn();
    const { service, multer, single } = backupServiceWithUpload(upload);
    const req = { is: jest.fn(() => false) };
    const next = jest.fn();

    service.parseRestoreArchiveUpload(req, fakeResponse(), next);

    expect(multer.memoryStorage).toHaveBeenCalled();
    expect(multer).toHaveBeenCalledWith({ storage: { memory: true }, limits: { fileSize: 512 * 1024 * 1024, files: 1 } });
    expect(single).toHaveBeenCalledWith('archive');
    expect(upload).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('passes successful multipart uploads through to the next middleware', async () => {
    const { service } = backupServiceWithUpload((req, res, done) => done());
    const req = { is: jest.fn(() => true) };
    const next = jest.fn();

    await service.parseRestoreArchiveUpload(req, fakeResponse(), next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  test('maps multer upload failures to restore-safe client errors', async () => {
    let res = fakeResponse();
    await createBackupService({ multer: Object.assign(jest.fn(() => ({ single: () => (req, response, done) => done({ code: 'LIMIT_FILE_SIZE' }) })), { memoryStorage: jest.fn() }) })
      .parseRestoreArchiveUpload({ is: () => true }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Backup archive is too large for restore preview/apply.', code: 'LIMIT_FILE_SIZE' });

    res = fakeResponse();
    await createBackupService({ multer: Object.assign(jest.fn(() => ({ single: () => (req, response, done) => done({}) })), { memoryStorage: jest.fn() }) })
      .parseRestoreArchiveUpload({ is: () => true }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Failed to read backup archive upload.', code: 'RESTORE_ARCHIVE_UPLOAD_FAILED' });
  });
});

describe('diagnostic service extracted helpers', () => {
  test('renders baseline context markdown from injected baseline helpers', () => {
    const deps = diagnosticDeps();
    const service = createDiagnosticService(deps);

    expect(service.buildContextBaselineMarkdown(null, { species: 'gecko' })).toContain('Baseline specs not found');

    const sparse = {
      enclosure: {},
      soil: {},
      schedules: { main_lights: [], uvb_lights: { timer: [] }, fogger: [], mist_king: [], ventilation: { timer: [] } },
      resident: {},
      residents: [],
      care_reconciliation: { status: '', results: [{ label: 'Compatible target', status: 'compatible', original_status: 'compatible' }] },
      cleanup_crew: { springtails: [], isopods: [], other: [] },
      plants: { background: [], cork_mounted: [], ground: [] }
    };
    const sparseMd = service.buildContextBaselineMarkdown(sparse, {});
    expect(sparseMd).toContain('Camera placement: Not specified');
    expect(sparseMd).toContain('Not configured');
    expect(sparseMd).toContain('Primary resident — resident species');
    expect(sparseMd).not.toContain('Overall status:');

    expect(service.buildContextBaselineMarkdown({ resident: {} })).toContain('No captured enclosure change events');
    expect(service.buildContextBaselineMarkdown({ resident: {} }, { species: 'tree boa' })).toContain('Primary resident — tree boa');
    expect(service.buildContextBaselineMarkdown({})).toContain('Primary resident — resident species');
    expect(service.buildContextBaselineMarkdown({ care_sheet: 'unnamed resident care sheet' }, {})).toContain('Primary resident care sheet');
    expect(service.buildContextBaselineMarkdown({ resident: null })).not.toContain('Primary resident');
    expect(service.buildResidentHusbandryMarkdown({ resident: null, general_instructions: 'Daily care.' })).toContain('General caretaker instructions');
    expect(service.buildResidentHusbandryMarkdown({ resident: null, general_instructions: 'Daily care.' })).not.toContain('Primary resident');
    expect(service.buildContextBaselineMarkdown({ resident: {}, care_reconciliation: {} })).not.toContain('Care target reconciliation');
    expect(service.buildResidentHusbandryMarkdown({ resident: { species: 'frog' } })).toContain('Primary resident — frog');
    const branchy = {
      schedules: {},
      enclosure_change_log: [{}],
      resident: {},
      _profiles: [{ id: 'other-profile' }],
      care_reconciliation: {
        results: [
          { label: 'Review', status: 'compatible', review_required: true, summary: 'Needs review', secondary_advisories: [{ status: 'watch' }] },
          { review_required: true, secondary_advisories: [{}] },
          { label: 'No advisory', review_required: true }
        ]
      }
    };
    const branchyMd = service.buildContextBaselineMarkdown(branchy, {});
    expect(branchyMd).toContain('unknown time: changed baseline');
    expect(branchyMd).toContain('other-profile (unknown)');
    expect(branchyMd).not.toContain('Needs review');
    expect(branchyMd).not.toContain('watch');
    expect(branchyMd).not.toContain('review needed');

    const full = {
      enclosure: { dimensions: '24x24x36', door: 'front', camera: 'wide angle', camera_location: 'inside' },
      soil: { leaf_litter: 'oak', deep_soil: 'bioactive', drainage: 'LECA' },
      schedules: {
        main_lights: ['raw timer', { label: 'Daylight', start_time: '08:00', end_time: '20:00' }],
        uvb_lights: { bulb: 'Arcadia', last_changed_date: '2026-01-01', timer: [{ label: 'UVB', start_time: '09:00' }] },
        fogger: [{ label: 'Fog', start_time: '06:00' }],
        mist_king: [{ label: 'Rain', start_time: '18:00' }],
        ventilation: { fans: 'dual', airflow: 'cross', timer: [{ foo: 'fallback timer' }] }
      },
      enclosure_change_log: [
        { timestamp: '2026-07-09T12:00:00Z', category: 'hardware', summary: 'Changed camera' },
        { action: 'added', path: 'soil.depth' }
      ],
      resident: { name: 'Gaia', species: 'gecko', origin: 'CB', dob: '2020-01-01', diet: ['crickets'], care_overrides: { humidity: 'high' }, care_profile_id: 'p1' },
      general_instructions: 'Mist daily.',
      care_sheet: 'Keep humid.',
      _profiles: [
        { id: 'p1', common_name: 'Gecko', source: 'keeper' },
        { id: 'p2', common_name: 'Frog', source: 'library', care_sheet: 'Frog care.' },
        { id: 'p3', common_name: 'Snake' }
      ],
      residents: [{ active: true, care_profile_id: 'p2', id: 'frog-id' }, { active: true, care_profile_id: 'p2', name: 'Froggo' }, { active: false, care_profile_id: 'p3', name: 'Hidden' }],
      care_reconciliation: {
        status: 'review',
        results: [
          { label: 'Humidity', status: 'warning', accepted: true, reason: 'Saved target is low.', secondary_advisories: [{ summary: 'Plant prefers humidity', residents: ['Gaia'] }] },
          { label: 'Temperature', status: 'compatible', original_status: 'compatible', secondary_advisories: [] }
        ]
      },
      cleanup_crew: { springtails: ['white'], isopods: ['dwarf'], other: ['snail', ''] },
      plants: { background: ['pothos'], cork_mounted: ['orchid'], ground: ['moss'] }
    };
    const fullMd = service.buildContextBaselineMarkdown(full, { species: 'fallback species' });
    expect(fullMd).toContain('Dimensions: 24x24x36');
    expect(fullMd).toContain('- raw timer');
    expect(fullMd).toContain('{"foo":"fallback timer"}');
    expect(fullMd).toContain('Changed camera');
    expect(fullMd).toContain('unknown time: added soil.depth');
    expect(fullMd).toContain('OVERRIDES');
    expect(fullMd).toContain('CARE:Keep humid.');
    expect(fullMd).toContain('frog-id, Froggo');
    expect(fullMd).not.toContain('Plant prefers humidity; residents: Gaia');
    expect(fullMd).toContain('Springtails');
    expect(fullMd).toContain('Cork-mounted / epiphytes');
  });

  test('renders sensor evidence across unavailable, empty, and ambient states', async () => {
    let deps = diagnosticDeps();
    let service = createDiagnosticService(deps);
    await expect(service.buildSensorTelemetryMarkdown(null)).resolves.toContain('Sensors are not enabled');
    await expect(service.buildSensorTelemetryMarkdown({ id: 'off', has_sensors: false })).resolves.toContain('Sensors are not enabled');
    await expect(service.buildSensorTelemetryMarkdown({ id: 'ambient', role: 'reference', has_sensors: true })).resolves.toContain('room-reference zone');

    const timestamp = deps.dateFactory().toISOString();
    const latest = { contract_version: 'sensor-telemetry-v2', timestamp, probe_series: [
      { series_id: 'top', name: 'Top', purpose: 'Air monitoring', recorded_label: 'top', metadata_status: 'resolved' }
    ], readings: { top: { temp_c: 25, humidity_pct: 70 } } };
    const sensorsService = {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: jest.fn(async () => latest),
      loadSensorHistoryWindow: jest.fn(async () => { throw Object.assign(new Error('private /path detail'), { code: 'SENSOR_AUTHORITY_DOWN' }); })
    };
    deps = diagnosticDeps({ sensorsService });
    const unavailable = await createDiagnosticService(deps).buildSensorTelemetryMarkdown({ id: 'primary', has_sensors: true });
    expect(unavailable).toContain('**Latest status:** ok');
    expect(unavailable).toContain('History unavailable — SENSOR_AUTHORITY_DOWN');
    expect(unavailable).not.toContain('private /path detail');

    sensorsService.loadSensorHistoryWindow.mockResolvedValue({
      source: 'demo_session_cache', metadata: {}, diagnostics: [{ code: 'NO_ROWS', message: 'safe' }],
      terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] },
      ambientHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] }
    });
    const empty = await createDiagnosticService(deps).buildSensorTelemetryMarkdown({ id: 'primary', has_sensors: true });
    expect(empty).toContain('**History status:** no_rows');
    expect(empty).toContain('**Diagnostics:** NO_ROWS');
    expect(empty).toContain('No historical sensor series in the selected period');

    const piGet = jest.fn(async url => url.includes('ambient')
      ? { timestamp, probes: { room: { temp_c: 20, humidity_pct: 50 } } }
      : null);
    deps = diagnosticDeps({ sensorsService, piClient: { getJson: piGet },
      getRegistryTerrariums: jest.fn(() => [{ id: 'ambient', role: 'reference' }]) });
    const ambient = await createDiagnosticService(deps).buildSensorTelemetryMarkdown({ id: 'primary', has_sensors: true });
    expect(ambient).toContain('Room reference (ambient):** 20.0 °C, 50.0% RH');
    expect(ambient).toContain('enclosure averages 5.0 °C vs room');
    expect(ambient).toContain('RH delta 20.0%');
  });

  test('uses the shared history loader rather than legacy history fetchers', async () => {
    const loadSensorHistoryWindow = jest.fn(async () => ({ source: 'server_sensor_authority', metadata: {}, diagnostics: [],
      terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] }, ambientHistory: { rows: [] } }));
    const deps = diagnosticDeps({ sensorsService: { trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: jest.fn(async () => null), loadSensorHistoryWindow } });
    await createDiagnosticService(deps).buildSensorTelemetryMarkdown({ id: 'primary', has_sensors: true },
      { timeframe: 5, tPaths: deps.tPaths, asOf: '2026-07-10T12:00:00.000Z' });
    expect(loadSensorHistoryWindow).toHaveBeenCalledWith(expect.objectContaining({
      query: { as_of: '2026-07-10T12:00:00.000Z' }, window: expect.objectContaining({ range_days: 30 })
    }));
    expect(deps.fetchAllCanonicalHistory).toBeUndefined();
    expect(deps.fetchPiHistoryRange).not.toHaveBeenCalled();
  });

  test('context dumps omit retired inference even when historical analysis exists', async () => {
    const deps = diagnosticDeps();
    fs.mkdirSync(deps.observationsDir, { recursive: true });
    fs.writeFileSync(path.join(deps.observationsDir, '2026-07-10-observations.jsonl'), [
      JSON.stringify({ image_time: '2026-07-10T10:00:00Z', observation: { concerns: [] } }),
      JSON.stringify({ image_time: '2026-07-10T10:05:00Z', color: {}, condensation: {}, observation: { concerns: [] } })
    ].join('\n') + '\n', 'utf8');
    const service = createDiagnosticService(deps);
    const dump = await service.contextDump(deps.tPaths, { logs: 'false', sightings: 'false', reports: 'false', telemetry: 'false' });
    expect(dump.body.markdown).not.toContain('Daily Observation Stats');
    expect(dump.body.markdown).not.toContain('Caretaker Logs');
    expect(dump.body.markdown).not.toContain('Resident Sightings');
    expect(dump.body.markdown).not.toContain('Recent Narrative Reports');
  });

  test('diagnostic router delegates every selected route to the service API', async () => {
    const service = {
      diagnosticsBundle: jest.fn(async () => ({
        buffer: Buffer.from('zip'),
        headers: { 'Content-Type': 'application/zip', 'X-Test': 'bundle' }
      })),
      contextDump: jest.fn(async () => ({ status: 202, body: { context: true } }))
    };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.tPaths = { terrariumId: 'primary' };
      next();
    });
    app.use(createDiagnosticRouter({ service }));

    const bundle = await request(app).post('/api/diagnostics/bundle').send({ feedbackNote: 'note' });
    expect(bundle.status).toBe(200);
    expect(bundle.headers['x-test']).toBe('bundle');
    expect(service.diagnosticsBundle).toHaveBeenCalledWith('note');

    const context = await request(app).get('/api/context-dump?timeframe=7');
    expect(context.status).toBe(202);
    expect(service.contextDump).toHaveBeenCalledWith({ terrariumId: 'primary' }, expect.objectContaining({ timeframe: '7' }));

    expect((await request(app).post('/api/diagnostic').send({ windowDays: 30 })).status).toBe(404);
    expect((await request(app).get('/api/diagnostic')).status).toBe(404);
    expect((await request(app).get('/api/diagnostic/abc')).status).toBe(404);
    expect((await request(app).delete('/api/diagnostic/abc')).status).toBe(404);
  });

  test('diagnostic router supports route group aliases and explicit route names', async () => {
    let app = express();
    app.use((req, res, next) => {
      req.tPaths = { terrariumId: 'primary' };
      next();
    });
    app.use(createDiagnosticRouter({
      routes: ['context'],
      service: { contextDump: jest.fn(async () => ({ body: { alias: true } })) }
    }));
    expect((await request(app).get('/api/context-dump')).body).toEqual({ alias: true });

    app = express();
    app.use((req, res, next) => {
      req.tPaths = { terrariumId: 'primary' };
      next();
    });
    app.use(createDiagnosticRouter({
      routes: ['context-dump'],
      service: { contextDump: jest.fn(async () => ({ body: { explicit: true } })) }
    }));
    expect((await request(app).get('/api/context-dump')).body).toEqual({ explicit: true });
  });

  test('diagnostic router can build its service from injected deps for a selected route', async () => {
    const deps = diagnosticDeps({
      env: { PI_API_URL: 'http://pi' }
    });
    fs.mkdirSync(path.dirname(deps.registryFile), { recursive: true });
    fs.writeFileSync(deps.registryFile, '{}', 'utf8');
    const app = express();
    app.use(express.json());
    app.use(createDiagnosticRouter({
      routes: ['bundle'],
      fs,
      path,
      notesDir: deps.notesDir,
      timelapseDir: deps.timelapseDir,
      timelapseHostDir: deps.timelapseHostDir,
      publicDir: deps.publicDir,
      registryFile: deps.registryFile,
      env: deps.env,
      loadRegistry: deps.loadRegistry,
      buildSetupChecks: deps.buildSetupChecks,
      getRegistryTerrariums: deps.getRegistryTerrariums,
      isReferenceZone: deps.isReferenceZone,
      aiStatusPayload: deps.aiStatusPayload,
      smtpValidationCheck: deps.smtpValidationCheck,
      createDiagnosticsBundle: deps.createDiagnosticsBundle,
      dateFactory: deps.dateFactory,
      logger: deps.logger
    }));
    const response = await request(app).post('/api/diagnostics/bundle').send({});
    expect(response.status).toBe(200);
    expect(response.headers['x-diagnostics-sha256']).toBe('f'.repeat(64));
  });

  test('diagnostic bundle collects sensor descriptors from logical series resolver or terrarium configs', async () => {
    const logicalSeriesResolver = {
      listLogicalSeries: jest.fn(() => ({}))
    };
    const deps = diagnosticDeps({ logicalSeriesResolver });
    const service = createDiagnosticService(deps);
    const bundleRes = await service.diagnosticsBundle('test note');
    expect(bundleRes.status).toBeUndefined();
    expect(bundleRes.headers).toBeDefined();
    expect(deps.createDiagnosticsBundle).toHaveBeenCalledWith(expect.objectContaining({
      sensorDescriptors: []
    }));

    // Terrarium config fallback
    const configDeps = diagnosticDeps({
      getRegistryTerrariums: jest.fn(() => [{ id: 'primary', role: 'terrarium' }]),
      loadConfig: jest.fn(() => ({ sensors: { probes: ['top_temp', { label: 'bottom_temp' }, { unlabeled: true }] } })),
      withConfigDefaults: jest.fn(cfg => cfg)
    });
    const configService = createDiagnosticService(configDeps);
    await configService.diagnosticsBundle('test note');
    expect(configDeps.createDiagnosticsBundle).toHaveBeenCalled();
  });

  test('diagnostic bundle maps dependency failures to a typed response', async () => {
    const deps = diagnosticDeps({ createDiagnosticsBundle: jest.fn(async () => { throw new Error('bundle broke'); }) });
    await expect(createDiagnosticService(deps).diagnosticsBundle('note')).resolves.toEqual({ status: 500, body: { error: 'Failed to create diagnostics bundle.', code: 'DIAGNOSTICS_BUNDLE_FAILED' } });
  });

  test('context dump returns unresolved context and reports malformed historical rows safely', async () => {
    const deps = diagnosticDeps({ residentContextReader: { enabled: true, current: () => ({ outcome: 'ambiguous' }) } });
    expect(await createDiagnosticService(deps).contextDump(deps.tPaths, {})).toMatchObject({ status: 503, body: { code: 'RESIDENT_CONTEXT_AMBIGUOUS' } });
    deps.residentContextReader.current = () => ({ outcome: 'active', resident_id: 'gaia' });
    fs.mkdirSync(deps.observationsDir, { recursive: true });
    fs.writeFileSync(path.join(deps.observationsDir, '2026-07-10-observations.jsonl'), '{bad}\n' + JSON.stringify({ type: 'caretaker_note', timestamp: '2026-07-10T10:00:00Z', note: 'ok', actions: { misted: false } }) + '\n');
    const result = await createDiagnosticService(deps).contextDump(deps.tPaths, { telemetry: 'false' });
    expect(result.body.markdown).toContain('Caretaker Note:** ok');
    expect(result.body.markdown).not.toContain('Actions Taken');
  });

  test('diagnostic context helpers cover historical fallback and habitat-only filtering', async () => {
    const deps = diagnosticDeps({ residentContextReader: { enabled: true, current: () => ({ outcome: 'active', resident_id: 'gaia' }), at: () => ({ outcome: 'active', resident_id: 'other' }) } });
    fs.mkdirSync(deps.observationsDir, { recursive: true });
    fs.writeFileSync(path.join(deps.observationsDir, '2026-07-10-observations.jsonl'), JSON.stringify({ image_time: '2026-07-10T10:00:00Z', resident_id: 'gaia', caretaker_insights: [{ habitat_only: true, text: 'habitat' }, { habitat_only: false, text: 'identity' }] }) + '\n');
    fs.writeFileSync(path.join(deps.observationsDir, '2026-07-10-report.json'), JSON.stringify({ cadence: 'daily', date: '2026-07-10', sections: [{ title: 'S', content: 'report text' }, {}] }));
    const result = await createDiagnosticService(deps).contextDump(deps.tPaths, { timeframe: '7' });
    expect(result.body.markdown).not.toContain('habitat');
    expect(result.body.markdown).not.toContain('identity');
    expect(result.body.markdown).not.toContain('report text');
    expect(deps.runAiAgent).not.toHaveBeenCalled();
    expect(deps.getOracleCachedValue).not.toHaveBeenCalled();
  });

  test('context dump emits the empty-directory report contract', async () => {
    const deps = diagnosticDeps();
    fs.rmSync(deps.observationsDir, { recursive: true, force: true });
    const result = await createDiagnosticService(deps).contextDump(deps.tPaths, { telemetry: 'false' });
    expect(result.body.markdown).toContain('No caretaker notes recorded');
  });

  test('empty-directory context dump omits the resident line when occupancy is not applicable', async () => {
    const deps = diagnosticDeps({ residentContextReader: { enabled: true, current: () => ({ outcome: 'not_applicable', context_epoch: 'e' }) } });
    fs.rmSync(deps.observationsDir, { recursive: true, force: true });
    const result = await createDiagnosticService(deps).contextDump(deps.tPaths, { telemetry: 'false' });
    expect(result.body.markdown).not.toContain('Resident:');
  });

});
