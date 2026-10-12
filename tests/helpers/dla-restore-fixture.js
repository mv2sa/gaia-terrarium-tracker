'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createPositiveClosureFixture } = require('./dla-closure-fixture');
const { createSensorLogicalSeriesV2Domain } = require('../../lib/sensor-logical-series-v2-domain');
const { canonicalBytes } = require('../../lib/sensor-logical-series-canonical');
const { createSensorAuthorityService } = require('../../lib/services/sensor-authority');
const { snapshotLogicalAuthorityForExport } = require('../../lib/sensor-logical-authority-export-maintenance');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { exportDla } = require('../../lib/sensor-authority-dla/export');

const OPERATION_ID = '00000000-0000-4000-8000-000000000090';
const EXPORT_JOB_ID = '00000000-0000-4000-8000-000000000091';
const RESTORE_JOB_ID = '11111111-2222-4aaa-8bbb-555566667777';
const ARCHIVE_SHA256 = 'a'.repeat(64);
const CONTEXT = Object.freeze({
  source_fingerprint: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  snapshot_time: '2030-01-01T00:00:00.000Z',
  export_operation_id: OPERATION_ID,
  app_version: '1.2.3',
  terrariums: ['terra']
});

async function createDlaRestoreFixture() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dla-restore-fixture-'));
  fs.chmodSync(tmpRoot, 0o700);
  const authorityRoot = path.join(tmpRoot, 'authority-root');
  fs.mkdirSync(authorityRoot, { mode: 0o700 });
  const liveAuthDir = path.join(authorityRoot, 'authority');
  fs.mkdirSync(liveAuthDir, { mode: 0o700 });
  const sourcePath = path.join(liveAuthDir, 'source.sqlite');
  const fixture = createPositiveClosureFixture();
  await fixture.v10Db.backup(sourcePath);
  fs.chmodSync(sourcePath, 0o600);
  const snapshotParent = path.join(tmpRoot, 'snapshot-parent');
  fs.mkdirSync(snapshotParent, { mode: 0o700 });
  const config = { enabled: true, runtimeSchema: 'v10', authorityDir: liveAuthDir, dbPath: sourcePath };
  const service = createSensorAuthorityService({
    config,
    openStore: () => new Database(sourcePath),
    hashPayload: hashSensorPayload,
    readCredentialSecret: () => Buffer.alloc(32),
    randomBytes: size => Buffer.alloc(size, 1),
    validateTerrarium: () => true,
    now: () => 1000
  });
  const sourceDb = await snapshotLogicalAuthorityForExport({
    config, service, Database, fs,
    operationId: OPERATION_ID, jobId: EXPORT_JOB_ID, snapshotParent
  });
  const expectedCoordinator = sourceDb.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
  const companionBytes = canonicalBytes(createSensorLogicalSeriesV2Domain({
    database: fixture.v10Db,
    now: () => Date.parse(CONTEXT.snapshot_time)
  }).exportLogicalSeriesMetadataV2());
  const exportDir = path.join(tmpRoot, 'export-out');
  fs.mkdirSync(exportDir, { mode: 0o700 });
  const exportResult = exportDla({
    database: sourceDb, outputDir: exportDir, context: CONTEXT, companionBytes,
    expectedCoordinator, fs, Database
  });
  const stagedFiles = new Map();
  for (const file of exportResult.stagedFiles) stagedFiles.set(file.path, fs.readFileSync(file.filePath));
  let recoveryRoot;
  let notesDir;
  let authDir;
  function startRequest() {
    recoveryRoot = path.join(tmpRoot, `rec-root-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    notesDir = path.join(tmpRoot, `notes-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    authDir = path.join(tmpRoot, `auth-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(recoveryRoot, { mode: 0o700 });
    fs.mkdirSync(notesDir, { mode: 0o700 });
    fs.mkdirSync(authDir, { mode: 0o700 });
    return {
      recoveryRoot,
      notesDir,
      authDir,
      protectedRoots: { authorityDir: liveAuthDir, notesDir, authDir }
    };
  }
  function createChunkReader(overrides = {}) {
    return async entryPath => {
      if (Object.hasOwn(overrides, entryPath)) {
        const value = overrides[entryPath];
        return typeof value === 'function' ? value() : value;
      }
      const data = stagedFiles.get(entryPath);
      if (!data) throw Object.assign(new Error(`Entry not found: ${entryPath}`), { code: 'ENOENT' });
      return data;
    };
  }
  function cleanup() {
    if (sourceDb?.close) sourceDb.close();
    fixture.dlaDb.close();
    fixture.v10Db.close();
    if (fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  return {
    tmpRoot,
    liveAuthDir,
    fixture,
    sourceDb,
    exportedManifest: exportResult.sensorAuthority,
    stagedFiles,
    startRequest,
    createChunkReader,
    cleanup,
    validJobId: RESTORE_JOB_ID,
    validArchiveSha: ARCHIVE_SHA256
  };
}

module.exports = { createDlaRestoreFixture };
