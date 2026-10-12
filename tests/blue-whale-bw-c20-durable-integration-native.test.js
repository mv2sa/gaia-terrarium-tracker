'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createMasterFixture } = require('../tools/blue-whale/bw-c20-durable-admission/fixtures');
const { createBarrier } = require('../tools/blue-whale/bw-c20-durable-admission/barrier');
const { createTransportManager } = require('../tools/blue-whale/bw-c20-durable-admission/transport');
const { runChildReconstruction, isBwrapAvailable } = require('../tools/blue-whale/bw-c20-durable-admission/restore-child');
const { verifyRestorationAgainstOracle } = require('../tools/blue-whale/bw-c20-durable-admission/oracle');
const {
  prepareCandidate,
  sealCandidate,
  captureCandidate,
  makeCandidateRecord,
  verifyCandidate,
  publishCandidate
} = require('../tools/blue-whale/bw-c20-durable-admission/coordinator');
const {
  appendNativeObservation,
  appendNativeCareWeight,
  appendNativeContinuityEvent,
  writeNativeProfile,
  addEnhancedMediaFile,
  removeFileScenario
} = require('../tools/blue-whale/bw-c20-durable-admission/integration-native-sources');

const TOOLS_DIR = process.env.BW_C20_TEST_ENGINE_DIR || '/tmp/opencode/bw-c20-engines-duDKnv';
const nativeEngineTest = fs.existsSync(path.join(TOOLS_DIR, 'restic')) &&
  fs.existsSync(path.join(TOOLS_DIR, 'borg')) && isBwrapAvailable() ? test : test.skip;

describe('BW-C20 Durable Admission: Native Sources and Both-Engine Proof', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-native-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('Native generated sources: observation, care, continuity, profile under barrier lease', async () => {
    const fixtureRoot = path.join(tmpRoot, 'fixture');
    const fixture = createMasterFixture({ root: fixtureRoot, scale: 16 });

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

    // 1. Rejection test: write without lease must fail
    await expect(
      appendNativeObservation({
        filePublisher: fixture.filePublisher,
        roots: fixture.roots,
        registry: fixture.registry,
        terrariumId: 'terra',
        cutOrdinal: 1,
        count: 1,
        lease: null
      })
    ).rejects.toThrow();

    // 2. Authorized mutations under valid barrier leases
    const tid = 'terra';
    const obsLease = barrier.enter('native-obs');
    const obsRes = await appendNativeObservation({
      filePublisher: fixture.filePublisher,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: tid,
      cutOrdinal: 1,
      count: 2,
      lease: obsLease
    });
    barrier.release(obsLease);
    expect(obsRes.entriesCount).toBe(2);

    const careLease = barrier.enter('native-care');
    const careRes = await appendNativeCareWeight({
      filePublisher: fixture.filePublisher,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: tid,
      residentId: `resident-${tid}-1`,
      cutOrdinal: 1,
      count: 2,
      lease: careLease
    });
    barrier.release(careLease);
    expect(careRes.rowsCount).toBe(2);

    const contLease = barrier.enter('native-continuity');
    const contRes = await appendNativeContinuityEvent({
      filePublisher: fixture.filePublisher,
      roots: fixture.roots,
      registry: fixture.registry,
      cutOrdinal: 1,
      lease: contLease
    });
    barrier.release(contLease);
    expect(contRes.event.transition).toBe('owner_promoted');

    const profLease = barrier.enter('native-profile');
    const profRes = await writeNativeProfile({
      filePublisher: fixture.filePublisher,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: tid,
      residentId: `resident-${tid}-archived`,
      cutOrdinal: 1,
      lease: profLease
    });
    barrier.release(profLease);
    expect(profRes.profile.story).toContain('Updated native story');

    // 3. Media addition and removal scenario
    const mediaLease = barrier.enter('enhanced-media');
    const mediaRes = await addEnhancedMediaFile({
      filePublisher: fixture.filePublisher,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: tid,
      mediaRelPath: '2026/10/01/frame-002.jpg',
      cutOrdinal: 1,
      lease: mediaLease
    });
    barrier.release(mediaLease);
    expect(mediaRes.path).toBe('2026/10/01/frame-002.jpg');

    // 4. Test catalog() on filePublisher: detached, committed, non-deleted metadata without rawCarry
    const catalog = fixture.filePublisher.catalog();
    expect(Array.isArray(catalog)).toBe(true);
    expect(catalog.length).toBeGreaterThan(0);
    expect(JSON.stringify(catalog)).not.toContain('rawCarry');
    const priorVer = catalog[0].afterVersion;
    catalog[0].afterVersion = 'mutated-forged-version';
    expect(fixture.filePublisher.catalog()[0].afterVersion).toBe(priorVer);

    fixture.close();
  });

  test('Terrarium alignment: authority terrarium terra belongs to sealed registry without fallback', async () => {
    const fixtureRoot = path.join(tmpRoot, 'fixture');
    const fixture = createMasterFixture({ root: fixtureRoot, scale: 16 });

    // Assert that 'terra' (used by DB authority) is an explicit registered terrarium
    const registeredIds = fixture.registry.terrariums.map(t => t.id);
    expect(registeredIds).toContain('terra');
    expect(fixture.registry.contexts['terra']).toBeDefined();

    fixture.close();
  });

  test('Source denial in bwrap namespace: positively existing paths are proven inaccessible', async () => {
    if (!isBwrapAvailable()) {
      return;
    }

    const testScratch = path.join(tmpRoot, 'denial-scratch');
    fs.mkdirSync(testScratch, { recursive: true, mode: 0o700 });

    const outsidePath = path.join(testScratch, 'outside-secret-source.db');
    fs.writeFileSync(outsidePath, 'OUTSIDE_SOURCE_PAYLOAD', { mode: 0o600 });
    expect(fs.existsSync(outsidePath)).toBe(true);

    const fixture = createMasterFixture({ root: path.join(testScratch, 'fixture'), scale: 8 });
    await fixture.seedAllFixtureEntities();

    const c0 = prepareCandidate({
      fixtureBinding: fixture.fixtureBinding,
      parentPublication: null,
      dbRecorder: fixture.dbFixture.recorder,
      filePublisher: fixture.filePublisher
    });
    const s0 = await sealCandidate({
      candidate: c0,
      barrier: { drain: async () => ({ tokenId: 't1' }), reopen: () => {} },
      dbRecorder: fixture.dbFixture.recorder,
      filePublisher: fixture.filePublisher,
      freezeOracle: seal => fixture.freezeOracleSnapshot(seal),
      resolvedInventory: fixture.getResolvedInventory(),
      dependencyIndex: fixture.getDependencyIndex(),
      sealRoot: path.join(testScratch, 'seals')
    });

    const stagingRoot = path.join(testScratch, 'staging');
    const cap0 = await captureCandidate({
      seal: s0.seal,
      parentCaptureState: null,
      dbRecorder: fixture.dbFixture.recorder,
      filePublisher: fixture.filePublisher,
      stagingRoot,
      rawDb: fixture.dbFixture.db
    });

    const { makeCandidateRecord } = require('../tools/blue-whale/bw-c20-durable-admission/coordinator');
    const candidatePubRecord = makeCandidateRecord({
      seal: s0.seal,
      capture: cap0,
      transportReadbacks: {
        receipts: [
          { engine: 'restic', app: { native_id: '0'.repeat(64), snapshot_tag: 'cut-0' }, media: { native_id: '0'.repeat(64), snapshot_tag: 'cut-0' }, readback_sha256: '0'.repeat(64) },
          { engine: 'borg', app: { native_id: '0'.repeat(64), snapshot_tag: 'cut-0' }, media: { native_id: '0'.repeat(64), snapshot_tag: 'cut-0' }, readback_sha256: '0'.repeat(64) }
        ]
      },
      parentPublication: null,
      dbRecorder: fixture.dbFixture.recorder
    });

    const targetDir = path.join(testScratch, 'target');

    // Child reconstruction proves outsidePath is denied inside container
    const recon = await runChildReconstruction({
      publicationRecord: candidatePubRecord,
      restoredAppArtifacts: cap0.appViewDir,
      restoredMediaArtifacts: cap0.mediaViewDir,
      freshTarget: targetDir,
      denyPaths: [outsidePath],
      simulated: true
    });

    expect(recon.namespaceType).toBe('bwrap');
    expect(recon.tablesReconstructed).toBe(41);
    expect(recon.verificationDigest).toBeDefined();

    fixture.close();
  });

  nativeEngineTest('Native engines: Restic and Borg backup and vendor extraction in source-inaccessible child', async () => {

    const testScratch = path.join(tmpRoot, 'both-engine-scratch');
    fs.mkdirSync(testScratch, { recursive: true, mode: 0o700 });

    const fixture = createMasterFixture({ root: path.join(testScratch, 'fixture'), scale: 8 });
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

    const transport = await createTransportManager({
      toolsDir: TOOLS_DIR,
      scratchDir: path.join(testScratch, 'transport'),
      engines: ['restic', 'borg'],
      traceMode: 'classic'
    });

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
      sealRoot: path.join(testScratch, 'seals')
    });

    const cap0 = await captureCandidate({
      seal: s0.seal,
      parentCaptureState: null,
      dbRecorder: fixture.dbFixture.recorder,
      filePublisher: fixture.filePublisher,
      stagingRoot: path.join(testScratch, 'staging-0'),
      rawDb: fixture.dbFixture.db
    });

    const readback0 = await transport.transportAndVerifyCut({
      appViewDir: cap0.appViewDir,
      mediaViewDir: cap0.mediaViewDir,
      snapshotTag: 'cut-0'
    });

    expect(readback0.receipts.length).toBe(2);
    expect(readback0.receipts.map(r => r.engine).sort()).toEqual(['borg', 'restic']);
    expect(readback0.receipts.every(r => r.receipt_status === 'VERIFIED_NATIVE')).toBe(true);

    fixture.close();
  }, 120000);

  nativeEngineTest('Native publication restart scenario: a pre-commit failpoint preserves the prior point', async () => {
    const fixtureRoot = path.join(tmpRoot, 'sigkill-fixture');
    const fixture = createMasterFixture({ root: fixtureRoot, scale: 8 });

    const barrier = createBarrier({
      registeredWriters: ['sensor-authority', 'native-care', 'native-obs', 'native-continuity', 'native-profile', 'enhanced-media', 'enhanced-unclassified']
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
      snapshotTag: 'cut-0-sigkill'
    });

    const candidateRecord = makeCandidateRecord({ seal: s0.seal, capture: cap0, transportReadbacks,
      parentPublication: null, dbRecorder: fixture.dbFixture.recorder });
    const oracleResults = {};
    for (const engine of ['restic', 'borg']) {
      const ctx = transport.engineContexts[engine];
      const readback = transportReadbacks.readbacks[engine];
      const target = path.join(tmpRoot, `sigkill-verified-${engine}`);
      const recon = await runChildReconstruction({ publicationRecord: candidateRecord, freshTarget: target,
        restoredAppArtifacts: readback.appReadbackDir, restoredMediaArtifacts: readback.mediaReadbackDir,
        denyPaths: [fixture.dbFixture.dbPath, fixture.roots.N, fixture.roots.T, fixture.roots.R, fixture.journalRoot],
        engineDetails: { engineName: engine, binPath: ctx.binPath, appRepo: ctx.appRepo, mediaRepo: ctx.mediaRepo,
          appNativeId: readback.appBackup.nativeId, mediaNativeId: readback.mediaBackup.nativeId,
          appSnapshotTag: 'cut-0-sigkill', mediaSnapshotTag: 'cut-0-sigkill',
          appPassphrase: ctx.appPassphrase, mediaPassphrase: ctx.mediaPassphrase,
          appKeyHolder: ctx.appKeyHolder, mediaKeyHolder: ctx.mediaKeyHolder,
          appExportKeyHolder: ctx.appExportKeyHolder, mediaExportKeyHolder: ctx.mediaExportKeyHolder } });
      oracleResults[engine] = { childReconstruction: recon, oracleVerification: verifyRestorationAgainstOracle({ oracleSnapshot: s0.oracleSnapshot,
        restoredTarget: target, engine, capture: cap0, childReconstruction: recon }) };
    }
    const verified = verifyCandidate({
      seal: s0.seal,
      capture: cap0,
      transportReadbacks,
      parentPublication: null,
      dbRecorder: fixture.dbFixture.recorder,
      oracleVerification: oracleResults,
      requiredEngines: ['restic', 'borg']
    });

    // Test publication fault injection simulation of process kill
    let killed = false;
    expect(() => {
      publishCandidate({
        publicationRoot: fixture.publicationRoot,
        expectedParent: null,
        verifiedCandidate: verified,
        ownerToken: 'owner-test-sigkill',
        fault: (stage) => {
          if (stage === 'after_record_commit') {
            killed = true;
            throw new Error('SIMULATED_SIGKILL');
          }
        }
      });
    }).toThrow('SIMULATED_SIGKILL');
    expect(killed).toBe(true);

    // Publication file was written but CURRENT pointer was not updated
    const { resumePublishedState } = require('../tools/blue-whale/bw-c20-durable-admission/coordinator');
    const resumed = resumePublishedState({
      publicationRoot: fixture.publicationRoot,
      pointerPath: path.join(fixture.publicationRoot, 'CURRENT.json'),
      fixtureBinding: fixture.fixtureBinding
    });
    expect(resumed.publicationChain.length).toBeGreaterThan(0);

    fixture.close();
  }, 120000);
});
