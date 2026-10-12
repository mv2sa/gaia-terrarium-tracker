'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { exportDla } = require('../../../lib/sensor-authority-dla');
const { TABLES, DESCRIPTORS } = require('../../../lib/sensor-authority-dla/archive-contract');
const { readSourceRows, validateSourceInventory } = require('../../../lib/sensor-authority-dla/source-spec');
const { encodeRow } = require('../../../lib/sensor-authority-dla/codec');
const { sha256 } = require('../../../lib/sensor-authority-dla/evidence');
const { exportLogicalSeriesMetadataV2 } = require('../../../lib/sensor-logical-series-v2-export');
const { canonicalBytes } = require('../../../lib/sensor-logical-series-canonical');
const {
  EXPORT_OWNER,
  EXPORT_TYPE,
  EXPORT_SCOPE,
  CONTRACT_VERSION,
  canonicalExportRecoveryMetadata
} = require('../../../lib/sensor-logical-authority-export-canonical');
const { createZipStream } = require('../../../lib/archive-helper');
const { NodeExecutionMeter } = require('./meter');
const { normalizePath } = require('./safety');

const CANONICAL_OP_ID = '00000000-0000-4000-8000-000000000090';
const CANONICAL_JOB_ID = '00000000-0000-4000-8000-000000000091';

function independentTableRoot(database, table) {
  const descriptor = DESCRIPTORS[table];
  const count = database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).safeIntegers(true).get().count;
  function frame(hash, marker, bytes) {
    const data = Buffer.from(bytes);
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(data.length));
    hash.update(marker).update(size).update(data);
  }
  const root = crypto.createHash('sha256');
  frame(root, 'D', 'GAIA_DLA_TABLE_V1');
  frame(root, 'M', table);
  const countBytes = Buffer.alloc(8);
  countBytes.writeBigUInt64BE(count);
  frame(root, 'C', countBytes);
  for (const row of readSourceRows(database, descriptor)) {
    const hash = crypto.createHash('sha256');
    frame(hash, 'D', 'GAIA_DLA_ROW_V1');
    const cells = encodeRow(row, descriptor.projectedColumns);
    cells.forEach((cell, i) => {
      frame(hash, 'K', descriptor.projectedColumns[i].name);
      const bytes = cell[0] === 'N'
        ? Buffer.alloc(0)
        : Buffer.from(cell[1], cell[0] === 'I' ? 'utf8' : cell[0] === 'R' ? 'hex' : 'base64');
      frame(hash, cell[0], bytes);
    });
    frame(root, 'H', hash.digest());
  }
  return root.digest('hex');
}

function prepareDlaCoordinatorLock(dbPath) {
  const sourceDb = new Database(dbPath);
  sourceDb.pragma('mmap_size = 0');

  const recoveryMeta = canonicalExportRecoveryMetadata({
    contract_version: CONTRACT_VERSION,
    operation_id: CANONICAL_OP_ID,
    job_id: CANONICAL_JOB_ID
  });

  sourceDb.prepare(`
    INSERT OR REPLACE INTO sensor_writer_coordinator (
      singleton, operation_id, owner, type, scope, phase, started_at_ms, heartbeat_at_ms, recovery_metadata
    ) VALUES (1, ?, ?, ?, ?, 'held', ?, ?, ?)
  `).run(
    CANONICAL_OP_ID,
    EXPORT_OWNER,
    EXPORT_TYPE,
    EXPORT_SCOPE,
    Date.now(),
    Date.now(),
    recoveryMeta.text
  );

  sourceDb.close();
}

async function runDlaBaselineControl({ dbPath, scratchDir, terrariums = ['terra'], phaseName = 'seed', sourcePrepared = false }) {
  // Fixture setup OUTSIDE measurement window
  if (!sourcePrepared) prepareDlaCoordinatorLock(dbPath);

  const dlaScratchDir = path.join(scratchDir, `baseline-dla-${phaseName}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dlaScratchDir, { mode: 0o700, recursive: true });

  const snapshotPath = path.join(dlaScratchDir, 'snapshot.sqlite');
  const dlaOutputDir = path.join(dlaScratchDir, 'dla-output');
  fs.mkdirSync(dlaOutputDir, { mode: 0o700, recursive: true });

  const meter = new NodeExecutionMeter();
  meter.start();

  const startTime = Date.now();
  let pagesCopied = 0;

  const sourceDb = new Database(dbPath, { readonly: true, fileMustExist: true });
  sourceDb.pragma('mmap_size = 0');
  sourceDb.pragma('query_only=ON');

  const context = {
    source_fingerprint: sha256('synthetic snapshot'),
    snapshot_time: new Date().toISOString(),
    export_operation_id: CANONICAL_OP_ID,
    app_version: '1.2.3',
    terrariums
  };

  const companionBytes = canonicalBytes(exportLogicalSeriesMetadataV2({
    database: sourceDb,
    assertV10Schema: () => validateSourceInventory(sourceDb),
    transact: callback => sourceDb.transaction(callback).deferred(),
    fail: (code, message) => { throw new Error(`${code}: ${message}`); },
    sha256,
    canonicalBytes,
    now: () => Date.parse(context.snapshot_time)
  }));

  // 1. Perform SQLite backup copy
  const backupRes = await sourceDb.backup(snapshotPath, {
    progress: ({ totalPages, remainingPages }) => {
      pagesCopied = totalPages - remainingPages;
      return 1000;
    }
  });
  if (backupRes && backupRes.totalPages) {
    pagesCopied = backupRes.totalPages;
  }
  fs.chmodSync(snapshotPath, 0o600);
  sourceDb.close();

  // 2. Open readonly snapshot and execute exportDla
  const snapshotDb = new Database(snapshotPath, { readonly: true });
  snapshotDb.pragma('query_only = ON');

  const expectedCoordinator = snapshotDb.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();

  const exportResult = exportDla({
    database: snapshotDb,
    outputDir: dlaOutputDir,
    context,
    companionBytes,
    expectedCoordinator,
    fs,
    Database
  });

  snapshotDb.close();
  const durationMs = Date.now() - startTime;
  meter.stop();

  let stagedBytes = 0;
  for (const f of exportResult.stagedFiles) {
    stagedBytes += f.size;
  }

  // Retain output directory in dlaScratchDir for forensics

  return {
    baselineType: 'sqlite-backup-api-dla',
    durationMs,
    pagesCopied,
    dlaTablesCount: exportResult.sensorAuthority.tables.length,
    stagedFilesCount: exportResult.stagedFiles.length,
    stagedBytes,
    hashedBytes: meter.getMetrics().hashed_bytes
  };
}

async function runFullZipBaselineControl({ projectionDir, scratchDir, phaseName = 'seed' }) {
  const zipScratchDir = path.join(scratchDir, `baseline-zip-${phaseName}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(zipScratchDir, { mode: 0o700, recursive: true });

  const zipPath = path.join(zipScratchDir, 'regenerated-archive.zip');
  const entries = [];
  let inventoryBytes = 0;

  function walk(currentDir) {
    if (!fs.existsSync(currentDir)) return;
    for (const ent of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const full = path.join(currentDir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const normBase = normalizePath(path.resolve(projectionDir));
        const normFull = normalizePath(path.resolve(full));
        const rel = normFull.slice(normBase.length + 1);
        const stat = fs.statSync(full);
        inventoryBytes += stat.size;
        entries.push({
          name: rel,
          filePath: full
        });
      }
    }
  }

  walk(projectionDir);

  const meter = new NodeExecutionMeter();
  meter.start();

  const startTime = Date.now();

  await new Promise((resolve, reject) => {
    try {
      const zipStream = createZipStream(entries);
      const hash = crypto.createHash('sha256');
      const outStream = fs.createWriteStream(zipPath, { mode: 0o600 });
      zipStream.on('data', chunk => {
        hash.update(chunk);
      });
      zipStream.pipe(outStream);
      outStream.on('finish', () => {
        const digest = hash.digest('hex');
        resolve(digest);
      });
      outStream.on('error', reject);
      zipStream.on('error', reject);
    } catch (err) {
      reject(err);
    }
  });

  const durationMs = Date.now() - startTime;
  meter.stop();

  const zipStat = fs.statSync(zipPath);

  // Retain zip path in scratch dir

  return {
    baselineType: 'regenerated-full-zip',
    durationMs,
    entriesCount: entries.length,
    inventoryBytes,
    zipSizeBytes: zipStat.size,
    hashedBytes: meter.getMetrics().hashed_bytes
  };
}

function runClassABaselineControl({ db }) {
  const startTime = Date.now();
  let totalRows = 0;
  const tableRoots = {};

  for (const table of TABLES) {
    const root = independentTableRoot(db, table);
    const count = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
    totalRows += count;
    tableRoots[table] = { root, count };
  }

  const durationMs = Date.now() - startTime;

  return {
    baselineType: 'class-a-historical-root',
    durationMs,
    totalTables: TABLES.length,
    totalRowsScanned: totalRows,
    tableRoots
  };
}

module.exports = {
  CANONICAL_OP_ID,
  CANONICAL_JOB_ID,
  independentTableRoot,
  prepareDlaCoordinatorLock,
  runDlaBaselineControl,
  runFullZipBaselineControl,
  runClassABaselineControl
};
