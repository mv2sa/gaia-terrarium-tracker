'use strict';

const fs = require('fs');
const path = require('path');
const {
  assertFreshScratchRoot,
  redactSecrets,
  sanitizeReportForPublic,
  createSafetyError
} = require('../bw-c20-synthetic-evaluation/safety');
const {
  calibrateStraceProbe
} = require('./meter');
const {
  RESTIC_SHA256,
  BORG_SHA256,
  verifyBinary,
  EngineContext
} = require('../bw-c20-synthetic-evaluation/engines');
const {
  backupEnginePoint,
  restoreEnginePoint
} = require('./engine-points');
const {
  saveCheckpoint,
  advanceCheckpoint
} = require('./checkpoint');
const { measureWorkerTask } = require('./process');
const { runSameStateBaselineControls } = require('./controls');
const {
  validateRestoreTraceMetrics
} = require('./proof');
const { SECRET_CANARY } = require('./fixtures');
const { phaseSummary, sumPhases, repositoryInventory } = require('./accounting');

function issueResearchReceipt({
  scratchDir,
  scale,
  engineName,
  pointId,
  descriptorDigest,
  witnessDigest,
  oracleDigest,
  appNativeId,
  mediaNativeId,
  traceMode = 'default'
}) {
  if (!appNativeId || appNativeId.length !== 64 || !/^[0-9a-f]{64}$/.test(appNativeId)) {
    throw createSafetyError('RECEIPT_INVALID_NATIVE_ID', `Invalid app 64-hex native ID: ${appNativeId}`);
  }
  if (!mediaNativeId || mediaNativeId.length !== 64 || !/^[0-9a-f]{64}$/.test(mediaNativeId)) {
    throw createSafetyError('RECEIPT_INVALID_NATIVE_ID', `Invalid media 64-hex native ID: ${mediaNativeId}`);
  }

  const receiptDir = path.join(scratchDir, 'receipts');
  fs.mkdirSync(receiptDir, { mode: 0o700, recursive: true });
  const receiptPath = path.join(receiptDir, `${engineName}-scale-${scale}-receipt.json`);

  const receipt = {
    receipt_format: 'gaia-bw-c20-source-proof-receipt-v1',
    procedure_status: 'PASS',
    policy_conformance: 'NOT_DEMONSTRATED: production policy held, research proof only',
    engine: engineName,
    scale,
    point_id: pointId,
    descriptor_digest: descriptorDigest,
    witness_digest: witnessDigest,
    oracle_digest: oracleDigest,
    app_native_id: appNativeId,
    media_native_id: mediaNativeId,
    trace_mode: traceMode,
    published_at: new Date().toISOString(),
    verified: true
  };

  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), { mode: 0o600 });
  return receipt;
}

function summarizeEngineIo(res) {
  if (!res) return null;
  const complete = res.straceMetrics?.status === 'COMPLETE';
  return {
    io_status: complete ? 'COMPLETE' : (res.straceMetrics ? 'INCOMPLETE' : 'NOT_MEASURED'),
    logical_source_read_bytes: complete ? res.straceMetrics.source_reads_bytes : null,
    logical_source_read_calls: complete ? res.straceMetrics.source_reads_count : null,
    repository_io: complete ? res.straceMetrics : null,
    resources: res.timeMetrics,
    elapsed_ms: res.durationMs,
    hashing_status: 'NOT_MEASURED: vendor engine internal hashing not inferred from source reads',
    physical_bytes_status: 'NOT_MEASURED: warm cache, syscall bytes are logical work'
  };
}

async function runEvaluation({
  toolsDir,
  scratchRoot,
  engines = ['restic', 'borg'],
  scales = [128],
  timeoutMs = 60000,
  executor = null,
  traceMode = 'default'
}) {
  if (traceMode !== 'default' && traceMode !== 'classic') {
    throw createSafetyError('INVALID_TRACE_MODE', `Invalid traceMode: "${traceMode}". Must be 'default' or 'classic'.`);
  }

  const normScratch = assertFreshScratchRoot(scratchRoot);
  const startTime = new Date().toISOString();

  // 1. Binary preflight checks
  const enginePreflights = {};
  if (engines.includes('restic')) {
    enginePreflights.restic = verifyBinary(path.join(toolsDir, 'restic'), RESTIC_SHA256);
  }
  if (engines.includes('borg')) {
    enginePreflights.borg = verifyBinary(path.join(toolsDir, 'borg'), BORG_SHA256);
  }

  // 2. Calibrate strace probe
  const straceCalibration = await calibrateStraceProbe(normScratch, { traceMode });
  if (!straceCalibration.ok) {
    throw new Error(`Source metering calibration failed: ${straceCalibration.error}`);
  }

  const report = {
    format: 'gaia-bw-c20-source-proof-report',
    version: 1,
    started_at: startTime,
    completed_at: null,
    environment: {
      platform: process.platform,
      arch: process.arch,
      node_version: process.version,
      cache_condition: 'WARM / UNCLEARED CACHE (no drop_caches / no kernel cache flush)',
      strace_calibrated: straceCalibration.ok,
      strace_probe: straceCalibration,
      trace_mode: traceMode,
      trace_representativeness: traceMode === 'classic'
        ? 'CONTROLLED_CLASSIC_IO: io_uring_setup faulted ENOSYS per child; not default Node/runtime performance'
        : 'DEFAULT_IO_URING: libuv io_uring enabled; may report INCOMPLETE under Node 22'
    },
    tools: enginePreflights,
    limitations_and_boundaries: {
      production_engine_selected: 'NOT_EVALUATED',
      production_wire_format_selected: 'NOT_EVALUATED',
      production_all_47_writers_witness_proven: 'NOT_EVALUATED: exactly 7 exercised tables under serial writer',
      global_change_cursor_proven: 'NOT_EVALUATED: flat admission index grows linearly with cut count',
      c04_bootstrap_readiness_proven: 'NOT_EVALUATED',
      hardware_jpeg_year_qualified: 'NOT_EVALUATED: deterministic tiny PNGs used',
      rto_selected: 'NOT_EVALUATED',
      witness_adapter_type: 'transaction-observer-trigger (Lane A source proof, NOT production all-writers)',
      source_int64_rowid_above_safe_integer: 'EVALUATED: generated committed event rowids exceed 2^53',
       source_blob_edge_and_text_bom_and_negative_zero: 'NOT_EVALUATED in source-domain rows; separate unit vectors are not evidence from this run',
       source_validation_cost: 'Measured per-phase; no bounded-total-work claim before reviewing actual traces',
       restored_class_a_comparison: 'NOT_EVALUATED until an actual restored/source framed-root comparison succeeds',
      measurement_mode: traceMode === 'classic'
        ? 'CONTROLLED_CLASSIC_IO: io_uring_setup faulted ENOSYS per child; not default Node/runtime performance'
        : 'DEFAULT_IO_URING',
      physical_bytes: 'NOT_MEASURED',
      rto: 'HELD',
      all_writers: 'HELD',
      format_and_fault_injection: 'HELD',
      borg_cache_qualification: 'Borg 1.4.5 intentional exclusion of newest-ctime files; seed burst labeled NOT_REPRESENTATIVE'
    },
    scales: {},
    overall_status: 'PENDING'
  };

  const secretTokens = [SECRET_CANARY];
  let allProofPassed = true;

  for (const scale of scales) {
    const scaleKey = String(scale);
    const scaleScratch = path.join(normScratch, `scale-${scale}`);
    fs.mkdirSync(scaleScratch, { mode: 0o700, recursive: true });

    const sourcesDir = path.join(scaleScratch, 'sources');
    const projectionStagingDir = path.join(scaleScratch, 'projection-staging');
    const archiveDir = path.join(scaleScratch, 'logical-archive');
    const checkpointPath = path.join(scaleScratch, 'checkpoint.private.json');
    const measuredPhases = {};
    const remember = (name, phase) => {
      measuredPhases[name] = phaseSummary(phase);
      if (phase.straceMetrics?.status !== 'COMPLETE') allProofPassed = false;
    };
    const rememberControls = (name, controls) => {
      for (const [part, phase] of Object.entries(controls.measured_phases)) remember(`${name}.${part}`, phase);
    };

    // 1. Fixture bootstrap child: creates persistent on-disk database once
    const bootRes = await measureWorkerTask({
      kind: 'fixture-bootstrap',
      privateRoot: scaleScratch,
      config: { sourceRoot: sourcesDir, scale },
      sourceBoundaries: [sourcesDir],
      stagingBoundaries: [sourcesDir],
      timeoutMs,
      executor,
      traceMode
    });

    const fixtureState = bootRes.result.fixtureState;
    remember('fixture_preparation', bootRes);

    // 2. Initial positive projection child
    const projRes = await measureWorkerTask({
      kind: 'projection-prep',
      privateRoot: scaleScratch,
      config: {
        dbPath: fixtureState.dbPath,
        sourceAppDir: fixtureState.appDir,
        targetDir: projectionStagingDir
      },
      sourceBoundaries: [fixtureState.dbPath, fixtureState.appDir],
      stagingBoundaries: [projectionStagingDir],
      timeoutMs,
      executor,
      traceMode
    });

    // 3. Seed capture child: creates Point 0 and initializes raw JSONL states
    remember('initial_full_projection', projRes);
    const seedRes = await measureWorkerTask({
      kind: 'seed',
      privateRoot: scaleScratch,
      config: {
        projectionDir: projectionStagingDir,
        dbPath: fixtureState.dbPath,
        sourceRoot: fixtureState.root,
        mediaDir: fixtureState.mediaDir,
        sourceAppDir: fixtureState.appDir,
        targetDir: archiveDir,
        context: fixtureState.context,
        cut: { ordinal: 0, parentOrdinal: null }
      },
      sourceBoundaries: [projectionStagingDir, fixtureState.mediaDir, fixtureState.appDir],
      stagingBoundaries: [archiveDir],
      timeoutMs,
      executor,
      traceMode
    });

    // Initialize coordinator checkpoint
    remember('seed_capture', seedRes);
    let checkpoint = {
      cutOrdinal: 0,
      parentPoint: {
        pointId: seedRes.result.pointId,
        descriptorSha256: seedRes.result.descriptorSha256,
        cut: seedRes.result.cut
      },
      parentCut: fixtureState.seedCut,
      parentState: seedRes.result.captureState,
      rawJsonlStates: seedRes.result.rawJsonlStates,
      fixtureState
    };
    saveCheckpoint(checkpointPath, checkpoint);

    // 4. Same-state baseline controls for seed
    const seedControls = await runSameStateBaselineControls({
      scaleScratch,
      dbPath: fixtureState.dbPath,
      appDir: fixtureState.appDir,
      mediaDir: fixtureState.mediaDir,
      phaseName: 'seed',
      timeoutMs,
      executor,
      traceMode
    });

    const scaleReport = {
      measured_phases: measuredPhases,
      scale,
      fixture_summary: {
        sensor_events_seed_count: scale,
        projected_files_count: projRes.result.fileCount,
        seed_point_id: seedRes.result.pointId
      },
      baselines: {
        seed: seedControls,
        delta_1: null,
        delta_2: null
      },
      engines: {}
    };
    rememberControls('seed_controls', seedControls);

    // 5. Setup engine contexts and physical views
    const engineContexts = {};
    const engineViews = {};

    for (const engineName of engines) {
      const engineScratch = path.join(scaleScratch, `engine-${engineName}`);
      fs.mkdirSync(engineScratch, { mode: 0o700, recursive: true });

      const engineCtx = new EngineContext({
        engineName,
        toolsDir,
        scratchDir: engineScratch
      });
      secretTokens.push(engineCtx.appPassphrase, engineCtx.mediaPassphrase);
      await engineCtx.initRepos();
      engineContexts[engineName] = engineCtx;

      const appViewDir = path.join(engineScratch, 'app-view');
      const mediaViewDir = path.join(engineScratch, 'media-view');
      engineViews[engineName] = { appViewDir, mediaViewDir, engineScratch };

      // Update physical views for Point 0
      const seedPointJson = JSON.parse(fs.readFileSync(path.join(archiveDir, 'points', `${seedRes.result.pointId}.json`), 'utf8'));
      const seedMediaFiles = [];
      function gatherMedia(dir) {
        if (!fs.existsSync(dir)) return;
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) gatherMedia(full);
          else if (ent.isFile()) {
            seedMediaFiles.push({
              relativePath: path.relative(sourcesDir, full).replace(/\\/g, '/'),
              sourcePath: full,
              mtime: fs.statSync(full).mtime
            });
          }
        }
      }
      gatherMedia(fixtureState.mediaDir);

      const seedViewRes = await measureWorkerTask({ kind: 'view-update', privateRoot: scaleScratch,
        config: { archiveDir, appViewDir, mediaViewDir, point: seedPointJson, pointId: seedRes.result.pointId, mediaFiles: seedMediaFiles },
        sourceBoundaries: [archiveDir, fixtureState.mediaDir], stagingBoundaries: [appViewDir, mediaViewDir], timeoutMs, executor, traceMode });
      remember(`${engineName}.seed_view`, seedViewRes);

      // Phase 0: Seed Backup
      const p0App = await backupEnginePoint({
        engineCtx, modality: 'app', viewDir: appViewDir, snapshotTag: 'phase-0-seed', scratchDir: engineScratch, timeoutMs, traceMode, executor: executor || undefined
      });
      const p0Media = await backupEnginePoint({
        engineCtx, modality: 'media', viewDir: mediaViewDir, snapshotTag: 'phase-0-media-seed', scratchDir: engineScratch, timeoutMs, traceMode, executor: executor || undefined
      });

      // Phase 1: First No-Change Backup
      const p1App = await backupEnginePoint({
        engineCtx, modality: 'app', viewDir: appViewDir, snapshotTag: 'phase-1-nochange', scratchDir: engineScratch, timeoutMs, traceMode, executor: executor || undefined
      });
      const p1Media = await backupEnginePoint({
        engineCtx, modality: 'media', viewDir: mediaViewDir, snapshotTag: 'phase-1-media-nochange', scratchDir: engineScratch, timeoutMs, traceMode, executor: executor || undefined
      });

      scaleReport.engines[engineName] = {
        phase_0_seed: {
          app: summarizeEngineIo(p0App.backupResult),
          media: summarizeEngineIo(p0Media.backupResult),
          app_native_id: p0App.nativeId,
          media_native_id: p0Media.nativeId
        },
        phase_1_nochange: {
          representativeness: engineName === 'borg' ? 'NOT_REPRESENTATIVE: fixture timestamp burst cache hazard' : 'OBSERVED_FIXTURE_WORKLOAD_ONLY',
          app: summarizeEngineIo(p1App.backupResult),
          media: summarizeEngineIo(p1Media.backupResult)
        },
        delta_1: null,
        delta_2: null,
        fault_drills: null,
        receipt: null
      };
      remember(`${engineName}.seed_app`, p0App.backupResult);
      remember(`${engineName}.seed_media`, p0Media.backupResult);
      remember(`${engineName}.nochange0_app`, p1App.backupResult);
      remember(`${engineName}.nochange0_media`, p1Media.backupResult);
    }

    // --- EXECUTE TWO REAL 32-EVENT DELTAS ---
    for (let deltaCycle = 1; deltaCycle <= 2; deltaCycle++) {
      const ordinal = deltaCycle;

      // Step A: Real writer delta child on persistent disk database
      const writerRes = await measureWorkerTask({
        kind: 'writer-delta',
        privateRoot: scaleScratch,
        config: {
          fixtureState: checkpoint.fixtureState,
          deltaOptions: { ordinal }
        },
        sourceBoundaries: [checkpoint.fixtureState.dbPath],
        stagingBoundaries: [checkpoint.fixtureState.dbPath, checkpoint.fixtureState.appDir, checkpoint.fixtureState.mediaDir],
        timeoutMs,
        executor,
        traceMode
      });

      checkpoint.fixtureState = writerRes.result.updatedFixtureState;
      remember(`cut${deltaCycle}.writer_observer`, writerRes);
      const witness = writerRes.result.witness;

      // Step B: Hash source before capture in child
      const hashBefore = await measureWorkerTask({
        kind: 'hash-source',
        privateRoot: scaleScratch,
        config: {
          dbPath: checkpoint.fixtureState.dbPath,
          appDir: checkpoint.fixtureState.appDir,
          mediaDir: checkpoint.fixtureState.mediaDir
        },
        sourceBoundaries: [checkpoint.fixtureState.dbPath, checkpoint.fixtureState.appDir, checkpoint.fixtureState.mediaDir],
        stagingBoundaries: [],
        timeoutMs,
        executor,
        traceMode
      });

      // Step C: Routine capture child
      const captureRes = await measureWorkerTask({
        kind: 'delta',
        privateRoot: scaleScratch,
        config: {
          dbPath: checkpoint.fixtureState.dbPath,
          sourceAppDir: checkpoint.fixtureState.appDir,
          mediaDir: checkpoint.fixtureState.mediaDir,
          sourceRoot: checkpoint.fixtureState.root,
          targetDir: archiveDir,
          context: checkpoint.fixtureState.context,
          parentCut: checkpoint.parentCut,
          parentPoint: checkpoint.parentPoint,
          parentState: checkpoint.parentState,
          witness,
          rawJsonlStates: checkpoint.rawJsonlStates
        },
        sourceBoundaries: [checkpoint.fixtureState.dbPath, checkpoint.fixtureState.appDir, checkpoint.fixtureState.mediaDir],
        stagingBoundaries: [archiveDir],
        timeoutMs,
        executor,
        traceMode
      });

      // Step D: Hash source after capture in child
      const hashAfter = await measureWorkerTask({
        kind: 'hash-source',
        privateRoot: scaleScratch,
        config: {
          dbPath: checkpoint.fixtureState.dbPath,
          appDir: checkpoint.fixtureState.appDir,
          mediaDir: checkpoint.fixtureState.mediaDir
        },
        sourceBoundaries: [checkpoint.fixtureState.dbPath, checkpoint.fixtureState.appDir, checkpoint.fixtureState.mediaDir],
        stagingBoundaries: [],
        timeoutMs,
        executor,
        traceMode
      });

      // Verify capture immutability: source did NOT mutate during capture
      remember(`cut${deltaCycle}.source_hash_before`, hashBefore);
      remember(`cut${deltaCycle}.routine_capture`, captureRes);
      remember(`cut${deltaCycle}.source_hash_after`, hashAfter);
      const sourceUnchanged = hashBefore.result.dbHash === hashAfter.result.dbHash &&
        hashBefore.result.appHash === hashAfter.result.appHash &&
        hashBefore.result.mediaHash === hashAfter.result.mediaHash;

      if (!sourceUnchanged) {
        allProofPassed = false;
        throw createSafetyError('CAPTURE_MUTATED_SOURCE', `Capture altered source files during delta ${deltaCycle}`);
      }

      // Step E: Advance coordinator checkpoint
      checkpoint = advanceCheckpoint({
        currentCheckpoint: checkpoint,
        captureResult: captureRes.result,
        stageResult: captureRes.result,
        pointId: captureRes.result.pointId,
        descriptorSha256: captureRes.result.descriptorSha256
      });
      saveCheckpoint(checkpointPath, checkpoint);

      // Collect new media from witness
      const deltaMediaFiles = [];
      if (Array.isArray(witness.media)) {
        for (const m of witness.media) {
          if (m.operation !== 'delete') {
            const fullPath = path.join(checkpoint.fixtureState.root, m.relativePath);
            deltaMediaFiles.push({
              relativePath: m.relativePath,
              sourcePath: fullPath,
              mtime: fs.statSync(fullPath).mtime
            });
          }
        }
      }

      const pointJson = JSON.parse(fs.readFileSync(path.join(archiveDir, 'points', `${captureRes.result.pointId}.json`), 'utf8'));

      // Step F: Same-state baseline controls on post-commit delta state
      const deltaControls = await runSameStateBaselineControls({
        scaleScratch,
        dbPath: checkpoint.fixtureState.dbPath,
        appDir: checkpoint.fixtureState.appDir,
        mediaDir: checkpoint.fixtureState.mediaDir,
        phaseName: `delta_${deltaCycle}`,
        timeoutMs,
        executor,
        traceMode
      });

      scaleReport.baselines[`delta_${deltaCycle}`] = deltaControls;
      rememberControls(`cut${deltaCycle}.full_controls`, deltaControls);

      // Step G: Evaluate engines for this delta cut
      for (const engineName of engines) {
        const engineCtx = engineContexts[engineName];
        const { appViewDir, mediaViewDir, engineScratch } = engineViews[engineName];

        const viewRes = await measureWorkerTask({ kind: 'view-update', privateRoot: scaleScratch,
          config: { archiveDir, appViewDir, mediaViewDir, point: pointJson, pointId: captureRes.result.pointId, mediaFiles: deltaMediaFiles },
          sourceBoundaries: [archiveDir, fixtureState.mediaDir], stagingBoundaries: [appViewDir, mediaViewDir], timeoutMs, executor, traceMode });
        remember(`${engineName}.cut${deltaCycle}.view`, viewRes);
        const repoBefore = { app: repositoryInventory(engineCtx.appRepo), media: repositoryInventory(engineCtx.mediaRepo) };

        // Backup delta
        const pDeltaApp = await backupEnginePoint({
          engineCtx, modality: 'app', viewDir: appViewDir, snapshotTag: `phase-2-delta-${deltaCycle}`, scratchDir: engineScratch, timeoutMs, traceMode, executor: executor || undefined
        });
        const pDeltaMedia = await backupEnginePoint({
          engineCtx, modality: 'media', viewDir: mediaViewDir, snapshotTag: `phase-2-media-delta-${deltaCycle}`, scratchDir: engineScratch, timeoutMs, traceMode, executor: executor || undefined
        });

        // Backup post-delta naturally stable no-change
        const pPostApp = await backupEnginePoint({
          engineCtx, modality: 'app', viewDir: appViewDir, snapshotTag: `phase-3-postdelta-nochange-${deltaCycle}`, scratchDir: engineScratch, timeoutMs, traceMode, executor: executor || undefined
        });
        const pPostMedia = await backupEnginePoint({
          engineCtx, modality: 'media', viewDir: mediaViewDir, snapshotTag: `phase-3-media-postdelta-nochange-${deltaCycle}`, scratchDir: engineScratch, timeoutMs, traceMode, executor: executor || undefined
        });

        // Clean restore & independent proof
        const restoreAppDir = path.join(engineScratch, `restore-app-${deltaCycle}`);
        const restoreMediaDir = path.join(engineScratch, `restore-media-${deltaCycle}`);

        const restoreApp = await restoreEnginePoint({
          engineCtx, modality: 'app', nativeId: pDeltaApp.nativeId, snapshotTag: `phase-2-delta-${deltaCycle}`,
          targetDir: restoreAppDir, scratchDir: engineScratch, sourceBoundary: sourcesDir, timeoutMs, traceMode, executor: executor || undefined
        });

        const restoreMedia = await restoreEnginePoint({
          engineCtx, modality: 'media', nativeId: pDeltaMedia.nativeId, snapshotTag: `phase-2-media-delta-${deltaCycle}`,
          targetDir: restoreMediaDir, scratchDir: engineScratch, sourceBoundary: sourcesDir, timeoutMs, traceMode, executor: executor || undefined
        });

        // Strict validation of restore trace metrics: MUST status COMPLETE, 0 source reads, no mmap
        const appTraceCheck = validateRestoreTraceMetrics(restoreApp.restoreResult, 'app');
        const mediaTraceCheck = validateRestoreTraceMetrics(restoreMedia.restoreResult, 'media');

        if (!appTraceCheck.ok || !mediaTraceCheck.ok) {
          allProofPassed = false;
        }

        // Assemble restored archive
        const combinedArchive = path.join(engineScratch, `combined-archive-${deltaCycle}`);
        const assemblyRes = await measureWorkerTask({ kind: 'assemble', privateRoot: scaleScratch,
          config: { restoredAppDir: restoreAppDir, restoredMediaDir: restoreMediaDir, combinedArchiveDir: combinedArchive },
          sourceBoundaries: [restoreAppDir, restoreMediaDir], stagingBoundaries: [combinedArchive], timeoutMs, executor, traceMode });

        // Reconstruct point in child
        const reconstructedDir = path.join(engineScratch, `reconstructed-${deltaCycle}`);
        const reconRes = await measureWorkerTask({
          kind: 'reconstruct',
          privateRoot: scaleScratch,
          config: {
            archiveDir: combinedArchive,
            pointId: captureRes.result.pointId,
            targetDir: reconstructedDir
          },
          sourceBoundaries: [combinedArchive],
          stagingBoundaries: [reconstructedDir],
          timeoutMs,
          executor,
          traceMode
        });

        // Independent oracle comparison
        const oracleRes = await measureWorkerTask({ kind: 'oracle', privateRoot: scaleScratch,
          config: { sourceDbPath: checkpoint.fixtureState.dbPath, sourceAppDir: checkpoint.fixtureState.appDir,
            mediaDir: checkpoint.fixtureState.mediaDir, restoredDir: reconstructedDir, scale, deltaOrdinal: deltaCycle, mtimeToleranceMs: 1 },
          sourceBoundaries: [sourcesDir], stagingBoundaries: [reconstructedDir], timeoutMs, executor, traceMode });
        const oracleResult = oracleRes.result;
        for (const [label, phase] of Object.entries({ app_backup: pDeltaApp.backupResult, media_backup: pDeltaMedia.backupResult,
          app_nochange: pPostApp.backupResult, media_nochange: pPostMedia.backupResult,
          app_restore: restoreApp.restoreResult, media_restore: restoreMedia.restoreResult,
          assembly: assemblyRes, full_reconstruction: reconRes, independent_source_oracle: oracleRes })) {
          remember(`${engineName}.cut${deltaCycle}.${label}`, phase);
        }

        if (!oracleResult.ok) {
          allProofPassed = false;
        }

        scaleReport.engines[engineName][`delta_${deltaCycle}`] = {
          app: summarizeEngineIo(pDeltaApp.backupResult),
          media: summarizeEngineIo(pDeltaMedia.backupResult),
          app_native_id: pDeltaApp.nativeId,
          media_native_id: pDeltaMedia.nativeId,
          point_id: captureRes.result.pointId,
          repository_growth: {
            before: repoBefore,
            after: { app: repositoryInventory(engineCtx.appRepo), media: repositoryInventory(engineCtx.mediaRepo) }
          },
          source_capture: phaseSummary(captureRes),
          writer_observer: phaseSummary(writerRes),
          source_immutability: sourceUnchanged,
          postdelta_nochange_app: summarizeEngineIo(pPostApp.backupResult),
          postdelta_representativeness: engineName === 'borg' ? 'NOT_REPRESENTATIVE: newest-ctime delta objects remain excluded; steady-state cache efficacy not established' : 'OBSERVED_FIXTURE_WORKLOAD_ONLY',
          postdelta_nochange_media: summarizeEngineIo(pPostMedia.backupResult),
          restore_app: summarizeEngineIo(restoreApp.restoreResult),
          restore_media: summarizeEngineIo(restoreMedia.restoreResult),
          reconstructed_files: reconRes.result.fileCount,
          oracle: {
            ok: oracleResult.ok,
            matchedFiles: oracleResult.matchedFiles,
            totalExpected: oracleResult.totalExpected,
            canaryLeaks: oracleResult.canaryLeaks.length,
            droppedTablesLeaks: oracleResult.droppedTablesLeaks.length,
            oracleDigest: oracleResult.oracleDigest
          }
        };

        // If final delta cycle, run fault injection drills and issue receipt
        if (deltaCycle === 2) {
          const faultDrills = await engineCtx.runFaultDrills(engineScratch);
          const drillsPassed = faultDrills.corruptedBase.passed && faultDrills.wrongPassphrase.passed && faultDrills.killedProcess.passed;

          if (!drillsPassed) {
            allProofPassed = false;
          }

          let receipt = null;
          if (allProofPassed && oracleResult.ok && drillsPassed) {
            receipt = issueResearchReceipt({
              scratchDir: scaleScratch,
              scale,
              engineName,
              pointId: captureRes.result.pointId,
              descriptorDigest: captureRes.result.descriptorSha256,
              witnessDigest: witness.digest,
              oracleDigest: oracleResult.oracleDigest,
              appNativeId: pDeltaApp.nativeId,
              mediaNativeId: pDeltaMedia.nativeId,
              traceMode
            });
          }

          scaleReport.engines[engineName].fault_drills = faultDrills;
          scaleReport.engines[engineName].receipt = receipt;
        }
      }
    }

    report.scales[scaleKey] = scaleReport;
    scaleReport.pipeline_totals = sumPhases(measuredPhases);
    scaleReport.pipeline_totals.unmeasured_work = ['coordinator checkpoint transport and repository inventory', 'engine initialization and fault-drill CPU/I/O'];
    scaleReport.pipeline_totals.scope = 'all recorded straced phases, not an exhaustive whole-host total; unmeasured work is explicit';
  }

  report.completed_at = new Date().toISOString();
  report.overall_status = allProofPassed ? 'PASS' : 'FAIL';

  // Public report normalizer: sanitize private host paths
  const publicReport = sanitizeReportForPublic(report, { privateRoots: [normScratch, toolsDir] });

  const reportPath = path.join(normScratch, 'report.json');
  const reportJson = redactSecrets(JSON.stringify(publicReport, null, 2), secretTokens);
  fs.writeFileSync(reportPath, reportJson, { mode: 0o600 });
  fs.chmodSync(reportPath, 0o600);

  return {
    reportPath,
    report: publicReport
  };
}

module.exports = {
  issueResearchReceipt,
  summarizeEngineIo,
  runEvaluation
};
