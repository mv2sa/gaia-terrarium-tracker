'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { snapshotFixtureDirectory } = require('./local-ci-snapshot-fixture');
const admission = require('./delivery-project-closeout-v2-isolation-admission');
const childApi = require('./delivery-project-closeout-v2-isolation-child');
const coverageApi = require('./delivery-project-closeout-v2-isolation-coverage');
const supervision = require('../../scripts/local-ci/delivery-supervision');

const WORK_BUDGET_MS = 280000;
const HARD_ENVELOPE_MS = 299000;
const MAX_JEST_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_WITNESS_EVENTS = 96;
const MAX_WITNESS_BYTES = 64 * 1024;
const MAX_MARKER_LINE_BYTES = 4096;
const MAX_BODY_FAILURES = 1;
const WITNESS_FILE = 'witness.jsonl';
const PHASES = new Set(admission.PHASES);
const MASK_NAMES = new Set(['public-set-077', 'public-restore-original',
  'owned-snapshot-set-002', 'owned-snapshot-restore-parent']);
const BODY_PHASES = new Set(['fixture', 'publicvalidation', 'Husky', 'transport-review']);
const HEAP_FATAL_PATTERNS = [
  /^FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory$/,
  /^FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory$/,
  /^FATAL ERROR: MarkCompactCollector:.*Allocation failed - JavaScript heap out of memory$/,
  /^FATAL ERROR: Allocation failed - JavaScript heap out of memory$/
];
const NATIVE_FATAL_PATTERNS = [
  /^FATAL ERROR: (?:Check failed|CHECK failed|Assertion failed)(?::|$)/,
  /^FATAL ERROR: v8::ToLocalChecked Empty MaybeLocal\.$/,
  /^node(?:\[\d+\])?: .*Assertion .* failed\.$/
];
const ORIGINAL_MARKERS = new Map([
  ['[native-closeout] public six-command snapshot passed', 'publicvalidation'],
  ['[native-closeout] pinned Husky fixture is ready', 'Husky'],
  ['[native-closeout] starting local-bare witnessed source push', 'transport-review'],
  ['[native-closeout] local-bare witnessed source push passed', 'transport-review'],
  ['[native-closeout] checking exact-head review refusal', 'transport-review'],
  ['[native-closeout] starting exact-evidence review merge fixture', 'transport-review'],
  ['[native-closeout] exact-evidence review merge passed', 'transport-review']
]);

const monotonicNs = () => process.hrtime.bigint().toString();
const isRecord = admission.isRecord;

function createDeadline(nowNsImpl = () => process.hrtime.bigint()) {
  const started = nowNsImpl();
  const elapsedMs = () => Number((nowNsImpl() - started) / 1000000n);
  return { started, elapsedMs, workRemainingMs: () => Math.max(0, WORK_BUDGET_MS - elapsedMs()),
    hardRemainingMs: () => Math.max(0, HARD_ENVELOPE_MS - elapsedMs()),
    workExpired: () => elapsedMs() >= WORK_BUDGET_MS,
    hardExpired: () => elapsedMs() >= HARD_ENVELOPE_MS };
}

function createBudgetSignals(deadline, state, deps = {}) {
  const setTimer = deps.setTimeoutImpl || setTimeout, clearTimer = deps.clearTimeoutImpl || clearTimeout;
  let resolveWork, resolveHard;
  const workExpired = new Promise(resolve => { resolveWork = resolve; });
  const hardExpired = new Promise(resolve => { resolveHard = resolve; });
  const workTimer = setTimer(() => {
    state.watchdogFired = true;
    resolveWork({ kind: 'work-expired' });
    startTermination(state, deps).catch(() => {});
  }, Math.max(1, deadline.workRemainingMs()));
  const hardTimer = setTimer(() => {
    state.hardExpired = true;
    resolveHard({ kind: 'hard-expired' });
    startTermination(state, deps).catch(() => {});
  }, Math.max(1, deadline.hardRemainingMs()));
  return { workExpired, hardExpired, clearWork: () => clearTimer(workTimer),
    close() { clearTimer(workTimer); clearTimer(hardTimer); } };
}

function createWitnessWriter(file, fsImpl = fs) {
  const fd = fsImpl.openSync(file, fsImpl.constants.O_WRONLY | fsImpl.constants.O_APPEND |
    fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_NOFOLLOW, 0o600);
  const identity = fsImpl.fstatSync(fd);
  if (!identity.isFile() || identity.uid !== process.getuid() || (identity.mode & 0o7777) !== 0o600 || identity.nlink !== 1) {
    fsImpl.closeSync(fd);
    throw new Error('Owned witness file creation failed.');
  }
  let size = 0, events = 0, closed = false;
  return {
    append(value) {
      if (closed || ++events > MAX_WITNESS_EVENTS) throw new Error('Owned witness event bound exceeded.');
      const buffer = Buffer.from(`${JSON.stringify(value)}\n`);
      if (buffer.length > 2048 || size + buffer.length > MAX_WITNESS_BYTES) throw new Error('Owned witness size bound exceeded.');
      const current = fsImpl.fstatSync(fd), byPath = fsImpl.lstatSync(file);
      if (current.dev !== identity.dev || current.ino !== identity.ino || current.nlink !== 1 ||
          (current.mode & 0o7777) !== 0o600 || byPath.dev !== identity.dev || byPath.ino !== identity.ino ||
          byPath.nlink !== 1 || !byPath.isFile() || byPath.isSymbolicLink()) throw new Error('Owned witness identity changed.');
      let offset = 0;
      while (offset < buffer.length) offset += fsImpl.writeSync(fd, buffer, offset, buffer.length - offset);
      fsImpl.fsyncSync(fd);
      size += buffer.length;
    },
    close() { if (!closed) { closed = true; fsImpl.closeSync(fd); } }
  };
}

function recordPhase(state, phase, at = monotonicNs()) {
  if (!PHASES.has(phase) || state.phases.length >= 32 || !/^\d{1,20}$/.test(at)) {
    throw new Error('Owned phase witness is invalid.');
  }
  const event = { phase, monotonicNs: at };
  state.currentPhase = phase;
  state.phases.push(event);
  state.witness?.append({ kind: 'phase', ...event });
}

function fatalCategoryForLine(line) {
  if (HEAP_FATAL_PATTERNS.some(pattern => pattern.test(line))) return 'heap-fatal';
  if (NATIVE_FATAL_PATTERNS.some(pattern => pattern.test(line))) return 'native-fatal';
  return null;
}

function recordFatalCategory(state, category, fail) {
  if (!['heap-fatal', 'native-fatal', 'unknown-abort'].includes(category)) return fail();
  if (state.fatalCategory) return state.fatalCategory === category ? undefined : fail();
  state.fatalCategory = category;
  state.fatalRecordCount++;
  state.witness.append({ kind: 'fatal-category', category, phase: BODY_PHASES.has(state.currentPhase)
    ? state.currentPhase : 'fixture', pid: state.child?.pid || null, monotonicNs: monotonicNs() });
}

function recordGroupObservation(record, state, deps = {}) {
  if (record?.type !== 'registered') return;
  const isObservation = deps.isObservationImpl || supervision.isSupervisionObservation;
  if (!isObservation(record)) throw new Error('Owned child group observation is untrusted.');
  if (!state.childIdentity || record.registrationSealed || !record.owner || !record.supervisor ||
      record.supervisor.pid !== state.parent.pid || record.supervisor.start !== state.parent.start ||
      record.supervisor.bootId !== state.parent.bootId || record.owner.pid !== state.childIdentity.pid ||
      record.owner.start !== state.childIdentity.start || record.owner.bootId !== state.parent.bootId ||
      !Array.isArray(record.groups) || record.groups.length > supervision.POLICY.groups) {
    throw new Error('Owned child group observation is invalid.');
  }
  for (const group of record.groups) {
    if (!isRecord(group) || !Number.isSafeInteger(group.pid) || group.pid < 2 || group.pgid !== group.pid ||
        group.bootId !== state.parent.bootId || !/^\d+$/.test(group.start || '')) throw new Error('Owned child group incarnation is invalid.');
    const previous = state.groups.get(group.pid);
    if (previous && previous.start !== group.start) throw new Error('Owned child group PID incarnation changed.');
    if (!previous) {
      const saved = { pid: group.pid, pgid: group.pgid, start: group.start, bootId: group.bootId,
        ownerPid: record.owner.pid, ownerStart: record.owner.start };
      state.groups.set(group.pid, saved);
      state.witness.append({ kind: 'group', ...saved, monotonicNs: monotonicNs() });
    }
  }
}

function preflightOwnedTermination(state, deps = {}) {
  const identity = deps.identityImpl || supervision.identity, boot = deps.bootIdentityImpl || admission.bootIdentity;
  const child = state.childIdentity;
  if (!child || !Number.isSafeInteger(child.pid) || child.pid < 2 || child.bootId !== state.parent.bootId) return false;
  const rootGroup = state.groups.get(child.pid);
  if (rootGroup && (rootGroup.start !== child.start || rootGroup.ownerPid !== child.pid || rootGroup.ownerStart !== child.start)) return false;
  try {
    const root = identity(child.pid);
    if (root.start !== child.start || root.group !== child.pid || root.parent !== state.parent.pid || boot() !== child.bootId) return false;
  } catch (error) {
    if (!['ENOENT', 'ESRCH'].includes(error.code) || !rootGroup) return false;
  }
  for (const group of state.groups.values()) {
    if (group.ownerPid !== child.pid || group.ownerStart !== child.start || group.bootId !== child.bootId) return false;
    try {
      const current = identity(group.pid);
      if (current.start !== group.start || current.group !== group.pgid || boot() !== group.bootId) return false;
    } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) return false; }
  }
  return true;
}

function captureChildIdentity(state, deps = {}) {
  if (state.childIdentity || !Number.isSafeInteger(state.child?.pid) || state.child.pid < 2) return Boolean(state.childIdentity);
  const identity = (deps.identityImpl || supervision.identity)(state.child.pid);
  const bootId = (deps.bootIdentityImpl || admission.bootIdentity)();
  if (identity.pid !== state.child.pid || identity.parent !== state.parent.pid || identity.group !== state.child.pid || bootId !== state.parent.bootId ||
      !/^\d+$/.test(identity.start || '')) throw new Error('Owned child process incarnation is invalid.');
  state.childIdentity = { pid: identity.pid, start: identity.start, bootId };
  if (!state.startupRecorded) {
    state.startupRecorded = true;
    recordPhase(state, 'childstartup');
  }
  return true;
}

function startTermination(state, deps = {}) {
  if (state.terminationPromise) return state.terminationPromise;
  if (!state.childIdentity) {
    try { captureChildIdentity(state, deps); } catch (_) { /* no signal without an exact process identity */ }
  }
  if (!state.supervision || !state.childIdentity || !preflightOwnedTermination(state, deps)) {
    state.terminationPromise = Promise.resolve({ cleanup: 'unknown' });
    return state.terminationPromise;
  }
  state.terminationPromise = Promise.resolve().then(() => state.supervision.terminate());
  state.terminationPromise.catch(() => {});
  return state.terminationPromise;
}

function raceWithSignals(promise, signals) {
  const settled = Promise.resolve().then(() => promise).then(value => ({ kind: 'value', value }), error => ({ kind: 'error', error }));
  return Promise.race([settled, ...signals]);
}

function writeSafeEvidence(state, kind, extra = {}) {
  if (!state.witness) return;
  const safe = { kind, scenarioId: state.scenarioId,
    ...(state.admission ? { sourceSha256: state.admission.testSha256, sourceIdentity: state.admission.sourceIdentity } : {}),
    ...extra, monotonicNs: monotonicNs() };
  state.witness.append(safe);
}

function assertWorkAvailable(deadline) {
  if (deadline.workExpired()) throw new Error('Owned native scenario exceeded its entry work budget.');
}

async function prepareOwnedRun(state, deps, deadline) {
  const fsImpl = deps.fsImpl || fs, sourceRoot = fsImpl.realpathSync(deps.sourceRoot || path.resolve(__dirname, '../..'));
  state.sourceRoot = sourceRoot;
  const rootHandle = (deps.createRoot || snapshotFixtureDirectory)();
  if (!rootHandle || !admission.safePath(rootHandle.directory)) throw new Error('Owned fixture root was not created.');
  state.root = fsImpl.realpathSync(rootHandle.directory);
  state.rootIdentity = admission.validatePrivateOwnedRoot(state.root, undefined, fsImpl);
  state.witness = createWitnessWriter(path.join(state.root, WITNESS_FILE), fsImpl);
  admission.assertOutsideSourceAndTmp(state.root, sourceRoot, (deps.env || process.env).TMPDIR);
  assertWorkAvailable(deadline);
  const source = admission.captureSourceIdentity(sourceRoot,
    { sourceIdentityImpl: deps.sourceIdentityImpl || require('../../scripts/local-ci/candidate-inputs').sourceIdentity, fsImpl });
  state.source = source;
  const env = deps.env || process.env;
  const outerCoverage = Object.hasOwn(deps, 'outerCoverage') ? deps.outerCoverage : globalThis.__coverage__;
  if (outerCoverage !== undefined && outerCoverage !== null && !isRecord(outerCoverage)) throw new Error('Outer Istanbul map is malformed.');
  state.outerCoverage = outerCoverage;
  state.coverageEnabled = outerCoverage !== undefined && outerCoverage !== null;
  state.execPath = deps.execPath || admission.CAPTURED_EXEC_PATH;
  if (state.execPath !== admission.CAPTURED_EXEC_PATH) throw new Error('Captured Node executable identity differs.');
  state.jestBin = deps.jestBin || admission.resolveJestBinary(sourceRoot, fsImpl);
  if (!admission.safePath(state.jestBin) || fsImpl.realpathSync(state.jestBin) !== state.jestBin) {
    throw new Error('Prepared Jest executable is invalid.');
  }
  const parentIdentity = (deps.identityImpl || supervision.identity)(process.pid);
  state.parent = { pid: parentIdentity.pid, start: parentIdentity.start,
    bootId: (deps.bootIdentityImpl || admission.bootIdentity)() };
  state.babelEnvSha256 = typeof env.BABEL_ENV === 'string'
    ? crypto.createHash('sha256').update(env.BABEL_ENV).digest('hex') : null;
  if (state.coverageEnabled) {
    createPrivateDirectory(path.join(state.root, admission.CACHE_DIRECTORY), fsImpl);
    createPrivateDirectory(path.join(state.root, admission.COVERAGE_DIRECTORY), fsImpl);
    const partial = { scenarioId: state.scenarioId, sourcePath: source.sourcePath, ownedRoot: state.root, coverageBinding: {} };
    const args = admission.expectedJestArguments(partial);
    state.expectedCoverage = await coverageApi.createBabelExpectedMapProvider({ sourceRoot, jestBin: state.jestBin,
      childArgs: args, ownedRoot: state.root, execPath: state.execPath, babelEnvSha256: state.babelEnvSha256 });
  }
  assertWorkAvailable(deadline);
  state.admission = admission.makeAdmission({ scenarioId: state.scenarioId, source, root: state.root,
    rootIdentity: state.rootIdentity, parent: state.parent, execPath: state.execPath, jestBin: state.jestBin,
    coverageBinding: state.expectedCoverage?.binding || null, babelEnvSha256: state.babelEnvSha256 });
  admission.writePrivateFile(path.join(state.root, admission.ADMISSION_FILE),
    `${JSON.stringify(state.admission)}\n`, 0o600, fsImpl);
  state.witness.append({ kind: 'admission', scenarioId: state.scenarioId,
    sourceSha256: state.admission.testSha256, sourceIdentity: state.admission.sourceIdentity,
    coverageMode: state.coverageEnabled, monotonicNs: monotonicNs() });
  assertWorkAvailable(deadline);
}

function createPrivateDirectory(directory, fsImpl = fs) {
  fsImpl.mkdirSync(directory, { mode: 0o700 });
  fsImpl.chmodSync(directory, 0o700);
  const stat = fsImpl.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o700 || fsImpl.realpathSync(directory) !== directory) {
    throw new Error('Owned child cache directory is unsafe.');
  }
}

function createMarkerCollector(state, fail) {
  let buffer = '';
  const protocolPrefixes = [childApi.PHASE_MARKER, childApi.MASK_MARKER, childApi.FAILURE_MARKER];
  function recordMask(line) {
    const match = /^@@CLOSEOUT_MASK:v1:([a-z0-9-]+):([0-7]{3}):([0-7]{3}):(\d+):(\d+)$/u.exec(line);
    if (!match) return fail();
    const [, name, oldMask, newMask, pidText, at] = match;
    const pid = Number(pidText), fixedNew = name === 'public-set-077' ? '077' : name === 'owned-snapshot-set-002' ? '002' : null;
    if (!MASK_NAMES.has(name) || pid !== state.child?.pid || state.masks.length >= 8 ||
        fixedNew && fixedNew !== newMask || !/^\d{1,20}$/.test(at)) return fail();
    const event = { name, oldMask, newMask, pid, monotonicNs: at };
    state.masks.push(event);
    state.witness.append({ kind: 'mask', ...event });
  }
  function recordBodyFailure(line) {
    const match = /^@@CLOSEOUT_FAILURE:v1:(\d{1,12}):([a-z0-9-]+):([A-Za-z-]+):([a-z-]+)$/u.exec(line);
    if (!match) return fail();
    const [, pidText, scenarioId, phase, category] = match, pid = Number(pidText);
    if (!Number.isSafeInteger(pid) || pid !== state.child?.pid || scenarioId !== state.scenarioId ||
        !BODY_PHASES.has(phase) || phase !== state.currentPhase || !childApi.FAILURE_CATEGORIES.has(category) ||
        state.bodyFailureCount >= MAX_BODY_FAILURES) return fail();
    state.bodyFailureCount++;
    state.bodyFailure = { pid, scenarioId, phase, category };
    state.witness.append({ kind: 'body-failure', ...state.bodyFailure, monotonicNs: monotonicNs() });
  }
  function recordLine(raw) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const fatal = fatalCategoryForLine(line);
    if (fatal) return recordFatalCategory(state, fatal, fail);
    if (line.startsWith(childApi.FAILURE_MARKER)) return recordBodyFailure(line);
    if (line.startsWith(childApi.PHASE_MARKER)) {
      const phase = line.slice(childApi.PHASE_MARKER.length);
      if (!PHASES.has(phase) || phase === 'childstartup' || phase === 'closing') return fail();
      return recordPhase(state, phase);
    }
    if (line.startsWith(childApi.MASK_MARKER)) return recordMask(line);
    const originalPhase = ORIGINAL_MARKERS.get(line);
    if (originalPhase) recordPhase(state, originalPhase);
  }
  return {
    write(chunk) {
      let next = buffer + Buffer.from(chunk).toString('utf8'), end;
      while ((end = next.indexOf('\n')) !== -1) {
        const line = next.slice(0, end);
        if (Buffer.byteLength(line) <= MAX_MARKER_LINE_BYTES) recordLine(line);
        else if (protocolPrefixes.some(prefix => line.startsWith(prefix))) fail();
        next = next.slice(end + 1);
      }
      if (Buffer.byteLength(next) <= MAX_MARKER_LINE_BYTES) buffer = next;
      else {
        if (protocolPrefixes.some(prefix => next.startsWith(prefix))) fail();
        buffer = '';
      }
    },
    finish() {
      if (buffer.startsWith(childApi.PHASE_MARKER) || buffer.startsWith(childApi.MASK_MARKER)) fail();
      else if (buffer.startsWith(childApi.FAILURE_MARKER)) fail();
      else if (fatalCategoryForLine(buffer)) recordFatalCategory(state, fatalCategoryForLine(buffer), fail);
      else if (ORIGINAL_MARKERS.has(buffer)) recordPhase(state, ORIGINAL_MARKERS.get(buffer));
      buffer = '';
    }
  };
}

function validateMaskWitness(scenarioId, masks, pid) {
  const expected = admission.SCENARIOS[scenarioId].expectedMasks;
  if (masks.length !== expected.length || masks.some((event, index) => event.name !== expected[index] || event.pid !== pid)) {
    throw new Error('Owned child mask witness is incomplete.');
  }
  const [first, restore] = masks;
  const required = scenarioId === 'public-cli-hook' ? '077' : '002';
  if (first.newMask !== required || restore.oldMask !== required || restore.newMask !== first.oldMask ||
      BigInt(restore.monotonicNs) <= BigInt(first.monotonicNs)) throw new Error('Owned child mask restoration differs.');
}

function summarizeJestReport(report, scenarioId, sourcePath) {
  const fullName = admission.scenarioFor(scenarioId).fullName;
  if (!isRecord(report) || report.success !== true || !Array.isArray(report.testResults) ||
      report.testResults.length !== 1 || !Number.isSafeInteger(report.numPassedTests) ||
      !Number.isSafeInteger(report.numFailedTests) || !Number.isSafeInteger(report.numPendingTests)) {
    throw new Error('Owned child Jest report is malformed.');
  }
  const file = report.testResults[0];
  if (!isRecord(file) || file.name !== sourcePath || !Array.isArray(file.assertionResults)) {
    throw new Error('Owned child Jest file identity differs.');
  }
  const selected = file.assertionResults.filter(test => test?.fullName === fullName);
  const executed = file.assertionResults.filter(test => ['passed', 'failed'].includes(test?.status));
  if (selected.length !== 1 || selected[0].status !== 'passed' || executed.length !== 1 ||
      executed[0] !== selected[0] || report.numPassedTests !== 1 || report.numFailedTests !== 0 ||
      report.numRuntimeErrorTestSuites !== 0) throw new Error('Owned child did not execute exactly one passing selected case.');
  return { selectedCount: 1, executedCount: 1, passedCount: 1, pendingCount: report.numPendingTests, status: 'passed' };
}

function parseJestOutput(output, scenarioId, sourcePath) {
  const bytes = Buffer.isBuffer(output) ? output : Buffer.from(String(output));
  if (!bytes.length || bytes.length > MAX_JEST_OUTPUT_BYTES) throw new Error('Owned child Jest output exceeded its bound.');
  try { return summarizeJestReport(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), scenarioId, sourcePath); }
  catch (_) { throw new Error('Owned child Jest result frame is invalid.'); }
}

function validatePhaseWitness(scenarioId, phases) {
  const required = scenarioId === 'public-cli-hook'
    ? ['childstartup', 'fixture', 'publicvalidation', 'Husky', 'transport-review', 'closing']
    : ['childstartup', 'fixture', 'publicvalidation', 'closing'];
  let cursor = -1;
  for (const phase of required) {
    cursor = phases.findIndex((event, index) => index > cursor && event.phase === phase);
    if (cursor === -1) throw new Error('Owned child phase witness is incomplete.');
  }
  if (phases.some(event => !PHASES.has(event.phase) || !/^\d{1,20}$/.test(event.monotonicNs || ''))) {
    throw new Error('Owned child phase witness contains an unknown value.');
  }
  for (let index = 1; index < phases.length; index++) {
    if (BigInt(phases[index].monotonicNs) < BigInt(phases[index - 1].monotonicNs)) {
      throw new Error('Owned child phase witness order differs.');
    }
  }
}

function createClosePromise(state) {
  state.closePromise = new Promise(resolve => { state.resolveClose = resolve; });
  return state.closePromise;
}

async function createSupervisionBounded(state, deps, budgets) {
  const create = deps.createSupervisionImpl || supervision.createSupervision;
  const pending = Promise.resolve().then(() => create({ rootPid: () => state.child?.pid,
    onObservation: record => recordGroupObservation(record, state, deps) }));
  state.supervisionPromise = pending;
  const outcome = await raceWithSignals(pending, [budgets.workExpired, budgets.hardExpired]);
  if (outcome.kind !== 'value') {
    if (outcome.kind === 'work-expired') state.watchdogFired = true;
    if (outcome.kind === 'hard-expired') state.hardExpired = true;
    if (outcome.kind === 'error') state.supervisorFailure = true;
    pending.then(late => { state.supervision = late; late.close().catch(() => {}); }).catch(() => {});
    return false;
  }
  state.supervision = outcome.value;
  return true;
}

function attachChildStreams(state, deps, deadline, budgets) {
  const child = state.child;
  createClosePromise(state);
  state.protocolFailurePromise = new Promise(resolve => { state.resolveProtocolFailure = resolve; });
  const failProtocol = () => {
    if (state.protocolFailure) return;
    state.protocolFailure = true;
    state.resolveProtocolFailure({ kind: 'protocol-failure' });
    startTermination(state, deps).catch(() => {});
  };
  const markers = createMarkerCollector(state, failProtocol);
  child.on('spawn', () => {
    try {
      if (!captureChildIdentity(state, deps)) failProtocol();
    } catch (_) { failProtocol(); }
  });
  child.stdout.on('data', data => {
    if (state.stdoutBytes + data.length > MAX_JEST_OUTPUT_BYTES) {
      state.stdoutBytes = MAX_JEST_OUTPUT_BYTES + 1;
      state.stdout = Buffer.alloc(0);
      return failProtocol();
    }
    state.stdoutBytes += data.length;
    state.stdout = Buffer.concat([state.stdout, Buffer.from(data)]);
  });
  child.stderr.on('data', data => {
    try { markers.write(data); } catch (_) { failProtocol(); }
  });
  child.on('error', () => failProtocol());
  child.on('close', (code, signal) => {
    state.closeSeen = true;
    state.closeInfo = { code, signal: signal || null };
    state.closeAtMs = deadline.elapsedMs();
    if (state.closeAtMs >= WORK_BUDGET_MS) state.watchdogFired = true;
    budgets.clearWork();
    try { markers.finish(); } catch (_) { failProtocol(); }
    if (state.closeInfo.signal === 'SIGABRT' && !state.fatalCategory) {
      try { recordFatalCategory(state, 'unknown-abort', failProtocol); }
      catch (_) { failProtocol(); }
    }
    state.resolveClose(state.closeInfo);
    startTermination(state, deps).catch(() => {});
  });
  return state.closePromise;
}

async function launchAndObserve(state, deps, deadline, budgets) {
  if (!await createSupervisionBounded(state, deps, budgets)) {
    if (state.hardExpired) return { kind: 'hard-expired' };
    if (state.watchdogFired) return { kind: 'work-expired' };
    return { kind: 'supervisor-failed' };
  }
  if (deadline.workExpired()) {
    state.watchdogFired = true;
    return { kind: 'work-expired' };
  }
  const env = admission.makeChildEnvironment(state.admission, state.supervision.control, deps.env || process.env);
  const args = admission.expectedJestArguments(state.admission);
  const child = (deps.spawnImpl || spawn)(state.execPath, [state.jestBin, ...args], {
    cwd: state.sourceRoot, env, detached: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  if (!child || !child.stdout || !child.stderr || typeof child.on !== 'function') {
    throw new Error('Owned Jest child did not provide bounded process streams.');
  }
  state.child = child;
  const closed = attachChildStreams(state, deps, deadline, budgets);
  return raceWithSignals(closed, [budgets.workExpired, budgets.hardExpired, state.protocolFailurePromise]);
}

async function settleOwnedRun(state, deps, deadline, budgets) {
  if (state.child && !state.terminationPromise) startTermination(state, deps);
  if (state.terminationPromise) {
    const termination = await raceWithSignals(state.terminationPromise, [budgets.hardExpired]);
    if (termination.kind === 'value') state.termination = termination.value;
    else state.hardExpired = true;
  }
  if (state.child && !state.closeSeen && state.closePromise) {
    const closed = await raceWithSignals(state.closePromise, [budgets.hardExpired]);
    if (closed.kind === 'value') {
      state.closeInfo = closed.value;
      state.closeSeen = true;
      state.closeAtMs ??= deadline.elapsedMs();
    } else state.hardExpired = true;
  }
  state.cleanup = state.termination?.cleanup === 'confirmed' ? 'confirmed' :
    state.termination ? 'unknown' : 'unstarted';
  if (!state.closeSeen || state.cleanup !== 'confirmed') { state.settled = true; return false; }
  try { recordPhase(state, 'closing'); }
  catch (_) { state.protocolFailure = true; state.settled = true; return false; }
  state.settled = true;
  return true;
}

async function validateOwnedResult(state, deps, deadline) {
  if (!state.closeSeen || state.cleanup !== 'confirmed' || state.watchdogFired || state.hardExpired || state.protocolFailure ||
      state.bodyFailure || state.fatalCategory ||
      deadline.hardExpired() || state.closeAtMs >= WORK_BUDGET_MS || state.closeInfo.code !== 0 || state.closeInfo.signal !== null) {
    throw new Error('Owned child settlement or exit did not qualify.');
  }
  const report = parseJestOutput(state.stdout, state.scenarioId, state.admission.sourcePath);
  validateMaskWitness(state.scenarioId, state.masks, state.child.pid);
  validatePhaseWitness(state.scenarioId, state.phases);
  const actual = admission.captureSourceIdentity(state.sourceRoot, {
    sourceIdentityImpl: deps.sourceIdentityImpl || require('../../scripts/local-ci/candidate-inputs').sourceIdentity,
    fsImpl: deps.fsImpl || fs
  });
  if (actual.sourceIdentity.candidateTree !== state.source.sourceIdentity.candidateTree ||
      actual.sourceIdentity.sourceDigest !== state.source.sourceIdentity.sourceDigest ||
      actual.testSha256 !== state.admission.testSha256) throw new Error('Owned candidate source identity changed.');
  let coverage = { mergedFiles: 0 };
  if (state.coverageEnabled) {
    state.expectedCoverage.assertCurrent();
    const mapPath = path.join(state.root, admission.COVERAGE_DIRECTORY, 'coverage-final.json');
    const childCoverage = coverageApi.readCoverageFile(mapPath);
    coverage = coverageApi.mergeExecutedCoverage({ outerCoverage: state.outerCoverage, childCoverage,
      root: state.sourceRoot, sourceManifest: coverageApi.manifestFromEntries(actual.entries),
      expectedMapProvider: state.expectedCoverage.expectedFor });
    state.expectedCoverage.assertCurrent();
  }
  if (deadline.hardExpired()) throw new Error('Owned result validation exceeded the final envelope.');
  return { report, coverage };
}

function safeEvidence(state) {
  return Object.freeze({ version: 1, scenarioId: state.scenarioId,
    ...(state.admission ? { sourceSha256: state.admission.testSha256, sourceIdentity: state.admission.sourceIdentity } : {}),
    watchdogFired: state.watchdogFired === true, hardExpired: state.hardExpired === true,
    closeSeen: state.closeSeen === true,
    exitCode: Number.isSafeInteger(state.closeInfo?.code) ? state.closeInfo.code : null,
    signal: typeof state.closeInfo?.signal === 'string' && /^SIG[A-Z0-9]+$/.test(state.closeInfo.signal)
      ? state.closeInfo.signal : null,
    cleanup: state.cleanup || 'unstarted',
    ...(state.bodyFailure ? { bodyFailure: { ...state.bodyFailure } } : {}),
    ...(state.fatalCategory ? { fatalCategory: state.fatalCategory } : {}),
    phaseWitness: state.phases.map(event => ({ ...event })),
    maskWrites: state.masks.map(event => ({ ...event })),
    registeredGroupCount: state.groups.size });
}

function failureFromState(state, reason) {
  const evidence = safeEvidence(state);
  const error = new Error(`Owned native scenario ${reason}; safe isolation witness=${JSON.stringify(evidence)}`);
  error.isolationEvidence = evidence;
  if (state.child && (!state.closeSeen || state.cleanup !== 'confirmed')) error.cleanupUnknown = true;
  return error;
}

function removeOwnedRoot(state, fsImpl = fs) {
  const root = state.root;
  admission.validatePrivateOwnedRoot(root, { dev: state.rootIdentity.dev, ino: state.rootIdentity.ino }, fsImpl);
  fsImpl.rmSync(root, { recursive: true, force: false });
}

async function finishOrRetain(state, result, reason, deps, deadline, budgets) {
  let success = Boolean(result && state.closeSeen && state.cleanup === 'confirmed' &&
    !state.watchdogFired && !state.hardExpired && state.closeAtMs < WORK_BUDGET_MS && !deadline.hardExpired());
  if (state.supervision && !state.supervisionClosed) {
    const closePromise = Promise.resolve().then(() => state.supervision.close());
    const closed = await raceWithSignals(closePromise, [budgets.hardExpired]);
    state.supervisionClosed = closed.kind === 'value';
    if (!state.supervisionClosed) { state.hardExpired = true; success = false; }
  }
  if (deadline.hardExpired() || state.hardExpired || state.closeAtMs >= WORK_BUDGET_MS) success = false;
  if (success) {
    try {
      const summary = Object.freeze({ version: 1, scenarioId: state.scenarioId,
        fullName: admission.scenarioFor(state.scenarioId).fullName,
        exitCode: state.closeInfo.code, closeSeen: true, cleanup: state.cleanup,
        sourceSha256: state.admission.testSha256, sourceIdentity: state.admission.sourceIdentity,
        selectedCount: result.report.selectedCount, executedCount: result.report.executedCount,
        passedCount: result.report.passedCount, coverageMergedFiles: result.coverage.mergedFiles,
        phaseWitness: state.phases.map(event => ({ ...event })), maskWrites: state.masks.map(event => ({ ...event })),
        registeredGroupCount: state.groups.size, watchdogFired: false });
      state.witness.append({ kind: 'complete', scenarioId: state.scenarioId, sourceSha256: state.admission.testSha256,
        registeredGroupCount: state.groups.size, monotonicNs: monotonicNs() });
      state.witness.close();
      removeOwnedRoot(state, deps.fsImpl || fs);
      state.rootRemoved = true;
      return summary;
    } catch (_) { success = false; reason = 'validated-run-retained-after-cleanup-failure'; }
  }
  try { state.witness?.append({ kind: 'failure', reason, ...safeEvidence(state), monotonicNs: monotonicNs() }); }
  catch (_) { /* a lost witness is retained with the owned root */ }
  try { state.witness?.close(); } catch (_) { /* retain root when the evidence descriptor is uncertain */ }
  throw failureFromState(state, reason);
}

async function runOwnedNativeScenario(scenarioId, dependencies = {}) {
  const deadline = createDeadline(dependencies.nowNsImpl);
  const state = { scenarioId, phases: [], masks: [], groups: new Map(), stdout: Buffer.alloc(0), stdoutBytes: 0,
    watchdogFired: false, hardExpired: false, closeSeen: false, cleanup: 'unstarted',
    bodyFailureCount: 0, fatalRecordCount: 0, currentPhase: 'childstartup' };
  const budgets = createBudgetSignals(deadline, state, dependencies);
  let reason = 'did-not-qualify', result = null;
  try {
    try {
      if (admission.validateMarkerEnvironment(dependencies.env || process.env)) {
        reason = 'recursion-refused';
        throw new Error('Owned child admission cannot recursively launch another Jest child.');
      }
      admission.scenarioFor(scenarioId);
      const prepared = await raceWithSignals(prepareOwnedRun(state, dependencies, deadline),
        [budgets.workExpired, budgets.hardExpired]);
      if (prepared.kind !== 'value') {
        state.watchdogFired ||= prepared.kind === 'work-expired';
        state.hardExpired ||= prepared.kind === 'hard-expired';
        reason = prepared.kind === 'error' ? 'admission-validation-failed' : 'entry-budget-expired-during-admission';
      } else if (deadline.workExpired()) {
        state.watchdogFired = true;
        reason = 'entry-work-budget-expired-before-launch';
      } else {
        const launched = await launchAndObserve(state, dependencies, deadline, budgets);
        if (launched.kind === 'work-expired') { state.watchdogFired = true; reason = 'owned-watchdog-expired'; }
        else if (launched.kind === 'hard-expired') { state.hardExpired = true; reason = 'hard-envelope-expired'; }
        else if (launched.kind === 'supervisor-failed') reason = 'supervisor-creation-failed';
        else if (launched.kind === 'protocol-failure') reason = 'bounded-child-protocol-failed';
        const settled = await settleOwnedRun(state, dependencies, deadline, budgets);
        if (!settled) reason = state.closeSeen ? 'owned-groups-or-supervisor-unknown' : 'owned-child-close-unknown';
        else {
          result = await validateOwnedResult(state, dependencies, deadline);
          reason = 'native-case-result-invalid';
        }
      }
    } catch (_) {
      if (reason === 'did-not-qualify') reason = 'admission-or-result-validation-failed';
    }
    if (state.child && !state.settled) {
      const settled = await settleOwnedRun(state, dependencies, deadline, budgets);
      state.settled = settled;
      if (!settled && state.closeSeen) state.cleanup = state.termination?.cleanup === 'confirmed' ? 'unknown' : state.cleanup;
    }
    if (result && !state.watchdogFired && !state.hardExpired && state.closeAtMs < WORK_BUDGET_MS && !deadline.hardExpired()) {
      state.settled = true;
      return await finishOrRetain(state, result, 'success', dependencies, deadline, budgets);
    }
    await finishOrRetain(state, null, reason, dependencies, deadline, budgets);
    throw new Error('Owned native scenario did not finish safely.');
  } finally {
    budgets.close();
    state.stdout = Buffer.alloc(0);
  }
}

async function runScenario(scenarioId, body, options = {}) {
  const record = admission.readScenarioAdmission(scenarioId, options.admissionOptions || {});
  if (!record) return runOwnedNativeScenario(scenarioId, options.parentDependencies || {});
  options.onAdmitted?.(record);
  return childApi.runAdmittedScenario(record, body);
}

function createMarkerCollectorForTest(state, fail) { return createMarkerCollector(state, fail); }

module.exports = {
  MARKER_ENV: admission.MARKER_ENV,
  ADMISSION_ENV: admission.ADMISSION_ENV,
  INTERNAL_MARKER: admission.INTERNAL_MARKER,
  SOURCE_RELATIVE: admission.SOURCE_RELATIVE,
  PHASE_MARKER: childApi.PHASE_MARKER,
  MASK_MARKER: childApi.MASK_MARKER,
  WATCHDOG_MS: WORK_BUDGET_MS,
  HARD_ENVELOPE_MS,
  MAX_JEST_OUTPUT_BYTES,
  SCENARIOS: admission.SCENARIOS,
  testNamePattern: admission.testNamePattern,
  validateAdmissionShape: admission.validateAdmissionShape,
  validateAdmissionContext: admission.validateAdmissionContext,
  validateMarkerEnvironment: admission.validateMarkerEnvironment,
  expectedJestArguments: admission.expectedJestArguments,
  validateChildCommand: admission.validateChildCommand,
  readPrivateBytes: admission.readPrivateBytes,
  readScenarioAdmission: admission.readScenarioAdmission,
  assertOwnedFixtureParent: admission.assertOwnedFixtureParent,
  writeOwnedMask: childApi.writeOwnedMask,
  captureSourceIdentity: admission.captureSourceIdentity,
  parseJestOutput,
  summarizeJestReport,
  settlementDecision: ({ closeSeen, exitCode, signal, cleanup }) =>
    closeSeen === true && exitCode === 0 && signal === null && cleanup === 'confirmed',
  shouldRemoveOwnedRoot: ({ validatedSuccess, closeSeen, cleanup, watchdogFired, hardExpired }) =>
    validatedSuccess === true && closeSeen === true && cleanup === 'confirmed' &&
    watchdogFired !== true && hardExpired !== true,
  composeDeliverySupervision: childApi.composeDeliverySupervision,
  mergeExecutedCoverage: coverageApi.mergeExecutedCoverage,
  createBabelExpectedMapProvider: coverageApi.createBabelExpectedMapProvider,
  createMarkerCollectorForTest,
  validatePhaseWitness,
  runOwnedNativeScenario,
  runScenario
};
