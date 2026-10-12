'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  assertFreshScratchRoot,
  redactSecrets,
  sanitizeReportForPublic
} = require('./safety');
const {
  calibrateStraceProbe
} = require('./meter');
const {
  buildSyntheticFixtureTree,
  createDeterministicPng,
  SECRET_CANARY
} = require('./fixtures');
const {
  buildIndependentExpectedInventory,
  verifyRestoredTree,
  verifySourceToRestored
} = require('./oracle');
const {
  RESTIC_SHA256,
  BORG_SHA256,
  verifyBinary,
  EngineContext
} = require('./engines');
const { createSensorLogicalPurposeDomain } = require('../../../lib/sensor-logical-purpose-domain');
const { createSensorLogicalSeriesDomain } = require('../../../lib/sensor-logical-series-domain');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');
const Database = require('better-sqlite3');
const { measureCapture } = require('./capture-process');

// Coordinator point publication receipt gate
function issuePointReceipt({ scratchDir, scale, phaseName, engineName, appSnapshotTag, mediaSnapshotTag }) {
  const receiptDir = path.join(scratchDir, 'receipts');
  fs.mkdirSync(receiptDir, { mode: 0o700, recursive: true });
  const receiptPath = path.join(receiptDir, `${engineName}-${phaseName}-receipt.json`);

  const receipt = {
    receipt_format: 'gaia-bw-c20-fixture-point-receipt-v1',
    engine: engineName,
    scale,
    phase: phaseName,
    app_snapshot: appSnapshotTag,
    media_snapshot: mediaSnapshotTag,
    published_at: new Date().toISOString(),
    verified: true
  };

  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), { mode: 0o600 });
  return receipt;
}

function measuredEngine(result) {
  const complete = result.straceMetrics?.status === 'COMPLETE';
  return {
    io_status: complete ? 'COMPLETE' : 'NOT_MEASURED',
    logical_source_read_bytes: complete ? result.straceMetrics.source_reads_bytes : null,
    logical_source_read_calls: complete ? result.straceMetrics.source_reads_count : null,
    repository_io: complete ? result.straceMetrics : null,
    resources: result.timeMetrics,
    elapsed_ms: result.durationMs,
    hashing_bytes: null,
    hashing_status: 'NOT_MEASURED: vendor engine hashing is not inferred from source reads',
    physical_bytes_status: 'NOT_MEASURED: warm/uncleared cache, syscall bytes are logical work'
  };
}

async function runEvaluation({
  toolsDir,
  scratchRoot,
  engines = ['restic', 'borg'],
  scales = [128],
  timeoutMs = 60000
}) {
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
  const straceCalibration = await calibrateStraceProbe(normScratch);
  if (!straceCalibration.ok) throw new Error('Source metering calibration failed; evidence not accepted');

  const report = {
    format: 'gaia-bw-c20-synthetic-evaluation-report',
    version: 1,
    started_at: startTime,
    completed_at: null,
    environment: {
      platform: process.platform,
      arch: process.arch,
      node_version: process.version,
      cache_condition: 'WARM / UNCLEARED CACHE (no drop_caches / no kernel cache flush)',
      strace_calibrated: straceCalibration.ok,
      strace_probe: straceCalibration
    },
    tools: enginePreflights,
    limitations_and_boundaries: {
      production_engine_selected: 'NOT_EVALUATED',
      production_wire_format_selected: 'NOT_EVALUATED',
      production_all_47_writers_witness_proven: 'NOT_EVALUATED',
      global_change_cursor_proven: 'NOT_EVALUATED',
      c04_bootstrap_readiness_proven: 'NOT_EVALUATED',
      hardware_jpeg_year_qualified: 'NOT_EVALUATED',
      rto_selected: 'NOT_EVALUATED',
      witness_adapter_type: 'fixture-supplied-witness (NOT production implementation)'
      , source_int64_rowid_above_safe_integer: 'EVALUATED: generated committed event rowids exceed 2^53'
      , source_blob_edge_and_text_bom_and_negative_zero: 'NOT_EVALUATED in V10 domain rows; independent cell encoder unit vectors are separate evidence'
      , source_validation_cost: 'FULL: current validateSourceInventory calls V10 integrity and foreign-key checks; delta total includes this non-incremental work'
      , zip_control_scope: 'Compression of an already-positive-projected application/sensor tree, not the complete selective-v2 exporter'
      , borg_cache_representativeness: 'NOT_REPRESENTATIVE: fixture copies share newest/coarse timestamps; Borg deliberately excludes newest-timestamp files from its cache. First no-change/small-change reads are fixture-specific, not an engine ranking.'
      , borg_steady_state_cache_efficacy: 'NOT_EVALUATED: no normalized timestamp or separate steady-state workload qualification'
    },
    scales: {},
    overall_status: 'PASS'
  };

  const secretTokens = [SECRET_CANARY];

  for (const scale of scales) {
    const scaleKey = String(scale);
    const scaleScratch = path.join(normScratch, `scale-${scale}`);
    fs.mkdirSync(scaleScratch, { mode: 0o700, recursive: true });

    const sourcesDir = path.join(scaleScratch, 'sources');
    const mediaDir = path.join(scaleScratch, 'external-media');
    const stagingDir = path.join(scaleScratch, 'staging');

    // Build initial synthetic fixtures
    const fixtureTree = buildSyntheticFixtureTree({
      sourceDir: sourcesDir,
      mediaDir,
      scale
    });

    // Create initial positive projection
    const seedCapture = await measureCapture({ root: normScratch, kind: 'projection-seed',
      sourceBoundaries: [fixtureTree.appDir, fixtureTree.dbPath], stagingDir: path.join(scaleScratch, 'seed-meter'),
      config: { sourceAppDir: fixtureTree.appDir, dbPath: fixtureTree.dbPath, targetDir: stagingDir }
    });
    const projectionResult = seedCapture.result;

    // Run Baseline Controls for Seed Phase
    const measureControl = (kind, dbPath, projectionDir, phaseName, prefix = 'control') => measureCapture({
      root: normScratch, kind, sourceBoundaries: kind === 'zip' ? projectionDir : dbPath,
      stagingDir: path.join(scaleScratch, `${prefix}-${kind}-${phaseName}-meter`),
      config: { dbPath, projectionDir, scratchDir: path.join(scaleScratch, `${prefix}-${kind}-${phaseName}`), phaseName }
    });
    const dlaSeed = await measureControl('dla', fixtureTree.dbPath, stagingDir, 'seed');

    const fullZipSeed = await measureControl('zip', fixtureTree.dbPath, stagingDir, 'seed');

    const classARoot = await measureControl('class-a', fixtureTree.dbPath, stagingDir, 'seed');

    // Run Baseline Controls for NoChange Phase (measures cost of full re-processing unchanged state)
    const dlaNoChange = await measureControl('dla', fixtureTree.dbPath, stagingDir, 'nochange');

    const fullZipNoChange = await measureControl('zip', fixtureTree.dbPath, stagingDir, 'nochange');

    const scaleReport = {
      scale,
      fixture_summary: {
        sensor_events_count: scale,
        media_files_count: fixtureTree.mediaFiles.length,
        projected_files_count: projectionResult.fileCount
      },
      baselines: {
        seed: {
          dla_backup_api: dlaSeed,
          full_regenerated_zip: fullZipSeed,
          class_a_root: classARoot,
          positive_projection: seedCapture
        },
        nochange: {
          dla_backup_api: dlaNoChange,
          full_regenerated_zip: fullZipNoChange
        }
      },
      engines: {}
    };

    // Evaluate each candidate engine
    for (const engineName of engines) {
      const engineCtx = new EngineContext({
        engineName,
        toolsDir,
        scratchDir: scaleScratch
      });

      secretTokens.push(engineCtx.appPassphrase);
      secretTokens.push(engineCtx.mediaPassphrase);

      await engineCtx.initRepos();

      // Isolated staging, media, and source database copies per engine
      const engineStaging = path.join(scaleScratch, `${engineName}-staging`);
      const engineMedia = path.join(scaleScratch, `${engineName}-media`);
      const engineDbPath = path.join(scaleScratch, `${engineName}-authority.sqlite`);
      const engineSourceApp = path.join(scaleScratch, `${engineName}-source-app`);
      fs.cpSync(fixtureTree.appDir, engineSourceApp, { recursive: true, preserveTimestamps: true });
      fs.cpSync(stagingDir, engineStaging, { recursive: true });
      fs.cpSync(mediaDir, engineMedia, { recursive: true });
      fs.copyFileSync(fixtureTree.dbPath, engineDbPath);
      fs.chmodSync(engineDbPath, 0o600);
      const engineDb = new Database(engineDbPath);
      engineDb.pragma('mmap_size = 0');

      // Phase 0: Seed
      const p0App = await engineCtx.backupSnapshot({
        modality: 'app',
        inputDir: engineStaging,
        snapshotTag: 'phase-0-seed',
        scratchDir: scaleScratch
      });
      const p0Media = await engineCtx.backupSnapshot({
        modality: 'media',
        inputDir: engineMedia,
        snapshotTag: 'phase-0-media-seed',
        scratchDir: scaleScratch
      });

      // Phase 1: No Change
      const p1App = await engineCtx.backupSnapshot({
        modality: 'app',
        inputDir: engineStaging,
        snapshotTag: 'phase-1-nochange',
        scratchDir: scaleScratch
      });
      const p1Media = await engineCtx.backupSnapshot({
        modality: 'media',
        inputDir: engineMedia,
        snapshotTag: 'phase-1-media-nochange',
        scratchDir: scaleScratch
      });

      // Phase 2: Small Change (Fixed delta of 32 rows across scales)
      const FIXED_DELTA_ROWS = 32;
      const delayedObservedBase = Date.parse('2026-09-30T12:00:00.000Z'); // OLDER observed date (delayed arrival)
      const commitTimeBase = Date.parse('2026-10-02T12:00:00.000Z'); // LATER commit date
      const newEventKeys = [];

      for (let i = 1; i <= FIXED_DELTA_ROWS; i++) {
        const seq = scale + i;
        const observedIso = new Date(delayedObservedBase + i * 60000).toISOString();
        const commitIso = new Date(commitTimeBase + i * 60000).toISOString();

        const payloadObj = {
          producer_id: fixtureTree.authorityInfo.producerId,
          generation_id: fixtureTree.authorityInfo.generationId,
          sequence: seq,
          event_type: 'reading',
          terrarium_id: fixtureTree.authorityInfo.terrariumId,
          label: fixtureTree.authorityInfo.label,
          config_revision_id: 'config-a',
          calibration_revision_id: 'calibration-a',
          observed_at_utc: observedIso,
          original_timestamp: observedIso,
          source_timezone: 'UTC',
          raw_value: 26.5 + (i % 20) * 0.1,
          raw_unit: 'C',
          calibrated_value: 26.5 + (i % 20) * 0.1,
          calibrated_unit: 'C',
          heater_state: null,
          heater_reason: null
        };

        const payloadHash = hashSensorPayload(payloadObj);
        engineDb.prepare(`
          INSERT INTO sensor_events (
            producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          fixtureTree.authorityInfo.producerId,
          fixtureTree.authorityInfo.generationId,
          seq,
          payloadHash,
          'reading',
          fixtureTree.authorityInfo.terrariumId,
          fixtureTree.authorityInfo.label,
          'config-a',
          'calibration-a',
          observedIso,
          observedIso,
          'UTC',
          commitIso,
          payloadObj.raw_value,
          'C',
          payloadObj.calibrated_value,
          'C'
        );

        newEventKeys.push({
          producer_id: fixtureTree.authorityInfo.producerId,
          generation_id: fixtureTree.authorityInfo.generationId,
          sequence: seq
        });
      }

      // Update Purpose current series and insert Purpose ledger via actual domain
      const seriesRow = engineDb.prepare('SELECT series_id, purpose_version, name_version FROM sensor_logical_series LIMIT 1').get();
      const purposeDomain = createSensorLogicalPurposeDomain({ database: engineDb });
      const purposeOpId = '00000000-0000-4000-8000-000000000070';
      purposeDomain.updatePurpose({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: purposeOpId,
        series_id: seriesRow.series_id,
        base_purpose_version: seriesRow.purpose_version,
        purpose: 'Primary Basking Zone'
      });

      const seriesDomain = createSensorLogicalSeriesDomain({ database: engineDb });
      const seriesOpId = '00000000-0000-4000-8000-000000000071';
      seriesDomain.renameLogicalSeries({
        operation_id: seriesOpId,
        series_id: seriesRow.series_id,
        base_name_version: seriesRow.name_version,
        name: 'Basking Thermometer'
      });

      // Append new media frame
      const newFrameName = `frame-${String(fixtureTree.mediaFiles.length + 1).padStart(3, '0')}.png`;
      const newFramePath = path.join(engineMedia, '2026', '10', '01', newFrameName);
      const newFrameBytes = createDeterministicPng(fixtureTree.mediaFiles.length + 1, Date.now());
      fs.writeFileSync(newFramePath, newFrameBytes, { mode: 0o600 });

      // Apply committed change witness to projection
      const appendBytes = Buffer.from('\n' + JSON.stringify({ resident_sighted: true, resident_confirmed: true,
        resident_notes: 'synthetic fixed append', timestamp: '2026-10-02T12:00:00.000Z' }) + '\n');
      const observationRelative = 'N/terra/observations/2026-10-01-observations.jsonl';
      fs.appendFileSync(path.join(engineSourceApp, observationRelative), appendBytes);
      const changedObservations = { ...fixtureTree.obsFixture,
        expectedKeptBytes: Buffer.concat([fixtureTree.obsFixture.expectedKeptBytes, appendBytes]) };
      const witnessChanges = {
        appendedObservations: { [observationRelative]: appendBytes.toString('utf8') },
        newEvents: newEventKeys,
        newPurposeEvents: [purposeOpId],
        updatedTables: [
          'sensor_logical_purpose_events',
          'sensor_logical_purpose_requests',
          'sensor_logical_rename_requests',
          'sensor_logical_name_events',
          'sensor_logical_name_reservations',
          'sensor_logical_series'
        ]
      };
      const deltaCapture = await measureCapture({ root: normScratch, kind: 'projection-delta',
        sourceBoundaries: [engineSourceApp, engineDbPath], stagingDir: path.join(scaleScratch, `${engineName}-delta-meter`),
        config: { witnessChanges, dbPath: engineDbPath, targetDir: engineStaging, sourceAppDir: engineSourceApp }
      });
      const changedFullDla = await measureControl('dla', engineDbPath, engineStaging, 'smallchange', engineName);
      const changedFullZip = await measureControl('zip', engineDbPath, engineStaging, 'smallchange', engineName);
      const changedClassA = await measureControl('class-a', engineDbPath, engineStaging, 'smallchange', engineName);

      // Build independent expected inventory for Phase 2
      const expectedInvPhase2 = buildIndependentExpectedInventory({
        appDir: engineSourceApp,
        mediaDir: engineMedia,
        db: engineDb,
        obsFixture: changedObservations,
        phase: 'smallchange'
      });

      const p2App = await engineCtx.backupSnapshot({
        modality: 'app',
        inputDir: engineStaging,
        snapshotTag: 'phase-2-smallchange',
        scratchDir: scaleScratch
      });
      const p2Media = await engineCtx.backupSnapshot({
        modality: 'media',
        inputDir: engineMedia,
        snapshotTag: 'phase-2-media-smallchange',
        scratchDir: scaleScratch
      });

      // Phase 3: Same-size restored-mtime (mutate configuration string with exact same length, restore mtime)
      const profileTargetFile = path.join(engineStaging, 'R', 'terra', 'synthetic-resident-1.json');
      if (fs.existsSync(profileTargetFile)) {
        const origStat = fs.statSync(profileTargetFile);
        const profileObj = JSON.parse(fs.readFileSync(profileTargetFile, 'utf8'));
        // Modify field while keeping exact byte length
        profileObj.notes = profileObj.notes[0] === 's' ? 'S' + profileObj.notes.slice(1) : 's' + profileObj.notes.slice(1);
        const updatedBytes = Buffer.from(JSON.stringify(profileObj, null, 2));
        if (updatedBytes.length !== origStat.size) throw new Error('Same-size fixture mutation changed byte length');
        fs.writeFileSync(profileTargetFile, updatedBytes, { mode: 0o600 });
        fs.utimesSync(profileTargetFile, origStat.atime, origStat.mtime);
      }

      const p3App = await engineCtx.backupSnapshot({
        modality: 'app',
        inputDir: engineStaging,
        snapshotTag: 'phase-3-samesize-mtime',
        scratchDir: scaleScratch
      });
      const phase3Expected = { ...expectedInvPhase2, files: { ...expectedInvPhase2.files } };
      delete phase3Expected.files['media/.writer-clock-marker'];
      for (const name of Object.keys(phase3Expected.files)) if (name.startsWith('media/')) delete phase3Expected.files[name];
      const changedProfile = fs.readFileSync(profileTargetFile);
      phase3Expected.files['R/terra/synthetic-resident-1.json'] = {
        ...phase3Expected.files['R/terra/synthetic-resident-1.json'],
        size: changedProfile.length,
        sha256: crypto.createHash('sha256').update(changedProfile).digest('hex')
      };
      const phase3RestoreDir = path.join(scaleScratch, 'restore', `${engineName}-phase3`);
      const phase3Restore = await engineCtx.restoreSnapshot({ modality: 'app', snapshotTag: 'phase-3-samesize-mtime',
        targetDir: phase3RestoreDir, scratchDir: scaleScratch, sourceBoundary: engineStaging });
      const phase3Verification = verifyRestoredTree({ restoredDir: phase3RestoreDir, expectedInventory: phase3Expected });

      // Phase 4: Clean Recovery Drill on BOTH App and Media
      const restoreAppDir = path.join(scaleScratch, 'restore', `${engineName}-app`);
      const restoreMediaDir = path.join(scaleScratch, 'restore', `${engineName}-media`);

      const restoreAppRes = await engineCtx.restoreSnapshot({
        modality: 'app',
        snapshotTag: 'phase-2-smallchange',
        targetDir: restoreAppDir,
        scratchDir: scaleScratch,
        sourceBoundary: engineStaging
      });

      const restoreMediaRes = await engineCtx.restoreSnapshot({
        modality: 'media',
        snapshotTag: 'phase-2-media-smallchange',
        targetDir: restoreMediaDir,
        scratchDir: scaleScratch,
        sourceBoundary: engineMedia
      });

      // Combined restored directory for full-root oracle verification
      const fullRestoredDir = path.join(scaleScratch, 'restore', `${engineName}-combined`);
      fs.mkdirSync(fullRestoredDir, { mode: 0o700, recursive: true });
      fs.cpSync(restoreAppDir, fullRestoredDir, { recursive: true, preserveTimestamps: true });
      fs.cpSync(restoreMediaDir, path.join(fullRestoredDir, 'media'), { recursive: true, preserveTimestamps: true });

      const sourceVerification = verifySourceToRestored({
        sourceDb: engineDb,
        sourceAppDir: engineSourceApp,
        mediaDir: engineMedia,
        restoredDir: fullRestoredDir,
        obsFixture: changedObservations,
        mtimeToleranceMs: 2000
      });
      if (restoreAppRes.straceMetrics?.status !== 'COMPLETE' || restoreMediaRes.straceMetrics?.status !== 'COMPLETE' ||
          restoreAppRes.straceMetrics.source_reads_bytes !== 0 || restoreMediaRes.straceMetrics.source_reads_bytes !== 0) {
        throw new Error('Clean reconstruction source-independence was not completely measured');
      }

      // Publication gate: point receipt is published ONLY if both modalities succeed and oracle verifies
      let pointReceipt = null;
      if (sourceVerification.ok && p2App.execResult.code === 0 && p2Media.execResult.code === 0) {
        pointReceipt = issuePointReceipt({
          scratchDir: scaleScratch,
          scale,
          phaseName: 'phase-2-smallchange',
          engineName,
          appSnapshotTag: 'phase-2-smallchange',
          mediaSnapshotTag: 'phase-2-media-smallchange'
        });
      }

      // Run Fault Injection Drills
      const faultDrills = await engineCtx.runFaultDrills(scaleScratch);

      scaleReport.engines[engineName] = {
        phase_0_seed: {
          app: measuredEngine(p0App), media: measuredEngine(p0Media),
          app_duration_ms: p0App.durationMs,
          app_strace_source_reads: measuredEngine(p0App).logical_source_read_bytes,
          media_duration_ms: p0Media.durationMs,
          media_strace_source_reads: measuredEngine(p0Media).logical_source_read_bytes
        },
        phase_1_nochange: {
          representativeness: engineName === 'borg' ? 'NOT_REPRESENTATIVE: fixture timestamp-burst/cache hazard' : 'OBSERVED_FIXTURE_WORKLOAD_ONLY',
          app: measuredEngine(p1App), media: measuredEngine(p1Media),
          app_duration_ms: p1App.durationMs,
          app_strace_source_reads: measuredEngine(p1App).logical_source_read_bytes,
          media_duration_ms: p1Media.durationMs,
          media_strace_source_reads: measuredEngine(p1Media).logical_source_read_bytes,
          unchanged_reuse_confirmed: p1App.straceMetrics?.status === 'COMPLETE' && p1App.straceMetrics.source_reads_bytes === 0
        },
        phase_2_smallchange: {
          representativeness: engineName === 'borg' ? 'NOT_REPRESENTATIVE: fixture timestamp-burst/cache hazard' : 'OBSERVED_FIXTURE_WORKLOAD_ONLY',
          app: measuredEngine(p2App), media: measuredEngine(p2Media),
          source_capture: deltaCapture,
          full_controls: { dla: changedFullDla, zip: changedFullZip, class_a: changedClassA },
          app_duration_ms: p2App.durationMs,
          app_strace_source_reads: measuredEngine(p2App).logical_source_read_bytes,
          media_duration_ms: p2Media.durationMs,
          media_strace_source_reads: measuredEngine(p2Media).logical_source_read_bytes,
          point_receipt_published: pointReceipt !== null
        },
        phase_3_samesize_mtime: {
          input_size_unchanged: true,
          restored_change_verified: phase3Verification.ok,
          app: measuredEngine(p3App),
          restore: measuredEngine(phase3Restore),
          app_duration_ms: p3App.durationMs,
          app_strace_source_reads: measuredEngine(p3App).logical_source_read_bytes
        },
        clean_recovery: {
          passed: sourceVerification.ok,
          matched_files: sourceVerification.matched_files,
          total_expected: sourceVerification.total_expected,
          table_accounting: sourceVerification.table_accounting,
          canary_leaks: sourceVerification.canary_leaks.length,
          mtime_mismatches: sourceVerification.mtime_mismatches.length,
          media_failures: sourceVerification.media_failures.length,
          dropped_tables_leaks: sourceVerification.dropped_tables_leaks.length,
          restore_app_source_reads: measuredEngine(restoreAppRes).logical_source_read_bytes,
          restore_media_source_reads: measuredEngine(restoreMediaRes).logical_source_read_bytes,
          app_metering: measuredEngine(restoreAppRes), media_metering: measuredEngine(restoreMediaRes)
        },
        fault_drills: faultDrills
      };

      if (!sourceVerification.ok || !phase3Verification.ok || !faultDrills.corruptedBase.passed ||
          !faultDrills.wrongPassphrase.passed || !faultDrills.killedProcess.passed || !pointReceipt) {
        report.overall_status = 'FAIL';
      }

      engineDb.close();
    }

    scaleReport.fixture_summary.db_closed = true;
    fixtureTree.authorityInfo.db.close();

    report.scales[scaleKey] = scaleReport;
  }

  report.completed_at = new Date().toISOString();

  // Public report normalizer: sanitize private host paths
  const publicReport = sanitizeReportForPublic(report, { privateRoots: [normScratch, toolsDir] });

  // Write report to scratchRoot/report.json with mode 0600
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
  issuePointReceipt,
  runEvaluation
};
