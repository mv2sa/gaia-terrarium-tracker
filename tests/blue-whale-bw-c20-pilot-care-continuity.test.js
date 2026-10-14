'use strict';

// Positive v10 co-participation proof: the actual care, preference and
// unreserved continuity writers share one source cohort and one signed cut.
// The fixture creates real native source files before enrollment; no writer,
// capability, publication or cut is simulated here.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPilotDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const {
  provisionFixtureAuthority,
  openPinnedFixtureAuthority,
  validateSourceAllocations,
  readAuthenticatedProof
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { admitAuthorityAllocationScope } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-security');
const { generateInitialCareLedger } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-care');
const { generateInitialLengthLedger, lengthLedgerPath } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-native');
const { generateInitialNativePreference } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-length-preference');
const { createInstallationContext, continuityAuthorityPath, continuityLockPath } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const { verifyComponentDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const { openAuthorityDatabase } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-store');
const { computeSourceContractBindings, assertSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { canonicalJson } = require('../tools/blue-whale/bw-c20-durable-admission/db-projection');
const { scopeKey } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-preference-records');
const { setCareTestFault } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-care');
const { careBody, UUID } = require('./helpers/bw-c20-care-fixtures');

const TERRARIUM = 'canopy-9';
const ZERO_DIGEST = '0'.repeat(64);
const V10_OPTIONS = Object.freeze({
  careContinuityEnabled: true,
  careEnabled: true,
  lengthEnabled: true,
  lengthPreferenceEnabled: true,
  continuityEnabled: true
});

function lengthBody(operationId, contextEpoch, value) {
  return {
    operation_id: operationId,
    context_epoch: contextEpoch,
    measurement_type: 'other',
    measurement_label: 'Tail',
    source_value: value,
    source_unit: 'mm',
    measured_date: '2026-10-02'
  };
}

function continuityEvent(id) {
  return {
    event_id: UUID(id),
    timestamp: '2026-10-02T10:00:00.000Z',
    transition: 'owner_promoted',
    actor_label: 'generated-pilot',
    subject_label: 'generated-keeper'
  };
}

function assertSignedCombinedHead({ authority, authorityRoot, terrariumId, head, verifiedCut, cursor }) {
  const reader = openAuthorityDatabase(authorityRoot);
  try {
    const row = reader.db.prepare('SELECT signed_head_json,head_sha256,cut_sha256,ordinal FROM authority_head WHERE id=1').get();
    const signed = JSON.parse(row.signed_head_json);
    const payload = signed.payload;
    expect(row).toMatchObject({ ordinal: head.ordinal, head_sha256: head.headSha256, cut_sha256: verifiedCut.sha256 });
    expect(payload).toMatchObject({ ordinal: head.ordinal, cutSha256: verifiedCut.sha256, filesThrough: cursor,
      continuityCustodyDigest: expect.stringMatching(/^[a-f0-9]{64}$/), lengthPreferenceTip: expect.any(Object) });
    expect(typeof signed.signature).toBe('string');
    const preferenceScope = scopeKey({ authorityId: authority.authorityId, terrariumId });
    const currentPreference = JSON.parse(reader.db.prepare('SELECT value FROM authority_meta WHERE key=?')
      .get(`care-preference-current-v1:${preferenceScope}`).value);
    const continuityCurrent = JSON.parse(reader.db.prepare('SELECT value FROM authority_meta WHERE key=?')
      .get('continuity-current-v1').value);
    expect(payload.lengthPreferenceTip).toEqual(currentPreference);
    expect(payload.continuityCustodyDigest)
      .toBe(crypto.createHash('sha256').update(canonicalJson(continuityCurrent)).digest('hex'));
  } finally { reader.db.close(); }
}

async function traceNativeContinuityLocks(cohort, roots, operation) {
  const installation = continuityLockPath(roots);
  const baseline = path.join(roots.N, cohort.contextEvidence.terrariumId, 'enclosure_baseline.json.mutation-lock');
  const seen = [];
  const originalMkdir = fs.mkdirSync.bind(fs);
  const spy = jest.spyOn(fs, 'mkdirSync').mockImplementation((target, ...args) => {
    const absolute = typeof target === 'string' ? path.resolve(target) : null;
    if (absolute === installation || absolute === baseline) seen.push(absolute);
    return originalMkdir(target, ...args);
  });
  const before = cohort.costs.careCustody.lockEvents.baselineAcquisitions;
  try {
    const result = await operation();
    expect(seen).toEqual([installation, baseline]);
    const baselineAcquisitions = cohort.costs.careCustody.lockEvents.baselineAcquisitions - before;
    expect(baselineAcquisitions).toBe(1);
    return result;
  } finally { spy.mockRestore(); }
}
function mergeWithNativeLockTrace(cohort, roots, installationContext, transactionId, events) {
  return traceNativeContinuityLocks(cohort, roots, () =>
    cohort.mergeContinuity({ installationContext, transactionId, events }));
}
function captureReplayState(cohort, filePaths, setterCalls) {
  return { cursor: cohort.cursor(), files: filePaths.map(file => fs.readFileSync(file)), setterCalls };
}
function expectReplayStateUnchanged(cohort, filePaths, before, setterCalls) {
  expect(cohort.cursor()).toEqual(before.cursor);
  filePaths.forEach((file, index) => expect(fs.readFileSync(file)).toEqual(before.files[index]));
  expect(setterCalls()).toBe(before.setterCalls);
}
function readNativeFiles(paths) { return paths.map(file => fs.readFileSync(file)); }
function expectNativeFiles(paths, before) { expect(readNativeFiles(paths)).toEqual(before); }
function assertNoPublicCohortSerializer(...cohorts) {
  const api = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
  const reads = [api.getEnrolledPilotCohort, api.validateEnrolledPilotCohort];
  cohorts.forEach(cohort => reads.forEach(read => expect(read(cohort)['serialization']).toBeUndefined()));
}
function assertCohortTicketsRefusedWithoutEffects(cohort, tickets, paths, readHead, readLockCount) {
  const api = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
  const before = captureReplayState(cohort, paths, 0), head = readHead(), locks = readLockCount();
  tickets.forEach(ticket => expect(() => api.assertCohortTicket(cohort, ticket, 'writer')).toThrow());
  expectReplayStateUnchanged(cohort, paths, before, () => 0);
  expect(readHead()).toEqual(head);
  expect(readLockCount()).toBe(locks);
}
function captureContinuityNoopState({ cohort, roots, journalRoot, authorityRoot, authority, transactionId }) {
  const reader = openAuthorityDatabase(authorityRoot), intents = path.join(journalRoot, 'intents');
  try {
    const protectedValues = ['continuity-current-v1', `continuity-noop:${transactionId}`].map(key =>
      reader.db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key)?.value ?? null);
    return { cursor: cohort.cursor(), head: authority.readHead(), protectedValues,
      files: readNativeFiles([continuityAuthorityPath(roots), path.join(journalRoot, 'publications', 'publications.jsonl'),
        path.join(journalRoot, 'continuity-noops.jsonl')]),
      intents: fs.readdirSync(intents).sort().map(name => [name, fs.readFileSync(path.join(intents, name))]) };
  } finally { reader.db.close(); }
}
async function createCombinedFixture(root, fault = () => {}) {
  let files;
  let dbFixture;
  let authority;
  let allocationScope;
  try {
    files = createPilotFileFixture({ root: path.join(root, 'files'), terrariumId: TERRARIUM,
      historyRows: 2, careContinuityEnabled: true, careEnabled: true, lengthEnabled: true,
      lengthPreferenceEnabled: true, continuityEnabled: true, fault });
    dbFixture = createPilotDbFixture({ scratchRoot: path.join(root, 'db'), scale: 4, terrariumId: TERRARIUM });
    const provisioned = provisionFixtureAuthority({ authorityRoot: path.join(root, 'authority') });
    authority = provisioned.authority;
    const source = { dbLedger: dbFixture.ledger, fileCohort: files.cohort };
    const dbContext = mintPilotDbContext({ ledger: source.dbLedger, dbPath: dbFixture.dbPath,
      epoch: dbFixture.epoch, registry: dbFixture.registry });
    const fileContext = mintPilotFileContext({ cohort: source.fileCohort, roots: files.roots,
      journalRoot: files.journalRoot, incarnations: files.incarnations, registry: files.registry });
    const contextEpoch = files.registry.contexts[TERRARIUM];
    await generateInitialCareLedger({ roots: files.roots, terrariumId: TERRARIUM,
      residentId: files.residentActive, events: [{ operation_id: UUID(801), context_epoch: contextEpoch,
        source_value: '512', source_unit: 'g', measured_date: '2026-10-01' }] });
    await generateInitialLengthLedger({ roots: files.roots, terrariumId: TERRARIUM,
      residentId: files.residentActive, events: [{ operation_id: UUID(802), context_epoch: contextEpoch,
        measurement_type: 'other', measurement_label: 'Tail', source_value: '120',
        source_unit: 'mm', measured_date: '2026-10-01' }] });
    await generateInitialNativePreference({ roots: files.roots, terrariumId: TERRARIUM,
      residentId: files.residentActive, unit: 'mm' });
    const seedRoot = path.join(root, 'seed');
    fs.mkdirSync(seedRoot, { mode: 0o700 });
    const captured = await source.fileCohort.captureCareSeed({
      db: dbFixture.db, dbContext, fileContext, source, stagingRoot: seedRoot
    });
    const enrollment = await source.fileCohort.enrollCareSources({
      authority, dbContext, fileContext, source, seedRef: captured.seedRef
    });
    allocationScope = admitAuthorityAllocationScope({ authority, enrollmentOrState: enrollment });
    expect(validateSourceAllocations({ authority, enrollmentOrState: enrollment }))
      .toMatchObject({ format: 'bw-c20-source-allocation-binding', terrariumId: TERRARIUM });
    return {
      files, dbFixture, authority, trustedPin: provisioned.trustedPin, allocationScope,
      source, dbContext, fileContext, contextEpoch, seedRoot, captured, enrollment,
      weightPath: path.join(files.roots.N, TERRARIUM, 'care', 'resident-weights.jsonl'),
      lengthPath: lengthLedgerPath({ roots: files.roots, terrariumId: TERRARIUM }),
      preferencePath: path.join(files.roots.N, TERRARIUM, 'care', 'resident-length-preferences.json'),
      cleanup() {
        try { allocationScope?.release(); } catch (_) {}
        try { files?.cleanup(); } catch (_) {}
        try { dbFixture?.close(); } catch (_) {}
        try { authority?.close(); } catch (_) {}
      }
    };
  } catch (error) {
    try { allocationScope?.release(); } catch (_) {}
    try { files?.cleanup(); } catch (_) {}
    try { dbFixture?.close(); } catch (_) {}
    try { authority?.close(); } catch (_) {}
    if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function writeDeadPublisherOwner(journalRoot, id) {
  const token = UUID(id), file = path.join(journalRoot, '.publisher.lock');
  const bytes = Buffer.from(JSON.stringify({ version: 1, pid: 2147483647, startTicks: '1',
    bootId: require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process')
      .currentProcessIdentity().bootId, token }) + '\n');
  fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
  const stat = fs.lstatSync(file, { bigint: true });
  return { file, token, bytes, dev: String(stat.dev), ino: String(stat.ino) };
}
async function sealCareC1(fixture, root, continuityId = null) {
  const { files, source, dbContext, fileContext, authority, captured, enrollment } = fixture;
  if (continuityId !== null) {
    const installation = createInstallationContext({ fileContext, cohort: source.fileCohort,
      roots: files.roots, registry: files.registry, terrariumId: TERRARIUM, incarnation: files.incarnations.N });
    await source.fileCohort.mergeContinuity({ installationContext: installation, transactionId: UUID(continuityId),
      events: [continuityEvent(continuityId)] });
  }
  const stagingRoot = path.join(root, 'cut-1'); fs.mkdirSync(stagingRoot, { mode: 0o700 });
  const candidate = await source.fileCohort.stageCareDelta({ dbContext, fileContext, source,
    parentVerifiedCut: null, ownedStagingRoot: stagingRoot, verifiedSeed: captured.seedRef, authority });
  const verifiedCut = verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot });
  return source.fileCohort.commitCareHandoff({ authority, enrollment, verifiedCut, source,
    stagingRoot, expectedHead: null });
}
function closeCareFixtureForCold(fixture) {
  fixture.allocationScope.release(); fixture.allocationScope = null;
  fixture.files.cohort.close(); fixture.dbFixture.close(); fixture.authority.close();
}
function writeExpiredInstallationOwner(roots, id, live) {
  const lockPath = continuityLockPath(roots);
  fs.mkdirSync(lockPath, { mode: 0o700 });
  const identity = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process')
    .currentProcessIdentity();
  const bytes = Buffer.from(JSON.stringify({ pid: live ? process.pid : 2147483647,
    start_ticks: live ? identity.startTicks : '1', boot_id: live ? identity.bootId : 'dead-boot',
    token: UUID(id), createdAt: '2000-01-01T00:00:00.000Z', leaseUntil: '2000-01-01T00:01:00.000Z' }));
  const file = path.join(lockPath, 'owner.json');
  fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
  const stat = fs.lstatSync(file, { bigint: true });
  return { lockPath, file, bytes, dev: String(stat.dev), ino: String(stat.ino) };
}

async function assertLegacyContinuityEntryRefused(fixture) {
  const legacy = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
  const input = { source: fixture.source, fileContext: fixture.fileContext, cohort: fixture.files.cohort };
  const attempts = [
    () => legacy.captureContinuitySeed(input), () => legacy.enrollContinuitySources(input),
    () => legacy.stageContinuityDelta(input), () => legacy.commitContinuityHandoff(input),
    () => legacy.captureContinuityInventory(input), () => legacy.bridgeContinuityCut(input)
  ];
  for (const attempt of attempts) await expect(attempt()).rejects.toMatchObject({
    code: 'CARE_AUTHORITY_REFUSED', reason: 'JOINT_CARE_CONTINUITY_ENTRY_REQUIRED'
  });
}
async function assertLegacyColdOwnerUntouched(root, fixture, head, live, id) {
  const roots = fixture.files.roots, lockPath = continuityLockPath(roots);
  if (fs.existsSync(lockPath)) fs.rmSync(lockPath, { recursive: true });
  const owner = writeExpiredInstallationOwner(roots, id, live);
  const continuityPath = continuityAuthorityPath(roots);
  const paths = [fixture.weightPath, fixture.lengthPath,
    ...(fs.existsSync(continuityPath) ? [continuityPath] : []),
    path.join(fixture.files.journalRoot, 'publications', 'publications.jsonl')];
  const before = readNativeFiles(paths);
  let refusal;
  try { await require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity')
    .bootstrapContinuityComponent({ authorityRoot: path.join(root, 'authority'), trustedPin: fixture.trustedPin,
      expectedTerrariumId: TERRARIUM }); }
  catch (error) { refusal = error; }
  expect(refusal).toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'JOINT_CARE_CONTINUITY_ENTRY_REQUIRED' });
  const after = fs.lstatSync(owner.file, { bigint: true });
  expect({ dev: String(after.dev), ino: String(after.ino), bytes: fs.readFileSync(owner.file) })
    .toEqual({ dev: owner.dev, ino: owner.ino, bytes: owner.bytes });
  expectNativeFiles(paths, before);
  expect(fs.readdirSync(path.dirname(lockPath)).filter(name => name.startsWith(`${path.basename(lockPath)}.releasing-`)))
    .toEqual([]);
  const authority = openPinnedFixtureAuthority({ authorityRoot: path.join(root, 'authority'), trustedPin: fixture.trustedPin });
  try { expect(authority.readHead().headSha256).toBe(head); } finally { authority.close(); }
}
async function assertColdSourceAheadLeavesPublisherOwner(root, continuityAhead) {
  let fixture, coldAuthority;
  try {
    fixture = await createCombinedFixture(root);
    const { files, trustedPin } = fixture;
    const cut = await sealCareC1(fixture, root, continuityAhead ? 961 : null);
    await assertLegacyContinuityEntryRefused(fixture);
    closeCareFixtureForCold(fixture);
    await assertLegacyColdOwnerUntouched(root, fixture, cut.headSha256, true, 964);
    await assertLegacyColdOwnerUntouched(root, fixture, cut.headSha256, false, 965);
    const sourcePath = continuityAhead ? continuityAuthorityPath(files.roots) : fixture.weightPath;
    if (continuityAhead) {
      const nativeKeeper = require('../lib/services/keeper-continuity').createKeeperContinuityService({ notesDir: files.roots.N });
      await nativeKeeper.applyMergeAtBoundary([continuityEvent(962)], async () => {});
    } else {
      const initial = JSON.parse(fs.readFileSync(sourcePath, 'utf8').trim().split('\n')[0]);
      fs.appendFileSync(sourcePath, `${JSON.stringify({ ...initial, record_id: UUID(951), corrects: null,
        source_value: '530', grams: '530', measured_date: '2026-10-03', request_hash: 'a'.repeat(64) })}\n`);
      await assertLegacyColdOwnerUntouched(root, fixture, cut.headSha256, true, 966);
      await assertLegacyColdOwnerUntouched(root, fixture, cut.headSha256, false, 967);
    }
    const sourceBytes = fs.readFileSync(sourcePath);
    const publications = path.join(files.journalRoot, 'publications', 'publications.jsonl');
    const publicationBytes = fs.readFileSync(publications);
    const owner = writeDeadPublisherOwner(files.journalRoot, continuityAhead ? 963 : 952);
    let refusal;
    try { await require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .bootstrapCareComponent({ authorityRoot: path.join(root, 'authority'), trustedPin,
        expectedTerrariumId: TERRARIUM }); }
    catch (error) { refusal = error; }
    if (continuityAhead) expect(refusal?.message).toMatch(/Unsafe continuity version allocation|Continuity current version was cloned, replaced or changed/);
    else expect(refusal).toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'COLD_CARE_SOURCE_AHEAD_OF_HISTORY' });
    expect(fs.readFileSync(sourcePath)).toEqual(sourceBytes);
    expect(fs.readFileSync(publications)).toEqual(publicationBytes);
    const after = fs.lstatSync(owner.file, { bigint: true });
    expect({ dev: String(after.dev), ino: String(after.ino), bytes: fs.readFileSync(owner.file) })
      .toEqual({ dev: owner.dev, ino: owner.ino, bytes: owner.bytes });
    expect(fs.existsSync(path.join(files.journalRoot, `.recovery-claim-${owner.token}`))).toBe(false);
    expect(fs.existsSync(path.join(files.journalRoot, `.publisher-recovered-${owner.token}`))).toBe(false);
    coldAuthority = openPinnedFixtureAuthority({ authorityRoot: path.join(root, 'authority'), trustedPin });
    expect(coldAuthority.readHead().headSha256).toBe(cut.headSha256);
  } finally {
    try { coldAuthority?.close(); } catch (_) {}
    try { fixture?.cleanup(); } catch (_) {}
    if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('BW-C20 v10 native care and unreserved continuity co-participation', () => {
  test('care continuity opt-in requires an original boolean data flag before fixture effects', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-care-continuity-options-'));
    try {
      for (const [label, value] of [['string-false', 'false'], ['string-true', 'true'], ['number', 1]]) {
        const fixtureRoot = path.join(root, label);
        expect(() => createPilotFileFixture({ ...V10_OPTIONS, root: fixtureRoot,
          terrariumId: TERRARIUM, careContinuityEnabled: value }))
          .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
        expect(fs.existsSync(fixtureRoot)).toBe(false);
      }
      let getterCalled = false;
      const options = { ...V10_OPTIONS, root: path.join(root, 'getter'), terrariumId: TERRARIUM };
      delete options.careContinuityEnabled;
      Object.defineProperty(options, 'careContinuityEnabled', {
        enumerable: true, get() { getterCalled = true; return true; }
      });
      expect(() => createPilotFileFixture(options))
        .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
      expect(getterCalled).toBe(false);
      expect(fs.existsSync(options.root)).toBe(false);

      const cohortRoot = path.join(root, 'direct-cohort');
      expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort')
        .createPilotFileCohort({ ...V10_OPTIONS, root: cohortRoot, terrariumId: TERRARIUM,
          careContinuityEnabled: 'false' }))
        .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
      expect(fs.existsSync(cohortRoot)).toBe(false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('explicit default-off v10 native actors contribute to one authenticated component cut', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-care-continuity-'));
    fs.chmodSync(root, 0o700);
    let fixture;
    let foreignFiles;
    let v9Files;
    let cold2;
    let idle;
    let expiredWriterTicket;
    let foreignWriterTicket;
    let nativeSetterCalls = 0;
    const nativeLockObservations = [];
    try {
      fixture = await createCombinedFixture(root, (point, details = {}) => {
          if (point === 'cohort-ticket' && !expiredWriterTicket) expiredWriterTicket = details.ticket;
          if (point !== 'after-flush-before-committed') return;
          const installationPath = path.join(root, 'files', 'N', 'keeper-continuity', 'events.json.mutation-lock');
          const baselinePath = path.join(root, 'files', 'N', TERRARIUM, 'enclosure_baseline.json.mutation-lock');
          const owner = lockPath => JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8'));
          nativeLockObservations.push({
            installation: owner(installationPath), baseline: owner(baselinePath)
          });
      });
      v9Files = createPilotFileFixture({ root: path.join(root, 'v9-files'), terrariumId: 'legacy-v9', historyRows: 0,
        careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: false });
      assertNoPublicCohortSerializer(fixture.source.fileCohort, v9Files.cohort);
      foreignFiles = createPilotFileFixture({ root: path.join(root, 'foreign-files'),
        terrariumId: 'other-terrarium', historyRows: 0, fault: (point, details = {}) => {
          if (point === 'cohort-ticket' && !foreignWriterTicket) foreignWriterTicket = details.ticket;
        } });
      await foreignFiles.cohort.appendObservation({ transactionId: UUID(890), terrariumId: 'other-terrarium',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_notes: 'foreign ticket fixture' } });
      const { files, source, dbContext, fileContext, contextEpoch, weightPath, lengthPath,
        preferencePath, captured, enrollment } = fixture;
      let { authority, trustedPin } = fixture;
      for (const file of [weightPath, lengthPath, preferencePath]) {
        expect(fs.statSync(file).size).toBeGreaterThan(0);
      }

      const installationContext = createInstallationContext({
        fileContext, cohort: source.fileCohort, roots: files.roots, registry: files.registry,
        terrariumId: TERRARIUM, incarnation: files.incarnations.N
      });
      const beforeForgedScope = source.fileCohort.cursor();
      await expect(source.fileCohort.mergeContinuity({
        installationContext: { ...installationContext }, transactionId: UUID(810), events: [continuityEvent(810)]
      })).rejects.toMatchObject({ code: 'INVALID_INSTALLATION_CONTEXT' });
      expect(source.fileCohort.cursor()).toEqual(beforeForgedScope);
      expect(fs.existsSync(continuityAuthorityPath(files.roots))).toBe(false);
      const actors = [];
      actors.push(await source.fileCohort.appendCare({
        workflow: 'weight_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: null, body: careBody({ operationId: UUID(811), contextEpoch, value: '520', date: '2026-10-02' })
      }));
      actors.push(await source.fileCohort.appendCare({
        workflow: 'weight_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: UUID(811), body: careBody({ operationId: UUID(812), contextEpoch, value: '521', date: '2026-10-02' })
      }));
      actors.push(await source.fileCohort.appendCare({
        workflow: 'length_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: null, body: lengthBody(UUID(813), contextEpoch, '121')
      }));
      actors.push(await source.fileCohort.appendCare({
        workflow: 'length_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: UUID(813), body: lengthBody(UUID(814), contextEpoch, '122')
      }));
      actors.push(await source.fileCohort.replaceLengthPreference({
        workflow: 'length_preference', operationId: UUID(815), terrariumId: TERRARIUM,
        residentId: files.residentActive, body: { context_epoch: contextEpoch, unit: 'cm' }
      }));
      const p1ReplayFiles = [weightPath, lengthPath, preferencePath,
        path.join(files.journalRoot, 'publications', 'publications.jsonl')];
      const beforeP1Replays = captureReplayState(source.fileCohort, p1ReplayFiles,
        files.costs.careCustody.preference.setterCalls);
      const weightReplay = await source.fileCohort.appendCare({
        workflow: 'weight_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: null, body: careBody({ operationId: UUID(811), contextEpoch, value: '520', date: '2026-10-02' })
      });
      const weightCorrectionReplay = await source.fileCohort.appendCare({
        workflow: 'weight_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: UUID(811), body: careBody({ operationId: UUID(812), contextEpoch, value: '521', date: '2026-10-02' })
      });
      const lengthReplay = await source.fileCohort.appendCare({
        workflow: 'length_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: null, body: lengthBody(UUID(813), contextEpoch, '121')
      });
      const lengthCorrectionReplay = await source.fileCohort.appendCare({
        workflow: 'length_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: UUID(813), body: lengthBody(UUID(814), contextEpoch, '122')
      });
      const preferenceReplay = await source.fileCohort.replaceLengthPreference({
        workflow: 'length_preference', operationId: UUID(815), terrariumId: TERRARIUM,
        residentId: files.residentActive, body: { context_epoch: contextEpoch, unit: 'cm' }
      });
      for (const replayResult of [weightReplay, weightCorrectionReplay, lengthReplay, lengthCorrectionReplay]) {
        expect(replayResult).toMatchObject({ status: 'REPLAYED', replayed: true });
      }
      expect(preferenceReplay).toMatchObject({ status: 'TOOLS_NOOP', replayed: true, preferenceVersion: '2' });
      expectReplayStateUnchanged(source.fileCohort, p1ReplayFiles, beforeP1Replays,
        () => files.costs.careCustody.preference.setterCalls);
      await expect(source.fileCohort.appendCare({
        workflow: 'weight_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: null, body: careBody({ operationId: UUID(811), contextEpoch, value: '599', date: '2026-10-02' })
      })).rejects.toThrow(/Care operation id reuses a different native\/journal transaction kind/);
      await expect(source.fileCohort.appendCare({
        workflow: 'weight_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: null, body: careBody({ operationId: UUID(815), contextEpoch, value: '598', date: '2026-10-03' })
      })).rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_OPERATION_ID_CONFLICT' });
      expect(fs.readFileSync(weightPath)).toEqual(beforeP1Replays.files[0]);
      const p1Merge = await mergeWithNativeLockTrace(source.fileCohort, files.roots, installationContext,
        UUID(816), [continuityEvent(816)]);
      actors.push(p1Merge);
      expect(nativeLockObservations).toHaveLength(1);
      expect(nativeLockObservations[0]).toMatchObject({ installation: { pid: process.pid }, baseline: { pid: process.pid } });
      expect([expiredWriterTicket?.kind, foreignWriterTicket?.kind]).toEqual(['writer', 'writer']);
      assertCohortTicketsRefusedWithoutEffects(source.fileCohort,
        [null, { kind: 'writer' }, expiredWriterTicket, foreignWriterTicket],
        [weightPath, lengthPath, preferencePath, continuityAuthorityPath(files.roots),
          path.join(files.journalRoot, 'publications', 'publications.jsonl')],
        () => authority.readHead(), () => files.costs.careCustody.lockEvents.baselineAcquisitions);
      expect(actors.slice(0, 5).every(result => result.status === 'NATIVE_COMMITTED')).toBe(true);
      expect(actors[5]).toMatchObject({ status: 'COMMITTED', replayed: false, added: 1 });
      expect(fs.readFileSync(continuityAuthorityPath(files.roots), 'utf8')).toContain(continuityEvent(816).event_id);
      const continuityReplayFiles = [continuityAuthorityPath(files.roots),
        path.join(files.journalRoot, 'publications', 'publications.jsonl')];
      const afterContinuity = captureReplayState(source.fileCohort, continuityReplayFiles, 0);
      const replayTrace = await mergeWithNativeLockTrace(source.fileCohort, files.roots, installationContext,
        UUID(816), [continuityEvent(816)]);
      expect(replayTrace).toMatchObject({ status: 'COMMITTED', replayed: true, added: 1 });
      expectReplayStateUnchanged(source.fileCohort, continuityReplayFiles, afterContinuity, () => 0);
      const noOp = await mergeWithNativeLockTrace(source.fileCohort, files.roots, installationContext,
        UUID(817), [continuityEvent(816)]);
      expect(noOp).toMatchObject({ status: 'NOOP', replayed: false, added: 0 });
      expect(source.fileCohort.cursor()).toEqual(afterContinuity.cursor);
      const beforeCrossFamilyRefusal = fs.readFileSync(weightPath);
      await expect(source.fileCohort.appendCare({
        workflow: 'weight_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: null, body: careBody({ operationId: UUID(816), contextEpoch, value: '523', date: '2026-10-03' })
      })).rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_OPERATION_ID_CONFLICT' });
      expect(fs.readFileSync(weightPath)).toEqual(beforeCrossFamilyRefusal);
      const setterCalls = files.costs.careCustody.preference.setterCalls;
      await expect(source.fileCohort.replaceLengthPreference({
        workflow: 'length_preference', operationId: UUID(816), terrariumId: TERRARIUM,
        residentId: files.residentActive, body: { context_epoch: contextEpoch, unit: 'mm' }
      })).rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_OPERATION_ID_CONFLICT' });
      expect(files.costs.careCustody.preference.setterCalls).toBe(setterCalls);

      const cutRoot = path.join(root, 'cut-1');
      fs.mkdirSync(cutRoot, { mode: 0o700 });
      const candidate = await source.fileCohort.stageCareDelta({
        dbContext, fileContext, source, parentVerifiedCut: null, ownedStagingRoot: cutRoot,
        verifiedSeed: captured.seedRef, authority
      });
      const verifiedCut = verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot: cutRoot });
      const committed = await source.fileCohort.commitCareHandoff({
        authority, enrollment, verifiedCut, source, stagingRoot: cutRoot, expectedHead: null
      });
      const staleScopeFiles = [continuityAuthorityPath(files.roots), weightPath];
      const beforeStaleScope = captureReplayState(source.fileCohort, staleScopeFiles, 0);
      const staleHead = authority.readHead();
      await expect(source.fileCohort.mergeContinuity({
        installationContext, transactionId: UUID(818), events: [continuityEvent(818)]
      })).rejects.toMatchObject({ code: 'STALE_SESSION_FENCE' });
      expectReplayStateUnchanged(source.fileCohort, staleScopeFiles, beforeStaleScope, () => 0);
      expect(authority.readHead()).toEqual(staleHead);
      const finalCursor = source.fileCohort.cursor();
      expect(candidate.files.through).toEqual(finalCursor);
      expect(committed).toMatchObject({ ordinal: '1', cutSha256: verifiedCut.sha256 });

      const proof = readAuthenticatedProof({ authority, expectedTerrariumId: TERRARIUM });
      const signedEnrollment = proof.signedEnrollment.payload;
      expect(signedEnrollment).toMatchObject({
        contractVersion: 10,
        careWorkflows: ['weight_record', 'length_record', 'length_preference'],
        enabledCohorts: [
          'observation_append', 'profile_put', 'profile_delete', 'care_append', 'care_length_append',
          'care_preference_replace', 'continuity_merge'
        ]
      });
      expect(signedEnrollment.enabledCohorts).not.toEqual(expect.arrayContaining([
        'observation_birth', 'continuity_reserved_publish', 'auth_outbox'
      ]));
      expect(() => assertSourceContractBindings({ ...signedEnrollment, careContinuityEnabled: false }))
        .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));

      const authorityRead = openAuthorityDatabase(path.join(root, 'authority'));
      try {
        const row = authorityRead.db.prepare(
          'SELECT signed_head_json,head_sha256,cut_sha256,ordinal FROM authority_head WHERE id=1'
        ).get();
        const signedHead = JSON.parse(row.signed_head_json);
        const head = signedHead.payload;
        expect(row).toMatchObject({ ordinal: '1', cut_sha256: verifiedCut.sha256, head_sha256: committed.headSha256 });
        expect(head).toMatchObject({
          ordinal: '1', cutSha256: verifiedCut.sha256, filesThrough: finalCursor,
          continuityCustodyDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
          lengthPreferenceTip: expect.any(Object)
        });
        expect(typeof signedHead.signature).toBe('string');

        const preferenceScope = scopeKey({ authorityId: authority.authorityId, terrariumId: TERRARIUM });
        const currentPreference = JSON.parse(authorityRead.db.prepare('SELECT value FROM authority_meta WHERE key=?')
          .get(`care-preference-current-v1:${preferenceScope}`).value);
        const continuityCurrent = JSON.parse(authorityRead.db.prepare('SELECT value FROM authority_meta WHERE key=?')
          .get('continuity-current-v1').value);
        const continuityDigest = crypto.createHash('sha256').update(canonicalJson(continuityCurrent)).digest('hex');
        expect(head.lengthPreferenceTip).toEqual(currentPreference);
        expect(head.continuityCustodyDigest).toBe(continuityDigest);
      } finally { authorityRead.db.close(); }

      const start = { sequence: '0', digest: ZERO_DIGEST, rootIncarnations: files.incarnations };
      const witnessed = source.fileCohort.readRange({ after: start, through: finalCursor }).map(record => record.kind);
      for (const family of ['care_append', 'care_length_append', 'care_preference_replace', 'continuity_merge']) {
        expect(witnessed).toContain(family);
      }
      expect(witnessed.filter(kind => kind === 'care_append')).toHaveLength(2);
      expect(witnessed.filter(kind => kind === 'care_length_append')).toHaveLength(2);
      expect(witnessed.filter(kind => kind === 'care_preference_replace')).toHaveLength(1);
      expect(witnessed.filter(kind => kind === 'continuity_merge')).toHaveLength(1);

      const c1Head = committed;
      const c1Cursor = finalCursor;
      fixture.allocationScope.release();
      fixture.allocationScope = null;
      files.cohort.close();
      fixture.dbFixture.close();
      authority.close();
      const coldInput = {
        authorityRoot: path.join(root, 'authority'), trustedPin, expectedTerrariumId: TERRARIUM,
        fault: point => { if (point === 'before-native') nativeSetterCalls += 1; }
      };
      cold2 = await require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
        .bootstrapCareComponent(coldInput);
      expect(cold2.authority.readHead().headSha256).toBe(c1Head.headSha256);
      const noOpTransactionId = UUID(817);
      const noOpSnapshot = () => captureContinuityNoopState({ cohort: cold2.source.fileCohort,
        roots: cold2.fileContext.roots, journalRoot: files.journalRoot, authorityRoot: coldInput.authorityRoot,
        authority: cold2.authority, transactionId: noOpTransactionId });
      const beforeNoOpReplay = noOpSnapshot(), settersBeforeNoOpReplay = nativeSetterCalls;
      const reopenedNoOp = await mergeWithNativeLockTrace(cold2.source.fileCohort, cold2.fileContext.roots,
        cold2.installationContext, noOpTransactionId, [continuityEvent(816)]);
      expect(reopenedNoOp).toMatchObject({ status: 'NOOP', replayed: true, added: 0 });
      expect(nativeSetterCalls).toBe(settersBeforeNoOpReplay);
      expect(noOpSnapshot()).toEqual(beforeNoOpReplay);
      await expect(cold2.source.fileCohort.mergeContinuity({ installationContext: cold2.installationContext,
        transactionId: noOpTransactionId, events: [continuityEvent(817)] })).rejects.toThrow(/conflict|NOOP|identity/i);
      expect(nativeSetterCalls).toBe(settersBeforeNoOpReplay);
      expect(noOpSnapshot()).toEqual(beforeNoOpReplay);
      const coldEpoch = cold2.fileContext.registry.contexts[TERRARIUM];
      const p2Actors = [];
      p2Actors.push(await cold2.source.fileCohort.appendCare({
        workflow: 'weight_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: UUID(812), body: careBody({ operationId: UUID(821), contextEpoch: coldEpoch, value: '522', date: '2026-10-02' })
      }));
      p2Actors.push(await cold2.source.fileCohort.appendCare({
        workflow: 'length_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: UUID(814), body: lengthBody(UUID(822), coldEpoch, '123')
      }));
      p2Actors.push(await cold2.source.fileCohort.replaceLengthPreference({
        workflow: 'length_preference', operationId: UUID(823), terrariumId: TERRARIUM,
        residentId: files.residentActive, body: { context_epoch: coldEpoch, unit: 'mm' }
      }));
      const p2Merge = await mergeWithNativeLockTrace(cold2.source.fileCohort, cold2.fileContext.roots,
        cold2.installationContext, UUID(824), [continuityEvent(824)]);
      p2Actors.push(p2Merge);
      expect(nativeLockObservations).toHaveLength(1);
      expect(p2Actors.slice(0, 3).every(result => result.status === 'NATIVE_COMMITTED')).toBe(true);
      expect(p2Actors[3]).toMatchObject({ status: 'COMMITTED', replayed: false, added: 1 });
      const c2ReplayFiles = [weightPath, lengthPath, preferencePath, continuityAuthorityPath(files.roots),
        path.join(files.journalRoot, 'publications', 'publications.jsonl')];
      const beforeC2Replays = captureReplayState(cold2.source.fileCohort, c2ReplayFiles,
        cold2.careCustodyCosts.preference.setterCalls);
      const c2WeightReplay = await cold2.source.fileCohort.appendCare({
        workflow: 'weight_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: UUID(812), body: careBody({ operationId: UUID(821), contextEpoch: coldEpoch,
          value: '522', date: '2026-10-02' })
      });
      const c2LengthReplay = await cold2.source.fileCohort.appendCare({
        workflow: 'length_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: UUID(814), body: lengthBody(UUID(822), coldEpoch, '123')
      });
      const c2PreferenceReplay = await cold2.source.fileCohort.replaceLengthPreference({
        workflow: 'length_preference', operationId: UUID(823), terrariumId: TERRARIUM,
        residentId: files.residentActive, body: { context_epoch: coldEpoch, unit: 'mm' }
      });
      const c2ContinuityReplay = await mergeWithNativeLockTrace(cold2.source.fileCohort, cold2.fileContext.roots,
        cold2.installationContext, UUID(824), [continuityEvent(824)]);
      expect(c2WeightReplay).toMatchObject({ status: 'REPLAYED', replayed: true });
      expect(c2LengthReplay).toMatchObject({ status: 'REPLAYED', replayed: true });
      expect(c2PreferenceReplay).toMatchObject({ status: 'TOOLS_NOOP', replayed: true, preferenceVersion: '3' });
      expect(c2ContinuityReplay).toMatchObject({ status: 'COMMITTED', replayed: true, added: 1 });
      expectReplayStateUnchanged(cold2.source.fileCohort, c2ReplayFiles, beforeC2Replays,
        () => cold2.careCustodyCosts.preference.setterCalls);
      const c2StageRoot = path.join(root, 'cut-2');
      fs.mkdirSync(c2StageRoot, { mode: 0o700 });
      const c2Candidate = await cold2.source.fileCohort.stageCareDelta({
        dbContext: cold2.dbContext, fileContext: cold2.fileContext, source: cold2.source,
        parentVerifiedCut: cold2.base, ownedStagingRoot: c2StageRoot,
        verifiedSeed: cold2.seedRef, authority: cold2.authority
      });
      const c2Verified = verifyComponentDelta({
        candidate: c2Candidate, parentVerifiedCut: cold2.base, stagingRoot: c2StageRoot
      });
      const c2Head = await cold2.source.fileCohort.commitCareHandoff({
        authority: cold2.authority, enrollment: cold2.enrollment, verifiedCut: c2Verified,
        source: cold2.source, session: cold2.session, stagingRoot: c2StageRoot,
        expectedHead: cold2.authority.readHead()
      });
      expect(c2Head).toMatchObject({ ordinal: '2', cutSha256: c2Verified.sha256 });
      expect(c2Head.headSha256).not.toBe(c1Head.headSha256);
      const c2Cursor = cold2.source.fileCohort.cursor();
      assertSignedCombinedHead({ authority: cold2.authority, authorityRoot: path.join(root, 'authority'),
        terrariumId: TERRARIUM, head: c2Head, verifiedCut: c2Verified, cursor: c2Cursor });
      expect(BigInt(c2Cursor.sequence)).toBe(BigInt(c1Cursor.sequence) + 4n);
      const c2Kinds = cold2.source.fileCohort.readRange({ after: c1Cursor, through: c2Cursor }).map(record => record.kind);
      for (const family of ['care_append', 'care_length_append', 'care_preference_replace', 'continuity_merge']) {
        expect(c2Kinds).toContain(family);
      }
      expect(c2Kinds.filter(kind => kind === 'care_append')).toHaveLength(1);
      expect(c2Kinds.filter(kind => kind === 'care_length_append')).toHaveLength(1);
      expect(c2Kinds.filter(kind => kind === 'care_preference_replace')).toHaveLength(1);
      expect(c2Kinds.filter(kind => kind === 'continuity_merge')).toHaveLength(1);
      cold2.close();
      cold2 = null;

      const idleFiles = [weightPath, lengthPath, preferencePath, continuityAuthorityPath(files.roots),
        path.join(files.journalRoot, 'publications', 'publications.jsonl')];
      const idleBefore = readNativeFiles(idleFiles);
      idle = await require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
        .bootstrapCareComponent(coldInput);
      expect(idle.authority.readHead().headSha256).toBe(c2Head.headSha256);
      expect(idle.source.fileCohort.cursor()).toEqual(c2Cursor);
      expect(idle.careCustodyCosts.preference.setterCalls).toBe(0);
      expectNativeFiles(idleFiles, idleBefore);
      idle.close();
      idle = null;

      // The new switch is default-off; the old care+continuity matrix is not
      // widened, and v10 cannot be imported through partial or excluded options.
      expect(() => computeSourceContractBindings({
        careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true
      })).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
      for (const missing of ['careEnabled', 'lengthEnabled', 'lengthPreferenceEnabled', 'continuityEnabled']) {
        const partial = { ...V10_OPTIONS };
        delete partial[missing];
        expect(() => computeSourceContractBindings(partial))
          .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
      }
      for (const excluded of ['birthEnabled', 'reservedPublication', 'recoveryEnabled', 'authOutboxEnabled']) {
        expect(() => computeSourceContractBindings({ ...V10_OPTIONS, [excluded]: true }))
          .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
      }
      let getterCalled = false;
      const getterOptions = { ...V10_OPTIONS };
      delete getterOptions.careContinuityEnabled;
      Object.defineProperty(getterOptions, 'careContinuityEnabled', {
        enumerable: true, get() { getterCalled = true; return true; }
      });
      expect(() => computeSourceContractBindings(getterOptions))
        .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
      expect(getterCalled).toBe(false);
    } finally {
      try { cold2?.close(); } catch (_) {}
      try { idle?.close(); } catch (_) {}
      try { v9Files?.cleanup(); } catch (_) {}
      try { foreignFiles?.cleanup(); } catch (_) {}
      try { fixture?.cleanup(); } catch (_) {}
      if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('a genuine uncertain care prepare blocks continuity, preference, reads and cold opening before effects', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-care-continuity-pending-'));
    fs.chmodSync(root, 0o700);
    let fixture;
    try {
      fixture = await createCombinedFixture(root);
      const { files, dbFixture, authority, trustedPin, source, dbContext, fileContext, contextEpoch } = fixture;
      const cohort = source.fileCohort;
      const originalPaths = [fixture.weightPath, fixture.lengthPath, fixture.preferencePath,
        path.join(files.journalRoot, 'publications', 'publications.jsonl')];
      const original = captureReplayState(cohort, originalPaths, 0);
      const baselineLock = path.join(files.roots.N, TERRARIUM, 'enclosure_baseline.json.mutation-lock');
      const installLock = continuityLockPath(files.roots);
      setCareTestFault(point => { if (point === 'after_prepared') throw new Error('injected genuine care PREPARED residue'); });
      await expect(cohort.appendCare({
        workflow: 'weight_record', terrariumId: TERRARIUM, residentId: files.residentActive,
        recordId: null, body: careBody({ operationId: UUID(901), contextEpoch, value: '530', date: '2026-10-03' })
      })).rejects.toThrow('injected genuine care PREPARED residue');
      setCareTestFault(null);
      expect(cohort.careCustody().pending).toMatchObject({ operationId: UUID(901) });
      expectReplayStateUnchanged(cohort, originalPaths, original, () => 0);
      expect(fs.existsSync(baselineLock)).toBe(false);
      expect(fs.existsSync(installLock)).toBe(false);

      const installationContext = createInstallationContext({
        fileContext, cohort, roots: files.roots, registry: files.registry,
        terrariumId: TERRARIUM, incarnation: files.incarnations.N
      });
      await expect(cohort.replaceLengthPreference({
        workflow: 'length_preference', operationId: UUID(902), terrariumId: TERRARIUM,
        residentId: files.residentActive, body: { context_epoch: contextEpoch, unit: 'cm' }
      })).rejects.toMatchObject({ code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' });
      await expect(cohort.mergeContinuity({
        installationContext, transactionId: UUID(903), events: [continuityEvent(903)]
      })).rejects.toMatchObject({ code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' });
      const captureRoot = path.join(root, 'blocked-seed');
      fs.mkdirSync(captureRoot, { mode: 0o700 });
      await expect(cohort.captureCareSeed({
        db: dbFixture.db, dbContext, fileContext, source, stagingRoot: captureRoot
      })).rejects.toMatchObject({ code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' });
      expect(fs.existsSync(path.join(captureRoot, 'seed', 'seed-descriptor.json'))).toBe(false);
      let coldRefusal;
      try {
        await Promise.resolve(require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
          .bootstrapCareComponent({ authorityRoot: path.join(root, 'authority'), trustedPin,
            expectedTerrariumId: TERRARIUM }));
      } catch (error) { coldRefusal = error; }
      expect(coldRefusal).toMatchObject({ code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' });
      expect(fs.existsSync(installLock)).toBe(false);
      expect(fs.existsSync(baselineLock)).toBe(false);
      expect(authority.readHead()).toBeNull();
    } finally {
      setCareTestFault(null);
      try { fixture?.cleanup(); } catch (_) {}
      if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([['unrecorded care', false], ['unrecorded continuity sibling', true]])(
    'cold source-ahead (%s) refuses before dead publisher-owner cleanup', async (_label, continuityAhead) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-care-continuity-source-ahead-'));
      try { await assertColdSourceAheadLeavesPublisherOwner(root, continuityAhead); }
      finally { if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true }); }
    }
  );
});
