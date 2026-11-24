'use strict';

const { fork, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createTransitionFixture } = require('./helpers/source-push-recovery-transition-fixture');
const { waitForChildClose, waitForChildMessage } = require('./helpers/delivery-waits');

const fixtures = new Set();
const workers = new Set();
const watchers = new Set();

afterEach(async () => {
  for (const watcher of watchers) watcher.close();
  watchers.clear();
  for (const worker of workers) {
    if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill('SIGKILL');
  }
  await Promise.all([...workers].map(async worker => {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) return worker.exitPromise;
    return waitForChildClose(worker.child, { timeoutMs: 10000, message: 'Crash fixture cleanup deadline.' });
  }));
  workers.clear();
  for (const fixture of fixtures) fixture.cleanup();
  fixtures.clear();
});

function makeFixture(options) {
  const fixture = createTransitionFixture(options);
  fixtures.add(fixture);
  return fixture;
}

function workerSource(config) {
  return `'use strict';
const fs = require('fs');
const path = require('path');
const config = ${JSON.stringify(config)};
const fsOriginal = fs;
const planModule = require(config.policyModule);
const plan = planModule.parsePlan(fs.readFileSync(config.planPath));
const execution = { operationId: require('crypto').randomBytes(16).toString('hex'),
  requestId: require('crypto').randomBytes(16).toString('hex'),
  requestIdentity: 'worker-request-' + require('crypto').randomBytes(16).toString('hex') };
fs.writeFileSync(config.executionPath, JSON.stringify(execution), { mode: 0o600 });
let cutPaused = false, raceSnapshot, raceReleased = false;
function pauseAt(name) {
  if (cutPaused) return;
  cutPaused = true;
  fs.writeFileSync(path.join(config.markerDir, name), 'reached\\n', { mode: 0o600 });
  process.kill(process.pid, 'SIGSTOP');
}
let disk = fsOriginal;
if (config.cut === 'rename-before-fsync') {
  disk = Object.create(fsOriginal);
  disk.fsyncSync = fd => {
    const stat = fsOriginal.fstatSync(fd);
    if (!cutPaused && stat.isDirectory()) {
      try {
        const ownerPath = path.join(config.registryPath, config.scopeId + '.lock', 'owner.json');
        const owner = JSON.parse(fsOriginal.readFileSync(ownerPath, 'utf8'));
        if (owner.operationId === execution.operationId) pauseAt(config.cut);
      } catch (_) { /* pre-replacement directories have no successor owner */ }
    }
    return fsOriginal.fsyncSync(fd);
  };
}
const { createSourcePushRecoveryStore } = require(config.storeModule);
const inputStore = createSourcePushRecoveryStore({ fsImpl: disk, commonDir: config.common,
  registryDir: config.registryPath, storeDir: config.storePath });
const boundPlan = inputStore.readPrivateRecoveryInput(config.planPath, 'plan');
const boundApproval = inputStore.readPrivateRecoveryInput(config.approvalPath, 'approval');
const leafPath = require.resolve(config.leafModule);
const leaf = require(leafPath);
require.cache[leafPath].exports = { ...leaf, createPushRecoveryJournal(facade) {
  const wrapped = { ...facade };
  const hook = (method, marker) => {
    const operation = facade[method];
    wrapped[method] = (...args) => { const result = operation(...args); if (config.cut === marker) pauseAt(marker); return result; };
  };
  hook('claimIntent', 'after-claim');
  hook('persistSuccessor', 'after-successor');
  hook('persistHandoff', 'after-handoff');
  hook('replaceReservation', 'after-transfer');
  if (config.cut === 'after-intent') {
    const make = facade.makeVerifiedOnlyHandle;
    wrapped.makeVerifiedOnlyHandle = prepared => {
      const handle = make(prepared), intent = handle.intent;
      handle.intent = function (...args) { const result = intent.apply(this, args); pauseAt('after-intent'); return result; };
      return handle;
    };
  }
  return leaf.createPushRecoveryJournal(wrapped);
} };
const { createSourceJournal } = require(config.journalModule);
const journal = createSourceJournal({ commonDir: config.common, fsImpl: disk });
function verifyCurrent() {
  const predecessor = raceSnapshot || journal.inspectCurrentPush(plan.predecessor.operationId);
  raceSnapshot = null;
  return { predecessor, proof: plan.nativeProof };
}
const authorize = async phase => {
  if (config.mode === 'race' && phase === 'before-guard') {
    raceSnapshot = journal.inspectCurrentPush(plan.predecessor.operationId);
    if (typeof process.send !== 'function') throw new Error('test IPC unavailable');
    process.send({ type: 'race-ready' });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        process.off('message', onMessage);
        reject(new Error('Race release barrier deadline.'));
      }, config.releaseDeadlineMs);
      const onMessage = message => {
        if (message?.type !== 'race-go') return;
        raceReleased = true;
        process.off('message', onMessage);
        clearTimeout(timer);
        resolve();
      };
      process.on('message', onMessage);
    });
  }
  return { authorized: true, operationId: execution.operationId,
    requestIdentity: execution.requestIdentity, runId: plan.successor.acceptance.runId,
    fingerprint: plan.successor.acceptance.fingerprint };
};
const input = { plan: boundPlan, approval: boundApproval, execution, authorize, verifyCurrent,
  verifyTransferred: () => ({ proof: plan.nativeProof }), signal: new AbortController().signal };
(async () => {
  try {
    const handle = await journal.beginPushRecovery(input);
    if (config.mode === 'race') {
      if (!raceReleased) throw new Error('Race preparation without release.');
      const closed = handle.close();
      fsOriginal.writeFileSync(config.resultPath, JSON.stringify({ result: 'prepared', raceReleased, operationId: execution.operationId,
        released: closed.released }), { mode: 0o600 });
      return;
    }
    if (config.cut === 'after-intent') await handle.intent({});
    if (config.cut === 'effect-before-response') {
      await handle.intent({});
      fsOriginal.writeFileSync(config.effectPath, '1\\n', { mode: 0o600 });
      pauseAt('effect-before-response');
      handle.response({});
    }
    fsOriginal.writeFileSync(config.resultPath, JSON.stringify({ result: 'completed', operationId: execution.operationId }), { mode: 0o600 });
  } catch (error) {
    const refused = config.mode === 'race' && raceReleased && error?.code === 'SOURCE_PUSH_RECOVERY_REFUSED';
    fsOriginal.writeFileSync(config.resultPath, JSON.stringify({ result: refused ? 'refused' : 'fixture-error', raceReleased }),
      { mode: 0o600 });
    process.exitCode = refused ? 0 : 1;
  }
})();
`;
}

function launchWorker(fixture, { cut = null, mode = 'cut', releaseDeadlineMs = 35000 } = {}) {
  const markerDir = path.join(fixture.root, 'markers');
  if (!fs.existsSync(markerDir)) fs.mkdirSync(markerDir, { mode: 0o700 });
  const workerId = crypto.randomBytes(6).toString('hex');
  const config = {
    cut, mode, releaseDeadlineMs, markerDir, common: fixture.common,
    registryPath: fixture.plan.journal.registry.path, storePath: fixture.plan.journal.store.path,
    scopeId: fixture.plan.journal.scopeId, planPath: fixture.planPath, approvalPath: fixture.approvalPath,
    executionPath: path.join(fixture.root, `execution-${mode}-${cut || 'race'}-${workerId}.json`),
    effectPath: path.join(fixture.root, 'stand-in-effect-count'),
    resultPath: path.join(fixture.root, `result-${mode}-${cut || 'race'}-${workerId}.json`),
    policyModule: path.resolve(__dirname, '../scripts/delivery/source-push-recovery-policy.js'),
    storeModule: path.resolve(__dirname, '../scripts/delivery/source-push-recovery-store.js'),
    leafModule: path.resolve(__dirname, '../scripts/delivery/source-push-recovery-journal.js'),
    journalModule: path.resolve(__dirname, '../scripts/delivery/source-journal.js')
  };
  const scriptPath = path.join(fixture.root, `worker-${mode}-${cut || 'race'}-${workerId}.js`);
  fs.writeFileSync(scriptPath, workerSource(config), { mode: 0o600 });
  const child = mode === 'race'
    ? fork(scriptPath, [], { cwd: fixture.root, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    : spawn(process.execPath, [scriptPath], { cwd: fixture.root, stdio: ['ignore', 'ignore', 'ignore'] });
  const worker = { child, config, exitPromise: new Promise(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', () => resolve({ code: null, signal: 'spawn-error' }));
  }) };
  workers.add(worker);
  worker.exitPromise.then(() => workers.delete(worker));
  return worker;
}

function waitForFile(worker, file) {
  let timeout, finishEvent;
  const event = new Promise((resolve, reject) => {
    let settled = false;
    let watcher;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      watcher?.removeListener('error', finish);
      watcher?.close(); watchers.delete(watcher);
      if (error) reject(error); else resolve();
    };
    finishEvent = finish;
    const check = () => { if (fs.existsSync(file)) finish(); };
    watcher = fs.watch(path.dirname(file), (_event, name) => {
      if (!name || String(name) === path.basename(file)) check();
    });
    watcher.once('error', finish);
    watchers.add(watcher);
    worker.exitPromise.then(({ code, signal }) => {
      finish(fs.existsSync(file) ? undefined : new Error(`Worker exited before expected fixture marker (${signal || code}).`));
    });
    check();
  });
  timeout = setTimeout(() => finishEvent?.(new Error('Crash cut marker deadline.')), 30000);
  return event.finally(() => {
    clearTimeout(timeout);
  });
}

async function killWorker(worker) {
  const closed = waitForChildClose(worker.child, { timeoutMs: 10000, message: 'SIGKILL child-close deadline.' });
  if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill('SIGKILL');
  return closed;
}

function lockOwner(fixture) {
  return JSON.parse(fs.readFileSync(path.join(fixture.plan.journal.registry.path,
    `${fixture.plan.journal.scopeId}.lock`, 'owner.json'), 'utf8'));
}

function safeReadHistory(journal, intentId) {
  try { return { value: journal.readPushRecovery(intentId), failed: false }; }
  catch (_) { return { value: null, failed: true }; }
}

const CUTS = [
  ['after-claim', ['claim.json'], 'predecessor-current', false],
  ['after-successor', ['approval.json', 'claim.json', 'plan.json'], 'predecessor-current', false],
  ['after-handoff', ['approval.json', 'claim.json', 'handoff.json', 'plan.json'], 'predecessor-current', false],
  ['rename-before-fsync', ['approval.json', 'claim.json', 'handoff.json', 'plan.json'], 'either-current', false],
  ['after-transfer', ['approval.json', 'claim.json', 'handoff.json', 'plan.json'], 'successor-current', false],
  ['after-intent', ['approval.json', 'claim.json', 'handoff.json', 'plan.json'], 'successor-current', false],
  ['effect-before-response', ['approval.json', 'claim.json', 'handoff.json', 'plan.json'], 'successor-current', true]
];

describe('source push recovery abrupt process cuts', () => {
  test.each(CUTS)('SIGKILL at %s retains a blocked, auditable state with no old-ref writes', async (cut, files, lockState, effect) => {
    const fixture = createTransitionFixture(); fixtures.add(fixture);
    const oldRefWrites = path.join(fixture.root, 'old-ref-write-count');
    fs.writeFileSync(oldRefWrites, '0\n', { mode: 0o600 });
    const worker = launchWorker(fixture, { cut });
    const marker = path.join(worker.config.markerDir, cut);
    await waitForFile(worker, marker);
    expect(await killWorker(worker)).toEqual({ code: null, signal: 'SIGKILL' });

    const execution = JSON.parse(fs.readFileSync(worker.config.executionPath, 'utf8'));
    const recoveryRoot = fixture.store.pushRecoveryRoot;
    const intentDirectory = path.join(recoveryRoot, fixture.plan.intentId);
    expect(fs.readdirSync(intentDirectory).sort()).toEqual(files);
    const lockPath = path.join(fixture.plan.journal.registry.path, `${fixture.plan.journal.scopeId}.lock`);
    expect(fs.existsSync(lockPath)).toBe(true);
    const owner = lockOwner(fixture);
    const expectedOwners = lockState === 'predecessor-current' ? [fixture.predecessorId]
      : lockState === 'successor-current' ? [execution.operationId] : [fixture.predecessorId, execution.operationId];
    expect(expectedOwners).toContain(owner.operationId);
    expect(fs.readFileSync(path.join(fixture.plan.journal.store.path, `${fixture.predecessorId}.json`)))
      .toEqual(fixture.before.operation);
    expect(fs.readFileSync(path.join(fixture.plan.journal.registry.path,
      `${fixture.predecessorId}.locator`, 'binding.json'))).toEqual(fixture.before.locator);
    expect(fs.readFileSync(oldRefWrites, 'utf8')).toBe('0\n');
    expect(fs.existsSync(worker.config.effectPath)).toBe(effect);
    expect(effect ? fs.readFileSync(worker.config.effectPath, 'utf8') : null).toBe(effect ? '1\n' : null);
    expect(fs.existsSync(path.join(fixture.plan.journal.registry.path, '.allocation'))).toBe(!['after-intent', 'effect-before-response'].includes(cut));

    const successorPath = path.join(fixture.plan.journal.store.path, `${execution.operationId}.json`);
    const successorExists = fs.existsSync(successorPath);
    expect(successorExists).toBe(cut !== 'after-claim');
    const successor = successorExists ? JSON.parse(fs.readFileSync(successorPath, 'utf8')) : null;
    const freshJournal = require('../scripts/delivery/source-journal').createSourceJournal({ commonDir: fixture.common });
    const history = safeReadHistory(freshJournal, fixture.plan.intentId);
    const hasHandoff = files.includes('handoff.json');
    expect(history.failed).toBe(!hasHandoff);
    expect(history.value && Object.keys(history.value)).toEqual(hasHandoff
      ? ['plan', 'approval', 'claim', 'handoff', 'successor', 'reservation'] : null);
    expect(history.value?.claim.intentId).toBe(hasHandoff ? fixture.plan.intentId : undefined);
    expect(history.value?.successor.operationId).toBe(hasHandoff ? execution.operationId : undefined);
    expect(history.value?.reservation?.operationId).toBe(owner.operationId === execution.operationId ? execution.operationId : undefined);
    expect(Boolean(successor?.phases.some(phase => phase.phase === 'intent')))
      .toBe(['after-intent', 'effect-before-response'].includes(cut));
    expect(Boolean(successor?.phases.some(phase => phase.phase === 'response'))).toBe(false);
  }, 45000);

  test('a ready worker that never receives release is a fixture failure, not a refusal', async () => {
    const fixture = makeFixture();
    const worker = launchWorker(fixture, { mode: 'race', releaseDeadlineMs: 100 });
    const close = waitForChildClose(worker.child, { timeoutMs: 10000, message: 'Unreleased race worker close deadline.' });
    const ready = waitForChildMessage(worker.child, { accept: message => message?.type === 'race-ready' });
    const [exit] = await Promise.all([close, ready]);
    expect(exit).toEqual({ code: 1, signal: null });
    expect(JSON.parse(fs.readFileSync(worker.config.resultPath, 'utf8'))).toEqual({ result: 'fixture-error', raceReleased: false });
    expect(lockOwner(fixture).operationId).toBe(fixture.predecessorId);
    expect(fs.existsSync(fixture.store.pushRecoveryRoot)).toBe(false);
  }, 45000);

  test('two real workers paused after the same predecessor proof can produce only one consumed successor', async () => {
    const fixture = createTransitionFixture(); fixtures.add(fixture);
    const oldRefWrites = path.join(fixture.root, 'old-ref-write-count');
    fs.writeFileSync(oldRefWrites, '0\n', { mode: 0o600 });
    const first = launchWorker(fixture, { mode: 'race' });
    const second = launchWorker(fixture, { mode: 'race' });
    const ready = worker => waitForChildMessage(worker.child, { accept: message => message?.type === 'race-ready',
      timeoutMs: 30000, message: 'Race readiness barrier deadline.' });
    await Promise.all([ready(first), ready(second)]);
    const exits = Promise.all([
      waitForChildClose(first.child, { timeoutMs: 10000, message: 'First race worker close deadline.' }),
      waitForChildClose(second.child, { timeoutMs: 10000, message: 'Second race worker close deadline.' })
    ]);
    first.child.send({ type: 'race-go' }); second.child.send({ type: 'race-go' });
    const results = await exits;
    expect(results.every(result => result.code === 0)).toBe(true);
    const outcomes = [first, second].map(worker => JSON.parse(fs.readFileSync(worker.config.resultPath, 'utf8')));
    expect(outcomes.every(result => result.raceReleased === true)).toBe(true);
    expect(outcomes.filter(result => result.result === 'prepared')).toHaveLength(1);
    expect(outcomes.filter(result => result.result === 'refused')).toHaveLength(1);
    const winner = outcomes.find(result => result.result === 'prepared');
    expect(lockOwner(fixture).operationId).toBe(winner.operationId);
    expect(fs.readFileSync(oldRefWrites, 'utf8')).toBe('0\n');
    expect(fs.readFileSync(path.join(fixture.plan.journal.store.path, `${fixture.predecessorId}.json`)))
      .toEqual(fixture.before.operation);
    expect(fs.readdirSync(fixture.store.pushRecoveryRoot)).toEqual([fixture.plan.intentId]);
    const committedView = fixture.journal.readPushRecovery(fixture.plan.intentId);
    expect(Object.keys(committedView)).toEqual(['plan', 'approval', 'claim', 'handoff', 'successor', 'reservation']);
    expect(committedView.claim.operationId).toBe(winner.operationId);
    expect(committedView.reservation.operationId).toBe(winner.operationId);
  }, 45000);
});
