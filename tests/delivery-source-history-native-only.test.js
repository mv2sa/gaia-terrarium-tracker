'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createSourceRetentionTestRepository } = require('../scripts/delivery/source-history-isolation');
const { initializeSourceHistoryControl, proposeSourceHistoryId } = require('../scripts/delivery/source-history-control');
const { createIsolatedSourceHistoryCoordinator } = require('../scripts/delivery/source-history-coordinator');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { recordedHistoryUnbound } = require('./helpers/source-history-native-fixture');
const { inspectSourceSupervisionCapacity } = require('../scripts/delivery/source-supervision-admission');
const { inspectUnboundTerminalEvidence } = require('../scripts/delivery/source-supervision-evidence');
const { observePushLocator } = require('../scripts/delivery/source-push-locator');
const { createTransitionFixture } = require('./helpers/source-push-recovery-transition-fixture');

function digestTree(root) {
  const hash = crypto.createHash('sha256');
  function visit(directory) {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), stat = fs.lstatSync(file);
      hash.update(path.relative(root, file));
      if (stat.isDirectory()) visit(file);
      else if (stat.isFile()) hash.update(fs.readFileSync(file));
      else hash.update(`${stat.mode}:${stat.ino}`);
    }
  }
  visit(root);
  return hash.digest('hex');
}

function nativeSnapshot(directory) {
  const stat = fs.statSync(directory);
  const files = fs.readdirSync(directory).sort().map(name => {
    const file = path.join(directory, name), value = fs.statSync(file);
    return { name, dev: value.dev, ino: value.ino, bytes: fs.readFileSync(file) };
  });
  return { dev: stat.dev, ino: stat.ino, files };
}

function retainUnknownPush(journal) {
  const operation = journal.begin('push', {
    repo: 'fixture/history', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'fixture',
    base: 'main', baseOid: 'c'.repeat(40)
  }, null, 'd'.repeat(32), {
    runId: 'native-only-regression', fingerprint: 'native-only-regression',
    candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40)
  });
  operation.intent();
  operation.finish('unknown');
  expect(operation.close().lockState).toBe('retained');
  return operation.operationId;
}

async function commitSyntheticRecovery(value, requestId) {
  const execution = { ...value.execution(), operationId: proposeSourceHistoryId(value.common, 'operation') };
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

describe('native-only source history retirement', () => {
  jest.setTimeout(90000);

  test('archives unbound native evidence without depending on or changing a separate unresolved journal reservation', async () => {
    const repository = createSourceRetentionTestRepository();
    let locatorDirectory;
    try {
      initializeSourceHistoryControl(repository, { retentionDays: 1 });
      const { requestId } = await recordedHistoryUnbound(repository, repository.cwd);
      const { requestId: unrelatedRequestId } = await recordedHistoryUnbound(repository, repository.cwd);
      const journalRoot = path.join(repository.common, 'delivery-source-v1');
      const liveRoot = path.join(repository.common, 'delivery-supervision-v1');
      const selectedNative = path.join(liveRoot, requestId);
      const unrelatedNative = path.join(liveRoot, unrelatedRequestId);
      const selectedBefore = nativeSnapshot(selectedNative);
      const unrelatedBefore = nativeSnapshot(unrelatedNative);
      const commonStat = fs.statSync(repository.common);
      locatorDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'native-only-locator-'));
      const locator = path.join(locatorDirectory, 'native-only-observer.json');
      const locatorBytes = JSON.stringify({ version: 1, kind: 'push', requestId,
        scope: crypto.createHash('sha256').update(JSON.stringify({
          common: repository.common, dev: commonStat.dev, ino: commonStat.ino
        })).digest('hex'), requestIdentity: 'a'.repeat(64), evidenceId: 'b'.repeat(64) });
      fs.writeFileSync(locator, locatorBytes, { flag: 'wx', mode: 0o600 });
      const journal = createSourceJournal({ cwd: repository.cwd });
      const opId = retainUnknownPush(journal);
      const retained = journal.read(opId);
      const scope = crypto.createHash('sha256').update(JSON.stringify(['fixture/history', 'main'])).digest('hex');
      const lock = path.join(journalRoot, `${scope}.lock`, 'owner.json');
      const lockInode = fs.statSync(lock).ino;
      const journalBefore = digestTree(journalRoot);
      const freeBefore = inspectSourceSupervisionCapacity(repository.cwd);
      let now = 20000;
      const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => now });
      const plan = coordinator.planArchive({ requestId });

      expect(coordinator.apply(plan)).toEqual({ state: 'archived' });
      expect(coordinator.readArchive(requestId).manifest.operationId).toBeNull();
      expect(journal.read(opId)).toEqual(retained);
      expect(fs.statSync(lock).ino).toBe(lockInode);
      expect(digestTree(journalRoot)).toBe(journalBefore);
      expect(fs.existsSync(selectedNative)).toBe(false);
      const archivedNative = path.join(repository.common, 'delivery-source-history-v2', 'records',
        requestId.slice(0, 2), requestId, 'native');
      expect(nativeSnapshot(archivedNative)).toEqual(selectedBefore);
      expect(nativeSnapshot(unrelatedNative)).toEqual(unrelatedBefore);
      expect(fs.readFileSync(locator, 'utf8')).toBe(locatorBytes);
      expect(observePushLocator({ cwd: repository.cwd, file: locator }))
        .toMatchObject({ readOnly: true, authority: false,
          resume: { requestId, operationId: null, state: 'unknown' } });
      const freeAfter = inspectSourceSupervisionCapacity(repository.cwd);
      expect(freeAfter.limit - freeAfter.live - freeAfter.pending)
        .toBe(freeBefore.limit - freeBefore.live - freeBefore.pending + 1);
      expect(fs.existsSync(path.join(journalRoot, '.allocation'))).toBe(false);
      now += 2 * 24 * 60 * 60 * 1000;
      expect(() => coordinator.planExpiry(requestId)).toThrow();
      expect(() => createSourceJournal({ cwd: repository.cwd }).begin('push', {
        repo: 'fixture/history', head: 'e'.repeat(40), tree: 'f'.repeat(40), branch: 'different-topic',
        base: 'main', baseOid: 'c'.repeat(40)
      }, null, 'e'.repeat(32), {
        runId: 'native-only-fresh-attempt', fingerprint: 'native-only-fresh-attempt',
        candidateTree: 'f'.repeat(40), comparisonBase: 'c'.repeat(40)
      })).toThrow();
    } finally {
      if (locatorDirectory) fs.rmSync(locatorDirectory, { recursive: true });
      repository.cleanup();
    }
  });

  test('archives unrelated unbound evidence while preserving a committed recovery', async () => {
    const repository = createSourceRetentionTestRepository();
    try {
      initializeSourceHistoryControl(repository, { retentionDays: 1 });
      const { requestId } = await recordedHistoryUnbound(repository, repository.cwd);
      const value = createTransitionFixture({ repository });
      const committed = await commitSyntheticRecovery(value);
      expect(committed.claim.requestId).not.toBe(requestId);
      expect(committed.plan.nativeProof.requestId).not.toBe(requestId);
      expect(value.journal.capacitySnapshot()).toMatchObject({ recoveryIntents: 1, pending: 0 });
      const selected = path.join(repository.common, 'delivery-supervision-v1', requestId);
      const selectedBefore = nativeSnapshot(selected);
      const journalRoot = path.join(repository.common, 'delivery-source-v1');
      const journalBefore = digestTree(journalRoot);
      const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => 20000 });
      const plan = coordinator.planArchive({ requestId });
      expect(coordinator.apply(plan)).toEqual({ state: 'archived' });
      expect(value.journal.readPushRecovery(value.plan.intentId)).toEqual(committed);
      expect(digestTree(journalRoot)).toBe(journalBefore);
      expect(fs.existsSync(selected)).toBe(false);
      expect(nativeSnapshot(path.join(repository.common, 'delivery-source-history-v2', 'records',
        requestId.slice(0, 2), requestId, 'native'))).toEqual(selectedBefore);
      expect(coordinator.readArchive(requestId)).toMatchObject({ readOnly: true, authority: false });
    } finally {
      repository.cleanup();
    }
  });

  test('does not archive a native request referenced by a committed recovery claim', async () => {
    const repository = createSourceRetentionTestRepository();
    let value;
    try {
      initializeSourceHistoryControl(repository, { retentionDays: 1 });
      const native = await recordedHistoryUnbound(repository, repository.cwd);
      value = createTransitionFixture({ repository });
      const committed = await commitSyntheticRecovery(value, native.requestId);
      expect(committed.claim.requestId).toBe(native.requestId);
      expect(committed.successor.outcome).toBe('verified');
      const selected = path.join(repository.common, 'delivery-supervision-v1', native.requestId);
      const selectedBefore = nativeSnapshot(selected);
      const journalRoot = path.join(repository.common, 'delivery-source-v1');
      const journalBefore = digestTree(journalRoot);
      const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => 20000 });
      expect(() => coordinator.planArchive({ requestId: native.requestId })).toThrow();
      expect(coordinator.inspectPending(native.requestId)).toEqual({ state: 'none', count: 0 });
      expect(nativeSnapshot(selected)).toEqual(selectedBefore);
      expect(digestTree(journalRoot)).toBe(journalBefore);
      expect(inspectSourceSupervisionCapacity(repository.cwd).pending).toBe(0);
    } finally {
      value?.cleanup();
      repository.cleanup();
    }
  });

  test('requires replanning when the journal changes before apply', async () => {
    const repository = createSourceRetentionTestRepository();
    try {
      initializeSourceHistoryControl(repository, { retentionDays: 1 });
      const { requestId } = await recordedHistoryUnbound(repository, repository.cwd);
      const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => 20000 });
      const oldPlan = coordinator.planArchive({ requestId });
      retainUnknownPush(createSourceJournal({ cwd: repository.cwd, commonDir: repository.common }));
      const journalRoot = path.join(repository.common, 'delivery-source-v1');
      const before = digestTree(journalRoot);
      const proof = inspectUnboundTerminalEvidence(repository.cwd, requestId);
      expect(() => coordinator.apply(oldPlan)).toThrow();
      expect(coordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
      expect(inspectUnboundTerminalEvidence(repository.cwd, requestId)).toEqual(proof);
      expect(digestTree(journalRoot)).toBe(before);
      expect(coordinator.apply(coordinator.planArchive({ requestId }))).toEqual({ state: 'archived' });
      expect(digestTree(journalRoot)).toBe(before);
    } finally {
      repository.cleanup();
    }
  });

  test('preserves a matching observation and refuses to archive the referenced native owner', async () => {
    const repository = createSourceRetentionTestRepository();
    try {
      initializeSourceHistoryControl(repository, { retentionDays: 1 });
      const { requestId } = await recordedHistoryUnbound(repository, repository.cwd);
      const proof = inspectUnboundTerminalEvidence(repository.cwd, requestId);
      const journal = createSourceJournal({ cwd: repository.cwd });
      const opId = retainUnknownPush(journal);
      const journalRoot = path.join(repository.common, 'delivery-source-v1');
      // Synthetic existing observation, with the owner of the genuine native proof.
      const file = path.join(journalRoot, `${opId}-${'1'.repeat(32)}.observation`);
      fs.writeFileSync(file, JSON.stringify({ version: 1, operationId: opId, event: 'termination-unknown', owner: {
        pid: proof.owner.pid, boot: proof.bootId, ticks: proof.owner.start, token: '2'.repeat(32)
      } }), { flag: 'wx', mode: 0o600 });
      expect(journal.capacitySnapshot()).toMatchObject({ pending: 1, observations: 1 });
      const before = digestTree(journalRoot);
      const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => 20000 });
      expect(() => coordinator.planArchive({ requestId })).toThrow();
      expect(coordinator.readArchive(requestId)).toBeNull();
      expect(inspectUnboundTerminalEvidence(repository.cwd, requestId)).toEqual(proof);
      expect(digestTree(journalRoot)).toBe(before);
    } finally {
      repository.cleanup();
    }
  });
});
