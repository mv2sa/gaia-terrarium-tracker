'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createStrictCoreFixture, createPublicationVector } = require('./helpers/bw-c20-durable-integration-core-fixture');
const { createMasterFixture } = require('../tools/blue-whale/bw-c20-durable-admission/fixtures');
const { createBarrier } = require('../tools/blue-whale/bw-c20-durable-admission/barrier');
const { createTransportManager } = require('../tools/blue-whale/bw-c20-durable-admission/transport');
const {
  freezeSourceOracle,
  verifyRestorationAgainstOracle,
  isVerifiedOracleResult,
  getVerifiedOracleProvenance
} = require('../tools/blue-whale/bw-c20-durable-admission/oracle');
const restorationOrigin = require('../tools/blue-whale/bw-c20-durable-admission/restoration-origin');
const restoreChild = require('../tools/blue-whale/bw-c20-durable-admission/restore-child');
const {
  hasReconstructionOrigin,
  getReconstructionOrigin,
  assertReconstructionOriginMatches
} = restorationOrigin;
const {
  runChildReconstruction,
  isBwrapAvailable
} = restoreChild;
const {
  prepareCandidate,
  sealCandidate,
  captureCandidate,
  makeCandidateRecord,
  verifyCandidate,
  publishCandidate
} = require('../tools/blue-whale/bw-c20-durable-admission/coordinator');
const { sha256Hex } = require('../tools/blue-whale/bw-c20-durable-admission/contracts');

const TOOLS_DIR = process.env.BW_C20_TEST_ENGINE_DIR || '';
const hasNativeTools = Boolean(
  TOOLS_DIR &&
  fs.existsSync(path.join(TOOLS_DIR, 'restic')) &&
  fs.existsSync(path.join(TOOLS_DIR, 'borg')) &&
  isBwrapAvailable()
);
const nativeEngineTest = hasNativeTools ? test : test.skip;

describe('BW-C20 Verification-Origin Hardening and Trust Boundary', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-verify-origin-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('1. Trust boundary: registrar is strictly private; fake/caller-shaped results cannot register or qualify', () => {
    // Neither restoration-origin nor restore-child exports a registration function or factory
    expect(restorationOrigin.registerReconstructionResult).toBeUndefined();
    expect(restoreChild.registerReconstructionResult).toBeUndefined();

    // Fabricated caller-shaped child reconstruction has no registered origin in WeakMap
    const fakeChild = Object.freeze({
      tablesReconstructed: 41,
      filesReconstructed: 10,
      verificationDigest: sha256Hex('fake'),
      namespaceType: 'bwrap'
    });

    expect(hasReconstructionOrigin(fakeChild)).toBe(false);
    expect(getReconstructionOrigin(fakeChild)).toBeNull();

    expect(() => assertReconstructionOriginMatches({
      childReconstruction: fakeChild,
      engine: 'restic',
      restoredTarget: tmpRoot,
      seal: { sha256: sha256Hex('seal') },
      capture: { manifest: { sha256: sha256Hex('desc') } }
    })).toThrow(/no registered qualifying bwrap origin/);
  });

  test('2. Pre-extraction validation: rejects unknown engines, missing/invalid IDs, receipt mismatches, and bound tree overlapping denyPaths', async () => {
    const validPub = createPublicationVector(1, null, {
      engine_receipts: [
        {
          engine: 'restic',
          receipt_status: 'VERIFIED_NATIVE',
          app: { native_id: '1'.repeat(64), snapshot_tag: 'tag-1' },
          media: { native_id: '2'.repeat(64), snapshot_tag: 'tag-1' },
          readback_sha256: sha256Hex('rb-1')
        }
      ]
    });

    const targetDir = path.join(tmpRoot, 'pre-extract-target');
    fs.mkdirSync(targetDir, { recursive: true });
    const probe = path.join(tmpRoot, 'probe.txt');
    fs.writeFileSync(probe, 'probe');

    // Unknown engine
    await expect(runChildReconstruction({
      publicationRecord: validPub,
      freshTarget: targetDir,
      denyPaths: [probe],
      engineDetails: {
        engineName: 'tar',
        appNativeId: '1'.repeat(64),
        mediaNativeId: '2'.repeat(64)
      }
    })).rejects.toThrow(/Unknown engine/);

    // Missing native archive ID
    await expect(runChildReconstruction({
      publicationRecord: validPub,
      freshTarget: targetDir,
      denyPaths: [probe],
      engineDetails: {
        engineName: 'restic',
        appNativeId: null,
        mediaNativeId: '2'.repeat(64)
      }
    })).rejects.toThrow(/appNativeId and mediaNativeId are required/);

    // Non-64hex native archive ID (e.g. 'latest' alias rejected)
    await expect(runChildReconstruction({
      publicationRecord: validPub,
      freshTarget: targetDir,
      denyPaths: [probe],
      engineDetails: {
        engineName: 'restic',
        appNativeId: 'latest',
        mediaNativeId: '2'.repeat(64)
      }
    })).rejects.toThrow(/Native archive IDs must be 64-hex strings/);

    // Mismatched archive ID against publication receipt rejects BEFORE extraction
    await expect(runChildReconstruction({
      publicationRecord: validPub,
      freshTarget: targetDir,
      denyPaths: [probe],
      engineDetails: {
        engineName: 'restic',
        appNativeId: '9'.repeat(64),
        mediaNativeId: '2'.repeat(64)
      }
    })).rejects.toThrow(/do not match publication receipts/);

    // Simulated receipt rejects BEFORE extraction
    const pubWithSimulatedReceipt = createPublicationVector(1, null, {
      engine_receipts: [
        {
          engine: 'restic',
          receipt_status: 'VERIFIED_NATIVE',
          simulated: true,
          app: { native_id: '1'.repeat(64), snapshot_tag: 'tag-1' },
          media: { native_id: '2'.repeat(64), snapshot_tag: 'tag-1' },
          readback_sha256: sha256Hex('rb-1')
        }
      ]
    });
    await expect(runChildReconstruction({
      publicationRecord: pubWithSimulatedReceipt,
      freshTarget: targetDir,
      denyPaths: [probe],
      engineDetails: {
        engineName: 'restic',
        appNativeId: '1'.repeat(64),
        mediaNativeId: '2'.repeat(64)
      }
    })).rejects.toThrow(/not verified native/);

    // Symlink alias pointing into target directory rejects BEFORE extraction (overlaps bound tree)
    const symlinkToTarget = path.join(tmpRoot, 'symlink-to-target');
    fs.symlinkSync(targetDir, symlinkToTarget);
    await expect(runChildReconstruction({
      publicationRecord: validPub,
      freshTarget: targetDir,
      denyPaths: [symlinkToTarget],
      engineDetails: {
        engineName: 'restic',
        appNativeId: '1'.repeat(64),
        mediaNativeId: '2'.repeat(64)
      }
    })).rejects.toThrow(/overlaps with bound container path/);

    // Direct bound path in denyPaths (e.g. inside /usr or target) rejects BEFORE extraction
    await expect(runChildReconstruction({
      publicationRecord: validPub,
      freshTarget: targetDir,
      denyPaths: ['/usr'],
      engineDetails: {
        engineName: 'restic',
        appNativeId: '1'.repeat(64),
        mediaNativeId: '2'.repeat(64)
      }
    })).rejects.toThrow(/overlaps with bound container path/);

    // Harmless symlink to an unbound outside source file succeeds in preflight check
    const unboundFile = path.join(tmpRoot, 'outside-unbound.txt');
    fs.writeFileSync(unboundFile, 'unbound');
    const symlinkToUnbound = path.join(tmpRoot, 'symlink-to-unbound.txt');
    fs.symlinkSync(unboundFile, symlinkToUnbound);

    // Should not throw DENIED_PATH_IN_BOUND_TREE for harmless unbound symlink
    if (!isBwrapAvailable()) {
      await expect(runChildReconstruction({
        publicationRecord: validPub,
        freshTarget: path.join(tmpRoot, 'target-unbound'),
        denyPaths: [symlinkToUnbound],
        engineDetails: {
          engineName: 'restic',
          appNativeId: '1'.repeat(64),
          mediaNativeId: '2'.repeat(64)
        }
      })).rejects.toMatchObject({
        name: 'IntegrationContractError',
        code: 'BWRAP_UNAVAILABLE'
      });
    }

    // Deterministic missing-bwrap coverage: regardless of host bwrap availability,
    // verify fail-closed typed BWRAP_UNAVAILABLE rejection with no unisolated fallback.
    let isolatedRunChild;
    let spawnSyncMock;
    try {
      jest.isolateModules(() => {
        const actualChildProcess = jest.requireActual('child_process');
        spawnSyncMock = jest.fn(cmd => {
          if (cmd !== 'bwrap') throw new Error('Unexpected extraction or unisolated child process');
          return { status: 1, stdout: '', stderr: 'bwrap: not found' };
        });
        jest.doMock('child_process', () => ({
          ...actualChildProcess,
          spawnSync: spawnSyncMock
        }));
        isolatedRunChild = require('../tools/blue-whale/bw-c20-durable-admission/restore-child').runChildReconstruction;
      });

      await expect(isolatedRunChild({
        publicationRecord: validPub,
        freshTarget: path.join(tmpRoot, 'target-unbound-mock'),
        denyPaths: [symlinkToUnbound],
        engineDetails: {
          engineName: 'restic',
          appNativeId: '1'.repeat(64),
          mediaNativeId: '2'.repeat(64)
        }
      })).rejects.toMatchObject({
        name: 'IntegrationContractError',
        code: 'BWRAP_UNAVAILABLE'
      });

      expect(spawnSyncMock).toHaveBeenCalled();
      for (const call of spawnSyncMock.mock.calls) {
        expect(call[0]).toBe('bwrap');
      }
    } finally {
      jest.dontMock('child_process');
    }
  });

  test('3. Standalone oracle comparisons succeed for byte validation but cannot qualify candidates without registered origin', async () => {
    const fixture = await createStrictCoreFixture({ root: path.join(tmpRoot, 'strict-fixture'), scale: 16 });
    const journalDir = path.join(tmpRoot, 'strict-fixture', 'files', 'journals');
    fs.mkdirSync(journalDir, { recursive: true });

    const pin = seal => freezeSourceOracle({
      dbPath: fixture.database.dbPath,
      roots: fixture.files.roots,
      registry: fixture.files.registry,
      journalRoot: journalDir,
      seal
    });

    const sealed = await fixture.seal({ freezeOracle: pin });
    const snapshot = sealed.oracleSnapshot;
    snapshot.materialize();
    const capture = await fixture.capture({ seal: sealed.seal });
    const record = fixture.makeRecord({ seal: sealed.seal, capture });
    const targetDir = path.join(tmpRoot, 'standalone-restored');
    fixture.reconstruct({ publicationRecord: record, capture, freshTarget: targetDir });

    // Standalone verification (without childReconstruction)
    const verification = verifyRestorationAgainstOracle({
      oracleSnapshot: snapshot,
      restoredTarget: targetDir,
      engine: 'restic',
      capture
    });

    expect(verification.matched).toBe(true);
    expect(verification.tablesChecked).toBe(41);
    expect(verification.provenance.hasRegisteredOrigin).toBe(false);

    // Standalone provenance copy is deeply frozen
    const prov = getVerifiedOracleProvenance(verification);
    expect(prov.hasRegisteredOrigin).toBe(false);
    expect(prov.childReconstruction).toBeNull();
    expect(Object.isFrozen(prov)).toBe(true);

    // Non-qualifying checks pass, qualifying checks fail
    expect(isVerifiedOracleResult({ restic: verification }, sealed.seal, capture, { requireOrigin: false })).toBe(true);
    expect(isVerifiedOracleResult({ restic: verification }, sealed.seal, capture, { requireOrigin: true })).toBe(false);

    // Admission verifyCandidate rejects standalone verification
    const transportReadbacks = {
      receipts: [
        { engine: 'restic', receipt_status: 'VERIFIED_NATIVE', app: { native_id: '1'.repeat(64) }, media: { native_id: '2'.repeat(64) }, readback_sha256: '3'.repeat(64) },
        { engine: 'borg', receipt_status: 'VERIFIED_NATIVE', app: { native_id: '4'.repeat(64) }, media: { native_id: '5'.repeat(64) }, readback_sha256: '6'.repeat(64) }
      ]
    };
    const transportMod = require('../tools/blue-whale/bw-c20-durable-admission/transport');
    const spy = jest.spyOn(transportMod, 'isVerifiedTransportReadbacks').mockReturnValue(true);

    expect(() => verifyCandidate({
      seal: sealed.seal,
      capture,
      transportReadbacks,
      parentPublication: null,
      dbRecorder: fixture.database.recorder,
      oracleVerification: { restic: verification, borg: verification },
      requiredEngines: ['restic', 'borg']
    })).toThrow(/Independent actual source comparisons/);

    spy.mockRestore();
    fixture.close();
  });

  test('4. Direct artifact-only and simulated namespace outcomes do not register for qualification', async () => {
    if (!isBwrapAvailable()) return;

    const fixture = await createStrictCoreFixture({ root: path.join(tmpRoot, 'artifact-fixture'), scale: 16 });
    const sealed = await fixture.seal();
    const capture = await fixture.capture({ seal: sealed.seal });
    const record = fixture.makeRecord({ seal: sealed.seal, capture });
    const targetDir = path.join(tmpRoot, 'artifact-target');
    const probe = path.join(tmpRoot, 'artifact-probe.txt');
    fs.writeFileSync(probe, 'probe');

    // Direct artifact-only (no engineDetails) under bwrap
    const artifactRecon = await runChildReconstruction({
      publicationRecord: record,
      restoredAppArtifacts: capture.appViewDir,
      restoredMediaArtifacts: capture.mediaViewDir,
      freshTarget: targetDir,
      denyPaths: [probe],
      simulated: false
    });

    expect(artifactRecon.namespaceType).toBe('bwrap');
    expect(artifactRecon.tablesReconstructed).toBe(41);
    expect(hasReconstructionOrigin(artifactRecon)).toBe(false);
    expect(getReconstructionOrigin(artifactRecon)).toBeNull();

    fixture.close();
  });

  nativeEngineTest('5. Genuine native qualified reconstruction, oracle binding, candidate publication, and attack vectors', async () => {
    const fixtureRoot = path.join(tmpRoot, 'genuine-native-fixture');
    const fixture = createMasterFixture({ root: fixtureRoot, scale: 8 });

    const barrier = createBarrier({
      registeredWriters: [
        'sensor-authority',
        'native-care',
        'native-obs',
        'native-continuity',
        'native-profile',
        'enhanced-media',
        'enhanced-unclassified'
      ]
    });
    fixture.filePublisher.bindWriterLease((w, l) => (w === 'enhanced-seed' ? true : barrier.validateLease(l, w)));
    fixture.dbFixture.recorder.bindWriterLease((w, l) => barrier.validateLease(l, w));

    await fixture.seedAllFixtureEntities();

    const c0 = prepareCandidate({
      fixtureBinding: fixture.fixtureBinding,
      parentPublication: null,
      dbRecorder: fixture.dbFixture.recorder,
      filePublisher: fixture.filePublisher
    });

    const s0 = await sealCandidate({
      candidate: c0,
      barrier,
      dbRecorder: fixture.dbFixture.recorder,
      filePublisher: fixture.filePublisher,
      freezeOracle: seal => fixture.freezeOracleSnapshot(seal),
      resolvedInventory: fixture.getResolvedInventory(),
      dependencyIndex: fixture.getDependencyIndex(),
      sealRoot: path.join(fixtureRoot, 'seals')
    });

    const cap0 = await captureCandidate({
      seal: s0.seal,
      parentCaptureState: null,
      dbRecorder: fixture.dbFixture.recorder,
      filePublisher: fixture.filePublisher,
      stagingRoot: path.join(tmpRoot, 'staging'),
      rawDb: fixture.dbFixture.db
    });

    const transport = await createTransportManager({
      toolsDir: TOOLS_DIR,
      scratchDir: path.join(tmpRoot, 'transport'),
      engines: ['restic', 'borg'],
      traceMode: 'classic'
    });

    const transportReadbacks = await transport.transportAndVerifyCut({
      appViewDir: cap0.appViewDir,
      mediaViewDir: cap0.mediaViewDir,
      snapshotTag: 'cut-0-genuine'
    });

    const candidateRecord = makeCandidateRecord({
      seal: s0.seal,
      capture: cap0,
      transportReadbacks,
      parentPublication: null,
      dbRecorder: fixture.dbFixture.recorder
    });

    // Harmless symlink alias to actual unbound source
    const outsideUnboundFile = path.join(tmpRoot, 'outside-extra-unbound.txt');
    fs.writeFileSync(outsideUnboundFile, 'unbound');
    const symlinkToUnbound = path.join(tmpRoot, 'symlink-extra-unbound.txt');
    fs.symlinkSync(outsideUnboundFile, symlinkToUnbound);

    const allSealedSourcePaths = [
      fixture.dbFixture.dbPath,
      fixture.roots.N,
      fixture.roots.T,
      fixture.roots.R,
      fixture.journalRoot,
      symlinkToUnbound
    ];

    const oracleResults = {};
    const childRecons = {};

    for (const engine of ['restic', 'borg']) {
      const ctx = transport.engineContexts[engine];
      const readback = transportReadbacks.readbacks[engine];
      const target = path.join(tmpRoot, `genuine-verified-${engine}`);

      const recon = await runChildReconstruction({
        publicationRecord: candidateRecord,
        freshTarget: target,
        restoredAppArtifacts: readback.appReadbackDir,
        restoredMediaArtifacts: readback.mediaReadbackDir,
        denyPaths: allSealedSourcePaths,
        engineDetails: {
          engineName: engine,
          binPath: ctx.binPath,
          appRepo: ctx.appRepo,
          mediaRepo: ctx.mediaRepo,
          appNativeId: readback.appBackup.nativeId,
          mediaNativeId: readback.mediaBackup.nativeId,
          appSnapshotTag: 'cut-0-genuine',
          mediaSnapshotTag: 'cut-0-genuine',
          appPassphrase: ctx.appPassphrase,
          mediaPassphrase: ctx.mediaPassphrase,
          appKeyHolder: ctx.appKeyHolder,
          mediaKeyHolder: ctx.mediaKeyHolder,
          appExportKeyHolder: ctx.appExportKeyHolder,
          mediaExportKeyHolder: ctx.mediaExportKeyHolder
        }
      });

      // Assert genuine native registration
      expect(hasReconstructionOrigin(recon)).toBe(true);
      const origin = getReconstructionOrigin(recon);
      expect(origin.qualifying).toBe(true);
      expect(origin.engine).toBe(engine);
      expect(origin.appNativeId).toBe(readback.appBackup.nativeId);
      expect(origin.mediaNativeId).toBe(readback.mediaBackup.nativeId);
      expect(origin.targetDir).toBe(path.resolve(target));
      expect(origin.namespaceType).toBe('bwrap');
      expect(origin.simulated).toBe(false);
      // Canonicalized unbound symlink alias was recorded as its realpath
      expect(origin.denyPaths).toContain(fs.realpathSync(outsideUnboundFile));

      // Verify origin immutability
      expect(Object.isFrozen(origin)).toBe(true);
      expect(Object.isFrozen(origin.denyPaths)).toBe(true);
      expect(() => { origin.qualifying = false; }).toThrow();

      const oracleVerification = verifyRestorationAgainstOracle({
        oracleSnapshot: s0.oracleSnapshot,
        restoredTarget: target,
        engine,
        capture: cap0,
        childReconstruction: recon
      });

      expect(oracleVerification.matched).toBe(true);
      expect(oracleVerification.provenance.hasRegisteredOrigin).toBe(true);

      const prov = getVerifiedOracleProvenance(oracleVerification);
      expect(prov.hasRegisteredOrigin).toBe(true);
      expect(prov.childReconstruction).toBe(recon);
      expect(Object.isFrozen(prov)).toBe(true);
      expect(() => { prov.engine = 'tampered'; }).toThrow();

      childRecons[engine] = recon;
      oracleResults[engine] = {
        childReconstruction: recon,
        oracleVerification
      };
    }

    // 1. Legitimate candidate qualifies and publishes
    const verified = verifyCandidate({
      seal: s0.seal,
      capture: cap0,
      transportReadbacks,
      parentPublication: null,
      dbRecorder: fixture.dbFixture.recorder,
      oracleVerification: oracleResults,
      requiredEngines: ['restic', 'borg']
    });

    expect(verified).toBeDefined();
    expect(verified.publicationRecord.verification_scope.new_payload_readback).toBe('complete');

    const published = publishCandidate({
      publicationRoot: path.join(tmpRoot, 'publication'),
      expectedParent: null,
      verifiedCandidate: verified,
      ownerToken: 'owner-genuine-token'
    });
    expect(published.publication_id).toBe(verified.publicationRecord.publication_id);

    // 2. Attack: incomplete 4-deny set missing journalRoot -> DENIAL_PATHS_INCOMPLETE
    const incompleteRecon = await runChildReconstruction({
      publicationRecord: candidateRecord,
      freshTarget: path.join(tmpRoot, 'incomplete-target'),
      restoredAppArtifacts: transportReadbacks.readbacks.restic.appReadbackDir,
      restoredMediaArtifacts: transportReadbacks.readbacks.restic.mediaReadbackDir,
      denyPaths: [fixture.dbFixture.dbPath, fixture.roots.N, fixture.roots.T, fixture.roots.R], // journalRoot omitted!
      engineDetails: {
        engineName: 'restic',
        binPath: transport.engineContexts.restic.binPath,
        appRepo: transport.engineContexts.restic.appRepo,
        mediaRepo: transport.engineContexts.restic.mediaRepo,
        appNativeId: transportReadbacks.readbacks.restic.appBackup.nativeId,
        mediaNativeId: transportReadbacks.readbacks.restic.mediaBackup.nativeId,
        appSnapshotTag: 'cut-0-genuine',
        mediaSnapshotTag: 'cut-0-genuine',
        appPassphrase: transport.engineContexts.restic.appPassphrase,
        mediaPassphrase: transport.engineContexts.restic.mediaPassphrase,
        appKeyHolder: transport.engineContexts.restic.appKeyHolder,
        mediaKeyHolder: transport.engineContexts.restic.mediaKeyHolder,
        appExportKeyHolder: transport.engineContexts.restic.appExportKeyHolder,
        mediaExportKeyHolder: transport.engineContexts.restic.mediaExportKeyHolder
      }
    });
    expect(() => verifyRestorationAgainstOracle({
      oracleSnapshot: s0.oracleSnapshot,
      restoredTarget: path.join(tmpRoot, 'incomplete-target'),
      engine: 'restic',
      capture: cap0,
      childReconstruction: incompleteRecon
    })).toThrow(/DENIAL_PATHS_INCOMPLETE/);

    // 3. Attack: oracle snapshot without journal -> SOURCE_CONTEXT_INCOMPLETE
    const noJournalSnapshot = freezeSourceOracle({
      db: fixture.dbFixture.db,
      dbPath: fixture.dbFixture.dbPath,
      roots: fixture.roots,
      registry: fixture.registry,
      seal: s0.seal
      // journalRoot is omitted!
    });
    expect(() => verifyRestorationAgainstOracle({
      oracleSnapshot: noJournalSnapshot,
      restoredTarget: path.join(tmpRoot, 'genuine-verified-restic'),
      engine: 'restic',
      capture: cap0,
      childReconstruction: childRecons.restic
    })).toThrow(/SOURCE_CONTEXT_INCOMPLETE/);

    // 4. Attack: changed target -> TARGET_MISMATCH
    const tamperedTarget = path.join(tmpRoot, 'tampered-target-path');
    fs.mkdirSync(tamperedTarget, { recursive: true });
    expect(() => verifyRestorationAgainstOracle({
      oracleSnapshot: s0.oracleSnapshot,
      restoredTarget: tamperedTarget,
      engine: 'restic',
      capture: cap0,
      childReconstruction: childRecons.restic
    })).toThrow(/TARGET_MISMATCH/);

    // 5. Attack: other cut seal / manifest origin -> SEAL_MISMATCH / CAPTURE_MISMATCH
    const c1 = prepareCandidate({
      fixtureBinding: fixture.fixtureBinding,
      parentPublication: published,
      dbRecorder: fixture.dbFixture.recorder,
      filePublisher: fixture.filePublisher
    });
    const s1 = await sealCandidate({
      candidate: c1,
      barrier,
      dbRecorder: fixture.dbFixture.recorder,
      filePublisher: fixture.filePublisher,
      freezeOracle: seal => fixture.freezeOracleSnapshot(seal),
      resolvedInventory: fixture.getResolvedInventory(),
      dependencyIndex: fixture.getDependencyIndex(),
      sealRoot: path.join(fixtureRoot, 'seals-1')
    });
    const cap1 = await captureCandidate({
      seal: s1.seal,
      parentCaptureState: cap0,
      dbRecorder: fixture.dbFixture.recorder,
      filePublisher: fixture.filePublisher,
      stagingRoot: path.join(tmpRoot, 'staging-1'),
      rawDb: fixture.dbFixture.db
    });

    expect(() => verifyRestorationAgainstOracle({
      oracleSnapshot: s1.oracleSnapshot,
      restoredTarget: path.join(tmpRoot, 'genuine-verified-restic'),
      engine: 'restic',
      capture: cap0,
      childReconstruction: childRecons.restic
    })).toThrow(/SEAL_MISMATCH/);

    expect(() => verifyRestorationAgainstOracle({
      oracleSnapshot: s0.oracleSnapshot,
      restoredTarget: path.join(tmpRoot, 'genuine-verified-restic'),
      engine: 'restic',
      capture: cap1,
      childReconstruction: childRecons.restic
    })).toThrow(/CAPTURE_MISMATCH/);

    // 6. Attack: cloned child reconstruction rejected
    const clonedResults = {
      ...oracleResults,
      restic: {
        childReconstruction: { ...childRecons.restic },
        oracleVerification: oracleResults.restic.oracleVerification
      }
    };
    expect(() => verifyCandidate({
      seal: s0.seal,
      capture: cap0,
      transportReadbacks,
      parentPublication: null,
      dbRecorder: fixture.dbFixture.recorder,
      oracleVerification: clonedResults,
      requiredEngines: ['restic', 'borg']
    })).toThrow(/childReconstruction does not match/);

    // 7. Attack: relabelled engine rejected
    const relabelledResults = {
      restic: oracleResults.restic,
      borg: {
        childReconstruction: childRecons.restic,
        oracleVerification: oracleResults.restic.oracleVerification
      }
    };
    expect(() => verifyCandidate({
      seal: s0.seal,
      capture: cap0,
      transportReadbacks,
      parentPublication: null,
      dbRecorder: fixture.dbFixture.recorder,
      oracleVerification: relabelledResults,
      requiredEngines: ['restic', 'borg']
    })).toThrow(/Independent actual source comparisons/);

    // 8. Attack: unverified/fabricated transport receipts rejected
    const mismatchedTransport = {
      receipts: [
        {
          engine: 'restic',
          receipt_status: 'VERIFIED_NATIVE',
          app: { native_id: '0'.repeat(64) },
          media: { native_id: childRecons.restic.mediaNativeId || transportReadbacks.readbacks.restic.mediaBackup.nativeId },
          readback_sha256: 'a'.repeat(64)
        },
        transportReadbacks.receipts.find(r => r.engine === 'borg')
      ]
    };
    expect(() => verifyCandidate({
      seal: s0.seal,
      capture: cap0,
      transportReadbacks: mismatchedTransport,
      parentPublication: null,
      dbRecorder: fixture.dbFixture.recorder,
      oracleVerification: oracleResults,
      requiredEngines: ['restic', 'borg']
    })).toThrow(/Readback verification must come from native transport execution/);

    fixture.close();
  }, 120000);

  test('5. Oracle origin: an explicit missing dbPath is refused and never mints an origin under a false label', async () => {
    const { getSourceOracleOrigin } = require('../tools/blue-whale/bw-c20-durable-admission/oracle');
    const fixture = await createStrictCoreFixture({ root: path.join(tmpRoot, 'pin-fixture'), scale: 8 });
    try {
      // Explicit missing path + a live caller handle must not bind under the label.
      expect(() => freezeSourceOracle({
        db: fixture.database.db, dbPath: path.join(tmpRoot, 'missing-restored.db'),
        roots: fixture.files.roots, registry: fixture.files.registry, seal: null
      })).toThrow(/ORACLE_DB_PATH_MISSING/);

      // DB-only (no path): the origin reports no false path label.
      const noPath = freezeSourceOracle({ db: fixture.database.db, roots: fixture.files.roots, registry: fixture.files.registry });
      const origin = getSourceOracleOrigin(noPath);
      expect(origin).not.toBeNull();
      expect(origin.dbPath).toBeNull();
      noPath.close();
    } finally {
      fixture.close();
    }
  }, 30000);
});
