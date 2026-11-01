'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');
const { withObservationLock, observationLockDir } = require('../lib/observation-lock');
const { createEnrolledCareFixture, careBody, UUID, historyStoreFor, scopeKeyFor } = require('./helpers/bw-c20-care-fixtures');
const { createPilotDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const { generateInitialCareLedger } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-care');

describe('care transactions immediately before actual lock acquisition', () => {
  let fixture;
  let root;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'care-acquisition-'));
    fs.chmodSync(root, 0o700);
    fixture = await createEnrolledCareFixture({ scratchRoot: root, terrariumId: 'acquisition-1' });
  });
  afterEach(() => { onMkdirAttempt = null; jest.restoreAllMocks(); fixture?.cleanup(); });

  function args(output) {
    return {
      dbContext: fixture.dbContext, fileContext: fixture.fileContext, source: fixture.source,
      ownedStagingRoot: output, verifiedSeed: fixture.seedRef, authority: fixture.authority
    };
  }
  function baseline() {
    return path.join(fixture.fileFixture.roots.N, fixture.terrariumId, 'enclosure_baseline.json.mutation-lock');
  }
  let onMkdirAttempt = null;
  function monitorAcquisition() {
    const nativeMkdir = fs.mkdirSync;
    const attemptedDuringTransaction = [];
    jest.spyOn(fs, 'mkdirSync').mockImplementation((target, ...options) => {
      const pathStr = String(target);
      if (fixture.dbFixture.db.inTransaction) attemptedDuringTransaction.push(pathStr);
      if (onMkdirAttempt) onMkdirAttempt(pathStr);
      return nativeMkdir(target, ...options);
    });
    return attemptedDuringTransaction;
  }
  function waitForAttempt(targetSubstring) {
    return new Promise(resolve => {
      onMkdirAttempt = pathStr => {
        if (!targetSubstring || pathStr.includes(targetSubstring)) {
          onMkdirAttempt = null;
          setImmediate(resolve);
        }
      };
    });
  }
  function takeSnapshot() {
    const cohort = fixture.source.fileCohort;
    const history = historyStoreFor(fixture).readAll({
      scopeKey: scopeKeyFor(fixture.terrariumId, fixture.ledgerPath)
    });
    const publications = path.join(fixture.fileFixture.journalRoot, 'publications', 'publications.jsonl');
    return {
      source: fs.readFileSync(fixture.ledgerPath),
      history: JSON.stringify(history),
      publications: fs.existsSync(publications) ? fs.readFileSync(publications) : Buffer.alloc(0),
      cursor: cohort.cursor(), head: fixture.authority.readHead()
    };
  }

  test('a transaction opened after FIFO reservation refuses before the first filesystem attempt', async () => {
    const output = path.join(root, 'reservation-output');
    const cohort = fixture.source.fileCohort;
    const before = takeSnapshot();
    const counters = structuredClone(cohort.costs.careCustody.lockEvents);
    const attempted = monitorAcquisition();
    const operation = cohort.stageCareDelta(args(output));
    fixture.dbFixture.db.exec('BEGIN IMMEDIATE');
    try {
      await expect(operation).rejects.toMatchObject({ code: 'SOURCE_TRANSACTION_ACTIVE' });
      expect(attempted).toEqual([]);
      expect(cohort.costs.careCustody.lockEvents).toEqual(counters);
      expect(fs.existsSync(baseline())).toBe(false);
      expect(fs.existsSync(output)).toBe(false);
      expect(takeSnapshot()).toEqual(before);
      expect(fixture.dbFixture.db.inTransaction).toBe(true);
    } finally { fixture.dbFixture.db.exec('ROLLBACK'); }
  });

  test('a transaction opened during baseline retries refuses before any further attempt', async () => {
    const output = path.join(root, 'baseline-retry-output');
    let release;
    let acquired;
    const ready = new Promise(resolve => { acquired = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const holder = withFileMutationLock(baseline(), async () => { acquired(); await held; });
    await ready;
    const ownerFile = path.join(baseline(), 'owner.json');
    const owner = fs.readFileSync(ownerFile);
    const before = takeSnapshot();
    const counters = structuredClone(fixture.source.fileCohort.costs.careCustody.lockEvents);
    const attempted = monitorAcquisition();
    const barrier = waitForAttempt(baseline());
    const operation = fixture.source.fileCohort.stageCareDelta(args(output));
    await barrier;
    fixture.dbFixture.db.exec('BEGIN IMMEDIATE');
    try {
      await expect(operation).rejects.toMatchObject({ code: 'SOURCE_TRANSACTION_ACTIVE' });
      expect(attempted).toEqual([]);
      expect(fs.readFileSync(ownerFile)).toEqual(owner);
      expect(fixture.source.fileCohort.costs.careCustody.lockEvents).toEqual(counters);
      expect(takeSnapshot()).toEqual(before);
      expect(fs.existsSync(output)).toBe(false);
    } finally {
      fixture.dbFixture.db.exec('ROLLBACK'); release(); await holder;
    }
  });

  test('a transaction opened during native observation retries refuses before another mkdir', async () => {
    const output = path.join(root, 'observation-retry-output');
    const obsDir = path.join(fixture.fileFixture.roots.N, fixture.terrariumId, 'observations');
    const name = '2026-10-01-observations.jsonl';
    let release;
    let acquired;
    const ready = new Promise(resolve => { acquired = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const holder = withObservationLock(obsDir, name, async () => { acquired(); await held; });
    await ready;
    const ownerFile = path.join(observationLockDir(obsDir, name), 'owner.json');
    const owner = fs.readFileSync(ownerFile);
    const before = takeSnapshot();
    const attempted = monitorAcquisition();
    const barrier = waitForAttempt(name);
    const operation = fixture.source.fileCohort.stageCareDelta(args(output));
    await barrier;
    expect(fs.existsSync(baseline())).toBe(true);
    const counters = structuredClone(fixture.source.fileCohort.costs.careCustody.lockEvents);
    fixture.dbFixture.db.exec('BEGIN IMMEDIATE');
    try {
      await expect(operation).rejects.toMatchObject({ code: 'SOURCE_TRANSACTION_ACTIVE' });
      expect(attempted).toEqual([]);
      expect(fs.readFileSync(ownerFile)).toEqual(owner);
      expect(fixture.source.fileCohort.costs.careCustody.lockEvents).toEqual(counters);
      expect(fs.existsSync(baseline())).toBe(false);
      expect(takeSnapshot()).toEqual(before);
      expect(fs.existsSync(output)).toBe(false);
    } finally {
      fixture.dbFixture.db.exec('ROLLBACK'); release(); await holder;
    }
  });

  test('missing care checkpoint retains the exact care-specific refusal before accounting', async () => {
    const cohort = fixture.source.fileCohort;
    await cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(999),
        contextEpoch: fixture.fileFixture.registry.contexts[fixture.terrariumId], date: '2026-10-02' })
    });
    const rel = `${fixture.terrariumId}/care/resident-weights.jsonl`;
    fs.unlinkSync(path.join(fixture.fileFixture.journalRoot, 'state', `N_${Buffer.from(rel).toString('hex')}.json`));
    const before = takeSnapshot();
    const seedRoot = path.join(root, 'missing-checkpoint-seed');
    const stageRoot = path.join(root, 'missing-checkpoint-stage');
    for (const operation of [
      cohort.stageCareDelta(args(stageRoot)),
      cohort.captureCareSeed({ ...args(seedRoot), db: fixture.dbFixture.db, stagingRoot: seedRoot })
    ]) {
      await expect(operation).rejects.toMatchObject({
        code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_CHECKPOINT_MISSING'
      });
    }
    expect(fs.existsSync(seedRoot)).toBe(false);
    expect(fs.existsSync(stageRoot)).toBe(false);
    expect(takeSnapshot()).toEqual(before);
  });

  test.each(['seed', 'enroll'])('fresh %s forwards its transaction guard through baseline retries', async kind => {
    const authorityApi = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
    const freshRoot = path.join(root, `fresh-${kind}`);
    const tid = 'fresh-acquisition';
    const dbFixture = createPilotDbFixture({ scratchRoot: path.join(freshRoot, 'db'), scale: 4, terrariumId: tid });
    const files = createPilotFileFixture({ root: path.join(freshRoot, 'files'), terrariumId: tid, careEnabled: true });
    const { authority } = authorityApi.provisionFixtureAuthority({ authorityRoot: path.join(freshRoot, 'authority') });
    const source = { dbLedger: dbFixture.ledger, fileCohort: files.cohort };
    const dbContext = mintPilotDbContext({ ledger: source.dbLedger, dbPath: dbFixture.dbPath,
      epoch: dbFixture.epoch, registry: dbFixture.registry });
    const fileContext = mintPilotFileContext({ cohort: files.cohort, roots: files.roots,
      journalRoot: files.journalRoot, incarnations: files.incarnations, registry: files.registry });
    await generateInitialCareLedger({ roots: files.roots, terrariumId: tid, residentId: files.residentActive,
      events: [careBody({ operationId: UUID(990), contextEpoch: files.registry.contexts[tid], date: '2026-10-01' })] });
    const output = path.join(freshRoot, 'new-seed-output');
    let seedRef;
    if (kind === 'enroll') {
      ({ seedRef } = await files.cohort.captureCareSeed({ db: dbFixture.db, dbContext, fileContext,
        source, stagingRoot: path.join(freshRoot, 'initial-seed') }));
    }
    const lock = path.join(files.roots.N, tid, 'enclosure_baseline.json.mutation-lock');
    let release;
    let acquired;
    const ready = new Promise(resolve => { acquired = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const holder = withFileMutationLock(lock, async () => { acquired(); await held; });
    await ready;
    const ownerPath = path.join(lock, 'owner.json');
    const owner = fs.readFileSync(ownerPath);
    const before = fs.readFileSync(path.join(files.roots.N, tid, 'care', 'resident-weights.jsonl'));
    const counters = structuredClone(files.cohort.costs.careCustody.lockEvents);
    const nativeMkdir = fs.mkdirSync;
    const attempts = [];
    let notifyAttempt;
    const retryBarrier = new Promise(resolve => { notifyAttempt = resolve; });
    const spy = jest.spyOn(fs, 'mkdirSync').mockImplementation((target, ...options) => {
      const pathStr = String(target);
      if (dbFixture.db.inTransaction) attempts.push(pathStr);
      if (pathStr === lock) setImmediate(notifyAttempt);
      return nativeMkdir(target, ...options);
    });
    const operation = kind === 'seed'
      ? files.cohort.captureCareSeed({ db: dbFixture.db, dbContext, fileContext, source, stagingRoot: output })
      : files.cohort.enrollCareSources({ authority, dbContext, fileContext, source, seedRef });
    await retryBarrier;
    dbFixture.db.exec('BEGIN IMMEDIATE');
    try {
      await expect(operation).rejects.toMatchObject({ code: 'SOURCE_TRANSACTION_ACTIVE' });
      expect(attempts).toEqual([]);
      expect(files.cohort.costs.careCustody.lockEvents).toEqual(counters);
      expect(fs.readFileSync(ownerPath)).toEqual(owner);
      expect(fs.readFileSync(path.join(files.roots.N, tid, 'care', 'resident-weights.jsonl'))).toEqual(before);
      expect(fs.existsSync(output)).toBe(false);
      expect(authority.readHead()).toBeNull();
      expect(fs.existsSync(path.join(freshRoot, 'authority', 'care-history'))).toBe(false);
    } finally {
      spy.mockRestore(); dbFixture.db.exec('ROLLBACK'); release(); await holder;
      files.cohort.close(); dbFixture.close(); authority.close();
    }
  });

  test('cold bootstrap forwards its private authority guard before retrying baseline acquisition', async () => {
    const api = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
    const cohort = fixture.source.fileCohort;
    const stageRoot = path.join(root, 'cold-guard-cut');
    const candidate = await cohort.stageCareDelta(args(stageRoot));
    const verifiedCut = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
      .verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot: stageRoot });
    await cohort.commitCareHandoff({ authority: fixture.authority, enrollment: fixture.enrollment,
      source: fixture.source, verifiedCut, stagingRoot: stageRoot, expectedHead: null });
    cohort.close();
    let release;
    let acquired;
    const ready = new Promise(resolve => { acquired = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const holder = withFileMutationLock(baseline(), async () => { acquired(); await held; });
    await ready;
    const ownerPath = path.join(baseline(), 'owner.json');
    const owner = fs.readFileSync(ownerPath);
    let rejectRetry = false;
    const original = api.assertCareAuthorityTransactionClear;
    let notifyAttempt;
    const retryBarrier = new Promise(resolve => { notifyAttempt = resolve; });
    const nativeMkdir = fs.mkdirSync;
    const mkdirSpy = jest.spyOn(fs, 'mkdirSync').mockImplementation((target, ...options) => {
      if (String(target) === baseline()) {
        rejectRetry = true;
        setImmediate(notifyAttempt);
      }
      return nativeMkdir(target, ...options);
    });
    const spy = jest.spyOn(api, 'assertCareAuthorityTransactionClear').mockImplementation(input => {
      if (rejectRetry) throw Object.assign(new Error('Injected authority transaction admission refusal'),
        { code: 'AUTHORITY_TRANSACTION_ACTIVE' });
      return original(input);
    });
    const operation = api.bootstrapCareComponent({ authorityRoot: fixture.authorityRoot,
      trustedPin: fixture.trustedPin, expectedTerrariumId: fixture.terrariumId });
    await retryBarrier;
    try {
      await expect(operation).rejects.toMatchObject({ code: 'AUTHORITY_TRANSACTION_ACTIVE' });
      expect(fs.readFileSync(ownerPath)).toEqual(owner);
      expect(fs.existsSync(path.join(fixture.fileFixture.journalRoot, '.publisher.lock'))).toBe(false);
    } finally { mkdirSpy.mockRestore(); spy.mockRestore(); release(); await holder; }
  });
});
