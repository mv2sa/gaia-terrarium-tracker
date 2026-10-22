'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { AS_OF, createService, makePaths } = require('./helpers/report-service-fixture');

const roots = new Set();

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-latest-service-coverage-'));
  roots.add(root);
  return root;
}

function scopedPaths(root, id = 'coverage-enclosure') {
  return makePaths(root, { id, name: 'Synthetic coverage habitat', has_sensors: false });
}

function stubStore(overrides = {}) {
  return {
    read: jest.fn(async scope => ({
      contract_version: 'keeper-report-latest-v1', scope, status: 'absent', saved_at: null, report: null
    })),
    publish: jest.fn((_scope, report) => ({
      contract_version: 'keeper-report-latest-v1', scope: { id: report.scope.id, kind: report.scope.kind },
      status: 'saved', saved_at: AS_OF, report
    })),
    withGeneration: async (_scopeId, operation) => operation(),
    ...overrides
  };
}

function routerApp(service, terrarium = { id: 'coverage-enclosure', name: 'Synthetic coverage habitat' }) {
  const app = express();
  app.use((req, _res, next) => {
    req.tPaths = { terrarium, demo: false };
    next();
  });
  app.use(createDiagnosticRouter({ routes: ['reports'], service }));
  return app;
}

afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

test('missing restore epoch defaults to zero; unexpected fence getter errors normalize safely', async () => {
  const root = makeRoot();
  const paths = scopedPaths(root);
  const store = stubStore();
  const { service } = createService(root, {
    reportLatestStore: store,
    resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
  });
  await expect(service.getLatestReport(paths, 'coverage-enclosure')).resolves.toMatchObject({ status: 'absent' });
  expect(store.read).toHaveBeenCalledWith({ id: 'coverage-enclosure', kind: 'enclosure' });

  const badFence = Object.defineProperty({}, 'isBlocked', {
    get() { throw new Error('private restore fence detail'); }
  });
  const broken = createService(root, { reportLatestStore: store, reportRestoreFence: badFence,
    resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' }) }).service;
  await expect(broken.getLatestReport(paths, 'coverage-enclosure')).rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });
});

test('default context Markdown builder uses the shared baseline renderers', () => {
  const root = makeRoot();
  const profiles = [
    { id: 'profile-current', name: 'Primary profile', source: 'manual', care_sheet: 'Primary sheet' },
    { id: 'profile-extra', name: 'Additional profile', care_sheet: 'Additional sheet' },
    { id: 'profile-unlinked', name: 'Unlinked profile', source: 'manual' }
  ];
  const data = {
    bioactive: true,
    enclosure: { dimensions: '30 cm', door: 'Front', camera: 'Camera', camera_location: 'front_center' },
    environment_targets: { temperature_day: { min_c: 22, max_c: 26 } },
    soil: { leaf_litter: '2 cm' },
    schedules: {
      main_lights: [{ time: '08:00' }, { action: 'OFF' }, 'Manual timer'],
      uvb_lights: { bulb: 'UVB', last_changed_date: '2026-01-01', timer: [{ time: '10:00' }] },
      ventilation: { fans: 'Two fans', airflow: 'Gentle', timer: [] }
    },
    enclosure_change_log: [
      { timestamp: '2026-10-10T12:00:00.000Z', category: 'schedule', summary: 'Schedule updated' },
      { timestamp: '2026-10-09T12:00:00.000Z', action: 'removed', path: 'hardware.legacy' },
      {}
    ],
    resident: { id: 'resident-a', name: 'Fixture resident', species: 'Fixture species', origin: 'Captive bred',
      dob: '2020-01-01', care_profile_id: 'profile-current', diet: ['greens'], care_overrides: {} },
    residents: [{ id: 'resident-a', name: 'Fixture resident', active: true, care_profile_id: 'profile-current' },
      { id: 'resident-no-name', name: '', active: true, care_profile_id: 'profile-current' },
      { id: 'resident-b', name: 'Second resident', active: true, care_profile_id: 'profile-extra' },
      { id: 'inactive-resident', name: 'Inactive resident', active: false, care_profile_id: 'profile-extra' }],
    care_profiles: profiles, plants: { ground: [{ name: 'Synthetic plant' }] },
    cleanup_crew: { isopods: [{ name: 'Synthetic crew' }] }, general_instructions: 'Synthetic keeper instructions.'
  };
  const { service } = createService(root, { activeCareProfiles: value => value.care_profiles || [] });
  const markdown = service.buildContextBaselineMarkdown(data, { id: 'coverage-enclosure', species: 'Fixture species' });
  expect(markdown).toContain('Hardware & Structural Baselines');
  expect(markdown).toContain('Recent Enclosure Change Events');
  expect(markdown).toContain('Primary resident');
  expect(markdown).toContain('Additional profile care sheet');
  expect(markdown).toContain('residents: Second resident');
  expect(markdown).toContain('Schedule updated');
  expect(markdown).toContain('removed hardware.legacy');
  const disabled = service.buildContextBaselineMarkdown({ ...data, bioactive: false }, { id: 'coverage-enclosure' });
  expect(disabled).toContain('Bioactive off');
  const empty = service.buildContextBaselineMarkdown({}, {});
  expect(empty).toContain('No captured enclosure change events yet.');
  expect(empty).toContain('resident species');
  const noResidentArray = service.buildContextBaselineMarkdown({
    resident: { id: 'resident-a', name: 'Fixture resident', species: 'Fixture species', care_profile_id: 'profile-current' },
    care_profiles: [{ id: 'profile-current', name: 'Primary profile' }, { id: 'profile-extra', name: 'Additional profile' }]
  }, { id: 'coverage-enclosure' });
  expect(noResidentArray).toContain('Active care profiles');
});

test('context dump preserves an empty caretaker-note log entry without inventing note text', async () => {
  const root = makeRoot();
  const paths = makePaths(root);
  fs.mkdirSync(paths.observationsDir, { recursive: true });
  fs.writeFileSync(path.join(paths.observationsDir, '2026-10-12-observations.jsonl'), JSON.stringify({
    type: 'caretaker_note', timestamp: '2026-10-12T10:00:00.000Z', note: ''
  }) + '\n');
  const { service } = createService(root);
  const result = await service.contextDump(paths, {
    timeframe: '3', baseline: 'false', stats: 'false', telemetry: 'false', sightings: 'false', reports: 'false'
  });
  expect(result.body.markdown).toContain('Caretaker Logs');
  expect(result.body.markdown).not.toContain('**Caretaker Note:**');
});

test('missing latest-store collaborators return bounded service errors before reading or generating', async () => {
  const root = makeRoot();
  const paths = scopedPaths(root);
  const { service } = createService(root);
  await expect(service.getLatestReport(paths, 'coverage-enclosure'))
    .rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
  await expect(service.generateLatestReport(paths, { sensors: 'false' }, 'coverage-enclosure'))
    .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
});

test('report_id alias and missing initial progress entry use one report-id save-stage lifecycle', async () => {
  const root = makeRoot();
  const paths = scopedPaths(root);
  let reportIdReads = 0;
  const query = { sensors: 'false' };
  Object.defineProperty(query, 'reportId', {
    enumerable: true,
    get() { reportIdReads += 1; return reportIdReads <= 2 ? 'report-id-alias' : ''; }
  });
  let expectedProgressId = 'report-id-alias';
  const store = stubStore({ publish: jest.fn((scope, report) => {
    progressDuringPublish = service.reportProgressExact(scope.id, expectedProgressId);
    return { contract_version: 'keeper-report-latest-v1', scope, status: 'saved', saved_at: AS_OF, report };
  }) });
  let service;
  let progressDuringPublish;
  service = createService(root, {
    reportLatestStore: store,
    resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
  }).service;

  const result = await service.generateLatestReport(paths, query, 'coverage-enclosure');
  expect(result.body.status).toBe('saved');
  expect(progressDuringPublish).toMatchObject({
    status: 'generating', stage: 'assembly', action: 'Saving report', pct: 86,
    completed_units: 7, total_units: 8, unit: 'work_items', elapsed_ms: expect.any(Number)
  });
  expect(reportIdReads).toBeGreaterThanOrEqual(2);
  expect(service.reportProgressExact('coverage-enclosure', 'report-id-alias')).toEqual({ status: 'idle' });

  expectedProgressId = 'legacy-report-id';
  const legacyAliasResult = await service.generateLatestReport(paths,
    { sensors: 'false', report_id: 'legacy-report-id' }, 'coverage-enclosure');
  expect(legacyAliasResult.body.status).toBe('saved');
  expect(progressDuringPublish).toMatchObject({
    status: 'generating', stage: 'assembly', action: 'Saving report', pct: 86,
    completed_units: 7, total_units: 8, unit: 'work_items'
  });
  expect(service.reportProgressExact('coverage-enclosure', 'legacy-report-id')).toEqual({ status: 'idle' });
});

test('scope kind changes after report generation prevent publication and clean retained progress', async () => {
  const root = makeRoot();
  const paths = scopedPaths(root);
  let scopeLookups = 0;
  const store = stubStore();
  const { service } = createService(root, {
    reportLatestStore: store,
    resolveRegisteredReportScope: id => {
      scopeLookups += 1;
      return { id, kind: scopeLookups === 1 ? 'enclosure' : 'reference' };
    },
    reportRestoreFence: { isBlocked: () => false, epoch: () => 1 }
  });
  await expect(service.generateLatestReport(paths, { sensors: 'false', reportId: 'scope-kind-change' }, 'coverage-enclosure'))
    .rejects.toMatchObject({ code: 'REPORT_SCOPE_UNAVAILABLE' });
  expect(store.publish).not.toHaveBeenCalled();
  expect(service.reportProgressExact('coverage-enclosure', 'scope-kind-change')).toEqual({ status: 'idle' });
});

test('report validator failure preserves the previous slot and cleans the same report id', async () => {
  const root = makeRoot();
  const paths = scopedPaths(root);
  await jest.isolateModulesAsync(async () => {
    jest.doMock('../lib/report-response-validation', () => {
      const actual = jest.requireActual('../lib/report-response-validation');
      return { ...actual, validateReport: jest.fn(() => { throw new Error('malformed generated fixture'); }) };
    });
    try {
      const { createService: createIsolatedService } = require('./helpers/report-service-fixture');
      const store = stubStore({ publish: jest.fn() });
      const { service } = createIsolatedService(root, {
        reportLatestStore: store,
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' }),
        reportRestoreFence: { isBlocked: () => false, epoch: () => 0 }
      });
      const result = await service.generateLatestReport(paths,
        { sensors: 'false', reportId: 'validator-rejects' }, 'coverage-enclosure');
      expect(result).toMatchObject({ status: 500, body: { code: 'REPORT_VALIDATION_FAILED' } });
      expect(store.publish).not.toHaveBeenCalled();
      expect(service.reportProgressExact('coverage-enclosure', 'validator-rejects')).toEqual({ status: 'idle' });
    } finally {
      jest.dontMock('../lib/report-response-validation');
    }
  });
});

test('latest routes bound absent collaborators and unknown service errors without leaking details', async () => {
  const tPaths = { terrarium: { id: 'coverage-enclosure', name: 'Synthetic coverage habitat' }, demo: false };
  const missingGet = routerApp({});
  const getResponse = await request(missingGet).get('/api/reports/latest?terrarium=coverage-enclosure');
  expect(getResponse).toMatchObject({ status: 503, body: { code: 'REPORT_LATEST_UNAVAILABLE' } });
  expect(getResponse.headers['cache-control']).toBe('private, no-store');

  const missingPost = routerApp({});
  const postResponse = await request(missingPost).post('/api/reports?terrarium=coverage-enclosure');
  expect(postResponse).toMatchObject({ status: 503, body: { code: 'REPORT_SAVE_FAILED' } });
  expect(postResponse.headers['cache-control']).toBe('private, no-store');

  const unknown = routerApp({ getLatestReport: async () => { throw Object.assign(new Error('/private/root'), { code: 'PRIVATE_UNMAPPED_FAILURE' }); } });
  const fallback = await request(unknown).get('/api/reports/latest?terrarium=coverage-enclosure');
  expect(fallback).toMatchObject({ status: 503, body: { code: 'REPORT_LATEST_UNAVAILABLE' } });
  expect(fallback.text).not.toContain('/private/root');
  expect(fallback.headers['cache-control']).toBe('private, no-store');
  expect(tPaths.terrarium.id).toBe('coverage-enclosure');
});

test('diagnostics bundle covers resolver failure, legacy probe fallback, and bounded setup failure', async () => {
  const root = makeRoot();
  const terrariums = [{ id: 'coverage-enclosure' }];
  const createDiagnosticsBundle = jest.fn(async () => ({ buffer: Buffer.from('synthetic archive'), sha256: 'synthetic-hash' }));
  const registryDeps = {
    loadRegistry: () => ({}), getRegistryTerrariums: () => terrariums, isReferenceZone: () => false,
    buildSetupChecks: () => ({ overall_status: 'unknown' }), smtpValidationCheck: () => ({}),
    createDiagnosticsBundle, env: { PI_API_URL: '' }
  };
  const resolverLogger = { error: jest.fn() };
  const resolverService = createService(root, {
    ...registryDeps, logger: resolverLogger,
    logicalSeriesResolver: { listLogicalSeries: () => { throw new Error('private resolver detail'); } }
  }).service;
  const resolverResult = await resolverService.diagnosticsBundle('');
  expect(resolverResult.buffer).toEqual(Buffer.from('synthetic archive'));
  expect(createDiagnosticsBundle.mock.calls[0][0].sensorDescriptors).toEqual([]);
  expect(resolverLogger.error).not.toHaveBeenCalled();

  const emptyResolverBundle = jest.fn(async () => ({ buffer: Buffer.from('empty resolver archive'), sha256: 'empty-resolver-hash' }));
  const emptyResolverService = createService(root, {
    ...registryDeps, env: { PI_API_URL: 'http://synthetic-pi.invalid' }, createDiagnosticsBundle: emptyResolverBundle,
    logicalSeriesResolver: { listLogicalSeries: () => ({}) }
  }).service;
  await emptyResolverService.diagnosticsBundle('');
  expect(emptyResolverBundle.mock.calls[0][0]).toMatchObject({ sensorStatus: { state: 'unknown' }, sensorDescriptors: [] });

  const configuredPiBundle = jest.fn(async () => ({ buffer: Buffer.from('configured-pi archive'), sha256: 'configured-pi-hash' }));
  const configuredPi = createService(root, {
    ...registryDeps, env: { PI_API_URL: 'http://synthetic-pi.invalid' }, createDiagnosticsBundle: configuredPiBundle
  }).service;
  await configuredPi.diagnosticsBundle('');
  expect(configuredPiBundle.mock.calls[0][0].sensorStatus).toEqual({ state: 'unknown' });

  const fallbackBundle = jest.fn(async () => ({ buffer: Buffer.from('fallback archive'), sha256: 'fallback-hash' }));
  const fallbackService = createService(root, {
    ...registryDeps,
    createDiagnosticsBundle: fallbackBundle,
    sensorsService: {},
    withConfigDefaults: value => value,
    getTerrariumPaths: () => ({ configFile: '/synthetic/config.json' }),
    loadConfig: () => ({ sensors: { probes: ['probe-a', { label: 'probe-b' }, {}] } })
  }).service;
  const fallbackResult = await fallbackService.diagnosticsBundle('');
  expect(fallbackResult.buffer).toEqual(Buffer.from('fallback archive'));
  expect(fallbackBundle.mock.calls[0][0].sensorDescriptors).toHaveLength(2);

  const errorLogger = { error: jest.fn() };
  const failed = createService(root, {
    ...registryDeps, logger: errorLogger,
    buildSetupChecks: () => { throw new Error('private setup path'); }
  }).service;
  await expect(failed.diagnosticsBundle('')).resolves.toMatchObject({
    status: 500, body: { code: 'DIAGNOSTICS_BUNDLE_FAILED' }
  });
  expect(errorLogger.error).toHaveBeenCalledTimes(1);
});

test('diagnostic bundle probes object and string legacy labels without rewriting source configuration', async () => {
  const root = makeRoot();
  const config = { sensors: { probes: ['probe-a', { label: 'probe-b' }, {}] } };
  const bundle = jest.fn(async () => ({ buffer: Buffer.from('private synthetic archive'), sha256: 'synthetic-hash' }));
  const { service } = createService(root, {
    loadRegistry: () => ({}), getRegistryTerrariums: () => [{ id: 'coverage-enclosure' }],
    isReferenceZone: () => false, buildSetupChecks: () => ({}), smtpValidationCheck: () => ({}), env: {},
    logicalSeriesResolver: null, sensorsService: {}, getTerrariumPaths: () => ({ configFile: path.join(root, 'config.json') }),
    loadConfig: () => config, withConfigDefaults: value => value, createDiagnosticsBundle: bundle
  });
  await expect(service.diagnosticsBundle('')).resolves.toMatchObject({ buffer: Buffer.from('private synthetic archive') });
  expect(bundle.mock.calls[0][0].sensorDescriptors).toHaveLength(2);
  expect(config.sensors.probes).toEqual(['probe-a', { label: 'probe-b' }, {}]);
});

test('diagnostic router defaults route selection/service and normalizes empty bundle feedback', async () => {
  const defaultRoutes = createDiagnosticRouter({ service: {} });
  expect(defaultRoutes.stack.map(layer => layer.route?.path).filter(Boolean)).toContain('/api/reports/latest');

  const root = makeRoot();
  const defaultService = createDiagnosticRouter({ routes: ['reports'], fs, path, notesDir: root });
  expect(defaultService.stack.map(layer => layer.route?.path).filter(Boolean)).toContain('/api/reports/latest');

  let submittedNote;
  const app = express();
  app.use(express.json());
  app.use(createDiagnosticRouter({ routes: ['bundle'], service: {
    diagnosticsBundle: async note => { submittedNote = note; return { status: 500, body: { code: 'BUNDLE_FAILED' } }; }
  } }));
  const response = await request(app).post('/api/diagnostics/bundle').send({ feedbackNote: '' });
  expect(response).toMatchObject({ status: 500, body: { code: 'BUNDLE_FAILED' } });
  expect(submittedNote).toBe('');
});

test('legacy context dump uses the no-scope and invalid-bioactive branches safely', async () => {
  const root = makeRoot();
  const paths = scopedPaths(root);
  delete paths.terrarium;
  const service = createService(root).service;
  const noScope = await service.contextDump(paths, { baseline: 'false', logs: 'false', telemetry: 'false' });
  expect(noScope.body.markdown).toContain('Data Report');

  const invalidPaths = scopedPaths(root, 'invalid-bioactive');
  fs.writeFileSync(invalidPaths.baselineJsonFile, JSON.stringify({ bioactive: 'unknown' }));
  await expect(service.contextDump(invalidPaths, { telemetry: 'false' })).resolves.toMatchObject({
    status: 503, body: { code: 'RESIDENT_CONTEXT_UNAVAILABLE' }
  });
});

test('legacy context dump calls injected baseline renderer for normal and not-applicable contexts', async () => {
  const root = makeRoot();
  const paths = scopedPaths(root);
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({ resident: { id: 'resident-a' }, residents: [{ id: 'resident-a' }] }));
  const renderBaseline = jest.fn(() => 'Injected legacy baseline\n');
  const current = jest.fn().mockReturnValueOnce({ outcome: 'available' }).mockReturnValueOnce({ outcome: 'not_applicable' });
  const { service } = createService(root, {
    buildContextBaselineMarkdown: renderBaseline,
    residentContextReader: { enabled: true, current }
  });
  const normal = await service.contextDump(paths, { telemetry: 'false', logs: 'false' });
  expect(normal.body.markdown).toContain('Injected legacy baseline');
  const empty = await service.contextDump(paths, { telemetry: 'false', logs: 'false' });
  expect(empty.body.markdown).toContain('Injected legacy baseline');
  expect(renderBaseline).toHaveBeenCalledTimes(2);
  expect(renderBaseline.mock.calls[1][0].resident).toBeNull();
});

test('hardware change events reach the shared schedules renderer', async () => {
  const root = makeRoot();
  const paths = scopedPaths(root);
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({
    enclosure: { camera: 'Saved camera' }, resident: null, residents: [],
    enclosure_change_log: [{ timestamp: '2026-10-11T12:00:00.000Z', category: 'hardware',
      path: 'enclosure.camera', action: 'changed', old_value: 'Old camera', new_value: 'New camera', summary: 'Camera was moved' }]
  }));
  const { service } = createService(root);
  const report = await service.buildReport(paths, { timeframe: '3', sensors: 'false' });
  expect(report.body.changes.configuration.events).toContainEqual(expect.objectContaining({ category: 'hardware' }));
  expect(report.body.sections.find(section => section.key === 'schedules').markdown).toContain('Changed enclosure.camera: Old camera → New camera');
});
