'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const childProcess = require('child_process');
const express = require('express');
const { performance } = require('node:perf_hooks');

const { createSensorAuthorityGroup } = require('../../lib/server-wiring/sensor-authority-group');
const { createReportExecutionGroup } = require('../../lib/server-wiring/report-execution-group');
const { createSensorsService } = require('../../lib/services/sensors');
const { createTrendWindowResolver } = require('../../lib/trend-window');
const { createReportLatestStore } = require('../../lib/report-latest-store');
const { createDiagnosticRouter } = require('../../routes/diagnostic');
const { createDiagnosticService } = require('../../lib/services/diagnostic');
const { DEFAULT_DECODED_LIMIT } = require('../../lib/report-artifact-codec');

const {
  DEFAULT_TERRARIUM_ID,
  DEFAULT_REFERENCE_ID,
  DEFAULT_CADENCE_MS,
  PROBES,
  REFERENCE_PROBES,
  createAuthorityFixture,
  createAuthorityDatabase
} = require('./report-liveness-v10');

const { listen, reportUrl } = require('./report-liveness-sampler');
const { seedLargePriorCompressedSlot } = require('./report-liveness-prior');

async function createLivenessHarness(options = {}) {
  const backingHistoryDays = options.backingHistoryDays || 30;
  const terrariumId = options.terrariumId || DEFAULT_TERRARIUM_ID;
  const includeReference = options.includeReference === true;
  const referenceId = options.referenceId || DEFAULT_REFERENCE_ID;
  const probes = options.probes || PROBES;
  const referenceProbes = options.referenceProbes || REFERENCE_PROBES;
  const cadenceMs = options.cadenceMs || DEFAULT_CADENCE_MS;
  const asOfMs = options.asOfMs || Date.now();
  const asOf = new Date(asOfMs).toISOString();

  let root = null;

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

  const tracking = {
    forkCount: 0,
    childPids: [],
    exits: [],
    lastWorkerModule: null,
    progressEntries: []
  };

  const trackingFork = (modulePath, args, forkOptions) => {
    const workerStartedAt = performance.now();
    const child = childProcess.fork(modulePath, args, { ...forkOptions, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let diagnostic = '';
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-8192); });
    tracking.forkCount++;
    tracking.childPids.push(child.pid);
    tracking.lastWorkerModule = modulePath;
    options.onTrace?.({ type: 'fork', pid: child.pid, modulePath });
    child.on('message', message => {
      if (message.type === 'memory') options.onTrace?.({ type: 'memory', memory: {
        ...message.memory, workerElapsedMs: Number((performance.now() - workerStartedAt).toFixed(1))
      } });
      if (message.type !== 'progress') return;
      const { stage, pct, cursor_date, completed_units, total_units, unit } = message.entry;
      const checkpoint = { seq: message.seq, observedAt: Date.now(), stage, pct, cursor_date, completed_units, total_units, unit };
      tracking.progressEntries.push(checkpoint);
      options.onTrace?.({ type: 'checkpoint', checkpoint });
    });
    child.once('exit', (code, signal) => {
      tracking.exits.push({ pid: child.pid, code, signal });
      options.onTrace?.({ type: 'exit', pid: child.pid, code, signal, heapExhausted: /heap out of memory|Allocation failed/i.test(diagnostic) });
    });
    return child;
  };

  let v9Fixture = null;
  let server = null;
  let group = null;
  let mainDb = null;
  let reportExecutor = null;
  let releaseHeldLatest = null;

  async function cleanupOwnedResources() {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    }
    if (reportExecutor) {
      if (typeof reportExecutor.stop !== 'function') {
        throw new Error('Report executor stop is unavailable; retaining liveness harness resources.');
      }
      await reportExecutor.stop();
    }
    if (typeof group?.close === 'function') await group.close();
    else if (mainDb?.open) await mainDb.close();

    if (v9Fixture?.tempDir) fs.rmSync(v9Fixture.tempDir, { recursive: true, force: true });
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }

  try {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-v10-liveness-'));
    fs.chmodSync(root, 0o700);

    const notesDir = path.join(root, 'notes');
    fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
    const spoolRoot = path.join(root, 'spool');
    fs.mkdirSync(spoolRoot, { recursive: true, mode: 0o700 });
    const authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const encDir = path.join(notesDir, terrariumId);
    fs.mkdirSync(encDir, { recursive: true, mode: 0o700 });

    v9Fixture = createAuthorityFixture(backingHistoryDays, {
      terrariumId,
      probes,
      includeReference,
      referenceId,
      referenceProbes,
      cadenceMs,
      asOfMs
    });

    const terrariums = [
      { id: terrariumId, name: 'Synthetic Enclosure', role: 'animal', has_sensors: true, has_camera: false }
    ];
    if (includeReference) {
      terrariums.push({ id: referenceId, name: 'Synthetic Reference Room', role: 'reference', has_sensors: true, has_camera: false });
    }
    const registryFile = path.join(root, 'terrariums.json');
    fs.writeFileSync(registryFile, JSON.stringify({ terrariums }, null, 2));

    const paths = {
      terrariumId,
      terrarium: terrariums[0],
      notesDir: encDir,
      observationsDir: path.join(encDir, 'observations'),
      baselineJsonFile: path.join(encDir, 'enclosure_baseline.json')
    };
    fs.mkdirSync(paths.observationsDir, { recursive: true, mode: 0o700 });

    const baselineSchedules = {
      main_lights: [{ id: 'day-cycle', label: 'Day cycle', start_time: '08:00', end_time: '20:00', action: 'ON' }]
    };
    if (options.denseBaseline === true) {
      const fan = Array.from({ length: options.fanCycles || 8 }, (_, i) => {
        const h = Math.floor((i * 24) / (options.fanCycles || 8));
        return {
          id: `fan-${i}`,
          label: `Ventilation Fan ${i}`,
          start_time: `${h < 10 ? '0' + h : h}:00`,
          duration_minutes: 10,
          action: 'ON'
        };
      });
      baselineSchedules.uvb_lights = { bulb: 'Arcadia 6% T5', last_changed_date: '2026-06-01', timer: [{ id: 'uvb-tube', label: 'UVB Tube', start_time: '09:00', end_time: '17:00', action: 'ON' }] };
      baselineSchedules.fogger = [{ id: 'fog-dawn', label: 'Dawn Fog', start_time: '07:00', duration_minutes: 30, action: 'ON' }];
      baselineSchedules.mist_king = [{ id: 'mist-morning', label: 'Morning Mist', start_time: '08:30', duration_minutes: 2, action: 'ON' }];
      baselineSchedules.ventilation = { timer: fan };
    }

    const baseline = {
      environment_targets: {
        temperature_day: { min_c: 22, max_c: 26 },
        temperature_night: { min_c: 19, max_c: 23 },
        humidity_day: { min_pct: 50, max_pct: 75 },
        humidity_night: { min_pct: 55, max_pct: 80 }
      },
      schedules: baselineSchedules,
      resident: { id: 'test-resident', name: 'Test Resident' },
      residents: [{ id: 'test-resident', name: 'Test Resident' }]
    };
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(baseline, null, 2));

    let priorSlotInfo = null;
    if (options.priorSlot === 'small') {
      priorSlotInfo = await seedLargePriorCompressedSlot(notesDir, { id: terrariumId, kind: 'enclosure' }, {
        large: false,
        reportId: 'prior-small-report'
      });
    } else if (options.priorSlot === 'large') {
      priorSlotInfo = await seedLargePriorCompressedSlot(notesDir, { id: terrariumId, kind: 'enclosure' }, {
        large: true,
        reportId: 'prior-annual-dense-report',
        asOfMs
      });
    }

    const trackedDatabase = createAuthorityDatabase(metrics, v9Fixture.dbPath);
    group = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_DIR: v9Fixture.tempDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10'
      },
      notesDir,
      authDir,
      loadRegistry: () => ({ terrariums }),
      getRegistryTerrariums: () => terrariums,
      fs,
      Database: trackedDatabase,
      now: () => asOfMs
    });
    mainDb = group.service.open();
    group.service.assertHistoryReadReady();

    const trendWindowResolver = createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => asOfMs });
    const latestProbes = Object.fromEntries(probes.map(probe => [probe.label, {
      temp_c: 24.2, humidity_pct: 61.5
    }]));
    if (includeReference) {
      referenceProbes.forEach(probe => {
        latestProbes[probe.label] = { temp_c: 21.0, humidity_pct: 50.0 };
      });
    }

    const sensorsService = createSensorsService({
      fs,
      path,
      notesDir,
      terrariumIdPattern: /^[A-Za-z0-9][A-Za-z0-9_-]*$/,
      piClient: {
        getJson: async () => ({ timestamp: asOf, probes: latestProbes }),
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
      trendWindowResolver,
      historyResultLimits: { mode: 'bounded-report', maxProjectedBytes: DEFAULT_DECODED_LIMIT }
    });

    const store = createReportLatestStore({ fs, path, notesDir });

    if (options.useRealExecutor !== false) {
      reportExecutor = createReportExecutionGroup({
        fs,
        path,
        crypto,
        notesDir,
        spoolRoot,
        registryFile,
        sensorHistorySource: 'server',
        dbPath: v9Fixture.dbPath,
        referenceZoneId: includeReference ? referenceId : null,
        dateFactory: () => new Date(asOfMs),
        fork: trackingFork,
        heapMb: options.heapMb
      });
    }

    const service = createDiagnosticService({
      fs,
      path,
      notesDir,
      sensorsService,
      reportLatestStore: store,
      dateFactory: () => new Date(asOfMs),
      isReferenceZone: terrarium => terrarium?.role === 'reference',
      getRegistryTerrariums: () => terrariums,
      loadRegistry: () => ({ terrariums }),
      getSensorTerrariumParam: terrarium => terrarium.id,
      referenceZoneId: includeReference ? referenceId : null,
      logger: { error: () => {}, info: () => {}, warn: () => {} },
      formatScheduleEntry: entry => entry.time || '',
      formatChangeValue: entry => entry.action || '',
      cameraLocationLabel: () => 'Unavailable',
      renderResidentCareOverridesMarkdown: () => '',
      renderUntrustedCareSheetMarkdown: () => '',
      activeCareProfiles: () => [],
      careProfileLabel: profile => profile.name || 'Care profile',
      careSheetHeadingSubject: () => 'Resident',
      markdownHeadingText: value => String(value || ''),
      normalizeBaselineResidents: value => value,
      resolveRegisteredReportScope: id => {
        if (id === terrariumId) return { id, kind: 'enclosure' };
        if (includeReference && id === referenceId) return { id, kind: 'reference' };
        return null;
      },
      reportExecutor
    });

    const app = express();
    if (options.serveStatic === true) {
      app.use(express.static(path.resolve(__dirname, '../../public')));
      app.get('/api/auth/status', (_req, res) => res.json({ enabled: false, authenticated: true, configured: false, role: 'owner' }));
      app.get('/api/demo/status', (_req, res) => res.json({ provisioned: false, terrariumId }));
      app.get('/api/terrariums', (_req, res) => res.json({ scope: 'real', default_terrarium: terrariumId, terrariums }));
      app.get('/api/config', (_req, res) => res.json({ temperatureUnit: 'c' }));
      app.get('/api/onboarding-checklist', (_req, res) => res.json({ summary: { status: 'complete' }, items: [] }));
      app.get('/api/overview', (_req, res) => res.json({
        scope: 'installation',
        checked_at: new Date(asOfMs).toISOString(),
        timezone: 'Etc/UTC',
        items: terrariums.map(terrarium => ({
          terrarium,
          sensors: { status: 'available', probes: [] },
          camera: { status: 'not_configured' },
          targets: { status: 'empty' }
        })),
        next_cursor: null
      }));
    }

    if (options.holdLatestStream === true) {
      app.use('/api/reports/latest', async (_req, _res, next) => {
        if (releaseHeldLatest) {
          await new Promise(resolve => { releaseHeldLatest = resolve; });
        }
        next();
      });
    }

    app.use((req, _res, next) => {
      req.tPaths = paths;
      next();
    });
    app.use(createDiagnosticRouter({ service, routes: ['reports', 'progress'] }));
    server = http.createServer(app);
    const baseURL = await listen(server);

    if (options.warmup === true) {
      // Read-only hydration of metadata cache; NEVER overwrites prior saved report
      const warmRes = await fetch(reportUrl(baseURL, '/api/reports/latest', terrariumId));
      await warmRes.json();
    }

    return {
      root,
      notesDir,
      v9Fixture,
      server,
      baseURL,
      group,
      mainDb,
      sensorsService,
      store,
      service,
      reportExecutor,
      paths,
      metrics,
      tracking,
      priorSlotInfo,
      asOf,
      asOfMs,
      rowsSeeded: v9Fixture.eventCount,
      terrariumId,
      referenceId,
      releaseHeldLatest() {
        if (typeof releaseHeldLatest === 'function') {
          releaseHeldLatest();
          releaseHeldLatest = null;
        }
      },
      cleanup: cleanupOwnedResources
    };
  } catch (err) {
    try {
      await cleanupOwnedResources();
    } catch (cleanupError) {
      throw new AggregateError([err, cleanupError], 'Liveness harness setup and teardown failed.', { cause: err });
    }
    throw err;
  }
}

module.exports = {
  createLivenessHarness
};
