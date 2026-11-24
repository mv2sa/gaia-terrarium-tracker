'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSourceRetentionTestRepository } = require('../scripts/delivery/source-history-isolation');
const control = require('../scripts/delivery/source-history-control');
const { createIsolatedSourceHistoryCoordinator } = require('../scripts/delivery/source-history-coordinator');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { inspectSourceSupervisionCapacity } = require('../scripts/delivery/source-supervision-admission');
const { inspectUnboundTerminalEvidence } = require('../scripts/delivery/source-supervision-evidence');
const { recordedUnbound } = require('./helpers/source-supervision-retirement-fixture');
const { recordedHistoryOperation } = require('./helpers/source-history-native-fixture');
const { createTransitionFixture } = require('./helpers/source-push-recovery-transition-fixture');
const { NATIVE_LIMIT } = require('./helpers/source-history-capacity-pressure');

const ids = ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32), 'd'.repeat(32)];
const LIVE_AFTER_ARCHIVE = NATIVE_LIMIT - ids.length;

function expectNativeLive(cwd, live) {
  expect(inspectSourceSupervisionCapacity(cwd)).toMatchObject({ limit: NATIVE_LIMIT, live, pending: 0 });
}

function treeInventory(root) {
  const files = new Map();
  function visit(directory) {
    const stat = fs.lstatSync(directory);
    files.set(path.relative(root, directory) || '.', { dev: stat.dev, ino: stat.ino, mode: stat.mode, bytes: null });
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), entry = fs.lstatSync(file);
      files.set(path.relative(root, file), {
        dev: entry.dev, ino: entry.ino, mode: entry.mode, bytes: entry.isFile() ? fs.readFileSync(file) : null
      });
      if (entry.isDirectory()) visit(file);
    }
  }
  visit(root);
  return files;
}

function expectSameInventory(before, after) {
  expect([...after.keys()]).toEqual([...before.keys()]);
  for (const [name, value] of before) expect(after.get(name)).toEqual(value);
}

function seedJournal(journal) {
  const row = journal.begin('merge',
    { repo: 'fixture/history', head: '1'.repeat(40), tree: '2'.repeat(40), branch: 'fixture-batch',
      base: 'master', baseOid: '3'.repeat(40) }, 19, 'fixture-batch-request',
    { runId: 'batch-fixture', fingerprint: 'batch-fixture', candidateTree: '2'.repeat(40), comparisonBase: '3'.repeat(40) });
  row.finish('rejected');
  expect(row.close().lockState).toBe('released');
  return { operationId: row.operationId, record: journal.read(row.operationId) };
}

function seedPressure(common, count) {
  const root = path.join(common, 'delivery-supervision-v1');
  for (let index = 0; index < count; index++) {
    const requestId = `f${index.toString(16).padStart(31, '0')}`;
    fs.mkdirSync(path.join(root, requestId), { mode: 0o700 });
  }
  return root;
}

async function prepare({ pressure = LIVE_AFTER_ARCHIVE } = {}) {
  const repository = createSourceRetentionTestRepository();
  try {
    const { cwd, common } = repository;
    for (const requestId of ids) await recordedUnbound(cwd, requestId);
    const journal = createSourceJournal({ cwd, commonDir: common });
    const existingJournal = seedJournal(journal);
    const nativeRoot = seedPressure(common, pressure);
    const beforeNative = treeInventory(nativeRoot);
    const beforeJournal = treeInventory(path.join(common, 'delivery-source-v1'));
    const beforeRecords = new Map(ids.map(requestId => [requestId,
      treeInventory(path.join(nativeRoot, requestId))]));
    const adopter = control.createIsolatedSourceHistoryAdoption(repository);
    const { cohort } = adopter.apply(adopter.plan({ legacyRequestIds: [...ids] }));
    expect(cohort).toBeDefined();
    expectNativeLive(cwd, pressure + ids.length);
    expect(treeInventory(path.join(common, 'delivery-source-v1'))).toEqual(beforeJournal);
    const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => 100000 });
    return { repository, cwd, common, journal, existingJournal, nativeRoot, beforeNative, beforeJournal,
      beforeRecords, cohort, coordinator };
  } catch (error) {
    repository.cleanup();
    throw error;
  }
}

function applyArchive(state) {
  const plan = state.coordinator.planLegacyArchiveBatch({ cohort: state.cohort });
  return state.coordinator.apply(plan);
}

function expectOriginalRequestsAbsent(state) {
  for (const requestId of ids) expect(fs.existsSync(path.join(state.nativeRoot, requestId))).toBe(false);
}

function assertFreshStoresUnavailable(cwd) {
  const sourceRoot = path.resolve(__dirname, '..', 'scripts', 'delivery');
  const script = `const p=${JSON.stringify(sourceRoot)},checks=[` +
    `()=>require(p+'/source-journal').createSourceJournal({cwd:process.cwd()}).capacitySnapshot(),` +
    `()=>require(p+'/source-supervision-admission').inspectSourceSupervisionCapacity(process.cwd()),` +
    `()=>require(p+'/source-history-control').proposeSourceHistoryId(require(p+'/source-supervision-admission').sourceSupervisionCommon(process.cwd()),'request')];` +
    `for(const check of checks){let refused=false;try{check()}catch(_){refused=true}if(!refused)process.exit(2)}`;
  execFileSync(process.execPath, ['-e', script], { cwd, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    stdio: 'ignore', timeout: 15000 });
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
  expect(committed).toMatchObject({
    claim: { requestId: execution.requestId, operationId: execution.operationId },
    successor: { outcome: 'verified' }, reservation: null
  });
  return { execution, committed };
}

describe('isolated source-history legacy batches', () => {
  jest.setTimeout(90000);
  let state;
  afterEach(() => state?.repository.cleanup());

  test('archives and restores four genuine legacy records without altering unrelated journal history', async () => {
    state = await prepare();
    const archived = applyArchive(state);
    expect(archived).toMatchObject({ state: 'archived', count: 4 });
    const { receipt } = archived;
    expect(receipt).toBeDefined();
    expectNativeLive(state.cwd, LIVE_AFTER_ARCHIVE);
    expect(state.journal.read(state.existingJournal.operationId)).toEqual(state.existingJournal.record);
    expectSameInventory(state.beforeJournal, treeInventory(path.join(state.common, 'delivery-source-v1')));
    expectOriginalRequestsAbsent(state);

    const restore = state.coordinator.planLegacyRestoreBatch({ receipt });
    expect(state.coordinator.apply(restore)).toMatchObject({ state: 'restored', count: 4 });
    expectNativeLive(state.cwd, NATIVE_LIMIT);
    expect(state.journal.read(state.existingJournal.operationId)).toEqual(state.existingJournal.record);
    expectSameInventory(state.beforeJournal, treeInventory(path.join(state.common, 'delivery-source-v1')));
    expectSameInventory(state.beforeNative, treeInventory(state.nativeRoot));
    for (const requestId of ids) expectSameInventory(state.beforeRecords.get(requestId),
      treeInventory(path.join(state.nativeRoot, requestId)));
  });

  test('batch archive and restore preserve an unrelated committed recovery', async () => {
    state = await prepare({ pressure: LIVE_AFTER_ARCHIVE - 1 });
    const recovery = createTransitionFixture({ repository: state.repository });
    const { committed } = await commitSyntheticRecovery(recovery);
    expect(ids).not.toContain(committed.claim.requestId);
    expect(recovery.journal.capacitySnapshot()).toMatchObject({ recoveryIntents: 1, pending: 0 });
    const recoveryNativeRoot = path.join(state.nativeRoot, recovery.plan.nativeProof.requestId);
    const recoveryNativeBefore = treeInventory(recoveryNativeRoot);
    state.beforeNative = treeInventory(state.nativeRoot);
    state.beforeJournal = treeInventory(path.join(state.common, 'delivery-source-v1'));
    expectNativeLive(state.cwd, NATIVE_LIMIT);

    const archived = applyArchive(state);
    expect(archived).toMatchObject({ state: 'archived', count: 4 });
    expectNativeLive(state.cwd, LIVE_AFTER_ARCHIVE);
    expect(recovery.journal.readPushRecovery(recovery.plan.intentId)).toEqual(committed);
    expectSameInventory(state.beforeJournal, treeInventory(path.join(state.common, 'delivery-source-v1')));
    expectSameInventory(recoveryNativeBefore, treeInventory(recoveryNativeRoot));
    expectOriginalRequestsAbsent(state);

    expect(state.coordinator.apply(state.coordinator.planLegacyRestoreBatch({ receipt: archived.receipt })))
      .toMatchObject({ state: 'restored', count: 4 });
    expectNativeLive(state.cwd, NATIVE_LIMIT);
    expect(recovery.journal.readPushRecovery(recovery.plan.intentId)).toEqual(committed);
    expectSameInventory(state.beforeJournal, treeInventory(path.join(state.common, 'delivery-source-v1')));
    expectSameInventory(recoveryNativeBefore, treeInventory(recoveryNativeRoot));
    expectSameInventory(state.beforeNative, treeInventory(state.nativeRoot));
  });

  test('batch archive refuses a selected request claimed by committed recovery', async () => {
    state = await prepare({ pressure: LIVE_AFTER_ARCHIVE - 1 });
    const recovery = createTransitionFixture({ repository: state.repository });
    const { committed } = await commitSyntheticRecovery(recovery, ids[0]);
    expect(committed.claim.requestId).toBe(ids[0]);
    expect(recovery.plan.nativeProof.requestId).not.toBe(ids[0]);
    expect(recovery.journal.capacitySnapshot()).toMatchObject({ recoveryIntents: 1, pending: 0 });
    const nativeBefore = treeInventory(state.nativeRoot);
    const journalBefore = treeInventory(path.join(state.common, 'delivery-source-v1'));

    expect(() => state.coordinator.planLegacyArchiveBatch({ cohort: state.cohort })).toThrow();
    expect(state.coordinator.inspectPending()).toMatchObject({ state: 'none', count: 0 });
    expectNativeLive(state.cwd, NATIVE_LIMIT);
    expectSameInventory(nativeBefore, treeInventory(state.nativeRoot));
    expectSameInventory(journalBefore, treeInventory(path.join(state.common, 'delivery-source-v1')));
    expect(recovery.journal.readPushRecovery(recovery.plan.intentId)).toEqual(committed);
    for (const requestId of ids) expect(fs.existsSync(path.join(state.nativeRoot, requestId))).toBe(true);
  });

  test('entire restore rejects a capacity sample interrupted by real restoration', async () => {
    state = await prepare();
    const archived = applyArchive(state);
    const restorePlan = state.coordinator.planLegacyRestoreBatch({ receipt: archived.receipt });
    const root = state.nativeRoot, originalOpendir = fs.opendirSync;
    let sampled = 0, triggered = false, restoredDuringRead;
    try {
      jest.spyOn(fs, 'opendirSync').mockImplementation((directory, ...args) => {
        const reader = originalOpendir.call(fs, directory, ...args);
        if (path.resolve(String(directory)) !== root || triggered) return reader;
        triggered = true;
        // Capture an actual pre-restore listing. No assumption about the kernel's
        // enumeration order or whether a still-open directory sees later renames.
        const entries = [];
        try {
          for (let entry; (entry = reader.readSync());) entries.push(entry);
        } finally { reader.closeSync(); }
        return {
          readSync() {
            if (sampled < entries.length) return entries[sampled++];
            restoredDuringRead = state.coordinator.apply(restorePlan);
            return null;
          },
          closeSync() {}
        };
      });
      expect(() => inspectSourceSupervisionCapacity(state.cwd)).toThrow();
    } finally {
      jest.restoreAllMocks();
      fs.opendirSync = originalOpendir;
    }
    expect(sampled).toBe(268);
    expect(restoredDuringRead).toMatchObject({ state: 'restored', count: 4 });
    expect(state.coordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
    expectNativeLive(state.cwd, NATIVE_LIMIT);
    expectSameInventory(state.beforeNative, treeInventory(root));
  });

  test.each(['request', 'operation'])('restore counter claim race refuses %s claim after proof checks', async kind => {
    state = await prepare();
    const archived = applyArchive(state);
    const restorePlan = state.coordinator.planLegacyRestoreBatch({ receipt: archived.receipt });
    const root = path.join(state.common, control.SOURCE_HISTORY_ROOT);
    const pending = path.join(root, control.SOURCE_HISTORY_PENDING);
    const proposed = control.proposeSourceHistoryId(state.common, kind);
    const originalOpen = fs.openSync;
    let reachedPending = false, claimRefused = false, restoreResult;
    const journalBefore = treeInventory(path.join(state.common, 'delivery-source-v1'));
    try {
      jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
        if (!reachedPending && path.resolve(String(file)) === pending && typeof flags === 'number' &&
            (flags & fs.constants.O_CREAT) !== 0 && (flags & fs.constants.O_EXCL) !== 0) {
          reachedPending = true;
          try { claimRefused = control.consumeSourceHistoryId(state.common, kind, proposed) !== true; }
          catch (_) { claimRefused = true; }
        }
        return originalOpen.call(fs, file, flags, ...args);
      });
      restoreResult = state.coordinator.apply(restorePlan);
    } finally {
      jest.restoreAllMocks();
      fs.openSync = originalOpen;
    }
    expect(reachedPending).toBe(true);
    expect(claimRefused).toBe(true);
    expect(control.proposeSourceHistoryId(state.common, kind)).toBe(proposed);
    expect(restoreResult).toMatchObject({ state: 'restored', count: 4 });
    expect(state.coordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
    expectNativeLive(state.cwd, NATIVE_LIMIT);
    expectSameInventory(state.beforeNative, treeInventory(state.nativeRoot));
    expectSameInventory(journalBefore, treeInventory(path.join(state.common, 'delivery-source-v1')));
  });

  test('four vacancies admit the PR and merge stand-ins and leave two slots protected', async () => {
    state = await prepare();
    expect(applyArchive(state)).toMatchObject({ state: 'archived', count: 4 });
    expectNativeLive(state.cwd, LIVE_AFTER_ARCHIVE);
    expectSameInventory(state.beforeJournal, treeInventory(path.join(state.common, 'delivery-source-v1')));
    const opened = await recordedHistoryOperation(state.repository, 'pr');
    expect(opened.result).toMatchObject({ ok: true, created: true });
    expectNativeLive(state.cwd, 269);
    const merged = await recordedHistoryOperation(state.repository, 'merge');
    expect(merged.result).toMatchObject({ ok: true, merged: true });
    expectNativeLive(state.cwd, 270);
    expectOriginalRequestsAbsent(state);
    expect(state.journal.read(state.existingJournal.operationId)).toEqual(state.existingJournal.record);
  });

  test.each(['native', 'journal'])('batch preview rejects %s drift before intent or moves', async kind => {
    state = await prepare();
    const plan = state.coordinator.planLegacyArchiveBatch({ cohort: state.cohort });
    if (kind === 'native') {
      fs.writeFileSync(path.join(state.nativeRoot, ids[0], 'drift'), 'changed', { flag: 'wx', mode: 0o600 });
    } else {
      seedJournal(state.journal);
    }
    const nativeBefore = treeInventory(state.nativeRoot);
    const journalBefore = treeInventory(path.join(state.common, 'delivery-source-v1'));
    expect(() => state.coordinator.apply(plan)).toThrow();
    expect(state.coordinator.inspectPending()).toMatchObject({ state: 'none', count: 0 });
    expectSameInventory(nativeBefore, treeInventory(state.nativeRoot));
    expectSameInventory(journalBefore, treeInventory(path.join(state.common, 'delivery-source-v1')));
    expectNativeLive(state.cwd, NATIVE_LIMIT);
  });

  test('failure after first physical move leaves a partial vacancy and fresh processes fail closed', async () => {
    state = await prepare();
    const plan = state.coordinator.planLegacyArchiveBatch({ cohort: state.cohort });
    const nativeRoot = state.nativeRoot, originalFsync = fs.fsyncSync;
    let injected = false;
    try {
      jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
        if (!injected && fs.readlinkSync(`/proc/self/fd/${fd}`) === nativeRoot &&
            ids.filter(requestId => !fs.existsSync(path.join(nativeRoot, requestId))).length === 1) {
          injected = true;
          throw Object.assign(new Error('isolated first batch move sync fault'), { code: 'EIO' });
        }
        return originalFsync(fd);
      });
      expect(() => state.coordinator.apply(plan)).toThrow();
    } finally {
      jest.restoreAllMocks();
      fs.fsyncSync = originalFsync;
    }
    expect(injected).toBe(true);
    expect(ids.filter(requestId => !fs.existsSync(path.join(nativeRoot, requestId)))).toHaveLength(1);
    assertFreshStoresUnavailable(state.cwd);
    expectSameInventory(state.beforeJournal, treeInventory(path.join(state.common, 'delivery-source-v1')));
  });

  test('final checkpoint sync failure after pending removal is refused by fresh processes', async () => {
    state = await prepare();
    const plan = state.coordinator.planLegacyArchiveBatch({ cohort: state.cohort });
    const root = path.join(state.common, control.SOURCE_HISTORY_ROOT);
    const pending = path.join(root, control.SOURCE_HISTORY_PENDING);
    const checkpoint = path.join(root, 'transaction.json');
    const originalFsync = fs.fsyncSync;
    let injected = false;
    try {
      jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
        if (!injected && fs.readlinkSync(`/proc/self/fd/${fd}`) === root && !fs.existsSync(pending) &&
            JSON.parse(fs.readFileSync(checkpoint, 'utf8')).phase === 'completed') {
          injected = true;
          throw Object.assign(new Error('isolated batch completion sync fault'), { code: 'EIO' });
        }
        return originalFsync(fd);
      });
      expect(() => state.coordinator.apply(plan)).toThrow();
    } finally {
      jest.restoreAllMocks();
      fs.fsyncSync = originalFsync;
    }
    expect(injected).toBe(true);
    expect(fs.existsSync(pending)).toBe(false);
    expect(JSON.parse(fs.readFileSync(checkpoint, 'utf8'))).toMatchObject({ phase: 'completed' });
    assertFreshStoresUnavailable(state.cwd);
  });

  test.each(['request', 'operation'])('restore refuses when the %s counter advanced', async kind => {
    state = await prepare();
    const archived = applyArchive(state);
    expect(archived).toMatchObject({ state: 'archived', count: 4 });
    const { receipt } = archived;
    expectOriginalRequestsAbsent(state);
    const id = control.proposeSourceHistoryId(state.common, kind);
    expect(control.consumeSourceHistoryId(state.common, kind, id)).toBe(true);
    expect(() => state.coordinator.planLegacyRestoreBatch({ receipt })).toThrow();
    expectOriginalRequestsAbsent(state);
    expectNativeLive(state.cwd, LIVE_AFTER_ARCHIVE);
    expect(state.journal.read(state.existingJournal.operationId)).toEqual(state.existingJournal.record);
  });

  test('restore rechecks all four slots before writing an intent', async () => {
    state = await prepare();
    const { receipt } = applyArchive(state);
    const restore = state.coordinator.planLegacyRestoreBatch({ receipt });
    expectNativeLive(state.cwd, LIVE_AFTER_ARCHIVE);
    fs.mkdirSync(path.join(state.nativeRoot, 'e'.repeat(32)), { mode: 0o700 });
    const native = treeInventory(state.nativeRoot);
    const journal = treeInventory(path.join(state.common, 'delivery-source-v1'));
    expect(() => state.coordinator.planLegacyRestoreBatch({ receipt })).toThrow();
    expect(() => state.coordinator.apply(restore)).toThrow();
    expect(state.coordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
    expectNativeLive(state.cwd, 269);
    expectOriginalRequestsAbsent(state);
    expectSameInventory(native, treeInventory(state.nativeRoot));
    expectSameInventory(journal, treeInventory(path.join(state.common, 'delivery-source-v1')));
  });

  test('a changed durable archive receipt refuses before any restore move or intent', async () => {
    state = await prepare();
    const { receipt } = applyArchive(state);
    const restore = state.coordinator.planLegacyRestoreBatch({ receipt });
    const { control: active, transaction } = control.readIsolatedSourceHistoryBatchState(state.repository);
    const witness = path.join(active.root, 'batches', transaction.intentDigest, 'archive-completion.json');
    const value = JSON.parse(fs.readFileSync(witness, 'utf8'));
    fs.writeFileSync(witness, JSON.stringify({ ...value, epoch: '0'.repeat(64) }));
    expect(() => state.coordinator.planLegacyRestoreBatch({ receipt })).toThrow();
    expect(() => state.coordinator.apply(restore)).toThrow();
    expect(state.coordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
    expectNativeLive(state.cwd, LIVE_AFTER_ARCHIVE);
    expectOriginalRequestsAbsent(state);
  });

  test('same bytes on a new inode reject archive planning', async () => {
    state = await prepare();
    const requestId = ids[0], directory = path.join(state.nativeRoot, requestId);
    const leaf = path.join(directory, '1.json');
    const beforeProof = inspectUnboundTerminalEvidence(state.cwd, requestId);
    const originalStat = fs.statSync(leaf), originalBytes = fs.readFileSync(leaf);
    const replacement = `${leaf}.same-bytes-replacement`;
    fs.writeFileSync(replacement, originalBytes, { flag: 'wx', mode: originalStat.mode & 0o777 });
    fs.chmodSync(replacement, originalStat.mode & 0o777);
    fs.renameSync(replacement, leaf);
    const replacedStat = fs.statSync(leaf);
    expect(replacedStat.dev).toBe(originalStat.dev);
    expect(replacedStat.ino).not.toBe(originalStat.ino);
    expect(replacedStat.mode).toBe(originalStat.mode);
    expect(fs.readFileSync(leaf)).toEqual(originalBytes);
    expect(inspectUnboundTerminalEvidence(state.cwd, requestId)).toEqual(beforeProof);

    const nativeBefore = treeInventory(state.nativeRoot), journalBefore = treeInventory(path.join(state.common, 'delivery-source-v1'));
    expect(() => state.coordinator.planLegacyArchiveBatch({ cohort: state.cohort })).toThrow();
    expect(state.coordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
    expectSameInventory(nativeBefore, treeInventory(state.nativeRoot));
    expectSameInventory(journalBefore, treeInventory(path.join(state.common, 'delivery-source-v1')));
    expectNativeLive(state.cwd, NATIVE_LIMIT);
  });
});
