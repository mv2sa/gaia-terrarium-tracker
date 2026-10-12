'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');
const { createEnrolledCareFixture, careBody, UUID } = require('./helpers/bw-c20-care-fixtures');
const { setCareTestFault } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-care');
const { createPilotDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');

describe('BW-C20 v7 coherent care consumers', () => {
  let scratchRoot;
  let fixture;

  beforeEach(async () => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-care-coherence-'));
    fs.chmodSync(scratchRoot, 0o700);
    fixture = await createEnrolledCareFixture({ scratchRoot, terrariumId: 'coherence-1' });
  });

  afterEach(() => {
    setCareTestFault(null);
    fixture?.cleanup();
  });

  function captureArgs(stagingRoot, source = fixture.source) {
    fs.mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
    return {
      db: fixture.dbFixture.db,
      dbContext: fixture.dbContext,
      fileContext: fixture.fileContext,
      source,
      stagingRoot
    };
  }

  test('reserves its read ticket before waiting on the real baseline lock; later writers cannot enter', async () => {
    const cohort = fixture.source.fileCohort;
    const baselineLock = path.join(fixture.fileFixture.roots.N, fixture.terrariumId,
      'enclosure_baseline.json.mutation-lock');
    let releaseLock;
    let lockAcquired;
    const acquired = new Promise(resolve => { lockAcquired = resolve; });
    const release = new Promise(resolve => { releaseLock = resolve; });
    const holder = withFileMutationLock(baselineLock, async () => {
      lockAcquired();
      await release;
    }, { fsImpl: fs });
    await acquired;

    const original = { dbLedger: fixture.source.dbLedger, fileCohort: cohort };
    const stagingRoot = path.join(scratchRoot, 'seed-original-target');
    const args = captureArgs(stagingRoot, original);
    const capture = cohort.captureCareSeed(args);
    // Mutating the caller-owned composition while the wrapper waits cannot retarget
    // the genuine ledger/cohort or the portable output path.
    original.fileCohort = {};
    args.stagingRoot = path.join(scratchRoot, 'seed-retargeted');
    const observationFile = path.join(fixture.fileFixture.roots.N, fixture.terrariumId,
      'observations', '2026-10-01-observations.jsonl');
    const observationBefore = fs.readFileSync(observationFile);
    const cursorBefore = cohort.cursor();
    const laterWrite = cohort.appendObservation({
      transactionId: 'coherence-observation-1',
      terrariumId: fixture.terrariumId,
      record: {
        timestamp: '2026-10-02T10:00:00.000Z',
        resident_sighted: true,
        resident_notes: 'Queued behind coherent care capture'
      }
    });

    await new Promise(resolve => setTimeout(resolve, 100));
    expect(cohort.cursor()).toEqual(cursorBefore);
    expect(fs.readFileSync(observationFile).equals(observationBefore)).toBe(true);
    expect(fs.existsSync(path.join(stagingRoot, 'seed', 'seed-descriptor.json'))).toBe(false);
    expect(fs.existsSync(path.join(scratchRoot, 'seed-retargeted'))).toBe(false);

    releaseLock();
    await holder;
    const captured = await capture;
    expect(captured.seedData.fileCursor.sequence).toBe('0');
    expect(fs.existsSync(path.join(stagingRoot, 'seed', 'seed-descriptor.json'))).toBe(true);
    expect(await laterWrite).toMatchObject({ status: 'COMMITTED' });
    expect(cohort.cursor().sequence).toBe('1');
  });

  test('pending care custody wins before a held baseline owner and leaves its owner bytes unchanged', async () => {
    const cohort = fixture.source.fileCohort;
    const baselineLock = path.join(fixture.fileFixture.roots.N, fixture.terrariumId,
      'enclosure_baseline.json.mutation-lock');
    setCareTestFault(point => {
      if (point === 'after_prepared') throw new Error('coherence pending append fault');
    });
    await expect(cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId,
      residentId: fixture.residentActive, recordId: null,
      body: careBody({ operationId: UUID(730), contextEpoch: fixture.fileFixture.registry.contexts[fixture.terrariumId],
        value: '519', date: '2026-10-03' })
    })).rejects.toThrow('coherence pending append fault');
    setCareTestFault(null);

    let releaseLock;
    let lockAcquired;
    const acquired = new Promise(resolve => { lockAcquired = resolve; });
    const release = new Promise(resolve => { releaseLock = resolve; });
    const holder = withFileMutationLock(baselineLock, async () => {
      lockAcquired();
      await release;
    }, { fsImpl: fs });
    await acquired;
    const ownerPath = path.join(baselineLock, 'owner.json');
    const ownerBefore = fs.readFileSync(ownerPath);
    const currentBefore = cohort.cursor();
    const stagingRoot = path.join(scratchRoot, 'pending-capture');
    await expect(cohort.captureCareSeed(captureArgs(stagingRoot))).rejects.toMatchObject({
      code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND'
    });
    expect(cohort.cursor()).toEqual(currentBefore);
    expect(fs.existsSync(path.join(stagingRoot, 'seed', 'seed-descriptor.json'))).toBe(false);
    expect(fs.readFileSync(ownerPath).equals(ownerBefore)).toBe(true);
    releaseLock();
    await holder;
  });

  test('custody and full-history read/hash costs are additive on the same cohort counter object', async () => {
    const cohort = fixture.source.fileCohort;
    const costs = cohort.costs;
    const careCosts = costs.careCustody;
    const before = structuredClone(careCosts);
    await cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId,
      residentId: fixture.residentActive, recordId: null,
      body: careBody({ operationId: UUID(732), contextEpoch: fixture.fileFixture.registry.contexts[fixture.terrariumId],
        value: '521', date: '2026-10-04' })
    });
    expect(cohort.costs).toBe(costs);
    expect(cohort.costs.careCustody).toBe(careCosts);
    expect(careCosts.currentReads.count).toBeGreaterThan(before.currentReads.count);
    expect(careCosts.sourceReads.bytes).toBeGreaterThan(before.sourceReads.bytes);
    expect(careCosts.historyObjectReads.bytes).toBeGreaterThan(before.historyObjectReads.bytes);
    expect(careCosts.hashes.bytes).toBeGreaterThan(before.hashes.bytes);
    expect(careCosts.chainVerifications.count).toBeGreaterThan(before.chainVerifications.count);
    expect(careCosts.publicationReads.bytes).toBeGreaterThan(before.publicationReads.bytes);
    expect(careCosts.checkpointReads.bytes).toBeGreaterThan(before.checkpointReads.bytes);
  });

  test('caller source transactions refuse before queue, baseline acquisition, or staging output', async () => {
    const cohort = fixture.source.fileCohort;
    const stagingRoot = path.join(scratchRoot, 'transactional-source-stage');
    const baselineLock = path.join(fixture.fileFixture.roots.N, fixture.terrariumId,
      'enclosure_baseline.json.mutation-lock');
    const cursorBefore = cohort.cursor();
    const sourceBytes = fs.readFileSync(fixture.ledgerPath);
    const lockEventsBefore = structuredClone(cohort.costs.careCustody.lockEvents);
    fixture.dbFixture.db.exec('BEGIN IMMEDIATE');
    try {
      expect(() => cohort.stageCareDelta({
        dbContext: fixture.dbContext,
        fileContext: fixture.fileContext,
        source: fixture.source,
        parentVerifiedCut: null,
        ownedStagingRoot: stagingRoot,
        verifiedSeed: fixture.seedRef,
        authority: fixture.authority
      })).toThrow(expect.objectContaining({ code: 'SOURCE_TRANSACTION_ACTIVE' }));
      expect(fs.existsSync(baselineLock)).toBe(false);
      expect(fs.existsSync(stagingRoot)).toBe(false);
      expect(cohort.cursor()).toEqual(cursorBefore);
      expect(fs.readFileSync(fixture.ledgerPath).equals(sourceBytes)).toBe(true);
      expect(cohort.costs.careCustody.lockEvents).toEqual(lockEventsBefore);
    } finally {
      if (fixture.dbFixture.db.inTransaction) fixture.dbFixture.db.exec('ROLLBACK');
    }
  });

  test('async lifecycle repair refusal is awaited before stage output and authority effects', async () => {
    const cohort = fixture.source.fileCohort;
    const baselineJson = path.join(fixture.fileFixture.roots.N, fixture.terrariumId, 'enclosure_baseline.json');
    const lifecycleDir = `${baselineJson}.lifecycle-journals`;
    const stagingRoot = path.join(scratchRoot, 'async-lifecycle-stage');
    const sourceBefore = fs.readFileSync(fixture.ledgerPath);
    const cursorBefore = cohort.cursor();
    const headBefore = fixture.authority.readHead();
    const stage = cohort.stageCareDelta({
      dbContext: fixture.dbContext, fileContext: fixture.fileContext, source: fixture.source,
      parentVerifiedCut: null, ownedStagingRoot: stagingRoot, verifiedSeed: fixture.seedRef,
      authority: fixture.authority
    });
    // The real lifecycle service's async repair scan resumes after this queued
    // filesystem change; a dropped promise used to let stage continue first.
    queueMicrotask(() => {
      fs.mkdirSync(lifecycleDir, { mode: 0o700 });
      fs.writeFileSync(path.join(lifecycleDir, 'delayed-corruption.json'), '{bad', { mode: 0o600 });
    });
    await expect(stage).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });
    expect(fs.existsSync(stagingRoot)).toBe(false);
    expect(fs.readFileSync(fixture.ledgerPath).equals(sourceBefore)).toBe(true);
    expect(cohort.cursor()).toEqual(cursorBefore);
    expect(fixture.authority.readHead()).toEqual(headBefore);
    expect(fs.existsSync(path.join(fixture.fileFixture.roots.N, fixture.terrariumId,
      'enclosure_baseline.json.mutation-lock'))).toBe(false);
  });

  test('seed, stage, handoff, and cold await the real async lifecycle refusal', async () => {
    const cohort = fixture.source.fileCohort;
    const baselineJson = path.join(fixture.fileFixture.roots.N, fixture.terrariumId, 'enclosure_baseline.json');
    const lifecycleDir = `${baselineJson}.lifecycle-journals`;
    const injectDelayedCorruption = async promise => {
      queueMicrotask(() => {
        fs.mkdirSync(lifecycleDir, { mode: 0o700 });
        fs.writeFileSync(path.join(lifecycleDir, 'delayed-corruption.json'), '{bad', { mode: 0o600 });
      });
      await expect(promise).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });
      fs.rmSync(lifecycleDir, { recursive: true, force: true });
    };

    const seedRoot = path.join(scratchRoot, 'async-seed-output');
    await injectDelayedCorruption(cohort.captureCareSeed({
      db: fixture.dbFixture.db, dbContext: fixture.dbContext, fileContext: fixture.fileContext,
      source: fixture.source, stagingRoot: seedRoot
    }));
    expect(fs.existsSync(seedRoot)).toBe(false);

    const stageRoot = path.join(scratchRoot, 'async-stage-output');
    await injectDelayedCorruption(cohort.stageCareDelta({
      dbContext: fixture.dbContext, fileContext: fixture.fileContext, source: fixture.source,
      parentVerifiedCut: null, ownedStagingRoot: stageRoot, verifiedSeed: fixture.seedRef,
      authority: fixture.authority
    }));
    expect(fs.existsSync(stageRoot)).toBe(false);

    const handoffStage = path.join(scratchRoot, 'async-handoff-stage');
    const candidate = await cohort.stageCareDelta({
      dbContext: fixture.dbContext, fileContext: fixture.fileContext, source: fixture.source,
      parentVerifiedCut: null, ownedStagingRoot: handoffStage, verifiedSeed: fixture.seedRef,
      authority: fixture.authority
    });
    const verifiedCut = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
      .verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot: handoffStage });
    await injectDelayedCorruption(cohort.commitCareHandoff({
      authority: fixture.authority, enrollment: fixture.enrollment, verifiedCut,
      source: fixture.source, stagingRoot: handoffStage, expectedHead: null
    }));
    expect(fixture.authority.readHead()).toBeNull();

    const head = await cohort.commitCareHandoff({
      authority: fixture.authority, enrollment: fixture.enrollment, verifiedCut,
      source: fixture.source, stagingRoot: handoffStage, expectedHead: null
    });
    const current = cohort.cursor();
    cohort.close();
    await injectDelayedCorruption(require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .bootstrapCareComponent({
        authorityRoot: fixture.authorityRoot, trustedPin: fixture.trustedPin,
        expectedTerrariumId: fixture.terrariumId
      }));
    expect(fs.existsSync(path.join(fixture.fileFixture.journalRoot, '.publisher.lock'))).toBe(false);
    const cold = await require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .bootstrapCareComponent({
        authorityRoot: fixture.authorityRoot, trustedPin: fixture.trustedPin,
        expectedTerrariumId: fixture.terrariumId
      });
    expect(cold.authority.readHead().headSha256).toBe(head.headSha256);
    expect(cold.source.fileCohort.cursor()).toEqual(current);
    cold.close();
  });

  test('lower-level inventory and independent registry tickets cannot admit a care read', async () => {
    const cohort = fixture.source.fileCohort;
    const { validatePilotContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
    const { captureSeedFiles } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed-files');
    const { createCohortSerialization } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort-serialization');
    const authority = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
    const binding = validatePilotContext(fixture.fileContext, 'file', cohort);
    expect(() => captureSeedFiles(binding, { sourceCohort: cohort, sourceLedger: fixture.source.dbLedger }))
      .toThrow(expect.objectContaining({ code: 'CARE_READ_ADMISSION_REFUSED', reason: 'CARE_SOURCE_PAIR_NOT_ADMITTED' }));

    const foreignRegistry = createCohortSerialization({
      cohort,
      assertOpen: () => true,
      assertWriterReady: () => true
    });
    const foreignTicket = await foreignRegistry.runRead(ticket => ticket);
    expect(() => authority.assertCareReadAdmission(foreignTicket, cohort, 'capture_seed'))
      .toThrow(expect.objectContaining({ code: 'CARE_READ_ADMISSION_REFUSED' }));
    expect(() => authority.assertCareReadAdmission({}, cohort, 'capture_seed'))
      .toThrow(expect.objectContaining({ code: 'CARE_READ_ADMISSION_REFUSED' }));
    const copiedContextOutput = path.join(scratchRoot, 'copied-context-output');
    expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed').captureTrustedSeed({
      db: fixture.dbFixture.db,
      dbContext: fixture.dbContext,
      fileContext: { ...fixture.fileContext },
      source: fixture.source,
      stagingRoot: copiedContextOutput,
      careReadAdmission: {}
    })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'FORGED_SOURCE_CONTEXT' }));
    expect(fs.existsSync(copiedContextOutput)).toBe(false);

    const foreignDb = createPilotDbFixture({
      scratchRoot: path.join(scratchRoot, 'foreign-db'), scale: 4, terrariumId: fixture.terrariumId
    });
    try {
      const foreignContext = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context').mintPilotDbContext({
        ledger: foreignDb.ledger, dbPath: foreignDb.dbPath, epoch: foreignDb.epoch, registry: foreignDb.registry
      });
      const foreignOutput = path.join(scratchRoot, 'foreign-source-output');
      expect(() => cohort.captureCareSeed({
        db: foreignDb.db, dbContext: foreignContext, fileContext: fixture.fileContext,
        source: { dbLedger: foreignDb.ledger, fileCohort: cohort }, stagingRoot: foreignOutput
      })).toThrow(expect.objectContaining({ code: 'CARE_AUTHORITY_REFUSED', reason: 'BIND_SOURCE_MISMATCH' }));
      expect(fs.existsSync(foreignOutput)).toBe(false);
    } finally { foreignDb.close(); }
  });

  test('v7 synchronous capture, enrollment, stage, and handoff cores reject absent admissions', async () => {
    const cohort = fixture.source.fileCohort;
    const captureRoot = path.join(scratchRoot, 'direct-core-seed');
    const stageRoot = path.join(scratchRoot, 'direct-core-stage');
    const enrollmentHead = fixture.authority.readHead();
    expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed')
      .captureTrustedSeed({
        db: fixture.dbFixture.db, dbContext: fixture.dbContext, fileContext: fixture.fileContext,
        source: fixture.source, stagingRoot: captureRoot
      })).toThrow(expect.objectContaining({
      code: 'CARE_READ_ADMISSION_REFUSED', reason: 'INVALID_CARE_READ_ADMISSION'
    }));
    expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-stage')
      .stageComponentDelta({
        dbContext: fixture.dbContext, fileContext: fixture.fileContext, source: fixture.source,
        parentVerifiedCut: null, ownedStagingRoot: stageRoot, verifiedSeed: fixture.seedRef,
        authority: fixture.authority
      })).toThrow(expect.objectContaining({
      code: 'CARE_READ_ADMISSION_REFUSED', reason: 'INVALID_CARE_READ_ADMISSION'
    }));
    expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .enrollComponentSources({
        authority: fixture.authority, dbContext: fixture.dbContext, fileContext: fixture.fileContext,
        source: fixture.source, seedRef: fixture.seedRef
      })).toThrow(expect.objectContaining({
      code: 'CARE_READ_ADMISSION_REFUSED', reason: 'INVALID_CARE_READ_ADMISSION'
    }));
    expect(fs.existsSync(captureRoot)).toBe(false);
    expect(fs.existsSync(stageRoot)).toBe(false);
    expect(fixture.authority.readHead()).toEqual(enrollmentHead);

    const realStage = path.join(scratchRoot, 'direct-core-handoff-stage');
    const candidate = await cohort.stageCareDelta({
      dbContext: fixture.dbContext, fileContext: fixture.fileContext, source: fixture.source,
      parentVerifiedCut: null, ownedStagingRoot: realStage, verifiedSeed: fixture.seedRef,
      authority: fixture.authority
    });
    const verifiedCut = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
      .verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot: realStage });
    expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .commitComponentHandoff({
        authority: fixture.authority, enrollment: fixture.enrollment, verifiedCut,
        source: fixture.source, stagingRoot: realStage, expectedHead: null
      })).toThrow(expect.objectContaining({
      code: 'CARE_READ_ADMISSION_REFUSED', reason: 'INVALID_CARE_READ_ADMISSION'
    }));
    expect(fixture.authority.readHead()).toEqual(enrollmentHead);
  });

  test('a genuine care-disabled cohort cannot satisfy matching signed v7 care enablement', async () => {
    const authority = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
    const stagingRoot = path.join(scratchRoot, 'disabled-cohort-sealed-cut');
    const candidate = await fixture.source.fileCohort.stageCareDelta({
      dbContext: fixture.dbContext, fileContext: fixture.fileContext, source: fixture.source,
      ownedStagingRoot: stagingRoot, verifiedSeed: fixture.seedRef, authority: fixture.authority
    });
    const verifiedCut = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
      .verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot });
    await fixture.source.fileCohort.commitCareHandoff({
      authority: fixture.authority, enrollment: fixture.enrollment, verifiedCut,
      source: fixture.source, stagingRoot, expectedHead: null
    });
    const signed = authority.readAuthenticatedProof({
      authority: fixture.authority, expectedTerrariumId: fixture.terrariumId
    }).signedEnrollment.payload;
    expect(signed.contractVersion).toBe(7);
    expect(signed.enabledCohorts).toContain('care_append');
    const state = authority.readAuthenticatedComponentState({
      authority: fixture.authority, expectedTerrariumId: fixture.terrariumId
    });
    fixture.source.fileCohort.close();
    const allocationScope = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-security')
      .admitAuthorityAllocationScope({ authority: fixture.authority, enrollmentOrState: state });
    const disabled = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort')
      .reopenPilotFileCohort({
        roots: signed.roots, journalRoot: signed.journalRoot, incarnations: signed.rootIncarnations,
        terrariumId: signed.terrariumId, registry: signed.registry, careEnabled: false,
        authenticatedSession: true
      });
    try {
      const source = { dbLedger: fixture.source.dbLedger, fileCohort: disabled };
      expect(require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort')
        .validateEnrolledPilotCohort(disabled).careEnabled).toBe(false);
      expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-source')
        .validateBoundSource({ source, enrollment: signed })).toThrow(expect.objectContaining({
          code: 'SOURCE_CONTRACT_MISMATCH', message: 'Actual care cohort differs from signed enablement'
        }));
    } finally {
      disabled.close();
      allocationScope.release();
    }
  });

  test('stage and handoff wait on the same baseline lock before portable or head effects', async () => {
    const cohort = fixture.source.fileCohort;
    const stagingRoot = path.join(scratchRoot, 'handoff-cut');
    const baselineLock = path.join(fixture.fileFixture.roots.N, fixture.terrariumId,
      'enclosure_baseline.json.mutation-lock');
    let releaseLock;
    let lockAcquired;
    const acquired = new Promise(resolve => { lockAcquired = resolve; });
    const release = new Promise(resolve => { releaseLock = resolve; });
    const holder = withFileMutationLock(baselineLock, async () => {
      lockAcquired();
      await release;
    }, { fsImpl: fs });
    await acquired;

    const stage = cohort.stageCareDelta({
      dbContext: fixture.dbContext,
      fileContext: fixture.fileContext,
      source: fixture.source,
      parentVerifiedCut: null,
      ownedStagingRoot: stagingRoot,
      verifiedSeed: fixture.seedRef,
      authority: fixture.authority
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(fs.existsSync(stagingRoot)).toBe(false);
    releaseLock();
    await holder;
    const candidate = await stage;
    const verifiedCut = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
      .verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot });

    let releaseHandoffLock;
    let handoffLockAcquired;
    const handoffAcquired = new Promise(resolve => { handoffLockAcquired = resolve; });
    const handoffRelease = new Promise(resolve => { releaseHandoffLock = resolve; });
    const handoffHolder = withFileMutationLock(baselineLock, async () => {
      handoffLockAcquired();
      await handoffRelease;
    }, { fsImpl: fs });
    await handoffAcquired;

    const headBefore = fixture.authority.readHead();
    const handoff = cohort.commitCareHandoff({
      authority: fixture.authority,
      enrollment: fixture.enrollment,
      verifiedCut,
      source: fixture.source,
      stagingRoot,
      expectedHead: null
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(fixture.authority.readHead()).toEqual(headBefore);
    releaseHandoffLock();
    await handoffHolder;
    const committed = await handoff;
    expect(cohort.costs.careCustody.lockEvents.baselineAcquisitions).toBeGreaterThan(0);
    expect(cohort.costs.careCustody.lockEvents.observationCadences).toBeGreaterThan(0);
    expect(cohort.costs.careCustody.lockEvents.sourceTransactionsActive).toBe(0);
    expect(cohort.costs.careCustody.lockEvents.authorityTransactionsActive).toBe(0);
    expect(committed.headSha256).toEqual(expect.any(String));
    expect(fixture.authority.readHead().headSha256).toBe(committed.headSha256);

    const sealedCursor = cohort.cursor();
    const careBytes = fs.readFileSync(fixture.ledgerPath);
    const publicationsPath = path.join(fixture.fileFixture.journalRoot, 'publications', 'publications.jsonl');
    const publicationsBefore = fs.readFileSync(publicationsPath);
    const forbiddenStage = path.join(scratchRoot, 'stale-genesis-stage');
    const forbiddenCapture = path.join(scratchRoot, 'stale-genesis-capture');
    await expect(cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId,
      residentId: fixture.residentActive, recordId: null,
      body: careBody({ operationId: UUID(731), contextEpoch: fixture.fileFixture.registry.contexts[fixture.terrariumId],
        value: '520', date: '2026-10-04' })
    })).rejects.toMatchObject({ code: 'STALE_SESSION_FENCE' });
    await expect(cohort.captureCareSeed({
      db: fixture.dbFixture.db, dbContext: fixture.dbContext, fileContext: fixture.fileContext,
      source: fixture.source, stagingRoot: forbiddenCapture
    })).rejects.toMatchObject({ code: 'STALE_SESSION_FENCE' });
    await expect(cohort.stageCareDelta({
      dbContext: fixture.dbContext, fileContext: fixture.fileContext, source: fixture.source,
      parentVerifiedCut: verifiedCut, ownedStagingRoot: forbiddenStage, verifiedSeed: fixture.seedRef,
      authority: fixture.authority
    })).rejects.toMatchObject({ code: 'STALE_SESSION_FENCE' });
    expect(cohort.cursor()).toEqual(sealedCursor);
    expect(fs.readFileSync(fixture.ledgerPath).equals(careBytes)).toBe(true);
    expect(fs.readFileSync(publicationsPath).equals(publicationsBefore)).toBe(true);
    expect(fixture.authority.readHead().headSha256).toBe(committed.headSha256);
    expect(fs.existsSync(forbiddenCapture)).toBe(false);
    expect(fs.existsSync(forbiddenStage)).toBe(false);

    const synchronousBootstrap = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap')
      .bootstrapColdComponent;
    expect(() => synchronousBootstrap({
      authorityRoot: fixture.authorityRoot,
      trustedPin: fixture.trustedPin,
      expectedTerrariumId: fixture.terrariumId
    })).toThrow(expect.objectContaining({
      code: 'CARE_READ_ADMISSION_REFUSED', reason: 'CARE_BOOTSTRAP_ADMISSION_REQUIRED'
    }));
    expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap')
      .bootstrapCareColdComponent({
        authorityRoot: fixture.authorityRoot, trustedPin: fixture.trustedPin,
        expectedTerrariumId: fixture.terrariumId,
        proof: { signedEnrollment: { payload: { enabledCohorts: ['care_append'] } } },
        allocationsValidated: true
      }, {})).toThrow(expect.objectContaining({ code: 'CARE_READ_ADMISSION_REFUSED' }));
    expect(fixture.authority.readHead().headSha256).toBe(committed.headSha256);

    cohort.close();
    const publisherLock = path.join(fixture.fileFixture.journalRoot, '.publisher.lock');
    fs.appendFileSync(fixture.ledgerPath, '{"coherence":"temporary source-ahead"}\n');
    await expect(require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .bootstrapCareComponent({
        authorityRoot: fixture.authorityRoot,
        trustedPin: fixture.trustedPin,
        expectedTerrariumId: fixture.terrariumId
      })).rejects.toMatchObject({
      code: 'CARE_AUTHORITY_REFUSED', reason: 'HISTORY_SOURCE_SIZE_MISMATCH'
    });
    expect(fs.existsSync(publisherLock)).toBe(false);
    fs.writeFileSync(fixture.ledgerPath, careBytes, { mode: 0o600 });

    let releaseColdLock;
    let coldLockAcquired;
    const coldAcquired = new Promise(resolve => { coldLockAcquired = resolve; });
    const coldRelease = new Promise(resolve => { releaseColdLock = resolve; });
    const coldHolder = withFileMutationLock(baselineLock, async () => {
      coldLockAcquired();
      await coldRelease;
    }, { fsImpl: fs });
    await coldAcquired;
    const coldBootstrap = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .bootstrapCareComponent({
        authorityRoot: fixture.authorityRoot,
        trustedPin: fixture.trustedPin,
        expectedTerrariumId: fixture.terrariumId
      });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(fixture.authority.readHead().headSha256).toBe(committed.headSha256);
    expect(fs.readFileSync(fixture.ledgerPath).equals(careBytes)).toBe(true);
    releaseColdLock();
    await coldHolder;
    const cold = await coldBootstrap;
    expect(cold.source.fileCohort.cursor()).toEqual(sealedCursor);
    expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .rebindComponentEnrollment({
        authority: cold.authority, state: cold.state, session: cold.session,
        dbContext: cold.dbContext, fileContext: cold.fileContext, seedRef: cold.seedRef,
        source: cold.source
      })).toThrow(expect.objectContaining({ code: 'CARE_READ_ADMISSION_REFUSED' }));
    expect(cold.authority.readHead().headSha256).toBe(committed.headSha256);
    cold.close();
  });
});
