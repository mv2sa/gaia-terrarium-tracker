'use strict';

const crypto = require('crypto');
const fsDefault = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const DatabaseDefault = require('better-sqlite3');
const { capturePrivateCopy } = require('./capture_private_copy');
const { createSensorAuthorityService } = require('../../lib/services/sensor-authority');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { createSensorLogicalSeriesV2Domain } = require('../../lib/sensor-logical-series-v2-domain');
const { canonicalBytes } = require('../../lib/sensor-logical-series-canonical');
const { snapshotLogicalAuthorityForExport } = require('../../lib/sensor-logical-authority-export-maintenance');
const { DLA_APPLICATION_ID, DLA_USER_VERSION, validateDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { TARGET_DB_FILENAME } = require('../../lib/sensor-recovery-paths');
const { openSensorAuthorityStoreWritableV10 } = require('../../lib/sensor-authority-store-v10');
const { validateRecoveryRuntimeSchema } = require('../../lib/sensor-recovery-runtime/schema');
const { RECOVERY_R1_APPLICATION_ID, RECOVERY_R1_USER_VERSION } = require('../../lib/sensor-recovery-runtime/schema');

const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
const INVALID = 'PRIVATE_REHEARSAL_INVALID';

function safeError(code) {
  return Object.assign(new Error(code), { code });
}

function ensurePrivateDirectory(directory, fsImpl) {
  const stat = fsImpl.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw safeError(INVALID);
  if ((stat.mode & 0o777) !== DIRECTORY_MODE || stat.uid !== process.getuid()) throw safeError(INVALID);
  if (fsImpl.realpathSync(directory) !== directory) throw safeError(INVALID);
  return stat;
}

function ensurePrivateRecord(filePath, fsImpl) {
  const stat = fsImpl.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw safeError(INVALID);
  if ((stat.mode & 0o777) !== FILE_MODE || stat.uid !== process.getuid()) throw safeError(INVALID);
  if (fsImpl.realpathSync(filePath) !== filePath) throw safeError(INVALID);
  return JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
}

function ensurePrivateFile(filePath, fsImpl) {
  const stat = fsImpl.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
      (stat.mode & 0o777) !== FILE_MODE || fsImpl.realpathSync(filePath) !== filePath) {
    throw safeError(INVALID);
  }
  return stat;
}

function validateRecordObjects(location, context) {
  if (!location || typeof location !== 'object') throw safeError(INVALID);
  if (!context || typeof context !== 'object') throw safeError(INVALID);
}

function validateLocationRecord(location) {
  if (typeof location.sourcePath !== 'string' || typeof location.scratch !== 'string' ||
      typeof location.sourceSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(location.sourceSha256)) {
    throw safeError(INVALID);
  }
}

function hasValidTerrariumIds(terrariums) {
  return Array.isArray(terrariums) && terrariums.length > 0 &&
    terrariums.every(id => typeof id === 'string' && id.length > 0);
}

function validateContextRecord(context) {
  if (!hasValidTerrariumIds(context.terrariums) || typeof context.appVersion !== 'string') {
    throw safeError(INVALID);
  }
}

function validateRehearsalInputs(location, context, fsImpl) {
  validateRecordObjects(location, context);
  validateLocationRecord(location);
  validateContextRecord(context);
  ensurePrivateDirectory(location.scratch, fsImpl);
  ensurePrivateFile(location.sourcePath, fsImpl);
}

function hashFile(filePath, fsImpl) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fsImpl.createReadStream(filePath);
    stream.on('data', bytes => hash.update(bytes));
    stream.once('error', () => reject(safeError('PRIVATE_REHEARSAL_SOURCE_READ_FAILED')));
    stream.once('end', () => resolve(hash.digest('hex')));
  });
}

function privateDirectory(parent, name, fsImpl) {
  const directory = path.join(parent, name);
  fsImpl.mkdirSync(directory, { mode: DIRECTORY_MODE });
  fsImpl.chmodSync(directory, DIRECTORY_MODE);
  ensurePrivateDirectory(directory, fsImpl);
  return directory;
}

function makeWorkspace(location, fsImpl) {
  const workParent = path.dirname(location.scratch);
  ensurePrivateDirectory(workParent, fsImpl);
  const workspace = fsImpl.mkdtempSync(path.join(workParent, 'private-rehearsal-'));
  fsImpl.chmodSync(workspace, DIRECTORY_MODE);
  ensurePrivateDirectory(workspace, fsImpl);
  return workspace;
}

function digestRows(db, query) {
  const hash = crypto.createHash('sha256');
  let count = 0;
  for (const row of db.prepare(query).iterate()) {
    hash.update(JSON.stringify(row));
    hash.update('\n');
    count += 1;
  }
  return Object.freeze({ count, sha256: hash.digest('hex') });
}

function compareStagedBytes(firstFiles, secondFiles, fsImpl) {
  if (firstFiles.length !== secondFiles.length) throw safeError('PRIVATE_REHEARSAL_EXPORT_NOT_DETERMINISTIC');
  for (let index = 0; index < firstFiles.length; index += 1) {
    const first = firstFiles[index];
    const second = secondFiles[index];
    if (first.path !== second.path || first.size !== second.size || first.sha256 !== second.sha256 ||
        !fsImpl.readFileSync(first.filePath).equals(fsImpl.readFileSync(second.filePath))) {
      throw safeError('PRIVATE_REHEARSAL_EXPORT_NOT_DETERMINISTIC');
    }
  }
}

function compareProjection(source, target, query) {
  const left = digestRows(source, query);
  const right = digestRows(target, query);
  if (left.count !== right.count || left.sha256 !== right.sha256) throw safeError('PRIVATE_REHEARSAL_PARITY_FAILED');
  return left;
}

function logicalMetadataFingerprint(db) {
  const tables = [
    'sensor_logical_series', 'sensor_logical_memberships', 'sensor_logical_name_reservations',
    'sensor_logical_name_events', 'sensor_logical_intents', 'sensor_logical_rename_requests',
    'sensor_logical_purpose_requests', 'sensor_logical_purpose_events',
    'sensor_logical_import_applications'
  ];
  const hash = crypto.createHash('sha256');
  for (const table of tables) {
    hash.update(`${table}\n`);
    for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate()) {
      hash.update(JSON.stringify(row));
      hash.update('\n');
    }
  }
  return hash.digest('hex');
}

function makeWorkspaceDirs(workspace, fsImpl) {
  return {
    copyParent: privateDirectory(workspace, 'working-copy', fsImpl),
    snapshots: privateDirectory(workspace, 'g2-snapshots', fsImpl),
    firstArchive: privateDirectory(workspace, 'archive-first', fsImpl),
    repeatedArchive: privateDirectory(workspace, 'archive-repeat', fsImpl),
    recoveryRoot: privateDirectory(workspace, 'restored-dla', fsImpl),
    r1Dir: privateDirectory(workspace, 'r1-materialized', fsImpl),
    notesDir: privateDirectory(workspace, 'protected-notes', fsImpl),
    authDir: privateDirectory(workspace, 'protected-auth', fsImpl),
    mediaDir: privateDirectory(workspace, 'protected-media', fsImpl)
  };
}

async function createWorkingCopy({ location, context, dirs, Database, fsImpl, step }) {
  const protectedRoots = { notesDir: dirs.notesDir, authDir: dirs.authDir, mediaDir: dirs.mediaDir };
  const copy = await capturePrivateCopy({ sourcePath: location.sourcePath, scratchParent: dirs.copyParent,
    Database, fs: fsImpl, protectedRoots, step: phase => step(`copy:${phase}`) });
  if (JSON.stringify(copy.counts) !== JSON.stringify(location.counts)) {
    throw safeError('PRIVATE_REHEARSAL_SOURCE_COUNT_MISMATCH');
  }
  const inspectionDb = new Database(copy.databasePath, { readonly: true, fileMustExist: true });
  let schemaIds;
  try {
    schemaIds = Object.freeze({
      applicationId: inspectionDb.pragma('application_id', { simple: true }),
      userVersion: inspectionDb.pragma('user_version', { simple: true })
    });
  } finally {
    inspectionDb.close();
  }
  const authorityDir = path.dirname(copy.databasePath);
  const config = { enabled: true, runtimeSchema: 'v10', authorityDir, dbPath: copy.databasePath };
  const service = createSensorAuthorityService({
    config,
    openStore: () => openSensorAuthorityStoreWritableV10({ dbPath: copy.databasePath, Database, fs: fsImpl }),
    hashPayload: hashSensorPayload,
    randomBytes: crypto.randomBytes,
    readCredentialSecret: () => { throw safeError('PRIVATE_REHEARSAL_CREDENTIAL_ACCESS_BLOCKED'); },
    validateTerrarium: id => context.terrariums.includes(id),
    now: () => Date.now()
  });
  return { copy, schemaIds, authorityDir, config, service };
}

async function createG2Snapshot({ working, dirs, Database, fsImpl, context, state }) {
  state.phase = 'g2-snapshot';
  const snapshot = await snapshotLogicalAuthorityForExport({
    config: working.config,
    service: working.service,
    Database,
    fs: fsImpl,
    operationId: crypto.randomUUID(),
    jobId: crypto.randomUUID(),
    snapshotParent: dirs.snapshots,
    notesDir: dirs.notesDir,
    authDir: dirs.authDir,
    mediaDir: dirs.mediaDir,
    backupProgress: () => 0x7fffffff
  });
  state.snapshot = snapshot;
  const coordinator = snapshot.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
  if (!coordinator || coordinator.phase !== 'held') throw safeError('PRIVATE_REHEARSAL_G2_HOLD_INVALID');
  const coordinatorRows = snapshot.prepare('SELECT COUNT(*) AS count FROM sensor_writer_coordinator').get().count;
  if (coordinatorRows !== 1) throw safeError('PRIVATE_REHEARSAL_G2_COORDINATOR_COUNT_INVALID');
  const snapshotTime = new Date(coordinator.started_at_ms).toISOString();
  return { snapshot, coordinator, coordinatorRows, snapshotTime };
}

function buildExportContext({ copy, context, coordinator, snapshotTime }) {
  return {
    source_fingerprint: copy.sha256,
    snapshot_time: snapshotTime,
    export_operation_id: coordinator.operation_id,
    app_version: context.appVersion,
    terrariums: [...context.terrariums].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  };
}

async function exportHeldSnapshot({ snapshot, copy, context, coordinator, snapshotTime, dirs, fsImpl,
  Database, service }) {
  const { exportDla } = require('../../lib/sensor-authority-dla/export');
  const exportContext = buildExportContext({ copy, context, coordinator, snapshotTime });
  const snapshotLogicalHash = logicalMetadataFingerprint(snapshot);
  const workingDb = service.open();
  const workingLogicalHash = logicalMetadataFingerprint(workingDb);
  if (workingLogicalHash !== snapshotLogicalHash) throw safeError('PRIVATE_REHEARSAL_COMPANION_SNAPSHOT_DIVERGED');
  const workingHashBefore = logicalMetadataFingerprint(workingDb);
  const companionBytes = canonicalBytes(createSensorLogicalSeriesV2Domain({
    database: workingDb, now: () => Date.parse(snapshotTime)
  }).exportLogicalSeriesMetadataV2());
  if (logicalMetadataFingerprint(workingDb) !== workingHashBefore) {
    throw safeError('PRIVATE_REHEARSAL_COMPANION_MUTATED_WORKING_COPY');
  }
  const workingCoordinatorRows = workingDb.prepare(
    'SELECT COUNT(*) AS count FROM sensor_writer_coordinator'
  ).get().count;
  if (workingCoordinatorRows !== 0) throw safeError('PRIVATE_REHEARSAL_WORKING_COORDINATOR_REMAINS');

  const exportOptions = { database: snapshot, context: exportContext, companionBytes,
    expectedCoordinator: coordinator, fs: fsImpl, Database };
  const firstExport = exportDla({ ...exportOptions, outputDir: dirs.firstArchive });
  const repeatedExport = exportDla({ ...exportOptions, outputDir: dirs.repeatedArchive });
  const firstFiles = firstExport.stagedFiles.map(({ path: entry, size, sha256 }) => ({ path: entry, size, sha256 }));
  const repeatedFiles = repeatedExport.stagedFiles.map(({ path: entry, size, sha256 }) => ({ path: entry, size, sha256 }));
  if (JSON.stringify(firstExport.sensorAuthority) !== JSON.stringify(repeatedExport.sensorAuthority) ||
      JSON.stringify(firstFiles) !== JSON.stringify(repeatedFiles)) {
    throw safeError('PRIVATE_REHEARSAL_EXPORT_NOT_DETERMINISTIC');
  }
  compareStagedBytes(firstExport.stagedFiles, repeatedExport.stagedFiles, fsImpl);
  return { exportContext, companionBytes, firstExport, firstFiles,
    stagedInventorySha256: crypto.createHash('sha256').update(canonicalBytes(firstFiles)).digest('hex'),
    stagedBytes: firstFiles.reduce((sum, entry) => sum + entry.size, 0), workingCoordinatorRows };
}

async function restoreAndVerify({ exported, context, dirs, location, repoRoot, python, fsImpl, Database, state }) {
  const { restoreDla } = require('../../lib/sensor-authority-dla/restore');
  const { openDla } = require('../../lib/sensor-authority-dla/open');
  const { validateDlaClosure } = require('../../lib/sensor-authority-dla/validate');
  const { readVerifiedDlaIdentity } = require('../../lib/sensor-recovery-runtime/provenance');
  const reader = async entry => fsImpl.readFileSync(path.join(dirs.firstArchive, entry));
  state.phase = 'dla-restore';
  const restored = await restoreDla({ manifest: exported.firstExport.sensorAuthority, readChunk: reader,
    recoveryRoot: dirs.recoveryRoot, archiveSha256: exported.stagedInventorySha256,
    jobId: crypto.randomUUID(), protectedRoots: state.protectedRoots, fs: fsImpl, Database });
  const dlaPath = path.join(dirs.recoveryRoot, restored.recoveryId, TARGET_DB_FILENAME);
  state.dla = openDla({ dbPath: dlaPath, Database, fs: fsImpl });
  const companion = JSON.parse(exported.companionBytes.toString('utf8'));
  validateDlaClosure(state.dla, { knownTerrariums: context.terrariums, companionMemberships: companion.memberships });
  validateDlaSchema(state.dla, { checkIntegrity: true, checkForeignKeys: true });
  state.phase = 'independent-verification';
  const verifier = verifyIndependently({ sourcePath: location.sourcePath, archivePath: dirs.firstArchive,
    dlaPath, repoRoot, python });
  return { dlaPath, verifier, restored };
}

function materializePrivateR1({ restored, dirs, Database, fsImpl, state }) {
  const { readVerifiedDlaIdentity } = require('../../lib/sensor-recovery-runtime/provenance');
  const { materializeR1 } = require('../../lib/sensor-recovery-runtime/materialize');
  state.phase = 'r1-materialization';
  const r1Path = path.join(dirs.r1Dir, 'runtime.sqlite');
  const fd = fsImpl.openSync(r1Path, fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_RDWR |
    fsImpl.constants.O_NOFOLLOW, FILE_MODE);
  fsImpl.closeSync(fd);
  fsImpl.chmodSync(r1Path, FILE_MODE);
  state.r1 = new Database(r1Path, { fileMustExist: true });
  const sourceIdentity = readVerifiedDlaIdentity(state.dla, restored.dlaPath, { fs: fsImpl });
  const materialized = materializeR1({ dla: state.dla, dlaPath: restored.dlaPath,
    sourceIdentity, target: state.r1, Database, fs: fsImpl });
  validateRecoveryRuntimeSchema(state.r1);
  return { r1Path, materialized };
}

function auditMaterialized({ state, copy }) {
  const physicalQuery = 'SELECT rowid AS event_rowid,producer_id,generation_id,sequence,payload_hash,event_type FROM sensor_events ORDER BY rowid';
  const revisionQueries = {
    config: 'SELECT revision_id,terrarium_id,label,payload_json,payload_hash FROM sensor_config_revisions ORDER BY revision_id',
    calibration: 'SELECT revision_id,terrarium_id,label,payload_json,payload_hash FROM sensor_calibration_revisions ORDER BY revision_id'
  };
  const physicalIdentity = compareProjection(state.dla, state.r1, physicalQuery);
  const configParity = compareProjection(state.dla, state.r1, revisionQueries.config);
  const calibrationParity = compareProjection(state.dla, state.r1, revisionQueries.calibration);
  const exclusionQuery = 'SELECT producer_id,generation_id,sequence,payload_hash,event_type FROM sensor_migration_premap_exclusions ORDER BY producer_id,generation_id,sequence';
  const sourceExclusions = digestRows(state.dla, exclusionQuery);
  const r1Exclusions = digestRows(state.r1,
    'SELECT producer_id,generation_id,sequence,payload_hash,event_type FROM sensor_recovery_event_exclusions ORDER BY producer_id,generation_id,sequence');
  const canonicalEvents = state.r1.prepare('SELECT COUNT(*) AS count FROM sensor_canonical_events').get().count;
  const physicalEvents = state.r1.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count;
  if (sourceExclusions.count !== r1Exclusions.count || sourceExclusions.sha256 !== r1Exclusions.sha256 ||
      physicalIdentity.count !== physicalEvents || physicalEvents !== copy.counts.physicalEvents ||
      canonicalEvents !== physicalEvents - sourceExclusions.count) {
    throw safeError('PRIVATE_REHEARSAL_MATERIALIZATION_PARITY_FAILED');
  }
  return { physicalIdentity, configParity, calibrationParity, sourceExclusions, physicalEvents, canonicalEvents,
    r1Integrity: state.r1.pragma('integrity_check', { simple: true }),
    r1ForeignKeys: state.r1.pragma('foreign_key_check').length,
    dlaIntegrity: state.dla.pragma('integrity_check', { simple: true }),
    dlaForeignKeys: state.dla.pragma('foreign_key_check').length };
}

function buildResult({ originalHashAfter, working, g2Snapshot, exported, verification, materialized, parity }) {
  return Object.freeze({
    status: 'PASS',
    source: { sha256: originalHashAfter, unchanged: true, counts: working.copy.counts,
      schemaIds: working.schemaIds, schemaFingerprint: working.copy.schemaFingerprint },
    g2: { snapshotTime: g2Snapshot.snapshotTime, snapshotCoordinatorRows: g2Snapshot.coordinatorRows,
      workingCoordinatorRows: exported.workingCoordinatorRows, companionSnapshotParity: true,
      exportDeterministic: true },
    archive: { stagedInventorySha256: exported.stagedInventorySha256,
      dlaRoot: exported.firstExport.sensorAuthority.dla_root,
      entries: exported.firstFiles.length, bytes: exported.stagedBytes },
    verification,
    dla: { applicationId: DLA_APPLICATION_ID, userVersion: DLA_USER_VERSION,
      integrity: parity.dlaIntegrity, foreignKeyViolations: parity.dlaForeignKeys,
      rows: parity.physicalIdentity.count, physicalIdentitySha256: parity.physicalIdentity.sha256 },
    r1: { applicationId: RECOVERY_R1_APPLICATION_ID, userVersion: RECOVERY_R1_USER_VERSION,
      phase: materialized.materialized.epoch.phase, integrity: parity.r1Integrity,
      foreignKeyViolations: parity.r1ForeignKeys, physicalEvents: parity.physicalEvents,
      canonicalEvents: parity.canonicalEvents, excludedIdentities: parity.sourceExclusions.count,
      exclusionIdentitySha256: parity.sourceExclusions.sha256,
      configRevisions: parity.configParity.count, configRevisionIdentitySha256: parity.configParity.sha256,
      calibrationRevisions: parity.calibrationParity.count,
      calibrationRevisionIdentitySha256: parity.calibrationParity.sha256 }
  });
}

function assertSourceUnchanged(before, after) {
  if (before !== after) throw safeError('PRIVATE_REHEARSAL_SOURCE_CHANGED');
}

function productionFrameTag(error, repoRoot) {
  if (!error || typeof error.stack !== 'string') return null;
  for (const line of error.stack.split('\n')) {
    const match = /(?:\(|at )(.+?\.js):(\d+):\d+\)?$/.exec(line.trim());
    if (!match) continue;
    const file = path.resolve(match[1]);
    const relative = path.relative(repoRoot, file);
    if (relative.startsWith(`lib${path.sep}`)) {
      return `${relative.replace(/[^A-Za-z0-9]+/g, '_')}_LINE_${match[2]}`;
    }
  }
  return null;
}

function exceptionCode(error) {
  if (error && typeof error.code === 'string') return error.code;
  if (error && error.name) return String(error.name).toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return 'ERROR';
}

function scopedFailure(phase, code) {
  const phaseKey = phase.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const codeKey = /^[A-Z0-9_]+$/.test(code) ? code : 'FAILED';
  return `PRIVATE_REHEARSAL_${phaseKey}_${codeKey}`;
}

function rehearsalFailureCode(error, phase, repoRoot) {
  const code = exceptionCode(error);
  if (code.startsWith('CAPTURE_') || code.startsWith('PRIVATE_REHEARSAL_')) return code;
  const frame = productionFrameTag(error, repoRoot);
  if (frame) return `PRIVATE_REHEARSAL_${phase.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_${code}_${frame}`;
  return scopedFailure(phase, code);
}

function writeOptionalReport(reportPath, report, fsImpl) {
  if (reportPath) writePrivateReport(reportPath, report, fsImpl);
}

function closeHandle(handle) {
  if (handle && handle.open) handle.close();
}

function closeRehearsalHandles(state) {
  closeHandle(state.r1);
  closeHandle(state.dla);
  closeHandle(state.snapshot);
  if (state.service && typeof state.service.close === 'function') state.service.close();
}

function pythonBinary(repoRoot, fsImpl) {
  try {
    const gitDir = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: repoRoot, encoding: 'utf8' }).stdout.trim();
    if (gitDir) {
      const candidate = path.resolve(repoRoot, gitDir, 'ex02-toolset/venv/bin/python');
      if (fsImpl.existsSync(candidate)) return candidate;
    }
  } catch (_) {
    // Use the normal system resolver when the checkout has no prepared toolset.
  }
  return 'python3';
}

function verifyIndependently({ sourcePath, archivePath, dlaPath, repoRoot, python }) {
  const result = spawnSync(python || pythonBinary(repoRoot, fsDefault), [
    '-I', '-B', path.join(repoRoot, 'tools/gate6b/verify_dla.py'),
    '--source', sourcePath, '--archive', archivePath, '--dla', dlaPath, '--json'
  ], { cwd: repoRoot, encoding: 'utf8', timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw safeError('PRIVATE_REHEARSAL_VERIFIER_FAILED');
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch (_) {
    throw safeError('PRIVATE_REHEARSAL_VERIFIER_OUTPUT_INVALID');
  }
  if (report.status !== 'PASS' || report.overall_parity !== true) throw safeError('PRIVATE_REHEARSAL_PARITY_FAILED');
  return Object.freeze({
    overallParity: report.overall_parity,
    dlaRoot: report.dla_root,
    specSha256: report.spec_data_sha256,
    tableCount: Object.keys(report.tables).length,
    totalEntries: report.quotas.total_entries,
    totalBytes: report.quotas.total_bytes,
    classARootsVerified: report.classes_summary.class_a_recomputable_roots.verified_count,
    classBHashesVerified: report.classes_summary.class_b_recomputable_content.verified_count,
    classCOpaqueReferences: report.classes_summary.class_c_opaque_references.reference_count
  });
}

function preflightReportDestination(reportPath, fsImpl) {
  ensureReportDirectory(path.dirname(reportPath), fsImpl);
  try {
    fsImpl.lstatSync(reportPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return;
    throw safeError('PRIVATE_REHEARSAL_REPORT_DESTINATION_UNREADABLE');
  }
  throw safeError('PRIVATE_REHEARSAL_REPORT_EXISTS');
}

function writePrivateReport(reportPath, report, fsImpl) {
  const parent = path.dirname(reportPath);
  ensureReportDirectory(parent, fsImpl);
  const flags = fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_WRONLY |
    fsImpl.constants.O_NOFOLLOW;
  const descriptor = fsImpl.openSync(reportPath, flags, FILE_MODE);
  const bytes = Buffer.from(`${JSON.stringify(report)}\n`, 'utf8');
  try {
    fsImpl.writeFileSync(descriptor, bytes);
    fsImpl.fsyncSync(descriptor);
  } catch (_) {
    fsImpl.closeSync(descriptor);
    fsImpl.unlinkSync(reportPath);
    throw safeError('PRIVATE_REHEARSAL_REPORT_WRITE_FAILED');
  }
  fsImpl.closeSync(descriptor);
  const stat = ensurePrivateRecordFile(reportPath, fsImpl);
  const dirFd = fsImpl.openSync(parent, fsImpl.constants.O_RDONLY);
  try {
    fsImpl.fsyncSync(dirFd);
  } finally {
    fsImpl.closeSync(dirFd);
  }
  return stat.size;
}

function ensureReportDirectory(directory, fsImpl) {
  const stat = fsImpl.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid() ||
      fsImpl.realpathSync(directory) !== directory) throw safeError('PRIVATE_REHEARSAL_REPORT_DIRECTORY_UNSAFE');
}

function ensurePrivateRecordFile(filePath, fsImpl) {
  const stat = fsImpl.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
      (stat.mode & 0o777) !== FILE_MODE) throw safeError('PRIVATE_REHEARSAL_REPORT_PERMISSIONS');
  return stat;
}

function normalizeRehearsalOptions(options = {}) {
  const { location, context, Database = DatabaseDefault, fs: fsImpl = fsDefault,
    repoRoot = path.resolve(__dirname, '../..'), python, reportPath = null, step = () => {} } = options;
  return { location, context, Database, fsImpl, repoRoot, python, reportPath, step };
}

async function rehearsePrivateCopy(options) {
  const { location, context, Database, fsImpl, repoRoot, python, reportPath, step } =
    normalizeRehearsalOptions(options);
  validateRehearsalInputs(location, context, fsImpl);
  if (reportPath) preflightReportDestination(reportPath, fsImpl);
  const originalHashBefore = await hashFile(location.sourcePath, fsImpl);
  if (originalHashBefore !== location.sourceSha256) throw safeError('PRIVATE_REHEARSAL_SOURCE_DIGEST_MISMATCH');
  const workspace = makeWorkspace(location, fsImpl);
  const dirs = makeWorkspaceDirs(workspace, fsImpl);
  const state = {
    location, phase: 'private-copy', snapshot: null, dla: null, r1: null, service: null,
    protectedRoots: { notesDir: dirs.notesDir, authDir: dirs.authDir, mediaDir: dirs.mediaDir }
  };
  try {
    const working = await createWorkingCopy({ location, context, dirs, Database, fsImpl, step });
    state.service = working.service;
    state.protectedRoots.authorityDir = working.authorityDir;
    const g2Snapshot = await createG2Snapshot({ working, dirs, Database, fsImpl, context, state });
    const exported = await exportHeldSnapshot({ ...g2Snapshot, ...working, context, Database, fsImpl, dirs, step });
    const restored = await restoreAndVerify({ exported, context, dirs, location, repoRoot, python, fsImpl, Database, state });
    const materialized = materializePrivateR1({ restored, dirs, Database, fsImpl, state });
    state.phase = 'r1-parity';
    const parity = auditMaterialized({ state, copy: working.copy });
    state.phase = 'source-recheck';
    const originalHashAfter = await hashFile(location.sourcePath, fsImpl);
    assertSourceUnchanged(originalHashBefore, originalHashAfter);
    const report = buildResult({ originalHashAfter, working, g2Snapshot, exported,
      verification: restored.verifier, materialized, parity });
    writeOptionalReport(reportPath, report, fsImpl);
    return Object.freeze({ report, workspacePath: workspace, originalCopyPath: location.sourcePath,
      archivePath: dirs.firstArchive, dlaPath: restored.dlaPath, r1Path: materialized.r1Path });
  } catch (error) {
    throw safeError(rehearsalFailureCode(error, state.phase, repoRoot));
  } finally {
    closeRehearsalHandles(state);
  }
}

async function runCli(argv = process.argv.slice(2), dependencies = {}) {
  const options = absoluteCliPaths(parseCli(argv), dependencies.cwd || process.cwd());
  return executeCli(options, dependencies, dependencies.fs || fsDefault);
}

function absoluteCliPaths(options, cwd) {
  return Object.fromEntries(Object.entries(options).map(([key, value]) => [key, path.resolve(cwd, value)]));
}

async function executeCli(options, dependencies, fsImpl) {
  // Reject an already-occupied destination before any input parsing or rehearsal work. This sits
  // outside the failure-report catch so an occupied path never triggers a second write attempt; the
  // final O_EXCL|O_NOFOLLOW write below remains the sole authority and cannot overwrite a racer.
  preflightReportDestination(options.report, fsImpl);
  try {
    const location = ensurePrivateRecord(options.location, fsImpl);
    const context = ensurePrivateRecord(options.context, fsImpl);
    const result = await rehearsePrivateCopy({ location, context, Database: dependencies.Database || DatabaseDefault,
      fs: fsImpl, repoRoot: dependencies.repoRoot || path.resolve(__dirname, '../..'),
      python: dependencies.python });
    writePrivateReport(options.report, result.report, fsImpl);
    return result.report;
  } catch (error) {
    const report = cliFailureReport(error);
    writePrivateReport(options.report, report, fsImpl);
    return report;
  }
}

function cliFailureReport(error) {
  return Object.freeze({ status: 'FAIL', error: error && error.code ? error.code : 'PRIVATE_REHEARSAL_FAILED' });
}

function parseCli(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const option = argv[index];
    const value = argv[index + 1];
    if (!['--location', '--context', '--report'].includes(option) || typeof value !== 'string' || !value) {
      throw safeError('PRIVATE_REHEARSAL_ARGUMENTS_INVALID');
    }
    values[option.slice(2)] = value;
  }
  if (!values.location || !values.context || !values.report) throw safeError('PRIVATE_REHEARSAL_ARGUMENTS_INVALID');
  return values;
}

module.exports = { rehearsePrivateCopy, runCli, parseCli };

if (require.main === module) {
  runCli().then(report => {
    process.stdout.write(`${JSON.stringify(report)}\n`);
    if (report.status !== 'PASS') process.exitCode = 1;
  }).catch(error => {
    process.stdout.write(`${JSON.stringify({ status: 'FAIL', error: error.code || 'PRIVATE_REHEARSAL_FAILED' })}\n`);
    process.exitCode = 1;
  });
}
