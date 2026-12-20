'use strict';

const path = require('path');
const { createAuthService } = require('../lib/services/auth');
const { createConfigService } = require('../lib/services/config');
const { createSetupService } = require('../lib/services/setup');
const { GAIA_COMPACT_INLINE_SVG } = require('../lib/generated/gaia-inline-mark');
const { createPiClient } = require('../lib/pi-fetch');
const { buildSetupChecks } = require('../lib/setup-checks');
const { buildOnboardingChecklist } = require('../lib/onboarding-checklist');
const { createOverviewService } = require('../lib/services/overview');
const { adaptLatestToV2 } = require('../lib/sensor-series-adapters');

const NOW = Date.parse('2026-07-10T19:00:00.000Z');
const ISO_NOW = new Date(NOW).toISOString();

function responseDouble() {
  const res = {
    headers: {},
    contentType: null,
    body: null,
    setHeader: jest.fn((key, value) => { res.headers[key] = value; return res; }),
    type: jest.fn(value => { res.contentType = value; return res; }),
    send: jest.fn(value => { res.body = value; return res; })
  };
  return res;
}

// Asserts the strict per-response CSP on a server-rendered auth page: the required directives are
// present, and the single per-response nonce authorizes EVERY inline script/style with no bare,
// external, or wrong-nonce <script>/<style> tag left that the CSP would block. Returns the nonce.
function expectStrictAuthCsp(res) {
  const csp = res.headers['Content-Security-Policy'];
  expect(csp).toEqual(expect.stringContaining("default-src 'none'"));
  expect(csp).toEqual(expect.stringContaining("connect-src 'self'"));
  expect(csp).toEqual(expect.stringContaining("form-action 'none'"));
  expect(csp).toEqual(expect.stringContaining("frame-ancestors 'none'"));
  expect(csp).toEqual(expect.stringContaining("base-uri 'none'"));
  const nonce = /'nonce-([^']+)'/.exec(csp)[1];
  expect(csp).toContain(`script-src 'nonce-${nonce}' 'strict-dynamic' 'self'`);
  expect(csp).toContain(`style-src 'nonce-${nonce}'`);
  // Every opening <script>/<style> tag must carry THIS response's nonce — no bare tag, no external
  // <script src>, and no mismatched nonce.
  const tags = res.body.match(/<(?:script|style)(?:\s[^>]*)?>/gi) || [];
  expect(tags.length).toBeGreaterThan(0);
  for (const tag of tags) {
    expect(tag).toContain(`nonce="${nonce}"`);
  }
  return nonce;
}

function setupDeps(overrides = {}) {
  const accessAllowed = new Set();
  const existingPaths = new Set(['/notes/terrariums.json']);
  const fileContents = new Map();
  const stats = new Map();
  const fsImpl = {
    constants: { W_OK: 2, R_OK: 4 },
    existsSync: jest.fn(target => existingPaths.has(target)),
    statSync: jest.fn(target => stats.get(target) || { mtimeMs: NOW }),
    readdirSync: jest.fn(() => []),
    readFileSync: jest.fn(target => fileContents.get(target) || ''),
    accessSync: jest.fn((target, mode) => {
      if (!accessAllowed.has(`${target}:${mode}`)) throw new Error('denied');
    })
  };
  const deps = {
    fs: fsImpl,
    path,
    env: {},
    notesDir: '/notes',
    timelapseDir: '/timelapse',
    publicDir: '/public',
    registryFile: '/notes/terrariums.json',
    defaultPiApiUrl: 'http://default-pi',
    setupLiveSensorTimeoutMs: 4000,
    setupRetestWindowMs: 60000,
    setupCameraFreshMs: 24 * 60 * 60 * 1000,
    setupSensorFreshMs: 30 * 60 * 1000,
    sensorContextTimeoutMs: 2500,
    createPiClient: jest.fn(() => ({ getJson: jest.fn(async () => ({ timestamp: ISO_NOW, probes: [{ timestamp: ISO_NOW }] })) })),
    buildSetupChecks: jest.fn(input => ({ source: 'passive_setup_validation', live_checks_performed: false, input })),
    loadRegistry: jest.fn(() => ({ terrariums: [] })),
    getRegistryTerrariums: jest.fn(registry => registry.terrariums || []),
    isReferenceZone: jest.fn(terrarium => !!terrarium && terrarium.role === 'reference'),
    smtpValidationCheck: jest.fn(() => ({ severity: 'info', summary: 'SMTP not configured' })),
    findLatestImage: jest.fn(() => null),
    getTerrariumPaths: jest.fn(terrariumId => ({ sensorsDir: `/sensors/${terrariumId}` })),
    getSensorTerrariumParam: jest.fn(terrarium => `sensor-${terrarium.id}`),
    piClient: { getJson: jest.fn(async () => ({ timestamp: ISO_NOW, probes: { canopy: { temp_c: 24, humidity_pct: 60 } } })) },
    loadConfig: jest.fn(terrariumId => ({ terrariumId })),
    nowMs: jest.fn(() => NOW),
    dateFactory: jest.fn(() => new Date(ISO_NOW)),
    accessAllowed,
    existingPaths,
    fileContents,
    stats
  };
  return { ...deps, ...overrides };
}


describe('setup service snapshots and evidence', () => {
  test('builds passive and live setup snapshots from injected dependencies', async () => {
    const terrariums = [
      { id: 'cam', camera_prefix: 'cam', has_camera: true },
      { id: 'sensor', has_sensors: true },
      { id: 'ambient', role: 'reference', has_sensors: true }
    ];
    const deps = setupDeps({
      loadRegistry: jest.fn(() => ({ terrariums })),
      env: { TIMELAPSE_HOST_DIR: '/host' }
    });
    const service = createSetupService(deps);

    expect(service.currentSetupSnapshot().input.terrariums.map(t => t.id)).toEqual(['cam', 'sensor']);
    expect(deps.buildSetupChecks).toHaveBeenLastCalledWith(expect.objectContaining({
      notesDir: '/notes',
      timelapseDir: '/timelapse',
      timelapseHostDir: '/host',
      publicDir: '/public',
      registryFileExists: true,
      piApiUrl: ''
    }));
    await expect(service.currentSetupValidationSnapshot()).resolves.toMatchObject({ source: 'passive_setup_validation' });
    expect(service.buildCurrentSetupSnapshot([{ id: 'default-live-flag' }], {}).live_checks_performed).toBe(false);

    const noSensorDeps = setupDeps({
      env: { PI_API_URL: 'http://pi' },
      loadRegistry: jest.fn(() => ({ terrariums: [{ id: 'cam', has_camera: true }] }))
    });
    await expect(createSetupService(noSensorDeps).currentSetupValidationSnapshot()).resolves.toMatchObject({ source: 'passive_setup_validation' });

    const liveDeps = setupDeps({
      env: { PI_API_URL: 'http://pi' },
      loadRegistry: jest.fn(() => ({ terrariums: [{ id: 'sensor', has_sensors: true }] }))
    });
    const live = await createSetupService(liveDeps).currentSetupValidationSnapshot();
    expect(live.source).toBe('live_setup_validation');
    expect(live.live_checks_performed).toBe(true);
    expect(liveDeps.createPiClient).not.toHaveBeenCalled();
    expect(liveDeps.piClient.getJson).toHaveBeenCalledWith('/api/sensors/latest?terrarium=sensor-sensor', { timeoutMs: 4000 });
    expect(live.input.capabilityEvidence.sensor.sensors.status).toBe('ok');

    const directLive = service.buildCurrentSetupSnapshot([{ id: 'x' }], { x: {} }, true);
    expect(directLive).toMatchObject({ source: 'live_setup_validation', live_checks_performed: true });
  });

  test('evaluates camera, cached sensor, timestamp, and live sensor evidence branches', async () => {
    const deps = setupDeps({ env: { PI_API_URL: 'http://pi' } });
    const service = createSetupService(deps);

    expect(service.ageMs(new Date(NOW - 5), NOW)).toBe(5);
    expect(service.ageMs(new Date(NOW - 7))).toBe(7);
    expect(service.ageMs('not-a-date', NOW)).toBe(Infinity);
    expect(service.cameraFreshnessEvidence({ camera_prefix: 'none' }, NOW)).toMatchObject({ status: 'warning' });
    expect(service.cameraFreshnessEvidence({ camera_prefix: 'none' })).toMatchObject({ status: 'warning' });
    deps.findLatestImage.mockReturnValue('/frames/latest.jpg');
    deps.stats.set('/frames/latest.jpg', { mtimeMs: NOW - 1000 });
    expect(service.cameraFreshnessEvidence({ camera_prefix: 'cam' }, NOW)).toMatchObject({ status: 'ok' });
    deps.stats.set('/frames/latest.jpg', { mtimeMs: NOW - (25 * 60 * 60 * 1000) });
    expect(service.cameraFreshnessEvidence({ camera_prefix: 'cam' }, NOW)).toMatchObject({ status: 'warning' });

    // The shared determination is strict so a status surface can tell an infrastructure fault from
    // an empty folder. Setup Validation must degrade to a per-camera warning that NAMES the storage
    // fault - never fail the whole onboarding snapshot, and never report it as a routine missing
    // frame, which would send a keeper looking at the camera instead of the mount.
    deps.findLatestImage.mockImplementation(() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); });
    const faulted = service.cameraFreshnessEvidence({ camera_prefix: 'cam' }, NOW);
    expect(faulted.status).toBe('warning');
    expect(faulted.summary).toContain('frame storage could not be read');
    expect(faulted.summary).toContain('EACCES');
    expect(faulted.summary).not.toContain('no matching frame was found');
    // A thrown Error with no code still names a storage fault rather than reading as routine.
    deps.findLatestImage.mockImplementation(() => { throw new Error('boom'); });
    expect(service.cameraFreshnessEvidence({ camera_prefix: 'cam' }, NOW).summary)
      .toContain('could not be read (error)');
    deps.findLatestImage.mockImplementation(() => '/frames/latest.jpg');

    expect(service.latestSensorCacheTimestamp('primary')).toBeNull();
    deps.existingPaths.add('/sensors/primary');
    deps.fs.readdirSync.mockReturnValue(['ignore.txt', '2026-07-09-sensors.jsonl', '2026-07-10-sensors.jsonl']);
    deps.fileContents.set('/sensors/primary/2026-07-10-sensors.jsonl', '{bad}\n{"timestamp":"2026-07-10T18:55:00.000Z"}\n');
    deps.fileContents.set('/sensors/primary/2026-07-09-sensors.jsonl', '{"timestamp":"2026-07-09T18:55:00.000Z"}\n');
    expect(service.latestSensorCacheTimestamp('primary')).toBe('2026-07-10T18:55:00.000Z');
    expect(service.sensorFreshnessEvidence({ id: 'primary' }, NOW)).toMatchObject({ status: 'ok' });
    expect(service.sensorFreshnessEvidence({ id: 'primary' })).toMatchObject({ status: 'ok' });
    deps.fileContents.set('/sensors/primary/2026-07-10-sensors.jsonl', '{"timestamp":"2026-07-10T17:00:00.000Z"}\n');
    expect(service.sensorFreshnessEvidence({ id: 'primary' }, NOW)).toMatchObject({ status: 'warning' });
    deps.fileContents.set('/sensors/primary/2026-07-10-sensors.jsonl', '{"timestamp":"bad"}\n{"nope":true}\n');
    deps.fileContents.set('/sensors/primary/2026-07-09-sensors.jsonl', '{"timestamp":"also-bad"}\n');
    expect(service.latestSensorCacheTimestamp('primary')).toBeNull();

    const noCacheNoPi = createSetupService(setupDeps());
    expect(noCacheNoPi.sensorFreshnessEvidence({ id: 'missing' }, NOW)).toMatchObject({ status: 'warning' });
    expect(service.sensorFreshnessEvidence({ id: 'missing' }, NOW)).toMatchObject({ status: 'info' });
    expect(service.isPiApiConfigured()).toBe(true);
    expect(noCacheNoPi.isPiApiConfigured()).toBe(false);

    expect(service.hasLiveProbeReadings({ probes: [{}] })).toBe(true);
    expect(service.hasLiveProbeReadings({ probes: [] })).toBe(false);
    expect(service.hasLiveProbeReadings({ probes: { warm: {} } })).toBe(true);
    expect(service.hasLiveProbeReadings({ probes: {} })).toBe(false);
    expect(service.hasLiveProbeReadings(null)).toBe(false);
    expect(service.liveSensorFreshnessEvidenceFromPayload({}, NOW)).toMatchObject({ status: 'warning', code: 'PI_LATEST_PROBES_MISSING' });
    expect(service.liveSensorFreshnessEvidenceFromPayload({ timestamp: ISO_NOW, probes: [] }, NOW)).toMatchObject({ status: 'warning', summary: expect.stringContaining('no live probe') });
    expect(service.liveSensorFreshnessEvidenceFromPayload({ timestamp: ISO_NOW, probes: [{ temp_c: 24 }] }, NOW)).toMatchObject({ status: 'ok' });
    expect(service.liveSensorFreshnessEvidenceFromPayload({ timestamp: ISO_NOW, probes: [{ temp_c: 24 }] })).toMatchObject({ status: 'ok' });
    expect(service.liveSensorFreshnessEvidenceFromPayload({ timestamp: '2026-07-10T17:00:00.000Z', probes: [{}] }, NOW)).toMatchObject({ status: 'warning' });

    await expect(service.liveSensorFreshnessEvidence({ id: 'primary' }, NOW)).resolves.toMatchObject({ status: 'ok' });
    expect(deps.piClient.getJson).toHaveBeenCalledWith('/api/sensors/latest?terrarium=sensor-primary', { timeoutMs: 4000 });
    await expect(service.liveSensorFreshnessEvidence({ id: 'primary' })).resolves.toMatchObject({ status: 'ok' });
    const failing = createSetupService(setupDeps({
      piClient: { getJson: jest.fn(async () => { throw new Error('offline'); }) }
    }));
    await expect(failing.liveSensorFreshnessEvidence({ id: 'primary' }, NOW)).resolves.toMatchObject({ code: 'PI_CONNECT_FAILED', check_state: 'unavailable' });

    deps.findLatestImage.mockReturnValue('/frames/latest.jpg');
    deps.fileContents.set('/sensors/sensor/2026-07-10-sensors.jsonl', '{"timestamp":"2026-07-10T18:55:00.000Z"}\n');
    deps.existingPaths.add('/sensors/sensor');
    deps.fs.readdirSync.mockReturnValue(['2026-07-10-sensors.jsonl']);
    expect(service.setupCapabilityEvidence([
      { id: 'cam', camera_prefix: 'cam', has_camera: true },
      { id: 'sensor', has_sensors: true },
      { id: 'plain' }
    ], NOW)).toMatchObject({ cam: { camera: { status: 'warning' } }, sensor: { sensors: { status: 'ok' } }, plain: {} });
    expect(service.setupCapabilityEvidence()).toEqual({});
  });
});

describe('shared Pi checklist feedback', () => {
  const latestPayload = (format, readings, extra = {}) => format === 'legacy'
    ? { timestamp: ISO_NOW, probes: readings, ...extra }
    : { contract_version: 'sensor-telemetry-v2', timestamp: ISO_NOW,
      probe_series: Object.keys(readings).map(series_id => ({ series_id })), readings, ...extra };

  test.each(['legacy', 'v2'])('%s freshness belongs to usable recognized probe evidence only', format => {
    const service = createSetupService(setupDeps());
    const check = (readings, extra) => service.liveSensorFreshnessEvidenceFromPayload(latestPayload(format, readings, extra));
    const stale = { temp_c: 24, timestamp: new Date(NOW - 1800001).toISOString() };
    expect(check({ a: stale })).toMatchObject({ check_state: 'stale', code: 'PI_LATEST_STALE' });
    expect(check({ a: stale }, { timestamp: undefined, metadata: { timestamp: ISO_NOW } })).toMatchObject({ check_state: 'stale' });
    expect(check({ a: { temp_c: 24 } }, { timestamp: undefined, metadata: { timestamp: ISO_NOW } })).toMatchObject({ code: 'PI_LATEST_TIMESTAMP_MISSING' });
    for (const timestamp of [null, undefined, '']) {
      expect(check({ a: { temp_c: 24, timestamp } })).toMatchObject({ check_state: 'missing', code: 'PI_LATEST_TIMESTAMP_MISSING' });
    }
    for (const timestamp of ['invalid', '2026-07-10T19:00:00', '2026-02-30T19:00:00Z', '2026-07-10T19:05:00.001Z', 0]) {
      expect(check({ a: { temp_c: 24, timestamp } })).toMatchObject({ check_state: 'unavailable', code: 'PI_LATEST_TIMESTAMP_INVALID' });
    }
    for (const timestamp of ['2026-07-10T21:00:00+02:00', '2026-07-10T14:00:00-05:00', '2026-07-10T19:05:00Z', '2026-07-10T18:30:00Z']) {
      expect(check({ a: { temp_c: 0, timestamp } })).toMatchObject({ check_state: 'fresh', status: 'ok' });
    }
    expect(check({ a: { temp_c: 24 } })).toMatchObject({ check_state: 'fresh' });
    expect(check({ a: stale, b: { timestamp: ISO_NOW } })).toMatchObject({ status: 'warning', check_state: 'partial',
      evidence_counts: { fresh: 0, stale: 1, unavailable: 1 } });
    expect(check({ a: stale, b: { temp_c: 25 } })).toMatchObject({ status: 'warning', check_state: 'partial', code: 'PI_LATEST_PARTIAL',
      evidence_counts: { fresh: 1, stale: 1, unknown: 0, invalid: 0, unavailable: 0 } });
    for (const mode of ['live', 'cycling']) {
      expect(check({ a: { temp_c: 0, timestamp: ISO_NOW }, b: { humidity_pct: 42 } }, { mode })).toMatchObject({
        check_state: 'partial', evidence_counts: { fresh: 1, unknown: 1 }
      });
    }
    expect(check({ a: { temp_c: 24 }, b: { humidity_pct: '60', timestamp: ISO_NOW } })).toMatchObject({ check_state: 'partial', evidence_counts: { fresh: 1, unavailable: 1 } });
    expect(check({ a: [] })).toMatchObject({ code: 'PI_LATEST_MALFORMED' });
  });

  test.each(['timestamp', 'observed_at'])('Setup respects descriptor %s when a sibling has no clock', key => {
    const service = createSetupService(setupDeps());
    for (const mode of ['live', 'cycling', undefined]) {
      const payload = latestPayload('v2', { a: { temp_c: 0 }, b: { humidity_pct: 45 } }, { mode });
      payload.probe_series[0][key] = ISO_NOW;
      expect(service.liveSensorFreshnessEvidenceFromPayload(payload)).toMatchObject(mode
        ? { check_state: 'partial', evidence_counts: { fresh: 1, unknown: 1 } } : { check_state: 'fresh' });
    }
  });

  test('v2 ignores readings outside descriptors and flags duplicate descriptors or missing members', () => {
    const service = createSetupService(setupDeps());
    const payload = latestPayload('v2', { a: { temp_c: 24, timestamp: '2026-07-10T17:00:00Z' } });
    payload.readings.unrelated = { temp_c: 30, timestamp: ISO_NOW };
    expect(service.liveSensorFreshnessEvidenceFromPayload(payload)).toMatchObject({ check_state: 'stale' });
    payload.probe_series.push({ series_id: 'missing' });
    expect(service.liveSensorFreshnessEvidenceFromPayload(payload)).toMatchObject({ check_state: 'partial', evidence_counts: { stale: 1, unavailable: 1 } });
    payload.probe_series.push({ series_id: 'a' });
    expect(service.liveSensorFreshnessEvidenceFromPayload(payload)).toMatchObject({ check_state: 'unavailable', code: 'PI_LATEST_MALFORMED' });
  });

  test('partial probe evidence stays a fleet checklist warning, not complete', async () => {
    const deps = setupDeps({ env: { PI_API_URL: 'http://fixture.invalid' },
      loadRegistry: () => ({ terrariums: [{ id: 'one', has_sensors: true }] }),
      piClient: { getJson: async () => latestPayload('legacy', { a: { temp_c: 24 }, b: { temp_c: 25, timestamp: '2026-07-10T17:00:00Z' } }) },
      buildSetupChecks: input => buildSetupChecks({ ...input, fsImpl: { constants: { R_OK: 4, W_OK: 2 }, accessSync: () => {} } }) });
    const checklist = buildOnboardingChecklist(await createSetupService(deps).currentSetupValidationSnapshot());
    expect(checklist.items.find(item => item.id === 'one:sensors')).toMatchObject({ complete: false, status: 'needs_review', check_state: 'partial', code: 'PI_LATEST_PARTIAL',
      action: expect.stringContaining('1 stale') });
  });

  test('future cached timestamps are unavailable, never described as older than 30 minutes', () => {
    const deps = setupDeps();
    deps.existingPaths.add('/sensors/one');
    deps.fs.readdirSync.mockReturnValue(['2026-07-10-sensors.jsonl']);
    deps.fileContents.set('/sensors/one/2026-07-10-sensors.jsonl', JSON.stringify({ timestamp: new Date(NOW + 300001).toISOString() }));
    const evidence = createSetupService(deps).sensorFreshnessEvidence({ id: 'one' });
    expect(evidence).toMatchObject({ status: 'warning', check_state: 'unavailable', code: 'PI_CACHE_TIMESTAMP_INVALID' });
    expect(evidence.summary).toContain('future');
    expect(evidence.summary).not.toContain('older than');
  });

  test('controlled 2000 ms fetch reproduces the old 1200 ms divergence and aligns both surfaces at 4000 ms', async () => {
    jest.useFakeTimers();
    try {
      const payload = { timestamp: ISO_NOW, probes: { canopy: { temp_c: 24, humidity_pct: 60 } } };
      const fetchImpl = jest.fn(() => new Promise(resolve => setTimeout(() => resolve({ ok: true, json: async () => payload }), 2000)));
      const piClient = createPiClient({ baseUrl: 'http://fixture.invalid', fetchImpl });
      const deps = setupDeps({ piClient });
      const old = createSetupService({ ...deps, setupLiveSensorTimeoutMs: 1200 }).liveSensorFreshnessEvidence({ id: 'enclosure' });
      const fixed = createSetupService(deps).liveSensorFreshnessEvidence({ id: 'enclosure' });
      const overview = createOverviewService({
        listTerrariums: () => [{ id: 'enclosure', name: 'Enclosure', has_sensors: true, has_camera: false, has_live_camera: false }],
        readSensors: async () => adaptLatestToV2(await piClient.getJson('/api/sensors/latest?terrarium=enclosure', { timeoutMs: 4000 }), { terrariumId: 'enclosure', allowLegacy: true }),
        readConfig: () => ({}), readTargets: () => null, readCameras: () => ({}), resolveMedia: () => ({}),
        now: () => NOW, timezone: 'UTC'
      }).list({ key: 'fixture', generation: 1, demo: false });
      await jest.advanceTimersByTimeAsync(1200);
      expect(await old).toMatchObject({ status: 'warning', check_state: 'unavailable', code: 'PI_TIMEOUT' });
      await jest.advanceTimersByTimeAsync(800);
      expect(await fixed).toMatchObject({ status: 'ok', check_state: 'fresh', code: 'PI_LATEST_FRESH' });
      expect((await overview).body.items[0].sensors.overview.status).toBe('fresh');
      expect(deps.createPiClient).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  test.each([
    [Object.assign(new Error('http://user:secret@private'), { name: 'AbortError' }), 'PI_ABORTED'],
    [Object.assign(new Error('private'), { code: 'PI_TIMEOUT' }), 'PI_TIMEOUT'],
    [Object.assign(new Error('private'), { code: 'PI_BAD_STATUS', status: 502 }), 'PI_BAD_STATUS'],
    [Object.assign(new Error('private'), { code: 'PI_BAD_JSON' }), 'PI_BAD_JSON'],
    [new Error('http://user:secret@private'), 'PI_CONNECT_FAILED'],
    [null, 'PI_CONNECT_FAILED']
  ])('propagates sanitized unavailable state to the fleet checklist (%s)', async (error, code) => {
    const deps = setupDeps({ env: { PI_API_URL: 'http://fixture.invalid' },
      loadRegistry: () => ({ terrariums: [{ id: 'one', has_sensors: true }, { id: 'two', has_sensors: true }] }),
      piClient: { getJson: async () => { throw error; } },
      buildSetupChecks: input => buildSetupChecks({ ...input, fsImpl: { constants: { R_OK: 4, W_OK: 2 }, accessSync: () => {} } }) });
    const snapshot = await createSetupService(deps).currentSetupValidationSnapshot();
    const checklist = buildOnboardingChecklist(snapshot);
    expect(checklist.scope).toBe('fleet');
    const sensors = checklist.items.filter(item => item.id.endsWith(':sensors'));
    expect(sensors).toHaveLength(2);
    for (const item of sensors) expect(item).toMatchObject({ status: 'needs_review', complete: false,
      review_state: 'unavailable', review_label: 'Check unavailable', check_state: 'unavailable', code });
    expect(JSON.stringify(checklist)).not.toMatch(/private|secret|fixture.invalid/);
  });

  test.each([
    [null, 'PI_LATEST_MALFORMED', 'unavailable'],
    [[], 'PI_LATEST_MALFORMED', 'unavailable'],
    [{}, 'PI_LATEST_PROBES_MISSING', 'missing'],
    [{ timestamp: ISO_NOW, probes: {} }, 'PI_LATEST_PROBES_MISSING', 'missing'],
    [{ timestamp: ISO_NOW }, 'PI_LATEST_PROBES_MISSING', 'missing'],
    [{ timestamp: ISO_NOW, probes: null }, 'PI_LATEST_MALFORMED', 'unavailable'],
    [{ timestamp: ISO_NOW, probes: 'invalid' }, 'PI_LATEST_MALFORMED', 'unavailable'],
    [{ timestamp: ISO_NOW, probes: { canopy: {} } }, 'PI_LATEST_MALFORMED', 'unavailable'],
    [{ timestamp: ISO_NOW, probes: { canopy: null } }, 'PI_LATEST_MALFORMED', 'unavailable'],
    [{ timestamp: ISO_NOW, probes: { canopy: { temp_c: '24', humidity_pct: NaN } } }, 'PI_LATEST_MALFORMED', 'unavailable'],
    [{ timestamp: new Date(NOW + 300001).toISOString(), probes: { canopy: { temp_c: 24 } } }, 'PI_LATEST_TIMESTAMP_INVALID', 'unavailable'],
    [{ timestamp: new Date(NOW - 1800001).toISOString(), probes: { canopy: { humidity_pct: 60 } } }, 'PI_LATEST_STALE', 'stale']
  ])('keeps missing/stale/malformed payloads distinct: %j', (payload, code, check_state) => {
    expect(createSetupService(setupDeps()).liveSensorFreshnessEvidenceFromPayload(payload)).toMatchObject({ status: 'warning', code, check_state });
  });

  test('configuration incomplete is distinct and does not contact the shared client', async () => {
    const deps = setupDeps({ loadRegistry: () => ({ terrariums: [{ id: 'one', has_sensors: true }] }) });
    const snapshot = await createSetupService(deps).currentSetupValidationSnapshot();
    expect(snapshot.input.capabilityEvidence.one.sensors).toMatchObject({ code: 'PI_NOT_CONFIGURED', check_state: 'configuration_incomplete' });
    expect(deps.piClient.getJson).not.toHaveBeenCalled();
  });

  test('accepts legitimate v2 latest payloads and preserves future timestamp classification', async () => {
    const payload = { contract_version: 'sensor-telemetry-v2', timestamp: ISO_NOW,
      probe_series: [{ series_id: 'a', recorded_label: 'canopy' }], readings: { a: { temp_c: 24, humidity_pct: 60 } } };
    const deps = setupDeps({ piClient: { getJson: jest.fn(async () => payload) } });
    const service = createSetupService(deps);
    expect(service.hasLiveProbeReadings(payload)).toBe(true);
    expect(await service.liveSensorFreshnessEvidence({ id: 'one' })).toMatchObject({ check_state: 'fresh' });
    payload.readings.a.timestamp = new Date(NOW + 300001).toISOString();
    expect(service.liveSensorFreshnessEvidenceFromPayload(payload)).toMatchObject({ code: 'PI_LATEST_TIMESTAMP_INVALID', check_state: 'unavailable' });
    delete payload.readings.a.timestamp;
    payload.timestamp = new Date(NOW - 1800001).toISOString();
    expect(service.liveSensorFreshnessEvidenceFromPayload(payload)).toMatchObject({ code: 'PI_LATEST_STALE', check_state: 'stale' });
  });

  test.each([
    [{}, 'PI_LATEST_MALFORMED'], [{ probe_series: [] }, 'PI_LATEST_MALFORMED'],
    [{ probe_series: [], readings: [] }, 'PI_LATEST_MALFORMED'], [{ probe_series: [], readings: 'bad' }, 'PI_LATEST_MALFORMED'],
    [{ probe_series: [], readings: {} }, 'PI_LATEST_PROBES_MISSING'],
    [{ probe_series: [null], readings: {} }, 'PI_LATEST_MALFORMED'],
    [{ probe_series: [{}], readings: {} }, 'PI_LATEST_MALFORMED'],
    [{ probe_series: [{ series_id: '' }], readings: {} }, 'PI_LATEST_MALFORMED'],
    [{ probe_series: [{ series_id: 'a' }], readings: {} }, 'PI_LATEST_PROBES_MISSING'],
    [{ probe_series: [{ series_id: 'a' }], readings: { a: {} } }, 'PI_LATEST_MALFORMED']
  ])('keeps malformed and absent v2 readings distinct %j', (fields, code) => {
    const service = createSetupService(setupDeps());
    expect(service.liveSensorFreshnessEvidenceFromPayload({ contract_version: 'sensor-telemetry-v2', timestamp: ISO_NOW, ...fields })).toMatchObject({ code });
  });

  test('body timeout reaches the checklist and retry can become fresh without creating another client', async () => {
    jest.useFakeTimers();
    try {
      const fetchImpl = jest.fn(async () => ({ ok: true, json: () => new Promise(() => {}) }));
      const piClient = createPiClient({ fetchImpl });
      const deps = setupDeps({ piClient });
      const service = createSetupService(deps);
      const pending = service.liveSensorFreshnessEvidence({ id: 'one' });
      await jest.advanceTimersByTimeAsync(4000);
      expect(await pending).toMatchObject({ code: 'PI_TIMEOUT', check_state: 'unavailable' });
      fetchImpl.mockResolvedValue({ ok: true, json: async () => ({ timestamp: ISO_NOW, probes: { canopy: { temp_c: 24 } } }) });
      expect(await service.liveSensorFreshnessEvidence({ id: 'one' })).toMatchObject({ code: 'PI_LATEST_FRESH', check_state: 'fresh' });
      expect(deps.createPiClient).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  test.each([['fresh', 'ok', 'Complete'], ['stale', 'warning', 'Needs review'], ['missing', 'info', 'Optional']])(
    'preserves non-transport checklist state %s', (check_state, status, review_label) => {
      const checklist = buildOnboardingChecklist({ terrariums: [{ terrarium_id: 'one', capability_checks: [
        { capability: 'sensors', label: 'Sensors', check_state, status, code: 'fixture' }
      ] }] });
      expect(checklist.items.find(item => item.id === 'one:sensors')).toMatchObject({ check_state, review_label });
    });
});

describe('setup service retest helpers', () => {
  test('manual latest uses the shared 4000 ms budget for response and body without constructing a client', async () => {
    jest.useFakeTimers();
    try {
      const terrarium = { id: 'fixture', has_sensors: true };
      const fetchImpl = jest.fn(() => new Promise(resolve => setTimeout(() => resolve({
        ok: true, json: async () => ({ timestamp: ISO_NOW, probes: { canopy: { temp_c: 24 } } })
      }), 2000)));
      const piClient = createPiClient({ baseUrl: 'http://fixture.invalid', fetchImpl });
      const deps = setupDeps({ env: { PI_API_URL: 'http://fixture.invalid' }, piClient });
      const service = createSetupService(deps);
      const pending = service.runSetupRetest('sensors', { terrarium });
      await jest.advanceTimersByTimeAsync(2000);
      expect(await pending).toMatchObject({ status: 'ok', code: 'PI_LATEST_FRESH' });
      fetchImpl.mockResolvedValue({ ok: true, json: () => new Promise(() => {}) });
      const stalled = service.runSetupRetest('sensors', { terrarium });
      await jest.advanceTimersByTimeAsync(4000);
      expect(await stalled).toMatchObject({ status: 'warning', check_state: 'unavailable', code: 'PI_TIMEOUT' });
      expect(fetchImpl.mock.calls[1][1].signal.aborted).toBe(true);
      expect(deps.createPiClient).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  test('throttles retests and formats helper metadata', () => {
    const deps = setupDeps();
    const service = createSetupService(deps);
    expect(service.setupRetestKey(' camera ', ' primary ')).toBe('camera:primary');
    expect(service.setupRetestKey('', '')).toBe(':global');
    expect(service.setupRetestAllowed('camera', 'primary', 1000)).toEqual({ allowed: true, retryAfterMs: 0 });
    expect(service.setupRetestAllowed('camera', 'primary', 2000)).toEqual({ allowed: false, retryAfterMs: 59000 });
    expect(service.setupRetestAllowed('camera', 'primary', 62000)).toEqual({ allowed: true, retryAfterMs: 0 });
    expect(service.setupRetestAllowed('default-now', 'primary')).toEqual({ allowed: true, retryAfterMs: 0 });
    expect(service.setupRetestResult('id', 'Label', 'ok', 'Done', { extra: true })).toEqual({
      id: 'id',
      label: 'Label',
      status: 'ok',
      summary: 'Done',
      checked_at: ISO_NOW,
      live_check_performed: true,
      extra: true
    });
    expect(service.setupRetestResult('id2', 'Label', 'ok', 'Done')).toMatchObject({ id: 'id2', live_check_performed: true });

    deps.accessAllowed.add('/notes:2');
    expect(service.pathHasAccess('/notes', deps.fs.constants.W_OK)).toBe(true);
    deps.accessAllowed.delete('/notes:2');
    expect(service.pathHasAccess('/notes', deps.fs.constants.W_OK)).toBe(false);
  });

  test('runs storage, camera, sensor, SMTP, and unknown setup retests', async () => {
    const deps = setupDeps({ env: { PI_API_URL: 'http://pi' } });
    const service = createSetupService(deps);
    const tPaths = { terrariumId: 'primary', terrarium: { id: 'primary', camera_prefix: 'cam', has_camera: true, has_sensors: true } };

    deps.accessAllowed.add('/notes:2');
    await expect(service.runSetupRetest('storage-notes', tPaths)).resolves.toMatchObject({ status: 'ok', summary: 'Notes storage is writable.' });
    deps.accessAllowed.delete('/notes:2');
    await expect(service.runSetupRetest('storage-notes', tPaths)).resolves.toMatchObject({ status: 'error', summary: 'Notes storage is missing or not writable.' });
    deps.accessAllowed.add('/timelapse:4');
    await expect(service.runSetupRetest('storage-timelapse', tPaths)).resolves.toMatchObject({ status: 'ok', summary: expect.stringContaining('TIMELAPSE_DIR; uploads') });
    deps.accessAllowed.delete('/timelapse:4');
    await expect(service.runSetupRetest('storage-timelapse', tPaths)).resolves.toMatchObject({ status: 'warning', summary: expect.stringContaining('Docker mounts TIMELAPSE_HOST_DIR') });
    deps.accessAllowed.add('/public/timelapse:2');
    await expect(service.runSetupRetest('storage-public', tPaths)).resolves.toMatchObject({ status: 'ok' });
    deps.accessAllowed.delete('/public/timelapse:2');
    await expect(service.runSetupRetest('storage-public', tPaths)).resolves.toMatchObject({ status: 'warning' });

    await expect(service.runSetupRetest('camera', { terrarium: null })).resolves.toMatchObject({ status: 'info' });
    await expect(service.runSetupRetest('camera', { terrarium: { has_camera: false } })).resolves.toMatchObject({ status: 'info' });
    deps.findLatestImage.mockReturnValue('/frames/latest.jpg');
    await expect(service.runSetupRetest('camera', tPaths)).resolves.toMatchObject({ status: 'ok' });
    deps.findLatestImage.mockReturnValue(null);
    await expect(service.runSetupRetest('camera', tPaths)).resolves.toMatchObject({ status: 'warning' });

    // Retest must stay consistent with the passive check: an I/O fault names the storage problem
    // rather than reporting a routine "No camera frame found".
    deps.findLatestImage.mockImplementation(() => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); });
    const retestFault = await service.runSetupRetest('camera', tPaths);
    expect(retestFault.status).toBe('warning');
    expect(retestFault.summary).toContain('frame storage could not be read');
    expect(retestFault.summary).toContain('EIO');
    expect(retestFault.summary).not.toContain('No camera frame found');
    deps.findLatestImage.mockImplementation(() => { throw new Error('boom'); });
    await expect(service.runSetupRetest('camera', tPaths)).resolves.toMatchObject({
      status: 'warning', summary: expect.stringContaining('could not be read (error)')
    });
    deps.findLatestImage.mockImplementation(() => null);

    // A corrupt registry must name the registry as the fault rather than falling through to a
    // routine "No camera frame found", which would send a keeper to inspect the camera instead.
    const corruptRegistrySetup = createSetupService(setupDeps({
      loadRegistry: options => {
        if (options && options.strict) throw Object.assign(new Error('bad'), { code: 'REGISTRY_INVALID' });
        return { terrariums: [] };
      }
    }));
    const registryFault = await corruptRegistrySetup.runSetupRetest('camera', tPaths);
    expect(registryFault.status).toBe('warning');
    expect(registryFault.summary).toContain('registry could not be read');
    expect(registryFault.summary).toContain('REGISTRY_INVALID');
    expect(registryFault.summary).not.toContain('No camera frame found');
    const codelessRegistrySetup = createSetupService(setupDeps({
      loadRegistry: options => { if (options && options.strict) throw new Error('bad'); return { terrariums: [] }; }
    }));
    await expect(codelessRegistrySetup.runSetupRetest('camera', tPaths)).resolves.toMatchObject({
      status: 'warning', summary: expect.stringContaining('could not be read (error)')
    });

    const ambiguousSetup = createSetupService(setupDeps({
      loadRegistry: () => ({
        terrariums: [
          { id: 'primary', has_camera: true },
          { id: 'other', has_camera: true, camera_prefix: 'other' }
        ]
      })
    }));
    await expect(ambiguousSetup.runSetupRetest('camera', {
      terrarium: { id: 'primary', has_camera: true }
    })).resolves.toMatchObject({ status: 'error', code: 'CAMERA_PREFIX_REQUIRED' });

    await expect(service.runSetupRetest('sensors', { terrarium: null })).resolves.toMatchObject({ status: 'info' });
    await expect(service.runSetupRetest('sensors', { terrarium: { has_sensors: false } })).resolves.toMatchObject({ status: 'info' });
    await expect(service.runSetupRetest('sensors', { terrarium: { has_sensors: true, role: 'reference' } })).resolves.toMatchObject({ status: 'info' });
    await expect(createSetupService(setupDeps()).runSetupRetest('sensors', tPaths)).resolves.toMatchObject({ status: 'warning', code: 'PI_NOT_CONFIGURED', check_state: 'configuration_incomplete', live_check_performed: false });
    await expect(service.runSetupRetest('sensors', tPaths)).resolves.toMatchObject({ status: 'ok' });
    deps.piClient.getJson.mockRejectedValueOnce(new Error('offline'));
    await expect(service.runSetupRetest('sensors', tPaths)).resolves.toMatchObject({ status: 'warning', code: 'PI_CONNECT_FAILED', check_state: 'unavailable' });

    deps.smtpValidationCheck.mockReturnValueOnce({ severity: 'ok', summary: 'SMTP ok', missing: ['x'] });
    await expect(service.runSetupRetest('smtp-email-recovery', tPaths)).resolves.toMatchObject({ status: 'ok', missing: ['x'] });
    deps.smtpValidationCheck.mockReturnValueOnce({ severity: 'warning', summary: 'SMTP partial' });
    await expect(service.runSetupRetest('smtp-email-recovery', tPaths)).resolves.toMatchObject({ status: 'warning', missing: [] });
    deps.smtpValidationCheck.mockReturnValueOnce({ severity: 'info', summary: 'SMTP off' });
    await expect(service.runSetupRetest('smtp-email-recovery', tPaths)).resolves.toMatchObject({ status: 'info' });

    await expect(service.runSetupRetest('unknown', tPaths)).rejects.toMatchObject({ status: 400, code: 'UNKNOWN_SETUP_CHECK' });
  });

});
