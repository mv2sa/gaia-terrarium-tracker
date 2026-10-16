'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { stageSensorAuthorityExport } = require('../../../lib/backup-sensor-authority-export');
const { createSensorLogicalAuthorityExportMaintenance } = require('../../../lib/sensor-logical-authority-export-maintenance');
const { createSensorAuthorityService } = require('../../../lib/services/sensor-authority');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');
const { classifyObservationLineV2 } = require('../../../lib/backup-export-line-filter');
const { isAuthProtectedPath, isMisplacedSecretPath } = require('../../../lib/auth-data-protection');
const { classifyNotesPath, DAILY_OBSERVATION_REGEX } = require('../../../lib/backup-v2-categories');
const { safeSourceRead, measureTreeLogicalBytes } = require('./pilot-snapshot-io');

const DEFAULT_MAX_FILE_BYTES = 52428800; // 50 MiB
const DEFAULT_MAX_TOTAL_BYTES = 536870912; // 512 MiB
const DEFAULT_MAX_TOTAL_ENTRIES = 5000;
const DEFAULT_MAX_TIME_MS = 120000; // 2 minutes
const LINE_FEED = 0x0a;

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function filterObservationBytes(inputBuf) {
  if (!Buffer.isBuffer(inputBuf)) {
    inputBuf = Buffer.from(inputBuf);
  }

  const keptChunks = [];
  let start = 0;
  const len = inputBuf.length;

  while (start < len) {
    const newlineIdx = inputBuf.indexOf(LINE_FEED, start);
    let lineBytes;
    let hasNewline = true;

    if (newlineIdx === -1) {
      lineBytes = inputBuf.subarray(start);
      hasNewline = false;
      start = len;
    } else {
      lineBytes = inputBuf.subarray(start, newlineIdx);
      hasNewline = true;
      start = newlineIdx + 1;
    }

    const classification = classifyObservationLineV2(lineBytes);
    if (!classification.drop) {
      keptChunks.push(lineBytes);
      if (hasNewline) {
        keptChunks.push(Buffer.from([LINE_FEED]));
      }
    }
  }

  return Buffer.concat(keptChunks);
}

function validatePositiveFiniteLimit(value, defaultValue, name) {
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw Object.assign(
      new Error(`Invalid limit for ${name}: ${value} must be a positive finite number`),
      { code: 'BACKUP_V2_INVALID_LIMIT', category: 'quota' }
    );
  }
  return value;
}

async function captureSnapshotCut({
  fixture,
  cutOrdinal,
  scratchDir,
  limits = {},
  signal,
  onProgress
}) {
  const startTime = Date.now();

  // Validate positive finite limits strictly - never default zero or negative!
  const maxFileBytes = validatePositiveFiniteLimit(limits.maxFileBytes, DEFAULT_MAX_FILE_BYTES, 'maxFileBytes');
  const maxTotalBytes = validatePositiveFiniteLimit(limits.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES, 'maxTotalBytes');
  const maxEntries = validatePositiveFiniteLimit(limits.maxEntries, DEFAULT_MAX_TOTAL_ENTRIES, 'maxEntries');
  const maxTimeMs = validatePositiveFiniteLimit(limits.maxTimeMs, DEFAULT_MAX_TIME_MS, 'maxTimeMs');

  const resolvedLimits = { maxFileBytes, maxTotalBytes, maxEntries, maxTimeMs };

  if (!fixture || typeof fixture !== 'object') {
    throw new Error('captureSnapshotCut requires a valid fixture object');
  }

  // Preflight required backup roots and authority DB existence
  if (!fixture.roots || !fixture.roots.N || !fixture.roots.R || !fixture.roots.T || !fixture.dbPath) {
    throw Object.assign(new Error('Missing required fixture roots or authority dbPath'), {
      code: 'BACKUP_V2_MISSING_ROOT',
      category: 'missing_root'
    });
  }

  for (const [key, rootPath] of Object.entries(fixture.roots)) {
    if (!fs.existsSync(rootPath)) {
      throw Object.assign(new Error(`Missing required root directory: ${key} (${rootPath})`), {
        code: 'BACKUP_V2_MISSING_ROOT',
        category: 'missing_root'
      });
    }
  }

  if (!fs.existsSync(fixture.dbPath)) {
    throw Object.assign(new Error(`Missing required sensor authority database: ${fixture.dbPath}`), {
      code: 'BACKUP_V2_MISSING_ROOT',
      category: 'missing_root'
    });
  }

  // Preflight registry & terrarium IDs
  const registry = fixture.registry;
  if (!registry || !Array.isArray(registry.terrariums) || registry.terrariums.length === 0) {
    throw Object.assign(new Error('Invalid or missing terrariums registry in fixture'), {
      code: 'BACKUP_V2_INVALID_REGISTRY',
      category: 'registry'
    });
  }

  const registeredIds = new Set(registry.terrariums.map(t => t && t.id).filter(Boolean));
  if (!Array.isArray(fixture.terrariumIds) || fixture.terrariumIds.length === 0) {
    throw Object.assign(new Error('Fixture has no declared terrariumIds'), {
      code: 'BACKUP_V2_INVALID_REGISTRY',
      category: 'registry'
    });
  }

  for (const tid of fixture.terrariumIds) {
    if (!registeredIds.has(tid)) {
      throw Object.assign(new Error(`Explicit terrarium ID ${tid} is not present in registry`), {
        code: 'BACKUP_V2_UNREGISTERED_TERRARIUM',
        category: 'registry'
      });
    }
  }

  // Preflight scratch directory writable and statfs check
  const resolvedScratch = path.resolve(scratchDir);
  ensureDir(resolvedScratch);

  if (typeof fs.statfsSync === 'function') {
    try {
      const sfs = fs.statfsSync(resolvedScratch);
      const freeBytes = Number(sfs.bavail) * Number(sfs.bsize);
      if (freeBytes < maxTotalBytes && freeBytes < 10 * 1024 * 1024) {
        throw Object.assign(new Error(`Insufficient scratch space: ${freeBytes} available`), {
          code: 'BACKUP_V2_LIMIT_EXCEEDED',
          category: 'storage'
        });
      }
    } catch (err) {
      if (err.code === 'BACKUP_V2_LIMIT_EXCEEDED') throw err;
    }
  }

  const stageDir = path.join(resolvedScratch, 'staging', `cut-${cutOrdinal}`);
  if (fs.existsSync(stageDir)) {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
  const appViewDir = path.join(stageDir, 'app');
  const mediaViewDir = path.join(stageDir, 'media');
  const dlaStageDir = path.join(stageDir, 'dla-export');

  ensureDir(appViewDir);
  ensureDir(mediaViewDir);
  ensureDir(dlaStageDir);

  // Accounting state
  const state = {
    inputReadBytes: 0,
    outputWriteBytes: 0,
    totalEntries: 0
  };

  let peakScratchBytes = 0;
  const fileHashes = {};
  const allRelativePaths = [];
  const mediaRelationships = [];

  function recordAndWriteFile(destPath, relPath, bytes, isMedia = false) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Capture aborted by signal'), {
        code: 'BACKUP_V2_ABORTED',
        category: 'abort'
      });
    }

    if (Date.now() - startTime > maxTimeMs) {
      throw Object.assign(new Error(`Capture execution timed out after ${Date.now() - startTime}ms`), {
        code: 'BACKUP_V2_TIMEOUT',
        category: 'timeout'
      });
    }

    // Output write quota checks BEFORE writing!
    if (state.totalEntries + 1 > maxEntries) {
      throw Object.assign(new Error(`Entry count quota exceeded: ${state.totalEntries + 1} > max ${maxEntries}`), {
        code: 'BACKUP_V2_LIMIT_EXCEEDED',
        category: 'quota'
      });
    }

    if (bytes.length > maxFileBytes) {
      throw Object.assign(new Error(`File size quota exceeded for ${relPath}: ${bytes.length} > max ${maxFileBytes}`), {
        code: 'BACKUP_V2_LIMIT_EXCEEDED',
        category: 'quota'
      });
    }

    if (state.outputWriteBytes + bytes.length > maxTotalBytes) {
      throw Object.assign(new Error(`Total output bytes quota exceeded: ${state.outputWriteBytes + bytes.length} > max ${maxTotalBytes}`), {
        code: 'BACKUP_V2_LIMIT_EXCEEDED',
        category: 'quota'
      });
    }

    state.totalEntries++;
    state.outputWriteBytes += bytes.length;

    ensureDir(path.dirname(destPath));
    fs.writeFileSync(destPath, bytes, { mode: 0o600 });

    const hash = sha256Hex(bytes);
    fileHashes[relPath] = hash;
    allRelativePaths.push(relPath);

    if (isMedia) {
      mediaRelationships.push({ path: relPath, size: bytes.length, sha256: hash });
    }

    if (typeof onProgress === 'function') {
      onProgress({
        phase: 'file',
        path: relPath,
        bytes: bytes.length,
        totalEntries: state.totalEntries,
        outputWriteBytes: state.outputWriteBytes,
        inputReadBytes: state.inputReadBytes
      });
    }
  }

  let guard = null;
  const openedDbs = [];
  let writerPauseStart = 0;
  let writerPauseMs = 0;
  let workError = null;
  let result = null;

  try {
    // 1. Acquire fixture quiesce guard FIRST before any source reading!
    writerPauseStart = Date.now();
    guard = fixture.quiesce();

    if (signal?.aborted) {
      throw Object.assign(new Error('Capture aborted by signal'), {
        code: 'BACKUP_V2_ABORTED',
        category: 'abort'
      });
    }

    // 2. Obtain frozen expectations while guard is held
    const expected = fixture.expectedAtCut(cutOrdinal);

    // 3. Safe, bounded preflight of declared resident profiles and required files under quiesce
    for (const tid of fixture.terrariumIds) {
      const baselineFile = path.join(fixture.roots.N, tid, 'enclosure_baseline.json');
      if (!fs.existsSync(baselineFile)) {
        throw Object.assign(new Error(`Missing required enclosure_baseline.json for terrarium ${tid}`), {
          code: 'BACKUP_V2_MISSING_REQUIRED_FILE',
          category: 'missing_required'
        });
      }

      const baselineRaw = safeSourceRead({
        srcPath: baselineFile,
        relPath: `roots/N/${tid}/enclosure_baseline.json`,
        containingRoot: fixture.roots.N,
        limits: resolvedLimits,
        state,
        signal,
        startTime
      });

      let baseline;
      try {
        baseline = JSON.parse(baselineRaw.toString('utf8'));
      } catch (err) {
        throw Object.assign(new Error(`Malformed enclosure_baseline.json for terrarium ${tid}: ${err.message}`), {
          code: 'BACKUP_V2_MALFORMED_REQUIRED_FILE',
          category: 'malformed_file'
        });
      }

      if (Array.isArray(baseline.residents)) {
        for (const resident of baseline.residents) {
          if (resident && resident.id) {
            const profilePath = path.join(fixture.roots.R, tid, `${resident.id}.json`);
            if (!fs.existsSync(profilePath)) {
              throw Object.assign(new Error(`Missing declared resident profile: roots/R/${tid}/${resident.id}.json`), {
                code: 'BACKUP_V2_MISSING_PROFILE',
                category: 'missing_profile'
              });
            }
          }
        }
      }

      // Check required care ledgers
      for (const careName of ['resident-weights.jsonl', 'resident-lengths.jsonl']) {
        const careFile = path.join(fixture.roots.N, tid, 'care', careName);
        if (!fs.existsSync(careFile)) {
          throw Object.assign(new Error(`Missing required care ledger roots/N/${tid}/care/${careName}`), {
            code: 'BACKUP_V2_MISSING_REQUIRED_FILE',
            category: 'missing_required'
          });
        }
      }

      // Check required observations directory and at least one observation file
      const obsDir = path.join(fixture.roots.N, tid, 'observations');
      if (!fs.existsSync(obsDir)) {
        throw Object.assign(new Error(`Missing required observations directory for terrarium ${tid}`), {
          code: 'BACKUP_V2_MISSING_REQUIRED_FILE',
          category: 'missing_required'
        });
      }
      const obsFiles = fs.readdirSync(obsDir).filter(f => DAILY_OBSERVATION_REGEX.test(f));
      if (obsFiles.length === 0) {
        throw Object.assign(new Error(`No daily observation files found in roots/N/${tid}/observations`), {
          code: 'BACKUP_V2_MISSING_REQUIRED_FILE',
          category: 'missing_required'
        });
      }

      // Check required camera directory
      const camDir = path.join(fixture.roots.T, tid, 'camera');
      if (!fs.existsSync(camDir)) {
        throw Object.assign(new Error(`Missing required camera directory for terrarium ${tid}`), {
          code: 'BACKUP_V2_MISSING_REQUIRED_FILE',
          category: 'missing_required'
        });
      }
    }

    // 4. Stage sensor authority via genuine stageSensorAuthorityExport with maintenance
    const authDir = fixture.authorityDir || path.dirname(fixture.dbPath);
    const authorityService = createSensorAuthorityService({
      config: { enabled: true, authorityDir: authDir, dbPath: fixture.dbPath, runtimeSchema: 'v10' },
      openStore: () => {
        const opened = new Database(fixture.dbPath);
        openedDbs.push(opened);
        return opened;
      },
      hashPayload: hashSensorPayload,
      validateTerrarium: (tid) => registeredIds.has(tid),
      now: () => Date.now()
    });

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config: { enabled: true, authorityDir: authDir, dbPath: fixture.dbPath, runtimeSchema: 'v10' },
      service: authorityService,
      Database,
      fs,
      notesDir: fixture.roots.N,
      mediaDir: fixture.roots.T,
      drainBudgetMs: 5000,
      pollIntervalMs: 10
    });

    const stagedDla = await stageSensorAuthorityExport({
      scratchDir: dlaStageDir,
      canonicalSelection: { categories: ['sensor_authority'] },
      registry: fixture.registry,
      ports: {
        sensorAuthorityMaintenance: maintenance,
        quotaRules: { maxFileBytes, maxTotalBytes }
      }
    });

    // Check maxTimeMs after DB stage
    if (Date.now() - startTime > maxTimeMs) {
      throw Object.assign(new Error(`Capture timed out after DB stage: ${Date.now() - startTime}ms`), {
        code: 'BACKUP_V2_TIMEOUT',
        category: 'timeout'
      });
    }

    // Measure scratch peak after DLA staging
    peakScratchBytes = Math.max(peakScratchBytes, measureTreeLogicalBytes(stageDir));

    // Copy staged DLA files to appViewDir/sensor-authority/ under bounded accounting
    const appAuthorityDir = path.join(appViewDir, 'sensor-authority');
    ensureDir(appAuthorityDir);

    for (const f of stagedDla.stagedFiles) {
      const relPath = f.path.startsWith('sensor-authority/') ? f.path : `sensor-authority/${f.path}`;
      const dest = path.join(appViewDir, relPath);
      const fileBytes = safeSourceRead({
        srcPath: f.filePath,
        relPath,
        containingRoot: dlaStageDir,
        limits: resolvedLimits,
        state,
        signal,
        startTime
      });
      recordAndWriteFile(dest, relPath, fileBytes, false);
    }

    // 5. Project allowlisted roots/N
    const nRoot = fixture.roots.N;
    const terraJson = path.join(nRoot, 'terrariums.json');
    if (fs.existsSync(terraJson)) {
      const b = safeSourceRead({
        srcPath: terraJson,
        relPath: 'roots/N/terrariums.json',
        containingRoot: nRoot,
        limits: resolvedLimits,
        state,
        signal,
        startTime
      });
      recordAndWriteFile(path.join(appViewDir, 'roots/N/terrariums.json'), 'roots/N/terrariums.json', b, false);
    }

    const contFile = path.join(nRoot, 'keeper-continuity', 'events.json');
    if (fs.existsSync(contFile)) {
      const b = safeSourceRead({
        srcPath: contFile,
        relPath: 'roots/N/keeper-continuity/events.json',
        containingRoot: nRoot,
        limits: resolvedLimits,
        state,
        signal,
        startTime
      });
      recordAndWriteFile(path.join(appViewDir, 'roots/N/keeper-continuity/events.json'), 'roots/N/keeper-continuity/events.json', b, false);
    }

    // Traverse terrarium directories in N
    for (const tid of fixture.terrariumIds) {
      const tDir = path.join(nRoot, tid);
      if (!fs.existsSync(tDir)) continue;

      function scanNotesDir(dir, relSub) {
        if (!fs.existsSync(dir)) return;
        for (const item of fs.readdirSync(dir)) {
          if (item.startsWith('.')) continue;
          const fullPath = path.join(dir, item);
          const currentRelSub = relSub ? `${relSub}/${item}` : item;
          const relInNotes = `${tid}/${currentRelSub}`;

          const stat = fs.lstatSync(fullPath);
          if (stat.isDirectory()) {
            if (isAuthProtectedPath(nRoot, fullPath) || isMisplacedSecretPath(relInNotes, nRoot)) {
              continue;
            }
            scanNotesDir(fullPath, currentRelSub);
          } else if (stat.isFile() || stat.isSymbolicLink()) {
            if (isAuthProtectedPath(nRoot, fullPath) || isMisplacedSecretPath(relInNotes, nRoot)) {
              continue;
            }

            const classification = classifyNotesPath(relInNotes, {
              registry: fixture.registry,
              selectedIds: fixture.terrariumIds
            });

            if (classification.kind === 'excluded') {
              continue;
            }

            const relPath = `roots/N/${tid}/${currentRelSub}`;
            const destPath = path.join(appViewDir, relPath);

            // SAFE SOURCE READ: handles regular, lstat, O_NOFOLLOW fd, root containment,
            // fstat identity, max file size bounds, and RAW input bytes charged.
            const rawBytes = safeSourceRead({
              srcPath: fullPath,
              relPath,
              containingRoot: nRoot,
              limits: resolvedLimits,
              state,
              signal,
              startTime
            });

            if (classification.category === 'observations') {
              const filtered = filterObservationBytes(rawBytes);
              recordAndWriteFile(destPath, relPath, filtered, false);
            } else {
              recordAndWriteFile(destPath, relPath, rawBytes, false);
            }
          }
        }
      }

      scanNotesDir(tDir, '');
    }

    // 6. Project allowlisted roots/R
    const rRoot = fixture.roots.R;
    for (const tid of fixture.terrariumIds) {
      const tDir = path.join(rRoot, tid);
      if (!fs.existsSync(tDir)) continue;
      for (const item of fs.readdirSync(tDir)) {
        if (item.startsWith('.') || !item.endsWith('.json')) continue;
        const fullPath = path.join(tDir, item);
        const relPath = `roots/R/${tid}/${item}`;
        if (isMisplacedSecretPath(relPath, rRoot)) continue;

        const b = safeSourceRead({
          srcPath: fullPath,
          relPath,
          containingRoot: rRoot,
          limits: resolvedLimits,
          state,
          signal,
          startTime
        });
        recordAndWriteFile(path.join(appViewDir, relPath), relPath, b, false);
      }
    }

    // 7. Project allowlisted roots/T (into mediaViewDir)
    const tRoot = fixture.roots.T;
    for (const tid of fixture.terrariumIds) {
      const camDir = path.join(tRoot, tid, 'camera');
      if (!fs.existsSync(camDir)) continue;
      for (const item of fs.readdirSync(camDir)) {
        if (item.startsWith('.') || item.endsWith('.mp4') || item.endsWith('.avi') || item.endsWith('.tmp')) {
          continue;
        }
        const fullPath = path.join(camDir, item);
        const relPath = `roots/T/${tid}/camera/${item}`;
        if (isMisplacedSecretPath(relPath, tRoot)) continue;

        const b = safeSourceRead({
          srcPath: fullPath,
          relPath,
          containingRoot: tRoot,
          limits: resolvedLimits,
          state,
          signal,
          startTime
        });
        recordAndWriteFile(path.join(mediaViewDir, relPath), relPath, b, true);
      }
    }

    // 8. Descriptor accounting and write
    allRelativePaths.sort();
    const descriptor = {
      strategy: 'B',
      cutOrdinal,
      cutId: `cut-${cutOrdinal}`,
      timestamp: new Date().toISOString(),
      versionedGeneratedFixtureScope: 'V10-SNAPSHOT-FIRST-B',
      requiredCategories: ['sensor_authority', 'notes', 'profiles', 'media'],
      exactRelativePaths: allRelativePaths,
      hashes: fileHashes,
      sensorManifest: stagedDla.sensorAuthority,
      mediaRelationships
    };

    const descriptorBytes = Buffer.from(JSON.stringify(descriptor, null, 2) + '\n', 'utf8');

    // Bounded quota checks for descriptor BEFORE writing!
    if (state.totalEntries + 1 > maxEntries) {
      throw Object.assign(new Error(`Entry count quota exceeded with descriptor: ${state.totalEntries + 1} > max ${maxEntries}`), {
        code: 'BACKUP_V2_LIMIT_EXCEEDED',
        category: 'quota'
      });
    }
    if (descriptorBytes.length > maxFileBytes) {
      throw Object.assign(new Error(`File size quota exceeded for descriptor: ${descriptorBytes.length} > max ${maxFileBytes}`), {
        code: 'BACKUP_V2_LIMIT_EXCEEDED',
        category: 'quota'
      });
    }
    if (state.outputWriteBytes + descriptorBytes.length > maxTotalBytes) {
      throw Object.assign(new Error(`Total bytes quota exceeded with descriptor: ${state.outputWriteBytes + descriptorBytes.length} > max ${maxTotalBytes}`), {
        code: 'BACKUP_V2_LIMIT_EXCEEDED',
        category: 'quota'
      });
    }

    state.totalEntries++;
    state.outputWriteBytes += descriptorBytes.length;

    const descriptorPath = path.join(appViewDir, 'descriptor.json');
    fs.writeFileSync(descriptorPath, descriptorBytes, { mode: 0o600 });
    const descriptorDigest = sha256Hex(descriptorBytes);

    // Measure scratch peak after descriptor write
    peakScratchBytes = Math.max(peakScratchBytes, measureTreeLogicalBytes(stageDir));

    result = {
      appViewDir,
      mediaViewDir,
      descriptor,
      descriptorDigest,
      expected,
      metrics: {
        logicalBytes: state.outputWriteBytes,
        inputReadBytes: state.inputReadBytes,
        outputWriteBytes: state.outputWriteBytes,
        stagingPeakScratchBytes: peakScratchBytes,
        filesCount: state.totalEntries,
        elapsedMs: 0, // updated in finally
        writerPauseMs: 0, // updated in finally
        rootRssBytes: process.memoryUsage().rss,
        physicalIoReadBytes: null,
        physicalIoWriteBytes: null
      }
    };
  } catch (err) {
    workError = err;
    throw err;
  } finally {
    let cleanupError = null;

    // Idempotent release of quiesce guard across ALL outcomes
    if (guard) {
      try {
        guard.release();
        writerPauseMs = Date.now() - writerPauseStart;
      } catch (releaseErr) {
        cleanupError = releaseErr || new Error('Quiesce release failed with falsey throw');
      }
    }

    // Close all owned Database instances (skip only d.open === false)
    for (const d of openedDbs) {
      if (d && d.open !== false) {
        try {
          d.close();
        } catch (closeErr) {
          if (!cleanupError) {
            cleanupError = closeErr || new Error('Database close failed with falsey throw');
          }
        }
      }
    }

    // Invalidate capture on cleanup error if main work succeeded
    if (cleanupError) {
      if (!workError) {
        const failure = cleanupError instanceof Error
          ? cleanupError
          : new Error(String(cleanupError || 'Guard release or database close failed'));
        if (!failure.code) {
          failure.code = 'BACKUP_V2_CLEANUP_FAILED';
          failure.category = 'cleanup';
        }
        throw failure;
      }
    }

    // Finalize metrics after guard release and cleanup
    if (result && !workError) {
      result.metrics.elapsedMs = Date.now() - startTime;
      result.metrics.writerPauseMs = writerPauseMs;
      result.metrics.rootRssBytes = process.memoryUsage().rss;
    }
  }

  return result;
}

module.exports = {
  captureSnapshotCut,
  filterObservationBytes,
  safeSourceRead,
  validatePositiveFiniteLimit,
  measureTreeLogicalBytes,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_MAX_TOTAL_ENTRIES,
  DEFAULT_MAX_TIME_MS
};
