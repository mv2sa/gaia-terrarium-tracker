'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { createSourceRetentionTestRepository } = require('../scripts/delivery/source-history-isolation');
const control = require('../scripts/delivery/source-history-control');
const { SOURCE_HISTORY_ROOT, SOURCE_HISTORY_PENDING } = control;
const { createIsolatedSourceHistoryCoordinator } = require('../scripts/delivery/source-history-coordinator');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { inspectSourceSupervisionCapacity } = require('../scripts/delivery/source-supervision-admission');
const { observePushLocator } = require('../scripts/delivery/source-push-locator');
const { recordedUnbound } = require('./helpers/source-supervision-retirement-fixture');
const { recordedHistoryUnbound } = require('./helpers/source-history-native-fixture');
const { createTransitionFixture } = require('./helpers/source-push-recovery-transition-fixture');

const DAY = 24 * 60 * 60 * 1000;
const RETENTION_DAYS = 90;
const selectedIds = ['a', 'b', 'c', 'd'].map(letter => letter.repeat(32));
const laterId = 'e'.repeat(32);

function inventory(root) {
  const result = new Map();
  function visit(directory) {
    const dirStat = fs.lstatSync(directory);
    result.set(path.relative(root, directory) || '.', {
      dev: dirStat.dev, ino: dirStat.ino, mode: dirStat.mode, bytes: null
    });
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), stat = fs.lstatSync(file);
      result.set(path.relative(root, file), {
        dev: stat.dev, ino: stat.ino, mode: stat.mode, bytes: stat.isFile() ? fs.readFileSync(file) : null
      });
      if (stat.isDirectory()) visit(file);
    }
  }
  visit(root);
  return result;
}

function expectInventoryEqual(before, after) {
  expect([...after.keys()]).toEqual([...before.keys()]);
  for (const [name, value] of before) expect(after.get(name)).toEqual(value);
}

function seedSettledMerge(journal) {
  const pin = { repo: 'fixture/legacy-expiry', head: '1'.repeat(40), tree: '2'.repeat(40),
    branch: 'expiry-fixture', base: 'master', baseOid: '3'.repeat(40) };
  const row = journal.begin('merge', pin, 7, 'legacy-expiry-journal',
    { runId: 'legacy-expiry', fingerprint: 'legacy-expiry', candidateTree: pin.tree, comparisonBase: pin.baseOid });
  row.finish('rejected');
  expect(row.close().lockState).toBe('released');
  return { operationId: row.operationId, value: journal.read(row.operationId) };
}

function createLocator(repository, requestId) {
  const { common } = repository, { dev, ino } = fs.statSync(common);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-expiry-locator-'));
  const file = path.join(directory, 'pre-epoch-observer.json');
  const bytes = JSON.stringify({ version: 1, kind: 'push', requestId,
    scope: crypto.createHash('sha256').update(JSON.stringify({ common, dev, ino })).digest('hex'),
    requestIdentity: 'a'.repeat(64), evidenceId: 'b'.repeat(64) });
  try { fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 }); }
  catch (error) { fs.rmSync(directory, { recursive: true }); throw error; }
  return { file, bytes, cleanup() { fs.rmSync(directory, { recursive: true }); } };
}

async function prepare({ retentionDays = RETENTION_DAYS, beforeArchiveApply } = {}) {
  const repository = createSourceRetentionTestRepository();
  let locator;
  try {
    const { cwd, common } = repository;
    for (const requestId of [...selectedIds, laterId]) await recordedUnbound(cwd, requestId);
    const journal = createSourceJournal({ cwd, commonDir: common });
    const unrelatedJournal = seedSettledMerge(journal);
    locator = createLocator(repository, selectedIds[0]);
    const adoption = control.createIsolatedSourceHistoryAdoption(repository, { retentionDays });
    const { cohort } = adoption.apply(adoption.plan({ legacyRequestIds: [...selectedIds] }));
    expect(cohort).toBeDefined();
    let now = Date.now() - 7 * DAY;
    const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => now });
    const archivePlan = coordinator.planLegacyArchiveBatch({ cohort });
    now = Date.now();
    const restoreArchiveHook = beforeArchiveApply?.({
      common, archivePlan, coordinator, getClock: () => now, setClock: value => { now = value; }
    });
    let archived;
    try { archived = coordinator.apply(archivePlan); }
    finally { restoreArchiveHook?.(); }
    expect(archived).toMatchObject({ state: 'archived', count: 4 });
    expect(archived.batchIntentDigest).toMatch(/^[a-f0-9]{64}$/);
    return { repository, cwd, common, journal, unrelatedJournal, locator, cohort, coordinator,
      archived, retentionDays, get now() { return now; }, set now(value) { now = value; }, cleanup() {
        try { locator.cleanup(); } finally { repository.cleanup(); }
      } };
  } catch (error) {
    try { locator?.cleanup(); } finally { repository.cleanup(); }
    throw error;
  }
}

async function commitSyntheticRecovery(value, requestId) {
  const execution = { ...value.execution(), operationId: control.proposeSourceHistoryId(value.common, 'operation') };
  if (requestId !== undefined) execution.requestId = requestId;
  const handle = await value.journal.beginPushRecovery({
    plan: value.boundPlan, approval: value.boundApproval, execution,
    authorize: value.authorizationFor(execution), verifyCurrent: value.verifyCurrent,
    verifyTransferred: value.verifyTransferred, signal: new AbortController().signal
  });
  await handle.intent({});
  handle.response({});
  handle.verification({});
  handle.finish('verified');
  expect(handle.close()).toEqual({ released: true });
  const committed = value.journal.readPushRecovery(value.plan.intentId);
  expect(committed).toMatchObject({ claim: { requestId: execution.requestId }, successor: { outcome: 'verified' }, reservation: null });
  return committed;
}

function findArchiveDirectory(root, requestId) {
  const records = path.join(root, 'records');
  function visit(directory) {
    for (const name of fs.readdirSync(directory).sort()) {
      const candidate = path.join(directory, name), stat = fs.lstatSync(candidate);
      if (!stat.isDirectory()) continue;
      const manifest = path.join(candidate, 'manifest.json');
      if (fs.existsSync(manifest)) {
        try {
          if (JSON.parse(fs.readFileSync(manifest, 'utf8')).requestId === requestId) return candidate;
        } catch (_) { /* Continue looking; the target is identified by its validated request ID. */ }
      }
      const nested = visit(candidate);
      if (nested) return nested;
    }
    return null;
  }
  return visit(records);
}

describe('legacy source-history batch expiry', () => {
  jest.setTimeout(90000);
  let state;
  afterEach(() => { const current = state; state = undefined; current?.cleanup(); });

  test('retention starts after successful batch moves and expires exactly at its deadline', async () => {
    state = await prepare();
    const { batchIntentDigest } = state.archived;
    const pending = path.join(state.common, SOURCE_HISTORY_ROOT, SOURCE_HISTORY_PENDING);
    const controlRoot = path.join(state.common, SOURCE_HISTORY_ROOT);
    const archiveTime = state.now;
    const beforeControl = inventory(controlRoot);
    const requestProposal = control.proposeSourceHistoryId(state.common, 'request');
    const operationProposal = control.proposeSourceHistoryId(state.common, 'operation');
    const boundary = archiveTime + RETENTION_DAYS * DAY;

    const initial = state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest });
    expect(initial).toMatchObject({ state: 'retained', expiresAtMs: boundary, readOnly: true, authority: false });
    expectInventoryEqual(beforeControl, inventory(controlRoot));
    state.now = boundary - 1;
    expect(state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest }))
      .toMatchObject({ state: 'retained', expiresAtMs: boundary, readOnly: true, authority: false });
    expect(() => state.coordinator.planLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest })).toThrow();
    expect(fs.existsSync(pending)).toBe(false);
    expectInventoryEqual(beforeControl, inventory(controlRoot));
    state.now = boundary;
    expect(state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest }))
      .toMatchObject({ state: 'due', expiresAtMs: boundary, readOnly: true, authority: false });
    const plan = state.coordinator.planLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest });
    expect(fs.existsSync(pending)).toBe(false);
    expectInventoryEqual(beforeControl, inventory(controlRoot));

    const beforeNative = inventory(path.join(state.common, 'delivery-supervision-v1'));
    const beforeJournal = inventory(path.join(state.common, 'delivery-source-v1'));
    const beforeCapacity = inspectSourceSupervisionCapacity(state.cwd);
    const beforeMetadata = control.assertSourceHistoryIdle(state.common);
    const observer = observePushLocator({ cwd: state.cwd, file: state.locator.file });
    expect(observer).toMatchObject({ readOnly: true, authority: false,
      resume: { requestId: selectedIds[0], operationId: null, state: 'unknown' } });
    expect(observer.resume.requestId).not.toBe(requestProposal);
    expect(control.proposeSourceHistoryId(state.common, 'request')).toBe(requestProposal);
    expect(control.proposeSourceHistoryId(state.common, 'operation')).toBe(operationProposal);

    expect(state.coordinator.apply(plan)).toEqual({ state: 'expired' });
    expect(state.coordinator.readArchive(selectedIds[0])).toBeNull();
    expect(state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest }).state).toBe('unknown');
    expect(() => state.coordinator.planLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest })).toThrow();
    expect(() => state.coordinator.apply(plan)).toThrow();
    expect(inspectSourceSupervisionCapacity(state.cwd)).toEqual(beforeCapacity);
    expect(control.assertSourceHistoryIdle(state.common)).toEqual(beforeMetadata);
    expect(control.proposeSourceHistoryId(state.common, 'request')).toBe(requestProposal);
    expect(control.proposeSourceHistoryId(state.common, 'operation')).toBe(operationProposal);
    expect(observePushLocator({ cwd: state.cwd, file: state.locator.file }))
      .toMatchObject({ readOnly: true, authority: false,
        resume: { requestId: selectedIds[0], operationId: null, state: 'unknown' } });
    expect(state.locator.bytes).toBe(fs.readFileSync(state.locator.file, 'utf8'));
    expectInventoryEqual(beforeNative, inventory(path.join(state.common, 'delivery-supervision-v1')));
    expectInventoryEqual(beforeJournal, inventory(path.join(state.common, 'delivery-source-v1')));
    expect(fs.existsSync(pending)).toBe(false);
  });

  test('a later completed history transaction does not erase an earlier batch expiry witness', async () => {
    state = await prepare();
    const { batchIntentDigest } = state.archived;
    const archiveCheckpoint = control.readIsolatedSourceHistoryBatchState(state.repository).transaction;
    const later = await recordedHistoryUnbound(state.repository);
    state.now++;
    expect(state.coordinator.apply(state.coordinator.planArchive({ requestId: later.requestId })))
      .toEqual({ state: 'archived' });
    const laterCheckpoint = control.readIsolatedSourceHistoryBatchState(state.repository).transaction;
    expect(laterCheckpoint).toMatchObject({ phase: 'completed', action: 'archive', requestId: later.requestId });
    expect(laterCheckpoint.intentDigest).not.toBe(archiveCheckpoint.intentDigest);

    const request = { requestId: selectedIds[0], batchIntentDigest };
    const retained = state.coordinator.inspectLegacyExpiry(request);
    expect(retained).toMatchObject({ state: 'retained', readOnly: true, authority: false });
    state.now = retained.expiresAtMs;
    const laterArchive = state.coordinator.readArchive(later.requestId);
    expect(laterArchive).not.toBeNull();
    expect(state.coordinator.apply(state.coordinator.planLegacyExpiry(request))).toEqual({ state: 'expired' });
    expect(state.coordinator.readArchive(later.requestId)).toEqual(laterArchive);
  });

  test('forged archive commit time cannot shorten retention after a later transaction checkpoint', async () => {
    let checkpointRenamed = false, checkpointSynced = false, allMembersMoved = false;
    state = await prepare({ beforeArchiveApply({ common, getClock, setClock }) {
      const root = path.join(common, SOURCE_HISTORY_ROOT);
      const transaction = path.join(root, 'transaction.json');
      const nativeRoot = path.join(common, 'delivery-supervision-v1');
      const rename = fs.renameSync;
      const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation((from, to, ...args) => {
        if (!checkpointRenamed && path.resolve(String(to)) === transaction) {
          let candidate;
          try { candidate = JSON.parse(fs.readFileSync(from, 'utf8')); } catch (_) { candidate = null; }
          if (candidate?.phase === 'completed' && candidate.action === 'archive-batch') {
            allMembersMoved = selectedIds.every(requestId => !fs.existsSync(path.join(nativeRoot, requestId)));
            setClock(getClock() + 60000);
            checkpointRenamed = true;
          }
        }
        return rename.call(fs, from, to, ...args);
      });
      const sync = fs.fsyncSync;
      const syncSpy = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
        const result = sync(fd);
        if (checkpointRenamed && !checkpointSynced && fs.readlinkSync(`/proc/self/fd/${fd}`) === root) {
          setClock(getClock() + 120000);
          checkpointSynced = true;
        }
        return result;
      });
      return () => { syncSpy.mockRestore(); renameSpy.mockRestore(); };
    } });
    expect(checkpointRenamed && checkpointSynced && allMembersMoved).toBe(true);
    const { batchIntentDigest } = state.archived;
    const request = { requestId: selectedIds[0], batchIntentDigest };
    const committedPath = path.join(state.common, SOURCE_HISTORY_ROOT, 'batches', batchIntentDigest,
      'archive-committed.json');
    const completionPath = path.join(state.common, SOURCE_HISTORY_ROOT, 'batches', batchIntentDigest,
      'archive-completion.json');
    const committedBefore = JSON.parse(fs.readFileSync(committedPath, 'utf8'));
    const completion = JSON.parse(fs.readFileSync(completionPath, 'utf8'));
    const genuineExpiry = committedBefore.committedAtMs + RETENTION_DAYS * DAY;
    expect(committedBefore.committedAtMs).toBeGreaterThan(completion.adoptedAtMs);
    const earlierValidTime = genuineExpiry - DAY;
    state.now = earlierValidTime;
    expect(state.coordinator.inspectLegacyExpiry(request))
      .toMatchObject({ state: 'retained', expiresAtMs: genuineExpiry, readOnly: true, authority: false });

    const batchCheckpoint = control.readIsolatedSourceHistoryBatchState(state.repository).transaction;
    const later = await recordedHistoryUnbound(state.repository);
    state.now++;
    expect(state.coordinator.apply(state.coordinator.planArchive({ requestId: later.requestId })))
      .toEqual({ state: 'archived' });
    const laterCheckpoint = control.readIsolatedSourceHistoryBatchState(state.repository).transaction;
    expect(laterCheckpoint).toMatchObject({ phase: 'completed', action: 'archive', requestId: later.requestId });
    expect(laterCheckpoint.intentDigest).not.toBe(batchCheckpoint.intentDigest);
    expect(state.coordinator.readArchive(selectedIds[0])).not.toBeNull();

    const forgedCommittedAt = completion.adoptedAtMs;
    expect(Number.isSafeInteger(forgedCommittedAt)).toBe(true);
    expect(forgedCommittedAt).toBeGreaterThanOrEqual(0);
    expect(forgedCommittedAt).toBeLessThan(committedBefore.committedAtMs);
    const forgedExpiry = forgedCommittedAt + RETENTION_DAYS * DAY;
    expect(forgedExpiry).toBeLessThan(genuineExpiry);
    const committedAfter = { ...committedBefore, committedAtMs: forgedCommittedAt };
    expect({ ...committedAfter, committedAtMs: committedBefore.committedAtMs }).toEqual(committedBefore);
    fs.writeFileSync(committedPath, JSON.stringify(committedAfter), { mode: 0o600 });
    state.now = forgedExpiry;

    const archiveInventory = inventory(path.join(state.common, SOURCE_HISTORY_ROOT, 'records'));
    const controlInventory = inventory(path.join(state.common, SOURCE_HISTORY_ROOT));
    const freshCoordinator = createIsolatedSourceHistoryCoordinator(state.repository, { clock: () => state.now });
    expect(freshCoordinator.inspectLegacyExpiry(request))
      .toMatchObject({ state: 'unknown', expiresAtMs: null, readOnly: true, authority: false });
    expect(() => freshCoordinator.planLegacyExpiry(request)).toThrow();
    expect(freshCoordinator.readArchive(selectedIds[0])).not.toBeNull();
    expect(freshCoordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
    expect(fs.existsSync(path.join(state.common, SOURCE_HISTORY_ROOT, SOURCE_HISTORY_PENDING))).toBe(false);
    expectInventoryEqual(archiveInventory, inventory(path.join(state.common, SOURCE_HISTORY_ROOT, 'records')));
    expectInventoryEqual(controlInventory, inventory(path.join(state.common, SOURCE_HISTORY_ROOT)));
  });

  test.each(['missing', 'wrong', 'tampered'])('%s archive-committed witness is not expiry eligibility', async fault => {
    state = await prepare();
    const { batchIntentDigest } = state.archived;
    const marker = path.join(state.common, SOURCE_HISTORY_ROOT, 'batches', batchIntentDigest, 'archive-committed.json');
    expect(fs.existsSync(marker)).toBe(true);
    let requestedDigest = batchIntentDigest;
    if (fault === 'missing') fs.unlinkSync(marker);
    else if (fault === 'wrong') requestedDigest = 'f'.repeat(64);
    else fs.writeFileSync(marker, '{}', { mode: 0o600 });
    const root = path.dirname(path.dirname(marker));
    const before = inventory(root);
    const inspect = state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest: requestedDigest });
    expect(inspect).toMatchObject({ state: 'unknown', readOnly: true, authority: false });
    expect(() => state.coordinator.planLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest: requestedDigest })).toThrow();
    expectInventoryEqual(before, inventory(root));
    expect(fs.existsSync(path.join(state.common, SOURCE_HISTORY_ROOT, SOURCE_HISTORY_PENDING))).toBe(false);
  });

  test('a committed recovery claim appearing after an expiry plan pins the batch without writes', async () => {
    state = await prepare();
    const { batchIntentDigest } = state.archived;
    const expiryAt = state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest }).expiresAtMs;
    state.now = expiryAt;
    expect(state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest }).state).toBe('due');
    const plan = state.coordinator.planLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest });
    const recovery = createTransitionFixture({ repository: state.repository });
    const committed = await commitSyntheticRecovery(recovery, selectedIds[0]);
    expect(committed.claim.requestId).toBe(selectedIds[0]);
    expect(recovery.plan.nativeProof.requestId).not.toBe(selectedIds[0]);
    expect(state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest }))
      .toMatchObject({ state: 'due-but-pinned', readOnly: true, authority: false });
    const beforeControl = inventory(path.join(state.common, SOURCE_HISTORY_ROOT));
    const beforeNative = inventory(path.join(state.common, 'delivery-supervision-v1'));
    const beforeJournal = inventory(path.join(state.common, 'delivery-source-v1'));
    expect(() => state.coordinator.apply(plan)).toThrow();
    expect(state.coordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
    expect(state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest }).state).toBe('due-but-pinned');
    expect(recovery.journal.readPushRecovery(recovery.plan.intentId)).toEqual(committed);
    expectInventoryEqual(beforeControl, inventory(path.join(state.common, SOURCE_HISTORY_ROOT)));
    expectInventoryEqual(beforeNative, inventory(path.join(state.common, 'delivery-supervision-v1')));
    expectInventoryEqual(beforeJournal, inventory(path.join(state.common, 'delivery-source-v1')));
    expect(fs.existsSync(path.join(state.common, SOURCE_HISTORY_ROOT, SOURCE_HISTORY_PENDING))).toBe(false);
  });

  test('unrelated committed recovery survives explicit batch expiry', async () => {
    state = await prepare();
    const { batchIntentDigest } = state.archived;
    const recovery = createTransitionFixture({ repository: state.repository });
    const committed = await commitSyntheticRecovery(recovery);
    expect(selectedIds).not.toContain(committed.claim.requestId);
    const recoveryNativeRoot = path.join(state.common, 'delivery-supervision-v1', recovery.plan.nativeProof.requestId);
    const recoveryNative = inventory(recoveryNativeRoot);
    state.now = state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest }).expiresAtMs;
    expect(state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest }))
      .toMatchObject({ state: 'due', readOnly: true, authority: false });
    const plan = state.coordinator.planLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest });
    const journalBefore = inventory(path.join(state.common, 'delivery-source-v1'));
    const capacityBefore = inspectSourceSupervisionCapacity(state.cwd);
    const metadataBefore = control.assertSourceHistoryIdle(state.common);
    const beforeLaterRecord = inventory(path.join(state.common, 'delivery-supervision-v1', laterId));
    expect(state.coordinator.apply(plan)).toEqual({ state: 'expired' });
    expect(state.coordinator.readArchive(selectedIds[0])).toBeNull();
    expect(fs.existsSync(path.join(state.common, 'delivery-supervision-v1', laterId))).toBe(true);
    expectInventoryEqual(beforeLaterRecord, inventory(path.join(state.common, 'delivery-supervision-v1', laterId)));
    expect(recovery.journal.readPushRecovery(recovery.plan.intentId)).toEqual(committed);
    expectInventoryEqual(journalBefore, inventory(path.join(state.common, 'delivery-source-v1')));
    expectInventoryEqual(recoveryNative, inventory(recoveryNativeRoot));
    expect(inspectSourceSupervisionCapacity(state.cwd)).toEqual(capacityBefore);
    expect(control.assertSourceHistoryIdle(state.common)).toEqual(metadataBefore);
    expect(() => state.coordinator.apply(plan)).toThrow();
  });

  test('expires all four batch siblings sequentially with independent explicit eligibility', async () => {
    state = await prepare();
    const { batchIntentDigest } = state.archived;
    const initial = state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest });
    state.now = initial.expiresAtMs;
    const nativeRoot = path.join(state.common, 'delivery-supervision-v1');
    const journalRoot = path.join(state.common, 'delivery-source-v1');
    const nativeBefore = inventory(nativeRoot);
    const journalBefore = inventory(journalRoot);
    const capacityBefore = inspectSourceSupervisionCapacity(state.cwd);
    const metadataBefore = control.assertSourceHistoryIdle(state.common);
    const requestProposal = control.proposeSourceHistoryId(state.common, 'request');
    const operationProposal = control.proposeSourceHistoryId(state.common, 'operation');
    let firstPlan;

    for (const requestId of selectedIds) {
      expect(state.coordinator.inspectLegacyExpiry({ requestId, batchIntentDigest }))
        .toMatchObject({ state: 'due', expiresAtMs: initial.expiresAtMs, readOnly: true, authority: false });
      const beforePlan = inventory(path.join(state.common, SOURCE_HISTORY_ROOT));
      const plan = state.coordinator.planLegacyExpiry({ requestId, batchIntentDigest });
      firstPlan ||= plan;
      expectInventoryEqual(beforePlan, inventory(path.join(state.common, SOURCE_HISTORY_ROOT)));
      expect(fs.existsSync(path.join(state.common, SOURCE_HISTORY_ROOT, SOURCE_HISTORY_PENDING))).toBe(false);
      expect(state.coordinator.apply(plan)).toEqual({ state: 'expired' });
      expect(state.coordinator.readArchive(requestId)).toBeNull();
      expect(state.coordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
      expect(inspectSourceSupervisionCapacity(state.cwd)).toEqual(capacityBefore);
      expect(control.assertSourceHistoryIdle(state.common)).toEqual(metadataBefore);
      expect(control.proposeSourceHistoryId(state.common, 'request')).toBe(requestProposal);
      expect(control.proposeSourceHistoryId(state.common, 'operation')).toBe(operationProposal);
      expectInventoryEqual(nativeBefore, inventory(nativeRoot));
      expectInventoryEqual(journalBefore, inventory(journalRoot));
      expect(observePushLocator({ cwd: state.cwd, file: state.locator.file }))
        .toMatchObject({ readOnly: true, authority: false, resume: { requestId: selectedIds[0] } });
      expect(observePushLocator({ cwd: state.cwd, file: state.locator.file }).resume.requestId)
        .not.toBe(requestProposal);
    }
    expect(() => state.coordinator.apply(firstPlan)).toThrow();
    expect(selectedIds.every(requestId => state.coordinator.readArchive(requestId) === null)).toBe(true);
  });

  test('expiry begins at the completed archive checkpoint, after the final native move', async () => {
    let checkpointRenamed = false, checkpointSynced = false, allMembersMoved = false, checkpointTime;
    state = await prepare({ beforeArchiveApply({ common, getClock, setClock }) {
      const root = path.join(common, SOURCE_HISTORY_ROOT);
      const transaction = path.join(root, 'transaction.json');
      const nativeRoot = path.join(common, 'delivery-supervision-v1');
      const rename = fs.renameSync;
      const spy = jest.spyOn(fs, 'renameSync').mockImplementation((from, to, ...args) => {
        if (!checkpointRenamed && path.resolve(String(to)) === transaction) {
          let candidate;
          try { candidate = JSON.parse(fs.readFileSync(from, 'utf8')); } catch (_) { candidate = null; }
          if (candidate?.phase === 'completed' && candidate.action === 'archive-batch') {
            allMembersMoved = selectedIds.every(requestId => !fs.existsSync(path.join(nativeRoot, requestId)));
            setClock(getClock() + 60000);
            checkpointRenamed = true;
          }
        }
        return rename.call(fs, from, to, ...args);
      });
      const sync = fs.fsyncSync;
      const syncSpy = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
        const result = sync(fd);
        if (checkpointRenamed && !checkpointSynced && fs.readlinkSync(`/proc/self/fd/${fd}`) === root) {
          checkpointTime = getClock() + 120000;
          setClock(checkpointTime);
          checkpointSynced = true;
        }
        return result;
      });
      return () => { syncSpy.mockRestore(); spy.mockRestore(); };
    } });
    expect(checkpointRenamed && checkpointSynced).toBe(true);
    expect(allMembersMoved).toBe(true);
    const status = state.coordinator.inspectLegacyExpiry({
      requestId: selectedIds[0], batchIntentDigest: state.archived.batchIntentDigest
    });
    expect(status).toMatchObject({
      state: 'retained', expiresAtMs: checkpointTime + RETENTION_DAYS * DAY, readOnly: true, authority: false
    });
  });

  test('expiry persists the due timestamp chosen before the pending write despite clock rollback', async () => {
    state = await prepare();
    const { batchIntentDigest } = state.archived, requestId = selectedIds[0];
    const request = { requestId, batchIntentDigest };
    const expiresAtMs = state.coordinator.inspectLegacyExpiry(request).expiresAtMs;
    state.now = expiresAtMs;
    const plan = state.coordinator.planLegacyExpiry(request);
    const pending = path.join(state.common, SOURCE_HISTORY_ROOT, SOURCE_HISTORY_PENDING);
    const committed = path.join(state.common, SOURCE_HISTORY_ROOT, 'batches', batchIntentDigest,
      `legacy-expiry-${requestId}-committed.json`);
    const open = fs.openSync;
    const rollbackAt = expiresAtMs - 1;
    let reachedPending = false;
    const spy = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
      if (!reachedPending && path.resolve(String(file)) === pending && typeof flags === 'number' &&
          (flags & fs.constants.O_CREAT) !== 0 && (flags & fs.constants.O_EXCL) !== 0) {
        reachedPending = true;
        state.now = rollbackAt;
      }
      return open.call(fs, file, flags, ...args);
    });
    let result;
    try { result = state.coordinator.apply(plan); }
    finally { spy.mockRestore(); fs.openSync = open; }
    expect(reachedPending).toBe(true);
    expect(result).toEqual({ state: 'expired' });
    expect(fs.existsSync(pending)).toBe(false);
    const receipt = JSON.parse(fs.readFileSync(committed, 'utf8'));
    expect(receipt.expiredAtMs).toBe(expiresAtMs);
    expect(state.coordinator.readArchive(requestId)).toBeNull();
  });

  test('a validly rehashed sibling checkpoint with a substituted intent digest is rejected', async () => {
    state = await prepare();
    const { batchIntentDigest } = state.archived, firstId = selectedIds[0], siblingId = selectedIds[1];
    const first = { requestId: firstId, batchIntentDigest };
    const sibling = { requestId: siblingId, batchIntentDigest };
    state.now = state.coordinator.inspectLegacyExpiry(first).expiresAtMs;
    expect(state.coordinator.apply(state.coordinator.planLegacyExpiry(first))).toEqual({ state: 'expired' });
    expect(state.coordinator.inspectLegacyExpiry(sibling).state).toBe('due');
    const plan = state.coordinator.planLegacyExpiry(sibling);
    const root = path.join(state.common, SOURCE_HISTORY_ROOT);
    const committedPath = path.join(root, 'batches', batchIntentDigest, `legacy-expiry-${firstId}-committed.json`);
    const committed = JSON.parse(fs.readFileSync(committedPath, 'utf8'));
    const originalIntentDigest = committed.checkpoint.intentDigest;
    committed.checkpoint.intentDigest = originalIntentDigest === 'f'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64);
    expect(committed.checkpoint.intentDigest).toMatch(/^[a-f0-9]{64}$/);
    committed.checkpointDigest = crypto.createHash('sha256').update(JSON.stringify(committed.checkpoint)).digest('hex');
    fs.writeFileSync(committedPath, JSON.stringify(committed), { mode: 0o600 });
    const beforeHistory = inventory(root);
    const beforeNative = inventory(path.join(state.common, 'delivery-supervision-v1'));
    const beforeJournal = inventory(path.join(state.common, 'delivery-source-v1'));

    expect(state.coordinator.inspectLegacyExpiry(sibling)).toMatchObject({ state: 'unknown', readOnly: true, authority: false });
    expect(() => state.coordinator.planLegacyExpiry(sibling)).toThrow();
    expect(() => state.coordinator.apply(plan)).toThrow();
    expect(state.coordinator.readArchive(siblingId)).not.toBeNull();
    expect(state.coordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
    expectInventoryEqual(beforeHistory, inventory(root));
    expectInventoryEqual(beforeNative, inventory(path.join(state.common, 'delivery-supervision-v1')));
    expectInventoryEqual(beforeJournal, inventory(path.join(state.common, 'delivery-source-v1')));
  });

  test('supports a nondefault two-day expiry and rejects invalid retention before publication', async () => {
    state = await prepare({ retentionDays: 2 });
    const { batchIntentDigest } = state.archived;
    const status = state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest });
    expect(status).toMatchObject({ state: 'retained', expiresAtMs: state.now + 2 * DAY, readOnly: true, authority: false });
    state.now = status.expiresAtMs - 1;
    expect(state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest }).state).toBe('retained');
    state.now++;
    expect(state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest }).state).toBe('due');

    const repository = createSourceRetentionTestRepository();
    try {
      await recordedUnbound(repository.cwd, 'f'.repeat(32));
      const journal = createSourceJournal({ cwd: repository.cwd, commonDir: repository.common });
      seedSettledMerge(journal);
      const nativeRoot = path.join(repository.common, 'delivery-supervision-v1');
      const journalRoot = path.join(repository.common, 'delivery-source-v1');
      const nativeBefore = inventory(nativeRoot), journalBefore = inventory(journalRoot);
      expect(() => control.createIsolatedSourceHistoryAdoption(repository, { retentionDays: 0 })).toThrow();
      expect(fs.existsSync(path.join(repository.common, SOURCE_HISTORY_ROOT))).toBe(false);
      expect(fs.existsSync(path.join(repository.common, `${SOURCE_HISTORY_ROOT}-adoption.json`))).toBe(false);
      expectInventoryEqual(nativeBefore, inventory(nativeRoot));
      expectInventoryEqual(journalBefore, inventory(journalRoot));
    } finally { repository.cleanup(); }
  });

  test('missing sibling archive refuses the next explicit expiry before intent', async () => {
    state = await prepare();
    const { batchIntentDigest } = state.archived;
    const deadline = state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest }).expiresAtMs;
    state.now = deadline;
    const first = state.coordinator.planLegacyExpiry({ requestId: selectedIds[0], batchIntentDigest });
    expect(state.coordinator.apply(first)).toEqual({ state: 'expired' });

    expect(state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[1], batchIntentDigest }))
      .toMatchObject({ state: 'due', readOnly: true, authority: false });
    const missingSibling = findArchiveDirectory(path.join(state.common, SOURCE_HISTORY_ROOT), selectedIds[2]);
    expect(missingSibling).not.toBeNull();
    fs.rmSync(missingSibling, { recursive: true });
    const historyRoot = path.join(state.common, SOURCE_HISTORY_ROOT);
    const beforeHistory = inventory(historyRoot);
    const beforeNative = inventory(path.join(state.common, 'delivery-supervision-v1'));
    const beforeJournal = inventory(path.join(state.common, 'delivery-source-v1'));

    expect(state.coordinator.inspectLegacyExpiry({ requestId: selectedIds[1], batchIntentDigest }))
      .toMatchObject({ state: 'unknown', readOnly: true, authority: false });
    expect(() => state.coordinator.planLegacyExpiry({ requestId: selectedIds[1], batchIntentDigest })).toThrow();
    expect(state.coordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
    expectInventoryEqual(beforeHistory, inventory(historyRoot));
    expectInventoryEqual(beforeNative, inventory(path.join(state.common, 'delivery-supervision-v1')));
    expectInventoryEqual(beforeJournal, inventory(path.join(state.common, 'delivery-source-v1')));
    expect(fs.existsSync(path.join(historyRoot, SOURCE_HISTORY_PENDING))).toBe(false);
  });

  test('a corrupted completed sibling receipt refuses a still-present member', async () => {
    state = await prepare();
    const { batchIntentDigest } = state.archived;
    const first = { requestId: selectedIds[0], batchIntentDigest };
    const next = { requestId: selectedIds[1], batchIntentDigest };
    state.now = state.coordinator.inspectLegacyExpiry(first).expiresAtMs;
    expect(state.coordinator.apply(state.coordinator.planLegacyExpiry(first))).toEqual({ state: 'expired' });
    expect(state.coordinator.inspectLegacyExpiry(next).state).toBe('due');
    const plan = state.coordinator.planLegacyExpiry(next);
    const root = path.join(state.common, SOURCE_HISTORY_ROOT);
    const file = path.join(root, 'batches', batchIntentDigest, `legacy-expiry-${first.requestId}-committed.json`);
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...receipt, checkpointDigest: '0'.repeat(64) }));
    const before = inventory(root);
    expect(state.coordinator.inspectLegacyExpiry(next)).toMatchObject({ state: 'unknown', authority: false });
    expect(() => state.coordinator.planLegacyExpiry(next)).toThrow();
    expect(() => state.coordinator.apply(plan)).toThrow();
    expect(state.coordinator.readArchive(next.requestId)).not.toBeNull();
    expect(state.coordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
    expectInventoryEqual(before, inventory(root));
  });

  test('a failed commit-witness sync leaves the completion fence visible to a fresh process', async () => {
    state = await prepare();
    const { batchIntentDigest } = state.archived, requestId = selectedIds[0];
    const request = { requestId, batchIntentDigest };
    state.now = state.coordinator.inspectLegacyExpiry(request).expiresAtMs;
    const plan = state.coordinator.planLegacyExpiry(request);
    const root = path.join(state.common, SOURCE_HISTORY_ROOT);
    const file = path.join(root, 'batches', batchIntentDigest, `legacy-expiry-${requestId}-committed.json`);
    const realFsync = fs.fsyncSync;
    let reached = false;
    const injected = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (!reached && fs.readlinkSync(`/proc/self/fd/${fd}`) === file) {
        reached = true;
        throw Object.assign(new Error('fixture expiry commit-witness sync failed'), { code: 'EIO' });
      }
      return realFsync(fd);
    });
    try { expect(() => state.coordinator.apply(plan)).toThrow(); }
    finally { injected.mockRestore(); }
    expect(reached).toBe(true);
    expect(fs.existsSync(path.join(root, 'completion-fence.json'))).toBe(true);
    const sourceRoot = path.resolve(__dirname, '..', 'scripts', 'delivery');
    const script = `const p=${JSON.stringify(sourceRoot)};for(const check of [` +
      `()=>require(p+'/source-supervision-admission').inspectSourceSupervisionCapacity(process.cwd()),` +
      `()=>require(p+'/source-journal').createSourceJournal({cwd:process.cwd()}).capacitySnapshot()])` +
      `{let refused=false;try{check()}catch(_){refused=true}if(!refused)process.exit(2)}`;
    execFileSync(process.execPath, ['-e', script], { cwd: state.cwd, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      stdio: 'ignore', timeout: 15000 });
  });
});
