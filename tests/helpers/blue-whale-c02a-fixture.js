'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const Database = require('better-sqlite3');

const { createPositiveClosureFixture } = require('./dla-closure-fixture');
const { createSensorAuthorityService } = require('../../lib/services/sensor-authority');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { createSensorLogicalAuthorityExportMaintenance } = require('../../lib/sensor-logical-authority-export-maintenance');
const { createSensorRecoveryConfig } = require('../../lib/server-wiring/sensor-recovery-config');
const { createBackupRouter } = require('../../routes/backup');
const { createBackupArchiveToFile } = require('../../lib/backup-export');
const { OLD_IMAGE_REPOSITORY } = require('../../lib/image-repository-policy');

const CREDENTIAL_DROP_CANARY = 'c02a-credential-drop-canary-not-a-secret';
const CUSTOM_REGISTERED_TERRARIUM = 'orchid-vault-17';
const NOTES_JSONL_SENTINEL = Buffer.from(
  '{"id":"c02a-jsonl-sentinel","resident_sighted":true,"resident_confirmed":true}\n\n{"malformed":\n\n',
  'utf8'
);

const DELAYED_BEFORE_CUT = Object.freeze({
  producer_id: 'producer-a',
  generation_id: 'generation-a',
  sequence: 6,
  event_type: 'reading',
  terrarium_id: 'terra',
  label: 'temp',
  config_revision_id: 'config-a',
  calibration_revision_id: 'calibration-a',
  observed_at_utc: '2026-09-30T23:59:00.000Z',
  original_timestamp: '2026-09-30T23:59:00.000Z',
  source_timezone: 'UTC',
  raw_value: 21.75,
  raw_unit: 'C',
  calibrated_value: 22.25,
  calibrated_unit: 'C'
});

const POST_CUT_APPEND = Object.freeze({
  producer_id: 'producer-a',
  generation_id: 'generation-a',
  sequence: 7,
  event_type: 'reading',
  terrarium_id: 'terra',
  label: 'temp',
  config_revision_id: 'config-a',
  calibration_revision_id: 'calibration-a',
  observed_at_utc: '2026-09-30T23:58:00.000Z',
  original_timestamp: '2026-09-30T23:58:00.000Z',
  source_timezone: 'UTC',
  raw_value: 20.25,
  raw_unit: 'C',
  calibrated_value: 20.75,
  calibrated_unit: 'C'
});

const DURABLE_SOURCE_TABLES = Object.freeze([
  'sensor_events',
  'sensor_gap_markers',
  'sensor_config_revisions',
  'sensor_calibration_revisions',
  'sensor_generation_revisions',
  'sensor_logical_series',
  'sensor_logical_name_reservations',
  'sensor_logical_name_events',
  'sensor_logical_rename_requests',
  'sensor_logical_purpose_requests',
  'sensor_logical_purpose_events',
  'sensor_logical_memberships',
  'sensor_migration_checkpoints',
  'sensor_migration_premap_exclusions'
]);

const BASE_COMPOSE_FILE = 'docker-compose.yml';
const INTERNAL_COMPOSE_FILE = 'docker-compose.internal.yml';
const RECOVERY_COMPOSE_FILE = 'docker-compose.sensor-recovery.yml';
const RECOVERY_CONTAINER_ROOT = '/data/sensor-recovery';
const GENERATED_IMAGE_DIGEST = 'a'.repeat(64);
const REVIEWED_RECOVERY_OVERLAY = [
  'services:',
  '  app:',
  '    environment:',
  '      SENSOR_RECOVERY_ROOT: ${SENSOR_RECOVERY_ROOT:-/data/sensor-recovery}',
  '    volumes:',
  '      - type: bind',
  '        source: ${SENSOR_RECOVERY_HOST_DIR:?Set the approved private sensor recovery host directory}',
  '        target: /data/sensor-recovery',
  '        bind:',
  '          create_host_path: false',
  ''
].join('\n');

function makePrivateDirectory(parent, name) {
  const directory = path.join(parent, name);
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  return directory;
}

function makePrivateFile(filePath, bytes) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(filePath), 0o700);
  fs.writeFileSync(filePath, bytes, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

function makeBatch(event, batchId) {
  return {
    batch_id: batchId,
    node_id: 'node-a',
    producer_id: 'producer-a',
    generation_id: 'generation-a',
    fence: 1,
    terrarium_id: 'terra',
    label: 'temp',
    events: [{ ...event, payload_hash: hashSensorPayload(event) }]
  };
}

function addSafePremapExclusion(database) {
  const operationId = 'c02a-premap-retirement';
  const activationId = 'c02a-premap-activation';
  const evidenceSha256 = 'f'.repeat(64);
  const artifactSha256 = crypto.createHash('sha256').update(activationId).digest('hex');
  const event = database.prepare(`SELECT producer_id,generation_id,sequence,payload_hash,event_type
    FROM sensor_events WHERE producer_id='producer-a' AND generation_id='generation-a' AND sequence=1`).get();
  if (!event || event.event_type !== 'reading') {
    throw new Error('Generated BW-C02-a premap event identity was not created.');
  }

  database.prepare(`INSERT INTO sensor_activation_authorizations
    (activation_id,node_id,expires_at,artifact,artifact_sha256,signature,signing_credential_id,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    activationId, 'node-a', 1000, '{}', artifactSha256, 'a'.repeat(64), 'credential-a', 100
  );
  database.prepare(`INSERT INTO sensor_migration_checkpoints (
    operation_id,phase,parent_phase,artifact_role,metadata_sha256,snapshot_sha256,dry_run_id,
    source_namespace,source_timezone,dst_policy,allocation_policy_sha256,source_mapping_proof_sha256,
    premap_evidence_manifest_sha256,mapping_manifest_sha256,expected_ledger_root_sha256,report_sha256,
    sensor_samples_high_water,sensor_readings_row_count,sensor_readings_sorted_key_sha256,
    sensor_readings_secondary_row_count,sensor_readings_secondary_sorted_key_sha256,manifest_entry_count,
    chunk_entry_limit,activation_id,authorization_sha256,receipt_sha256,verification_root_sha256,committed_at_ms
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    operationId, 'premap-retired', null, 'prefence_rehearsal', evidenceSha256, evidenceSha256, evidenceSha256,
    'c02a-generated-fixture', 'UTC', 'ambiguous-reject_nonexistent-reject', evidenceSha256, evidenceSha256,
    evidenceSha256, evidenceSha256, evidenceSha256, evidenceSha256, 0, 1, evidenceSha256, 0,
    evidenceSha256, 1, null, activationId, artifactSha256, null, null, 100
  );
  database.prepare(`INSERT INTO sensor_migration_premap_exclusions
    (producer_id,generation_id,sequence,payload_hash,event_type,operation_id,checkpoint_phase,
      premap_evidence_manifest_sha256,retired_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(
    event.producer_id, event.generation_id, event.sequence, event.payload_hash, event.event_type,
    operationId, 'premap-retired', evidenceSha256, 100
  );
  return { ...event, operation_id: operationId, evidence_sha256: evidenceSha256 };
}

function createIngestService({ fixture, openStore, config }) {
  return createSensorAuthorityService({
    config,
    openStore,
    hashPayload: hashSensorPayload,
    readCredentialSecret: () => { throw new Error('C02-a export must not read machine credentials.'); },
    writeCredentialSecret: () => { throw new Error('C02-a export must not write machine credentials.'); },
    randomBytes: () => { throw new Error('C02-a export must not provision machine credentials.'); },
    validateTerrarium: () => true,
    authorizeAssignmentInTransaction: (_database, valid) => fixture.assignDomain.authorizeIngestInTransaction(valid),
    now: () => 1000
  });
}

function encodeValue(value) {
  if (Buffer.isBuffer(value)) return { bufferHex: value.toString('hex') };
  if (typeof value === 'bigint') return { bigint: String(value) };
  return value;
}

function captureDurableSourceRows(database) {
  const result = {};
  for (const table of DURABLE_SOURCE_TABLES) {
    result[table] = database.prepare(`SELECT * FROM ${table}`).all()
      .map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, encodeValue(value)])))
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  }
  return result;
}

function makeRecoveryConfig({
  env,
  service,
  snapshotProvider,
  authorityDir,
  dbPath,
  notesDir,
  authDir,
  mediaDir
}) {
  return createSensorRecoveryConfig({
    env,
    runtimeConstants: { NOTES_DIR: notesDir },
    machineAuthority: {
      service,
      runtimeSchema: env.SENSOR_AUTHORITY_RUNTIME_SCHEMA,
      snapshotLogicalAuthorityForExport: snapshotProvider,
      config: {
        enabled: env.SENSOR_AUTHORITY_ENABLED === '1',
        authorityDir,
        dbPath
      }
    },
    Database,
    notesDir,
    authDir,
    mediaDir
  });
}

function createGeneratedBackupComposeFixture({ root, historySource = 'server', controlsValue } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new TypeError('Generated checker fixture root must be absolute.');
  if (historySource !== 'pi' && historySource !== 'server') throw new TypeError('Generated checker history source must be pi or server.');

  const cwd = path.join(root, 'checker-checkout');
  fs.mkdirSync(cwd, { mode: 0o700 });
  fs.chmodSync(cwd, 0o700);
  for (const composeFile of [BASE_COMPOSE_FILE, INTERNAL_COMPOSE_FILE]) {
    makePrivateFile(path.join(cwd, composeFile), Buffer.from(`generated fixture: ${composeFile}\n`, 'utf8'));
  }
  makePrivateFile(path.join(cwd, RECOVERY_COMPOSE_FILE), Buffer.from(REVIEWED_RECOVERY_OVERLAY, 'utf8'));

  const dataDir = path.join(cwd, 'data');
  fs.mkdirSync(dataDir, { mode: 0o755 });
  fs.chmodSync(dataDir, 0o755);
  const hostRecoveryRoot = path.join(dataDir, 'sensor-recovery');
  fs.mkdirSync(hostRecoveryRoot, { mode: 0o700 });
  fs.chmodSync(hostRecoveryRoot, 0o700);

  const controls = controlsValue === undefined ? {} : {
    SENSOR_ASSIGNMENT_CONTROLS_ENABLED: controlsValue,
    SENSOR_ASSIGNMENT_PUBLISH_ENABLED: controlsValue,
    SENSOR_PURPOSE_EDIT_ENABLED: controlsValue
  };
  const env = {
    SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1',
    SENSOR_AUTHORITY_ENABLED: '1',
    SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10',
    SENSOR_HISTORY_SOURCE: historySource,
    SENSOR_RECOVERY_ROOT: RECOVERY_CONTAINER_ROOT,
    ...controls
  };
  const envContent = [
    'TERRARIUM_IMAGE_MODE=internal',
    `TERRARIUM_IMAGE_REF=${OLD_IMAGE_REPOSITORY}@sha256:${GENERATED_IMAGE_DIGEST}`,
    'TERRARIUM_PULL_POLICY=always',
    'TERRARIUM_BUILD_TARGET=runtime',
    'TERRARIUM_UID=10001',
    'TERRARIUM_GID=10001',
    `SENSOR_RECOVERY_HOST_DIR=${hostRecoveryRoot}`,
    'SENSOR_AUTHORITY_ARCHIVE_ENABLED=1',
    'SENSOR_AUTHORITY_ENABLED=1',
    'SENSOR_AUTHORITY_RUNTIME_SCHEMA=v10',
    `SENSOR_HISTORY_SOURCE=${historySource}`,
    ...Object.entries(controls).map(([key, value]) => `${key}=${value}`)
  ].join('\n') + '\n';
  makePrivateFile(path.join(cwd, '.env'), Buffer.from(envContent, 'utf8'));

  const environment = {
    AGY_CLI_PATH: '',
    COPILOT_CLI_PATH: '',
    TMPDIR: '/tmp',
    PORT: '3003',
    NOTES_DIR: '/data/notes',
    RESIDENT_PROFILE_AUTHORITY_DIR: '/data/resident-profile-authority',
    DEMO_NOTES_DIR: '/data/demo-notes',
    TIMELAPSE_DIR: '/data/timelapse',
    PUBLIC_DIR: '/app/public',
    SENSOR_AUTHORITY_DIR: '/data/sensor-authority',
    BACKUP_EXPORT_STAGING_DIR: '/data/backup-export-staging',
    BACKUP_RESTORE_STAGING_DIR: '/data/backup-restore-staging',
    EVERGREEN_INSTALLATION_STATE_DIR: '/data/evergreen-installation-state',
    SENSOR_RECOVERY_HOST_DIR: hostRecoveryRoot,
    SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1',
    SENSOR_AUTHORITY_ENABLED: '1',
    SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10',
    SENSOR_HISTORY_SOURCE: historySource,
    ...controls
  };
  const mounts = [
    ['/data/notes', './data/notes'],
    ['/data/resident-profile-authority', './data/resident-profile-authority'],
    ['/data/demo-notes', './data/demo-notes'],
    ['/data/timelapse', './data/timelapse'],
    ['/app/public/timelapse', './data/generated-timelapse'],
    ['/data/sensor-authority', './data/sensor-authority'],
    ['/data/backup-export-staging', './data/backup-export-staging'],
    ['/data/backup-restore-staging', './data/backup-restore-staging'],
    ['/data/evergreen-installation-state', './data/evergreen-installation-state']
  ];
  const baseConfig = {
    services: {
      app: {
        image: `${OLD_IMAGE_REPOSITORY}@sha256:${GENERATED_IMAGE_DIGEST}`,
        pull_policy: 'always',
        build: { target: 'runtime' },
        user: '10001:10001',
        environment,
        healthcheck: {
          test: ['CMD', 'node', '-e', 'http.get(`http://127.0.0.1:${p}/api/version`)']
        },
        volumes: mounts.map(([target, source]) => ({
          type: 'bind',
          source: path.resolve(cwd, source),
          target,
          bind: { create_host_path: true }
        })),
        ports: [{ target: 3003, published: '3003' }],
        tmpfs: []
      }
    },
    networks: { default: { driver_opts: { 'com.docker.network.driver.mtu': '1280' } } }
  };
  const overlayConfig = JSON.parse(JSON.stringify(baseConfig));
  overlayConfig.services.app.environment.SENSOR_RECOVERY_ROOT = RECOVERY_CONTAINER_ROOT;
  overlayConfig.services.app.volumes.push({
    type: 'bind',
    source: hostRecoveryRoot,
    target: RECOVERY_CONTAINER_ROOT,
    bind: { create_host_path: false }
  });

  const baselineFiles = [BASE_COMPOSE_FILE, INTERNAL_COMPOSE_FILE].map(file => path.join(cwd, file));
  const overlayFiles = [...baselineFiles, path.join(cwd, RECOVERY_COMPOSE_FILE)];
  const composeArgs = files => [
    'compose',
    ...files.flatMap(file => ['-f', file]),
    'config', '--format', 'json'
  ];
  const baselineArgs = composeArgs(baselineFiles);
  const overlayArgs = composeArgs(overlayFiles);
  const execCalls = [];
  const execFile = (command, args, options) => {
    execCalls.push({ command, args: [...args], options });
    if (command !== 'docker') throw new Error('Generated checker fixture expected the mocked docker command.');
    if (JSON.stringify(args) === JSON.stringify(overlayArgs)) return JSON.stringify(overlayConfig);
    if (JSON.stringify(args) === JSON.stringify(baselineArgs)) return JSON.stringify(baseConfig);
    throw new Error('Generated checker fixture received an unexpected Compose argument list.');
  };
  const loggerCalls = [];
  const logger = { log: (...args) => loggerCalls.push(args), error: (...args) => loggerCalls.push(args) };
  const lstatSync = (filePath, ...args) => {
    if (path.resolve(String(filePath)) === hostRecoveryRoot) {
      const actual = fs.lstatSync(hostRecoveryRoot);
      return {
        mode: actual.mode,
        uid: 10001,
        gid: 10001,
        dev: actual.dev,
        ino: actual.ino,
        nlink: actual.nlink,
        isDirectory: () => actual.isDirectory(),
        isSymbolicLink: () => actual.isSymbolicLink(),
        isFile: () => actual.isFile()
      };
    }
    return fs.lstatSync(filePath, ...args);
  };

  return {
    cwd,
    env,
    runtimeEnv: env,
    envContent,
    hostRecoveryRoot,
    baselineConfig: baseConfig,
    overlayConfig,
    baselineArgs,
    overlayArgs,
    argv: [
      '--sensor-history-profile', 'backup',
      '--compose-file', BASE_COMPOSE_FILE,
      '--compose-file', INTERNAL_COMPOSE_FILE,
      '--compose-file', RECOVERY_COMPOSE_FILE
    ],
    execCalls,
    loggerCalls,
    runOptions: {
      cwd,
      readFileSync: fs.readFileSync,
      existsSync: fs.existsSync,
      lstatSync,
      realpathSync: fs.realpathSync,
      execFile,
      logger
    }
  };
}

async function createBlueWhaleC02aFixture({ onG2Held, afterSnapshot } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blue-whale-c02a-'));
  fs.chmodSync(root, 0o700);

  let generated = null;
  let sourceService = null;
  let sourceDbHandle = null;
  let delayedBatch = null;
  let cleanupPromise = null;
  const routers = [];

  try {
    generated = createPositiveClosureFixture();
    const v10Db = generated.v10Db;

    v10Db.prepare(`INSERT INTO sensor_node_credentials
      (credential_id,node_id,state,created_at_ms,revoked_at_ms) VALUES (?,?, 'revoked', ?, ?)`)
      .run(CREDENTIAL_DROP_CANARY, 'node-a', 2, 3);
    const premapIdentity = addSafePremapExclusion(v10Db);

    const { validateV10 } = require('../../lib/sensor-authority-schema-v10');
    validateV10(v10Db);

    const registry = {
      default_terrarium: 'terra',
      terrariums: [
        { id: 'terra', name: 'Terra', has_camera: false, has_sensors: true, role: 'animal' },
        { id: CUSTOM_REGISTERED_TERRARIUM, name: 'Orchid Vault', has_camera: false, has_sensors: true, role: 'animal' }
      ]
    };
    const notesDir = makePrivateDirectory(root, 'notes');
    makePrivateFile(path.join(notesDir, 'terrariums.json'), Buffer.from(JSON.stringify(registry, null, 2), 'utf8'));
    for (const terrarium of registry.terrariums) {
      const terrariumDir = makePrivateDirectory(notesDir, terrarium.id);
      makePrivateFile(path.join(terrariumDir, 'enclosure_baseline.json'), Buffer.from(JSON.stringify({
        version: 1,
        name: terrarium.name,
        role: 'animal',
        has_camera: false,
        has_sensors: true,
        bioactive: false
      }), 'utf8'));
    }
    makePrivateFile(path.join(notesDir, 'terra', 'observations', '2026-10-01-observations.jsonl'), NOTES_JSONL_SENTINEL);

    const authorityDir = makePrivateDirectory(root, 'authority');
    const dbPath = path.join(authorityDir, 'source.sqlite');
    await v10Db.backup(dbPath);
    fs.chmodSync(dbPath, 0o600);

    const authDir = makePrivateDirectory(root, 'auth');
    const mediaDir = makePrivateDirectory(root, 'media');
    const recoveryRoot = makePrivateDirectory(root, 'sensor-recovery');
    const stagingParent = makePrivateDirectory(root, 'staging');
    const exportStagingDir = makePrivateDirectory(stagingParent, 'backup-export-staging');
    const restoreStagingDir = makePrivateDirectory(stagingParent, 'backup-restore-staging');

    const sourceConfig = { enabled: true, runtimeSchema: 'v10', authorityDir, dbPath };
    sourceService = createIngestService({
      fixture: generated,
      openStore: () => new Database(dbPath),
      config: sourceConfig
    });
    sourceDbHandle = sourceService.open();
    delayedBatch = makeBatch(DELAYED_BEFORE_CUT, 'c02a-delayed-before-cut');
    const delayedIngestResult = sourceService.ingest(delayedBatch);
    if (!delayedIngestResult.acknowledged) throw new Error('Generated delayed event was not ingested.');
    validateV10(sourceDbHandle);

    const baseHoldMaintenance = sourceService.holdMaintenance.bind(sourceService);
    sourceService.holdMaintenance = operationId => {
      const held = baseHoldMaintenance(operationId);
      if (typeof onG2Held === 'function') onG2Held({ service: sourceService, operationId, held });
      return held;
    };

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config: sourceConfig,
      service: sourceService,
      Database,
      fs,
      notesDir,
      authDir,
      mediaDir
    });

    const snapshotProvider = async options => {
      const snapshotDb = await maintenance.snapshotLogicalAuthorityForExport(options);
      try {
        if (typeof afterSnapshot === 'function') {
          await afterSnapshot({ service: sourceService, snapshotDb, options });
        }
        return snapshotDb;
      } catch (error) {
        try {
          snapshotDb.close();
        } catch (closeError) {
          throw new AggregateError([error, closeError], 'Generated G2 snapshot callback and owned snapshot close both failed.');
        }
        throw error;
      }
    };

    const makeRecoveryConfigForFixture = env => makeRecoveryConfig({
      env,
      service: sourceService,
      snapshotProvider,
      authorityDir,
      dbPath,
      notesDir,
      authDir,
      mediaDir
    });

    function mount({
      recoveryEnv = {
        SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1',
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10',
        SENSOR_RECOVERY_ROOT: recoveryRoot
      },
      createArchiveFile = createBackupArchiveToFile,
      extraDeps = {}
    } = {}) {
      const sensorRecoveryConfig = makeRecoveryConfigForFixture(recoveryEnv);
      let uuidCounter = 0;
      const runtimeEnv = {
        BACKUP_EXPORT_STAGING_DIR: exportStagingDir,
        BACKUP_RESTORE_STAGING_DIR: restoreStagingDir
      };
      const deps = {
        ...extraDeps,
        fs,
        path,
        crypto: {
          randomUUID: () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}`
        },
        notesDir,
        registryFile: path.join(notesDir, 'terrariums.json'),
        parseRestoreArchiveUpload: (req, res, next) => next(),
        createBackupArchiveToFile: createArchiveFile,
        parseSelectionRequest: require('../../lib/backup-v2-selection').parseSelectionRequest,
        decodeBackupBase64: require('../../lib/restore-preview').decodeBackupBase64,
        readBackupManifest: require('../../lib/restore-preview').readBackupManifest,
        readZipEntryBuffer: require('../../lib/archive-helper').readZipEntryBuffer,
        assertNoSymlinkPathComponents: require('../../lib/archive-helper').assertNoSymlinkPathComponents,
        assertNotAuthProtectedPath: require('../../lib/auth-data-protection').assertNotAuthProtectedPath,
        buildRestorePreview: require('../../lib/restore-preview').buildRestorePreview,
        fileTargetPath: require('../../lib/restore-preview').fileTargetPath,
        RestorePreviewError: require('../../lib/restore-preview').RestorePreviewError,
        correctLegacyJsonPaths: require('../../lib/legacy-path-correction').correctLegacyJsonPaths,
        loadRegistry: () => JSON.parse(fs.readFileSync(path.join(notesDir, 'terrariums.json'), 'utf8')),
        saveRegistry: value => fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(value, null, 2)),
        getRegistryTerrariums: value => value.terrariums || [],
        cameraConfigurationValidation: () => null,
        writeFileAtomic: (filePath, content) => {
          const tempPath = `${filePath}.tmp`;
          fs.writeFileSync(tempPath, content);
          fs.renameSync(tempPath, filePath);
        },
        isValidTrendDate: () => true,
        getLocalDateStr: () => '2026-10-01',
        backupExportJobs: new Map(),
        backupExportState: { activeJobId: null },
        env: runtimeEnv,
        logger: { error: () => {}, log: () => {} },
        setImmediateFn: fn => setImmediate(fn),
        setIntervalFn: () => ({ unref: () => {} }),
        nowFn: () => Date.now(),
        dateFactory: () => new Date('2026-10-01T00:00:00.000Z'),
        sensorRecoveryConfig
      };
      const app = express();
      app.use(express.json({ limit: '50mb' }));
      const router = createBackupRouter(deps);
      app.use(router);
      routers.push(router);
      return { client: request(app), router, deps, sensorRecoveryConfig, recoveryEnv };
    }

    function cleanup() {
      if (!cleanupPromise) cleanupPromise = cleanupOwnedResources();
      return cleanupPromise;
    }

    async function cleanupOwnedResources() {
      const failures = [];
      for (const router of routers) {
        try {
          const liveDownloadStreams = [...router.backupExportJobs.values()]
            .filter(job => job.downloadStream && !job.downloadStream.destroyed);
          if (liveDownloadStreams.length > 0) {
            failures.push(new Error('Generated backup download streams are still active before cleanup.'));
          }
          await router.cleanupBackupExportJobs(Infinity);
          await router.cleanupRestoreJobs(Infinity);
          if (router.backupExportJobs.size !== 0) {
            failures.push(new Error('Generated backup export jobs or download streams remain unsettled.'));
          }
          const unsettledExportArtifacts = fs.readdirSync(exportStagingDir)
            .filter(name => name.startsWith('backup-export-'));
          if (unsettledExportArtifacts.length > 0) {
            failures.push(new Error('Generated backup export artifacts remain after owned cleanup.'));
          }
          if (fs.readdirSync(restoreStagingDir).length > 0) {
            failures.push(new Error('Generated restore job staging remains after owned cleanup.'));
          }
        } catch (error) {
          failures.push(error);
        }
      }

      if (sourceService && sourceService.admittedWrites() !== 0) {
        failures.push(new Error('Generated source authority still has admitted writes.'));
      }
      if (sourceDbHandle?.open === true) {
        try {
          if (sourceDbHandle.prepare('SELECT 1 FROM sensor_writer_coordinator WHERE singleton=1').get()) {
            failures.push(new Error('Generated source authority still has a maintenance coordinator lock.'));
          }
        } catch (error) {
          failures.push(error);
        }
      }

      const owners = [
        ['source V10 file connection', sourceService?.close()],
        ['generated V10 connection owner', generated?.service.close()],
        ['generated DLA fixture connection', generated?.dlaDb.close()]
      ];
      const ownerResults = await Promise.allSettled(owners.map(([, closeResult]) => closeResult));
      ownerResults.forEach((result, index) => {
        if (result.status === 'rejected') failures.push(Object.assign(
          new Error(`Failed to close ${owners[index][0]}.`), { cause: result.reason }
        ));
      });

      if (sourceDbHandle?.open !== false) failures.push(new Error('Source V10 database connection remained open.'));
      if (generated?.v10Db.open !== false) failures.push(new Error('Generated V10 database connection remained open after its service owner closed.'));
      if (generated?.dlaDb.open !== false) failures.push(new Error('Generated DLA fixture database connection remained open.'));

      if (failures.length > 0) {
        throw new AggregateError(failures, 'Generated BW-C02-a fixture did not settle; private scratch was preserved.');
      }

      fs.rmSync(root, { recursive: true });
      if (fs.existsSync(root)) throw new Error('Generated BW-C02-a fixture scratch did not settle.');
    }

    const delayedAtSource = sourceDbHandle.prepare(
      'SELECT producer_id,generation_id,sequence,payload_hash,event_type,observed_at_utc,raw_value,calibrated_value FROM sensor_events WHERE sequence=6'
    ).get();
    if (!delayedAtSource) throw new Error('Delayed pre-cut source event is missing.');

    return {
      root,
      generated,
      registry,
      notesDir,
      authDir,
      mediaDir,
      authorityDir,
      dbPath,
      recoveryRoot,
      stagingParent,
      exportStagingDir,
      restoreStagingDir,
      sourceService,
      sourceConfig,
      maintenance,
      snapshotProvider,
      delayedBatch,
      postCutBatch: makeBatch(POST_CUT_APPEND, 'c02a-post-cut-append'),
      premapIdentity,
      delayedAtSource,
      makeRecoveryConfig: makeRecoveryConfigForFixture,
      mount,
      cleanup,
      captureDurableSourceRows: () => captureDurableSourceRows(sourceService.open()),
      readNotesSentinel: () => fs.readFileSync(path.join(notesDir, 'terra', 'observations', '2026-10-01-observations.jsonl'))
    };
  } catch (error) {
    const cleanupFailures = [];
    if (sourceService) {
      try { await sourceService.close(); } catch (closeError) { cleanupFailures.push(closeError); }
    }
    if (generated) {
      try { await generated.service.close(); } catch (closeError) { cleanupFailures.push(closeError); }
      try { await generated.dlaDb.close(); } catch (closeError) { cleanupFailures.push(closeError); }
      if (generated.v10Db.open !== false) cleanupFailures.push(new Error('Generated V10 connection remained open during failed setup cleanup.'));
      if (generated.dlaDb.open !== false) cleanupFailures.push(new Error('Generated DLA connection remained open during failed setup cleanup.'));
    }
    if (sourceDbHandle && sourceDbHandle.open !== false) cleanupFailures.push(new Error('Source V10 connection remained open during failed setup cleanup.'));
    if (cleanupFailures.length > 0) {
      throw new AggregateError([error, ...cleanupFailures], 'Generated BW-C02-a setup failed and private scratch was preserved.');
    }
    fs.rmSync(root, { recursive: true });
    throw error;
  }
}

module.exports = {
  CREDENTIAL_DROP_CANARY,
  CUSTOM_REGISTERED_TERRARIUM,
  createGeneratedBackupComposeFixture,
  DELAYED_BEFORE_CUT,
  NOTES_JSONL_SENTINEL,
  POST_CUT_APPEND,
  captureDurableSourceRows,
  createBlueWhaleC02aFixture,
  makeBatch,
  makePrivateFile
};
