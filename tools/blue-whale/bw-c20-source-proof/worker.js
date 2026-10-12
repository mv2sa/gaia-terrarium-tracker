'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { NodeExecutionMeter } = require('./meter');
const { captureAuthorityDelta } = require('./capture');
const { seedJsonlState, captureJsonlDelta } = require('./jsonl');
const { seedFragments, stageDelta } = require('./fragments');
const { reconstructPoint } = require('./reconstruct');
const {
  createControlledFixture,
  openControlledFixture,
  exportFixtureState,
  applyFixtureDelta
} = require('./fixtures');
const { createFullPositiveProjection } = require('../bw-c20-synthetic-evaluation/projection');
const {
  runDlaBaselineControl,
  runFullZipBaselineControl,
  runClassABaselineControl
} = require('../bw-c20-synthetic-evaluation/baselines');
const { regularFile } = require('./integrity');
const { createSafetyError, normalizePath } = require('../bw-c20-synthetic-evaluation/safety');
const { updatePhysicalEngineViews, assembleRestoredArchive } = require('./engine-points');
const { verifySourceOracleIndependent } = require('./proof');

function contained(root, file) {
  const normRoot = normalizePath(path.resolve(root));
  const normFile = normalizePath(path.resolve(file));
  if (normFile !== normRoot && !normFile.startsWith(normRoot + '/')) {
    throw createSafetyError('WORKER_PATH_ESCAPE', `Worker path escapes fixture root: ${file}`);
  }
  let cursor = fs.existsSync(normFile) ? normFile : path.dirname(normFile);
  while (cursor !== normRoot) {
    if (fs.lstatSync(cursor).isSymbolicLink()) {
      throw createSafetyError('WORKER_PATH_SYMLINK', `Worker path contains a forbidden symlink: ${cursor}`);
    }
    cursor = path.dirname(cursor);
  }
  return normFile;
}

function initRawSourceJsonlStates({ sourceAppDir, context, incarnation }) {
  const rawStates = {};

  const careDir = path.join(sourceAppDir, 'care');
  if (fs.existsSync(careDir)) {
    for (const f of fs.readdirSync(careDir).sort()) {
      if (f.endsWith('.jsonl')) {
        const rel = path.posix.join('care', f);
        const sourceFile = path.join(careDir, f);
        const { state } = seedJsonlState({
          sourceFile,
          category: 'care',
          context,
          incarnation
        });
        rawStates[rel] = state;
      }
    }
  }

  const nDir = path.join(sourceAppDir, 'N');
  if (fs.existsSync(nDir)) {
    for (const tid of fs.readdirSync(nDir).sort()) {
      if (tid === 'keeper-continuity') continue;
      const obsDir = path.join(nDir, tid, 'observations');
      if (fs.existsSync(obsDir)) {
        for (const f of fs.readdirSync(obsDir).sort()) {
          if (f.endsWith('.jsonl')) {
            const rel = path.posix.join('N', tid, 'observations', f);
            const sourceFile = path.join(obsDir, f);
            const { state } = seedJsonlState({
              sourceFile,
              category: 'observations',
              context,
              incarnation
            });
            rawStates[rel] = state;
          }
        }
      }
    }
  }

  return rawStates;
}

function checkDatabaseSidecars(dbPath) {
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const journalPath = `${dbPath}-journal`;

  const sidecars = {
    wal_present: fs.existsSync(walPath),
    wal_size: fs.existsSync(walPath) ? fs.statSync(walPath).size : 0,
    shm_present: fs.existsSync(shmPath),
    journal_present: fs.existsSync(journalPath),
    journal_size: fs.existsSync(journalPath) ? fs.statSync(journalPath).size : 0
  };

  // Refuse active crash recovery / hot journal situation on read-only capture
  if (sidecars.journal_present && sidecars.journal_size > 0) {
    throw createSafetyError('DB_JOURNAL_RECOVERY_REQUIRED', `Hot journal detected on ${dbPath}; capture refused`);
  }

  return sidecars;
}

function hashFileOrDirectory(targetPath) {
  if (!fs.existsSync(targetPath)) return null;
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    return crypto.createHash('sha256').update(fs.readFileSync(targetPath)).digest('hex');
  }
  const hashes = [];
  for (const ent of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const full = path.join(targetPath, ent.name);
    hashes.push(ent.name + ':' + hashFileOrDirectory(full));
  }
  hashes.sort();
  return crypto.createHash('sha256').update(hashes.join('\n')).digest('hex');
}

async function runWorkerTask(config) {
  if (!config || typeof config !== 'object') {
    throw new TypeError('Worker configuration must be an object');
  }

  const root = fs.realpathSync(config.root);
  const meter = new NodeExecutionMeter();
  const before = process.resourceUsage();
  meter.start();

  let database = null;
  let result = null;

  try {
    const kind = config.kind;

    if (kind === 'fixture-bootstrap') {
      // Create fresh persistent on-disk controlled fixture
      const fixture = createControlledFixture({
        root: config.sourceRoot,
        scale: config.scale || 128
      });
      const fixtureState = exportFixtureState(fixture);
      fixture.close();

      result = {
        fixtureState
      };
    } else if (kind === 'writer-delta') {
      // Reopen persistent on-disk database on new writer connection
      const fixture = openControlledFixture(config.fixtureState);
      try {
        const deltaResult = applyFixtureDelta(fixture, config.deltaOptions || {});
        const updatedFixtureState = exportFixtureState(fixture);
        result = {
          witness: deltaResult.witness,
          pending: deltaResult.pending === true,
          expectedChanges: deltaResult.expectedChanges,
          overhead: deltaResult.overhead,
          updatedFixtureState
        };
      } finally {
        fixture.close();
      }
    } else if (kind === 'view-update') {
      result = updatePhysicalEngineViews(config);
    } else if (kind === 'assemble') {
      result = { archiveDir: assembleRestoredArchive(config) };
    } else if (kind === 'oracle') {
      result = verifySourceOracleIndependent(config);
    } else if (kind === 'control-clone') {
      result = require('./controls').cloneDatabaseForControl(config.dbPath, config.targetDir, config.label);
    } else if (kind === 'hash-source') {
      // Compute independent SHA-256 byte hashes of source DB, app files, and media
      const dbHash = hashFileOrDirectory(config.dbPath);
      const appHash = hashFileOrDirectory(config.appDir);
      const mediaHash = hashFileOrDirectory(config.mediaDir);

      result = {
        dbHash,
        appHash,
        mediaHash
      };
    } else if (kind === 'projection-prep') {
      database = new Database(config.dbPath, { readonly: true, fileMustExist: true });
      database.pragma('mmap_size = 0');
      database.pragma('query_only = ON');

      const projRes = createFullPositiveProjection({
        sourceAppDir: config.sourceAppDir,
        db: database,
        targetDir: config.targetDir
      });

      result = {
        fileCount: projRes.fileCount,
        tableStats: projRes.tableStats
      };
    } else if (kind === 'seed') {
      // 1. Seed fragments from positive projection
      const seedResult = seedFragments({
        projectionDir: config.projectionDir,
        mediaDir: config.mediaDir || null,
        targetDir: config.targetDir,
        context: config.context,
        cut: { ordinal: (config.cut && config.cut.ordinal !== undefined) ? config.cut.ordinal : 0, parentOrdinal: null },
        maxFragmentBytes: config.maxFragmentBytes
      });

      // 2. Initialize private RAW source jsonl states
      const rawJsonlStates = initRawSourceJsonlStates({
        sourceAppDir: config.sourceAppDir,
        context: config.context,
        incarnation: config.context.incarnation
      });

      result = {
        pointId: seedResult.pointId,
        descriptorSha256: seedResult.descriptorSha256,
        cut: seedResult.point.cut,
        captureState: seedResult.captureState,
        rawJsonlStates,
        accounting: seedResult.accounting
      };
    } else if (kind === 'delta' || kind === 'nochange') {
      const sidecars = checkDatabaseSidecars(config.dbPath);

      database = new Database(config.dbPath, { readonly: true, fileMustExist: true });
      database.pragma('mmap_size = 0');
      database.pragma('query_only = ON');

      const containedSourceRoots = {
        root: config.sourceRoot || root,
        appDir: config.sourceAppDir,
        mediaDir: config.mediaDir,
        dbPath: config.dbPath
      };

      // Routine authority capture (never skips witness / admission / schema / eligibility)
      const captureResult = captureAuthorityDelta({
        db: database,
        witness: config.witness,
        context: config.context,
        parentCut: config.parentCut,
        containedSourceRoots
      });

      const fileChanges = {};
      const updatedRawJsonlStates = { ...(config.rawJsonlStates || {}) };

      // Process file changes
      if (Array.isArray(config.witness.files)) {
        for (const file of config.witness.files) {
          const safeRel = file.relativePath;
          const fullPath = path.join(config.sourceAppDir, safeRel);

          if (file.category === 'care' || file.category === 'observations') {
            const rawState = updatedRawJsonlStates[safeRel];
            if (!rawState) {
              throw new Error(`Raw JSONL state missing for ${safeRel}`);
            }
            const rawDelta = captureJsonlDelta({
              sourceFile: fullPath,
              state: rawState,
              context: config.context,
              incarnation: config.context.incarnation
            });
            fileChanges[safeRel] = {
              category: file.category,
              operation: file.operation,
              fragments: rawDelta.fragments,
              supersedesEOF: rawDelta.supersedesEOF,
              nextState: rawDelta.nextState
            };
            updatedRawJsonlStates[safeRel] = rawDelta.nextState;
          } else if (file.category === 'profile' || file.category === 'continuity') {
            const bytes = fs.readFileSync(fullPath);
            fileChanges[safeRel] = {
              category: file.category,
              operation: 'replace',
              bytes
            };
          }
        }
      }

      // Process media changes
      const mediaBase = config.sourceRoot || root;
      const mediaChanges = [];
      if (Array.isArray(config.witness.media)) {
        for (const med of config.witness.media) {
          const fullPath = path.join(mediaBase, med.relativePath);
          const strippedRel = med.relativePath.replace(/^media\//, '');

          if (med.operation === 'delete') {
            mediaChanges.push({
              operation: 'delete',
              relativePath: strippedRel
            });
          } else {
            const bytes = fs.readFileSync(fullPath);
            const stat = fs.statSync(fullPath);
            mediaChanges.push({
              operation: (med.operation === 'create' || med.operation === 'add') ? 'add' : med.operation,
              relativePath: strippedRel,
              bytes,
              size: bytes.length,
              mtimeMs: Math.floor(stat.mtimeMs),
              mode: stat.mode & 0o777
            });
          }
        }
      }

      // Stage delta into archive
      const stageResult = stageDelta({
        targetDir: config.targetDir,
        parentPoint: config.parentPoint,
        context: config.context,
        witness: config.witness,
        tableChanges: captureResult.tableChanges,
        fileChanges,
        mediaChanges,
        state: config.parentState
      });

      result = {
        pointId: stageResult.pointId,
        descriptorSha256: stageResult.descriptorSha256,
        nextCut: captureResult.nextCut,
        nextState: stageResult.nextState,
        rawJsonlStates: updatedRawJsonlStates,
        sidecars,
        captureAccounting: captureResult.accounting,
        stageAccounting: stageResult.accounting
      };
    } else if (kind === 'reconstruct') {
      result = reconstructPoint({
        archiveDir: config.archiveDir,
        pointId: config.pointId,
        targetDir: config.targetDir,
        computeFileInventory: true
      });
    } else if (kind === 'dla') {
      result = await runDlaBaselineControl(config);
    } else if (kind === 'zip') {
      result = await runFullZipBaselineControl(config);
    } else if (kind === 'class-a') {
      database = new Database(config.dbPath, { readonly: true, fileMustExist: true });
      database.pragma('mmap_size = 0');
      database.pragma('query_only = ON');
      result = runClassABaselineControl({ db: database });
    } else {
      throw new Error(`Unknown worker task kind: ${kind}`);
    }

    result.worker_hash_bytes = meter.getMetrics().hashed_bytes;
    const after = process.resourceUsage();
    result.worker_resources = {
      user_cpu_us: after.userCPUTime - before.userCPUTime,
      system_cpu_us: after.systemCPUTime - before.systemCPUTime,
      max_rss_kib: after.maxRSS,
      fs_read_operations: after.fsRead - before.fsRead,
      fs_write_operations: after.fsWrite - before.fsWrite
    };

    return result;
  } finally {
    meter.stop();
    if (database) {
      database.close();
    }
  }
}

async function main(configPath, allocatedRoot) {
  if (!configPath || !fs.existsSync(configPath)) {
    throw new Error(`Worker config file not found: ${configPath}`);
  }
  regularFile(configPath);
  const { deserializeCheckpoint, serializeCheckpoint } = require('./checkpoint');
  const config = deserializeCheckpoint(fs.readFileSync(configPath, 'utf8'));
  if (!allocatedRoot || fs.realpathSync(allocatedRoot) !== config.root) throw new Error('WORKER_ROOT_BINDING_MISMATCH');
  const root = fs.realpathSync(allocatedRoot);
  require('./process').validateWorkerConfigPaths(root, config);
  contained(root, configPath);
  const output = contained(root, config.output);

  for (const key of ['dbPath', 'scratchDir', 'projectionDir', 'sourceAppDir', 'targetDir', 'archiveDir', 'sourceRoot', 'mediaDir']) {
    if (config[key]) contained(root, config[key]);
  }

  const result = await runWorkerTask(config);
  fs.writeFileSync(output, serializeCheckpoint(result), { flag: 'wx', mode: 0o600 });
}

if (require.main === module) {
  main(process.argv[2], process.argv[3]).catch(err => {
    console.error(`Worker error: ${/^[A-Z0-9_]+$/.test(err.code || '') ? err.code : 'RESEARCH_WORKER_FAILED'}`);
    process.exitCode = 1;
  });
}

module.exports = {
  contained,
  initRawSourceJsonlStates,
  checkDatabaseSidecars,
  hashFileOrDirectory,
  runWorkerTask,
  main
};
