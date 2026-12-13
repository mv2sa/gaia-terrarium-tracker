'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { createFleetBriefingContextReader } = require('../lib/route-wiring/keeper-ai-fleet-context');
const { createFleetBriefingRuntime } = require('../lib/keeper-ai/fleet-briefing');
const { computeFleetSnapshotHash } = require('../lib/fleet-review-snapshot-hash');
const { createFleetReviewService } = require('../lib/services/fleet-review');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { createReviewContextStore } = require('../lib/keeper-ai/review-context-store');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const snapshot = () => ({ items: [], enclosures: [{ id: 'alpha', checks: {} }], reviewed_items: [] });
const reply = data => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
const modelOutput = data => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(data) }] } }],
  usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 } });
const synthetic = () => ({ answer: 'Temperature targets are configured between 24C and 28C.',
  evidence_backed_findings: [{ title: 'Thermal target range', detail: 'Targets are configured with min 24C and max 28C.',
    evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'High' }],
  missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_targets_1'] });
const fleetResponse = () => ({ briefing_summary: 'The queue is available.', cross_enclosure_patterns: [],
  missing_limited_evidence: [], manual_checks: ['compare_enclosure_vs_room_trend'], approved_source_views: ['F-01'] });
const expandedFleetResponse = () => ({ ...fleetResponse(),
  manual_checks: ['Compare the enclosure climate trend against Room Reference history in Reports.'] });

function makeRuntime(overrides = {}) {
  let time = NOW;
  const state = { key: 'key', key_revision: 'rev', model: 'model', model_name: 'Model', config_epoch: 1, enabled: true };
  const auth = { assertKeeperAuthority: jest.fn(() => ({ userId: 'owner', role: 'owner' })) };
  const operations = { epoch: jest.fn(() => 1), assertActor: jest.fn(),
    run: jest.fn(async (_req, _options, callback) => callback({
      live: jest.fn(), beforeRequest: jest.fn(), record: jest.fn()
    })) };
  const store = { readState: jest.fn(() => ({ ...state })), isEffectivelyValidated: jest.fn(() => true) };
  const client = { countTokens: jest.fn(async () => ({ totalTokens: 50 })),
    generateContent: jest.fn(async () => ({ parsedJson: fleetResponse(),
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 } })) };
  const contexts = overrides.contextStore || createReviewContextStore({ clock: () => time });
  const options = { provider: 'google', store, auth, operations, client, notesDir: '/workspace',
    selectedInputLimit: () => 1000, thinking: () => ({}), clock: () => time,
    contextStore: contexts, isExperimentalEnabled: () => true,
    readFleetBriefingInputs: async () => ({ snapshot: snapshot() }), ...overrides };
  const runtime = createFleetBriefingRuntime(options);
  return { runtime, state, auth, operations, store, client, contexts, options, advance: ms => { time += ms; } };
}

const runtimeReq = { auth: { user: { id: 'owner', role: 'owner' } } };
const runtimeParams = body => ({ req: runtimeReq, body });

describe('fleet briefing HTTP integration', () => {
  let dir, app, fetchMock, user, clock, enabled, epoch, readInputs;
  const post = (action, body = {}) => request(app).post(`/api/keeper-ai/fleet-briefing/${action}`).send(body);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-briefing-'));
    user = { id: 'owner', role: 'owner' };
    clock = NOW; enabled = true; epoch = 1;
    fetchMock = jest.fn();
    readInputs = jest.fn().mockResolvedValue({ snapshot: snapshot(), referenceContext: { status: 'not_configured' } });
    const service = createKeeperAiService({ notesDir: dir, fs, path, clock: () => clock, fetch: fetchMock,
      reportRestoreFence: { epoch: () => epoch, isBlocked: () => false },
      localAuthEnabled: () => true, isExperimentalEnabled: () => enabled, readFleetBriefingInputs: readInputs,
      getLocalAuthService: () => ({ sessionFromRequest: () => user ? {
        user, session: { id: `session-${user.id}`, userId: user.id, expiresAt: new Date(clock + 86400000).toISOString() }
      } : null }) });
    app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.auth = { user }; req.tPaths = { terrariumId: 'alpha' }; next(); });
    app.use(createKeeperAiRouter({ service }));
  });

  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); jest.restoreAllMocks(); });

  async function configure() {
    expect((await request(app).put('/api/keeper-ai/key').send({ key: 'AIzaSyD-valid-api-key-12345', consent: true })).status).toBe(200);
    clock += 35000;
    fetchMock.mockResolvedValueOnce(reply({ models: [{ name: 'models/gemini-2.5-flash', displayName: 'Gemini Flash',
      supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 1000000, outputTokenLimit: 8192 },
    { name: 'models/gemini-2.5-pro', displayName: 'Gemini Pro',
      supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 1000000, outputTokenLimit: 8192 }] }));
    expect((await request(app).post('/api/keeper-ai/models')).status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/settings').send({ model: 'gemini-2.5-flash' })).status).toBe(200);
    clock += 35000;
    fetchMock.mockResolvedValueOnce(reply({ totalTokens: 100 })).mockResolvedValueOnce(reply(modelOutput(synthetic())));
    expect((await request(app).post('/api/keeper-ai/test')).status).toBe(200);
    expect((await request(app).put('/api/keeper-ai/settings').send({ enabled: true })).status).toBe(200);
    clock += 35000;
    fetchMock.mockClear();
  }

  test('prepare is offline, generation is single-shot, evidence is pinned and close is idempotent', async () => {
    await configure();
    const prepared = await post('prepare', { fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) });
    expect(prepared.status).toBe(200);
    expect(prepared.body).toEqual(expect.objectContaining({ briefing_id: expect.any(String),
      fleet_snapshot_hash: expect.stringMatching(/^[a-f0-9]{64}$/), manifest: expect.any(Object),
      prepared_projection_hash: expect.stringMatching(/^[a-f0-9]{64}$/), idle_expires_at: expect.any(String),
      expires_at: expect.any(String), limits: expect.any(Object) }));
    expect(fetchMock).not.toHaveBeenCalled();
    const id = prepared.body.briefing_id;
    clock += 1000;
    fetchMock.mockResolvedValueOnce(reply({ totalTokens: 100 })).mockResolvedValueOnce(reply(modelOutput(fleetResponse())));
    const generated = await post('generate', { briefing_id: id, consent: true });
    expect(generated.status).toBe(200);
    expect(generated.body).toEqual(expect.objectContaining({ response: expandedFleetResponse(),
      fleet_snapshot_hash: prepared.body.fleet_snapshot_hash, prepared_projection_hash: prepared.body.prepared_projection_hash,
      idle_expires_at: expect.any(String),
      source_views: expect.objectContaining({ 'F-01': expect.objectContaining({ kind: 'fleet_queue' }) }),
      provenance: expect.objectContaining({ provider: 'Google' }), usage: expect.any(Object) }));
    expect((await post('generate', { briefing_id: id, consent: true })).body.code).toBe('CONTEXT_INVALIDATED');
    expect(Date.parse(generated.body.idle_expires_at)).toBeGreaterThan(Date.parse(prepared.body.idle_expires_at));
    clock += 1000;
    const evidence = await post('evidence', { briefing_id: id, evidence_id: 'F-01' });
    expect(evidence.body)
      .toEqual(expect.objectContaining({ id: 'F-01', source_view: expect.any(Object),
        briefing_id: id, fleet_snapshot_hash: prepared.body.fleet_snapshot_hash,
        prepared_projection_hash: prepared.body.prepared_projection_hash, idle_expires_at: expect.any(String) }));
    expect(Date.parse(evidence.body.idle_expires_at)).toBeGreaterThan(Date.parse(generated.body.idle_expires_at));
    expect((await post('evidence', { briefing_id: id, evidence_id: 'F-99' })).body.code).toBe('EVIDENCE_NOT_FOUND');
    expect((await post('close', { briefing_id: id })).body.success).toBe(true);
    expect((await post('close', { briefing_id: id })).body.success).toBe(true);
    expect((await post('evidence', { briefing_id: id, evidence_id: 'F-01' })).body.code).toBe('CONTEXT_NOT_FOUND');
  });

  test('rejects disabled provider and unauthenticated requests', async () => {
    expect((await post('prepare', { fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) })).body.code).toBe('KEEPER_AI_DISABLED');
    user = null;
    expect((await post('prepare', { fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) })).body.code).toBe('AUTH_REQUIRED');
  });

  test('enforces body, consent, mismatch, cross-account and feature flag boundaries', async () => {
    await configure();
    const missing = await post('prepare', {});
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('INVALID_BODY');
    expect((await post('prepare', { extra: true })).body.code).toBe('INVALID_BODY');
    expect((await post('prepare', { fleet_snapshot_hash: 'bad' })).body.code).toBe('INVALID_BODY');
    expect((await post('prepare', { fleet_snapshot_hash: 'a'.repeat(64) })).body.code).toBe('SNAPSHOT_MISMATCH');
    const id = (await post('prepare', { fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) })).body.briefing_id;
    expect((await post('generate', { briefing_id: id })).body.code).toBe('CONSENT_REQUIRED');
    user = { id: 'other', role: 'keeper' };
    for (const [action, body] of [['generate', { consent: true }], ['evidence', { evidence_id: 'F-01' }], ['close', {}]]) {
      expect((await post(action, { briefing_id: id, ...body })).body.code).toBe('FORBIDDEN');
    }
    user = { id: 'owner', role: 'owner' }; enabled = false;
    for (const action of ['prepare', 'generate', 'evidence']) {
      expect((await post(action, { briefing_id: id })).body.code).toBe('KEEPER_AI_DISABLED');
    }
    expect((await post('close', { briefing_id: id })).body.success).toBe(true);
  });

  test('restore epoch changes invalidate an existing context', async () => {
    await configure();
    const id = (await post('prepare', { fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) })).body.briefing_id;
    epoch++;
    expect((await post('evidence', { briefing_id: id, evidence_id: 'F-01' })).body.code).toBe('CONTEXT_INVALIDATED');
  });

  test.each(['key', 'model', 'provider'])('revokes contexts after %s changes', async field => {
    await configure();
    const id = (await post('prepare', { fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) })).body.briefing_id;
    let changed;
    if (field === 'key') changed = await request(app).put('/api/keeper-ai/key').send({ key: 'AIzaSyD-another-key-12345', consent: true });
    else if (field === 'model') changed = await request(app).put('/api/keeper-ai/settings').send({ model: 'gemini-2.5-pro' });
    else {
      require('../lib/keeper-ai/provider-state').createProviderState({ notesDir: dir, fs, path, crypto: require('crypto'), clock: () => clock })
        .ensure({ recover: true, legacyRuntimeStopped: true });
      changed = await request(app).put('/api/keeper-ai/settings').send({ provider: 'openai' });
    }
    expect(changed.status).toBe(200);
    const result = await post('evidence', { briefing_id: id, evidence_id: 'F-01' });
    expect(['CONTEXT_NOT_FOUND', 'CONTEXT_INVALIDATED', 'KEEPER_AI_DISABLED']).toContain(result.body.code);
  });

  test('account cooldown applies across separate fleet contexts', async () => {
    await configure();
    const first = (await post('prepare', { fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) })).body.briefing_id;
    const second = (await post('prepare', { fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) })).body.briefing_id;
    fetchMock.mockResolvedValueOnce(reply({ totalTokens: 100 })).mockResolvedValueOnce(reply(modelOutput(fleetResponse())));
    expect((await post('generate', { briefing_id: first, consent: true })).status).toBe(200);
    const blocked = await post('generate', { briefing_id: second, consent: true });
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual(expect.objectContaining({ code: 'COOLDOWN_ACTIVE', retry_after: expect.any(Number) }));
  });

  test('the daily allowance is shared with earlier provider operations', async () => {
    await configure();
    expect((await request(app).put('/api/keeper-ai/settings').send({ daily_limit: 1 })).status).toBe(200);
    const prepared = await post('prepare', { fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) });
    expect(prepared.status).toBe(200);
    const result = await post('generate', { briefing_id: prepared.body.briefing_id, consent: true });
    expect(result.status).toBe(429);
    expect(result.body.code).toBe('DAILY_LIMIT_EXCEEDED');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('global admission lock blocks a different context during provider work', async () => {
    await configure();
    const first = (await post('prepare', { fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) })).body.briefing_id;
    const second = (await post('prepare', { fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) })).body.briefing_id;
    let release, started;
    const entered = new Promise(resolve => { started = resolve; });
    fetchMock.mockImplementationOnce(() => { started(); return new Promise(resolve => { release = resolve; }); });
    fetchMock.mockResolvedValueOnce(reply(modelOutput(fleetResponse())));
    const pending = post('generate', { briefing_id: first, consent: true }).then(result => result);
    await entered;
    const blocked = await post('generate', { briefing_id: second, consent: true });
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('PROVIDER_BUSY');
    release(reply({ totalTokens: 100 }));
    expect((await pending).status).toBe(200);
  });
});

describe('fleet briefing context reader', () => {
  const zone = { id: 'room', name: 'Room' };
  const registry = { loadRegistry: jest.fn(() => ({})), getRegistryTerrariums: jest.fn(() => [zone]),
    isReferenceZone: row => row.id === 'room', getTerrariumPaths: id => ({ terrariumId: id }) };
  const fleet = { getSnapshot: jest.fn(async () => snapshot()), reviewItem: jest.fn() };

  test('rejects a pinned snapshot invalidated during the reference read', async () => {
    const service = createFleetReviewService({
      store: { readState: () => ({ entries: {} }), getGeneration: () => 0, reconcileConditions: () => ({ applied: true, state: { entries: {} } }) },
      listTerrariums: () => [{ id: 'alpha', name: 'Alpha', has_camera: false }],
      readBaseline: () => ({}), readConfig: () => ({}), readSensors: async () => null,
      readSensorHistory: async () => null, readCameras: async () => ({}), registryVersion: () => 'v1', now: () => NOW
    });
    const pinned = await service.getSnapshot();
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const reader = createFleetBriefingContextReader({ getFleetReviewService: service, registry, now: () => NOW,
      sensorsService: { loadSensorHistoryWindow: () => { entered(); return new Promise(resolve => { release = resolve; }); } } });
    const pending = reader({ fleetSnapshotHash: pinned.fleet_snapshot_hash });
    await started;
    service.invalidateCache();
    release({ rows: [] });
    await expect(pending).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
  });

  test('loads server-backed reference history with ISO bounds', async () => {
    const canonicalPageReader = jest.fn(async () => ({ rows: [1, 2, 3, 4].map((n, index) => ({
      observed_at_utc: new Date(NOW - (5 - n) * 60000).toISOString(), rowid: n, event_type: 'reading',
      label: 'probe', raw_unit: 'C', raw_value: 20 + index, producer_id: 'p', calibration_revision_id: 'c'
    })), nextCursor: null }));
    const sensorsService = createSensorsService({ fs, path, notesDir: '/unused', selectedSource: 'server',
      getLocalDateStr: date => date.toISOString().slice(0, 10),
      terrariumIdPattern: /^[a-zA-Z0-9_-]+$/, trendWindowResolver: createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => NOW }),
      logicalSeriesResolver: { resolveDescriptor: () => ({ series_id: 'probe', recorded_label: 'probe', name: 'Probe' }) },
      canonicalPageReader });
    const loadHistory = sensorsService.loadSensorHistoryWindow;
    sensorsService.loadSensorHistoryWindow = jest.fn(loadHistory);
    const reader = createFleetBriefingContextReader({ getFleetReviewService: fleet,
      registry: { ...registry, getTerrariumPaths: () => ({ terrariumId: 'room', terrarium: { id: 'room', has_sensors: true } }) },
      sensorsService, now: () => NOW });
    const result = await reader();
    await expect(sensorsService.loadSensorHistoryWindow.mock.results[0].value).resolves.toBeDefined();
    expect(canonicalPageReader).toHaveBeenCalledWith(expect.objectContaining({
      from: new Date(NOW - 86400000).toISOString(), to: new Date(NOW + 1000).toISOString()
    }));
    expect(result.referenceContext).toMatchObject({ status: 'available', temperature: { min_c: 20, max_c: 23, sample_count: 4 } });
  });

  test('reads fleet strictly read-only and filters invalid reference samples', async () => {
    const loadSensorHistoryWindow = jest.fn(async () => ({ rows: [
      { timestamp: NOW - 60000, temp_c: 23, humidity_pct: 50 },
      { timestamp: NOW - 120000, temp_c: 300, humidity_pct: 150 },
      { timestamp: NOW - 180000, temp_c: 1, humidity_pct: 1, fault: true }
    ] }));
    const reader = createFleetBriefingContextReader({ getFleetReviewService: () => fleet, registry,
      sensorsService: { loadSensorHistoryWindow }, now: () => NOW });
    const result = await reader();
    expect(fleet.getSnapshot).toHaveBeenCalledWith({ demo: false, readOnly: true });
    expect(fleet.reviewItem).not.toHaveBeenCalled();
    expect(result.referenceContext).toEqual(expect.objectContaining({ status: 'limited',
      temperature: expect.objectContaining({ min_c: 23, max_c: 23, sample_count: 1 }),
      humidity: expect.objectContaining({ min_pct: 50, max_pct: 50, sample_count: 1 }) }));
    expect(loadSensorHistoryWindow).toHaveBeenCalledWith(expect.objectContaining({ readMode: 'readOnly', preserveEvidence: true }));
  });

  test('handles unconfigured, empty, unavailable, and missing review service', async () => {
    const make = (reg, sensorsService) => createFleetBriefingContextReader({
      getFleetReviewService: () => fleet, registry: reg, sensorsService, now: () => NOW });
    expect((await make({ ...registry, getRegistryTerrariums: () => [] })()).referenceContext.status).toBe('not_configured');
    expect((await make(registry, { loadSensorHistoryWindow: async () => ({ rows: [] }) })()).referenceContext.status)
      .toBe('insufficient_coverage');
    expect((await make(registry, {})()).referenceContext.status).toBe('unavailable');
    await expect(createFleetBriefingContextReader({ getFleetReviewService: () => null, registry })())
      .rejects.toMatchObject({ code: 'FLEET_REVIEW_UNAVAILABLE', status: 503 });
  });

  test('unavailable history metadata overrides supplied samples', async () => {
    const reader = createFleetBriefingContextReader({ getFleetReviewService: fleet, registry, now: () => NOW,
      sensorsService: { loadSensorHistoryWindow: async () => ({
        metadata: { available: false }, rows: [{ timestamp: NOW, temp_c: 23 }]
      }) } });
    expect((await reader()).referenceContext).toEqual({ status: 'unavailable', zone_id: 'room', zone_name: 'Room' });
  });

  test('excludes invalid row and reading metadata and field-specific lineage', async () => {
    const invalid = [{ metadata_status: 'ambiguous' }, { metadata_status: 'unmapped' },
      { metadata_status: 'incompatible' }, { calibration_available: false }, { calibration_conflict: true },
      { identity_ambiguous: true }, { _lineage: { temp_c: { conflict: true } } },
      { _lineage: { temp_c: { available: false } } }];
    const rows = invalid.flatMap(value => [
      { timestamp: NOW, temp_c: 23, ...value },
      { timestamp: NOW, readings: { probe: { temp_c: 23, ...value } } }
    ]);
    const reader = createFleetBriefingContextReader({ getFleetReviewService: fleet, registry, now: () => NOW,
      sensorsService: { loadSensorHistoryWindow: async () => ({ rows }) } });
    expect((await reader()).referenceContext.status).toBe('insufficient_coverage');
  });

  test.each([{ units: { temp_c: 'F' } }, { calibration_revision_id: '' }, { calibration_revision_id: 5 },
    { calibration_available: false }, { calibration_conflict: true }, { metadata_status: 'incompatible' }])
  ('rejects incompatible reference reading metadata %p', async metadata => {
    const reader = createFleetBriefingContextReader({ getFleetReviewService: fleet, registry, now: () => NOW,
      sensorsService: { loadSensorHistoryWindow: async () => ({ rows: [{ timestamp: NOW - 1000, temp_c: 23, ...metadata }] }) } });
    expect((await reader()).referenceContext.status).toBe('insufficient_coverage');
  });

  test('retains per-probe statistics for multiple reference probes', async () => {
    const reader = createFleetBriefingContextReader({ getFleetReviewService: fleet, registry, now: () => NOW,
      sensorsService: { loadSensorHistoryWindow: async () => ({ probe_series: [
        { series_id: 'a', recorded_label: 'A' }, { series_id: 'b', recorded_label: 'B' }
      ], rows: [{ timestamp: NOW - 1000, readings: { a: { temp_c: 20 }, b: { temp_c: 24 } } }] }) } });
    expect((await reader()).referenceContext).toMatchObject({ probe_count: 2, merged_probes: true, probe_labels: ['A', 'B'],
      probes: [{ label: 'A', temperature: { mean: 20 } }, { label: 'B', temperature: { mean: 24 } }] });
  });

  test('anchors reference history to the cached snapshot window end', async () => {
    const end = NOW - 86400000;
    const loadSensorHistoryWindow = jest.fn(async () => ({ rows: [{ timestamp: end - 1000, temp_c: 22 }] }));
    const reader = createFleetBriefingContextReader({ getFleetReviewService: {
      getSnapshot: async () => ({ ...snapshot(), window: { end_at: new Date(end).toISOString() } })
    }, registry, now: () => NOW, sensorsService: { loadSensorHistoryWindow } });
    expect((await reader()).referenceContext.temperature.mean).toBe(22);
    expect(loadSensorHistoryWindow).toHaveBeenCalledWith(expect.objectContaining({
      window: expect.objectContaining({ start_ms: end - 86400000, end_ms: end })
    }));
  });

  test('propagates caller abort to sensor history', async () => {
    const controller = new AbortController();
    controller.abort();
    const loadSensorHistoryWindow = jest.fn(async ({ signal }) => {
      expect(signal.aborted).toBe(true);
      throw new Error('cancelled');
    });
    const reader = createFleetBriefingContextReader({ getFleetReviewService: () => fleet, registry,
      sensorsService: { loadSensorHistoryWindow }, now: () => NOW });
    expect((await reader({ signal: controller.signal })).referenceContext.status).toBe('unavailable');
  });

  test('times out stalled reference history without failing fleet snapshot', async () => {
    jest.useFakeTimers();
    try {
      const reader = createFleetBriefingContextReader({ getFleetReviewService: () => fleet, registry,
        sensorsService: { loadSensorHistoryWindow: () => new Promise(() => {}) }, now: () => NOW, referenceTimeoutMs: 10 });
      const pending = reader();
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(10);
      expect((await pending).referenceContext.status).toBe('unavailable');
    } finally {
      jest.useRealTimers();
    }
  });

  test('uses supplied civil-date resolution, progress and cooperative yield callbacks', async () => {
    const civilDate = jest.fn(() => '2026-12-10');
    const dateLabelsBetween = jest.fn(() => ['2026-12-10']);
    const loadSensorHistoryWindow = jest.fn(async ({ window, onProgress, yieldEventLoop }) => {
      expect(window.intersecting_dates).toEqual(['2026-12-10']);
      onProgress();
      await yieldEventLoop();
      return { terrariumHistory: { rows: [{ ts: NOW - 1000, readings: { good: { temp_c: 21 } } }] } };
    });
    const reader = createFleetBriefingContextReader({ getFleetReviewService: fleet, registry, now: () => NOW,
      sensorsService: { trendWindowResolver: { civilDate }, dateLabelsBetween, loadSensorHistoryWindow } });
    expect((await reader()).referenceContext.temperature.min_c).toBe(21);
    expect(civilDate).toHaveBeenCalledTimes(2);
    expect(dateLabelsBetween).toHaveBeenCalledTimes(1);
  });

  test.each([true, false])('cooperative yield observes caller cancellation (pre-aborted: %s)', async preAborted => {
    const controller = new AbortController();
    if (preAborted) controller.abort();
    const loadSensorHistoryWindow = jest.fn(async ({ yieldEventLoop, signal }) => {
      if (!preAborted) controller.abort();
      expect(signal.aborted).toBe(true);
      await expect(yieldEventLoop()).rejects.toMatchObject({ code: 'SENSOR_HISTORY_CANCELLED' });
      throw new Error('cancelled');
    });
    const reader = createFleetBriefingContextReader({ getFleetReviewService: fleet, registry,
      sensorsService: { loadSensorHistoryWindow }, now: () => NOW });
    expect((await reader({ signal: controller.signal })).referenceContext.status).toBe('unavailable');
  });

  test('registry errors become unavailable and malformed or faulted sensor rows are excluded', async () => {
    const broken = { ...registry, loadRegistry: () => { throw new Error('failed'); } };
    expect((await createFleetBriefingContextReader({ getFleetReviewService: fleet, registry: broken })())
      .referenceContext.status).toBe('unavailable');
    const rows = [
      null, { ts: 'bad', temp_c: 20 }, { ts: NOW - 86400001, temp_c: 20 }, { ts: NOW + 1, temp_c: 20 },
      { ts: NOW, fault: 'bad', temp_c: 20 }, { ts: NOW, fault_code: 2, temp_c: 20 },
      { ts: NOW, heater_active: true, temp_c: 20 }, { ts: NOW, instrumentation_gap: true, temp_c: 20 },
      { ts: NOW, readings: { a: { fault_reported: true, temp_c: 20 }, b: { fault_code: 'bad', humidity_pct: 40 },
        c: { heater_active: true, temp_c: 20 }, d: { temp_c: 86, humidity_pct: -1 } } }
    ];
    const reader = createFleetBriefingContextReader({ getFleetReviewService: fleet, registry, now: () => NOW,
      sensorsService: { loadSensorHistoryWindow: async () => ({ rows }) } });
    expect((await reader()).referenceContext.status).toBe('insufficient_coverage');
  });
});

describe('fleet briefing runtime boundaries', () => {
  test('defaults the experimental gate off when omitted', async () => {
    const harness = makeRuntime();
    delete harness.options.isExperimentalEnabled;
    await expect(createFleetBriefingRuntime(harness.options).prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) })))
      .rejects.toMatchObject({ code: 'KEEPER_AI_DISABLED', status: 403 });
  });

  test('settles dispatched work after feature is disabled, but blocks later reads', async () => {
    let enabled = true, release, started;
    const entered = new Promise(resolve => { started = resolve; });
    const harness = makeRuntime({ isExperimentalEnabled: () => enabled });
    const prepared = await harness.runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }));
    const id = prepared.briefing_id;
    expect(harness.runtime.getFleetBriefingEvidence(runtimeParams({ briefing_id: id, evidence_id: 'F-01' })))
      .toMatchObject({ briefing_id: id, fleet_snapshot_hash: prepared.fleet_snapshot_hash });
    harness.client.generateContent.mockImplementation(() => {
      started(); return new Promise(resolve => { release = resolve; });
    });
    const pending = harness.runtime.generateFleetBriefing(runtimeParams({ briefing_id: id, consent: true }));
    await entered;
    enabled = false;
    release({ parsedJson: fleetResponse(), usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 } });
    await expect(pending).resolves.toMatchObject({ briefing_id: id });
    await expect(harness.runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).rejects.toMatchObject({ code: 'KEEPER_AI_DISABLED', status: 403 });
    expect(() => harness.runtime.getFleetBriefingEvidence(runtimeParams({ briefing_id: id, evidence_id: 'F-02' })))
      .toThrow(expect.objectContaining({ code: 'KEEPER_AI_DISABLED', status: 403 }));
    expect(harness.runtime.closeFleetBriefing(runtimeParams({ briefing_id: id }))).toEqual({ success: true });
  });
  test.each(['revoked', 'disabled'])('rechecks %s immediately before provider dispatch', async mode => {
    let enabled = true;
    const harness = makeRuntime({ isExperimentalEnabled: () => enabled });
    const id = (await harness.runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).briefing_id;
    const dispatch = jest.fn();
    harness.client.generateContent.mockImplementation(async options => {
      if (mode === 'revoked') harness.contexts.getContext(id, { refresh: false }).revoked = true;
      else enabled = false;
      options.beforeRequest();
      dispatch();
    });
    await expect(harness.runtime.generateFleetBriefing(runtimeParams({ briefing_id: id, consent: true })))
      .rejects.toMatchObject({ code: mode === 'revoked' ? 'CONTEXT_NOT_FOUND' : 'KEEPER_AI_DISABLED' });
    expect(dispatch).not.toHaveBeenCalled();
    harness.runtime.revokeAll();
  });

  test('requires a request, enabled feature, and an available fleet reader', async () => {
    await expect(makeRuntime().runtime.prepareFleetBriefing()).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
    await expect(makeRuntime({ isExperimentalEnabled: false }).runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) })))
      .rejects.toMatchObject({ code: 'KEEPER_AI_DISABLED', status: 403 });
    await expect(makeRuntime({ readFleetBriefingInputs: null }).runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) })))
      .rejects.toMatchObject({ code: 'FLEET_REVIEW_UNAVAILABLE', status: 503 });
  });

  test.each(['epoch', 'config_epoch', 'key_revision', 'model', 'enabled', 'validated'])
  ('rejects %s drift while preparing', async field => {
    const harness = makeRuntime();
    harness.options.readFleetBriefingInputs = jest.fn(async () => {
      if (field === 'epoch') harness.operations.epoch.mockReturnValue(2);
      else if (field === 'validated') harness.store.isEffectivelyValidated.mockReturnValue(false);
      else harness.state[field] = field === 'enabled' ? false : 'changed';
      return { snapshot: snapshot() };
    });
    const runtime = createFleetBriefingRuntime(harness.options);
    await expect(runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
  });

  test('rolls back a created context when evidence inventory exceeds capacity', async () => {
    const contexts = createReviewContextStore();
    const remove = jest.spyOn(contexts, 'deleteContext');
    jest.spyOn(contexts, 'assertCanAppendHistory').mockImplementation(() => {
      throw Object.assign(new Error('capacity'), { code: 'CAPACITY_EXCEEDED', status: 503 });
    });
    const { runtime } = makeRuntime({ contextStore: contexts });
    await expect(runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).rejects.toMatchObject({ code: 'CAPACITY_EXCEEDED' });
    expect(remove).toHaveBeenCalledTimes(1);
  });

  test('honors abort after snapshot read', async () => {
    const controller = new AbortController();
    controller.abort();
    const { runtime } = makeRuntime();
    await expect(runtime.prepareFleetBriefing({ ...runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }), signal: controller.signal }))
      .rejects.toMatchObject({ code: 'REQUEST_ABORTED', status: 409 });
  });

  test.each([0, -1, 1001, null, 1.5])('rejects invalid token count %p', async count => {
    const harness = makeRuntime();
    harness.client.countTokens.mockResolvedValue({ totalTokens: count });
    const id = (await harness.runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).briefing_id;
    await expect(harness.runtime.generateFleetBriefing(runtimeParams({ briefing_id: id, consent: true })))
      .rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED' });
    expect(harness.client.generateContent).not.toHaveBeenCalled();
    harness.runtime.revokeAll();
  });

  test.each(['missing', 'oversized'])('rejects %s provider usage', async kind => {
    const harness = makeRuntime();
    harness.client.generateContent.mockResolvedValue({ parsedJson: fleetResponse(),
      ...(kind === 'oversized' ? { usageMetadata: { promptTokenCount: 1001 } } : {}) });
    const id = (await harness.runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).briefing_id;
    await expect(harness.runtime.generateFleetBriefing(runtimeParams({ briefing_id: id, consent: true })))
      .rejects.toMatchObject({ code: kind === 'missing' ? 'INVALID_RESPONSE' : 'INPUT_TOKEN_LIMIT_EXCEEDED' });
    harness.runtime.revokeAll();
  });

  test('resolves pattern citations to server-owned source views even without approved views', async () => {
    const harness = makeRuntime();
    harness.client.generateContent.mockResolvedValue({ parsedJson: {
      ...fleetResponse(), approved_source_views: [], cross_enclosure_patterns: [{
        category: 'coverage_gap', title: 'Limited evidence', detail: 'Evidence is limited.',
        evidence_ids: ['F-02'], scope_ids: ['alpha'], confidence: 'Low', uncertainty: 'More evidence may be needed.'
      }] }, usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 } });
    const id = (await harness.runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).briefing_id;
    const result = await harness.runtime.generateFleetBriefing(runtimeParams({ briefing_id: id, consent: true }));
    expect(result.source_views['F-02']).toEqual(expect.objectContaining({ kind: 'enclosure_report' }));
    harness.runtime.revokeAll();
  });

  test('hosted requests skip countTokens, preserve errors, and never retry', async () => {
    const harness = makeRuntime({ provider: 'openrouter' });
    const id = (await harness.runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).briefing_id;
    harness.client.generateContent.mockRejectedValueOnce(Object.assign(new Error('too large'), { code: 'INPUT_TOKEN_LIMIT_EXCEEDED' }));
    await expect(harness.runtime.generateFleetBriefing(runtimeParams({ briefing_id: id, consent: true })))
      .rejects.toMatchObject({ code: 'INPUT_TOKEN_LIMIT_EXCEEDED', status: 400 });
    expect(harness.client.countTokens).not.toHaveBeenCalled();
    expect(harness.client.generateContent).toHaveBeenCalledTimes(1);
    harness.runtime.revokeAll();
  });

  test('OpenAI client generates a validated briefing with provider provenance', async () => {
    const harness = makeRuntime({ provider: 'openai' });
    const id = (await harness.runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).briefing_id;
    const result = await harness.runtime.generateFleetBriefing(runtimeParams({ briefing_id: id, consent: true }));
    expect(result.provenance.provider).toBe('OpenAI');
    expect(result.response).toEqual(expandedFleetResponse());
    expect(harness.client.countTokens).toHaveBeenCalledTimes(1);
    expect(harness.client.generateContent).toHaveBeenCalledTimes(1);
    harness.runtime.revokeAll();
  });

  test('hosted client uses mocked fetch without retries on success or server error', async () => {
    const fetch = jest.fn();
    const client = require('../lib/keeper-ai/hosted-report-client').createHostedReportClient({ provider: 'openrouter', fetch });
    const harness = makeRuntime({ provider: 'openrouter', client });
    harness.state.model = 'openai/gpt-5.4-mini';
    const payload = { model: harness.state.model, provider: 'OpenAI',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(fleetResponse()) } }],
      usage: { prompt_tokens: 50, completion_tokens: 20 } };
    fetch.mockResolvedValueOnce(reply(payload));
    let id = (await harness.runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).briefing_id;
    expect((await harness.runtime.generateFleetBriefing(runtimeParams({ briefing_id: id, consent: true }))).provenance.provider)
      .toBe('OpenRouter');
    expect(fetch).toHaveBeenCalledTimes(1);
    id = (await harness.runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).briefing_id;
    fetch.mockResolvedValueOnce(new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } }));
    await expect(harness.runtime.generateFleetBriefing(runtimeParams({ briefing_id: id, consent: true })))
      .rejects.toMatchObject({ code: 'HOSTED_PROVIDER_API_ERROR' });
    expect(fetch).toHaveBeenCalledTimes(2);
    harness.runtime.revokeAll();
  });

  test('rejects concurrent turns for the same pinned context', async () => {
    const harness = makeRuntime();
    let release;
    harness.client.generateContent.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const id = (await harness.runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).briefing_id;
    const pending = harness.runtime.generateFleetBriefing(runtimeParams({ briefing_id: id, consent: true }));
    await Promise.resolve(); await Promise.resolve();
    await expect(harness.runtime.generateFleetBriefing(runtimeParams({ briefing_id: id, consent: true })))
      .rejects.toMatchObject({ code: 'CONCURRENT_TURN', status: 409 });
    release({ parsedJson: fleetResponse(), usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 } });
    await pending;
    harness.runtime.revokeAll();
  });

  test('expires idle and hard-lifetime contexts with a deterministic clock', async () => {
    const harness = makeRuntime();
    let id = (await harness.runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).briefing_id;
    harness.advance(30 * 60000);
    expect(() => harness.runtime.getFleetBriefingEvidence(runtimeParams({ briefing_id: id, evidence_id: 'F-01' })))
      .toThrow(expect.objectContaining({ code: 'CONTEXT_NOT_FOUND' }));
    id = (await harness.runtime.prepareFleetBriefing(runtimeParams({ fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) }))).briefing_id;
    for (let i = 0; i < 4; i++) {
      harness.advance(29 * 60000);
      harness.runtime.getFleetBriefingEvidence(runtimeParams({ briefing_id: id, evidence_id: 'F-01' }));
    }
    harness.advance(4 * 60000);
    expect(() => harness.runtime.getFleetBriefingEvidence(runtimeParams({ briefing_id: id, evidence_id: 'F-01' })))
      .toThrow(expect.objectContaining({ code: 'CONTEXT_NOT_FOUND' }));
  });

  test('covers malformed IDs, missing source_view, and unknown provider label fallback', async () => {
    const contexts = createReviewContextStore();
    const harness = makeRuntime({ provider: 'custom_provider', contextStore: contexts });
    const id = (await harness.runtime.prepareFleetBriefing({ req: { body: { fleet_snapshot_hash: computeFleetSnapshotHash(snapshot()) } } })).briefing_id;
    await expect(harness.runtime.generateFleetBriefing(runtimeParams({ briefing_id: '   ', consent: true })))
      .rejects.toMatchObject({ code: 'INVALID_BODY' });
    expect(() => harness.runtime.getFleetBriefingEvidence(runtimeParams({ briefing_id: id, evidence_id: '' })))
      .toThrow(expect.objectContaining({ code: 'INVALID_BODY' }));
    expect(() => harness.runtime.closeFleetBriefing(runtimeParams({ briefing_id: '' })))
      .toThrow(expect.objectContaining({ code: 'INVALID_BODY' }));
    contexts.getContext(id, { refresh: false }).evidence_map.get('F-01').source_view = null;
    expect(harness.runtime.getFleetBriefingEvidence(runtimeParams({ briefing_id: id, evidence_id: 'F-01' })).source_view).toBeNull();
    const res = await harness.runtime.generateFleetBriefing(runtimeParams({ briefing_id: id, consent: true }));
    expect(res.provenance.provider).toBe('custom_provider');
    harness.runtime.revokeAll();
  });

  test('covers reference context partial metric and unnamed zone fallback', async () => {
    const reader = createFleetBriefingContextReader({
      getFleetReviewService: { getSnapshot: async () => snapshot() },
      registry: {
        loadRegistry: () => ({ terrariums: [{ id: 'room-ref', role: 'reference' }] }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: row => row.role === 'reference',
        getTerrariumPaths: () => ({})
      },
      sensorsService: {
        loadSensorHistoryWindow: async () => ({
          rows: [{ timestamp: NOW - 1000, temp_c: 23.2 }]
        })
      },
      now: () => NOW
    });
    const out = await reader();
    expect(out.referenceContext.status).toBe('limited');
    expect(out.referenceContext.temperature.mean).toBe(23.2);
    expect(out.referenceContext.humidity).toBeNull();
    expect(out.referenceContext.zone_name).toBe('room-ref');
  });

  test('fleet review service defers registryVersion read past construction and fails closed on pending registry or restore', async () => {
    let pending = true;
    let restoreActive = false;
    const registryVersion = jest.fn(() => {
      if (pending) throw Object.assign(new Error('Registry publication is pending.'), { code: 'REGISTRY_PUBLICATION_PENDING' });
      return 'v1';
    });
    const service = createFleetReviewService({
      store: { readState: () => ({ entries: {} }), getGeneration: () => 0, reconcileConditions: () => ({ applied: true, state: { entries: {} } }) },
      listTerrariums: () => [{ id: 'alpha', name: 'Alpha', has_camera: false }],
      readBaseline: () => ({}),
      readConfig: () => ({}),
      readSensors: async () => null,
      readSensorHistory: async () => null,
      readCameras: async () => ({}),
      registryVersion,
      restoreBlocked: () => restoreActive,
      now: () => NOW
    });
    expect(registryVersion).not.toHaveBeenCalled();
    await expect(service.getSnapshot()).rejects.toMatchObject({ code: 'FLEET_REVIEW_UNAVAILABLE', status: 503 });
    expect(service.readSnapshotByHash('a'.repeat(64))).toBeNull();

    pending = false;
    const snap = await service.getSnapshot();
    expect(service.readSnapshotByHash(snap.fleet_snapshot_hash)).toMatchObject({ fleet_snapshot_hash: snap.fleet_snapshot_hash });

    restoreActive = true;
    expect(service.readSnapshotByHash(snap.fleet_snapshot_hash)).toBeNull();
    restoreActive = false;

    pending = true;
    expect(service.readSnapshotByHash(snap.fleet_snapshot_hash)).toBeNull();
    pending = false;
    expect(service.readSnapshotByHash(snap.fleet_snapshot_hash)).toBeNull();
  });
});
