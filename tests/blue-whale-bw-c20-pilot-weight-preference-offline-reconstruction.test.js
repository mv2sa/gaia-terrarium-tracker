'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createV11PreferenceFixture, weightPreferenceRequest } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-fixtures');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { createPilotDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { provisionFixtureAuthority } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { mintPilotDbContext, mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const { generateInitialCareLedger } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-care');
const { generateInitialLengthLedger } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-native');
const { generateInitialNativePreference } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-length-preference');
const { verifyComponentDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const { getSeedProvenance } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const { openAuthorityDatabase, readCurrentHead } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-store');
const {
  readPinnedComponentComparisonProof, assertAuthenticatedWeightPreferenceComparisonProof
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-comparison-proof');
const { assessControlViewBinding, captureControlViewExecution } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-binding');
const comparisonBinding = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-comparison-binding');
const restoreChild = require('../tools/blue-whale/bw-c20-durable-admission/restore-child');
const { reconstructFromArtifacts } = require('../tools/blue-whale/bw-c20-durable-admission/reconstruct');
const { deriveDeltaFilePublication } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-adapter');
const controlBridge = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-bridge');
const { parseStrict } = require('../tools/blue-whale/bw-c20-durable-admission/core-artifacts');
const { careBody, UUID } = require('./helpers/bw-c20-care-fixtures');

describe('BW-C20 v11 authenticated offline weight-preference reconstruction', () => {
  let scratchRoot;
  let fixture;

  beforeEach(async () => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v11-offline-reconstruct-'));
    fs.chmodSync(scratchRoot, 0o700);
    fixture = await createV11PreferenceFixture({ scratchRoot: path.join(scratchRoot, 'v11') });
  });

  afterEach(() => {
    fixture?.cleanup();
    if (scratchRoot && fs.existsSync(scratchRoot)) fs.rmSync(scratchRoot, { recursive: true, force: true });
  });

  async function createCommittedV11Cut() {
    const cohort = fixture.fileFixture.cohort;
    await cohort.replaceWeightUnitPreference(weightPreferenceRequest(fixture, 9101, 'oz'));
    await cohort.appendCare({ workflow: 'weight_record', terrariumId: fixture.terrariumId,
      residentId: fixture.residentActive, recordId: null,
      body: careBody({ operationId: UUID(9102),
        contextEpoch: fixture.fileContext.registry.contexts[fixture.terrariumId],
        value: '535', date: '2026-10-03' }) });
    const stagingRoot = path.join(scratchRoot, 'cut-1');
    fs.mkdirSync(stagingRoot, { mode: 0o700 });
    const candidate = await cohort.stageCareDelta({ dbContext: fixture.dbContext, fileContext: fixture.fileContext,
      source: fixture.source, parentVerifiedCut: null, ownedStagingRoot: stagingRoot,
      verifiedSeed: fixture.seedRef, authority: fixture.authority });
    const verifiedCut = verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot,
      weightPreferenceEnabled: true });
    const seedProvenance = getSeedProvenance(fixture.seedRef);
    const seedData = parseStrict(fs.readFileSync(path.join(seedProvenance.stagingRoot, fixture.seedRef.rel_path)));
    const bridged = await cohort.bridgeCareCut({ verifiedCut, source: fixture.source,
      dbContext: fixture.dbContext, fileContext: fixture.fileContext,
      seedData, seedRef: fixture.seedRef, controlRoot: path.join(scratchRoot, 'control-c1'), parentControlView: null });
    await cohort.commitCareHandoff({ authority: fixture.authority, enrollment: fixture.enrollment,
      source: fixture.source, verifiedCut, stagingRoot, expectedHead: null });
    const db = openAuthorityDatabase(fixture.authorityRoot);
    let currentHead;
    try {
      currentHead = readCurrentHead(db.db);
    } finally { db.db.close(); }
    const expectedCut = Object.freeze({ ordinal: currentHead.ordinal,
      cutSha256: currentHead.cutSha256, headSha256: currentHead.headSha256 });
    const proof = readPinnedComponentComparisonProof({ authorityRoot: fixture.authorityRoot,
      trustedPin: fixture.trustedPin, expectedTerrariumId: fixture.terrariumId,
      expectedHeadSha256: currentHead.headSha256, expectedCuts: [expectedCut] });
    return { verifiedCut, expectedCut, proof, controlView: bridged.controlView };
  }

  test('a real signed v11 C1 proof binds the bridge publication and fixed decoder; default remains closed', async () => {
    const { verifiedCut, expectedCut, proof, controlView: view } = await createCommittedV11Cut();
    expect(assertAuthenticatedWeightPreferenceComparisonProof(proof)).toBe(true);
    expect(Object.isFrozen(proof)).toBe(true);
    expect(Object.isFrozen(proof.candidateChain[0])).toBe(true);
    expect(proof.enrollment).toMatchObject({ contractVersion: 11, weightPreferenceEnabled: true });
    expect(proof.enrollment.lengthEnabled).toBeUndefined();
    expect(proof.enrollment.lengthPreferenceEnabled).toBeUndefined();
    expect(proof.protectedTips.weightPreferenceTip).toEqual(proof.signedHead.payload.weightUnitPreferenceTip);
    expect(proof.protectedTips.preferenceTip).toBeUndefined();

    expect(view).toBeDefined();
    expect(view.fileState.has(`N:${fixture.terrariumId}/care/resident-weight-preferences.json`)).toBe(true);
    const assessment = assessControlViewBinding(view);
    expect(assessment.genuine).toBe(true);
    const exec = captureControlViewExecution(view, assessment);
    const publication = comparisonBinding.makeBindingOnlyPublication({ seal: exec.seal,
      manifest: exec.manifest, ordinal: expectedCut.ordinal });
    const controlCutRecord = comparisonBinding.createControlCutRecord({ view, exec,
      candidate: proof.candidateChain[0], expected: expectedCut,
      enrollment: proof.enrollment, publication }).record;
    expect(comparisonBinding.validateControlCutBinding({ record: controlCutRecord,
      candidate: proof.candidateChain[0], enrollment: proof.enrollment, expected: expectedCut })).toEqual(expect.any(String));

    const forgedView = { componentCutBinding: { verifiedCut: { ...proof.candidateChain[0],
      fixtureId: 'pilot-v11-comparison', qualifying: true }, fixtureId: 'pilot-v11-comparison', qualifying: true } };
    expect(controlBridge.getBoundControlViewProof(forgedView)).toBeNull();
    const weightPublication = fixture.fileFixture.cohort.readRange({
      after: verifiedCut.files.after, through: verifiedCut.files.through
    }).find(item => item.kind === 'care_weight_unit_preference_replace');
    expect(weightPublication).toBeDefined();
    expect(() => deriveDeltaFilePublication(weightPublication, new Map(), new Map(),
      { weightPreferenceEnabled: true })).toThrow();

    const closedTarget = path.join(scratchRoot, 'default-weight-denied');
    expect(() => reconstructFromArtifacts({ publicationRecord: publication,
      restoredAppArtifacts: view.appViewDir, restoredMediaArtifacts: view.mediaViewDir,
      freshTarget: closedTarget })).toThrow();
    expect(fs.existsSync(closedTarget)).toBe(false);

    const copiedProofTarget = path.join(scratchRoot, 'copied-proof-denied');
    await expect(restoreChild.runV11QualifiedChildReconstruction({ publicationRecord: publication,
      restoredAppArtifacts: view.appViewDir, restoredMediaArtifacts: view.mediaViewDir,
      freshTarget: copiedProofTarget, simulated: true, comparisonProof: JSON.parse(JSON.stringify(proof)),
      controlCutRecord, expectedCut })).rejects.toMatchObject({ code: 'COMPARISON_PROOF_V11_BRAND_REQUIRED' });
    expect(fs.existsSync(copiedProofTarget)).toBe(false);

    const wrongHeadTarget = path.join(scratchRoot, 'stale-proof-denied');
    await expect(restoreChild.runV11QualifiedChildReconstruction({ publicationRecord: publication,
      restoredAppArtifacts: view.appViewDir, restoredMediaArtifacts: view.mediaViewDir,
      freshTarget: wrongHeadTarget, simulated: true, comparisonProof: proof, controlCutRecord,
      expectedCut: { ...expectedCut, headSha256: '0'.repeat(64) } }))
      .rejects.toMatchObject({ code: 'COMPARISON_PROOF_EXPECTED_CUT_MISMATCH' });
    expect(fs.existsSync(wrongHeadTarget)).toBe(false);

    const forgedPublicationTarget = path.join(scratchRoot, 'publication-forgery-denied');
    await expect(restoreChild.runV11QualifiedChildReconstruction({ publicationRecord: {
      ...publication, publication_id: 'fixture-name-does-not-authorize-v11'
    }, restoredAppArtifacts: view.appViewDir, restoredMediaArtifacts: view.mediaViewDir,
    freshTarget: forgedPublicationTarget, simulated: true, comparisonProof: proof, controlCutRecord,
    expectedCut })).rejects.toMatchObject({ code: 'COMPARISON_PROOF_PUBLICATION_MISMATCH' });
    expect(fs.existsSync(forgedPublicationTarget)).toBe(false);

    const forgedFlagTarget = path.join(scratchRoot, 'boolean-selector-denied');
    await expect(restoreChild.runChildReconstruction({ publicationRecord: publication,
      restoredAppArtifacts: view.appViewDir, restoredMediaArtifacts: view.mediaViewDir,
      freshTarget: forgedFlagTarget, simulated: true, weightPreferenceEnabled: true }))
      .rejects.toMatchObject({ code: 'RECONSTRUCTION_DECODER_SELECTOR_FORBIDDEN' });
    expect(fs.existsSync(forgedFlagTarget)).toBe(false);

    const forgedPathTarget = path.join(scratchRoot, 'module-path-forgery-denied');
    await expect(restoreChild.runChildReconstruction({ publicationRecord: publication,
      restoredAppArtifacts: view.appViewDir, restoredMediaArtifacts: view.mediaViewDir,
      freshTarget: forgedPathTarget, simulated: true,
      modulePath: path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/reconstruct-v11.js') }))
      .rejects.toMatchObject({ code: 'RECONSTRUCTION_DECODER_SELECTOR_FORBIDDEN' });
    expect(fs.existsSync(forgedPathTarget)).toBe(false);

    const output = path.join(scratchRoot, 'v11-reconstructed');
    const result = await restoreChild.runV11QualifiedChildReconstruction({ publicationRecord: publication,
      restoredAppArtifacts: view.appViewDir, restoredMediaArtifacts: view.mediaViewDir,
      freshTarget: output, simulated: true, comparisonProof: proof, controlCutRecord, expectedCut });
    expect(result.tablesReconstructed).toBe(41);
    const reconstructedPreference = path.join(output, 'roots', 'N', fixture.terrariumId,
      'care', 'resident-weight-preferences.json');
    expect(fs.readFileSync(reconstructedPreference)).toEqual(fs.readFileSync(fixture.weightPreferencePath));
    expect(JSON.parse(fs.readFileSync(reconstructedPreference, 'utf8')).residents[fixture.residentActive].unit).toBe('oz');
    expect(fs.readFileSync(path.join(output, 'roots', 'N', fixture.terrariumId,
      'care', 'resident-weights.jsonl'))).toEqual(fs.readFileSync(fixture.ledgerPath));
  });

  test('a genuine v10 proof is branded for continuity, not admitted by the fixed v11 child', async () => {
    const root = path.join(scratchRoot, 'v10-fixture');
    fs.mkdirSync(root, { mode: 0o700 });
    const terrariumId = 'offline-v10-terrarium';
    let files, dbFixture, authority;
    try {
      files = createPilotFileFixture({ root: path.join(root, 'files'), terrariumId, historyRows: 2,
        careContinuityEnabled: true, careEnabled: true, lengthEnabled: true,
        lengthPreferenceEnabled: true, continuityEnabled: true });
      dbFixture = createPilotDbFixture({ scratchRoot: path.join(root, 'db'), scale: 4, terrariumId });
      const provisioned = provisionFixtureAuthority({ authorityRoot: path.join(root, 'authority') });
      authority = provisioned.authority;
      const source = { dbLedger: dbFixture.ledger, fileCohort: files.cohort };
      const dbContext = mintPilotDbContext({ ledger: source.dbLedger, dbPath: dbFixture.dbPath,
        epoch: dbFixture.epoch, registry: dbFixture.registry });
      const fileContext = mintPilotFileContext({ cohort: source.fileCohort, roots: files.roots,
        journalRoot: files.journalRoot, incarnations: files.incarnations, registry: files.registry });
      const contextEpoch = files.registry.contexts[terrariumId];
      await generateInitialCareLedger({ roots: files.roots, terrariumId, residentId: files.residentActive,
        events: [{ operation_id: UUID(9201), context_epoch: contextEpoch, source_value: '512', source_unit: 'g',
          measured_date: '2026-10-01' }] });
      await generateInitialLengthLedger({ roots: files.roots, terrariumId, residentId: files.residentActive,
        events: [{ operation_id: UUID(9202), context_epoch: contextEpoch, measurement_type: 'other',
          measurement_label: 'Tail', source_value: '120', source_unit: 'mm', measured_date: '2026-10-01' }] });
      await generateInitialNativePreference({ roots: files.roots, terrariumId,
        residentId: files.residentActive, unit: 'mm' });
      const seedRoot = path.join(root, 'seed');
      fs.mkdirSync(seedRoot, { mode: 0o700 });
      const { seedRef } = await source.fileCohort.captureCareSeed({ db: dbFixture.db, dbContext, fileContext,
        source, stagingRoot: seedRoot });
      const enrollment = await source.fileCohort.enrollCareSources({ authority, dbContext, fileContext,
        source, seedRef });
      const stagingRoot = path.join(root, 'cut-1');
      fs.mkdirSync(stagingRoot, { mode: 0o700 });
      const candidate = await source.fileCohort.stageCareDelta({ dbContext, fileContext, source,
        parentVerifiedCut: null, ownedStagingRoot: stagingRoot, verifiedSeed: seedRef, authority });
      const verifiedCut = verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot });
      await source.fileCohort.commitCareHandoff({ authority, enrollment, verifiedCut, source,
        stagingRoot, expectedHead: null });
      const db = openAuthorityDatabase(path.join(root, 'authority'));
      try {
        const currentHead = readCurrentHead(db.db);
        const proof = readPinnedComponentComparisonProof({ authorityRoot: path.join(root, 'authority'),
          trustedPin: provisioned.trustedPin, expectedTerrariumId: terrariumId,
          expectedHeadSha256: currentHead.headSha256, expectedCuts: [{ ordinal: currentHead.ordinal,
            cutSha256: currentHead.cutSha256, headSha256: currentHead.headSha256 }] });
        expect(proof.enrollment.contractVersion).toBe(10);
        expect(() => assertAuthenticatedWeightPreferenceComparisonProof(proof))
          .toThrow(expect.objectContaining({ code: 'COMPARISON_PROOF_V11_BRAND_REQUIRED' }));
        const target = path.join(root, 'v10-wrong-family-target');
        await expect(restoreChild.runV11QualifiedChildReconstruction({ comparisonProof: proof,
          controlCutRecord: {}, expectedCut: {}, publicationRecord: {}, freshTarget: target, simulated: true }))
          .rejects.toMatchObject({ code: 'COMPARISON_PROOF_V11_BRAND_REQUIRED' });
        expect(fs.existsSync(target)).toBe(false);
      } finally { db.db.close(); }
    } finally {
      try { files?.cleanup(); } catch (_) {}
      try { dbFixture?.close(); } catch (_) {}
      try { authority?.close(); } catch (_) {}
    }
  });
});
