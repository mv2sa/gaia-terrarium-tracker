'use strict';

const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');
const { Worker } = require('worker_threads');
const Database = require('better-sqlite3');
const { createSensorAuthorityGroup } = require('../lib/server-wiring/sensor-authority-group');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { createService, makePaths } = require('./helpers/report-service-fixture');
const { createV9Fixture } = require('./helpers/sensor-authority-v10-fixture');
const { checkpointFor, insertCheckpoint } = require('./helpers/sensor-history-readiness');

const TERRARIUM_ID = 'terra-1';
const AS_OF_MS = Date.now();
const AS_OF = new Date(AS_OF_MS).toISOString();
const DAY_MS = 86400000;
const CADENCE_MS = 5 * 60000;
const OBSERVED_REPORT_ID = 'synthetic-server-v10-observed';
const BACKING_HISTORY_DAYS = Number(process.env.REPORT_V10_BACKING_DAYS || 32);
if (![32, 90].includes(BACKING_HISTORY_DAYS)) throw new Error('REPORT_V10_BACKING_DAYS must be 32 or 90.');
// npm test uses Babel coverage with four workers; keep strict timing targets in the opt-in
// REPORT_V10_PROFILE=1 focused --coverage=false --runInBand diagnostic profile.
const RUN_TIMING_PROFILE = process.env.REPORT_V10_PROFILE === '1';
const REPORT_SECTION_KEYS = Object.freeze([
  'targets', 'schedules', 'residents', 'profiles', 'notes', 'weights', 'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate'
]);
const PROBES = Object.freeze([
  { producerId: 'producer-1', generationId: 'gen-1', label: 'temp', configId: 'cfg-1', calibrationId: 'cal-1', channel: 0 },
  { producerId: 'producer-2', generationId: 'gen-2', label: 'probe-2', configId: 'cfg-2', calibrationId: 'cal-2', channel: 1 },
  { producerId: 'producer-3', generationId: 'gen-3', label: 'probe-3', configId: 'cfg-3', calibrationId: 'cal-3', channel: 2 },
  { producerId: 'producer-4', generationId: 'gen-4', label: 'probe-4', configId: 'cfg-4', calibrationId: 'cal-4', channel: 3 }
]);

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function addV7Producer(db, probe, index) {
  const nodeId = `node-${index}`;
  const credentialId = `cred-${index}`;
  const configBytes = Buffer.from(JSON.stringify({ channel: probe.channel, terrarium: TERRARIUM_ID, label: probe.label }));
  const calibrationBytes = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  const createdAt = 200 + index;
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)')
    .run(probe.producerId, nodeId, TERRARIUM_ID, probe.label, createdAt);
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)')
    .run(credentialId, nodeId, 'active', createdAt, null);
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)')
    .run(probe.configId, TERRARIUM_ID, probe.label, configBytes.toString(), sha256(configBytes), createdAt);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)')
    .run(probe.calibrationId, TERRARIUM_ID, probe.label, calibrationBytes.toString(), sha256(calibrationBytes), createdAt);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)')
    .run(probe.producerId, probe.generationId, TERRARIUM_ID, probe.label, 1, 'active', 'capture', createdAt);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)')
    .run(probe.producerId, probe.generationId, probe.configId, probe.calibrationId, createdAt);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)')
    .run(probe.producerId, probe.generationId, nodeId, TERRARIUM_ID, probe.label,
      1, probe.configId, probe.calibrationId, createdAt);
}

function addV7RetiredGeneration(db, fence) {
  const generationId = `gen-retired-${fence}`;
  const createdAt = 300 + fence;
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)')
    .run('producer-1', generationId, TERRARIUM_ID, 'temp', fence, 'retired', 'capture', createdAt);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)')
    .run('producer-1', generationId, 'cfg-1', 'cal-1', createdAt);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)')
    .run('producer-1', generationId, 'node-1', TERRARIUM_ID, 'temp', fence, 'cfg-1', 'cal-1', createdAt);
  return { producer_id: 'producer-1', generation_id: generationId };
}

function seedSyntheticHistory(db, backingHistoryDays) {
  const insert = db.prepare(`INSERT INTO sensor_events (
    producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,
    config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,
    source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,
    heater_state,heater_reason
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const startMs = AS_OF_MS - backingHistoryDays * DAY_MS;
  const sequences = new Map(PROBES.map(probe => [probe.producerId, 0]));
  let sampleIndex = 0;
  let eventCount = 0;
  db.transaction(() => {
    for (let timestampMs = startMs; timestampMs < AS_OF_MS; timestampMs += CADENCE_MS, sampleIndex++) {
      const timestamp = new Date(timestampMs).toISOString();
      for (const [probeIndex, probe] of PROBES.entries()) {
        const metrics = [
          ['C', 22 + ((sampleIndex + probeIndex * 7) % 45) / 10],
          ['%', 55 + ((sampleIndex * 3 + probeIndex * 11) % 240) / 10]
        ];
        for (const [metricIndex, [unit, value]] of metrics.entries()) {
          const sequence = sequences.get(probe.producerId) + 1;
          sequences.set(probe.producerId, sequence);
          const payloadHash = sha256(`${probe.producerId}:${sequence}:${timestamp}:${metricIndex}:${value}`);
          insert.run(probe.producerId, probe.generationId, sequence, payloadHash, 'reading', TERRARIUM_ID,
            probe.label, probe.configId, probe.calibrationId, timestamp, timestamp, 'Etc/UTC', timestamp,
            value, unit, value, unit, null, null);
          eventCount++;
        }
      }
    }
  })();
  return eventCount;
}

function createAuthorityFixture(backingHistoryDays) {
  const readinessPairs = [];
  const fixture = createV9Fixture({
    beforeV8(db) {
      PROBES.slice(1).forEach((probe, index) => addV7Producer(db, probe, index + 2));
      for (let fence = 2; fence <= 5; fence += 1) readinessPairs.push(addV7RetiredGeneration(db, fence));
    }
  });
  const db = new Database(fixture.dbPath);
  try {
    migrateV9ToV10(db);
    db.pragma('foreign_keys=ON');
    const eventCount = seedSyntheticHistory(db, backingHistoryDays);
    seedV10HistoryReadiness(db, readinessPairs);
    const readinessCheckpoints = db.prepare('SELECT COUNT(*) AS count FROM sensor_migration_checkpoints').get().count;
    if (readinessCheckpoints !== 5) throw new Error('Synthetic V10 readiness graph is incomplete.');
    return { ...fixture, eventCount, readinessCheckpoints };
  } catch (error) {
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
    throw error;
  } finally {
    db.close();
    fs.chmodSync(fixture.dbPath, 0o600);
  }
}

function seedV10HistoryReadiness(db, retiredPairs) {
  const operationId = 'synthetic-v10-history-operation';
  const activationId = 'synthetic-v10-history-activation';
  const authorizationSha256 = 'd'.repeat(64);
  const receiptSha256 = 'b'.repeat(64);
  const seriesPairs = [
    ...PROBES.map(probe => ({ producer_id: probe.producerId, generation_id: probe.generationId })),
    ...retiredPairs
  ].sort((left, right) => left.producer_id.localeCompare(right.producer_id)
    || left.generation_id.localeCompare(right.generation_id));
  const finalSequences = seriesPairs.map(pair => ({ ...pair,
    final_sequence: db.prepare('SELECT COALESCE(MAX(sequence),0) AS value FROM sensor_events WHERE producer_id=? AND generation_id=?')
      .get(pair.producer_id, pair.generation_id).value }));
  const finalSampleHighWater = Math.max(0, ...finalSequences.map(row => row.final_sequence));
  db.prepare('INSERT INTO sensor_activation_authorizations VALUES (?,?,?,?,?,?,?,?)')
    .run(activationId, 'node-1', AS_OF_MS + DAY_MS, '{}', authorizationSha256, 'f'.repeat(64), 'cred-1', AS_OF_MS);
  db.prepare('INSERT INTO sensor_activation_transitions VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(activationId, 'node-1', authorizationSha256, finalSampleHighWater, AS_OF_MS, '{}',
      receiptSha256, 'e'.repeat(64), 'cred-1', AS_OF_MS);

  const metadata = {
    snapshot_sha256: '1'.repeat(64),
    dry_run_id: '2'.repeat(64),
    source_namespace: 'synthetic-v10',
    source_timezone: 'Etc/UTC',
    dst_policy: 'ambiguous-reject_nonexistent-reject',
    allocation_policy_sha256: '3'.repeat(64),
    source_mapping_proof_sha256: '4'.repeat(64),
    premap_evidence_manifest_sha256: '5'.repeat(64),
    mapping_manifest_sha256: '6'.repeat(64),
    expected_ledger_root_sha256: '7'.repeat(64),
    report_sha256: '8'.repeat(64),
    sensor_samples_high_water: finalSampleHighWater,
    sensor_readings_coverage: { row_count: 0, sorted_key_sha256: '9'.repeat(64) },
    sensor_readings_secondary_coverage: { row_count: 0, sorted_key_sha256: 'a'.repeat(64) },
    activation_boundary: { activation_id: activationId, receipt_sha256: receiptSha256 }
  };
  const artifacts = { metadata, metadataSha256: 'c'.repeat(64), manifest: { entries: [{}] } };
  const phases = [
    ['premap-retired', null, 'prefence_rehearsal'],
    ['epoch-transitioned', 'premap-retired', 'prefence_rehearsal'],
    ['pre-apply', 'epoch-transitioned', 'postfence_final'],
    ['import-complete', 'pre-apply', 'postfence_final'],
    ['gate3c-verified', 'import-complete', 'gate3c_verification']
  ];
  for (const [phase, parentPhase, role] of phases) {
    const row = checkpointFor({ operationId, phase, parentPhase, role, artifacts, activationId,
      authorizationSha256, receiptSha256: phase === 'premap-retired' ? null : receiptSha256,
      chunkEntryLimit: ['pre-apply', 'import-complete', 'gate3c-verified'].includes(phase) ? 500 : null,
      committedAtMs: AS_OF_MS });
    if (phase === 'gate3c-verified') row.verification_root_sha256 = 'e'.repeat(64);
    insertCheckpoint(db, row);
  }
  for (const row of finalSequences) {
    db.prepare('INSERT INTO sensor_activation_old_watermarks VALUES (?,?,?,?)')
      .run(activationId, row.producer_id, row.generation_id, row.final_sequence);
    db.prepare('INSERT INTO sensor_migration_checkpoint_watermarks VALUES (?,?,?,?,?)')
      .run(operationId, 'epoch-transitioned', row.producer_id, row.generation_id, row.final_sequence);
    db.prepare('INSERT INTO sensor_migration_checkpoint_watermarks VALUES (?,?,?,?,?)')
      .run(operationId, 'gate3c-verified', row.producer_id, row.generation_id, row.final_sequence);
  }
}

function createAuthorityDatabase(metrics, authorityDbPath) {
  return function TrackingDatabase(file, ...options) {
    const db = new Database(file, ...options);
    if (typeof file !== 'string' || path.resolve(file) !== path.resolve(authorityDbPath)) return db;
    metrics.opens++;
    let closed = false;
    const pragma = db.pragma.bind(db);
    db.pragma = (name, ...args) => {
      const key = typeof name === 'string' ? name.trim().toLowerCase() : '';
      const startedAt = performance.now();
      let result;
      try {
        result = pragma(name, ...args);
      } finally {
        const elapsed = performance.now() - startedAt;
        if (key === 'quick_check') {
          metrics.quickChecks++;
          metrics.quickCheckMs += elapsed;
        } else if (key === 'foreign_key_check') {
          metrics.foreignKeyChecks++;
          metrics.foreignKeyCheckMs += elapsed;
        }
      }
      if (key === 'quick_check' && metrics.stallNextQuickCheckMs > 0) {
        const stallMs = metrics.stallNextQuickCheckMs;
        metrics.stallNextQuickCheckMs = 0;
        const stallStartedAt = performance.now();
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stallMs);
        metrics.injectedStalls++;
        metrics.injectedStallMs += performance.now() - stallStartedAt;
      }
      return result;
    };
    const close = db.close.bind(db);
    db.close = () => {
      if (!closed) {
        closed = true;
        metrics.closes++;
      }
      return close();
    };
    return db;
  };
}

const SAMPLER_SOURCE = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const http = require('node:http');
const { performance } = require('node:perf_hooks');
const startedAt = performance.now();
let postIssuedAt = null;
let stopped = false;
let finished = false;
let inFlight = false;
let requestTimer = null;
let nextTimer = null;
let activeRequest = null;
const samples = [];
function finish() {
  if (finished) return;
  finished = true;
  parentPort.postMessage({ type: 'done' });
  parentPort.close();
}
function scheduleNext() {
  if (stopped) return finish();
  nextTimer = setTimeout(poll, workerData.intervalMs);
}
function record(result, requestStartedAt) {
  const receivedAt = performance.now();
  const sample = {
    tMs: Number((receivedAt - startedAt).toFixed(1)),
    postMs: postIssuedAt === null ? null : Number((receivedAt - postIssuedAt).toFixed(1)),
    requestPostMs: postIssuedAt === null ? null : Number((requestStartedAt - postIssuedAt).toFixed(1)),
    requestMs: Number((receivedAt - requestStartedAt).toFixed(1)),
    ...result
  };
  samples.push(sample);
  parentPort.postMessage({ type: 'sample', sample });
}
function poll() {
  if (stopped) return finish();
  inFlight = true;
  const requestStartedAt = performance.now();
  let settled = false;
  function complete(result) {
    if (settled) return;
    settled = true;
    if (requestTimer) clearTimeout(requestTimer);
    requestTimer = null;
    activeRequest = null;
    inFlight = false;
    if (!stopped) record(result, requestStartedAt);
    scheduleNext();
  }
  requestTimer = setTimeout(() => {
    const request = activeRequest;
    complete({ error: 'timeout' });
    if (request) request.destroy();
  }, workerData.deadlineMs);
  const request = http.get(workerData.url, { agent: false }, response => {
    let body = '';
    let byteCount = 0;
    response.setEncoding('utf8');
    response.on('data', chunk => {
      byteCount += Buffer.byteLength(chunk, 'utf8');
      if (byteCount > 16384) {
        response.destroy();
        complete({ error: 'oversize', statusCode: response.statusCode });
        return;
      }
      body += chunk;
    });
    response.on('end', () => {
      let value;
      try { value = JSON.parse(body); }
      catch (_) { complete({ error: 'invalid_json', statusCode: response.statusCode }); return; }
      const valid = value?.contract_version === 'keeper-report-progress-v2'
        && value?.scope?.id === workerData.scopeId && value.scope.kind === 'enclosure'
        && value.report_id === workerData.reportId;
      complete({
        statusCode: response.statusCode,
        valid,
        status: value?.status ?? null,
        stage: value?.stage ?? null,
        pct: typeof value?.pct === 'number' && Number.isFinite(value.pct) ? value.pct : null,
        cursorDate: typeof value?.cursor_date === 'string' ? value.cursor_date : null,
        completedUnits: Number.isFinite(value?.completed_units) ? value.completed_units : null,
        totalUnits: Number.isFinite(value?.total_units) ? value.total_units : null
      });
    });
    response.on('error', () => complete({ error: 'response_error', statusCode: response.statusCode }));
  });
  activeRequest = request;
  request.on('error', error => complete({ error: error.code || 'request_error' }));
}
parentPort.on('message', message => {
  if (message?.type === 'post-issued') {
    postIssuedAt = performance.now();
    parentPort.postMessage({ type: 'post-marked' });
  } else if (message?.type === 'stop') {
    stopped = true;
    if (nextTimer) clearTimeout(nextTimer);
    if (!inFlight) finish();
  }
});
parentPort.postMessage({ type: 'ready' });
poll();
`;

function createProgressSampler({ url, scopeId, reportId, intervalMs = 1000, deadlineMs = 60000 }) {
  let resolveReady;
  let resolvePostMarked;
  let resolveDone;
  let rejectFailure;
  const samples = [];
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectFailure = reject; });
  const postMarked = new Promise((resolve, reject) => { resolvePostMarked = resolve; rejectFailure = reject; });
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectFailure = reject; });
  const worker = new Worker(SAMPLER_SOURCE, {
    eval: true,
    workerData: { url, scopeId, reportId, intervalMs, deadlineMs }
  });
  worker.on('message', message => {
    if (message?.type === 'ready') resolveReady();
    else if (message?.type === 'post-marked') resolvePostMarked();
    else if (message?.type === 'sample') samples.push(message.sample);
    else if (message?.type === 'done') resolveDone(samples);
  });
  worker.on('error', rejectFailure);
  worker.on('exit', code => {
    if (code !== 0) rejectFailure(new Error(`Progress sampler worker exited with code ${code}.`));
  });
  return {
    ready,
    markPostIssued() { worker.postMessage({ type: 'post-issued' }); return postMarked; },
    async stop() { worker.postMessage({ type: 'stop' }); return done; },
    terminate() { return worker.terminate(); }
  };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function reportUrl(baseURL, route, reportId) {
  const query = new URLSearchParams({ terrarium: TERRARIUM_ID });
  if (reportId) query.set('reportId', reportId);
  return `${baseURL}${route}?${query}`;
}

function postUrl(baseURL, reportId) {
  const query = new URLSearchParams({ terrarium: TERRARIUM_ID, reportId, timeframe: '30' });
  return `${baseURL}/api/reports?${query}`;
}

async function postReport(baseURL, reportId) {
  return fetch(postUrl(baseURL, reportId), { method: 'POST' });
}

function resetMetrics(metrics) {
  for (const key of Object.keys(metrics)) metrics[key] = 0;
}

test('exercises a real 30-day V10 server-history report with a pre-POST independent progress sampler', async () => {
  jest.setTimeout(600000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-v10-progress-'));
  fs.chmodSync(root, 0o700);
  let v9Fixture = null;
  let rowsSeeded = 0;
  let server = null;
  let group = null;
  let mainDb = null;
  let sampler = null;
  const metrics = {
    opens: 0,
    closes: 0,
    quickChecks: 0,
    foreignKeyChecks: 0,
    quickCheckMs: 0,
    foreignKeyCheckMs: 0,
    stallNextQuickCheckMs: 0,
    injectedStalls: 0,
    injectedStallMs: 0,
    pages: 0,
    canonicalRows: 0
  };

  try {
    v9Fixture = createAuthorityFixture(BACKING_HISTORY_DAYS);
    rowsSeeded = v9Fixture.eventCount;
    expect(v9Fixture.readinessCheckpoints).toBe(5);
    const notesDir = path.join(root, 'notes');
    const authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const paths = makePaths(root, { id: TERRARIUM_ID, name: 'Synthetic V10 enclosure', has_sensors: true, has_camera: false });
    fs.mkdirSync(paths.observationsDir, { recursive: true });
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({
      environment_targets: {
        temperature_day: { min_c: 22, max_c: 26 },
        temperature_night: { min_c: 19, max_c: 23 },
        humidity_day: { min_pct: 50, max_pct: 75 },
        humidity_night: { min_pct: 55, max_pct: 80 }
      },
      schedules: { main_lights: [{ id: 'day-cycle', label: 'Day cycle', start_time: '08:00', end_time: '20:00', action: 'ON' }] },
      residents: []
    }));

    const registry = { terrariums: [{ id: TERRARIUM_ID, name: 'Synthetic V10 enclosure', role: 'animal', has_sensors: true, has_camera: false }] };
    const trackedDatabase = createAuthorityDatabase(metrics, v9Fixture.dbPath);
    group = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_DIR: v9Fixture.tempDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10'
      },
      notesDir,
      authDir,
      loadRegistry: () => registry,
      getRegistryTerrariums: value => value.terrariums,
      fs,
      Database: trackedDatabase,
      now: () => Date.now()
    });
    mainDb = group.service.open();
    expect(mainDb.pragma('user_version', { simple: true })).toBe(10);
    expect(mainDb.prepare('SELECT DISTINCT operation_id FROM sensor_migration_checkpoints').all().map(row => row.operation_id))
      .toEqual(['synthetic-v10-history-operation']);
    group.service.assertHistoryReadReady();

    const trendWindowResolver = createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => Date.now() });
    const latestProbes = Object.fromEntries(PROBES.map(probe => [probe.label, {
      temp_c: 24.2, humidity_pct: 61.5
    }]));
    const sensorsService = createSensorsService({
      fs,
      path,
      notesDir: root,
      terrariumIdPattern: /^[A-Za-z0-9][A-Za-z0-9_-]*$/,
      piClient: {
        getJson: async () => ({ timestamp: AS_OF, probes: latestProbes }),
        postJson: async () => ({ probes: {} })
      },
      getSensorTerrariumParam: terrarium => terrarium.id,
      getLocalDateStr: value => new Date(value).toISOString().slice(0, 10),
      selectedSource: 'server',
      canonicalPageReader: input => {
        metrics.pages++;
        const page = group.service.listEvents(input);
        metrics.canonicalRows += page.rows.length;
        return page;
      },
      sensorAuthority: group.service,
      logicalSeriesResolver: group.logicalProjectionResolver,
      sensorAuthorityRuntimeSchema: 'v10',
      trendWindowResolver
    });
    expect(sensorsService.historySource).toBe('server');

    const store = createReportLatestStore({ fs, path, notesDir: root, dateFactory: () => new Date() });
    const { service } = createService(root, {
      sensorsService,
      reportLatestStore: store,
      dateFactory: () => new Date(),
      resolveRegisteredReportScope: id => id === TERRARIUM_ID ? { id, kind: 'enclosure' } : null,
      getRegistryTerrariums: () => registry.terrariums,
      referenceZoneId: null
    });
    const app = express();
    app.use((req, _res, next) => { req.tPaths = paths; next(); });
    app.use(createDiagnosticRouter({ service, routes: ['reports', 'progress'] }));
    server = http.createServer(app);
    const baseURL = await listen(server);

    const baselineResponse = await postReport(baseURL, 'synthetic-v10-baseline');
    const baselineBody = await baselineResponse.json();
    expect(baselineResponse.status).toBe(200);
    expect(baselineBody.status).toBe('saved');
    expect(baselineBody.report_id).toBe('synthetic-v10-baseline');
    const baselineSlot = await fetch(reportUrl(baseURL, '/api/reports/latest'));
    const baselineSlotBody = await baselineSlot.json();
    expect(baselineSlot.status).toBe(200);
    expect(baselineSlotBody.status).toBe('saved');
    expect(baselineSlotBody.report_id).toBe('synthetic-v10-baseline');

    resetMetrics(metrics);
    sampler = createProgressSampler({
      url: reportUrl(baseURL, '/api/reports/progress', OBSERVED_REPORT_ID),
      scopeId: TERRARIUM_ID,
      reportId: OBSERVED_REPORT_ID,
      deadlineMs: RUN_TIMING_PROFILE ? 2000 : 60000
    });
    await sampler.ready;
    await sampler.markPostIssued();
    const measuredPostStartedAt = performance.now();
    const postResponse = await postReport(baseURL, OBSERVED_REPORT_ID);
    const samples = await sampler.stop();
    const postBody = await postResponse.json();
    const postFinishedAt = performance.now();
    const latestResponse = await fetch(reportUrl(baseURL, '/api/reports/latest'));
    const latestBody = await latestResponse.json();
    const savedProgressResponse = await fetch(reportUrl(baseURL, '/api/reports/progress', OBSERVED_REPORT_ID));
    const savedProgress = await savedProgressResponse.json();

    const currentReceipts = samples.filter(sample => sample.valid && sample.status === 'generating' && sample.postMs !== null);
    const currentPercentages = currentReceipts.map(sample => sample.pct).filter(Number.isFinite);
    const receiptGaps = currentReceipts.slice(1).map((sample, index) => sample.postMs - currentReceipts[index].postMs);
    const maximumReceiptGapMs = Math.max(0, ...receiptGaps);
    const measuredRequests = samples.filter(sample => sample.requestPostMs !== null && sample.requestPostMs >= 0);
    const timeouts = measuredRequests.filter(sample => sample.error === 'timeout');
    const successfulProgressRequests = measuredRequests.filter(sample => sample.statusCode === 200 && sample.valid === true && !sample.error);
    const maximumSuccessfulProgressRequestMs = Math.max(0, ...successfulProgressRequests.map(sample => sample.requestMs));
    const phases = [...new Set(currentReceipts.map(sample => sample.stage).filter(Boolean))];
    const cursorReceipts = currentReceipts.filter(sample => sample.stage === 'acquisition' && sample.cursorDate);
    const firstReceiptMs = currentReceipts[0]?.postMs ?? null;
    const profile = {
      timingProfile: RUN_TIMING_PROFILE,
      selectedDays: 30,
      backingHistoryDays: BACKING_HISTORY_DAYS,
      source: sensorsService.historySource,
      probeCount: PROBES.length,
      cadenceMinutes: CADENCE_MS / 60000,
      seededEvents: rowsSeeded,
      historyPages: metrics.pages,
      canonicalRowsRead: metrics.canonicalRows,
      v10RequestOpens: metrics.opens,
      v10RequestCloses: metrics.closes,
      v10QuickChecks: metrics.quickChecks,
      v10ForeignKeyChecks: metrics.foreignKeyChecks,
      v10QuickCheckMs: Number(metrics.quickCheckMs.toFixed(1)),
      v10ForeignKeyCheckMs: Number(metrics.foreignKeyCheckMs.toFixed(1)),
      progressSamples: currentReceipts.length,
      progressTimeouts: timeouts.length,
      progressRequestsAfterPost: measuredRequests.length,
      successfulProgressRequests: successfulProgressRequests.length,
      successfulProgressRequestDurationsMs: successfulProgressRequests.map(sample => Number(sample.requestMs.toFixed(1))),
      maximumSuccessfulProgressRequestMs: Number(maximumSuccessfulProgressRequestMs.toFixed(1)),
      firstCurrentReceiptMs: firstReceiptMs,
      maximumCurrentReceiptGapMs: Number(maximumReceiptGapMs.toFixed(1)),
      currentPhases: phases,
      cursorSamples: cursorReceipts.length,
      savedReportBytes: Buffer.byteLength(postBody.report?.markdown || ''),
      reportPeriodDays: postBody.report?.period?.timeframe,
      latestStatus: latestBody.status,
      latestReportId: latestBody.report_id,
      finalProgressStatus: savedProgress.status,
      totalGenerationMs: Number((postFinishedAt - measuredPostStartedAt).toFixed(1))
    };
    // Preserve timing evidence when a deliberately falsifiable acceptance assertion is red.
    console.info(`REPORT_V10_PROGRESS_PROFILE ${JSON.stringify(profile)}`);

    expect(postResponse.status).toBe(200);
    expect(postBody.status).toBe('saved');
    expect(postBody.report_id).toBe(OBSERVED_REPORT_ID);
    expect(latestResponse.status).toBe(200);
    expect(latestBody.status).toBe('saved');
    expect(latestBody.report_id).toBe(OBSERVED_REPORT_ID);
    expect(savedProgressResponse.status).toBe(200);
    expect(savedProgress).toMatchObject({
      contract_version: 'keeper-report-progress-v2',
      scope: { id: TERRARIUM_ID, kind: 'enclosure' },
      report_id: OBSERVED_REPORT_ID,
      status: 'saved'
    });
    expect(savedProgress).not.toHaveProperty('pct');
    expect(postBody.report.period.timeframe).toBe(30);
    expect(postBody.report.sections).toHaveLength(11);
    expect(postBody.report.sections.map(section => section.key)).toEqual(REPORT_SECTION_KEYS);
    expect(postBody.report.sections.every(section => typeof section.markdown === 'string')).toBe(true);
    expect(postBody.report.markdown).toContain('Sensor Data Evidence Report');
    expect(postBody.report.markdown).toContain('### Environmental Target Ranges');
    expect(postBody.report.markdown).toContain('### Environmental Systems & Timers');
    expect(Buffer.byteLength(postBody.report.markdown)).toBeGreaterThan(10000);
    expect(postBody.report.sections.find(section => section.key === 'targets').records.length).toBeGreaterThan(0);
    expect(postBody.report.sections.find(section => section.key === 'schedules').records.length).toBeGreaterThan(0);
    expect(metrics.pages).toBeGreaterThan(10);
    expect(metrics.canonicalRows).toBeGreaterThan(50000);
    expect(metrics.opens).toBeGreaterThan(0);
    expect(metrics.opens).toBe(metrics.closes);
    expect(metrics.quickChecks).toBe(metrics.opens);
    expect(metrics.foreignKeyChecks).toBe(metrics.opens);
    expect(currentReceipts.length).toBeGreaterThan(1);
    expect(cursorReceipts.length).toBeGreaterThan(0);
    expect(phases).toContain('acquisition');
    expect(phases).toContain('calculation');
    expect(currentPercentages.length).toBeGreaterThan(1);
    expect(currentPercentages.every((pct, index) => index === 0 || pct >= currentPercentages[index - 1])).toBe(true);
    expect(currentPercentages.every(pct => pct >= 0 && pct < 100)).toBe(true);
    if (RUN_TIMING_PROFILE) {
      expect(timeouts).toHaveLength(0);
      expect(measuredRequests.length).toBeGreaterThan(0);
      expect(successfulProgressRequests.length).toBeGreaterThan(0);
      expect(successfulProgressRequests.length).toBe(measuredRequests.length);
      expect(maximumSuccessfulProgressRequestMs).toBeLessThan(2000);
      expect(firstReceiptMs).not.toBeNull();
      expect(firstReceiptMs).toBeLessThanOrEqual(3500);
      expect(maximumReceiptGapMs).toBeLessThanOrEqual(3500);
    }
    await sampler.terminate();
    sampler = null;

    if (RUN_TIMING_PROFILE && BACKING_HISTORY_DAYS === 32) {
      // Sensitivity control: delay one real V10 quick_check without bypassing it.
      // This proves the independent sampler sees an event-loop stall at the candidate seam;
      // it is not evidence that this injected stall caused the Owner's field observation.
      resetMetrics(metrics);
      metrics.stallNextQuickCheckMs = 2500;
      sampler = createProgressSampler({
        url: reportUrl(baseURL, '/api/reports/progress', 'synthetic-server-v10-stall'),
        scopeId: TERRARIUM_ID,
        reportId: 'synthetic-server-v10-stall',
        intervalMs: 250,
        deadlineMs: 2000
      });
      await sampler.ready;
      await sampler.markPostIssued();
      const sensitivityResponse = await postReport(baseURL, 'synthetic-server-v10-stall');
      const sensitivitySamples = await sampler.stop();
      const sensitivityBody = await sensitivityResponse.json();
      expect(metrics.injectedStalls).toBe(1);
      expect(metrics.injectedStallMs).toBeGreaterThanOrEqual(2500);
      expect(sensitivitySamples.some(sample => sample.error === 'timeout' && sample.requestPostMs >= 0)).toBe(true);
      expect(sensitivityResponse.status).toBe(200);
      expect(sensitivityBody.status).toBe('saved');
      expect(sensitivityBody.report_id).toBe('synthetic-server-v10-stall');
      console.info(`REPORT_V10_PROGRESS_SENSITIVITY ${JSON.stringify({
        scenario: 'one controlled 2500ms post-quick-check main-thread stall',
        injectedStalls: metrics.injectedStalls,
        injectedStallMs: Number(metrics.injectedStallMs.toFixed(1)),
        measuredProgressTimeouts: sensitivitySamples.filter(sample => sample.error === 'timeout' && sample.requestPostMs >= 0).length
      })}`);
    }
  } finally {
    if (sampler) await sampler.terminate();
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    try { if (mainDb?.open) mainDb.close(); } catch (_) {}
    try { group?.close?.(); } catch (_) {}
    if (v9Fixture?.tempDir) fs.rmSync(v9Fixture.tempDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 600000);
