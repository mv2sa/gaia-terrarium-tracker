'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { verifyCurrentPushTermination, verifyTransferredPushTermination } = require('../scripts/delivery/source-supervision-evidence');
const { domainHash } = require('../scripts/delivery/source-push-recovery-codec');
const { startNativeProofFixture } = require('./helpers/source-push-recovery-native-proof-fixture');
const { waitForChildClose } = require('./helpers/delivery-waits');

const pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'feature',
  base: 'master', baseOid: 'c'.repeat(40) };
const acceptance = { runId: 'run-1', fingerprint: 'f'.repeat(64), candidateTree: pin.tree,
  comparisonBase: pin.baseOid };
const requestId = 'e'.repeat(32);
let root, fixture;

function treeBytes(directory) {
  const result = {};
  const walk = target => {
    for (const name of fs.readdirSync(target).sort()) {
      const file = path.join(target, name);
      if (fs.lstatSync(file).isDirectory()) walk(file);
      else result[path.relative(directory, file)] = fs.readFileSync(file).toString('base64');
    }
  };
  walk(directory);
  return result;
}
function makeHash(character) { return character.repeat(64); }
function scopeId(value) {
  return crypto.createHash('sha256').update(JSON.stringify([value.repo.toLowerCase(), value.base])).digest('hex');
}
function reservationFor(record, stateDir) {
  return { version: 1, operationId: record.operationId, stateDir, owner: record.owner,
    repo: record.pin.repo, base: record.pin.base, generation: record.generation, bindingDigest: record.bindingDigest };
}
async function setupRepo() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-push-proof-'));
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root });
  fs.chmodSync(path.join(root, '.git'), 0o700);
}
async function stopFixture() {
  if (!fixture) return;
  if (fixture.child.exitCode === null && fixture.child.signalCode === null) {
    try { await fixture.terminate(); } catch (_) { /* Child cleanup below is bounded to this fixture. */ }
    if (fixture.child.exitCode === null && fixture.child.signalCode === null) {
      try { await fixture.close(); } catch (_) { /* Child cleanup below is bounded to this fixture. */ }
    }
    if (fixture.child.exitCode === null && fixture.child.signalCode === null) {
      try { process.kill(fixture.child.pid, 'SIGKILL'); } catch (_) { /* Already reaped. */ }
    }
  }
  if (fixture.unregisteredPid) {
    try {
      const { identity } = require('../scripts/local-ci/delivery-supervision');
      if (identity(fixture.unregisteredPid).group === fixture.workerPid) process.kill(-fixture.workerPid, 'SIGKILL');
    } catch (_) { /* The owned member exited or was already killed. */ }
  }
  fixture = undefined;
}
async function completeNativeFixture(extraGroups = 0) {
  fixture = await startNativeProofFixture({ root, requestId, pin, acceptance, extraGroups });
  const journal = createSourceJournal({ cwd: root });
  const predecessor = journal.inspectCurrentPush(fixture.operation.operationId);
  const terminal = await fixture.terminate();
  expect(terminal.cleanup).toBe('confirmed');
  const childClosed = waitForChildClose(fixture.child);
  await fixture.close();
  const closed = await childClosed;
  expect(closed.code).toBe(0);
  const proof = verifyCurrentPushTermination({ cwd: root, operationId: fixture.operation.operationId });
  return { journal, predecessor, operation: fixture.operation, proof: proof.proof };
}
function loadTransferredVerifier(view, intentId) {
  // Only the future C-owned typed historical view is stubbed; journal reads/status and native checks stay real.
  jest.resetModules();
  jest.doMock('../scripts/delivery/source-journal', () => {
    const actual = jest.requireActual('../scripts/delivery/source-journal');
    return { ...actual, createSourceJournal(options) {
      const journal = actual.createSourceJournal(options);
      return { ...journal, readPushRecovery(selectedId) {
        if (selectedId !== intentId) throw new Error('Unsafe or unresolved source journal.');
        return view;
      } };
    } };
  });
  return require('../scripts/delivery/source-supervision-evidence').verifyTransferredPushTermination;
}
async function transferredFixture() {
  const native = await completeNativeFixture();
  const registry = path.join(root, '.git', 'delivery-source-v1');
  const oldScope = path.join(registry, `${scopeId(pin)}.lock`);
  fs.unlinkSync(path.join(oldScope, 'owner.json'));
  fs.rmdirSync(oldScope);
  const successorPin = { ...pin, head: 'c'.repeat(40), tree: 'd'.repeat(40), branch: 'recovery-successor' };
  const successorAcceptance = { runId: 'successor-run', fingerprint: '1'.repeat(64),
    candidateTree: successorPin.tree, comparisonBase: successorPin.baseOid };
  const successorRequestId = '4'.repeat(32);
  fixture = await startNativeProofFixture({ root, requestId: successorRequestId,
    pin: successorPin, acceptance: successorAcceptance });
  const journal = createSourceJournal({ cwd: root });
  const successor = journal.read(fixture.operation.operationId);
  const intentId = '2'.repeat(32), planId = '3'.repeat(64), currentScope = scopeId(successorPin);
  const stateDir = path.join(registry, 'operations');
  const plan = { intentId, planId, journal: native.predecessor.journal,
    predecessor: native.predecessor.predecessor, nativeProof: native.proof,
    successor: { kind: 'push', pin: successor.pin, acceptance: successorAcceptance } };
  const claim = { intentId, planId, operationId: successor.operationId, requestId: successorRequestId,
    requestIdentity: successor.requestIdentity, owner: successor.owner, successorBinding: successor.bindingDigest };
  const handoff = { intentId, planId, scopeId: currentScope, predecessorId: native.operation.operationId,
    successorId: successor.operationId, previousGeneration: native.operation.generation,
    generation: successor.generation, predecessorBinding: native.operation.bindingDigest,
    predecessorRawSha256: plan.predecessor.raw.sha256, reservationRawSha256: plan.predecessor.reservation.sha256,
    nativeProofSha256: native.proof.sha256, successorBinding: successor.bindingDigest, claimSha256: makeHash('5'),
    releasePolicy: 'verified-successor-only', predecessorEffect: 'unknown', attribution: 'unproven' };
  return { ...native, journal, successor, intentId, plan,
    view: { intentId, plan, claim, handoff, successor, reservation: reservationFor(successor, stateDir) } };
}

beforeEach(async () => setupRepo());
afterEach(async () => {
  jest.restoreAllMocks();
  jest.dontMock('../scripts/delivery/source-journal');
  jest.resetModules();
  await stopFixture();
  fs.rmSync(root, { recursive: true, force: true });
});

test('current PUSH proof binds the authentic current snapshot and requires the supervisor to be absent', async () => {
  fixture = await startNativeProofFixture({ root, requestId, pin, acceptance });
  const journal = createSourceJournal({ cwd: root });
  const predecessor = journal.inspectCurrentPush(fixture.operation.operationId);
  expect(predecessor.operation.kind).toBe('push');
  expect(predecessor.predecessor.owner.pid).toBe(fixture.operation.owner.pid);
  expect(() => verifyCurrentPushTermination({ cwd: root, operationId: fixture.operation.operationId })).toThrow();

  const terminal = await fixture.terminate();
  expect(terminal.cleanup).toBe('confirmed');
  // The worker is terminated and the terminal chain is sealed, but its real supervisor is still alive.
  expect(() => verifyCurrentPushTermination({ cwd: root, operationId: fixture.operation.operationId })).toThrow();
  const childClosed = waitForChildClose(fixture.child);
  await fixture.close();
  expect((await childClosed).code).toBe(0);
  const before = treeBytes(path.join(root, '.git'));
  const verified = verifyCurrentPushTermination({ cwd: root, operationId: fixture.operation.operationId });
  expect(verified.predecessor).toEqual(predecessor);
  expect(Object.keys(verified.proof).sort()).toEqual(['bootId', 'coordinators', 'groups', 'manifest', 'owner',
    'policy', 'registryDigest', 'registryId', 'requestId', 'sha256', 'supervisor'].sort());
  expect(verified.proof).toMatchObject({ policy: 'absent-same-boot-v1', requestId,
    owner: { pid: fixture.operation.owner.pid, pgid: fixture.operation.owner.pid,
      bootId: fixture.operation.owner.boot, start: fixture.operation.owner.ticks } });
  expect(verified.proof.groups).toEqual([verified.proof.owner]);
  expect(verified.proof.coordinators).toEqual([verified.proof.owner]);
  const { sha256, ...proofBody } = verified.proof;
  expect(sha256).toBe(domainHash('source-push-recovery-proof-v1', proofBody));
  expect(verified.proof.manifest.files.length).toBeGreaterThanOrEqual(5);
  expect(verified.proof.manifest.files.every(file => file.mode === 0o600)).toBe(true);
  expect(verified.proof.manifest.directories.every(directory => directory.mode <= 0o1777)).toBe(true);
  expect(treeBytes(path.join(root, '.git'))).toEqual(before);
});

test('native manifest captures more than eight derived files in bounded per-file reads', async () => {
  const native = await completeNativeFixture(4);
  const result = verifyCurrentPushTermination({ cwd: root, operationId: native.operation.operationId });
  expect(result.proof.manifest.files.length).toBeGreaterThan(8);
  expect(result.proof.manifest.files.length).toBeLessThanOrEqual(132);
  expect(result.proof.manifest.files.map(file => file.path)).toEqual(
    [...result.proof.manifest.files.map(file => file.path)].sort());
  expect(result.proof.manifest.files.every(file => file.size <= 131072)).toBe(true);
});

test('strict proc scan catches an unregistered member after its recorded group leader is gone', async () => {
  fixture = await startNativeProofFixture({ root, requestId, pin, acceptance, leaveUnregisteredMember: true,
    hideUnregisteredMember: true });
  const operationId = fixture.operation.operationId;
  expect((await fixture.terminate()).cleanup).toBe('confirmed');
  const childClosed = waitForChildClose(fixture.child);
  await fixture.close();
  expect((await childClosed).code).toBe(0);
  const { identity } = require('../scripts/local-ci/delivery-supervision');
  expect(identity(fixture.unregisteredPid).group).toBe(fixture.workerPid);
  // The owned supervisor fixture deliberately hid only this PID during its terminal group scan.
  // The verifier runs in this parent process with the unmodified /proc view and must refuse it.
  expect(() => verifyCurrentPushTermination({ cwd: root, operationId })).toThrow();
});

test.each(['reused', 'zombie', 'unreadable'])('strict current proof refuses %s recorded PIDs', async mode => {
  const nativeProof = await completeNativeFixture();
  const source = require('../scripts/local-ci/delivery-supervision');
  const identity = source.identity;
  jest.spyOn(source, 'identity').mockImplementation(pid => {
    if (pid === nativeProof.operation.owner.pid) {
      if (mode === 'unreadable') throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
      return { pid, parent: 1, group: pid, start: mode === 'reused' ? '999999' : nativeProof.operation.owner.ticks,
        state: mode === 'zombie' ? 'Z' : 'S' };
    }
    return identity(pid);
  });
  expect(() => verifyCurrentPushTermination({ cwd: root, operationId: nativeProof.operation.operationId })).toThrow();
});

test('strict current proof rejects boot drift and raw-equivalent native JSON rewriting', async () => {
  const nativeProof = await completeNativeFixture();
  const originalRead = fs.readFileSync.bind(fs);
  jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => file === '/proc/sys/kernel/random/boot_id'
    ? `${'0'.repeat(36)}\n` : originalRead(file, ...args));
  expect(() => verifyCurrentPushTermination({ cwd: root, operationId: nativeProof.operation.operationId })).toThrow();
  jest.restoreAllMocks();
  jest.dontMock('../scripts/delivery/source-journal');

  const chainDir = path.join(root, '.git', 'delivery-supervision-v1', requestId);
  const firstEntry = path.join(chainDir, '1.json');
  const value = JSON.parse(fs.readFileSync(firstEntry, 'utf8'));
  fs.writeFileSync(firstEntry, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  expect(() => verifyCurrentPushTermination({ cwd: root, operationId: nativeProof.operation.operationId })).toThrow();
});

test('transferred proof checks real successor native binding/current reservation with a typed-history seam', async () => {
  const transferred = await transferredFixture();
  const nativeBinding = JSON.parse(fs.readFileSync(path.join(root, '.git', 'delivery-supervision-v1',
    transferred.view.claim.requestId, 'binding.json'), 'utf8'));
  expect(nativeBinding.operationId).toBe(transferred.successor.operationId);
  expect(nativeBinding.journalBinding).toBe(transferred.successor.bindingDigest);
  expect(nativeBinding.generation).toBe(transferred.successor.generation);
  const verifier = loadTransferredVerifier(transferred.view, transferred.intentId);
  expect(verifier({ cwd: root, intentId: transferred.intentId,
    successorOperationId: transferred.successor.operationId })).toEqual(transferred.proof);
});

test.each(['wrong-handoff', 'wrong-successor', 'null-reservation', 'reservation-link', 'old-raw-reformat'])
('transferred proof refuses %s history/current-state drift', async mutation => {
  const transferred = await transferredFixture();
  let view = JSON.parse(JSON.stringify(transferred.view));
  if (mutation === 'wrong-handoff') view.handoff.predecessorId = '9'.repeat(32);
  if (mutation === 'null-reservation') view.reservation = null;
  if (mutation === 'reservation-link') view.reservation.bindingDigest = 'a'.repeat(64);
  if (mutation === 'old-raw-reformat') {
    const oldFile = path.join(root, '.git', 'delivery-source-v1', 'operations', `${transferred.operation.operationId}.json`);
    fs.writeFileSync(oldFile, `${JSON.stringify(JSON.parse(fs.readFileSync(oldFile, 'utf8')), null, 2)}\n`, { mode: 0o600 });
  }
  const verifier = loadTransferredVerifier(view, transferred.intentId);
  const successorId = mutation === 'wrong-successor' ? 'b'.repeat(32) : transferred.successor.operationId;
  expect(() => verifier({ cwd: root, intentId: transferred.intentId, successorOperationId: successorId })).toThrow();
});

test('transferred proof refuses when the committed successor is no longer current', async () => {
  const transferred = await transferredFixture();
  const lock = path.join(root, '.git', 'delivery-source-v1', `${scopeId(transferred.successor.pin)}.lock`);
  fs.unlinkSync(path.join(lock, 'owner.json'));
  fs.rmdirSync(lock);
  const verifier = loadTransferredVerifier(transferred.view, transferred.intentId);
  expect(() => verifier({ cwd: root, intentId: transferred.intentId,
    successorOperationId: transferred.successor.operationId })).toThrow();
});
