'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createGoogleClient } = require('../lib/keeper-ai/google-client');
const { createOpenAiClient } = require('../lib/keeper-ai/openai-client');
const { createHostedReportClient } = require('../lib/keeper-ai/hosted-report-client');
const { createFleetBriefingRuntime } = require('../lib/keeper-ai/fleet-briefing');
const { buildFleetBriefingProjection, computeFleetSnapshotHash } = require('../lib/keeper-ai/fleet-briefing-projection');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createFleetReviewService } = require('../lib/services/fleet-review');
const { buildDemoFleetReviewSnapshot } = require('../lib/fleet-review-demo');
const { createFleetBriefingContextReader } = require('../lib/route-wiring/keeper-ai-fleet-context');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const req = {};
const params = body => ({ req, body });
const response = { briefing_summary: 'The queue is available.', cross_enclosure_patterns: [],
  missing_limited_evidence: [], manual_checks: ['compare_enclosure_vs_room_trend'], approved_source_views: ['F-01'] };
const expandedChecks = ['Compare the enclosure climate trend against Room Reference history in Reports.'];
const topKeys = ['briefing_summary', 'cross_enclosure_patterns', 'missing_limited_evidence', 'manual_checks', 'approved_source_views'];
const patternKeys = ['category', 'title', 'detail', 'evidence_ids', 'scope_ids', 'confidence', 'uncertainty'];
const referenceContext = { status: 'available', zone_id: 'room-ref', zone_name: 'Room Reference',
  temperature: { min: 20, max: 22, mean: 21 }, humidity: { min: 40, max: 60 } };
const snapshot = () => ({ items: [], reviewed_items: [], enclosures: [
  { id: 'terra-a', name: 'Tank 7 @1 {{q:F-01:1}}', checks: {} },
  { id: 'terra-b', name: 'Tank B', checks: {} }
] });

function runtimeFor(provider, client, inputs, reader = async () => inputs, clock = () => NOW) {
  const model = provider === 'google' ? 'gemini-2.5-flash' :
    provider === 'openrouter' ? 'openai/gpt-5.4-mini' : 'gpt-5.4-mini';
  const state = { key: 'test-key', key_revision: 'rev', model, model_name: model, config_epoch: 1, enabled: true,
    connection: { resource: 'gaia-res', deployment: 'gpt-5.4-mini' } };
  return createFleetBriefingRuntime({ provider, client, notesDir: '/workspace',
    store: { readState: () => state, isEffectivelyValidated: () => true },
    auth: { assertKeeperAuthority: () => ({ userId: 'owner', role: 'owner' }) },
    operations: { epoch: () => 1, assertActor: () => {}, run: async (_req, _options, callback) =>
      callback({ live: () => {}, beforeRequest: () => {}, record: () => {} }) },
    selectedInputLimit: () => 100000, thinking: () => undefined, isExperimentalEnabled: () => true,
    readFleetBriefingInputs: reader, clock });
}

function providerReply(provider) {
  const text = JSON.stringify(response);
  if (provider === 'google') return { candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }],
    usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 } };
  if (provider === 'openrouter') return { model: 'openai/gpt-5.4-mini', provider: 'openai',
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }],
    usage: { prompt_tokens: 50, completion_tokens: 20 } };
  return { model: 'gpt-5.4-mini', status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: 50, output_tokens: 20 } };
}

function createClient(provider, fetch) {
  if (provider === 'google') return createGoogleClient({ fetch });
  if (provider === 'openai') return createOpenAiClient({ fetch });
  return createHostedReportClient({ provider, fetch });
}

function assertSchema(schema, projection, provider) {
  expect(Object.keys(schema.properties)).toEqual(topKeys);
  expect(schema.required).toEqual(expect.arrayContaining(topKeys));
  const pattern = schema.properties.cross_enclosure_patterns.items;
  expect(Object.keys(pattern.properties)).toEqual(patternKeys);
  expect(pattern.required).toEqual(expect.arrayContaining(patternKeys));
  expect(pattern.properties.evidence_ids.items.enum).toEqual([...projection.evidenceMap.keys()]);
  expect(pattern.properties.scope_ids.items.enum).toEqual([...projection.validScopeIds]);
  expect(schema.properties.approved_source_views.items.enum).toEqual([...projection.evidenceMap.keys()]);
  if (provider !== 'google') {
    expect(schema.additionalProperties).toBe(false);
    expect(pattern.additionalProperties).toBe(false);
  }
}

describe('fleet briefing provider wire contracts', () => {
  test.each(['google', 'openai', 'azure_foundry', 'opencode_zen', 'openrouter'])
  ('%s serializes retained schema and neutralized labels without retries', async provider => {
    const value = snapshot();
    value.enclosures[0].name = 'Tank 7 35C＠1 \\\\corp-nas\\share\\secret.txt ./local/creds.json ~/private/keeper-records.json';
    value.enclosures[1].name = 'private/keeper-records.json';
    value.enclosures.push({ id: 'omitted-enclosure-id', name: 'x'.repeat(40000), checks: {} });
    const inputs = { snapshot: value, referenceContext: { ...referenceContext,
      probe_labels: ['~/private/keeper-records.json', 'private/keeper-records.json'] } };
    const projection = buildFleetBriefingProjection(inputs);
    expect(projection.manifest.compacted).toBe(true);
    expect([...projection.validScopeIds]).toEqual(['room-ref', 'terra-a', 'terra-b']);
    const fetch = jest.fn(async url => {
      const count = String(url).includes('countTokens') || String(url).endsWith('/input_tokens');
      const data = count ? (provider === 'google' ? { totalTokens: 50 } : { input_tokens: 50 }) : providerReply(provider);
      return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const runtime = runtimeFor(provider, createClient(provider, fetch), inputs);
    const prepared = await runtime.prepareFleetBriefing(params({ fleet_snapshot_hash: computeFleetSnapshotHash(value) }));
    const result = await runtime.generateFleetBriefing(params({ briefing_id: prepared.briefing_id, consent: true }));
    const expectedProvider = { google: 'Google', openai: 'OpenAI', azure_foundry: 'Azure AI Foundry',
      opencode_zen: 'OpenCode Zen', openrouter: 'OpenRouter' }[provider];
    expect(result).toMatchObject({ provenance: { provider: expectedProvider }, response: { ...response, manual_checks: expandedChecks },
      source_views: { 'F-01': { kind: 'fleet_queue' } } });
    expect(fetch).toHaveBeenCalledTimes(['google', 'openai'].includes(provider) ? 2 : 1);
    const serialized = fetch.mock.calls[fetch.mock.calls.length - 1][1].body;
    const body = JSON.parse(serialized);
    const format = provider === 'google' ? null :
      provider === 'openrouter' ? body.response_format.json_schema : body.text.format;
    const schema = provider === 'google' ? body.generationConfig.responseFormat.text.schema : format.schema;
    expect(format?.strict ?? true).toBe(true);
    assertSchema(schema, projection, provider);
    if (['google', 'openai'].includes(provider)) {
      const count = JSON.parse(fetch.mock.calls[0][1].body);
      const counted = provider === 'google' ? count.generateContentRequest : count;
      assertSchema(provider === 'google' ? counted.generationConfig.responseFormat.text.schema : counted.text.format.schema,
        projection, provider);
      expect(provider === 'google' ? counted.contents : counted.input).toEqual(provider === 'google' ? body.contents : body.input);
    } else {
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    expect(serialized).toContain('untrusted display labels');
    expect(serialized).toContain('spelled-out numbers');
    for (const [, options] of fetch.mock.calls) {
      expect(options.body).toContain('Tank 7 35C at 1');
      expect(options.body).toContain('[redacted-path]');
      expect(options.body).not.toMatch(/corp-nas|creds\.json|omitted-enclosure-id|35C＠1|private\/keeper-records\.json/);
    }
  });
});

describe('fleet snapshot hash and experimental boundary', () => {
  let dir;
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  test('read-only and demo hashes match the briefing preparation contract', async () => {
    const fleet = createFleetReviewService({ listTerrariums: () => [], readBaseline: () => ({}),
      readConfig: () => ({}), readSensors: async () => null, readSensorHistory: async () => null,
      readCameras: async () => ({}), now: () => NOW,
      store: { getGeneration: () => 0, readState: () => ({ entries: {} }) } });
    const value = await fleet.getSnapshot({ readOnly: true });
    expect(value.fleet_snapshot_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(value.fleet_snapshot_hash).toBe(computeFleetSnapshotHash(value));
    const runtime = runtimeFor('google', {}, { snapshot: value });
    await expect(runtime.prepareFleetBriefing(params({ fleet_snapshot_hash: value.fleet_snapshot_hash })))
      .resolves.toMatchObject({ fleet_snapshot_hash: value.fleet_snapshot_hash });
    const stale = `${value.fleet_snapshot_hash[0] === 'a' ? 'b' : 'a'}${value.fleet_snapshot_hash.slice(1)}`;
    await expect(runtime.prepareFleetBriefing(params({ fleet_snapshot_hash: stale })))
      .rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
    const demo = buildDemoFleetReviewSnapshot({ now: () => NOW });
    expect(demo.fleet_snapshot_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(demo.fleet_snapshot_hash).toBe(computeFleetSnapshotHash(demo));
  });

  test('service defaults experimental fleet briefing to disabled', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-provider-'));
    const service = createKeeperAiService({ notesDir: dir,
      resolveCurrentIdentity: () => ({ user: { id: 'owner', role: 'owner' } }) });
    await expect(service.prepareFleetBriefing(params({})))
      .rejects.toMatchObject({ code: 'KEEPER_AI_DISABLED', status: 403 });
  });

  test('GET snapshot hash is pinned without writes during prepare and expires on invalidation, TTL and eviction', async () => {
    let time = NOW;
    const writes = jest.fn(() => ({ state: { entries: {} } }));
    const fleet = createFleetReviewService({ listTerrariums: () => [], readBaseline: () => ({}),
      readConfig: () => ({}), readSensors: async () => null, readSensorHistory: async () => null,
      readCameras: async () => ({}), now: () => time, limits: { snapshotHashTtlMs: 60000 },
      store: { getGeneration: () => 0, readState: () => ({ entries: {} }), reconcileConditions: writes } });
    const reader = createFleetBriefingContextReader({ getFleetReviewService: fleet,
      registry: { loadRegistry: () => ({}), getRegistryTerrariums: () => [] }, now: () => time });
    const runtime = runtimeFor('google', {}, null, reader);
    const get = () => fleet.getSnapshot({ readOnly: false, fresh: true });
    const first = await get();
    writes.mockClear();
    time += 5000;
    expect(fleet.readSnapshotByHash(first.fleet_snapshot_hash)).toBeTruthy();
    const prepared = await runtime.prepareFleetBriefing(params({ fleet_snapshot_hash: first.fleet_snapshot_hash }));
    expect(prepared).toMatchObject({ fleet_snapshot_hash: first.fleet_snapshot_hash,
      prepared_projection_hash: expect.stringMatching(/^[a-f0-9]{64}$/), idle_expires_at: expect.any(String) });
    expect(writes).not.toHaveBeenCalled();
    fleet.invalidateCache();
    await expect(runtime.prepareFleetBriefing(params({ fleet_snapshot_hash: first.fleet_snapshot_hash })))
      .rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
    const expiring = await get();
    time += 60000;
    await expect(runtime.prepareFleetBriefing(params({ fleet_snapshot_hash: expiring.fleet_snapshot_hash })))
      .rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
    const oldest = await get();
    for (let i = 0; i < 16; i++) { time += 1; await get(); }
    await expect(runtime.prepareFleetBriefing(params({ fleet_snapshot_hash: oldest.fleet_snapshot_hash })))
      .rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
  });

  test('cache serving refreshes hash TTL and all briefing accesses refresh idle expiry', async () => {
    let time = NOW;
    const fleet = createFleetReviewService({ listTerrariums: () => [], readBaseline: () => ({}),
      readConfig: () => ({}), readSensors: async () => null, readSensorHistory: async () => null,
      readCameras: async () => ({}), now: () => time,
      store: { getGeneration: () => 0, readState: () => ({ entries: {} }),
        reconcileConditions: () => ({ state: { entries: {} } }) } });
    const reader = createFleetBriefingContextReader({ getFleetReviewService: fleet,
      registry: { loadRegistry: () => ({}), getRegistryTerrariums: () => [] }, now: () => time });
    const client = { countTokens: async () => ({ totalTokens: 50 }), generateContent: async () => ({
      parsedJson: response, usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 }
    }) };
    const runtime = runtimeFor('google', client, null, reader, () => time);
    const first = await fleet.getSnapshot({ readOnly: false });
    time += 30000;
    expect((await fleet.getSnapshot({ readOnly: false })).fleet_snapshot_hash).toBe(first.fleet_snapshot_hash);
    time += 9 * 60000;
    expect(fleet.readSnapshotByHash(first.fleet_snapshot_hash)).toBeTruthy();
    const prepared = await runtime.prepareFleetBriefing(params({ fleet_snapshot_hash: first.fleet_snapshot_hash }));
    expect(prepared.idle_expires_at).toEqual(expect.any(String));
    time += 1000;
    const generated = await runtime.generateFleetBriefing(params({ briefing_id: prepared.briefing_id, consent: true }));
    expect(Date.parse(generated.idle_expires_at)).toBeGreaterThan(Date.parse(prepared.idle_expires_at));
    time += 1000;
    const evidence = runtime.getFleetBriefingEvidence(params({ briefing_id: prepared.briefing_id, evidence_id: 'F-01' }));
    expect(Date.parse(evidence.idle_expires_at)).toBeGreaterThan(Date.parse(generated.idle_expires_at));
    time = NOW + 615000;
    expect(fleet.readSnapshotByHash(first.fleet_snapshot_hash)).toBeTruthy();
    time = NOW + 30000 + 600000;
    expect(fleet.readSnapshotByHash(first.fleet_snapshot_hash)).toBeNull();
    await expect(runtime.prepareFleetBriefing(params({ fleet_snapshot_hash: first.fleet_snapshot_hash })))
      .rejects.toMatchObject({ code: 'SNAPSHOT_MISMATCH', status: 409 });
  });
});

async function referenceFor(rows) {
  const zone = { id: 'room-ref', name: 'Room Reference' };
  const reader = createFleetBriefingContextReader({
    getFleetReviewService: { getSnapshot: async () => ({ ...snapshot(), window: { end_at: new Date(NOW).toISOString() } }) },
    registry: { loadRegistry: () => ({}), getRegistryTerrariums: () => [zone],
      isReferenceZone: () => true, getTerrariumPaths: () => ({}) },
    sensorsService: { loadSensorHistoryWindow: async () => ({ rows }) }, now: () => NOW
  });
  return (await reader()).referenceContext;
}

describe('Room Reference interval boundaries', () => {
  const rows = () => Array.from({ length: 13 }, (_, i) => ({
    timestamp: NOW - (13 - i) * 600000,
    readings: { probe: { temp_c: 23, producer_id: 'producer-a', calibration_revision_id: 'cal-a' } }
  }));

  test('requires interval-forming samples for supported metrics', async () => {
    const sample = timestamp => ({ timestamp, temp_c: 23, humidity_pct: 50 });
    const single = await referenceFor([sample(NOW - 120000)]);
    expect(single).toMatchObject({ status: 'limited', supported_metrics: [],
      temperature: { supported: false, supported_ms: 0 } });
    const multiple = await referenceFor([sample(NOW - 300000), sample(NOW - 240000), sample(NOW - 180000), sample(NOW - 120000), sample(NOW - 60000)]);
    expect(multiple).toMatchObject({ status: 'available', supported_metrics: ['temperature', 'humidity'],
      temperature: { supported: true, supported_ms: expect.any(Number) } });
    expect(multiple.temperature.supported_ms).toBeGreaterThan(0);
  });

  test('instrumentation gaps split otherwise continuous coverage', async () => {
    const continuous = rows();
    const gap = [...continuous.slice(0, 6),
      { timestamp: continuous[5].timestamp + 300000, instrumentation_gap: { reason: 'offline' } },
      ...continuous.slice(6)];
    const baseline = await referenceFor(continuous);
    const interrupted = await referenceFor(gap);
    expect(interrupted.temperature.sample_count).toBe(baseline.temperature.sample_count);
    expect(interrupted.temperature.coverage_pct).toBeLessThan(baseline.temperature.coverage_pct);
  });

  test('lineage changes split coverage without discarding valid readings', async () => {
    const continuous = rows();
    const changed = continuous.map((row, i) => i < 6 ? row : { ...row,
      readings: { probe: { ...row.readings.probe, producer_id: 'producer-b', calibration_revision_id: 'cal-b' } } });
    const baseline = await referenceFor(continuous);
    const split = await referenceFor(changed);
    expect(split.temperature.sample_count).toBe(baseline.temperature.sample_count);
    expect(split.temperature.coverage_pct).toBeLessThan(baseline.temperature.coverage_pct);
  });

  test.each([{ units: { temp_c: 'F' } }, { calibration_revision_id: '' },
    { calibration_available: false }, { calibration_conflict: true }, { metadata_status: 'incompatible' }])
  ('excludes incompatible metadata %p', async metadata => {
    expect((await referenceFor([{ timestamp: NOW - 600000, temp_c: 23, ...metadata }])).status)
      .toBe('insufficient_coverage');
  });
});
