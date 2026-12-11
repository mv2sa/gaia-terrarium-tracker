'use strict';

const nodeFs = require('fs');
const nodePath = require('path');
const nodeCrypto = require('crypto');
const { validateReport, validateLatestRecord } = require('../report-response-validation');
const { encodeReportJsonBytes, DEFAULT_DECODED_LIMIT, DEFAULT_ENCODED_LIMIT } = require('../report-artifact-codec');
const { writeSpoolFileWithHash } = require('./spool');
const { createSensorHistoryReadSession } = require('../sensor-history-read-session');
const { createReportLatestStore } = require('../report-latest-store');
const { createPiClient } = require('../pi-fetch');
const { createTrendWindowResolver } = require('../trend-window');
const { getHeapStatistics } = require('v8');
const { createReportFailureTracker } = require('../report-failure-diagnostic');
const { buildReportProjection, withWeeklyNotes } = require('../keeper-ai/report-projection');
const { serializeCompactProjection, PROJECTION_FILE_NAME } = require('../report-latest-projection');

const { compileWeeklyReport, validateWeeklyEvidence } = require('../weekly-report-comparison');
const { weeklyRevision } = require('../weekly-report-periods');

const TERRARIUM_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

function assertSpoolCapacity(fs, spoolDir) {
  const space = fs.statfsSync(spoolDir);
  // Database snapshots have installation-dependent size. Bound them by actual
  // free disk, reserving room for both unchanged maximum-size output artifacts.
  if (space.type === 0x01021994 || space.type === 0x858458f6 ||
      space.bavail * space.bsize < DEFAULT_DECODED_LIMIT + DEFAULT_ENCODED_LIMIT) {
    throw Object.assign(new Error('Report disk staging capacity is unavailable.'), { code: 'REPORT_SAVE_TOO_LARGE' });
  }
}

function createSafePiAdapter({ baseUrl, fetchImpl, timeoutMs = 15000, runtimeLifecycle }) {
  if (!baseUrl || typeof baseUrl !== 'string') return null;
  const rawClient = createPiClient({ baseUrl, fetchImpl, timeoutMs, runtimeLifecycle });
  return {
    async getJson(url, options = {}) {
      const normalized = String(url || '');
      const pathOnly = normalized.split('?')[0];
      if (pathOnly !== '/api/sensors/latest' && pathOnly !== '/api/sensors/history') {
        throw Object.assign(new Error(`Forbidden Pi access to: ${pathOnly}`), { code: 'PI_PATH_FORBIDDEN' });
      }
      return rawClient.getJson(url, options);
    },
    postJson() {
      throw Object.assign(new Error('Pi mutations forbidden in report worker'), { code: 'PI_MUTATION_FORBIDDEN' });
    }
  };
}

class ProgressForwardingMap extends Map {
  constructor(onProgress) {
    super();
    this.onProgress = onProgress;
  }
  set(key, entry) {
    super.set(key, entry);
    if (typeof this.onProgress === 'function' && entry) {
      try {
        this.onProgress(entry);
      } catch (_) {}
    }
    return this;
  }
}

function buildServerSensorsService({ ports, session, getSensorTerrariumParam, logicalSeriesResolver,
  trendWindowResolver, safePiClient, fs, path, capabilities }) {
  return ports.createSensorsService({
    canonicalPageReader: session.listEvents, getSensorTerrariumParam, logicalSeriesResolver,
    trendWindowResolver, terrariumIdPattern: TERRARIUM_ID_PATTERN,
    historyResultLimits: { mode: 'bounded-report', maxProjectedBytes: DEFAULT_DECODED_LIMIT },
    selectedSource: 'server', piClient: safePiClient, fs, path, notesDir: capabilities.notesDir
  });
}

function isRestoredHistoryRequested(capabilities) {
  return capabilities?.sensorHistorySource === 'restored' ||
    capabilities?.restoredHistoryDbPath !== undefined || capabilities?.backupCutoff !== undefined;
}

function assertRestoredHistoryConfig(capabilities, ports) {
  if (capabilities.sensorHistorySource !== 'restored' ||
      typeof capabilities.restoredHistoryDbPath !== 'string' || !capabilities.restoredHistoryDbPath.trim() ||
      typeof capabilities.backupCutoff !== 'string' || !capabilities.backupCutoff.trim() ||
      Boolean(capabilities.dbPath) || Boolean(capabilities.piBaseUrl) ||
      typeof ports.createBackupHistoryReader !== 'function') {
    throw Object.assign(new Error('Restored report history configuration is invalid.'), { code: 'REPORT_GENERATION_FAILED' });
  }
}

async function acquireSensorHistorySource({
  capabilities,
  getSensorTerrariumParam,
  loadRegistry,
  ports,
  spoolDir,
  scope,
  reportId,
  activeReportProgress,
  safePiClient,
  trendWindowResolver,
  fs,
  path,
  failure
}) {
  let sensorsService = ports.sensorsService;
  let logicalSeriesResolver = ports.logicalSeriesResolver;
  let sessionToClose = null;
  let snapshotToClose = null;

  try {
    if (isRestoredHistoryRequested(capabilities)) {
      assertRestoredHistoryConfig(capabilities, ports);
      failure.mark('native_sqlite');
      const Database = ports.Database || require('better-sqlite3');
      failure.mark('read_session');
      const registry = typeof loadRegistry === 'function' ? loadRegistry({ strict: true }) : null;
      sessionToClose = ports.createBackupHistoryReader({
        dbPath: capabilities.restoredHistoryDbPath, registry, backupCutoff: capabilities.backupCutoff, Database, fs
      });
      logicalSeriesResolver = sessionToClose.logicalSeriesResolver;
      if (ports.createSensorsService) {
        failure.mark('sensor_service');
        sensorsService = buildServerSensorsService({ ports, session: sessionToClose, getSensorTerrariumParam,
          logicalSeriesResolver, trendWindowResolver, safePiClient: null, fs, path, capabilities });
      }
    } else if (!sensorsService && capabilities?.sensorHistorySource === 'server' && capabilities.dbPath && ports.openSensorAuthorityStoreSnapshotReadOnlyV10) {
      failure.mark('disk_capacity');
      assertSpoolCapacity(fs, spoolDir);
      failure.mark('native_sqlite');
      const Database = ports.Database || require('better-sqlite3');
      failure.mark('snapshot_preparation');
      snapshotToClose = await ports.openSensorAuthorityStoreSnapshotReadOnlyV10({
        dbPath: capabilities.dbPath,
        Database,
        fs,
        snapshotParent: spoolDir,
        notesDir: capabilities.notesDir,
        authDir: capabilities.authDir || path.join(capabilities.notesDir, 'auth'),
        mediaDir: capabilities.mediaDir || path.join(capabilities.notesDir, 'media'),
        backupProgress: ({ totalPages, remainingPages }) => {
          failure.mark('disk_capacity');
          assertSpoolCapacity(fs, spoolDir);
          failure.mark('snapshot_preparation');
          if (reportId && totalPages > 0) {
            const completed = totalPages - remainingPages;
            activeReportProgress.set(`${scope.id}:${reportId}`, {
              stage: 'acquisition', step: 1, total_steps: 3,
              action: 'Preparing report…', cursor_date: null,
              pct: Math.min(1, Math.floor(2 * completed / totalPages)),
              completed_units: completed, total_units: totalPages, unit: 'snapshot_pages'
            });
          }
          return 256;
        }
      });
      if (snapshotToClose) {
        const allowedIds = capabilities.registeredTerrariumIds || [scope.id, capabilities.referenceZoneId].filter(Boolean);
        const openReadSession = ports.createSensorHistoryReadSession || createSensorHistoryReadSession;
        failure.mark('read_session');
        sessionToClose = openReadSession({
          database: snapshotToClose,
          terrariumIds: allowedIds,
          validateTerrarium: (id) => allowedIds.includes(id),
          ownsDatabase: true
        });
        logicalSeriesResolver = sessionToClose.logicalSeriesResolver;
        if (ports.createSensorsService) {
          failure.mark('sensor_service');
          sensorsService = buildServerSensorsService({ ports, session: sessionToClose, getSensorTerrariumParam,
            logicalSeriesResolver, trendWindowResolver, safePiClient, fs, path, capabilities });
        }
      }
    } else if (!sensorsService && capabilities?.sensorHistorySource === 'pi') {
      if (ports.createSensorsService) {
        failure.mark('sensor_service');
        sensorsService = ports.createSensorsService({
          piClient: safePiClient,
          getSensorTerrariumParam,
          selectedSource: 'pi',
          trendWindowResolver,
          terrariumIdPattern: TERRARIUM_ID_PATTERN,
          fs,
          path,
          notesDir: capabilities?.notesDir
        });
      }
    }

    return { sensorsService, logicalSeriesResolver, sessionToClose, snapshotToClose };
  } catch (err) {
    if (sessionToClose) {
      try { sessionToClose.close(); } catch (_) {}
    } else if (snapshotToClose && typeof snapshotToClose.close === 'function') {
      try { snapshotToClose.close(); } catch (_) {}
    }
    throw err;
  }
}

async function compileReportContent({
  job,
  ports,
  capabilities,
  scope,
  reportId,
  query,
  tPaths,
  computeDeps,
  activeReportProgress,
  sensorsService,
  safePiClient,
  logicalSeriesResolver,
  fs,
  path,
  memory,
  failure
}) {
  if (typeof ports.createDiagnosticService !== 'function') {
    throw Object.assign(new Error('createDiagnosticService compiler factory is required in compute'), { code: 'REPORT_GENERATION_FAILED' });
  }

  failure.mark('compiler_construction');
  const compiler = ports.createDiagnosticService({
    fs,
    path,
    notesDir: capabilities?.notesDir,
    timelapseDir: capabilities?.timelapseDir,
    timelapseHostDir: capabilities?.timelapseHostDir || '',
    publicDir: capabilities?.publicDir,
    registryFile: capabilities?.registryFile,
    referenceZoneId: capabilities?.referenceZoneId,
    env: capabilities?.env || {},
    activeReportProgress,
    sensorsService,
    piClient: safePiClient,
    logicalSeriesResolver,
    ...computeDeps,
    dateFactory: () => new Date(job.asOfMs ?? Date.now()),
    ...ports.compilerDeps,
    onReportFailure: failure.accept
  });

  const normalizedQuery = { ...query };
  if (reportId !== null && reportId !== undefined) {
    normalizedQuery.reportId = reportId;
    delete normalizedQuery.report_id;
  }

  failure.mark('compiler_call');
  let generated;
  if (job.command === 'weekly') {
    const { saturday, kind } = weeklyRevision(reportId);
    if (kind !== scope.kind) throw Object.assign(new Error('Invalid weekly scope.'), { code: 'REPORT_SCOPE_UNAVAILABLE' });
    generated = await compileWeeklyReport({ saturday, scope, timezone: capabilities.installationTimezone, compile: range => compiler.buildReport(tPaths, range) });
    validateWeeklyEvidence(generated.body, saturday);
  } else {
    generated = job.command === 'context' ? await compiler.contextDump(tPaths, normalizedQuery)
      : await compiler.buildReport(tPaths, normalizedQuery, true);
  }
  memory('compiled');
  if (generated?.status && generated?.body?.code) {
    throw Object.assign(new Error(generated.body.error || 'Failed to compile report.'), {
      code: generated.body.code,
      status: generated.status
    });
  }
  if (!generated || !generated.body) {
    throw Object.assign(new Error('Failed to compile report.'), { code: 'REPORT_GENERATION_FAILED' });
  }

  return generated;
}

function spoolGeneratedArtifacts({
  job,
  compilation,
  scope,
  reportId,
  spoolDir,
  ports,
  fs,
  path,
  crypto,
  memory,
  failure
}) {
  let generated = compilation.generated;
  compilation.generated = null;
  if (job.command === 'context') {
    failure.mark('serialization');
    const bytes = Buffer.from(JSON.stringify(generated.body));
    failure.mark('spool_write');
    const wireFile = writeSpoolFileWithHash({
      jobDir: spoolDir, fileName: 'wire.json', buffer: bytes, fs, path, cryptoImpl: crypto
    });
    return {
      scopeId: scope.id, reportId, status: 'built', resultStatus: 200,
      wire: { name: wireFile.name, size: wireFile.size, sha256: wireFile.sha256 }
    };
  }

  let report;
  failure.mark('response_validation');
  try {
    report = validateReport(generated.body, scope);
  } catch (valErr) {
    throw Object.assign(new Error('Failed to validate report.'), { code: 'REPORT_VALIDATION_FAILED', cause: valErr });
  }

  const now = job.command === 'weekly' ? weeklyRevision(reportId).saved_at : (ports.dateFactory ? ports.dateFactory() : new Date()).toISOString();
  const envelope = {
    contract_version: 'keeper-report-latest-v1',
    scope: { id: scope.id, kind: scope.kind },
    status: 'saved',
    saved_at: now,
    report
  };
  if (reportId !== null && reportId !== undefined) {
    envelope.report_id = reportId;
  }

  let record = validateLatestRecord(envelope, scope);
  memory('validated');
  failure.mark('serialization');
  const wireBytes = Buffer.from(JSON.stringify(job.command === 'build' ? report : record), 'utf8');
  generated = null;
  report = null;
  envelope.report = null;
  record = null;
  memory('serialized');
  failure.mark('compression');
  const artifactBytes = job.command === 'build' ? null : encodeReportJsonBytes(wireBytes);
  memory('compressed');
  failure.mark('spool_write');
  const artifactFile = artifactBytes && writeSpoolFileWithHash({
    jobDir: spoolDir,
    fileName: 'artifact.bin',
    buffer: artifactBytes,
    fs,
    path,
    cryptoImpl: crypto
  });

  const wireFile = writeSpoolFileWithHash({
    jobDir: spoolDir,
    fileName: 'wire.json',
    buffer: wireBytes,
    fs,
    path,
    cryptoImpl: crypto
  });

  return {
    scopeId: scope.id,
    reportId: reportId || null,
    status: 'saved',
    resultStatus: 200,
    savedAt: now,
    codecHeader: 'KEEPER_REPORT_ARTIFACT_V1',
    ...(artifactFile ? { artifact: { name: artifactFile.name, size: artifactFile.size, sha256: artifactFile.sha256 } } : {}),
    wire: { name: wireFile.name, size: wireFile.size, sha256: wireFile.sha256 }
  };
}

async function executeReportGeneration(job, ports = {}) {
  const { scope, reportId, query, spoolDir, capabilities } = job;
  const fs = ports.fs || nodeFs;
  const path = ports.path || nodePath;
  const crypto = ports.crypto || nodeCrypto;
  const onProgress = ports.onProgress;
  const failure = createReportFailureTracker({ notify: ports.onFailureDiagnostic });
  failure.mark('scope_validation');
  const memory = stage => {
    ports.onMemory?.({ stage, ...process.memoryUsage(), heapLimit: getHeapStatistics().heap_size_limit });
  };

  let sessionToClose = null;

  try {
    if (!scope || typeof scope.id !== 'string' || !['enclosure', 'reference'].includes(scope.kind)) {
      throw Object.assign(new Error('Invalid scope in compute job'), { code: 'REPORT_SCOPE_REQUIRED' });
    }
    memory('started');
    let lastStage;
    const activeReportProgress = new ProgressForwardingMap(entry => {
      if (entry.stage !== lastStage) { lastStage = entry.stage; memory(lastStage); }
      onProgress?.(entry);
    });

    const safePiClient = isRestoredHistoryRequested(capabilities) ? null : createSafePiAdapter({
      baseUrl: capabilities?.piBaseUrl,
      fetchImpl: ports.fetch,
      timeoutMs: 15000
    });

    const trendWindowResolver = createTrendWindowResolver({
      timezone: capabilities?.installationTimezone || 'Etc/UTC',
      now: () => job.asOfMs ?? Date.now()
    });

    failure.mark('dependency_construction');
    const computeDeps = ports.buildReadonlyComputeDeps
      ? ports.buildReadonlyComputeDeps({ fs, path, ...capabilities })
      : {};
    failure.mark('source_preparation');
    const historySource = await acquireSensorHistorySource({
      capabilities,
      getSensorTerrariumParam: computeDeps.getSensorTerrariumParam,
      loadRegistry: computeDeps.loadRegistry,
      ports,
      spoolDir,
      scope,
      reportId,
      activeReportProgress,
      safePiClient,
      trendWindowResolver,
      fs,
      path,
      failure
    });
    sessionToClose = historySource.sessionToClose;

    if (computeDeps.loadRegistry) {
      failure.mark('registry_resolution');
      const registered = computeDeps.getRegistryTerrariums(computeDeps.loadRegistry({ strict: true }))
        .some(terrarium => terrarium.id === scope.id);
      if (!registered) throw Object.assign(new Error('Report scope is unavailable.'), { code: 'REPORT_SCOPE_UNAVAILABLE' });
    }
    failure.mark('registry_resolution');
    const tPaths = ports.tPaths || computeDeps.getTerrariumPaths?.(scope.id) || {
      terrariumId: scope.id,
      terrarium: { id: scope.id, name: scope.name || 'Active Enclosure', has_sensors: true },
      notesDir: path.join(capabilities?.notesDir || '', scope.id),
      baselineJsonFile: path.join(capabilities?.notesDir || '', scope.id, 'enclosure_baseline.json'),
      baselineFile: path.join(capabilities?.notesDir || '', scope.id, 'enclosure_baseline.txt'),
      residentsDir: path.join(capabilities?.notesDir || '', scope.id, 'residents'),
      configFile: path.join(capabilities?.notesDir || '', scope.id, 'config.json'),
      sensorsDir: path.join(capabilities?.notesDir || '', scope.id, 'sensors')
    };

    const compilation = { generated: await compileReportContent({
      job,
      ports,
      capabilities,
      scope,
      reportId,
      query,
      tPaths,
      computeDeps,
      activeReportProgress,
      sensorsService: historySource.sensorsService,
      safePiClient,
      logicalSeriesResolver: historySource.logicalSeriesResolver,
      fs,
      path,
      memory,
      failure
    }) };

    return spoolGeneratedArtifacts({
      job,
      compilation,
      scope,
      reportId,
      spoolDir,
      ports,
      fs,
      path,
      crypto,
      memory,
      failure
    });
  } catch (error) {
    failure.capture(error);
    throw error;
  } finally {
    if (sessionToClose) {
      try { sessionToClose.close(); } catch (_) {}
    }
  }
}

async function executeReportDecode(job, ports = {}) {
  const { scope, spoolDir, capabilities } = job;
  const fs = ports.fs || nodeFs;
  const path = ports.path || nodePath;
  const crypto = ports.crypto || nodeCrypto;

  const reportLatestStore = createReportLatestStore({
    fs,
    path,
    notesDir: capabilities.notesDir
  });

  const record = reportLatestStore.read(scope, job.revision);
  if (record.status === 'absent') {
    const wireBytes = Buffer.from(JSON.stringify(record), 'utf8');
    const wireFile = writeSpoolFileWithHash({
      jobDir: spoolDir,
      fileName: 'wire.json',
      buffer: wireBytes,
      fs,
      path,
      cryptoImpl: crypto
    });
    return {
      scopeId: scope.id,
      reportId: null,
      status: 'absent',
      resultStatus: 200,
      savedAt: null,
      wire: { name: wireFile.name, size: wireFile.size, sha256: wireFile.sha256 }
    };
  }

  const wireBytes = Buffer.from(JSON.stringify(record), 'utf8');
  const wireFile = writeSpoolFileWithHash({
    jobDir: spoolDir,
    fileName: 'wire.json',
    buffer: wireBytes,
    fs,
    path,
    cryptoImpl: crypto
  });

  return {
    scopeId: scope.id,
    reportId: record.report_id || null,
    status: record.status,
    resultStatus: 200,
    savedAt: record.saved_at,
    wire: { name: wireFile.name, size: wireFile.size, sha256: wireFile.sha256 }
  };
}

async function executeInspectMetadata(job, ports = {}) {
  const { scope, capabilities } = job;
  const fs = ports.fs || nodeFs;
  const path = ports.path || nodePath;

  const reportLatestStore = createReportLatestStore({
    fs,
    path,
    notesDir: capabilities.notesDir
  });

  const record = reportLatestStore.read(scope);
  return {
    scopeId: scope.id,
    reportId: record.report_id || null,
    status: record.status,
    savedAt: record.saved_at
  };
}

async function executeProjectLatestReport(job, ports = {}) {
  const { scope, spoolDir, capabilities, includeNotes, model } = job;
  if (typeof includeNotes !== 'boolean' || !model || typeof model.id !== 'string' || typeof model.name !== 'string') {
    throw Object.assign(new Error('Invalid projection request.'), { code: 'REPORT_GENERATION_FAILED' });
  }
  const fs = ports.fs || nodeFs;
  const path = ports.path || nodePath;
  const crypto = ports.crypto || nodeCrypto;
  const reportLatestStore = createReportLatestStore({ fs, path, notesDir: capabilities.notesDir });
  const revision = job.revision === undefined ? undefined : weeklyRevision(job.revision);
  if (revision && revision.kind !== scope.kind) throw Object.assign(new Error('Invalid weekly scope.'), { code: 'REPORT_SCOPE_UNAVAILABLE' });
  const record = reportLatestStore.read(scope, revision?.id);
  if (record.status === 'absent') {
    return { scopeId: scope.id, reportId: null, status: 'absent', resultStatus: 200, savedAt: null };
  }
  const report = revision && includeNotes ? withWeeklyNotes({ report: record.report, scope, fs, path, notesDir: capabilities.notesDir }) : record.report;
  const projection = buildReportProjection({ report, savedAt: record.saved_at, includeNotes, model, crypto });
  const bytes = serializeCompactProjection(projection);
  const file = writeSpoolFileWithHash({
    jobDir: spoolDir, fileName: PROJECTION_FILE_NAME, buffer: bytes, fs, path, cryptoImpl: crypto
  });
  return {
    scopeId: scope.id,
    reportId: record.report_id || null,
    status: 'saved',
    resultStatus: 200,
    savedAt: record.saved_at,
    projection: { name: file.name, size: file.size, sha256: file.sha256 }
  };
}

module.exports = {
  createSafePiAdapter,
  ProgressForwardingMap,
  executeReportGeneration,
  executeReportDecode,
  executeInspectMetadata,
  executeProjectLatestReport
};
