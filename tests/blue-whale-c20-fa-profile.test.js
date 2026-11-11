'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const readline = require('node:readline');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { withCoherentSourceCut } = require('../lib/source-lease');
const { pipeline } = require('node:stream/promises');
const {
  parseArguments, runtimeBindingMatches,
  workerEngineBindingMatches, postExecutionSourceEvidence, baseReport, minimalRuntime
} = require('./helpers/blue-whale-c20-fa-profile');
const {
  validateFixtureRoot, validateEngineDirectory, collectSourceGraph,
  verifySourceGraphClosure, resolveNativeSqliteBinding, runtimeMetadata, sha256
} = require('./helpers/blue-whale-c20-fa-policy');
const { createLogicalIoMeter, decisiveTimingObserved } = require('./helpers/blue-whale-c20-fa-meter');
const { publishReportSibling, sanitizeNumericBoolean, validateReport } = require('./helpers/blue-whale-c20-fa-report');
const {
  validateSourceGraph, validateFrame, parseWorkerOutput, MAX_WORKER_OUTPUT_BYTES,
  CHILD_CLOSE_BUDGET_MS, superviseChild, waitForGroupEmpty, WORKER_PATH
} = require('./helpers/blue-whale-c20-fa-supervisor');
const { createFaFixture, closeFaFixture } = require('./helpers/blue-whale-c20-fa-fixture');

const tempRoots = [];
const retainedRoots = new Set();
const tempRootIdentities = new Map();
const activeFixtures = new Map();
const activeChildren = new Map();

function makeTempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c20-fa-profile-test-'));
  fs.chmodSync(root, 0o700);
  const stat = fs.lstatSync(root, { bigint: true });
  tempRootIdentities.set(root, { dev: String(stat.dev), ino: String(stat.ino), uid: String(stat.uid) });
  tempRoots.push(root);
  return root;
}

function closeRecordState(child) {
  const state = { record: null };
  child.once('close', (code, signal) => { state.record = { code, signal }; });
  return state;
}

function supervisionClock() {
  const active = new Set();
  const history = [];
  const schedule = (kind, callback, delay) => {
    const timer = { kind, callback, delay, unrefCalled: false, unref() { this.unrefCalled = true; } };
    active.add(timer);
    history.push(timer);
    return timer;
  };
  return {
    active,
    history,
    setTimeoutFn: (callback, delay) => schedule('timeout', callback, delay),
    setIntervalFn: (callback, delay) => schedule('interval', callback, delay),
    clearTimeoutFn: timer => { if (timer) active.delete(timer); },
    clearIntervalFn: timer => { if (timer) active.delete(timer); },
    fire(timer) { active.delete(timer); timer.callback(); },
    find(kind, delay) { return [...active].find(timer => timer.kind === kind && timer.delay === delay); }
  };
}

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 424242;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killedSignals = [];
  child.unrefCalls = 0;
  child.kill = signal => { child.killedSignals.push(signal); return true; };
  child.unref = () => { child.unrefCalls += 1; };
  return child;
}

function makeValidWorkerFrame(sourceGraph, changes = {}) {
  const binding = { pathLabel: 'BW_C20_TEST_ENGINE_DIR/restic', version: '0.19.1',
    sha256: 'a'.repeat(64), sizeBytes: 512, mode: 0o700 };
  const runtime = { platform: 'linux', architecture: 'x64', nodeVersion: process.version,
    nodeModuleAbi: process.versions.modules, opensslVersion: process.versions.openssl,
    nodeExecutableSha256: 'b'.repeat(64), nodeExecutableLabel: 'process.execPath (resolved; path omitted)',
    packageLockSha256: 'c'.repeat(64), nodePathInputCount: 0, nodePathInputsSha256: 'd'.repeat(64) };
  return { type: 'result', version: 1, ok: true, cleanupSettled: true, failureCode: null,
    result: { status: 'complete', autoGcCommandsIssued: 0 },
    execution: { profileWorkerStarted: true, engineIdentityValidated: true,
      sourceGraphFrozenBeforeMeasurement: true, sourceGraphVerifiedAfterMeasurement: true,
      captureServiceCreated: true, captureInvocations: 1, captureReturns: 1,
      coherentSourceCutAttempts: 1, coherentSourceCutAcquired: true, realStageInvocations: 1,
      resticRepositoriesCreated: 2, resticCommandCount: 4, namedWriterLaunches: 1,
      namedWriterSettlements: 1, fixturesCreated: 2 },
    engine: { before: binding, after: binding, stable: true },
    runtime: { before: runtime, after: runtime, stable: true }, sourceGraph, ...changes };
}

function flushMicrotasks() {
  return Promise.resolve().then(() => Promise.resolve()).then(() => Promise.resolve());
}

function conditionWait(listOwnedGroup) {
  let now = 0, callback = null, cleared = 0;
  const pending = waitForGroupEmpty({ pid: 123 }, 100, { listOwnedGroup, now: () => now,
    setIntervalFn: value => { callback = value; return { timer: true }; },
    clearIntervalFn: timer => { if (timer?.timer) cleared += 1; } });
  return { pending, expire: () => { now = 101; callback(); }, get cleared() { return cleared; } };
}

function startFakeSupervision({ identityFailure = false, survivors = false } = {}) {
  const child = fakeChild();
  const clock = supervisionClock();
  const identity = { pid: child.pid, bootId: '01234567-89ab-cdef-0123-456789abcdef', startTicks: '1', session: child.pid };
  const dependencies = {
    readLeaderIdentity: () => { if (identityFailure) throw new Error('test-only identity refusal'); return identity; },
    readRssBytes: () => null,
    listOwnedGroup: () => survivors ? [child.pid, child.pid + 1] : [],
    signalOwnedGroup: (_identity, signal) => { child.killedSignals.push(signal); return true; },
    waitForGroupEmpty: async () => !survivors,
    childCloseBudgetMs: CHILD_CLOSE_BUDGET_MS,
    groupTermGraceMs: 5,
    groupSettleBudgetMs: 5,
    setTimeoutFn: clock.setTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    clearIntervalFn: clock.clearIntervalFn
  };
  let result = null;
  let settled = false;
  const pending = superviseChild(child, {
    totalBudgetMs: 120001, dependencies
  }).then(value => { result = value; settled = true; return value; });
  return { child, clock, dependencies, identity, pending, get result() { return result; }, get settled() { return settled; } };
}

async function drainUnclosedFakeChild(run) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await flushMicrotasks();
    const closeTimer = run.clock.find('timeout', run.dependencies.childCloseBudgetMs);
    if (!closeTimer) continue;
    run.clock.fire(closeTimer);
  }
  await flushMicrotasks();
  if (!run.settled) throw new Error('bounded supervisor fake did not settle');
  return run.result;
}

async function writeChildOutput(child, text) {
  const stdoutEnded = once(child.stdout, 'end');
  child.stdout.end(text);
  await stdoutEnded;
  const stderrEnded = once(child.stderr, 'end');
  child.stderr.end();
  await stderrEnded;
}

async function waitForWriterReady(child, timeoutMs = 5000) {
  const reader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    const [line] = await once(reader, 'line', { signal: AbortSignal.timeout(timeoutMs) });
    if (!line.startsWith('READY ')) throw new Error('writer protocol invalid');
    const readiness = JSON.parse(line.slice('READY '.length));
    if (Object.keys(readiness).sort().join(',') !==
        'keepAliveReferenced,sharedLeaseHeld,sigintHandlers,sigtermHandlers' ||
        readiness.keepAliveReferenced !== true || readiness.sharedLeaseHeld !== true ||
        !Number.isSafeInteger(readiness.sigtermHandlers) || readiness.sigtermHandlers < 1 ||
        !Number.isSafeInteger(readiness.sigintHandlers) || readiness.sigintHandlers < 1) {
      throw new Error('writer readiness invalid');
    }
    return readiness;
  } finally { reader.close(); }
}

async function waitForActualChildClose(child, state, timeoutMs = 3000) {
  if (state.record) return state.record;
  const [code, signal] = await once(child, 'close', { signal: AbortSignal.timeout(timeoutMs) });
  return state.record || { code, signal };
}

function removeOwnedTempRoot(root) {
  const expected = tempRootIdentities.get(root);
  const stat = fs.lstatSync(root, { bigint: true });
  if (!expected || stat.isSymbolicLink() || !stat.isDirectory() || String(stat.dev) !== expected.dev ||
      String(stat.ino) !== expected.ino || String(stat.uid) !== expected.uid || fs.realpathSync(root) !== root) {
    throw new Error('C20_FA_TEST_ROOT_OWNERSHIP_INVALID');
  }
  fs.rmSync(root, { recursive: true });
  tempRootIdentities.delete(root);
}

afterEach(async () => {
  while (tempRoots.length) {
    const root = tempRoots.pop();
    const childState = activeChildren.get(root);
    let childSettled = true;
    if (childState) {
      if (!childState.state.record) {
        try { childState.child.kill('SIGKILL'); } catch (_) {}
        try { await waitForActualChildClose(childState.child, childState.state); }
        catch (_) { childSettled = false; }
      }
      if (childSettled) activeChildren.delete(root);
    }
    const fixture = activeFixtures.get(root);
    let fixtureClosed = fixture === undefined;
    if (fixture && childSettled) {
      try { fixtureClosed = closeFaFixture(fixture) === true; }
      catch (_) { fixtureClosed = false; }
      if (fixtureClosed) activeFixtures.delete(root);
    }
    if (!childSettled || !fixtureClosed || retainedRoots.has(root)) retainedRoots.add(root);
    else removeOwnedTempRoot(root);
  }
});

describe('C20-Fa runner input and publication policy', () => {
  test('requires one explicit fixture root and never turns native input absence into a skip', () => {
    expect(parseArguments(['--fixture-root', '/private/fixture-root'])).toEqual({ fixtureRoot: '/private/fixture-root' });
    expect(() => parseArguments([])).toThrow(expect.objectContaining({ code: 'C20_FA_USAGE_INVALID' }));
    expect(() => parseArguments(['--fixture-root', '/a', '--other'])).toThrow(expect.objectContaining({ code: 'C20_FA_USAGE_INVALID' }));
    expect(() => validateEngineDirectory(path.join(makeTempRoot(), 'missing')))
      .toThrow(expect.objectContaining({ code: 'C20_FA_ENGINE_DIR_INVALID' }));
  });

  test('fixture root must be canonical, owner-private, and empty', () => {
    const root = makeTempRoot();
    const fixtureRoot = path.join(root, 'fixtures');
    fs.mkdirSync(fixtureRoot, { mode: 0o700 });
    expect(validateFixtureRoot(fixtureRoot).path).toBe(fixtureRoot);
    fs.writeFileSync(path.join(fixtureRoot, 'foreign'), 'keep', { mode: 0o600 });
    expect(() => validateFixtureRoot(fixtureRoot)).toThrow(expect.objectContaining({ code: 'C20_FA_FIXTURE_ROOT_NOT_EMPTY' }));
  });

  test('configured but corrupt Restic binary is rejected by pinned SHA before version execution', () => {
    const root = makeTempRoot();
    const engineDir = path.join(root, 'engine');
    fs.mkdirSync(engineDir, { mode: 0o700 });
    fs.writeFileSync(path.join(engineDir, 'restic'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    expect(() => validateEngineDirectory(engineDir)).toThrow(expect.objectContaining({ code: 'C20_FA_ENGINE_HASH_MISMATCH' }));
  });

  test('numeric and boolean fixture summaries cannot carry fixture text or paths', () => {
    expect(sanitizeNumericBoolean({ files: 12, verified: true, categories: { notes: 4, media: 2 } }))
      .toEqual({ files: 12, verified: true, categories: { notes: 4, media: 2 } });
    expect(() => sanitizeNumericBoolean({ fixture: '/private/data' })).toThrow(
      expect.objectContaining({ code: 'C20_FA_STAGED_DATASET_INVALID' }));
  });

  test('report is exclusive, mode 0600, and contains only relative source identities', () => {
    const parent = makeTempRoot();
    const fixtureRoot = path.join(parent, 'fixtures');
    fs.mkdirSync(fixtureRoot, { mode: 0o700 });
    const report = {
      schemaVersion: 1, milestone: 'C20-Fa', authority: false, fullRun: false,
      receiptPublished: false, productionActivated: false, ciAcceptanceClaimed: false,
      outcome: 'failed-or-incomplete', failureCode: 'C20_FA_WORKER_FAILED',
      sourceGraph: { complete: true, sha256: 'a'.repeat(64), entryCount: 1,
        entries: [{ relativePath: 'tests/helpers/blue-whale-c20-fa-worker.js', sha256: 'b'.repeat(64), sizeBytes: 17 }] }
    };
    const published = publishReportSibling(fixtureRoot, report, '0123456789abcdef');
    const reportPath = path.join(parent, published.fileName);
    const stat = fs.lstatSync(reportPath);
    const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    expect(published.mode).toBe('0600');
    expect(stat.mode & 0o777).toBe(0o600);
    expect(stat.nlink).toBe(1);
    expect(parsed.sourceGraph.entries[0].relativePath).toBe('tests/helpers/blue-whale-c20-fa-worker.js');
    expect(fs.readFileSync(reportPath, 'utf8')).not.toContain(parent);
    expect(() => publishReportSibling(fixtureRoot, report, '0123456789abcdef'))
      .toThrow(expect.objectContaining({ code: 'C20_FA_REPORT_WRITE_FAILED' }));
  });
});

describe('C20-Fa scoped delegated filesystem meter', () => {
  test('counts source and scratch sync/stream bytes while delegating actual filesystem operations', async () => {
    const base = makeTempRoot();
    const roots = ['N', 'R', 'T', 'A'].map(name => {
      const directory = path.join(base, name);
      fs.mkdirSync(directory, { mode: 0o700 });
      return directory;
    });
    const scratch = path.join(base, 'scratch');
    fs.mkdirSync(scratch, { mode: 0o700 });
    const sourceFile = path.join(roots[0], 'input.bin');
    const scratchFile = path.join(scratch, 'copy.bin');
    const content = Buffer.from('actual scoped filesystem meter\n');
    const meter = createLogicalIoMeter({ sourceRoots: roots, scratchRoot: scratch });
    meter.install();
    try {
      fs.writeFileSync(sourceFile, content, { mode: 0o600 });
      expect(fs.readFileSync(sourceFile)).toEqual(content);
      await pipeline(fs.createReadStream(sourceFile), fs.createWriteStream(scratchFile, { mode: 0o600 }));
      expect(fs.readFileSync(scratchFile)).toEqual(content);
    } finally { meter.restore(); }
    const measured = meter.snapshot();
    expect(measured.logicalFileContentReads.sourceBytes).toBe(content.length * 2);
    expect(measured.logicalFileContentWrites.sourceBytes).toBe(content.length);
    expect(measured.logicalFileContentWrites.ownedScratchBytes).toBe(content.length);
    expect(measured.logicalFileContentReads.ownedScratchBytes).toBe(content.length);
    expect(measured.observedApiCalls.readStreamChunks).toBeGreaterThan(0);
    expect(measured.observedApiCalls.writeStreamChunks).toBeGreaterThan(0);
    expect(measured.physicalIoBytes).toBeNull();
    expect(measured.complete).toBe(true);
    expect(measured.apiCoverage.synchronousFileApis).toBe(true);
    expect(measured.apiCoverage.nodeReadWriteStreams).toBe(true);
  });

  test('missing required stream API, private-copy role, or scratch sample cannot be a complete measurement', () => {
    const base = makeTempRoot();
    const roots = ['N', 'R', 'T', 'A'].map(name => {
      const directory = path.join(base, name);
      fs.mkdirSync(directory, { mode: 0o700 });
      return directory;
    });
    const scratch = path.join(base, 'scratch');
    fs.mkdirSync(scratch, { mode: 0o700 });
    const incompleteFs = new Proxy({}, {
      get(target, key) {
        if (Object.hasOwn(target, key)) return target[key];
        return key === 'createReadStream' ? undefined : fs[key];
      },
      set(target, key, value) { target[key] = value; return true; }
    });
    const missingApi = createLogicalIoMeter({ fsImpl: incompleteFs, sourceRoots: roots, scratchRoot: scratch });
    missingApi.install();
    missingApi.restore();
    expect(missingApi.snapshot().complete).toBe(false);
    expect(missingApi.snapshot().apiCoverage.nodeReadWriteStreams).toBe(false);
    expect(missingApi.privateSnapshotSummary()).toEqual(expect.objectContaining({ complete: false, totalBytes: null }));

    const snapshotFile = path.join(scratch, 'private-copy.sqlite');
    fs.writeFileSync(snapshotFile, 'private snapshot bytes', { mode: 0o600 });
    expect(() => missingApi.recordPrivateSnapshot('unrecognized-copy-role', snapshotFile, 1, 'backup-api'))
      .toThrow(expect.objectContaining({ code: 'C20_FA_PRIVATE_SNAPSHOT_MEASUREMENT_INVALID' }));
    expect(missingApi.privateSnapshotSummary().complete).toBe(false);

    const samplingFailure = createLogicalIoMeter({ sourceRoots: roots, scratchRoot: scratch });
    samplingFailure.startScratchSampler();
    fs.rmSync(scratch, { recursive: true });
    samplingFailure.stopScratchSampler();
    expect(samplingFailure.snapshot().scratchHighwater.sampledRegularFileSizeHighwaterBytes).toBeNull();
    expect(samplingFailure.snapshot().complete).toBe(false);
  });

  test('filesystem restoration failure invalidates the measurement scope', () => {
    const base = makeTempRoot();
    const roots = ['N', 'R', 'T', 'A'].map(name => {
      const directory = path.join(base, name);
      fs.mkdirSync(directory, { mode: 0o700 });
      return directory;
    });
    const scratch = path.join(base, 'scratch');
    fs.mkdirSync(scratch, { mode: 0o700 });
    const overrides = new Map();
    let refuseRestore = false;
    const overlayFs = new Proxy({}, {
      get(_target, key) { return overrides.has(key) ? overrides.get(key) : fs[key]; },
      set(_target, key, value) {
        if (refuseRestore && key === 'readSync' && value === fs.readSync) return false;
        overrides.set(key, value);
        return true;
      }
    });
    const meter = createLogicalIoMeter({ fsImpl: overlayFs, sourceRoots: roots, scratchRoot: scratch });
    meter.install();
    refuseRestore = true;
    expect(() => meter.restore()).toThrow(expect.objectContaining({ code: 'C20_FA_MEASUREMENT_SCOPE_RESTORE_FAILED' }));
    expect(meter.snapshot().complete).toBe(false);
  });
});

test('decisive capture timing requires the full source-cut and repository observations', () => {
  const timing = {
    captureWallMs: 1, coherentSourceCutPortWallMs: 2, exclusiveCutCallbackMs: 3,
    sourceCutAndStagingPhaseMs: 4, postCutRepositoryWorkMs: 5, sourceCutEntered: true,
    sourceCutCallSettled: true,
    phaseElapsedMs: {
      privateAuthoritySnapshotSetup: 1, selectiveAndLogicalAuthorityStaging: 1,
      structuralRepositoryVerification: 1, nativeSnapshotInspection: 1, independentNativeReadback: 1
    }
  };
  expect(decisiveTimingObserved(timing)).toBe(true);
  const missingReadback = { ...timing, phaseElapsedMs: { ...timing.phaseElapsedMs, independentNativeReadback: null } };
  expect(decisiveTimingObserved(missingReadback)).toBe(false);
  expect(decisiveTimingObserved({ ...timing, sourceCutCallSettled: false })).toBe(false);
  expect(decisiveTimingObserved({ ...timing, captureWallMs: null })).toBe(false);
});

const GRAPH_PATHS = [
  'tests/helpers/blue-whale-c20-fa-worker.js',
  'tests/helpers/blue-whale-c20-fa-policy.js',
  'tests/helpers/blue-whale-c20-fa-supervisor.js'
];

function collectedGraph() {
  return collectSourceGraph({ cache: {}, explicitPaths: GRAPH_PATHS });
}

function graphWithEntries(graph, entries) {
  const sortedEntries = [...entries].sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  return { ...graph, entries: sortedEntries, entryCount: sortedEntries.length,
    sha256: sha256(Buffer.from(JSON.stringify(sortedEntries))) };
}

function workerFrame(sourceGraph, { ok = true, failureCode = null, cleanupSettled = true } = {}) {
  const binding = { pathLabel: 'BW_C20_TEST_ENGINE_DIR/restic', version: '0.19.1',
    sha256: 'a'.repeat(64), sizeBytes: 512, mode: 0o700 };
  const runtime = { platform: 'linux', architecture: 'x64', nodeVersion: process.version,
    nodeModuleAbi: process.versions.modules, opensslVersion: process.versions.openssl,
    nodeExecutableSha256: 'b'.repeat(64), nodeExecutableLabel: 'process.execPath (resolved; path omitted)',
    packageLockSha256: 'c'.repeat(64), nodePathInputCount: 0, nodePathInputsSha256: 'd'.repeat(64) };
  return {
    type: 'result', version: 1, ok, cleanupSettled, failureCode,
    result: { status: ok ? 'complete' : 'failed-or-incomplete', autoGcCommandsIssued: 0 },
    execution: { profileWorkerStarted: true, engineIdentityValidated: true,
      sourceGraphFrozenBeforeMeasurement: true, sourceGraphVerifiedAfterMeasurement: true,
      captureServiceCreated: true, captureInvocations: 1, captureReturns: ok ? 1 : 0,
      coherentSourceCutAttempts: 1, coherentSourceCutAcquired: true, realStageInvocations: 1,
      resticRepositoriesCreated: 2, resticCommandCount: 4, namedWriterLaunches: 1,
      namedWriterSettlements: 1, fixturesCreated: 2 },
    engine: { before: binding, after: binding, stable: true },
    runtime: { before: runtime, after: runtime, stable: true },
    sourceGraph
  };
}

test('collected source graph closure preserves the fixed frame schema and relative identities', () => {
  const before = collectedGraph();
  const after = collectedGraph();
  const graph = verifySourceGraphClosure(before, after);
  const expectedKeys = ['schemaVersion', 'complete', 'verifiedForExecution', 'entries', 'sha256',
    'entryCount', 'preMeasurementSha256', 'postMeasurementSha256', 'lazyInputs', 'lazyInputCount',
    'lazyInputSha256', 'moduleLoadHashingOverheadMs', 'moduleLoadBound', 'failureCode'];
  expect(Object.keys(graph).sort()).toEqual(expectedKeys.sort());
  expect(graph.complete).toBe(true);
  expect(graph.verifiedForExecution).toBe(true);
  expect(validateSourceGraph(graph)).toBe(true);
  expect(graph.entries.length).toBe(before.entries.length);
  expect(graph.entries.every(entry => !path.isAbsolute(entry.relativePath) && /^[0-9a-f]{64}$/.test(entry.sha256))).toBe(true);
  expect(validateFrame(workerFrame(graph))).toEqual(expect.objectContaining({ ok: true, sourceGraph: graph }));
});

test('fixed source closure rejects a changed worker input and an unexpected module', () => {
  const before = collectedGraph();
  const workerPath = 'tests/helpers/blue-whale-c20-fa-worker.js';
  const workerEntry = before.entries.find(entry => entry.relativePath === workerPath);
  expect(workerEntry).toBeDefined();

  const changedEntries = before.entries.map(entry => entry.relativePath === workerPath
    ? { ...entry, sha256: 'e'.repeat(64), sizeBytes: entry.sizeBytes + 1 } : entry);
  const changed = verifySourceGraphClosure(before, graphWithEntries(before, changedEntries));
  expect(changed.verifiedForExecution).toBe(false);
  expect(changed.failureCode).toBe('C20_FA_SOURCE_GRAPH_INVALID');

  const unexpectedEntries = [...before.entries, {
    relativePath: 'tests/helpers/blue-whale-c20-fa-unexpected.js', sha256: 'f'.repeat(64), sizeBytes: 1
  }];
  const unexpected = verifySourceGraphClosure(before, graphWithEntries(before, unexpectedEntries));
  expect(unexpected.verifiedForExecution).toBe(false);
  expect(unexpected.failureCode).toBe('C20_FA_SOURCE_GRAPH_INVALID');
});

test('worker native engine and runtime bindings reject worker-only changes', () => {
  const parentRuntime = { nodeVersion: process.version, nodeExecutableSha256: 'a'.repeat(64),
    packageLockSha256: 'b'.repeat(64) };
  const workerRuntime = { stable: true,
    before: { ...parentRuntime, platform: 'linux' }, after: { ...parentRuntime, platform: 'linux' } };
  expect(runtimeBindingMatches(parentRuntime, workerRuntime)).toBe(true);
  expect(runtimeBindingMatches(parentRuntime, { ...workerRuntime,
    after: { ...workerRuntime.after, nodeExecutableSha256: 'c'.repeat(64) } })).toBe(false);

  const parentEngine = { binarySha256: 'd'.repeat(64), version: '0.19.1', sizeBytes: 512, mode: 0o700 };
  const workerEngine = { stable: true,
    before: { sha256: parentEngine.binarySha256, version: parentEngine.version },
    after: { sha256: parentEngine.binarySha256, version: parentEngine.version } };
  expect(workerEngineBindingMatches(parentEngine, workerEngine)).toBe(true);
  expect(workerEngineBindingMatches(parentEngine, { ...workerEngine,
    after: { ...workerEngine.after, sha256: 'e'.repeat(64) } })).toBe(false);
});

test('post-execution graph failure retains the safe supervisor result and both source snapshots', () => {
  const before = collectedGraph();
  const workerGraph = verifySourceGraphClosure(before, collectedGraph());
  const changedEntries = before.entries.map((entry, index) => index === 0
    ? { ...entry, sha256: 'f'.repeat(64), sizeBytes: entry.sizeBytes + 1 } : entry);
  const after = graphWithEntries(before, changedEntries);
  const evidence = postExecutionSourceEvidence(before, workerGraph, after);
  expect(evidence).toEqual(expect.objectContaining({ complete: false, verifiedForExecution: false,
    preExecution: before, workerReported: workerGraph, postExecution: after,
    failureCode: 'C20_FA_SOURCE_GRAPH_INVALID' }));

  const frame = workerFrame(workerGraph, { ok: false, failureCode: 'C20_FA_SOURCE_GRAPH_INVALID' });
  const supervisor = { started: true, ok: false, failureCode: 'C20_FA_SOURCE_GRAPH_INVALID',
    childExitCode: 1, childSignal: null, childCloseObserved: true, ownedProcessGroupVerified: true,
    ownedProcessGroupQuiescent: true, hadOwnedGroupSurvivors: false, cleanupSettled: true,
    workerWallMs: 12, supervisorSampledWorkerPeakRssBytes: 1024, supervisorRssSampleCount: 1,
    workerRssScope: 'supervised Node worker PID only; excludes Restic and all descendants', frame };
  const report = baseReport({ failureCode: 'C20_FA_SOURCE_GRAPH_INVALID', sourceGraph: evidence,
    runtime: minimalRuntime(), engine: { pathLabel: 'BW_C20_TEST_ENGINE_DIR/restic',
      version: '0.19.1', binarySha256: 'd'.repeat(64), sizeBytes: 512, mode: 0o700 },
    supervisor, runRootRetained: true, runRootToken: 'run-0123456789abcdef' });
  expect(report.workerSupervision.ok).toBe(false);
  expect(report.result.status).toBe('failed-or-incomplete');
  expect(report.sourceGraph.preExecution).toEqual(before);
  expect(report.sourceGraph.postExecution).toEqual(after);
  expect(validateReport(report)).toBe(report);
});

test('report validation refuses raw paths, fixture canaries, error text, and environment dumps', () => {
  const required = { authority: false, fullRun: false, receiptPublished: false,
    productionActivated: false, ciAcceptanceClaimed: false };
  expect(() => validateReport({ ...required, rawError: 'ENOENT /private/fixture' }))
    .toThrow(expect.objectContaining({ code: 'C20_FA_REPORT_WRITE_FAILED' }));
  expect(() => validateReport({ ...required, detail: 'FA_TEST_SETUP_TOKEN_CANARY_NEVER_EXPORT' }))
    .toThrow(expect.objectContaining({ code: 'C20_FA_REPORT_WRITE_FAILED' }));
  expect(() => validateReport({ ...required, env: { PATH: '/private/bin' } }))
    .toThrow(expect.objectContaining({ code: 'C20_FA_REPORT_WRITE_FAILED' }));
  expect(validateReport({ ...required, limits: { ownerApprovedDeploymentEnvelope: false } })
    .limits.ownerApprovedDeploymentEnvelope).toBe(false);
  expect(() => validateReport({ ...required, limits: { ownerApprovedDeploymentEnvelope: 'false' } }))
    .toThrow(expect.objectContaining({ code: 'C20_FA_REPORT_WRITE_FAILED' }));
});

test('preflight, complete, and post-execution reports serialize safely with the typed envelope allowance', () => {
  const root = makeTempRoot();
  const fixtureRoot = path.join(root, 'fixtures');
  fs.mkdirSync(fixtureRoot, { mode: 0o700 });
  const runtime = runtimeMetadata();
  const nativeBinding = resolveNativeSqliteBinding();
  expect(runtime.nativeSqliteBinding).toEqual(expect.objectContaining({
    relativePath: nativeBinding.relativePath,
    sha256: sha256(fs.readFileSync(nativeBinding.path)), sizeBytes: fs.statSync(nativeBinding.path).size
  }));
  expect(path.isAbsolute(runtime.nativeSqliteBinding.relativePath)).toBe(false);
  expect(fs.realpathSync(nativeBinding.path)).toBe(nativeBinding.path);
  const sourceGraph = verifySourceGraphClosure(collectSourceGraph(), collectSourceGraph());
  const engine = { pathLabel: 'BW_C20_TEST_ENGINE_DIR/restic', version: '0.19.1',
    binarySha256: 'a'.repeat(64), sizeBytes: 512, mode: 0o700 };
  const successFrame = workerFrame(sourceGraph);
  const failedFrame = workerFrame(sourceGraph, { ok: false, failureCode: 'C20_FA_SOURCE_GRAPH_INVALID' });
  const supervisor = (frame, ok) => ({ started: true, ok,
    failureCode: ok ? null : 'C20_FA_SOURCE_GRAPH_INVALID', childExitCode: ok ? 0 : 1,
    childSignal: null, childCloseObserved: true, ownedProcessGroupVerified: true,
    ownedProcessGroupQuiescent: true, hadOwnedGroupSurvivors: false, cleanupSettled: true,
    workerWallMs: 42, supervisorSampledWorkerPeakRssBytes: 1024, supervisorRssSampleCount: 1,
    workerRssScope: 'supervised Node worker PID only; excludes Restic and all descendants', frame });
  const successReport = baseReport({ failureCode: null, sourceGraph, runtime, engine,
    supervisor: supervisor(successFrame, true), runRootRetained: false, runRootToken: 'run-0123456789abcdef' });
  const preflightReport = baseReport({ failureCode: 'C20_FA_ENGINE_DIR_REQUIRED', sourceGraph,
    runtime, engine: null, supervisor: null, runRootRetained: false, runRootToken: null });
  const changedEntries = sourceGraph.entries.map((entry, index) => index === 0
    ? { ...entry, sha256: 'f'.repeat(64), sizeBytes: entry.sizeBytes + 1 } : entry);
  const changedGraph = graphWithEntries(sourceGraph, changedEntries);
  const postExecutionGraph = postExecutionSourceEvidence(sourceGraph, sourceGraph, changedGraph);
  const postExecutionReport = baseReport({ failureCode: 'C20_FA_SOURCE_GRAPH_INVALID',
    sourceGraph: postExecutionGraph, runtime, engine, supervisor: supervisor(failedFrame, false),
    runRootRetained: true, runRootToken: 'run-fedcba9876543210' });

  const reports = [
    ['0000000000000001', preflightReport],
    ['0000000000000002', successReport],
    ['0000000000000003', postExecutionReport]
  ];
  for (const [nonce, report] of reports) {
    const published = publishReportSibling(fixtureRoot, report, nonce);
    const reportPath = path.join(root, published.fileName);
    const bytes = fs.readFileSync(reportPath, 'utf8');
    const parsed = JSON.parse(bytes);
    expect(validateReport(parsed)).toEqual(parsed);
    expect(bytes).not.toContain(root);
    expect(bytes).not.toContain('FA_TEST_SETUP_TOKEN_CANARY_NEVER_EXPORT');
  }
  expect(preflightReport.outcome).toBe('failed-or-incomplete');
  expect(successReport.outcome).toBe('bounded-measurement-observation');
  expect(successReport.limits.ownerApprovedDeploymentEnvelope).toBe(false);
  expect(postExecutionReport.sourceGraph.preExecution).toEqual(sourceGraph);
  expect(postExecutionReport.sourceGraph.postExecution).toEqual(changedGraph);
  expect(postExecutionReport.workerSupervision.ok).toBe(false);
  expect(postExecutionReport.result.status).toBe('failed-or-incomplete');
});

test('supervisor accepts a complete worker frame only after close and empty group verification', async () => {
  const sourceGraph = verifySourceGraphClosure(collectSourceGraph({ cache: {}, explicitPaths: GRAPH_PATHS }),
    collectSourceGraph({ cache: {}, explicitPaths: GRAPH_PATHS }));
  const frame = makeValidWorkerFrame(sourceGraph);
  expect(validateFrame(frame)).toBe(frame);
  const child = fakeChild();
  const clock = supervisionClock();
  const identity = { pid: child.pid, bootId: '01234567-89ab-cdef-0123-456789abcdef', startTicks: '1', session: child.pid };
  const resultPromise = superviseChild(child, { totalBudgetMs: 120001, dependencies: {
    readLeaderIdentity: () => identity,
    readRssBytes: () => null,
    listOwnedGroup: () => [],
    signalOwnedGroup: () => true,
    waitForGroupEmpty: async () => true,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn
  } });
  child.emit('spawn');
  await writeChildOutput(child, `${JSON.stringify(frame)}\n`);
  child.emit('close', 0, null);
  const result = await resultPromise;
  expect(result).toEqual(expect.objectContaining({ ok: true, failureCode: null,
    childExitCode: 0, childSignal: null, childCloseObserved: true,
    ownedProcessGroupQuiescent: true, hadOwnedGroupSurvivors: false, cleanupSettled: true,
    supervisorSampledWorkerPeakRssBytes: null, supervisorRssSampleCount: 0 }));
  expect(clock.active.size).toBe(0);
});

test('owned process-group condition wait disposes its interval on empty, probe-error, and expiry exits', async () => {
  const empty = conditionWait(() => []);
  await expect(empty.pending).resolves.toBe(true);
  expect(empty.cleared).toBe(1);

  const failedProbe = conditionWait(() => { throw new Error('test-only proc observation failure'); });
  await expect(failedProbe.pending).resolves.toBe(false);
  expect(failedProbe.cleared).toBe(1);

  const expired = conditionWait(() => [123]);
  expired.expire();
  await expect(expired.pending).resolves.toBe(false);
  expect(expired.cleared).toBe(1);
});

test('malformed, oversized, and contradictory worker frames are rejected', async () => {
  const graph = verifySourceGraphClosure(collectSourceGraph({ cache: {}, explicitPaths: GRAPH_PATHS }),
    collectSourceGraph({ cache: {}, explicitPaths: GRAPH_PATHS }));
  const valid = makeValidWorkerFrame(graph);
  expect(() => validateFrame({ ...valid, ok: true, failureCode: 'C20_FA_WORKER_FAILED' }))
    .toThrow(expect.objectContaining({ code: 'C20_FA_WORKER_PROTOCOL_INVALID' }));
  expect(() => validateFrame({ ...valid, ok: true, cleanupSettled: false }))
    .toThrow(expect.objectContaining({ code: 'C20_FA_WORKER_PROTOCOL_INVALID' }));
  expect(() => validateFrame({ ...valid, ok: false, failureCode: null }))
    .toThrow(expect.objectContaining({ code: 'C20_FA_WORKER_PROTOCOL_INVALID' }));
  expect(() => parseWorkerOutput([Buffer.from('not-json\n')], Buffer.byteLength('not-json\n')))
    .toThrow(expect.objectContaining({ code: 'C20_FA_WORKER_PROTOCOL_INVALID' }));
  expect(() => parseWorkerOutput([Buffer.from('x')], MAX_WORKER_OUTPUT_BYTES + 1))
    .toThrow(expect.objectContaining({ code: 'C20_FA_WORKER_PROTOCOL_INVALID' }));

  const run = startFakeSupervision();
  run.child.emit('spawn');
  await writeChildOutput(run.child, 'not-json\n');
  run.child.emit('close', 1, null);
  const result = await run.pending;
  expect(result).toEqual(expect.objectContaining({ ok: false, failureCode: 'C20_FA_WORKER_PROTOCOL_INVALID',
    childCloseObserved: true, cleanupSettled: false }));
  expect(run.clock.active.size).toBe(0);
});

test('worker timeout with an inherited-pipe survivor is bounded and unreferences destroyed pipes', async () => {
  const run = startFakeSupervision({ survivors: true });
  run.child.emit('spawn');
  const deadline = run.clock.find('timeout', 120001);
  expect(deadline).toBeDefined();
  run.clock.fire(deadline);
  const result = await drainUnclosedFakeChild(run);
  expect(result).toEqual(expect.objectContaining({ ok: false, failureCode: 'C20_FA_WORKER_TIMEOUT',
    childCloseObserved: false, ownedProcessGroupVerified: true,
    ownedProcessGroupQuiescent: false, hadOwnedGroupSurvivors: true, cleanupSettled: false }));
  expect(run.child.killedSignals).toEqual(expect.arrayContaining(['SIGTERM', 'SIGKILL']));
  expect(run.child.unrefCalls).toBeGreaterThan(0);
  expect(run.child.stdout.destroyed).toBe(true);
  expect(run.child.stderr.destroyed).toBe(true);
  expect(run.clock.active.size).toBe(0);
});

test('failed owned-group verification cannot be reported as settled cleanup', async () => {
  const run = startFakeSupervision({ identityFailure: true });
  run.child.emit('spawn');
  const result = await drainUnclosedFakeChild(run);
  expect(result).toEqual(expect.objectContaining({ ok: false, failureCode: 'C20_FA_OWNED_GROUP_UNSETTLED',
    childCloseObserved: false, ownedProcessGroupVerified: false,
    ownedProcessGroupQuiescent: false, cleanupSettled: false }));
  expect(run.child.killedSignals).toEqual(expect.arrayContaining(['SIGTERM', 'SIGKILL']));
  expect(run.child.unrefCalls).toBeGreaterThan(0);
  expect(run.child.stdout.destroyed).toBe(true);
  expect(run.child.stderr.destroyed).toBe(true);
  expect(run.clock.active.size).toBe(0);
});

test('worker READY reader accepts a bounded fragmented frame and disposes lifecycle listeners', async () => {
  let readReady;
  jest.isolateModules(() => { readReady = require('./helpers/blue-whale-c20-fa-worker').waitWriterReady; });
  const child = fakeChild();
  const readiness = { sigtermHandlers: 1, sigintHandlers: 1,
    keepAliveReferenced: true, sharedLeaseHeld: true };
  try {
    const pending = readReady(child);
    child.stdout.write('READY ');
    child.stdout.write(`${JSON.stringify(readiness)}\n`);
    await expect(pending).resolves.toEqual(readiness);
    expect(child.listenerCount('close')).toBe(0);
    expect(child.listenerCount('error')).toBe(0);
  } finally { child.stdout.destroy(); child.stderr.destroy(); }
});

test('READY witnesses installed signal handlers and referenced keepalive while real shared lease is held', async () => {
  const root = makeTempRoot();
  const fixture = createFaFixture(path.join(root, 'installation'), { workload: 'baseline' });
  activeFixtures.set(root, fixture);
  const child = fixture.session.launchWriter('server', [WORKER_PATH, '--hold-source-writer'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const state = closeRecordState(child);
  activeChildren.set(root, { child, state });

  const readiness = await waitForWriterReady(child);
  expect(readiness.keepAliveReferenced).toBe(true);
  expect(readiness.sharedLeaseHeld).toBe(true);
  expect(readiness.sigtermHandlers).toBe(1);
  expect(readiness.sigintHandlers).toBe(1);
  expect(child.exitCode).toBeNull();
  await expect(withCoherentSourceCut({ session: fixture.session, limits: { maxDurationMs: 10000 } },
    async () => true)).rejects.toMatchObject({ code: 'SOURCE_LEASE_BUSY' });
  child.kill('SIGTERM');
  const closed = await waitForActualChildClose(child, state, 5000);
  expect(closed.code).toBe(0);
  expect(closed.signal).toBeNull();
  activeChildren.delete(root);

  const reacquired = await withCoherentSourceCut({ session: fixture.session, limits: { maxDurationMs: 10000 } },
    async ({ sourcePaths, cutoff }) => Boolean(sourcePaths.N && Number.isSafeInteger(cutoff)));
  expect(reacquired).toBe(true);
  expect(closeFaFixture(fixture)).toBe(true);
  activeFixtures.delete(root);
});

test('early baseline failure aggregates partial auto-GC evidence without masking the original code', () => {
  let aggregate;
  jest.isolateModules(() => {
    aggregate = require('./helpers/blue-whale-c20-fa-worker').aggregateAutoGcCommands;
  });
  expect(aggregate({ baselineFaultMatrix: null, largerWorkload: null })).toEqual({
    total: null, observedTotal: null, observedCount: 0, expectedCount: 6, complete: false
  });
  expect(aggregate({ baselineFaultMatrix: { liveWriterBusy: { measurements: { autoGcCommandsIssued: 2 } },
    baselineCapture: null, cancellation: null, lowScratch: null, storageFailure: null }, largerWorkload: null }))
    .toEqual({ total: null, observedTotal: 2, observedCount: 1, expectedCount: 6, complete: false });
  expect(aggregate({ baselineFaultMatrix: null, largerWorkload: { capture: { measurements: { autoGcCommandsIssued: 3 } } } }))
    .toEqual({ total: null, observedTotal: 3, observedCount: 1, expectedCount: 6, complete: false });
  const observedZero = { measurements: { autoGcCommandsIssued: 0 } };
  expect(aggregate({ baselineFaultMatrix: { liveWriterBusy: observedZero, baselineCapture: observedZero,
    cancellation: observedZero, lowScratch: observedZero, storageFailure: observedZero },
  largerWorkload: { capture: observedZero } })).toEqual({
    total: 0, observedTotal: 0, observedCount: 6, expectedCount: 6, complete: true
  });
});
