'use strict';

const path = require('path');
const { createBackupHistoryReader, utcInstant } = require('../sensor-backup-history');
const { readCompletedRestoreJob: defaultReadCompletedRestoreJob } = require('../backup-recovery/completed-job');
const { resolveSensorAuthorityConfig } = require('../sensor-authority-config');

const REQUIRED_PATHS = Object.freeze([
  'notesDir',
  'profileDir',
  'timelapseDir',
  'authorityDir',
  'installationStateDir',
  'historyDbPath'
]);

function restoredError(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function parseStrictBoolean(val, name) {
  if (val === undefined || val === null || val === '') return false;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') {
    if (val === 1) return true;
    if (val === 0) return false;
    throw restoredError('RESTORED_CONFIG_INVALID', `Invalid boolean flag for ${name}: ${val}`);
  }
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === '1' || s === 'true' || s === 'enabled') return true;
    if (s === '0' || s === 'false' || s === 'disabled') return false;
    throw restoredError('RESTORED_CONFIG_INVALID', `Invalid boolean flag for ${name}: ${val}`);
  }
  throw restoredError('RESTORED_CONFIG_INVALID', `Invalid boolean flag for ${name}`);
}

function createInertPiClient() {
  const offlineError = action => {
    const err = new Error(`${action} is unavailable in restored installation.`);
    err.name = 'PiFetchError';
    err.code = 'PI_CONNECT_FAILED';
    err.status = null;
    return err;
  };
  return Object.freeze({
    baseUrl: '',
    url: () => '',
    getJson: async () => { throw offlineError('Pi live query'); },
    postJson: async () => { throw offlineError('Pi actuation'); },
    putJson: async () => { throw offlineError('Pi actuation'); },
    requestJson: async () => { throw offlineError('Pi request'); }
  });
}

function createRestoredInstallationGate() {
  return function restoredInstallationGate(req, res, next) {
    const method = String(req.method || '').toUpperCase();
    const rawPath = typeof req.path === 'string' ? req.path : '';
    const normPath = rawPath.toLowerCase().replace(/\/+$/, '') || '/';

    // 1. Machine router planes fail before body/auth reads
    if (
      normPath === '/api/node' ||
      normPath.startsWith('/api/node/') ||
      normPath === '/api/sensor-authority' ||
      normPath.startsWith('/api/sensor-authority/') ||
      normPath === '/api/sensors/authority' ||
      normPath.startsWith('/api/sensors/authority/') ||
      normPath === '/api/sensors/ingest' ||
      normPath.startsWith('/api/sensors/ingest/') ||
      normPath === '/api/sensors/proof' ||
      normPath.startsWith('/api/sensors/proof/')
    ) {
      res.set('Cache-Control', 'no-store');
      return res.status(503).json({
        code: 'RESTORED_MACHINE_UNAVAILABLE',
        error: 'Machine authority is unavailable in restored installation.'
      });
    }

    // 2. Live camera and hardware control endpoints
    if (
      normPath === '/api/camera/live' ||
      normPath.startsWith('/api/camera/live/') ||
      normPath === '/api/cameras' ||
      normPath.startsWith('/api/cameras/') ||
      normPath === '/api/live-monitor-mode' ||
      normPath.startsWith('/api/live-monitor-mode/')
    ) {
      res.set('Cache-Control', 'no-store');
      return res.status(503).json({
        code: 'RESTORED_HARDWARE_UNAVAILABLE',
        error: 'Live camera and hardware controls are unavailable in restored installation.'
      });
    }

    // 3. Dangerous generation side effects
    if (
      (method === 'POST' && (normPath === '/api/reports' || normPath.startsWith('/api/reports/'))) ||
      normPath === '/api/reports/generate' ||
      normPath === '/api/keeper-ai' ||
      normPath.startsWith('/api/keeper-ai/')
    ) {
      res.set('Cache-Control', 'no-store');
      return res.status(403).json({
        code: 'RESTORED_INSTALLATION_READ_ONLY',
        error: 'Report generation and AI are unavailable in restored installation.'
      });
    }

    // 4. Safe read methods (GET, HEAD)
    if (method === 'GET' || method === 'HEAD') {
      res.set('X-Gaia-Restored-Mode', 'read-only');
      return next();
    }

    // 5. Auth and session flows through real LocalAuth
    if (
      normPath === '/api/auth' ||
      normPath.startsWith('/api/auth/') ||
      normPath === '/api/auth-v2' ||
      normPath.startsWith('/api/auth-v2/') ||
      normPath === '/api/passkey' ||
      normPath.startsWith('/api/passkey/')
    ) {
      return next();
    }

    // 6. Block all other mutations (POST, PUT, PATCH, DELETE)
    res.set('Cache-Control', 'no-store');
    return res.status(403).json({
      code: 'RESTORED_INSTALLATION_READ_ONLY',
      error: 'Restored installation is read-only.'
    });
  };
}

function createRestoredSensorAuthorityGroup({ reader, closedConfig, registry, fs, authDir }) {
  const registeredIds = new Set(
    Array.isArray(registry?.terrariums) ? registry.terrariums.map(t => t.id) : []
  );
  const validateTerrarium = id => typeof id === 'string' && registeredIds.has(id);

  const service = Object.freeze({
    assertHistoryReadReady() {
      if (!reader || !reader.readiness || !reader.readiness.historicalReadReady) {
        throw Object.assign(new Error('Sensor history not ready.'), { code: 'SENSOR_HISTORY_NOT_READY', status: 503 });
      }
    },
    listEvents: (...args) => reader?.listEvents(...args),
    historyPresence: (...args) => reader?.historyPresence(...args),
    logicalProjectionResolver: reader?.logicalSeriesResolver,
    close: () => reader?.close()
  });

  const domain = Object.freeze({
    listLogicalSeries: input => reader?.listLogicalSeries(input),
    listNodeMaps: () => [],
    activeSigner: () => null,
    checkReplay: () => null,
    request: () => { throw Object.assign(new Error('Sensor assignment mutations unavailable in restored installation.'), { code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', status: 503 }); },
    cancel: () => { throw Object.assign(new Error('Sensor assignment mutations unavailable in restored installation.'), { code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', status: 503 }); },
    renameLogicalSeries: () => { throw Object.assign(new Error('Sensor renaming unavailable in restored installation.'), { code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', status: 503 }); },
    updatePurpose: () => { throw Object.assign(new Error('Sensor purpose update unavailable in restored installation.'), { code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', status: 503 }); },
    assign: () => { throw Object.assign(new Error('Sensor assignment unavailable in restored installation.'), { code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', status: 503 }); },
    reassign: () => { throw Object.assign(new Error('Sensor reassignment unavailable in restored installation.'), { code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', status: 503 }); },
    moveDestination: () => { throw Object.assign(new Error('Sensor move unavailable in restored installation.'), { code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', status: 503 }); }
  });

  return Object.freeze({
    close: () => reader?.close(),
    config: closedConfig,
    service,
    withAssignmentRequest: fn => fn(domain, service),
    withAssignmentReadOnlyRequest: fn => fn(domain),
    withLogicalImportMaintenance: () => {
      throw Object.assign(new Error('Sensor logical import maintenance unavailable in restored installation.'), { code: 'SENSOR_LOGICAL_SERIES_V10_REQUIRED', status: 409 });
    },
    validateTerrarium,
    logicalProjectionResolver: reader?.logicalSeriesResolver,
    assignmentControlsEnabled: false,
    assignmentPublishEnabled: false,
    purposeEditEnabled: false,
    historicalCatalog: true,
    runtimeSchema: 'v7',
    authDir,
    fs
  });
}

function resolveCompletedJobReader(injectedReader) {
  if (typeof injectedReader === 'function') return injectedReader;
  if (injectedReader !== null && injectedReader !== undefined) return null;
  return defaultReadCompletedRestoreJob;
}

function assertRestoredOperationalTrust(env, localAuthEnabled) {
  if (localAuthEnabled === false || parseStrictBoolean(env.LOCAL_AUTH_DISABLED, 'LOCAL_AUTH_DISABLED')) {
    throw restoredError('RESTORED_LOCAL_AUTH_REQUIRED', 'Local Auth must be enabled in restored mode.');
  }
  if (env.LOCAL_AUTH_ENABLED !== undefined && !parseStrictBoolean(env.LOCAL_AUTH_ENABLED, 'LOCAL_AUTH_ENABLED')) {
    throw restoredError('RESTORED_LOCAL_AUTH_REQUIRED', 'Local Auth must be enabled in restored mode.');
  }

  const forbiddenFlags = [
    'SENSOR_AUTHORITY_ENABLED',
    'SENSOR_ASSIGNMENT_CONTROLS_ENABLED',
    'SENSOR_ASSIGNMENT_PUBLISH_ENABLED',
    'SENSOR_PURPOSE_EDIT_ENABLED',
    'LIVE_MONITOR_MODE',
    'SENSOR_RECOVERY_ENABLED',
    'BACKUP_SCHEDULE_ENABLED',
    'BACKUP_DESTINATIONS_ENABLED'
  ];
  for (const flagName of forbiddenFlags) {
    if (parseStrictBoolean(env[flagName], flagName)) {
      throw restoredError('RESTORED_OPERATIONAL_TRUST_REJECTED', `${flagName} must not be enabled in restored mode.`);
    }
  }

  if (env.SMTP_HOST && String(env.SMTP_HOST).trim()) {
    throw restoredError('RESTORED_OPERATIONAL_TRUST_REJECTED', 'SMTP must not be configured in restored mode.');
  }
}

function readValidatedRestoreJob({ env, configuredPaths, fs, Database, readCompletedRestoreJob }) {
  const jobPath = path.resolve(env.GAIA_RESTORED_JOB);
  const readerFn = resolveCompletedJobReader(readCompletedRestoreJob);
  if (!readerFn) {
    throw restoredError('RESTORE_JOB_READER_UNAVAILABLE', 'Completed restore job reader is unavailable.');
  }
  if (!configuredPaths || typeof configuredPaths !== 'object') {
    throw restoredError('RESTORED_CONFIGURED_PATHS_REQUIRED', 'configuredPaths must be an object with all required paths.');
  }
  for (const key of REQUIRED_PATHS) {
    if (typeof configuredPaths[key] !== 'string' || !configuredPaths[key].trim()) {
      throw restoredError('RESTORED_PATHS_MISMATCH', `Missing or empty configured path for ${key}.`);
    }
  }
  if (!env.GAIA_RESTORED_HISTORY_DB || path.resolve(env.GAIA_RESTORED_HISTORY_DB) !== path.resolve(configuredPaths.historyDbPath)) {
    throw restoredError('RESTORED_HISTORY_DB_REQUIRED', 'GAIA_RESTORED_HISTORY_DB must name the configured restored DLA file.');
  }

  const job = readerFn({ jobPath, configuredPaths, fs, Database });
  if (!job || typeof job !== 'object' || Array.isArray(job) || job.status !== 'applied' ||
      typeof job.id !== 'string' || !job.id || typeof job.sha256 !== 'string' || !job.sha256) {
    throw restoredError('RESTORED_JOB_INVALID', 'Completed restore job reader did not return a validated applied job.');
  }
  const recovery = job.manualRecovery;
  const point = recovery?.point;
  if (!recovery || !point || typeof recovery.paths !== 'object' || !point.compatibility ||
      point.compatibility.strategy !== 'B' || point.compatibility.appDataFormatVersion !== 2 ||
      !utcInstant(point.sourceCutoff)) {
    throw restoredError('RESTORED_JOB_INVALID', 'Completed restore job is missing the required manual recovery checkpoint.');
  }
  for (const key of REQUIRED_PATHS) {
    const recorded = recovery.paths[key];
    if (typeof recorded !== 'string' || !recorded.trim() || path.resolve(configuredPaths[key]) !== path.resolve(recorded)) {
      throw restoredError('RESTORED_PATHS_MISMATCH', `Configured path for ${key} does not match the completed restore job.`);
    }
  }
  return { job, point, historyDbPath: configuredPaths.historyDbPath };
}

function loadRestoredRegistry({ configuredPaths, fs, registryLoader, registryService }) {
  if (typeof registryLoader === 'function') return registryLoader();
  if (registryService && typeof registryService.loadRegistry === 'function') {
    return registryService.loadRegistry({ strict: true });
  }
  const regFile = path.join(configuredPaths.notesDir, 'terrariums.json');
  return fs.existsSync(regFile) ? JSON.parse(fs.readFileSync(regFile, 'utf8')) : null;
}

function resolveRestoredInstallationContext({
  env = process.env,
  configuredPaths = null,
  fs,
  Database,
  runtimeLifecycle = null,
  registryLoader = null,
  registryService = null,
  readCompletedRestoreJob = null,
  createHistoryReader = null,
  localAuthEnabled
} = {}) {
  if (!env || !env.GAIA_RESTORED_JOB) {
    return null;
  }
  assertRestoredOperationalTrust(env, localAuthEnabled);
  const { job, point, historyDbPath } = readValidatedRestoreJob({
    env, configuredPaths, fs, Database, readCompletedRestoreJob
  });
  const registry = loadRestoredRegistry({ configuredPaths, fs, registryLoader, registryService });

  let reader = null;
  try {
    const readerFactory = createHistoryReader || createBackupHistoryReader;
    reader = readerFactory({
      dbPath: historyDbPath,
      registry,
      backupCutoff: point.sourceCutoff,
      Database,
      fs
    });
    if (!reader || typeof reader.close !== 'function' || !reader.readiness?.historicalReadReady) {
      throw restoredError('RESTORED_HISTORY_READER_INVALID', 'Historical sensor reader did not report historical readiness.');
    }

    const inertPi = createInertPiClient();
    const closedConfig = resolveSensorAuthorityConfig({
      env: { SENSOR_AUTHORITY_ENABLED: '0', SENSOR_AUTHORITY_DIR: configuredPaths.authorityDir },
      notesDir: configuredPaths.notesDir,
      fs
    });

    const sensorAuthorityGroup = createRestoredSensorAuthorityGroup({
      reader,
      closedConfig,
      registry,
      fs,
      authDir: path.join(configuredPaths.notesDir, 'auth')
    });

    const restoredGate = createRestoredInstallationGate();

    const sanitizedEnv = {
      ...env,
      SENTRY_DSN: '',
      SENTRY_BROWSER_DSN: '',
      SENTRY_BROWSER_ENABLED: '0',
      PI_API_URL: '',
      SMTP_HOST: '',
      SMTP_PORT: '',
      SMTP_USER: '',
      SMTP_PASSWORD: '',
      SMTP_FROM: '',
      SENSOR_AUTHORITY_ENABLED: '0',
      SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '0',
      SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '0',
      SENSOR_PURPOSE_EDIT_ENABLED: '0',
      LIVE_MONITOR_MODE: '0',
      SENSOR_RECOVERY_ENABLED: '0',
      BACKUP_SCHEDULE_ENABLED: '0',
      BACKUP_SCHEDULE_JSON: '',
      BACKUP_SCHEDULE_STATE_DIR: '',
      BACKUP_DESTINATIONS_ENABLED: '0',
      BACKUP_DESTINATIONS_JSON: '',
      OPENAI_API_KEY: '',
      ANTHROPIC_API_KEY: '',
      KEEPER_AI_ENABLED: '0'
    };

    if (runtimeLifecycle && typeof runtimeLifecycle.registerResource === 'function') {
      runtimeLifecycle.registerResource('historical-sensor-reader', () => reader.close());
    }

    return Object.freeze({
      enabled: true,
      job,
      reader,
      status: reader.readiness,
      readiness: reader.readiness,
      inertPi,
      closedConfig,
      sensorAuthorityGroup,
      restoredGate,
      sanitizedEnv,
      bindHost: '127.0.0.1'
    });
  } catch (err) {
    if (reader && typeof reader.close === 'function') {
      try { reader.close(); }
      catch (cleanupError) { throw new AggregateError([err, cleanupError], 'Historical startup and reader cleanup both failed', { cause: err }); }
    }
    throw err;
  }
}

module.exports = {
  parseStrictBoolean,
  resolveRestoredInstallationContext,
  createInertPiClient,
  createRestoredInstallationGate,
  createRestoredSensorAuthorityGroup
};
