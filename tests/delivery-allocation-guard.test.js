'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { createSourceLifecycle } = require('../scripts/delivery/source-lifecycle');
const { canonicalBytes } = require('../scripts/delivery/source-push-recovery-codec');
const { createTransitionFixture } = require('./helpers/source-push-recovery-transition-fixture');

const fixtures = new Set();
const workers = new Set();
const ALLOCATION_CUTS = new Set(['after-mkdir', 'during-owner-publication', 'during-await', 'after-claim', 'after-transfer']);
const ALLOCATION_STATES = new Set(['idle', 'unknown', 'present']);
const ALLOCATION_PHASES = new Set(['idle', 'unknown', 'owner-published', 'guarded-work', 'registry-validated',
  'awaiting-authorization', 'claim-writing', 'claim-persisted', 'inputs-writing', 'inputs-persisted',
  'successor-writing', 'successor-persisted', 'handoff-writing', 'handoff-persisted',
  'reservation-transfer-writing', 'reservation-transferred', 'cleanup-started']);
const OWNER_LIVENESS = new Set(['absent', 'unknown', 'alive', 'different-owner']);
const DIAGNOSTIC_PROGRESS = new Set(['started', 'worker-launched', 'marker-observed', 'allocation-observed',
  'projection-observed', 'child-signalled', 'child-exited', 'retained-observed', 'assertions-complete']);
const EXIT_SIGNALS = new Set(['SIGKILL', 'spawn-error']);

function diagnosticField(value, key) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value') ? descriptor.value : undefined;
  } catch (_) { return undefined; }
}

function allocationSummary(value) {
  const enumValue = (key, values) => {
    const item = diagnosticField(value, key);
    return typeof item === 'string' && values.has(item) ? item : null;
  };
  const boolValue = key => {
    const item = diagnosticField(value, key);
    return typeof item === 'boolean' ? item : null;
  };
  return {
    state: enumValue('state', ALLOCATION_STATES),
    busy: boolValue('busy'),
    phase: enumValue('phase', ALLOCATION_PHASES),
    ownerLiveness: enumValue('ownerLiveness', OWNER_LIVENESS),
    uncertain: boolValue('uncertain'),
    authority: boolValue('authority')
  };
}

function exitSummary(value) {
  const code = diagnosticField(value, 'code');
  const signal = diagnosticField(value, 'signal');
  return {
    code: Number.isSafeInteger(code) ? code : null,
    signal: typeof signal === 'string' && EXIT_SIGNALS.has(signal) ? signal : null
  };
}

function writeAllocationFailureWitness(cut, expectedPhase, witness) {
  try {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'allocation-failure-diagnostic-'));
    fs.chmodSync(directory, 0o700);
    const file = path.join(directory, 'witness.json');
    const snapshot = {
      version: 1,
      cut: ALLOCATION_CUTS.has(cut) ? cut : 'unknown',
      expectedPhase: ALLOCATION_PHASES.has(expectedPhase) ? expectedPhase : 'unknown',
      progress: DIAGNOSTIC_PROGRESS.has(witness.progress) ? witness.progress : 'started',
      allocation: witness.allocation,
      projectedAllocation: witness.projectedAllocation,
      retained: witness.retained,
      exit: witness.exit,
      markerPresent: witness.markerPresent === true
    };
    fs.writeFileSync(file, `${JSON.stringify(snapshot)}\n`, { flag: 'wx', mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } catch (_) { /* diagnostic I/O must not mask the original test failure */ }
}

afterEach(async () => {
  for (const worker of workers) {
    if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill('SIGKILL');
  }
  await Promise.all([...workers].map(worker => worker.exitPromise));
  workers.clear();
  for (const fixture of fixtures) fixture.cleanup();
  fixtures.clear();
});

function makeFixture(options) {
  const fixture = createTransitionFixture(options);
  fixtures.add(fixture);
  return fixture;
}

function lifecycleFor(common, cwd) {
  return createSourceLifecycle({ cwd, disk: fs, readRemote: async () => null, signal: () => undefined,
    deps: { createSourceJournalImpl: options => createSourceJournal({ ...options, commonDir: common }) } });
}

function workerSource(config) {
  return `'use strict';
const fs = require('fs');
const path = require('path');
const config = ${JSON.stringify(config)};
let paused = false;
function pause() {
  if (paused) return;
  paused = true;
  fs.writeFileSync(config.markerPath, 'paused\\n', { mode: 0o600 });
  process.kill(process.pid, 'SIGSTOP');
}
if (config.cut === 'after-mkdir') {
  const mkdirSync = fs.mkdirSync;
  fs.mkdirSync = function (directory, ...args) {
    const result = mkdirSync.call(fs, directory, ...args);
    if (path.basename(String(directory)) === '.allocation') pause();
    return result;
  };
}
if (config.cut === 'during-owner-publication') {
  const writeSync = fs.writeSync;
  fs.writeSync = function (fd, buffer, offset, length, position) {
    let target;
    try { target = fs.readlinkSync('/proc/self/fd/' + fd); } catch (_) { target = ''; }
    if (!paused && target === path.join(config.registryDir, '.allocation/owner.json')) {
      const written = writeSync.call(fs, fd, buffer, offset, 1, position);
      pause();
      return written;
    }
    return writeSync.call(fs, fd, buffer, offset, length, position);
  };
}
const { createSourcePushRecoveryStore } = require(config.storeModule);
if (config.cut === 'after-claim' || config.cut === 'after-transfer') {
  const file = require.resolve(config.recoveryJournalModule);
  const leaf = require(file);
  require.cache[file].exports = { ...leaf, createPushRecoveryJournal(facade) {
    const wrapped = { ...facade };
    const method = config.cut === 'after-claim' ? 'claimIntent' : 'replaceReservation';
    const operation = facade[method];
    wrapped[method] = (...args) => { const result = operation(...args); pause(); return result; };
    return leaf.createPushRecoveryJournal(wrapped);
  } };
}
const { createSourceJournal } = require(config.journalModule);
const inputStore = createSourcePushRecoveryStore({ fsImpl: fs, commonDir: config.common,
  registryDir: config.registryDir, storeDir: config.storeDir });
const planModule = require(config.policyModule);
const plan = planModule.parsePlan(fs.readFileSync(config.planPath));
const boundPlan = inputStore.readPrivateRecoveryInput(config.planPath, 'plan');
const boundApproval = inputStore.readPrivateRecoveryInput(config.approvalPath, 'approval');
const execution = { operationId: require('crypto').randomBytes(16).toString('hex'),
  requestId: require('crypto').randomBytes(16).toString('hex'),
  requestIdentity: 'allocation-guard-fixture-' + require('crypto').randomBytes(12).toString('hex') };
const journal = createSourceJournal({ commonDir: config.common, fsImpl: fs });
const authorize = async phase => {
  if (config.cut === 'during-await' && phase === 'under-guard') {
    pause();
    await new Promise(() => {});
  }
  return { authorized: true, operationId: execution.operationId, requestIdentity: execution.requestIdentity,
    runId: plan.successor.acceptance.runId, fingerprint: plan.successor.acceptance.fingerprint };
};
const input = { plan: boundPlan, approval: boundApproval, execution, authorize,
  verifyCurrent: () => ({ predecessor: journal.inspectCurrentPush(plan.predecessor.operationId), proof: plan.nativeProof }),
  verifyTransferred: () => ({ proof: plan.nativeProof }), signal: new AbortController().signal };
journal.beginPushRecovery(input).then(handle => handle.close(), () => {});
`;
}

function launchWorker(fixture, cut) {
  const markerPath = path.join(fixture.root, `allocation-${cut}.marker`);
  const workerPath = path.join(fixture.root, `allocation-${cut}.worker.js`);
  const config = { cut, markerPath, common: fixture.common, registryDir: fixture.plan.journal.registry.path,
    storeDir: fixture.plan.journal.store.path, planPath: fixture.planPath, approvalPath: fixture.approvalPath,
    storeModule: path.resolve(__dirname, '../scripts/delivery/source-push-recovery-store.js'),
    policyModule: path.resolve(__dirname, '../scripts/delivery/source-push-recovery-policy.js'),
    recoveryJournalModule: path.resolve(__dirname, '../scripts/delivery/source-push-recovery-journal.js'),
    journalModule: path.resolve(__dirname, '../scripts/delivery/source-journal.js') };
  fs.writeFileSync(workerPath, workerSource(config), { mode: 0o600 });
  const child = fork(workerPath, [], { cwd: fixture.root, execArgv: [], env: { PATH: '/usr/bin:/bin' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const worker = { child, markerPath, exitPromise: new Promise(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', () => resolve({ code: null, signal: 'spawn-error' }));
  }) };
  workers.add(worker);
  worker.exitPromise.then(() => workers.delete(worker));
  return worker;
}

function waitForMarker(worker, witness) {
  return new Promise((resolve, reject) => {
    let settled = false, watcher;
    const finish = error => {
      if (settled) return;
      settled = true;
      watcher?.close();
      if (error) reject(error); else resolve();
    };
    const check = () => {
      witness.markerPresent = fs.existsSync(worker.markerPath);
      if (witness.markerPresent) finish();
    };
    watcher = fs.watch(path.dirname(worker.markerPath), (_event, name) => {
      if (!name || String(name) === path.basename(worker.markerPath)) check();
    });
    worker.exitPromise.then(({ code, signal }) => {
      witness.markerPresent = fs.existsSync(worker.markerPath);
      if (!witness.markerPresent) finish(new Error(`Worker exited before allocation barrier (${signal || code}).`));
    });
    check();
  });
}

test('allocation diagnostics are typed, read-only, and distinguish idle from legacy busy residue', () => {
  const common = fs.mkdtempSync(path.join(os.tmpdir(), 'allocation-status-'));
  fixtures.add({ cleanup: () => fs.rmSync(common, { recursive: true, force: true }) });
  fs.chmodSync(common, 0o700);
  const store = createSourceJournal({ commonDir: common });
  const idle = store.allocationStatus();
  expect(idle).toEqual({ version: 1, state: 'idle', busy: false, phase: 'idle', owner: null,
    ownerLiveness: 'absent', uncertain: false, authority: false });
  expect(fs.readdirSync(common)).toEqual([]);
  const pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40),
    branch: 'feature', base: 'master', baseOid: 'c'.repeat(40) };
  const operation = store.begin('merge', pin, 1, 'request', { runId: 'run', fingerprint: 'fingerprint',
    candidateTree: pin.tree, comparisonBase: pin.baseOid });
  operation.finish('rejected'); operation.close();
  const allocation = path.join(common, 'delivery-source-v1/.allocation');
  fs.mkdirSync(allocation, { mode: 0o700 });
  const before = fs.readdirSync(allocation);
  expect(store.allocationStatus()).toMatchObject({ version: 1, state: 'unknown', busy: true,
    phase: 'unknown', owner: null, ownerLiveness: 'unknown', uncertain: true, authority: false });
  expect(fs.readdirSync(allocation)).toEqual(before);
  expect(store.status()).toContainEqual(expect.objectContaining({ operationId: operation.operationId }));
  expect(() => store.begin('merge', pin, 1, 'request-2', { runId: 'run-2', fingerprint: 'fingerprint-2',
    candidateTree: pin.tree, comparisonBase: pin.baseOid })).toThrow();
  expect(fs.existsSync(allocation)).toBe(true);
  expect(fs.readdirSync(allocation)).toEqual(before);
});

test.each([
  ['after-mkdir', 'unknown'],
  ['during-owner-publication', 'unknown'],
  ['during-await', 'awaiting-authorization'],
  ['after-claim', 'claim-persisted'],
  ['after-transfer', 'reservation-transferred']
])('real child SIGKILL at %s leaves honest busy allocation status (%s)', async (cut, phase) => {
  // Authorization/native callbacks are synthetic fixture seams; the guard files, /proc liveness,
  // process pause/termination, and post-kill observations use real filesystem/process behavior.
  const witness = {
    progress: 'started',
    allocation: allocationSummary(null),
    projectedAllocation: allocationSummary(null),
    retained: allocationSummary(null),
    exit: exitSummary(null),
    markerPresent: false
  };
  let fixture, worker, failed = false;
  try {
    fixture = makeFixture();
    worker = launchWorker(fixture, cut);
    witness.progress = 'worker-launched';
    await waitForMarker(worker, witness);
    witness.progress = 'marker-observed';
    const allocation = createSourceJournal({ commonDir: fixture.common }).allocationStatus();
    witness.allocation = allocationSummary(allocation);
    witness.progress = 'allocation-observed';
    if (cut === 'after-mkdir' || cut === 'during-owner-publication') {
      expect(allocation).toMatchObject({ state: 'unknown', busy: true, phase, owner: null,
        ownerLiveness: 'unknown', uncertain: true, authority: false });
    }
    if (!['after-mkdir', 'during-owner-publication'].includes(cut)) {
      expect(allocation).toMatchObject({ state: 'present', busy: true, phase,
        owner: { pid: worker.child.pid }, ownerLiveness: 'alive', uncertain: false, authority: false });
    }
    const projection = lifecycleFor(fixture.common, fixture.checkout).status();
    witness.projectedAllocation = allocationSummary(diagnosticField(projection, 'allocationGuard'));
    witness.progress = 'projection-observed';
    expect(projection.allocationGuard).toEqual(allocation);
    expect(JSON.stringify(projection)).not.toContain('token');
    expect(fs.existsSync(path.join(fixture.plan.journal.registry.path, '.allocation'))).toBe(true);
    worker.child.kill('SIGKILL');
    witness.progress = 'child-signalled';
    const exit = await worker.exitPromise;
    witness.exit = exitSummary(exit);
    witness.progress = 'child-exited';
    expect(exit).toEqual({ code: null, signal: 'SIGKILL' });

    const retained = createSourceJournal({ commonDir: fixture.common }).allocationStatus();
    witness.retained = allocationSummary(retained);
    witness.progress = 'retained-observed';
    const unknownCut = ['after-mkdir', 'during-owner-publication'].includes(cut);
    expect(retained).toMatchObject({ state: unknownCut ? 'unknown' : 'present', busy: true,
      phase, uncertain: true, authority: false });
    if (unknownCut) expect(retained.owner).toBeNull();
    else expect(['unknown', 'different-owner']).toContain(retained.ownerLiveness);
    expect(fs.existsSync(path.join(fixture.plan.journal.registry.path, '.allocation'))).toBe(true);
    if (cut === 'during-owner-publication') {
      expect(fs.readFileSync(path.join(fixture.plan.journal.registry.path, '.allocation/owner.json'))).toEqual(Buffer.from('{'));
    }
    const history = fixture.journal.status();
    expect(history).toContainEqual(expect.objectContaining({ operationId: fixture.predecessorId }));
    witness.progress = 'assertions-complete';
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (worker) {
      if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill('SIGKILL');
      const exit = await worker.exitPromise;
      if (witness.exit.code === null && witness.exit.signal === null) witness.exit = exitSummary(exit);
    }
    if (failed) writeAllocationFailureWitness(cut, phase, witness);
  }
});

test('replaced allocation owner prevents cleanup and reports uncertainty rather than success', async () => {
  const fixture = makeFixture(), execution = fixture.execution();
  let entered, reached = false, rejectBeforeGuard;
  const guarded = new Promise((resolve, reject) => { entered = () => { reached = true; resolve(); }; rejectBeforeGuard = reject; });
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const authorize = async phase => {
    if (phase === 'under-guard') { entered(); await wait; }
    return { authorized: true, operationId: execution.operationId, requestIdentity: execution.requestIdentity,
      runId: fixture.plan.successor.acceptance.runId, fingerprint: fixture.plan.successor.acceptance.fingerprint };
  };
  const pending = fixture.journal.beginPushRecovery({ plan: fixture.boundPlan, approval: fixture.boundApproval, execution,
    authorize, verifyCurrent: fixture.verifyCurrent, verifyTransferred: fixture.verifyTransferred,
    signal: new AbortController().signal });
  pending.catch(error => { if (!reached) rejectBeforeGuard(error); });
  await guarded;
  const allocation = path.join(fixture.plan.journal.registry.path, '.allocation');
  const ownerFile = path.join(allocation, 'owner.json'), retainedOwner = path.join(allocation, 'owner.retained');
  const originalBytes = fs.readFileSync(ownerFile);
  fs.renameSync(ownerFile, retainedOwner);
  const foreignBytes = Buffer.from('{"foreign":true}');
  fs.writeFileSync(ownerFile, foreignBytes, { mode: 0o600 });
  release();
  let failure;
  try { await pending; } catch (error) { failure = error; }
  expect(failure).toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED', cleanupUncertain: true,
    recovery: { cleanupUncertain: true, lockState: 'uncertain' } });
  expect(fs.readFileSync(ownerFile)).toEqual(foreignBytes);
  expect(fs.readFileSync(retainedOwner)).toEqual(originalBytes);
  expect(fixture.journal.allocationStatus()).toMatchObject({ state: 'unknown', busy: true,
    phase: 'unknown', ownerLiveness: 'unknown', uncertain: true, authority: false });
  expect(fs.existsSync(path.join(fixture.store.pushRecoveryRoot, fixture.plan.intentId))).toBe(false);
  expect(fixture.journal.read(fixture.predecessorId).operationId).toBe(fixture.predecessorId);
});

test.each(['owner', 'phase'])('same-size %s metadata mutation during read refuses and preserves foreign bytes', async kind => {
  const fixture = makeFixture(), execution = fixture.execution();
  let entered, reached = false, rejectBeforeGuard;
  const guarded = new Promise((resolve, reject) => { entered = () => { reached = true; resolve(); }; rejectBeforeGuard = reject; });
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const authorize = async phase => {
    if (phase === 'under-guard') { entered(); await wait; }
    return { authorized: true, operationId: execution.operationId, requestIdentity: execution.requestIdentity,
      runId: fixture.plan.successor.acceptance.runId, fingerprint: fixture.plan.successor.acceptance.fingerprint };
  };
  const pending = fixture.journal.beginPushRecovery({ plan: fixture.boundPlan, approval: fixture.boundApproval, execution,
    authorize, verifyCurrent: fixture.verifyCurrent, verifyTransferred: fixture.verifyTransferred,
    signal: new AbortController().signal });
  pending.catch(error => { if (!reached) rejectBeforeGuard(error); });
  await guarded;

  const allocation = path.join(fixture.plan.journal.registry.path, '.allocation');
  const file = path.join(allocation, kind === 'owner' ? 'owner.json' : 'phase-01.json');
  const originalBytes = fs.readFileSync(file), replacement = JSON.parse(originalBytes);
  if (kind === 'owner') replacement.owner.token = 'f'.repeat(32);
  else replacement.token = 'f'.repeat(32);
  const foreignBytes = canonicalBytes(replacement);
  expect(foreignBytes.length).toBe(originalBytes.length);

  const disk = Object.create(fs);
  let mutated = false;
  disk.readSync = (fd, ...args) => {
    const bytesRead = fs.readSync(fd, ...args);
    if (!mutated && fs.readlinkSync(`/proc/self/fd/${fd}`) === file) {
      mutated = true;
      fs.writeFileSync(file, foreignBytes, { mode: 0o600 });
    }
    return bytesRead;
  };
  const observed = createSourceJournal({ commonDir: fixture.common, fsImpl: disk }).allocationStatus();
  expect(mutated).toBe(true);
  expect(observed).toMatchObject({ state: 'unknown', busy: true, phase: 'unknown',
    ownerLiveness: 'unknown', uncertain: true, authority: false });
  expect(fs.readFileSync(file)).toEqual(foreignBytes);

  release();
  let failure;
  try { await pending; } catch (error) { failure = error; }
  expect(failure).toMatchObject({ code: 'SOURCE_PUSH_RECOVERY_REFUSED', cleanupUncertain: true,
    recovery: { cleanupUncertain: true, lockState: 'uncertain' } });
  expect(fs.readFileSync(file)).toEqual(foreignBytes);
  expect(fs.existsSync(path.join(fixture.store.pushRecoveryRoot, fixture.plan.intentId))).toBe(false);
  expect(fixture.journal.read(fixture.predecessorId).operationId).toBe(fixture.predecessorId);
});
