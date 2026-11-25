'use strict';

const fs = require('fs'), path = require('path');
const { createRequire } = require('module');
const { EventEmitter } = require('events'), { PassThrough } = require('stream');
const { snapshotFixtureDirectory } = require('./helpers/local-ci-snapshot-fixture');
const isolation = require('./helpers/delivery-project-closeout-v2-isolation');
const {
  ADMISSION_ENV, ADMISSION_FILE, CACHE_DIRECTORY, COVERAGE_DIRECTORY, ELIGIBLE_FILE, INTERNAL_MARKER,
  JEST_CONFIG_FILE, MARKER_ENV, PROCESSOR_RELATIVE, assertOwnedFixtureParent, captureSourceIdentity,
  createPrivateJestConfig, expectedJestArguments, makeAdmission: makeAdmissionRecord, readPrivateBytes, resolveJestBinary,
  testNamePattern, writePrivateFile } = require('./helpers/delivery-project-closeout-v2-isolation-admission');
const {
  COMPLETION_MARKER, FAILURE_MARKER, MASK_MARKER, PHASE_MARKER, composeDeliverySupervision,
  failureCategory, readEligibleManifest, runAdmittedScenario, writeLoadedEligible } = require('./helpers/delivery-project-closeout-v2-isolation-child');
const { createBabelExpectedMapProvider, mergeExecutedCoverage } = require('./helpers/delivery-project-closeout-v2-isolation-coverage');
const processJestResults = require('./helpers/delivery-project-closeout-v2-isolation-result-processor'), { coverageInventory } = require('../scripts/local-ci/node-coverage-inventory');
const { EXPANDED_COVERAGE_GLOBS } = require('../scripts/local-ci/node-coverage');

const sourceRoot = path.resolve(__dirname, '..'), nativeFile = path.join(sourceRoot, isolation.SOURCE_RELATIVE);
const sha256 = value => require('crypto').createHash('sha256').update(value).digest('hex');
const { MAX_JEST_OUTPUT_BYTES, runOwnedNativeScenario } = isolation;

function identityFixture(root, overrides = {}) {
  const file = path.join(root, isolation.SOURCE_RELATIVE);
  return { candidateTree: overrides.candidateTree || 'a'.repeat(40),
    sourceDigest: overrides.sourceDigest || 'b'.repeat(64),
    entries: [{ path: isolation.SOURCE_RELATIVE, sha256: sha256(fs.readFileSync(file)) }] };
}

function coverageBinding(babelEnvSha256 = currentBabelEnvHash()) {
  return { mode: 'babel-instrumented-v1', configSha256: 'c'.repeat(64), configStringSha256: 'e'.repeat(64),
    nodeVersion: process.version,
    execPath: process.execPath, babelEnvSha256, eligibleManifestSha256: 'f'.repeat(64), eligibleSourceCount: 1,
    versions: { 'jest-config': { version: '30.4.0', packageSha256: 'd'.repeat(64) } } };
}

function currentBabelEnvHash() {
  return typeof process.env.BABEL_ENV === 'string' ? sha256(process.env.BABEL_ENV) : null;
}

function makeAdmission(rootHandle, scenarioId = 'public-cli-hook', withCoverage = false, sourceOverride = {}) {
  const root = fs.realpathSync(rootHandle.directory);
  const source = captureSourceIdentity(sourceRoot,
    { sourceIdentityImpl: () => identityFixture(sourceRoot, sourceOverride) });
  const configBytes = Buffer.from(`${JSON.stringify({ rootDir: sourceRoot,
    testResultsProcessor: path.join(sourceRoot, PROCESSOR_RELATIVE),
    cacheDirectory: path.join(root, CACHE_DIRECTORY),
    coverageDirectory: path.join(root, COVERAGE_DIRECTORY) })}\n`);
  writePrivateFile(path.join(root, JEST_CONFIG_FILE), configBytes);
  return makeAdmissionRecord({ scenarioId, source, root, rootIdentity: fs.lstatSync(root),
    parent: { pid: process.ppid, start: '778899', bootId: 'b'.repeat(36) },
    execPath: process.execPath, jestBin: resolveJestBinary(sourceRoot),
    jestConfigSha256: sha256(configBytes),
    coverageBinding: withCoverage ? coverageBinding() : null, babelEnvSha256: currentBabelEnvHash() });
}

function writeAdmission(root, record) {
  const file = path.join(root, ADMISSION_FILE);
  if (fs.existsSync(file)) fs.unlinkSync(file);
  writePrivateFile(file, `${JSON.stringify(record)}\n`);
  return file;
}

function readerOptions(record, file, sourceIdentityImpl = () => identityFixture(sourceRoot)) {
  const env = { [MARKER_ENV]: INTERNAL_MARKER, [ADMISSION_ENV]: file };
  if (typeof process.env.BABEL_ENV === 'string') env.BABEL_ENV = process.env.BABEL_ENV;
  const argv = [process.execPath, record.jestBin, ...expectedJestArguments(record)];
  return { env, argv, cwd: record.sourceRoot, testPath: nativeFile, execPath: process.execPath,
    jestBin: record.jestBin, sourceIdentityImpl,
    identityImpl: pid => ({ pid, start: record.parent.start }),
    bootIdentityImpl: () => record.parent.bootId };
}

function jestReport(scenarioId, selectedStatus = 'passed', additional = []) {
  const assertionResults = [
    { fullName: isolation.SCENARIOS[scenarioId].fullName, status: selectedStatus, invocations: selectedStatus === 'passed' ? 1 : 0 },
    { fullName: 'project-closeout-v2 native public and hook composition unrelated selected case', status: 'pending', invocations: 0 },
    ...additional
  ];
  const passed = assertionResults.filter(test => test.status === 'passed').length;
  const failed = assertionResults.filter(test => test.status === 'failed').length;
  const pending = assertionResults.filter(test => test.status === 'pending').length;
  return { success: failed === 0, numPassedTests: passed, numFailedTests: failed, numPendingTests: pending,
    numRuntimeErrorTestSuites: 0, testResults: [{ name: nativeFile, assertionResults }] };
}

function privateSource(text = 'function fixture(value) { if (value) return 1; return 0; }\n') {
  const handle = snapshotFixtureDirectory(), root = handle.directory;
  const directory = path.join(root, 'lib');
  fs.mkdirSync(directory, { mode: 0o700 });
  const file = path.join(directory, 'fixture.js'), bytes = Buffer.from(text);
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return { handle, root, file, bytes };
}

function loc(startColumn = 0, endColumn = 1) {
  return { start: { line: 1, column: startColumn }, end: { line: 1, column: endColumn } };
}

function configuredMaps(file) {
  const point = loc(), fn = { name: 'fixture', decl: point, loc: point, line: 1 };
  return { path: file, hash: 'd'.repeat(40), gcv: '__coverage__', coverageData: {
    s: { 0: 0 }, f: { 0: 0 }, b: { 0: [0, 0] }, statementMap: { 0: point },
    fnMap: { 0: fn }, branchMap: { 0: { type: 'if', line: 1, loc: point, locations: [point, point] } }
  } };
}

function executedEntry(file, { statement = 1, fn = 1, branch = [1, 0], statementEnd = 1,
  hash = 'd'.repeat(40) } = {}) {
  const point = loc(0, statementEnd);
  return { path: file, hash, statementMap: { 0: point },
    fnMap: { 0: { name: 'fixture', decl: point, loc: point, line: 1 } },
    branchMap: { 0: { type: 'if', line: 1, loc: point, locations: [point, point] } },
    s: { 0: statement }, f: { 0: fn }, b: { 0: branch } };
}

function fakeClock() {
  let now = 0n, sequence = 0;
  const timers = new Map();
  const setTimeoutImpl = (callback, delay) => {
    const handle = ++sequence;
    timers.set(handle, { due: Number(now / 1000000n) + delay, callback });
    return handle;
  };
  const clearTimeoutImpl = handle => timers.delete(handle);
  function advanceSync(milliseconds) {
    now += BigInt(milliseconds) * 1000000n;
    const due = [...timers.entries()].filter(([, timer]) => timer.due <= Number(now / 1000000n))
      .sort((left, right) => left[1].due - right[1].due);
    for (const [handle, timer] of due) {
      if (!timers.has(handle)) continue;
      timers.delete(handle);
      timer.callback();
    }
  }
  async function advance(milliseconds) {
    advanceSync(milliseconds);
    await Promise.resolve();
    await Promise.resolve();
  }
  return { nowNs: () => now, setTimeoutImpl, clearTimeoutImpl, advance, advanceSync,
    pending: () => timers.size };
}

function fakeRuntime({ scenarioId, rootHandle, clock, cleanup = 'confirmed', close = true, exitCode = 0,
  nested = false, stalledTermination = false, delayedSupervisor = false, closeAtWorkMs = 0,
  settlementDelayMs = 0, sourceTimeAdvanceMs = 0, closeSignal = null } = {}) {
  const childPid = 41001, boot = 'a'.repeat(36), childStart = '70001';
  let observeOptions, spawnCount = 0, resolveStarted, resolveRegistered, resolveTermStarted, resolveLateSupervisor;
  let resolveLateClosed, resolveSupervisorStarted;
  const started = new Promise(resolve => { resolveStarted = resolve; });
  const registered = new Promise(resolve => { resolveRegistered = resolve; });
  const terminationStarted = new Promise(resolve => { resolveTermStarted = resolve; });
  const lateClosed = new Promise(resolve => { resolveLateClosed = resolve; });
  const supervisorStarted = new Promise(resolve => { resolveSupervisorStarted = resolve; });
  const sourceIdentityImpl = root => {
    if (sourceTimeAdvanceMs) clock.advanceSync(sourceTimeAdvanceMs);
    return identityFixture(root);
  };
  const identityImpl = pid => {
    if (pid === process.pid) return { pid, parent: 1, group: pid, start: '60001', state: 'S' };
    if (pid === childPid) return { pid, parent: process.pid, group: pid, start: childStart, state: 'S' };
    if (nested && pid === childPid + 1) return { pid, parent: childPid, group: pid, start: '70002', state: 'S' };
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  const supervisor = {
    control: { socket: '/tmp/owned-closeout-meta.sock', token: 'd'.repeat(64) },
    terminate: async () => {
      resolveTermStarted();
      if (stalledTermination) return new Promise(() => {});
      if (clock && settlementDelayMs) await clock.advance(settlementDelayMs);
      return { cleanup };
    },
    close: async () => { resolveLateClosed(); }
  };
  const createSupervisionImpl = options => {
    observeOptions = options;
    resolveSupervisorStarted();
    if (delayedSupervisor) return new Promise(resolve => { resolveLateSupervisor = () => resolve(supervisor); });
    return Promise.resolve(supervisor);
  };
  const spawnImpl = (executable, args, options) => {
    spawnCount++;
    expect(executable).toBe(process.execPath);
    expect(args).toContain('--runInBand');
    expect(args).toContain('--runTestsByPath');
    expect(args).toContain(path.join(sourceRoot, isolation.SOURCE_RELATIVE));
    expect(args).toContain(testNamePattern(scenarioId));
    expect(options.detached).toBe(true);
    resolveStarted();
    const child = new EventEmitter();
    child.pid = childPid;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      child.emit('spawn');
      const groups = [{ pid: childPid, pgid: childPid, start: childStart, bootId: boot }];
      if (nested) groups.push({ pid: childPid + 1, pgid: childPid + 1, start: '70002', bootId: boot });
      observeOptions.onObservation({ version: 1, requestId: 'e'.repeat(32), sequence: 1,
        type: 'registered', status: 'unknown', registrationSealed: false,
        supervisor: { pid: process.pid, start: '60001', bootId: boot },
        owner: { pid: childPid, start: childStart, bootId: boot }, groups, coordinators: [] });
      resolveRegistered();
      const masks = scenarioId === 'public-cli-hook'
        ? [['public-set-077', '022', '077'], ['public-restore-original', '077', '022']]
        : [['owned-snapshot-set-002', '022', '002'], ['owned-snapshot-restore-parent', '002', '022']];
      const phases = ['fixture', ...(scenarioId === 'public-cli-hook'
        ? ['publicvalidation', 'Husky', 'transport-review'] : ['publicvalidation'])];
      child.stderr.write(`${phases.map(phase => `${PHASE_MARKER}${phase}\n`).join('')}`);
      child.stderr.write(masks.map(([name, oldMask, newMask], index) =>
        `${MASK_MARKER}${name}:${oldMask}:${newMask}:${childPid}:${BigInt(index + 1)}\n`).join(''));
      child.stderr.write(`${COMPLETION_MARKER}${childPid}:${scenarioId}:body:0:-\n` +
        `${COMPLETION_MARKER}${childPid}:${scenarioId}:scenario:0:-\n`);
      child.stdout.end(JSON.stringify(jestReport(scenarioId)));
      child.stderr.end();
      let ended = 0;
      const afterEnd = async () => {
        if (++ended !== 2) return;
        if (clock && closeAtWorkMs) await clock.advance(closeAtWorkMs);
        if (close) child.emit('close', closeSignal ? null : exitCode, closeSignal);
      };
      child.stdout.once('end', afterEnd);
      child.stderr.once('end', afterEnd);
    });
    return child;
  };
  return { root: rootHandle.directory, started, registered, terminationStarted, supervisorStarted, lateClosed,
    spawnCount: () => spawnCount, resolveLateSupervisor: () => resolveLateSupervisor?.(),
    dependencies: { sourceRoot, createRoot: () => rootHandle, outerCoverage: null, env: {}, sourceIdentityImpl,
      identityImpl, bootIdentityImpl: () => boot, isObservationImpl: () => true,
      createSupervisionImpl, spawnImpl, ...(clock ? { nowNsImpl: clock.nowNs,
        setTimeoutImpl: clock.setTimeoutImpl, clearTimeoutImpl: clock.clearTimeoutImpl } : {}) } };
}

describe('project-closeout-v2 owned-child isolation harness', () => {
  test('the actual private admission reader binds full source and owner in both coverage modes', () => {
    for (const withCoverage of [false, true]) {
      const root = snapshotFixtureDirectory();
      try {
        const record = makeAdmission(root, 'public-cli-hook', withCoverage);
        const file = writeAdmission(root.directory, record), options = readerOptions(record, file);
        expect(isolation.readScenarioAdmission('public-cli-hook', options)).toMatchObject({
          scenarioId: 'public-cli-hook', testSha256: record.testSha256,
          sourceIdentity: record.sourceIdentity, coverageBinding: record.coverageBinding
        });
        expect(() => isolation.readScenarioAdmission('owned-snapshot-mask', options)).toThrow(/foreign/);
        fs.unlinkSync(file);
        writePrivateFile(file, '{}\n');
        expect(() => isolation.readScenarioAdmission('public-cli-hook', options)).toThrow(/malformed/);
        writeAdmission(root.directory, record);
        expect(() => isolation.readScenarioAdmission('public-cli-hook', { ...options,
          sourceIdentityImpl: () => identityFixture(sourceRoot, { sourceDigest: 'f'.repeat(64) }) })).toThrow(/source or root/);
        const foreignParent = { ...record, parent: { ...record.parent, pid: record.parent.pid + 1 } };
        writeAdmission(root.directory, foreignParent);
        expect(() => isolation.readScenarioAdmission('public-cli-hook', { ...readerOptions(foreignParent, file),
          sourceIdentityImpl: () => identityFixture(sourceRoot) })).toThrow(/parent incarnation/);
        const wrongRoot = { ...record, ownedRootIno: record.ownedRootIno + 1 };
        writeAdmission(root.directory, wrongRoot);
        expect(() => isolation.readScenarioAdmission('public-cli-hook', { ...readerOptions(wrongRoot, file),
          sourceIdentityImpl: () => identityFixture(sourceRoot) })).toThrow(/root is unsafe/);
      } finally { fs.rmSync(root.directory, { recursive: true, force: true }); }
    }
  });

  test('malformed private files, links, marker-only admission and recursion fail closed', async () => {
    const root = snapshotFixtureDirectory();
    try {
      const file = path.join(root.directory, ADMISSION_FILE);
      fs.writeFileSync(file, '{bad}\n', { mode: 0o600 });
      fs.chmodSync(file, 0o600);
      expect(() => readPrivateBytes(file, { expectedRoot: root.directory })).not.toThrow();
      const link = path.join(root.directory, 'admission-link.json');
      fs.symlinkSync(file, link);
      expect(() => readPrivateBytes(link, { expectedRoot: root.directory })).toThrow(/path/);
      fs.unlinkSync(link);
      const hardlink = path.join(root.directory, 'admission-hardlink.json');
      fs.linkSync(file, hardlink);
      expect(() => readPrivateBytes(file, { expectedRoot: root.directory })).toThrow(/unsafe/);
      fs.unlinkSync(hardlink);
    } finally { fs.rmSync(root.directory, { recursive: true, force: true }); }
    expect(isolation.validateMarkerEnvironment({})).toBe(false);
    expect(() => isolation.validateMarkerEnvironment({ [MARKER_ENV]: INTERNAL_MARKER })).toThrow(/malformed/);
    const spawn = jest.fn();
    await expect(runOwnedNativeScenario('public-cli-hook', { env: {
      [MARKER_ENV]: INTERNAL_MARKER,
      [ADMISSION_ENV]: '/tmp/fake/admission.json'
    }, spawnImpl: spawn })).rejects.toThrow(/recursion-refused/);
    expect(spawn).not.toHaveBeenCalled();
  });

  test('selected child report must be one exact executed passing case', () => {
    const id = 'public-cli-hook';
    expect(isolation.summarizeJestReport(jestReport(id), id, nativeFile).selectedCount).toBe(1);
    expect(() => isolation.summarizeJestReport(jestReport(id, 'pending'), id, nativeFile)).toThrow(/exactly one/);
    expect(() => isolation.summarizeJestReport({ ...jestReport(id), numPassedTests: 0,
      testResults: [{ ...jestReport(id).testResults[0], assertionResults: [] }] }, id, nativeFile)).toThrow();
    const multiple = jestReport(id, 'passed', [{ fullName: isolation.SCENARIOS[id].fullName, status: 'passed', invocations: 1 }]);
    multiple.numPassedTests = 2;
    expect(() => isolation.summarizeJestReport(multiple, id, nativeFile)).toThrow(/exactly one/);
    expect(() => isolation.summarizeJestReport(jestReport(id), 'owned-snapshot-mask', nativeFile)).toThrow(/exactly one/);
    const valid = JSON.stringify(jestReport(id));
    expect(isolation.parseJestOutput(valid, id, nativeFile).status).toBe('passed');
    expect(() => isolation.parseJestOutput('{broken', id, nativeFile)).toThrow(/invalid/);
    expect(() => isolation.parseJestOutput(`${valid} trailing-frame`, id, nativeFile)).toThrow(/invalid/);
    expect(() => isolation.parseJestOutput(Buffer.alloc(MAX_JEST_OUTPUT_BYTES + 1), id, nativeFile)).toThrow(/bound/);
  });

  test('the fixed results processor keeps real failed/passed status and removes raw payloads', () => {
    const sentinel = 'RAW_RESULT_SENTINEL:/private/source.js:fixture-payload';
    const raw = { success: false, numFailedTestSuites: 1, numFailedTests: 1, numPassedTestSuites: 0,
      numPassedTests: 0, numPendingTestSuites: 0, numPendingTests: 0, numRuntimeErrorTestSuites: 0,
      numTodoTests: 0, numTotalTestSuites: 1, numTotalTests: 1, coverageMap: { secret: sentinel },
      testResults: [{ testFilePath: nativeFile, numFailingTests: 1, numPassingTests: 0, numPendingTests: 0,
        failureMessage: sentinel, testExecError: { message: sentinel }, console: [{ message: sentinel }],
        perfStats: { start: 1, end: 2, runtime: 1 }, testResults: [{
          fullName: isolation.SCENARIOS['public-cli-hook'].fullName, status: 'failed', invocations: 1,
          failureMessages: [sentinel], actual: sentinel, expected: sentinel, stack: sentinel
        }] }] };
    const safe = processJestResults(raw);
    expect(safe.success).toBe(false);
    expect(safe.numFailedTests).toBe(1);
    expect(safe.testResults[0].testResults[0]).toMatchObject({
      fullName: isolation.SCENARIOS['public-cli-hook'].fullName, status: 'failed', invocations: 1
    });
    expect(JSON.stringify(safe)).not.toContain(sentinel);
    expect(JSON.stringify(safe)).not.toContain('coverageMap');
    const passed = processJestResults({ ...raw, success: true, numFailedTestSuites: 0, numFailedTests: 0,
      numPassedTestSuites: 1, numPassedTests: 1,
      testResults: [{ ...raw.testResults[0], failureMessage: undefined, testExecError: undefined,
        numFailingTests: 0, numPassingTests: 1, testResults: [{
          fullName: isolation.SCENARIOS['public-cli-hook'].fullName, status: 'passed', invocations: 1
        }] }] });
    expect(passed.success).toBe(true);
    expect(passed.testResults[0].testResults[0].status).toBe('passed');
  });

  test('the fixed Jest processor preserves real status while removing raw failures and coverageMap', () => {
    const sentinel = 'RAW_FAILURE_SENTINEL:/private/source.js:animal-payload';
    const raw = { success: false, numFailedTestSuites: 1, numFailedTests: 1, numPassedTestSuites: 0,
      numPassedTests: 0, numPendingTestSuites: 0, numPendingTests: 0, numRuntimeErrorTestSuites: 0,
      numTodoTests: 0, numTotalTestSuites: 1, numTotalTests: 1, coverageMap: { secret: sentinel },
      testResults: [{ testFilePath: nativeFile, numFailingTests: 1, numPassingTests: 0, numPendingTests: 0,
        failureMessage: sentinel, testExecError: { message: sentinel }, console: [{ message: sentinel }],
        perfStats: { start: 1, end: 2, runtime: 1 }, testResults: [{
          fullName: isolation.SCENARIOS['public-cli-hook'].fullName, status: 'failed', invocations: 1,
          failureMessages: [sentinel], actual: sentinel, expected: sentinel, stack: sentinel
        }] }] };
    const safe = processJestResults(raw);
    expect(safe.success).toBe(false);
    expect(safe.numFailedTests).toBe(1);
    expect(safe.testResults[0].testResults[0]).toMatchObject({
      fullName: isolation.SCENARIOS['public-cli-hook'].fullName, status: 'failed', invocations: 1
    });
    expect(JSON.stringify(safe)).not.toContain(sentinel);
    expect(JSON.stringify(safe)).not.toContain('coverageMap');
    const passed = processJestResults({ ...raw, success: true, numFailedTestSuites: 0, numFailedTests: 0,
      numPassedTestSuites: 1, numPassedTests: 1,
      testResults: [{ ...raw.testResults[0], failureMessage: undefined, testExecError: undefined,
        numFailingTests: 0, numPassingTests: 1, testResults: [{ fullName: isolation.SCENARIOS['public-cli-hook'].fullName,
          status: 'passed', invocations: 1 }] }] });
    expect(passed.success).toBe(true);
    expect(passed.testResults[0].testResults[0].status).toBe('passed');
  });

  test('the successful public marker protocol captures exact Husky and transport phases', () => {
    const witness = [], failures = [];
    const state = { scenarioId: 'public-cli-hook', child: { pid: 41001 }, masks: [],
      phases: [{ phase: 'childstartup', monotonicNs: '1' }], witness: { append: event => witness.push(event) } };
    const collector = isolation.createMarkerCollectorForTest(state, () => failures.push(true));
    collector.write(`${PHASE_MARKER}fixture\n${PHASE_MARKER}publicvalidation\n` +
      '[native-closeout] public six-command snapshot passed\n' +
      '[native-closeout] pinned Husky fixture is ready\n' +
      '[native-closeout] starting local-bare witnessed source push\n' +
      '[native-closeout] local-bare witnessed source push passed\n' +
      '[native-closeout] checking exact-head review refusal\n' +
      '[native-closeout] starting exact-evidence review merge fixture\n' +
      '[native-closeout] exact-evidence review merge passed\n');
    collector.finish();
    state.phases.push({ phase: 'closing', monotonicNs: process.hrtime.bigint().toString() });
    expect(failures).toEqual([]);
    expect(() => isolation.validatePhaseWitness('public-cli-hook', state.phases)).not.toThrow();
    expect(state.phases.map(event => event.phase)).toEqual(expect.arrayContaining([
      'childstartup', 'fixture', 'publicvalidation', 'Husky', 'transport-review', 'closing'
    ]));
    expect(witness.every(event => ['phase', 'mask'].includes(event.kind))).toBe(true);
    collector.write(`${PHASE_MARKER}not-a-phase\n`);
    expect(failures).toHaveLength(1);
  });

  test('body rejection is rethrown unchanged and only an allowlisted redacted frame is emitted', async () => {
    const root = snapshotFixtureDirectory(), record = makeAdmission(root);
    const control = { socket: '/tmp/meta-control.sock', token: 'd'.repeat(64) };
    const error = Object.assign(new Error('SECRET_SENTINEL /private/path/source.js expected=care-data'), { code: 'ENOENT' });
    const frames = [], client = { run: fn => fn(), close: () => {} };
    let caught;
    try {
      await runAdmittedScenario(record, async context => {
        context.phase('publicvalidation');
        throw error;
      }, { control, connectSupervisionImpl: async () => client,
        writeMarkerImpl: frame => frames.push(frame), writeFailureImpl: frame => frames.push(frame) });
    } catch (failure) { caught = failure; }
    expect(caught).toBe(error);
    const failureFrame = frames.find(frame => frame.startsWith(FAILURE_MARKER));
    expect(failureFrame).toBe(`${FAILURE_MARKER}${process.pid}:public-cli-hook:publicvalidation:filesystem-enoent\n`);
    expect(frames.join('')).not.toMatch(/SECRET_SENTINEL|private\/path|care-data|expected=/);
    expect(failureCategory(Object.assign(new Error('x'), { name: 'AssertionError' }))).toBe('assertion');
    expect(failureCategory(new Error('unclassified'))).toBe('unknown');

    const sameError = new Error('another sentinel');
    caught = null;
    try {
      await runAdmittedScenario(record, async () => { throw sameError; }, {
        control, connectSupervisionImpl: async () => client, writeMarkerImpl: () => {},
        writeFailureImpl: () => { throw new Error('writer fault'); }
      });
    } catch (failure) { caught = failure; }
    expect(caught).toBe(sameError);
    fs.rmSync(root.directory, { recursive: true, force: true });
  });

  test('close errors reject a successful body but never replace a failed body, and admission always clears', async () => {
    const root = snapshotFixtureDirectory(), record = makeAdmission(root);
    const control = { socket: '/tmp/meta-control.sock', token: 'd'.repeat(64) };
    const closeError = new Error('client-close-sentinel');
    const client = { run: fn => fn(), close: () => { throw closeError; } };
    const dependencies = { control, connectSupervisionImpl: async () => client,
      writeMarkerImpl: () => {}, writeFailureImpl: () => {} };
    await expect(runAdmittedScenario(record, async () => 'completed', dependencies)).rejects.toBe(closeError);
    expect(() => assertOwnedFixtureParent(record.ownedRoot)).toThrow(/requires an admitted/);

    const bodyError = new Error('body-error-sentinel');
    await expect(runAdmittedScenario(record, async () => { throw bodyError; }, dependencies)).rejects.toBe(bodyError);
    expect(() => assertOwnedFixtureParent(record.ownedRoot)).toThrow(/requires an admitted/);

    const undefinedRun = { ...client, run: () => Promise.reject(undefined) };
    let rejected = false, rejection;
    try { await runAdmittedScenario(record, async () => 'unused', { ...dependencies,
      connectSupervisionImpl: async () => undefinedRun }); }
    catch (error) { rejected = true; rejection = error; }
    expect(rejected).toBe(true);
    expect(rejection).toBeUndefined();
    expect(() => assertOwnedFixtureParent(record.ownedRoot)).toThrow(/requires an admitted/);
    fs.rmSync(root.directory, { recursive: true, force: true });
  });

  test('pre-fixture startup failure reaches one bounded retained diagnostic without raw errors', async () => {
    const { MARKER, retainStartupDiagnostic } = require('./helpers/delivery-project-closeout-v2-isolation-startup-diagnostics');
    const { decodeJestOutput } = require('./helpers/delivery-project-closeout-v2-isolation-validation');
    const root = snapshotFixtureDirectory(), record = makeAdmission(root);
    const frames = [], events = [], errors = [], sentinel = 'SECRET_SENTINEL';
    const failure = Object.assign(new Error(sentinel), { code: 'ENOENT', stack: sentinel });
    try {
      await expect(runAdmittedScenario(record, () => { throw new Error('fixture entered'); }, {
        control: {}, connectSupervisionImpl: async () => ({ run: () => Promise.reject(failure), close: () => {} }),
        writeMarkerImpl: frame => frames.push(frame)
      })).rejects.toBe(failure);
      const state = { scenarioId: record.scenarioId, child: { pid: process.pid }, childIdentity: { pid: process.pid },
        currentPhase: 'childstartup', phases: [{ phase: 'childstartup' }], closeSeen: true,
        closeInfo: { code: 1 }, admission: record, stdout: Buffer.alloc(0),
        witness: { append: event => events.push(event) } };
      const collector = isolation.createMarkerCollectorForTest(state, () => errors.push(true));
      collector.write(frames.join(''));
      retainStartupDiagnostic(state, decodeJestOutput, 8192);
      retainStartupDiagnostic(state, decodeJestOutput, 8192);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: 'startup-diagnostic', stage: 'client-run',
        category: 'filesystem-enoent', scenarioId: record.scenarioId, pid: process.pid });
      expect(JSON.stringify(events)).not.toContain(sentinel);
      expect(errors).toEqual([]);
      for (const frame of [`${MARKER}${process.pid + 1}:public-cli-hook:connect:unknown\n`,
        `${MARKER}${process.pid}:owned-snapshot-mask:connect:unknown\n`,
        `${MARKER}${process.pid}:public-cli-hook:connect:${sentinel}\n`,
        `${MARKER}${process.pid}:public-cli-hook:connect:unknown:${'x'.repeat(5000)}\n`]) {
        isolation.createMarkerCollectorForTest({ ...state, startupDiagnostic: null },
          () => errors.push(true)).write(frame);
      }
      expect(errors).toHaveLength(4);
      expect(JSON.stringify(events)).not.toContain(sentinel);
      const fallback = { ...state, startupDiagnostic: null, startupDiagnosticRetained: false, stdout: Buffer.from(JSON.stringify({
        success: false, numRuntimeErrorTestSuites: 1, numTotalTestSuites: 1,
        testResults: [{ name: record.sourcePath, message: sentinel }]
      })) };
      retainStartupDiagnostic(fallback, decodeJestOutput, 8192);
      expect(events[1]).toMatchObject({ stage: 'suite-load', category: 'unknown' });
      fallback.startupDiagnostic = null;
      fallback.startupDiagnosticRetained = false;
      fallback.stdout = Buffer.from(sentinel);
      retainStartupDiagnostic(fallback, decodeJestOutput, 8192);
      expect(events[2]).toMatchObject({ stage: 'unknown', category: 'unknown' });
      fallback.startupDiagnostic = null;
      fallback.startupDiagnosticRetained = false;
      fallback.closeInfo = { code: null, signal: 'SIGKILL' };
      retainStartupDiagnostic(fallback, decodeJestOutput, 8192);
      expect(events).toHaveLength(3);
      expect(JSON.stringify(events)).not.toContain(sentinel);
    } finally { fs.rmSync(root.directory, { recursive: true, force: true }); }
  });

  test('startup failure rejects duplicate and late frames, and unknown errors remain private', async () => {
    const { MARKER, retainStartupDiagnostic } = require('./helpers/delivery-project-closeout-v2-isolation-startup-diagnostics');
    const { decodeJestOutput } = require('./helpers/delivery-project-closeout-v2-isolation-validation');
    const root = snapshotFixtureDirectory(), record = makeAdmission(root), frames = [];
    const error = new Error('PRIVATE_STARTUP_SENTINEL');
    try {
      await expect(runAdmittedScenario(record, () => {}, { control: {},
        connectSupervisionImpl: async () => { throw error; }, writeMarkerImpl: frame => frames.push(frame)
      })).rejects.toBe(error);
      const events = [], failures = [], state = { scenarioId: record.scenarioId, child: { pid: process.pid },
        childIdentity: { pid: process.pid }, currentPhase: 'childstartup', phases: [{ phase: 'childstartup' }],
        closeSeen: true, closeInfo: { code: 0, signal: null }, stdout: Buffer.alloc(0), admission: record,
        masks: [], witness: { append: event => events.push(event) } };
      const collector = isolation.createMarkerCollectorForTest(state, () => failures.push(true));
      collector.write(frames[0]);
      collector.write(frames[0]);
      expect(failures).toHaveLength(1);
      retainStartupDiagnostic(state, decodeJestOutput, 8192);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ stage: 'connect', category: 'unknown' });
      const late = { ...state, startupDiagnostic: null, currentPhase: 'fixture' };
      isolation.createMarkerCollectorForTest(late, () => failures.push(true))
        .write(`${MARKER}${process.pid}:public-cli-hook:connect:unknown\n`);
      expect(failures).toHaveLength(2);
      expect(JSON.stringify({ events, frames })).not.toContain('PRIVATE_STARTUP_SENTINEL');
    } finally { fs.rmSync(root.directory, { recursive: true, force: true }); }
  });

  test.each([
    ['public-cli-hook', `${isolation.MASK_MARKER}public-set-077:022:077:${process.pid}:1\n`],
    ['public-cli-hook', `@@CLOSEOUT_COMPLETE:v1:${process.pid}:public-cli-hook:body:0:-\n`],
    ['closeout-reconnect', '[native-closeout-reconnect] before-intent\n'],
    ['public-cli-hook', '@@CLOSEOUT_PHASE:v1:fixture\n'],
    ['public-cli-hook', '[native-closeout] public six-command snapshot passed']
  ])('refuses startup attribution when %s reports contradictory progress (%j)', (scenarioId, progress) => {
    const { MARKER, retainStartupDiagnostic } = require('./helpers/delivery-project-closeout-v2-isolation-startup-diagnostics');
    const { decodeJestOutput } = require('./helpers/delivery-project-closeout-v2-isolation-validation');
    const marker = `${MARKER}${process.pid}:${scenarioId}:connect:unknown\n`;
    for (const [first, second] of [[marker, progress], [progress, marker]]) {
      const events = [], fail = jest.fn();
      const state = { scenarioId, child: { pid: process.pid }, childIdentity: { pid: process.pid },
        currentPhase: 'childstartup', phases: [{ phase: 'childstartup', monotonicNs: '1' }],
        masks: [], completion: { body: null, scenario: null }, groups: new Map(),
        closeSeen: true, closeInfo: { code: 1 }, stdout: Buffer.alloc(0),
        witness: { append: event => events.push(event) } };
      const collector = isolation.createMarkerCollectorForTest(state, fail);
      collector.write(first.endsWith('\n') ? first : `${first}\n`);
      collector.write(second);
      collector.finish();
      expect(fail).toHaveBeenCalledTimes(1);
      retainStartupDiagnostic(state, decodeJestOutput, 8192);
      expect(events.map(event => event.kind)).not.toContain('startup-diagnostic');
      expect(isolation.safeEvidenceForTest(state)).not.toHaveProperty('startupDiagnostic');
    }
  });

  test('startup failure classifies a changing code getter once and never coerces a code object', () => {
    const { MARKER, emitStartupFailure } = require('./helpers/delivery-project-closeout-v2-isolation-startup-diagnostics');
    const write = jest.fn();
    const code = jest.fn().mockReturnValueOnce('ENOENT').mockReturnValueOnce('PRIVATE_SENTINEL');
    emitStartupFailure('public-cli-hook', 'connect', Object.defineProperty({}, 'code', { get: code }), write);
    expect(code).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenLastCalledWith(`${MARKER}${process.pid}:public-cli-hook:connect:filesystem-enoent\n`);
    const toString = jest.fn(() => 'ENOENT');
    emitStartupFailure('public-cli-hook', 'connect', { code: { toString } }, write);
    expect(toString).not.toHaveBeenCalled();
    expect(write).toHaveBeenLastCalledWith(`${MARKER}${process.pid}:public-cli-hook:connect:unknown\n`);
  });

  test('failure frames bind child/scenario and split-chunk fatal tokens yield metadata only', () => {
    const events = [], failures = [], state = { scenarioId: 'public-cli-hook', child: { pid: 41001 },
      phases: [{ phase: 'publicvalidation', monotonicNs: '1' }], masks: [], groups: new Map(),
      bodyFailureCount: 0, currentPhase: 'publicvalidation', witness: { append: event => events.push(event) } };
    const collector = isolation.createMarkerCollectorForTest(state, () => failures.push(true));
    const frame = `${FAILURE_MARKER}41001:public-cli-hook:publicvalidation:assertion\n`;
    collector.write(Buffer.from(frame.slice(0, 17)));
    collector.write(Buffer.from(frame.slice(17)));
    collector.finish();
    expect(failures).toEqual([]);
    expect(state.bodyFailure).toEqual({ pid: 41001, scenarioId: 'public-cli-hook', phase: 'publicvalidation', category: 'assertion' });
    expect(JSON.stringify(events)).not.toMatch(/secret|stack|expected|actual|path|message/i);
    collector.write(frame);
    expect(failures).toHaveLength(1);

    const foreign = { ...state, bodyFailureCount: 0, bodyFailure: undefined,
      witness: { append: event => events.push(event) } };
    const refuse = isolation.createMarkerCollectorForTest(foreign, () => failures.push(true));
    refuse.write(`${FAILURE_MARKER}41002:public-cli-hook:publicvalidation:assertion\n`);
    expect(failures).toHaveLength(2);
    const malformed = isolation.createMarkerCollectorForTest({ ...foreign, bodyFailureCount: 0 },
      () => failures.push(true));
    malformed.write(`${FAILURE_MARKER}41001:other-case:publicvalidation:raw-secret\n`);
    expect(failures).toHaveLength(3);
    expect(JSON.stringify(events)).not.toContain('raw-secret');
    const oversize = isolation.createMarkerCollectorForTest({ ...foreign, child: { pid: 41001 }, bodyFailureCount: 0 },
      () => failures.push(true));
    oversize.write(`${FAILURE_MARKER}41001:public-cli-hook:publicvalidation:assertion:${'x'.repeat(5000)}\n`);
    expect(failures).toHaveLength(4);

    const fatalState = { ...state, phases: [], masks: [], bodyFailureCount: 0, bodyFailure: undefined,
      fatalCategory: null, fatalRecordCount: 0, currentPhase: 'fixture', witness: { append: event => events.push(event) } };
    const fatal = isolation.createMarkerCollectorForTest(fatalState, () => failures.push(true));
    const line = 'FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory\n';
    fatal.write(Buffer.from(line.slice(0, 23)));
    fatal.write(Buffer.from(line.slice(23)));
    fatal.finish();
    expect(fatalState.fatalCategory).toBe('heap-fatal');
    expect(JSON.stringify(events)).not.toMatch(/FATAL ERROR|out of memory|SECRET_SENTINEL/);
    const nativeState = { ...fatalState, fatalCategory: null, fatalRecordCount: 0 };
    const nativeFatal = isolation.createMarkerCollectorForTest(nativeState, () => failures.push(true));
    nativeFatal.write('FATAL ERROR: Check failed: invariant == true: native abort details\n');
    expect(nativeState.fatalCategory).toBe('native-fatal');
    expect(JSON.stringify(events)).not.toContain('native abort details');
  });

  test('nested group registration occurs synchronously before ACK and refusal withholds ACK', async () => {
    const root = snapshotFixtureDirectory();
    try {
      const record = makeAdmission(root), control = { socket: '/tmp/meta-control.sock', token: 'd'.repeat(64) };
      const order = [], bind = () => {}, group = { pid: 41002, pgid: 41002, start: '90001', bootId: 'b'.repeat(36) };
      const observation = { type: 'registered', registrationSealed: false,
        supervisor: { pid: process.pid, start: '1', bootId: group.bootId },
        owner: { pid: 41001, start: '90000', bootId: group.bootId }, groups: [group] };
      const wrap = composeDeliverySupervision({ admissionRecord: record, control,
        isObservationImpl: () => true,
        spawnSyncImpl: () => { order.push('registered'); return { status: 0, signal: null }; },
        createSupervisionImpl: async options => {
          const value = options.onObservation(observation);
          order.push('ack');
          return { value, bind: options.onBindOperation };
        } });
      const wrapped = await wrap({ onObservation: () => { order.push('original'); return 'original-return'; }, onBindOperation: bind });
      expect(order).toEqual(['original', 'registered', 'ack']);
      expect(wrapped.value).toBe('original-return');
      expect(wrapped.bind).toBe(bind);

      const refusalOrder = [];
      const denied = composeDeliverySupervision({ admissionRecord: record, control,
        isObservationImpl: () => true, spawnSyncImpl: () => ({ status: 1, signal: null }),
        createSupervisionImpl: async options => {
          try { options.onObservation(observation); refusalOrder.push('ack'); }
          catch (_) { refusalOrder.push('no-ack'); throw new Error('registration refused'); }
        } });
      await expect(denied({ onObservation: () => { refusalOrder.push('original'); } })).rejects.toThrow(/registration refused/);
      expect(refusalOrder).toEqual(['original', 'no-ack']);
    } finally { fs.rmSync(root.directory, { recursive: true, force: true }); }
  });

  test('coverage merge validates independent child-only maps, hashes and source identity in place', () => {
    const source = privateSource(), hash = 'd'.repeat(40);
    try {
      const manifest = new Map([['lib/fixture.js', { sha256: sha256(source.bytes) }]]);
      const eligibleManifest = new Map([['lib/fixture.js', sha256(source.bytes)]]);
      const loadedManifest = new Map([['lib/fixture.js', sha256(source.bytes)]]);
      const expected = configuredMaps(source.file), provider = (file, text) =>
        file === source.file && sha256(text) === sha256(source.bytes) ? expected : null;
      const outerEntry = executedEntry(source.file, { statement: 1, fn: 1, branch: [1, 0], hash });
      const childEntry = executedEntry(source.file, { statement: 2, fn: 3, branch: [2, 1], hash });
      const outer = { [source.file]: outerEntry };
      const refs = { s: outerEntry.s, f: outerEntry.f, b: outerEntry.b, branches: outerEntry.b[0] };
      expect(mergeExecutedCoverage({ outerCoverage: outer, childCoverage: { [source.file]: childEntry },
        root: source.root, sourceManifest: manifest, eligibleManifest, loadedManifest })).toEqual({ mergedFiles: 1 });
      expect(outerEntry.s).toBe(refs.s);
      expect(outerEntry.f).toBe(refs.f);
      expect(outerEntry.b).toBe(refs.b);
      expect(outerEntry.b[0]).toBe(refs.branches);
      expect(outerEntry.s[0]).toBe(3);
      expect(outerEntry.f[0]).toBe(4);
      expect(outerEntry.b[0]).toEqual([3, 1]);

      const adopted = {};
      expect(mergeExecutedCoverage({ outerCoverage: adopted, childCoverage: { [source.file]: childEntry },
        root: source.root, sourceManifest: manifest, eligibleManifest, loadedManifest,
        expectedMapProvider: provider })).toEqual({ mergedFiles: 1 });
      expect(adopted[source.file].s[0]).toBe(2);
      const incompatible = executedEntry(source.file, { statementEnd: 2, hash });
      expect(() => mergeExecutedCoverage({ outerCoverage: {}, childCoverage: { [source.file]: incompatible },
        root: source.root, sourceManifest: manifest, eligibleManifest, loadedManifest,
        expectedMapProvider: provider })).toThrow(/maps differ/);
      expect(() => mergeExecutedCoverage({ outerCoverage: {}, childCoverage: { [source.file]: childEntry },
        root: source.root, sourceManifest: manifest, eligibleManifest, loadedManifest })).toThrow(/independent map provider/);
      expect(() => mergeExecutedCoverage({ outerCoverage: {}, childCoverage: { [source.file]: { ...childEntry, hash: 'e'.repeat(40) } },
        root: source.root, sourceManifest: manifest, eligibleManifest, loadedManifest,
        expectedMapProvider: provider })).toThrow(/hash differs/);
      expect(() => mergeExecutedCoverage({ outerCoverage: {}, childCoverage: { [source.file]: childEntry },
        root: source.root, sourceManifest: new Map([['lib/fixture.js', { sha256: 'f'.repeat(64) }]]),
        eligibleManifest, loadedManifest, expectedMapProvider: provider })).toThrow(/SHA differs/);
    } finally { fs.rmSync(source.handle.directory, { recursive: true, force: true }); }
  });

  test('a configured map proof prevents function injection for a no-function source', () => {
    const source = privateSource('const value = 1;\n'), file = source.file, hash = 'e'.repeat(40), point = loc();
    try {
      const expected = { path: file, hash, gcv: '__coverage__', coverageData: {
        s: { 0: 0 }, f: {}, b: {}, statementMap: { 0: point }, fnMap: {}, branchMap: {}
      } };
      const provider = (candidate, text) => candidate === file && sha256(text) === sha256(source.bytes) ? expected : null;
      const arbitrary = { path: file, hash, s: { 0: 1 }, f: { 0: 1 }, b: {}, statementMap: { 0: point },
        fnMap: { 0: { name: 'invented', decl: point, loc: point, line: 1 } }, branchMap: {} };
      expect(() => mergeExecutedCoverage({ outerCoverage: {}, childCoverage: { [file]: arbitrary },
        root: source.root, sourceManifest: new Map([['lib/fixture.js', { sha256: sha256(source.bytes) }]]),
        eligibleManifest: new Map([['lib/fixture.js', sha256(source.bytes)]]),
        loadedManifest: new Map([['lib/fixture.js', sha256(source.bytes)]]),
        expectedMapProvider: provider })).toThrow(/maps differ/);
    } finally { fs.rmSync(source.handle.directory, { recursive: true, force: true }); }
  });

  test('the expected-map provider is bound to the exact child Babel config and owned cache', async () => {
    const root = snapshotFixtureDirectory();
    try {
      for (const name of [CACHE_DIRECTORY, COVERAGE_DIRECTORY]) {
        const directory = path.join(root.directory, name);
        fs.mkdirSync(directory, { mode: 0o700 });
        fs.chmodSync(directory, 0o700);
      }
      const jestBin = resolveJestBinary(sourceRoot);
      const preparedConfig = await createPrivateJestConfig({ scenarioId: 'public-cli-hook',
        sourceRoot, sourcePath: nativeFile, ownedRoot: root.directory, jestBin, coverageEnabled: true });
      const partial = { scenarioId: 'public-cli-hook', sourceRoot, sourcePath: nativeFile,
        ownedRoot: root.directory, coverageBinding: {}, jestConfigSha256: preparedConfig.configSha256 };
      const childArgs = expectedJestArguments(partial), jestRequire = createRequire(jestBin);
      const argv = await jestRequire('jest-cli').buildArgv(childArgs);
      const { projectConfig, globalConfig } = await jestRequire('jest-config').readConfig(argv, sourceRoot);
      const eligible = coverageInventory(sourceRoot, fs, { configs: [projectConfig],
        globalConfig: { ...globalConfig, collectCoverageFrom: [...EXPANDED_COVERAGE_GLOBS] } }, jestBin);
      const sourceEntries = eligible.map(file => ({ path: file, sha256: sha256(fs.readFileSync(path.join(sourceRoot, file))) }));
      const provider = await createBabelExpectedMapProvider({ sourceRoot, jestBin,
        childArgs, ownedRoot: root.directory, scenarioId: partial.scenarioId, sourceEntries,
        execPath: process.execPath, babelEnvSha256: currentBabelEnvHash() });
      const file = path.join(sourceRoot, 'scripts/delivery/project-closeout-profile.js');
      const expected = provider.expectedFor(file, fs.readFileSync(file, 'utf8'));
      writePrivateFile(path.join(root.directory, ELIGIBLE_FILE), provider.eligibleManifestBytes);
      const manifestRecord = { ...partial, coverageBinding: provider.binding };
      expect(writeLoadedEligible(manifestRecord, () => [file]).count).toBe(1);
      expect(() => readEligibleManifest({ ...manifestRecord, scenarioId: 'owned-snapshot-mask' })).toThrow(/binding differs/);
      expect(expected.path).toBe(file);
      expect(expected.hash).toMatch(/^[a-f0-9]{40}$/);
      expect(expected.gcv).toBe('__coverage__');
      expect(Object.keys(expected.coverageData.statementMap).length).toBeGreaterThan(0);
      expect(provider.binding.configSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(provider.binding.execPath).toBe(process.execPath);
      provider.assertCurrent();
    } finally { fs.rmSync(root.directory, { recursive: true, force: true }); }
  });

  test('a work timeout during admission starts at entry and never launches Jest', async () => {
    const clock = fakeClock(), root = snapshotFixtureDirectory();
    const runtime = fakeRuntime({ scenarioId: 'public-cli-hook', rootHandle: root, clock,
      sourceTimeAdvanceMs: isolation.WATCHDOG_MS + 1 });
    await expect(runOwnedNativeScenario('public-cli-hook', runtime.dependencies)).rejects
      .toMatchObject({ isolationEvidence: { watchdogFired: true } });
    expect(runtime.spawnCount()).toBe(0);
    expect(fs.existsSync(root.directory)).toBe(true);
    fs.rmSync(root.directory, { recursive: true, force: true });
  });

  test('sync and awaited async preparation failures retain only fixed stage evidence', async () => {
    const canary = 'PRIVATE_PREPARATION_CANARY:/private/source/path';
    const syncRoot = snapshotFixtureDirectory();
    const syncRuntime = fakeRuntime({ scenarioId: 'public-cli-hook', rootHandle: syncRoot });
    let syncFailure;
    try {
      await runOwnedNativeScenario('public-cli-hook', { ...syncRuntime.dependencies,
        sourceIdentityImpl: () => { throw new Error(canary); } });
    } catch (error) { syncFailure = error; }
    expect(syncFailure).toMatchObject({ isolationEvidence: {
      validationFailure: { stage: 'prepare-source', classification: 'preparation' },
      watchdogFired: false, hardExpired: false, cleanup: 'unstarted', closeSeen: false
    } });
    expect(syncRuntime.spawnCount()).toBe(0);
    expect(fs.existsSync(syncRoot.directory)).toBe(true);
    const syncWitness = fs.readFileSync(path.join(syncRoot.directory, 'witness.jsonl'), 'utf8');
    expect(syncWitness).toContain('"stage":"prepare-source","classification":"preparation"');
    expect(JSON.stringify({ error: syncFailure.message, evidence: syncFailure.isolationEvidence, syncWitness }))
      .not.toContain(canary);
    fs.rmSync(syncRoot.directory, { recursive: true, force: true });

    const asyncRoot = snapshotFixtureDirectory();
    const asyncRuntime = fakeRuntime({ scenarioId: 'public-cli-hook', rootHandle: asyncRoot });
    const admissionModule = './helpers/delivery-project-closeout-v2-isolation-admission';
    let asyncIsolation;
    jest.doMock(admissionModule, () => ({
      ...jest.requireActual(admissionModule),
      createPrivateJestConfig: async () => { throw new Error(canary); }
    }));
    try {
      jest.isolateModules(() => {
        asyncIsolation = require('./helpers/delivery-project-closeout-v2-isolation');
      });
      let asyncFailure;
      try {
        await asyncIsolation.runOwnedNativeScenario('public-cli-hook', asyncRuntime.dependencies);
      } catch (error) { asyncFailure = error; }
      expect(asyncFailure).toMatchObject({ isolationEvidence: {
        validationFailure: { stage: 'prepare-jest-config', classification: 'preparation' },
        watchdogFired: false, hardExpired: false, cleanup: 'unstarted', closeSeen: false
      } });
      expect(asyncRuntime.spawnCount()).toBe(0);
      expect(fs.existsSync(asyncRoot.directory)).toBe(true);
      const asyncWitness = fs.readFileSync(path.join(asyncRoot.directory, 'witness.jsonl'), 'utf8');
      expect(asyncWitness).toContain('"stage":"prepare-jest-config","classification":"preparation"');
      expect(JSON.stringify({ error: asyncFailure.message, evidence: asyncFailure.isolationEvidence, asyncWitness }))
        .not.toContain(canary);
    } finally {
      jest.dontMock(admissionModule);
      fs.rmSync(asyncRoot.directory, { recursive: true, force: true });
    }
  });

  test('never-CLOSE, stalled termination, unknown groups, and failed confirmed runs all retain evidence', async () => {
    const noCloseClock = fakeClock(), noCloseRoot = snapshotFixtureDirectory();
    const noClose = fakeRuntime({ scenarioId: 'public-cli-hook', rootHandle: noCloseRoot, clock: noCloseClock, close: false });
    const noCloseRun = runOwnedNativeScenario('public-cli-hook', noClose.dependencies);
    await noClose.registered;
    await noCloseClock.advance(isolation.WATCHDOG_MS);
    await noClose.terminationStarted;
    await noCloseClock.advance(isolation.HARD_ENVELOPE_MS - isolation.WATCHDOG_MS);
    await expect(noCloseRun).rejects.toMatchObject({ cleanupUnknown: true });
    expect(fs.existsSync(noCloseRoot.directory)).toBe(true);

    const stalledClock = fakeClock(), stalledRoot = snapshotFixtureDirectory();
    const stalled = fakeRuntime({ scenarioId: 'public-cli-hook', rootHandle: stalledRoot, clock: stalledClock,
      close: false, stalledTermination: true });
    const stalledRun = runOwnedNativeScenario('public-cli-hook', stalled.dependencies);
    await stalled.registered;
    await stalledClock.advance(isolation.WATCHDOG_MS);
    await stalled.terminationStarted;
    await stalledClock.advance(isolation.HARD_ENVELOPE_MS - isolation.WATCHDOG_MS);
    await expect(stalledRun).rejects.toMatchObject({ cleanupUnknown: true });
    expect(fs.existsSync(stalledRoot.directory)).toBe(true);

    const unknownRoot = snapshotFixtureDirectory();
    const unknown = fakeRuntime({ scenarioId: 'public-cli-hook', rootHandle: unknownRoot, cleanup: 'unknown', nested: true });
    await expect(runOwnedNativeScenario('public-cli-hook', unknown.dependencies)).rejects.toMatchObject({ cleanupUnknown: true });
    expect(fs.existsSync(unknownRoot.directory)).toBe(true);

    const failedRoot = snapshotFixtureDirectory();
    const failed = fakeRuntime({ scenarioId: 'public-cli-hook', rootHandle: failedRoot, exitCode: 1, cleanup: 'confirmed' });
    await expect(runOwnedNativeScenario('public-cli-hook', failed.dependencies)).rejects.toThrow(/admission-or-result-validation-failed/);
    expect(fs.existsSync(failedRoot.directory)).toBe(true);
    for (const root of [noCloseRoot, stalledRoot, unknownRoot, failedRoot]) {
      expect(fs.readFileSync(path.join(root.directory, 'witness.jsonl'), 'utf8')).toMatch(/"kind":"failure"/);
      fs.rmSync(root.directory, { recursive: true, force: true });
    }
  });

  test('late supervisor completion is closed and timely CLOSE can use the reserved settlement time', async () => {
    const lateClock = fakeClock(), lateRoot = snapshotFixtureDirectory();
    const late = fakeRuntime({ scenarioId: 'public-cli-hook', rootHandle: lateRoot, clock: lateClock, delayedSupervisor: true });
    const lateRun = runOwnedNativeScenario('public-cli-hook', late.dependencies);
    await late.supervisorStarted;
    await lateClock.advance(isolation.WATCHDOG_MS);
    await expect(lateRun).rejects.toMatchObject({ isolationEvidence: { watchdogFired: true } });
    expect(late.spawnCount()).toBe(0);
    late.resolveLateSupervisor();
    await late.lateClosed;
    expect(fs.existsSync(lateRoot.directory)).toBe(true);
    fs.rmSync(lateRoot.directory, { recursive: true, force: true });

    const clock = fakeClock(), root = snapshotFixtureDirectory();
    const runtime = fakeRuntime({ scenarioId: 'owned-snapshot-mask', rootHandle: root, clock,
      closeAtWorkMs: isolation.WATCHDOG_MS - 1, settlementDelayMs: 1000 });
    const result = await runOwnedNativeScenario('owned-snapshot-mask', runtime.dependencies);
    expect(result).toMatchObject({ exitCode: 0, closeSeen: true, cleanup: 'confirmed', watchdogFired: false });
    expect(clock.nowNs()).toBeGreaterThan(BigInt(isolation.WATCHDOG_MS) * 1000000n);
    expect(fs.existsSync(root.directory)).toBe(false);
  });

  test('SIGABRT without a recognized Node fatal token remains an unknown abort', async () => {
    const root = snapshotFixtureDirectory();
    const runtime = fakeRuntime({ scenarioId: 'public-cli-hook', rootHandle: root, closeSignal: 'SIGABRT' });
    await expect(runOwnedNativeScenario('public-cli-hook', runtime.dependencies)).rejects
      .toMatchObject({ isolationEvidence: { fatalCategory: 'unknown-abort', signal: 'SIGABRT', closeSeen: true } });
    const witness = fs.readFileSync(path.join(root.directory, 'witness.jsonl'), 'utf8');
    expect(witness).toMatch(/"category":"unknown-abort"/);
    expect(witness).not.toMatch(/FATAL ERROR|stack|private\/path|SECRET_SENTINEL/);
    fs.rmSync(root.directory, { recursive: true, force: true });
  });

  test('the parent mask remains unchanged around a successful stubbed child', async () => {
    const before = process.umask(), root = snapshotFixtureDirectory();
    const runtime = fakeRuntime({ scenarioId: 'owned-snapshot-mask', rootHandle: root });
    const result = await runOwnedNativeScenario('owned-snapshot-mask', runtime.dependencies);
    expect(result).toMatchObject({ scenarioId: 'owned-snapshot-mask', exitCode: 0, closeSeen: true,
      cleanup: 'confirmed', selectedCount: 1, coverageMergedFiles: 0 });
    expect(process.umask()).toBe(before);
    expect(fs.existsSync(root.directory)).toBe(false);
  });
});
