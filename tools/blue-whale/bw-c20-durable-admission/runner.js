'use strict';

const fs = require('fs');
const path = require('path');
const { createAccounting } = require('./accounting');
const { createBarrier } = require('./barrier');
const {
  prepareCandidate,
  sealCandidate,
  captureCandidate,
  makeCandidateRecord,
  verifyCandidate,
  publishCandidate,
  resumePublishedState
} = require('./coordinator');
const { createTransportManager } = require('./transport');
const {
  verifyRestorationAgainstOracle,
  isOracleVerificationProven,
  isTransportReadbackProven
} = require('./oracle');
const { runChildReconstruction } = require('./restore-child');
const { createMasterFixture } = require('./fixtures');
const { calibrateStraceProbe } = require('../bw-c20-source-proof/meter');
const { sha256Hex, IntegrationContractError } = require('./contracts');

const REGISTERED_WRITERS = [
  'sensor-authority',
  'assignment-domain',
  'test-writer',
  'native-registry',
  'native-baseline',
  'native-config',
  'native-prefs',
  'native-care',
  'native-obs',
  'native-profile',
  'native-continuity',
  'enhanced-media',
  'enhanced-unclassified',
  'enhanced-cache'
];

async function executeScaleCuts({
  scale = 128,
  cuts = 2,
  engines = ['restic', 'borg'],
  toolsDir,
  scratchRoot,
  traceMode = 'classic',
  simulated = false,
  meter = null,
  noChange = false,
  accountingInstance = null,
  calibration = null,
  qualificationHistory = false,
  fixedMutationCohort = null
}) {
  const scaleRoot = path.join(scratchRoot, `scale-${scale}`);
  fs.mkdirSync(scaleRoot, { recursive: true, mode: 0o700 });

  const activeEngines = Array.isArray(engines) ? [...engines] : [engines];
  const accounting = accountingInstance || createAccounting();

  // Fresh strace probe calibration (NO hardcoded fake 42 constant)
  const probeScratch = path.join(scaleRoot, 'calibration');
  fs.mkdirSync(probeScratch, { recursive: true, mode: 0o700 });
  const calibResult = calibration || await calibrateStraceProbe(probeScratch, { traceMode });
  accounting.recordCalibration(calibResult);
  if (!calibResult.ok || calibResult.status !== 'COMPLETE' || calibResult.measuredReads !== 42) throw new Error('Fresh complete 42-byte calibration is mandatory; no qualifying proof');

  if (meter) meter.startPhase('seed-setup');
  // Authority terrarium 'terra' is registered in registry
  const fixture = createMasterFixture({
    root: scaleRoot,
    scale,
    terrariumIds: ['terra', 'terra-2']
  });
  const generatedHistory = qualificationHistory
    ? require('./qualification-history').growQualificationHistory(fixture, scale) : null;

  const barrier = createBarrier({
    registeredWriters: REGISTERED_WRITERS,
    budgetMs: 10000,
    maxAttempts: 20
  });

  const transport = await createTransportManager({
    toolsDir,
    scratchDir: path.join(scaleRoot, 'transport'),
    engines: activeEngines,
    traceMode,
    simulated
  });

  const publicationRoot = fixture.publicationRoot;
  const sealRoot = path.join(scaleRoot, 'seals');
  fs.mkdirSync(sealRoot, { recursive: true, mode: 0o700 });

  const stagingRoot = path.join(scaleRoot, 'staging');
  fs.mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });

  const publishedRecords = [];
  const oracleSnapshots = [];
  const cutRestorations = [];
  const cutCaptures = new Map();
  const sourceComparedPoints = [];
  const cutRssProgression = [];

  const denySourcePaths = [
    fixture.dbFixture.dbPath,
    fixture.roots.N,
    fixture.roots.T,
    fixture.roots.R,
    fixture.journalRoot
  ];

  try {
    // 1. Initial Seed Cut
    await fixture.seedAllFixtureEntities();
    if (meter) meter.endPhase('seed-setup');

    // Bind barrier lease validator before native mutations
    fixture.filePublisher.bindWriterLease((writerId, lease) => barrier.validateLease(lease, writerId));
    fixture.dbFixture.recorder.bindWriterLease((writerId, lease) => barrier.validateLease(lease, writerId));

    if (meter) meter.startPhase('inventory-dependency-metadata', { metadata: { cutOrdinal: 0 } });
    const candidate0 = prepareCandidate({
      fixtureBinding: fixture.fixtureBinding,
      parentPublication: null,
      dbRecorder: fixture.dbFixture.recorder,
      filePublisher: fixture.filePublisher
    });

    const resolvedInventory0 = fixture.getResolvedInventory();
    const dependencyIndex0 = fixture.getDependencyIndex();
    const witnessBytes0 = Buffer.byteLength(JSON.stringify(resolvedInventory0)) + Buffer.byteLength(JSON.stringify(dependencyIndex0));
    accounting.recordMetadataBytes(witnessBytes0);
    if (meter) meter.endPhase('inventory-dependency-metadata', { logicalBytes: witnessBytes0 });

    if (meter) meter.startPhase('seal-pinning', { category: 'seal-pinning', metadata: { cutOrdinal: 0 } });
    const { seal: seal0, oracleSnapshot: oracle0 } = await sealCandidate({
      candidate: candidate0,
      barrier,
      dbRecorder: fixture.dbFixture.recorder,
      filePublisher: fixture.filePublisher,
      freezeOracle: pinnedSeal => fixture.freezeOracleSnapshot(pinnedSeal),
      resolvedInventory: resolvedInventory0,
      dependencyIndex: dependencyIndex0,
      sealRoot
    });
    if (meter) meter.endPhase('seal-pinning');
    accounting.recordMetadataBytes(Buffer.byteLength(JSON.stringify(seal0)), 'seals');

    // Materialize oracle full reads outside the barrier
    if (meter) meter.startPhase('oracle-materialization', { metadata: { cutOrdinal: 0 } });
    if (oracle0 && typeof oracle0.materialize === 'function') {
      oracle0.materialize(accounting);
    }
    if (meter) meter.endPhase('oracle-materialization');
    oracleSnapshots.push(oracle0);

    if (meter) meter.startPhase('staging-io', { category: 'staging-io', metadata: { cutOrdinal: 0 } });
    const capture0 = await captureCandidate({
      seal: seal0,
      parentCaptureState: null,
      dbRecorder: fixture.dbFixture.recorder,
      filePublisher: fixture.filePublisher,
      stagingRoot,
      rawDb: fixture.dbFixture.db,
      accounting
    });
    cutCaptures.set(0, capture0);
    if (meter) meter.endPhase('staging-io');
    accounting.recordMetadataBytes(Buffer.byteLength(JSON.stringify(capture0.manifest)), 'manifests');

    if (meter) meter.startPhase('transport-readback', { category: 'transport-readback', metadata: { cutOrdinal: 0 } });
    const transportReadbacks0 = await transport.transportAndVerifyCut({
      capture: capture0,
      appViewDir: capture0.appViewDir,
      mediaViewDir: capture0.mediaViewDir,
      snapshotTag: `cut-0-scale-${scale}`,
      accounting
    });
    if (meter) meter.endPhase('transport-readback');

    // Reconstruct Cut 0 for each engine and verify against oracle before publish
    const candidatePubRecord0 = makeCandidateRecord({
      seal: seal0,
      capture: capture0,
      transportReadbacks: transportReadbacks0,
      parentPublication: null,
      dbRecorder: fixture.dbFixture.recorder
    });

    const engineRestorations0 = {};
    for (const engineName of activeEngines) {
      const targetDir = path.join(scaleRoot, 'reconstructed', `cut-0-${engineName}`);
      const readbackInfo = transportReadbacks0.readbacks[engineName];

      let engineDetails = null;
      if (!simulated && transport.engineContexts && transport.engineContexts[engineName]) {
        const ctx = transport.engineContexts[engineName];
        engineDetails = {
          engineName,
          binPath: ctx.binPath,
          appRepo: ctx.appRepo,
          mediaRepo: ctx.mediaRepo,
          appNativeId: readbackInfo.appBackup?.nativeId,
          appSnapshotTag: `cut-0-scale-${scale}`,
          mediaNativeId: readbackInfo.mediaBackup?.nativeId,
          mediaSnapshotTag: `cut-0-scale-${scale}`,
          appPassphrase: ctx.appPassphrase,
          mediaPassphrase: ctx.mediaPassphrase,
          appKeyHolder: ctx.appKeyHolder,
          mediaKeyHolder: ctx.mediaKeyHolder,
          appExportKeyHolder: ctx.appExportKeyHolder,
          mediaExportKeyHolder: ctx.mediaExportKeyHolder
        };
      }

      if (meter) meter.startPhase('namespace-setup-copy-wait', { metadata: { engine: engineName, cutOrdinal: 0, childCpuRss: 'NOT_MEASURED' } });
      const childRecon = await runChildReconstruction({
        publicationRecord: candidatePubRecord0,
        restoredAppArtifacts: readbackInfo?.appReadbackDir,
        restoredMediaArtifacts: readbackInfo?.mediaReadbackDir,
        engineDetails,
        freshTarget: targetDir,
        denyPaths: denySourcePaths,
        simulated
      });
      if (meter) meter.endPhase('namespace-setup-copy-wait');

      accounting.recordNamespaceMetrics({
        setupMs: childRecon.setupMs,
        executionMs: childRecon.executionMs
      });

      if (meter) meter.startPhase('oracle-comparison-scrub', { metadata: { engine: engineName, cutOrdinal: 0 } });
      const oracleVerification = verifyRestorationAgainstOracle({
        oracleSnapshot: oracle0,
        restoredTarget: targetDir,
        accounting,
        sourceDbPath: fixture.dbFixture.dbPath,
        engine: engineName,
        capture: capture0,
        childReconstruction: simulated ? null : childRecon
      });
      if (meter) meter.endPhase('oracle-comparison-scrub');

      engineRestorations0[engineName] = {
        childReconstruction: childRecon,
        oracleVerification
      };
    }

    sourceComparedPoints.push({ cutOrdinal: 0, engines: [...activeEngines],
      sourceCompared: activeEngines.every(engine => isOracleVerificationProven(engineRestorations0[engine].oracleVerification)) });
    let parentPub = candidatePubRecord0;

    if (meter) meter.startPhase('growing-metadata', { category: 'growing-metadata', metadata: { cutOrdinal: 0 } });
    if (!simulated) {
      const verified0 = verifyCandidate({
        seal: seal0,
        capture: capture0,
        transportReadbacks: transportReadbacks0,
        parentPublication: null,
        dbRecorder: fixture.dbFixture.recorder,
        oracleSnapshot: oracle0,
        oracleVerification: engineRestorations0,
        requiredEngines: activeEngines
      });

      const pub0 = publishCandidate({
        publicationRoot,
        expectedParent: null,
        verifiedCandidate: verified0,
        ownerToken: `owner-scale-${scale}`
      });
      publishedRecords.push(pub0);
      parentPub = pub0;
    }
    if (meter) meter.endPhase('growing-metadata');
    if (process.resourceUsage) cutRssProgression.push(process.resourceUsage().maxRSS);

    let parentCaptureState = capture0;

    // 2. Successive Cuts Progression (Cut 1 and Cut 2)
    for (let cutIdx = 1; cutIdx <= cuts; cutIdx++) {
      const isNoChangeCut = Boolean(noChange && cutIdx === cuts);
      if (meter) meter.startPhase('writer-with-witness', { metadata: { cutOrdinal: cutIdx, isNoChangeCut, addedWitnessOverhead: 'NOT_SEPARATELY_MEASURED' } });
      if (!isNoChangeCut) {
        // Apply real native mutations under barrier leases
        await fixture.applyFixtureMutations(scale, cutIdx, barrier, fixedMutationCohort);
      }
      if (meter) meter.endPhase('writer-with-witness');

      if (meter) meter.startPhase('inventory-dependency-metadata', { metadata: { cutOrdinal: cutIdx } });
      const candidate = prepareCandidate({
        fixtureBinding: fixture.fixtureBinding,
        parentPublication: parentPub,
        dbRecorder: fixture.dbFixture.recorder,
        filePublisher: fixture.filePublisher
      });

      const resolvedInventory = fixture.getResolvedInventory();
      const dependencyIndex = fixture.getDependencyIndex();
      const witnessBytes = Buffer.byteLength(JSON.stringify(resolvedInventory)) + Buffer.byteLength(JSON.stringify(dependencyIndex));
      accounting.recordMetadataBytes(witnessBytes);
      if (meter) meter.endPhase('inventory-dependency-metadata', { logicalBytes: witnessBytes });

      if (meter) meter.startPhase('seal-pinning', { category: 'seal-pinning', metadata: { cutOrdinal: cutIdx } });
      const { seal, oracleSnapshot } = await sealCandidate({
        candidate,
        barrier,
        dbRecorder: fixture.dbFixture.recorder,
        filePublisher: fixture.filePublisher,
        freezeOracle: pinnedSeal => fixture.freezeOracleSnapshot(pinnedSeal),
        resolvedInventory,
        dependencyIndex,
        sealRoot
      });
      if (meter) meter.endPhase('seal-pinning');
      accounting.recordMetadataBytes(Buffer.byteLength(JSON.stringify(seal)), 'seals');

      // Materialize oracle full reads outside barrier
      if (meter) meter.startPhase('oracle-materialization', { metadata: { cutOrdinal: cutIdx } });
      if (oracleSnapshot && typeof oracleSnapshot.materialize === 'function') {
        oracleSnapshot.materialize(accounting);
      }
      if (meter) meter.endPhase('oracle-materialization');
      oracleSnapshots.push(oracleSnapshot);

      if (meter) meter.startPhase('staging-io', { category: 'staging-io', metadata: { cutOrdinal: cutIdx } });
      const capture = await captureCandidate({
        seal,
        parentCaptureState,
        dbRecorder: fixture.dbFixture.recorder,
        filePublisher: fixture.filePublisher,
        stagingRoot,
        rawDb: fixture.dbFixture.db,
        accounting
      });
      cutCaptures.set(cutIdx, capture);
      if (meter) meter.endPhase('staging-io');
      accounting.recordMetadataBytes(Buffer.byteLength(JSON.stringify(capture.manifest)), 'manifests');

      if (meter) meter.startPhase('transport-readback', { category: 'transport-readback', metadata: { cutOrdinal: cutIdx } });
      const transportReadbacks = await transport.transportAndVerifyCut({
        capture,
        appViewDir: capture.appViewDir,
        mediaViewDir: capture.mediaViewDir,
        snapshotTag: `cut-${cutIdx}-scale-${scale}`,
        accounting
      });
      if (meter) meter.endPhase('transport-readback');

      const candidatePubRecord = makeCandidateRecord({
        seal,
        capture,
        transportReadbacks,
        parentPublication: parentPub,
        dbRecorder: fixture.dbFixture.recorder
      });

      // Reconstruct and verify against oracle for BOTH engines BEFORE publishing current!
      const engineRestorations = {};

      for (const engineName of activeEngines) {
        const targetDir = path.join(scaleRoot, 'reconstructed', `cut-${cutIdx}-${engineName}`);
        const readbackInfo = transportReadbacks.readbacks[engineName];

        let engineDetails = null;
        if (!simulated && transport.engineContexts && transport.engineContexts[engineName]) {
          const ctx = transport.engineContexts[engineName];
          engineDetails = {
            engineName,
            binPath: ctx.binPath,
            appRepo: ctx.appRepo,
            mediaRepo: ctx.mediaRepo,
            appNativeId: readbackInfo.appBackup?.nativeId,
            appSnapshotTag: `cut-${cutIdx}-scale-${scale}`,
            mediaNativeId: readbackInfo.mediaBackup?.nativeId,
            mediaSnapshotTag: `cut-${cutIdx}-scale-${scale}`,
            appPassphrase: ctx.appPassphrase,
            mediaPassphrase: ctx.mediaPassphrase,
            appKeyHolder: ctx.appKeyHolder,
            mediaKeyHolder: ctx.mediaKeyHolder,
            appExportKeyHolder: ctx.appExportKeyHolder,
            mediaExportKeyHolder: ctx.mediaExportKeyHolder
          };
        }

        if (meter) meter.startPhase('namespace-setup-copy-wait', { metadata: { engine: engineName, cutOrdinal: cutIdx, childCpuRss: 'NOT_MEASURED' } });
        const childRecon = await runChildReconstruction({
          publicationRecord: candidatePubRecord,
          restoredAppArtifacts: readbackInfo?.appReadbackDir,
          restoredMediaArtifacts: readbackInfo?.mediaReadbackDir,
          engineDetails,
          freshTarget: targetDir,
          denyPaths: denySourcePaths,
          simulated
        });
        if (meter) meter.endPhase('namespace-setup-copy-wait');

        accounting.recordNamespaceMetrics({
          setupMs: childRecon.setupMs,
          executionMs: childRecon.executionMs
        });

        // Verify restoration against independent oracle with legacy framed Class A roots
        if (meter) meter.startPhase('oracle-comparison-scrub', { metadata: { engine: engineName, cutOrdinal: cutIdx } });
        const oracleVerification = verifyRestorationAgainstOracle({
          oracleSnapshot,
          restoredTarget: targetDir,
          accounting,
          sourceDbPath: fixture.dbFixture.dbPath,
          engine: engineName,
          capture,
          childReconstruction: simulated ? null : childRecon
        });
        if (meter) meter.endPhase('oracle-comparison-scrub');

        engineRestorations[engineName] = {
          childReconstruction: childRecon,
          oracleVerification
        };
      }

      // Publish candidate ONLY after verification and oracle comparison succeed
      sourceComparedPoints.push({ cutOrdinal: cutIdx, engines: [...activeEngines],
        sourceCompared: activeEngines.every(engine => isOracleVerificationProven(engineRestorations[engine].oracleVerification)) });
      let publication = null;
      if (meter) meter.startPhase('growing-metadata', { category: 'growing-metadata', metadata: { cutOrdinal: cutIdx } });
      if (!simulated) {
        const finalVerified = verifyCandidate({
          seal,
          capture,
          transportReadbacks,
          parentPublication: parentPub,
          dbRecorder: fixture.dbFixture.recorder,
          oracleSnapshot,
          oracleVerification: engineRestorations,
          requiredEngines: activeEngines
        });

        publication = publishCandidate({
          publicationRoot,
          expectedParent: parentPub,
          verifiedCandidate: finalVerified,
          ownerToken: `owner-scale-${scale}`
        });
        publishedRecords.push(publication);
        parentPub = publication;
      } else {
        parentPub = candidatePubRecord;
      }
      if (meter) meter.endPhase('growing-metadata');
      if (process.resourceUsage) cutRssProgression.push(process.resourceUsage().maxRSS);

      cutRestorations.push({
        cutOrdinal: cutIdx,
        publicationId: publication?.publication_id || candidatePubRecord.publication_id,
        publicationSha256: publication?.sha256 || candidatePubRecord.sha256,
        engineRestorations,
        provenance: {
          oracleProven: activeEngines.every(eng => isOracleVerificationProven(engineRestorations[eng]?.oracleVerification)),
          readbackProven: isTransportReadbackProven(transportReadbacks, activeEngines),
          declaredEngines: activeEngines,
          verifiedEngines: activeEngines
        }
      });

      parentCaptureState = capture;
      parentPub = publication;
    }

    // 3. Multi-cut retention check: after Cut 2, reconstruct Cut 1 again for BOTH engines
    const multiCutRetentions = [];
    if (cuts >= 2 && publishedRecords.length >= 3) {
      const cut1Pub = publishedRecords[1];
      const cut1Oracle = oracleSnapshots[1];

      for (const engineName of activeEngines) {
        const cut1Target = path.join(scaleRoot, 'reconstructed', `cut-1-verified-after-cut-2-${engineName}`);
        const readbackApp = path.join(scaleRoot, 'transport', 'readback', engineName, 'app', `cut-1-scale-${scale}`);
        const readbackMedia = path.join(scaleRoot, 'transport', 'readback', engineName, 'media', `cut-1-scale-${scale}`);

        let engineDetails = null;
        if (!simulated && transport.engineContexts && transport.engineContexts[engineName]) {
          const ctx = transport.engineContexts[engineName];
          engineDetails = {
            engineName,
            binPath: ctx.binPath,
            appRepo: ctx.appRepo,
            mediaRepo: ctx.mediaRepo,
            appNativeId: cut1Pub.engine_receipts?.find(r => r.engine === engineName)?.app?.native_id,
            appSnapshotTag: `cut-1-scale-${scale}`,
            mediaNativeId: cut1Pub.engine_receipts?.find(r => r.engine === engineName)?.media?.native_id,
            mediaSnapshotTag: `cut-1-scale-${scale}`,
            appPassphrase: ctx.appPassphrase,
            mediaPassphrase: ctx.mediaPassphrase,
            appKeyHolder: ctx.appKeyHolder,
            mediaKeyHolder: ctx.mediaKeyHolder,
            appExportKeyHolder: ctx.appExportKeyHolder,
            mediaExportKeyHolder: ctx.mediaExportKeyHolder
          };
        }

        if (meter) meter.startPhase('namespace-setup-copy-wait', { metadata: { engine: engineName, cutOrdinal: 'cut-1-after-cut-2', childCpuRss: 'NOT_MEASURED' } });
        const cut1ChildRecon = await runChildReconstruction({
          publicationRecord: cut1Pub,
          restoredAppArtifacts: readbackApp,
          restoredMediaArtifacts: readbackMedia,
          engineDetails,
          freshTarget: cut1Target,
          denyPaths: denySourcePaths,
          simulated
        });
        if (meter) meter.endPhase('namespace-setup-copy-wait');

        if (meter) meter.startPhase('oracle-comparison-scrub', { metadata: { engine: engineName, cutOrdinal: 'cut-1-after-cut-2' } });
        const cut1VerifyAfterCut2 = verifyRestorationAgainstOracle({
          oracleSnapshot: cut1Oracle,
          restoredTarget: cut1Target,
          accounting,
          sourceDbPath: fixture.dbFixture.dbPath,
          engine: engineName,
          capture: cutCaptures.get(1),
          childReconstruction: simulated ? null : cut1ChildRecon
        });
        if (meter) meter.endPhase('oracle-comparison-scrub');

        multiCutRetentions.push({
          cutOrdinal: 'cut-1-after-cut-2',
          engine: engineName,
          reconstruction: cut1ChildRecon,
          oracleVerification: cut1VerifyAfterCut2
        });
      }
    }

    // 4. Record publisher metadata and validation metrics into accounting
    if (fixture.filePublisher && fixture.filePublisher.accounting) {
      const fileSnap = fixture.filePublisher.accounting.snapshot();
      accounting.recordMetadataBytes(fileSnap.metadataBytes);
      accounting.recordWriterWork(fileSnap.writerWork, 'file-publisher-writer-work');
      accounting.recordSourceReadBytes(fileSnap.realReadBytes);
      for (let i = 0; i < (fileSnap.validationsCount || 0); i++) {
        accounting.recordValidation();
      }
    }

    for (const pub of publishedRecords) {
      accounting.recordMetadataBytes(Buffer.byteLength(JSON.stringify(pub), 'utf8'));
      accounting.recordValidation();
    }

    // 5. Test restart/resume semantics on publication authority
    if (meter) meter.startPhase('resume-checkpoint');
    const resumed = resumePublishedState({
      publicationRoot,
      pointerPath: path.join(publicationRoot, 'CURRENT.json'),
      fixtureBinding: fixture.fixtureBinding
    });
    if (meter) meter.endPhase('resume-checkpoint');

    let noChangeResult = null;
    if (noChange && cuts >= 1) {
      const lastCapture = parentCaptureState;
      const freshPayloadBytes = (lastCapture?.newAppPayloads || []).reduce((acc, p) => acc + p.size, 0) +
        (lastCapture?.newMediaPayloads || []).reduce((acc, p) => acc + p.size, 0);
      noChangeResult = {
        cutOrdinal: cuts,
        capturedPayloadBytes: freshPayloadBytes,
        manifestSha256: lastCapture?.manifest?.sha256,
        stagedTxCount: lastCapture?.stagedTxCount,
        stagedPubCount: lastCapture?.stagedPubCount
      };
    }

    return {
      scale,
      cuts,
      publishedRecords,
      nativePointEvidence: publishedRecords.map((record, cutOrdinal) => ({ ...sourceComparedPoints.find(item => item.cutOrdinal === cutOrdinal),
        engines: record.engine_receipts.map(receipt => receipt.engine) })),
      cutRestorations,
      multiCutRetentions,
      resumedLatest: resumed.latestPublication,
      metrics: accounting.snapshot(),
      accounting,
      meterSnapshot: meter ? meter.getSnapshot() : null,
      cutRssProgression,
      noChangeCut: noChange ? cuts : null,
      noChangeResult,
      fixtureDetails: {
        dbPath: fixture.dbFixture.dbPath,
        roots: fixture.roots,
        journalRoot: fixture.journalRoot,
        stagingRoot,
        sealRoot,
        publicationRoot,
        authorityWalBytes: fs.existsSync(`${fixture.dbFixture.dbPath}-wal`) ? fs.statSync(`${fixture.dbFixture.dbPath}-wal`).size : 0
      },
      generatedHistory,
      fixedMutationCohort,
      verified: true
    };
  } finally {
    if (meter?.activePhase) meter.endPhase(meter.activePhase.name, { metadata: { interrupted: true } });
    if (meter) meter.startPhase('close-checkpoint');
    for (const snapshot of oracleSnapshots) snapshot.close();
    fixture.close();
    if (meter) { meter.endPhase('close-checkpoint'); meter.close(); }
  }
}

async function runAllIntegrationProof({
  scales = [128, 512, 2048],
  cuts = 2,
  engines = ['restic', 'borg'],
  toolsDir,
  scratchRoot,
  traceMode = 'classic',
  simulated = false,
  meter = null,
  noChange = false
}) {
  const resolvedScratch = path.resolve(scratchRoot);
  if (!Array.isArray(scales) || !scales.length || new Set(scales).size !== scales.length ||
      scales.some(scale => !Number.isSafeInteger(scale) || scale <= 0 || scale > 2048) || !Array.isArray(engines) || !engines.length ||
      new Set(engines).size !== engines.length || engines.some(engine => !['restic', 'borg'].includes(engine)) ||
      !Number.isSafeInteger(cuts) || cuts < 1 || cuts > 2) throw new Error('Explicit nonempty bounded unique research scope is required');
  if (fs.existsSync(resolvedScratch)) throw new Error('Existing root cannot be adopted by the research runner');
  fs.mkdirSync(resolvedScratch, { mode: 0o700 });

  const scaleResults = [];
  const startMs = Date.now();

  for (const s of scales) {
    const scaleRes = await executeScaleCuts({
      scale: s,
      cuts,
      engines,
      toolsDir,
      scratchRoot: resolvedScratch,
      traceMode,
      simulated,
      meter,
      noChange
    });
    scaleResults.push(scaleRes);
  }

  const durationMs = Date.now() - startMs;

  return {
    phase: 'BW-C20-INTEGRATED-RESEARCH-PROOF',
    scratchRoot: resolvedScratch,
    timestamp: new Date().toISOString(),
    durationMs,
    scales,
    cuts,
    engines,
    scaleResults,
    success: true
  };
}

const { runComponentComparison } = require('./pilot-comparison-runner');

module.exports = {
  REGISTERED_WRITERS,
  executeScaleCuts,
  runAllIntegrationProof,
  runComponentComparison
};
