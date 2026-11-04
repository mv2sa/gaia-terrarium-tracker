'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { mountOverviewTimelineRoutes } = require('../lib/route-wiring/overview-timeline-routes');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { overviewSensorSummaryKey } = require('../lib/overview-sensor-selection');
const { createSensorsService } = require('../lib/services/sensors');

const realId = 'arbitrary-real';
const demoId = 'workspace-demo';
const row = id => ({ id, name: id, has_sensors: true, has_camera: false, role: 'enclosure' });
const savedMean = id => ({ mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: id, label: 'recorded-probe' }] });

function makeFixture({ demo = false, historyReader, historySource = 'server', withResolver = true,
  useRealSensorHistory = false, demoMarkedWithoutAuth = false, runtimeLifecycle } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overview-summary-wiring-'));
  const paths = Object.fromEntries(['notes', 'demo', 'camera', 'public', 'scratch', 'staging'].map(name => [
    name, path.join(root, name)
  ]));
  for (const directory of Object.values(paths)) fs.mkdirSync(directory, { recursive: true });
  for (const id of [realId, demoId]) {
    for (const name of ['photos', 'observations', 'sensors']) fs.mkdirSync(path.join(paths.notes, id, name), { recursive: true });
  }
  const realRegistry = { terrariums: [row(realId)] };
  const demoRegistry = { terrariums: [row(demoId)] };
  fs.writeFileSync(path.join(paths.demo, 'terrariums.json'), JSON.stringify(demoRegistry));
  const currentRegistry = demo ? demoRegistry : realRegistry;
  const demoWorkspacePaths = (workspaceRoot, id) => ({
    terrariumDir: path.join(workspaceRoot, id),
    baselineJsonFile: path.join(workspaceRoot, id, 'baseline.json'),
    observationsDir: path.join(workspaceRoot, id, 'observations'),
    sensorsDir: path.join(workspaceRoot, id, 'sensors'),
    registryFile: path.join(workspaceRoot, 'terrariums.json')
  });
  const civilDate = jest.fn(ms => new Date(ms).toISOString().slice(0, 10));
  const canonicalPageReader = jest.fn(async () => ({ rows: [], nextCursor: null }));
  const piClient = { getJson: jest.fn(async () => []) };
  const sensorsService = useRealSensorHistory ? createSensorsService({
    fs, path, notesDir: paths.notes, terrariumIdPattern: /^[A-Za-z0-9][A-Za-z0-9_-]*$/,
    selectedSource: 'server', canonicalPageReader, piClient,
    historyResultLimits: { mode: 'bounded-report', maxProjectedBytes: 1024 * 1024 },
    logicalSeriesResolver: { resolveDescriptor: ({ recordedLabel }) => ({ series_id: `series-${recordedLabel}`,
      name: recordedLabel, recorded_label: recordedLabel, metadata_status: 'resolved' }) },
    trendWindowResolver: { civilDate }, getLocalDateStr: value => new Date(value).toISOString().slice(0, 10)
  }) : {
    historySource,
    fetchLatest: jest.fn(async () => null),
    loadSensorHistoryWindow: historyReader,
    ...(withResolver ? {
      trendWindowResolver: { civilDate },
      dateLabelsBetween: jest.fn((start, end) => [...new Set([
        new Date(start).toISOString().slice(0, 10), new Date(end).toISOString().slice(0, 10)
      ])])
    } : {})
  };
  const deps = {
    core: { fs, path, crypto, spawn: jest.fn(), os: { tmpdir: () => paths.scratch } },
    paths: { NOTES_DIR: paths.notes, DEMO_NOTES_DIR: paths.demo, TIMELAPSE_DIR: paths.camera,
      PUBLIC_DIR: paths.public, STAGING_DIR: paths.staging },
    constants: { INSTALLATION_TIMEZONE: 'UTC' },
    restoreBlocked: () => false,
    auth: { localAuthEnabled: () => demo },
    infrastructure: demo ? {
      deriveWorkspaceKey: sessionId => `workspace-${sessionId}`,
      sessionWorkspaceStatus: () => ({ provisioned: true, expired: false, oversized: false,
        generation: 'demo-workspace-generation', workspaceRoot: paths.demo }),
      demoWorkspaceIdleTtlMs: 86400000, demoWorkspaceMaxBytes: 104857600,
      demoWorkspacePaths
    } : {},
    registry: {
      loadRegistry: () => currentRegistry,
      isReferenceZone: item => item.role === 'reference',
      getTerrariumPaths: id => {
        const terrarium = currentRegistry.terrariums.find(item => item.id === id);
        const directory = path.join(paths.notes, id);
        return { terrariumId: id, terrarium, photosDir: path.join(directory, 'photos'),
          observationsDir: path.join(directory, 'observations'), sensorsDir: path.join(directory, 'sensors'),
          baselineJsonFile: path.join(directory, 'baseline.json') };
      }
    },
    helpers: { loadConfig: tPaths => ({ overviewSensor: savedMean(tPaths.terrariumId) }) },
    services: { sensorsService,
      careService: { sanitizeEnvironmentTargets: jest.fn(value => value) } },
    persistentRoots: [paths.notes, paths.demo, paths.camera, paths.public, paths.staging],
    runtimeLifecycle
  };
  const registrations = [];
  const group = mountOverviewTimelineRoutes(deps, registerApp => registrations.push(registerApp));
  const app = express();
  if (demoMarkedWithoutAuth) app.use((req, _res, next) => { req.tPaths = { demo: true }; next(); });
  if (demo) app.use((req, _res, next) => { req.auth = { session: { id: 'keeper-session' } }; next(); });
  registrations.forEach(registerApp => registerApp(app));
  const close = async () => {
    try { await group.close(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  };
  return { app, deps, group, root, paths, sensorsService, canonicalPageReader, piClient, close };
}

function summaryUrl(id) {
  return `/api/overview/sensor-summary?terrarium=${encodeURIComponent(id)}&selection=${overviewSensorSummaryKey(savedMean(id))}`;
}

function sourceResult(window, source = 'server_sensor_authority') {
  return { source, metadata: { source_policy: source }, window,
    terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] } };
}

async function waitForCall(mock) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (mock.mock.calls.length) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Expected the composed sensor-history reader to start');
}

describe('overview sensor-summary composition', () => {
  let fixture;
  afterEach(async () => { jest.restoreAllMocks(); await fixture?.close(); fixture = null; });

  test('mounts one exact scoped, half-open history acquisition with saved policy, envelope, and cooperative yield', async () => {
    const anchor = Date.parse('2026-10-28T12:00:00.000Z');
    jest.spyOn(Date, 'now').mockReturnValue(anchor);
    const loader = jest.fn(async options => {
      await options.yieldEventLoop();
      options.envelope.trackRows(2); options.envelope.trackBytes(128);
      return sourceResult(options.window);
    });
    fixture = makeFixture({ historyReader: loader });
    const response = await request(fixture.app).get(summaryUrl(realId));
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toMatchObject({ contract_version: 'overview-sensor-summary-v1', terrarium_id: realId,
      selection_key: overviewSensorSummaryKey(savedMean(realId)), source: 'server_sensor_authority' });
    expect(loader).toHaveBeenCalledTimes(1);
    const options = loader.mock.calls[0][0];
    expect(options.window).toMatchObject({ mode: 'rolling_24h', start_ms: anchor - 86400000, end_ms: anchor,
      duration_ms: 86400000, start_at: new Date(anchor - 86400000).toISOString(), end_at: new Date(anchor).toISOString() });
    expect(options.window.civil_start_date).toBe('2026-10-27');
    expect(options.window.civil_end_date).toBe('2026-10-28');
    expect(options.window.intersecting_dates).toEqual(['2026-10-27', '2026-10-28']);
    expect(fixture.sensorsService.trendWindowResolver.civilDate).toHaveBeenCalledTimes(2);
    expect(options.tPaths.terrariumId).toBe(realId);
    expect(options.tPaths.demo).toBeUndefined();
    expect(options.includeReference).toBe(false);
    expect(options.includeEndBoundary).toBe(true);
    expect(options.preserveEvidence).toBe(true);
    expect(options.summary).toBe(true);
    expect(options.chunkTimeoutMs).toBe(0);
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.signal.aborted).toBe(false);
    expect(options.envelope).toMatchObject({ maxBytes: 32 * 1024 * 1024, maxRows: 100000, maxLineBytes: 1024 * 1024,
      acquiredRows: 2, acquiredBytes: 128 });
    expect(typeof options.onProgress).toBe('function');
    expect(loader).toHaveReturnedTimes(1);
    expect(fixture.piClient.getJson).not.toHaveBeenCalled();
    expect(fixture.deps.services.careService.sanitizeEnvironmentTargets).not.toHaveBeenCalled();
  });

  test('drives the canonical server history reader with the real summary loader options and boundary signal', async () => {
    fixture = makeFixture({ useRealSensorHistory: true });
    const loadHistory = jest.spyOn(fixture.sensorsService, 'loadSensorHistoryWindow');
    const response = await request(fixture.app).get(summaryUrl(realId));
    expect(response.status).toBe(200);
    expect(loadHistory).toHaveBeenCalledTimes(1);
    const options = loadHistory.mock.calls[0][0];
    expect(options).toMatchObject({ includeReference: false, includeEndBoundary: true, preserveEvidence: true });
    expect(options.referenceZoneId).toBeNull();
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.tPaths.terrariumId).toBe(realId);
    expect(fixture.canonicalPageReader).toHaveBeenCalledTimes(1);
    const page = fixture.canonicalPageReader.mock.calls[0][0];
    expect(page).toMatchObject({ terrariumId: realId, from: options.window.start_at,
      to: new Date(options.window.end_ms + 1000).toISOString(), signal: options.signal });
    expect(page.from).not.toBe(page.to);
  });

  test('uses timezone/date-label fallbacks and returns an unavailable projection when the reader is missing', async () => {
    fixture = makeFixture({ withResolver: false });
    const missingReader = await request(fixture.app).get(summaryUrl(realId));
    expect(missingReader.status).toBe(200);
    expect(missingReader.body).toMatchObject({ status: 'unavailable', reason: 'source_unavailable', source: 'unavailable' });
    expect(JSON.stringify(missingReader.body)).not.toContain('Sensor history unavailable');

    const calls = [];
    fixture.sensorsService.loadSensorHistoryWindow = jest.fn(async options => {
      calls.push(options);
      return sourceResult(options.window);
    });
    const fallback = await request(fixture.app).get(summaryUrl(realId));
    expect(fallback.status).toBe(200);
    expect(calls).toHaveLength(1);
    const dates = calls[0].window.intersecting_dates;
    expect(dates).toContain(calls[0].window.civil_start_date);
    expect(dates).toContain(calls[0].window.civil_end_date);
  });

  test('fails closed for unknown real scope and isolates the trusted demo workspace history', async () => {
    const realLoader = jest.fn(async options => sourceResult(options.window));
    fixture = makeFixture({ historyReader: realLoader });
    const unknown = await request(fixture.app).get(summaryUrl('not-registered'));
    expect(unknown.status).toBe(404);
    expect(realLoader).not.toHaveBeenCalled();
    await fixture.close(); fixture = null;

    const demoLoader = jest.fn(async options => ({ ...sourceResult(options.window, 'demo_session_cache') }));
    fixture = makeFixture({ demo: true, historyReader: demoLoader });
    const demo = await request(fixture.app).get(summaryUrl(demoId));
    expect(demo.status).toBe(200);
    expect(demo.body).toMatchObject({ terrarium_id: demoId, source: 'demo_session_cache' });
    expect(demoLoader).toHaveBeenCalledTimes(1);
    expect(demoLoader.mock.calls[0][0].tPaths).toMatchObject({ terrariumId: demoId, demo: true });
    const crossScope = await request(fixture.app).get(summaryUrl(realId));
    expect(crossScope.status).toBe(404);
    expect(demoLoader).toHaveBeenCalledTimes(1);
    expect(fixture.sensorsService.fetchLatest).not.toHaveBeenCalled();
  });

  test('does not recover a demo-marked request through real scope after workspace authority fails', async () => {
    const loader = jest.fn(async options => sourceResult(options.window));
    fixture = makeFixture({ historyReader: loader, demoMarkedWithoutAuth: true });
    const response = await request(fixture.app).get(summaryUrl(realId));
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: { code: 'OVERVIEW_SUMMARY_UNAVAILABLE' } });
    expect(loader).not.toHaveBeenCalled();
  });

  test('does not publish a fleet fallback when scoped registry validation fails transiently', async () => {
    const loader = jest.fn(async options => sourceResult(options.window));
    fixture = makeFixture({ historyReader: loader });
    jest.spyOn(fixture.deps.registry, 'loadRegistry')
      .mockImplementationOnce(() => { throw Object.assign(new Error('/private registry'), { code: 'EACCES' }); })
      .mockImplementation(() => ({ terrariums: [row(realId)] }));
    const response = await request(fixture.app).get(summaryUrl(realId));
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: { code: 'OVERVIEW_SUMMARY_UNAVAILABLE' } });
    expect(loader).not.toHaveBeenCalled();
  });

  test('reads demo session cache through the real sensor-history service without real-source fallback', async () => {
    const anchor = Date.parse('2026-10-28T12:00:00.000Z');
    jest.spyOn(Date, 'now').mockReturnValue(anchor);
    fixture = makeFixture({ demo: true, useRealSensorHistory: true });
    const sensorsDir = path.join(fixture.paths.demo, demoId, 'sensors');
    fs.mkdirSync(sensorsDir, { recursive: true });
    fs.writeFileSync(path.join(sensorsDir, '2026-10-27-sensors.jsonl'), [
      JSON.stringify({ timestamp: '2026-10-27T13:00:00.000Z', probes: {
        'recorded-probe': { temp_c: 24, humidity_pct: 60, fault_code: 'recorded-fault',
          units: { temp_c: 'C', humidity_pct: '%' }, role: 'reference' }
      } }),
      'null',
      JSON.stringify({ timestamp: 'not-a-time', probes: { 'recorded-probe': { temp_c: 25, humidity_pct: 61 } } })
    ].join('\n') + '\n');
    const loadHistory = fixture.sensorsService.loadSensorHistoryWindow.bind(fixture.sensorsService);
    const loaded = [];
    jest.spyOn(fixture.sensorsService, 'loadSensorHistoryWindow').mockImplementation(async options => {
      const result = await loadHistory(options); loaded.push(result); return result;
    });
    const response = await request(fixture.app).get(summaryUrl(demoId));
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ terrarium_id: demoId, source: 'demo_session_cache' });
    expect(loaded).toHaveLength(1);
    expect(loaded[0].source).toBe('demo_session_cache');
    expect(loaded[0].terrariumHistory.rows).toHaveLength(1);
    const history = loaded[0].terrariumHistory;
    const series = history.probe_series.find(item => item.recorded_label === 'recorded-probe');
    expect(history.rows[0].readings[series.series_id]).toMatchObject({ fault_code: 'recorded-fault',
      units: { temp_c: 'C', humidity_pct: '%' }, role: 'reference' });
    expect(fixture.canonicalPageReader).not.toHaveBeenCalled();
    expect(fixture.piClient.getJson).not.toHaveBeenCalled();
  });

  test('scope revocation aborts the injected history signal and fences its late result', async () => {
    let release, acquired;
    const acquiredSignal = new Promise(resolve => { acquired = resolve; });
    const loader = jest.fn(options => {
      release = () => resolveHistory(sourceResult(options.window));
      acquired(options);
      return new Promise(resolve => { resolveHistory = resolve; });
    });
    let resolveHistory;
    fixture = makeFixture({ historyReader: loader });
    const pending = request(fixture.app).get(summaryUrl(realId)).then(response => response);
    await waitForCall(loader);
    const options = await acquiredSignal;
    expect(options.signal).toBeInstanceOf(AbortSignal);
    fixture.group.scopes.revokeAll();
    expect(options.signal.aborted).toBe(true);
    await expect(options.yieldEventLoop()).rejects.toMatchObject({ code: 'SENSOR_HISTORY_CANCELLED' });
    release();
    expect((await pending).status).toBe(409);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  test('runtime lifecycle retains the summary source read until it settles before closing resources', async () => {
    const runtimeLifecycle = createRuntimeLifecycle({ timeoutMs: 1000, cancelReserveMs: 100 });
    let release, acquired;
    const acquiredSignal = new Promise(resolve => { acquired = resolve; });
    const loader = jest.fn(options => {
      acquired(options);
      return new Promise(resolve => { release = () => resolve(sourceResult(options.window)); });
    });
    fixture = makeFixture({ historyReader: loader, runtimeLifecycle });
    const pending = request(fixture.app).get(summaryUrl(realId)).then(response => response);
    await waitForCall(loader);
    const options = await acquiredSignal;
    let shutdownSettled = false;
    const shutdown = runtimeLifecycle.shutdown('summary-test').then(result => { shutdownSettled = true; return result; });
    await new Promise(resolve => setImmediate(resolve));
    expect(shutdownSettled).toBe(false);
    expect(fs.existsSync(fixture.group.cacheRoot)).toBe(true);
    expect(options.signal.aborted).toBe(false);
    release();
    expect((await pending).status).toBe(200);
    expect((await shutdown).status).toBe('drained');
  });
});
