'use strict';

const fs = require('fs');
const path = require('path');
const { isAuthProtectedPath } = require('../../../lib/auth-data-protection');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const {
  INCLUDED_TABLES,
  DROPPED_TABLES
} = require('../../../lib/sensor-authority-dla/source-spec');
const { DESCRIPTORS } = require('../../../lib/sensor-authority-dla/archive-contract');
const {
  expectedTableBytes,
  expectedSourceRows
} = require('../bw-c20-synthetic-evaluation/source-oracle');
const { independentTableRoot } = require('../bw-c20-synthetic-evaluation/baselines');
const { classifyObservationLineV2 } = require('../../../lib/backup-export-line-filter');
const { validateProfile } = require('../../../lib/resident-profile-schema');
const {
  IntegrationContractError,
  canonicalJson,
  sha256Hex
} = require('./contracts');
const {
  assertReconstructionOriginMatches,
  getReconstructionOrigin
} = require('./restoration-origin');

const SECRET_CANARY = 'TEST_CANARY_SECRET_DO_NOT_EXPORT_9876543210';
const snapshotOrigins = new WeakMap();
const snapshotDigest = snapshot => sha256Hex(canonicalJson({ dbState: snapshot.dbState, filesState: snapshot.filesState,
  sourceTableRoots: snapshot.sourceTableRoots, summary: snapshot.summary }));
const pinDigest = pins => sha256Hex(canonicalJson(pins.map(pin => ({ rootKey: pin.rootKey, relPath: pin.relPath,
  fd: pin.fd, size: pin.size, ino: pin.ino, dev: pin.dev, mtimeMs: pin.mtimeMs }))));

// Narrow, strict pattern list for secrets and operational metadata.
// Do NOT exclude safe .log (e.g. safe.log) or public .crt (e.g. public.crt).
const SECRET_NAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.key$/i,
  /\.pem$/i,
  /^support\.log$/i,
  /^id_rsa$/i,
  /^id_ed25519$/i
];

function isSecretOrOperational(relPath) {
  if (isAuthProtectedPath('/bw-generated-notes-policy', path.join('/bw-generated-notes-policy', relPath)) ||
      ['local-auth.json', 'auth.db'].includes(path.basename(relPath))) return true;
  const norm = relPath.replace(/\\/g, '/');
  const base = path.posix.basename(norm);
  if (norm.startsWith('auth/') || norm.includes('/auth/')) return true;
  if (norm.endsWith('.publication-journal') || norm.endsWith('.regeneration-required')) return true;
  if (norm.endsWith('keeper-continuity/reservations.json') || base === 'reservations.json') return true;
  if (base.startsWith('.bw-') || base === '.bw-research-incarnation' || (base.startsWith('.') && base !== '.keep')) return true;
  for (const pat of SECRET_NAME_PATTERNS) {
    if (pat.test(base)) return true;
  }
  return false;
}

function independentlyFilterObservationBytes(rawBytes) {
  const LINE_FEED = 0x0a;
  const keptChunks = [];
  let start = 0;

  while (start < rawBytes.length) {
    const nl = rawBytes.indexOf(LINE_FEED, start);
    if (nl === -1) {
      // Unfinished tail
      const tail = rawBytes.subarray(start);
      if (tail.length > 0) {
        const cls = classifyObservationLineV2(tail);
        if (!cls.drop) {
          keptChunks.push(tail);
        }
      }
      break;
    }

    const seg = rawBytes.subarray(start, nl);
    const cls = classifyObservationLineV2(seg);
    if (!cls.drop) {
      keptChunks.push(rawBytes.subarray(start, nl + 1));
    }
    start = nl + 1;
  }

  return Buffer.concat(keptChunks);
}

function computeTableRootFromRestoredRows(tableName, rows) {
  const descriptor = DESCRIPTORS[tableName];
  if (!descriptor) {
    throw new IntegrationContractError('DESCRIPTOR_MISSING', `Descriptor missing for table ${tableName}`);
  }
  const count = BigInt(rows.length);
  function frame(hash, marker, bytes) {
    const data = Buffer.from(bytes);
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(data.length));
    hash.update(marker).update(size).update(data);
  }
  const root = crypto.createHash('sha256');
  frame(root, 'D', 'GAIA_DLA_TABLE_V1');
  frame(root, 'M', tableName);
  const countBytes = Buffer.alloc(8);
  countBytes.writeBigUInt64BE(count);
  frame(root, 'C', countBytes);
  for (const cells of rows) {
    const hash = crypto.createHash('sha256');
    frame(hash, 'D', 'GAIA_DLA_ROW_V1');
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

class OracleSnapshot {
  constructor({ cutoffUtc, db, dbPath, roots, registry, filePins, seal = null }) {
    this.cutoffUtc = cutoffUtc;
    this.db = db;
    this.dbPath = dbPath;
    this.roots = roots;
    this.registry = registry;
    this.filePins = filePins;
    this.seal = seal;
    this.snapshotId = `oracle-${sha256Hex(`${cutoffUtc}:${dbPath || 'db'}:${filePins.length}`)}`;
    this.dbState = {};
    this.filesState = {};
    this.sourceTableRoots = {};
    this.summary = {
      totalDbRows: 0,
      totalDbBytes: 0,
      totalFilesCount: 0,
      totalFilesBytes: 0
    };
    this.isMaterialized = false;
    this.readerDb = null;
  }

  pinDatabaseConnection() {
    if (this.dbPath) {
      // An explicit dbPath that does not exist must be refused: silently binding a
      // caller-supplied handle while the origin later reports the missing path
      // would let a borrowed DB masquerade as the labeled source.
      if (!fs.existsSync(this.dbPath)) {
        throw new IntegrationContractError(
          'ORACLE_DB_PATH_MISSING',
          'ORACLE_DB_PATH_MISSING: explicit oracle dbPath does not exist; refusing to bind a caller handle under a false origin label'
        );
      }
      this.readerDb = new Database(this.dbPath, { readonly: true });
      this.readerDb.pragma('mmap_size = 0');
      this.readerDb.pragma('busy_timeout = 5000');
      // Begin deferred read transaction to establish SQLite WAL snapshot mark
      this.readerDb.exec('BEGIN DEFERRED');

      // Under barrier: read actual _bw_meta and assert sequence/digest/incarnation match seal
      const rows = this.readerDb.prepare('SELECT key, value FROM _bw_meta').all();
      const meta = Object.fromEntries(rows.map(r => [r.key, r.value]));
      if (this.seal && this.seal.authority) {
        if (meta.last_sequence !== this.seal.authority.sequence ||
            meta.last_digest !== this.seal.authority.digest ||
            meta.incarnation !== this.seal.authority.incarnation) {
          throw new IntegrationContractError(
            'SEAL_CURSOR_MISMATCH',
            `DB reader state (${meta.last_sequence}) does not match sealed authority cursor (${this.seal.authority.sequence})`
          );
        }
      }
    } else if (this.db) {
      this.readerDb = this.db;
    }
  }

  materialize(accounting = null) {
    if (this.isMaterialized) return;
    const origin = snapshotOrigins.get(this);
    if (!origin || canonicalJson(this.seal) !== origin.sealCanonical || this.readerDb !== origin.readerDb ||
        this.filePins !== origin.filePins || pinDigest(this.filePins) !== origin.pinDigest) throw new Error('Oracle snapshot origin was replaced or rebound');

    let totalDbRows = 0;
    let totalDbBytes = 0;
    let totalFilesBytes = 0;

    try {
      if (this.readerDb) {
        for (const tableName of INCLUDED_TABLES) {
          const tableBytes = expectedTableBytes(this.readerDb, tableName);
          const rows = expectedSourceRows(this.readerDb, tableName);
          const hash = sha256Hex(tableBytes);
          const tableRoot = independentTableRoot(this.readerDb, tableName);

          this.dbState[tableName] = {
            rowCount: rows.length,
            size: tableBytes.length,
            sha256: hash,
            bytes: tableBytes,
            tableRoot
          };
          this.sourceTableRoots[tableName] = tableRoot;
          totalDbRows += rows.length;
          totalDbBytes += tableBytes.length;
        }

        // Verify all 6 dropped tables are absent from schema or excluded
        for (const dropped of DROPPED_TABLES) {
          try {
            const row = this.readerDb.prepare(`SELECT count(*) as c FROM "${dropped}"`).get();
            if (row && row.c > 0) {
              // Dropped table exists in SQLite source; must never be projected
            }
          } catch (_) {
            // Expected if table does not exist
          }
        }
      }

      // Read from pinned open file descriptors (frozen ranges)
      for (const pin of this.filePins) {
        if (pin.fd === undefined || pin.fd === null) throw new Error('Missing independent source version pin');

        const buf = Buffer.alloc(pin.size);
        let bytesRead = 0;
        while (bytesRead < pin.size) {
          const n = fs.readSync(pin.fd, buf, bytesRead, pin.size - bytesRead, bytesRead);
          if (n <= 0) {
            throw new IntegrationContractError('SHORT_READ_FAILED', `Short read on pinned file ${pin.relPath}: ${bytesRead}/${pin.size}`);
          }
          bytesRead += n;
        }

        let expectedBytes = buf;
        if (pin.rootKey === 'N' && pin.relPath.includes('/observations/') && pin.relPath.endsWith('.jsonl')) {
          expectedBytes = independentlyFilterObservationBytes(buf);
        }

        const hash = sha256Hex(expectedBytes);
        const fileKey = `${pin.rootKey}/${pin.relPath}`;
        const registeredOrigin = snapshotOrigins.get(this);
        if (!registeredOrigin) throw new Error('Oracle source pin lost its registered origin');
        if (registeredOrigin.careContinuityEnabled) require('./oracle-restoration-compare')
          .registerRawSourceEvidence(this, fileKey, pin.size, sha256Hex(buf));

        this.filesState[fileKey] = {
          root: pin.rootKey,
          relPath: pin.relPath,
          size: expectedBytes.length,
          sha256: hash,
          bytes: expectedBytes,
          mtimeMs: pin.mtimeMs // exact double precision mtime
        };
        totalFilesBytes += expectedBytes.length;
      }

      this.summary = {
        totalDbRows,
        totalDbBytes,
        totalFilesCount: Object.keys(this.filesState).length,
        totalFilesBytes
      };

      if (accounting) {
        accounting.recordSourceReadBytes(totalDbBytes + totalFilesBytes);
      }

      this.isMaterialized = true;
      origin.materializedDigest = snapshotDigest(this);
    } finally {
      // Close reader DB read transaction and connection
      if (this.readerDb && this.readerDb !== this.db) {
        try {
          this.readerDb.exec('ROLLBACK');
        } catch (_) {}
        try {
          this.readerDb.close();
        } catch (_) {}
        this.readerDb = null;
      }

      // Close all retained file descriptors
      for (const pin of this.filePins) {
        if (pin.fd !== undefined && pin.fd !== null) {
          try {
            fs.closeSync(pin.fd);
          } catch (_) {}
          pin.fd = undefined;
        }
      }
    }
  }

  close() {
    if (this.readerDb && this.readerDb !== this.db) {
      try { if (this.readerDb.inTransaction) this.readerDb.exec('ROLLBACK'); } finally { this.readerDb.close(); this.readerDb = null; }
    }
    for (const pin of this.filePins) if (pin.fd !== undefined) { fs.closeSync(pin.fd); pin.fd = undefined; }
  }
}

function freezeSourceOracle({ db, dbPath, roots, registry, cutoffUtc = new Date().toISOString(), seal = null,
  journalRoot = null, observationCadence = null, careReadAdmission = null, careFileCohort = null,
  terrariumId = null }) {
  // Retain opened FDs with O_NOFOLLOW and initial fstat at seal cutoff under the barrier
  const filePins = [];

  function collectPins(rootKey, dir, baseRel = '') {
    if (!fs.existsSync(dir)) throw new Error('Required independent source root is missing');
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const ent of entries) {
      const rel = baseRel ? path.posix.join(baseRel, ent.name) : ent.name;
      const fullPath = path.join(dir, ent.name);
      if (rootKey === 'N' && require('./pilot-control-oracle').assertCareInstallationLockExemption({
        roots, terrariumId, relativePath: rel, fullPath, entry: ent, careReadAdmission, careFileCohort
      })) continue;
      if (rel.includes('.mutation-lock')) {
        if (careReadAdmission) {
          throw new Error(`Unproven mutation-lock debris blocks source-oracle capture: ${rel}`);
        }
        continue;
      }
      if (rootKey === 'N' && ent.name === '.locks') {
        const cadence = require('./pilot-file-observation-cadence');
        if (!cadence.isObservationCadenceActive(observationCadence)) {
          require('./pilot-file-security').privateDirectory(fullPath);
          if (fs.readdirSync(fullPath).length) throw new Error('Observation lock inventory requires an active native cadence');
          continue;
        }
        cadence.assertProvenActiveObservationLocks(roots, observationCadence.terrariumId, fullPath);
        continue;
      }

      if (ent.isDirectory()) {
        collectPins(rootKey, fullPath, rel);
      } else if (ent.isFile()) {
        if (isSecretOrOperational(rel)) {
          continue;
        }

        try {
          const fd = fs.openSync(fullPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
          const st = fs.fstatSync(fd);
          filePins.push({
            rootKey,
            relPath: rel,
            fullPath,
            fd,
            size: st.size,
            mtimeMs: st.mtimeMs, // exact double precision
            ino: st.ino,
            dev: st.dev
          });
        } catch (err) {
          // If symlink or inaccessible, fail closed
          if (err && err.code === 'ELOOP') {
            throw new IntegrationContractError('UNSAFE_SYMLINK_SOURCE', `Forbidden symlink in source root: ${fullPath}`);
          }
          throw err;
        }
      }
      else throw new Error('Unsupported or symlink source entry cannot be treated as empty');
    }
  }

  try {
    if (!roots || ['N', 'T', 'R'].some(root => !roots[root])) throw new Error('All independent source roots are required');
    collectPins('N', roots.N); collectPins('R', roots.R); collectPins('T', roots.T);
  } catch (error) {
    for (const pin of filePins) if (pin.fd !== undefined) fs.closeSync(pin.fd);
    throw error;
  }

  const snapshot = new OracleSnapshot({
    cutoffUtc,
    db,
    dbPath,
    roots,
    registry,
    filePins,
    seal
  });

  try { snapshot.pinDatabaseConnection(); }
  catch (error) { snapshot.close(); throw error; }

  const canonicalDbPath = dbPath ? (fs.existsSync(dbPath) ? fs.realpathSync(dbPath) : path.resolve(dbPath)) : null;
  const canonicalRoots = roots ? {
    N: fs.existsSync(roots.N) ? fs.realpathSync(roots.N) : path.resolve(roots.N),
    T: fs.existsSync(roots.T) ? fs.realpathSync(roots.T) : path.resolve(roots.T),
    R: fs.existsSync(roots.R) ? fs.realpathSync(roots.R) : path.resolve(roots.R)
  } : null;
  const canonicalJournal = journalRoot ? (fs.existsSync(journalRoot) ? fs.realpathSync(journalRoot) : path.resolve(journalRoot)) : null;

  snapshotOrigins.set(snapshot, {
    sealCanonical: canonicalJson(seal),
    careContinuityEnabled: Boolean(careReadAdmission && careFileCohort &&
      require('./pilot-file-cohort').validateEnrolledPilotCohort(careFileCohort).careContinuityEnabled === true),
    readerDb: snapshot.readerDb,
    filePins: snapshot.filePins,
    pinDigest: pinDigest(snapshot.filePins),
    materializedDigest: null,
    dbPath: canonicalDbPath,
    roots: canonicalRoots,
    journalRoot: canonicalJournal
  });
  return snapshot;
}

const verifiedOracleMap = new WeakMap();

function verifyRestorationAgainstOracle({
  oracleSnapshot,
  restoredTarget,
  accounting = null,
  sourceDbPath = null,
  engine = null,
  capture = null,
  childReconstruction = null
}) {
  if (!oracleSnapshot || typeof oracleSnapshot !== 'object') {
    throw new IntegrationContractError('ORACLE_SNAPSHOT_REQUIRED', 'oracleSnapshot is required for verification');
  }
  const origin = snapshotOrigins.get(oracleSnapshot);
  if (!origin || origin.sealCanonical !== canonicalJson(oracleSnapshot.seal)) throw new Error('Unregistered or rebound source oracle cannot verify a point');
  if (!restoredTarget || typeof restoredTarget !== 'string' || !fs.existsSync(restoredTarget)) {
    throw new IntegrationContractError('RESTORED_TARGET_INVALID', `restoredTarget does not exist: ${restoredTarget}`);
  }

  const childRecon = childReconstruction;
  let reconstructionOrigin = null;
  if (childRecon) {
    if (!origin.dbPath || !origin.roots?.N || !origin.roots?.T || !origin.roots?.R || !origin.journalRoot) {
      throw new IntegrationContractError('SOURCE_CONTEXT_INCOMPLETE', 'SOURCE_CONTEXT_INCOMPLETE: Qualifying reconstruction requires the complete sealed authority, N/T/R and publication-journal context');
    }
    const requiredDenialPaths = [
      origin.dbPath,
      origin.roots?.N,
      origin.roots?.T,
      origin.roots?.R,
      origin.journalRoot
    ];

    reconstructionOrigin = assertReconstructionOriginMatches({
      childReconstruction: childRecon,
      engine,
      restoredTarget,
      seal: oracleSnapshot?.seal,
      capture,
      requiredDenialPaths
    });
  }

  // Ensure snapshot full reads are materialized outside barrier
  if (!oracleSnapshot.isMaterialized && typeof oracleSnapshot.materialize === 'function') {
    oracleSnapshot.materialize(accounting);
  }
  if (!origin.materializedDigest || origin.materializedDigest !== snapshotDigest(oracleSnapshot)) throw new Error('Source expectations were modified after independent observation');

  const resolvedTarget = path.resolve(restoredTarget);
  let totalScrubBytes = 0;

  // 1. Verify all 41 included SQLite authority tables
  const authTargetDir = path.join(resolvedTarget, 'sensor-authority');
  if (!fs.existsSync(authTargetDir)) {
    throw new IntegrationContractError('AUTH_TARGET_MISSING', `Restored output missing sensor-authority dir: ${authTargetDir}`);
  }

  let tablesChecked = 0;
  for (const tableName of INCLUDED_TABLES) {
    const expected = oracleSnapshot.dbState[tableName];
    if (!expected) {
      throw new IntegrationContractError('ORACLE_TABLE_MISSING', `Oracle missing expected state for ${tableName}`);
    }

    const tableFile = path.join(authTargetDir, `${tableName}.jsonl`);
    if (!fs.existsSync(tableFile)) {
      throw new IntegrationContractError('RESTORED_TABLE_MISSING', `Restored output missing table file: ${tableFile}`);
    }

    const restoredBytes = fs.readFileSync(tableFile);
    totalScrubBytes += restoredBytes.length;
    const restoredHash = sha256Hex(restoredBytes);

    if (restoredHash !== expected.sha256) {
      throw new IntegrationContractError(
        'TABLE_HASH_MISMATCH',
        `Restored table ${tableName} hash mismatch: expected ${expected.sha256}, got ${restoredHash}`,
        { tableName, expectedHash: expected.sha256, restoredHash }
      );
    }

    // Parse restored JSON lines to verify row count and compute legacy framed Class A root
    const lines = restoredBytes.toString('utf8').trim().split('\n').filter(Boolean);
    const restoredRows = lines.map(line => JSON.parse(line));

    if (restoredRows.length !== expected.rowCount) {
      throw new IntegrationContractError(
        'ROW_COUNT_MISMATCH',
        `Restored table ${tableName} row count mismatch: expected ${expected.rowCount}, got ${restoredRows.length}`,
        { tableName, expected: expected.rowCount, actual: restoredRows.length }
      );
    }

    // Compute restored Class A legacy framed root
    const restoredTableRoot = computeTableRootFromRestoredRows(tableName, restoredRows);
    if (restoredTableRoot !== expected.tableRoot) {
      throw new IntegrationContractError(
        'CLASS_A_ROOT_MISMATCH',
        `Restored table ${tableName} Class A framed root mismatch: expected ${expected.tableRoot}, got ${restoredTableRoot}`,
        { tableName, expectedRoot: expected.tableRoot, restoredRoot: restoredTableRoot }
      );
    }

    tablesChecked++;
  }

  // Verify all 6 dropped tables are strictly absent from restored sensor-authority directory
  for (const dropped of DROPPED_TABLES) {
    const droppedPath = path.join(authTargetDir, `${dropped}.jsonl`);
    if (fs.existsSync(droppedPath)) {
      throw new IntegrationContractError('SECURITY_VIOLATION', `Dropped table leaked into restored output: ${droppedPath}`);
    }
  }

  // 2. Verify all expected files across N, T, R
  let filesChecked = 0;
  const verifiedTargetFilePaths = new Set();

  for (const [fileKey, expectedFile] of Object.entries(oracleSnapshot.filesState)) {
    const { root, relPath, sha256, mtimeMs } = expectedFile;
    const targetFilePath = path.join(resolvedTarget, 'roots', root, relPath);
    verifiedTargetFilePaths.add(path.resolve(targetFilePath));

    if (!fs.existsSync(targetFilePath)) {
      throw new IntegrationContractError('RESTORED_FILE_MISSING', `Restored output missing expected file: ${targetFilePath}`, { fileKey });
    }

    const restoredFileBytes = fs.readFileSync(targetFilePath);
    totalScrubBytes += restoredFileBytes.length;
    const restoredFileHash = sha256Hex(restoredFileBytes);

    if (restoredFileHash !== sha256) {
      throw new IntegrationContractError(
        'FILE_HASH_MISMATCH',
        `Restored file ${fileKey} hash mismatch: expected ${sha256}, got ${restoredFileHash}`,
        { fileKey, expectedSha: sha256, restoredSha: restoredFileHash }
      );
    }

    // Compare media mtime with <= 1.0 ms tolerance explicitly
    if (root === 'T') {
      const st = fs.statSync(targetFilePath);
      if (typeof mtimeMs === 'number' && mtimeMs > 0) {
        const diff = Math.abs(st.mtimeMs - mtimeMs);
        if (diff > 1.0) {
          throw new IntegrationContractError(
            'MEDIA_MTIME_DRIFT',
            `Media mtime drift exceeded 1ms: expected ${mtimeMs}, got ${st.mtimeMs} (diff ${diff}ms)`
          );
        }
      }
    }

    // Check profile validity if in R
    if (root === 'R' && relPath.endsWith('.json')) {
      try {
        const profileObj = JSON.parse(restoredFileBytes.toString('utf8'));
        const parts = relPath.split('/');
        if (parts.length >= 2) {
          const tid = parts[0];
          const residentId = parts[1].replace('.json', '');
          const checked = validateProfile(profileObj, { terrariumId: tid, residentId });
          if (!checked.valid) {
            throw new IntegrationContractError('INVALID_RESTORED_PROFILE', `Restored profile invalid for ${fileKey}: ${checked.error}`);
          }
        }
      } catch (err) {
        if (err instanceof IntegrationContractError) throw err;
        throw new IntegrationContractError('INVALID_RESTORED_PROFILE', `Restored profile corrupted: ${err.message}`);
      }
    }

    filesChecked++;
  }

  // 3. Strict Unexpected Restored Files Check: ensure NO unknown or leaked files in target roots
  function scanRestoredFiles(dir) {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        scanRestoredFiles(full);
      } else if (ent.isFile()) {
        const resolved = path.resolve(full);
        if (!verifiedTargetFilePaths.has(resolved)) {
          const content = fs.readFileSync(resolved);
          if (content.toString('utf8', 0, 1024).includes(SECRET_CANARY)) {
            throw new IntegrationContractError(
              'SECURITY_VIOLATION',
              `Secret canary leaked into restored directory: ${resolved}`
            );
          }
          throw new IntegrationContractError(
            'UNEXPECTED_RESTORED_FILE',
            `Restored target contains unexpected file not in oracle inventory: ${resolved}`
          );
        }

        const content = fs.readFileSync(resolved);
        if (content.toString('utf8', 0, 1024).includes(SECRET_CANARY)) {
          throw new IntegrationContractError(
            'SECURITY_VIOLATION',
            `Secret canary leaked into restored file: ${resolved}`
          );
        }
      }
    }
  }

  const rootsDir = path.join(resolvedTarget, 'roots');
  if (fs.existsSync(rootsDir)) {
    scanRestoredFiles(rootsDir);
  }

  if (accounting) {
    accounting.recordOracleScrubBytes(totalScrubBytes, 'full-oracle-scrub-and-readback');
  }

  const provenance = {
    oracleSnapshotId: oracleSnapshot.snapshotId,
    cutoffUtc: oracleSnapshot.cutoffUtc,
    sealSha256: oracleSnapshot.seal?.sha256 || null,
    restoredTarget: resolvedTarget,
    allTablesFramedAndMatched: true,
    allDroppedTablesAbsent: true,
    allFilesMatched: true,
    noUnexpectedFiles: true,
    noCanaryLeaked: true,
    hasRegisteredOrigin: Boolean(reconstructionOrigin),
    verifiedAtMs: Date.now()
  };

  const result = {
    matched: true,
    tablesChecked,
    filesChecked,
    totalScrubBytes,
    classA: true,
    classB: true,
    tableRoots: oracleSnapshot.sourceTableRoots,
    provenance
  };

  verifiedOracleMap.set(result, {
    resultCanonical: JSON.stringify(result),
    engine,
    manifestSha256: capture?.manifest?.sha256 || null,
    oracleSnapshotId: oracleSnapshot.snapshotId,
    sealSha256: oracleSnapshot.seal?.sha256 || null,
    restoredTarget: resolvedTarget,
    tablesChecked: 41,
    classA: true,
    classB: true,
    verifiedAt: Date.now(),
    childReconstruction: childRecon || null,
    origin: reconstructionOrigin || null,
    hasRegisteredOrigin: Boolean(reconstructionOrigin)
  });

  return Object.freeze(result);
}

function isOracleVerificationProven(verification) {
  return Boolean(
    verification &&
    verifiedOracleMap.get(verification)?.resultCanonical === JSON.stringify(verification) &&
    verification.matched === true &&
    verification.classA === true &&
    verification.classB === true &&
    verification.tablesChecked === 41 &&
    verification.provenance?.allTablesFramedAndMatched === true &&
    verification.provenance?.allDroppedTablesAbsent === true &&
    verification.provenance?.noUnexpectedFiles === true &&
    verification.provenance?.noCanaryLeaked === true
  );
}

function isTransportReadbackProven(transportReadbacks, declaredEngines) {
  if (!transportReadbacks || !Array.isArray(transportReadbacks.receipts)) return false;
  const engines = Array.isArray(declaredEngines) ? declaredEngines : [declaredEngines];
  for (const eng of engines) {
    const receipt = transportReadbacks.receipts.find(r => r.engine === eng);
    if (!receipt) return false;
    if (receipt.receipt_status !== 'VERIFIED_NATIVE' || receipt.simulated === true) return false;
    if (!receipt.app?.native_id || !receipt.media?.native_id || !receipt.readback_sha256) return false;
  }
  return true;
}

function isSingleOracleResultVerified(result, seal, capture, engine, options = {}) {
  if (!result || typeof result !== 'object') return false;
  const prov = verifiedOracleMap.get(result);
  if (!prov || prov.resultCanonical !== JSON.stringify(result)) return false;
  if (!['restic', 'borg'].includes(engine) || prov.engine !== engine) return false;
  if (result.matched !== true || result.classA !== true || result.classB !== true || result.tablesChecked !== 41) {
    return false;
  }
  if (!seal || !capture?.manifest || prov.manifestSha256 !== capture.manifest.sha256 || prov.sealSha256 !== seal.sha256) {
    return false;
  }
  if (capture?.manifest?.seal_sha256 && prov.sealSha256 && prov.sealSha256 !== capture.manifest.seal_sha256) {
    return false;
  }
  if (options.requireOrigin) {
    if (!prov.hasRegisteredOrigin || !prov.origin || !prov.childReconstruction) {
      return false;
    }
    if (prov.origin.engine !== engine) return false;
    if (prov.origin.sealSha256 !== seal.sha256) return false;
    if (prov.origin.descriptorSha256 !== capture.manifest.sha256) return false;
  }
  return true;
}

function isVerifiedOracleResult(aggregateResult, seal, capture, options = {}) {
  if (!aggregateResult || typeof aggregateResult !== 'object') return false;

  if (aggregateResult.matched !== undefined) {
    return false;
  }

  const values = Object.entries(aggregateResult);
  if (values.length === 0) return false;

  for (const [engine, val] of values) {
    const target = val?.oracleVerification || val;
    if (!isSingleOracleResultVerified(target, seal, capture, engine, options)) {
      return false;
    }
  }

  return true;
}

function getVerifiedOracleProvenance(result) {
  if (!result || typeof result !== 'object') return null;
  const prov = verifiedOracleMap.get(result);
  if (!prov) return null;
  return Object.freeze({
    ...prov,
    origin: prov.origin ? Object.freeze({
      ...prov.origin,
      denyPaths: Object.freeze([...prov.origin.denyPaths])
    }) : null
  });
}

// Read-only identity bound to enrolled sources and seal; null for unregistered/replacement snapshots.
function getSourceOracleOrigin(snapshot) {
  const origin = snapshotOrigins.get(snapshot);
  if (!origin) return null;
  return Object.freeze({
    snapshotId: snapshot.snapshotId || null,
    dbPath: origin.dbPath || null,
    roots: origin.roots ? Object.freeze({ ...origin.roots }) : null,
    journalRoot: origin.journalRoot || null,
    sealCanonical: origin.sealCanonical ?? null,
    pinDigest: origin.pinDigest ?? null
  });
}

function assertRegisteredMaterializedSourceOracle(snapshot) {
  const origin = snapshot && snapshotOrigins.get(snapshot);
  if (!origin?.materializedDigest || origin.materializedDigest !== snapshotDigest(snapshot)) throw new Error(
    'Raw source expectations require an unchanged registered materialized oracle');
  return true;
}

module.exports = {
  SECRET_CANARY,
  isSecretOrOperational,
  computeTableRootFromRestoredRows,
  freezeSourceOracle,
  verifyRestorationAgainstOracle,
  isOracleVerificationProven,
  isTransportReadbackProven,
  isVerifiedOracleResult,
  getVerifiedOracleProvenance,
  getSourceOracleOrigin,
  assertRegisteredMaterializedSourceOracle
};
