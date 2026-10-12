'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createPositiveClosureFixture } = require('../../../tests/helpers/dla-closure-fixture');
const { createSensorLogicalSeriesV2Domain } = require('../../../lib/sensor-logical-series-v2-domain');
const { canonicalBytes } = require('../../../lib/sensor-logical-series-canonical');
const { createSensorAuthorityService } = require('../../../lib/services/sensor-authority');
const { snapshotLogicalAuthorityForExport } = require('../../../lib/sensor-logical-authority-export-maintenance');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');
const { exportDla } = require('../../../lib/sensor-authority-dla');
const { sha256 } = require('../../../lib/sensor-authority-dla/evidence');

async function main() {
  const targetDir = path.resolve(__dirname);
  const sourceDbPath = path.join(targetDir, 'source.sqlite');
  const dlaDbPath = path.join(targetDir, 'dla.sqlite');
  const archiveDir = path.join(targetDir, 'archive');

  // Clean existing
  if (fs.existsSync(sourceDbPath)) fs.unlinkSync(sourceDbPath);
  if (fs.existsSync(dlaDbPath)) fs.unlinkSync(dlaDbPath);
  if (fs.existsSync(archiveDir)) fs.rmSync(archiveDir, { recursive: true, force: true });
  fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(archiveDir, 0o700);

  const OP = '00000000-0000-4000-8000-000000000090';
  const JOB = '00000000-0000-4000-8000-000000000091';
  const context = {
    source_fingerprint: sha256('synthetic snapshot'),
    snapshot_time: '2030-01-01T00:00:00.000Z',
    export_operation_id: OP,
    app_version: '1.2.3',
    terrariums: ['terra']
  };

  const fixture = createPositiveClosureFixture();

  // Save DLA database
  await fixture.dlaDb.backup(dlaDbPath);

  // Setup snapshot for source export
  const authorityRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dla-fixture-gen-'));
  fs.chmodSync(authorityRoot, 0o700);
  const authorityDir = path.join(authorityRoot, 'authority');
  fs.mkdirSync(authorityDir, { mode: 0o700 });
  const authorityDbPath = path.join(authorityDir, 'source.sqlite');
  await fixture.v10Db.backup(authorityDbPath);
  fs.chmodSync(authorityDbPath, 0o600);

  // Save source.sqlite as our test source db
  await fixture.v10Db.backup(sourceDbPath);

  const snapshotParent = fs.mkdtempSync(path.join(authorityRoot, 'snapshot-'));
  fs.chmodSync(snapshotParent, 0o700);
  const config = { enabled: true, runtimeSchema: 'v10', authorityDir, dbPath: authorityDbPath };
  const service = createSensorAuthorityService({
    config,
    openStore: () => new Database(authorityDbPath),
    hashPayload: hashSensorPayload,
    readCredentialSecret: () => Buffer.alloc(32),
    randomBytes: size => Buffer.alloc(size, 1),
    validateTerrarium: () => true,
    now: () => 1000
  });

  const sourceSnapshot = await snapshotLogicalAuthorityForExport({
    config,
    service,
    Database,
    fs,
    operationId: OP,
    jobId: JOB,
    snapshotParent
  });

  const expectedCoordinator = sourceSnapshot.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
  const companionBytes = canonicalBytes(createSensorLogicalSeriesV2Domain({
    database: fixture.v10Db,
    now: () => Date.parse(context.snapshot_time)
  }).exportLogicalSeriesMetadataV2());

  const exportResult = exportDla({
    database: sourceSnapshot,
    outputDir: archiveDir,
    context,
    companionBytes,
    expectedCoordinator,
    fs,
    Database
  });

  console.log('Generated fixtures successfully:');
  console.log(' - Source DB:', sourceDbPath);
  console.log(' - DLA DB:', dlaDbPath);
  console.log(' - Archive dir:', archiveDir);
  console.log(' - dla_root:', exportResult.sensorAuthority.dla_root);
  console.log(' - Staged files:', exportResult.stagedFiles.length);

  // Clean up
  sourceSnapshot.close();
  fixture.dlaDb.close();
  fixture.v10Db.close();
  fs.rmSync(authorityRoot, { recursive: true, force: true });
}

main().catch(err => {
  console.error('Fixture generation failed:', err);
  process.exit(1);
});
