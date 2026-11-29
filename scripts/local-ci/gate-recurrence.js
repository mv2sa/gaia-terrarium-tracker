'use strict';

const fs = require('fs');
const path = require('path');
const { git } = require('./candidate-inputs');
const { trustedDirectory, readPrivateRegularFile } = require('../delivery/admin-store-private');
const { withSourceDirectoryLock } = require('../delivery/source-native-directory-lock');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../lib/atomic-write');
const { ALL_STAGE_COMMANDS } = require('./command-manifest');
const { parseJestRecurrence, parseNativeList, parseNativeBoundary } = require('./recurrence-jest');

const MAX_BYTES = 1572864;
const IDS = new Set(ALL_STAGE_COMMANDS.map(item => item.id));
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const TREE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SIGNAL = /^SIG(?:ABRT|BUS|FPE|HUP|ILL|INT|KILL|PIPE|QUIT|SEGV|TERM)$/;
const fail = () => { throw new Error('Invalid recurrence history.'); };
const time = value => Number.isSafeInteger(value) && value >= 0;
function record(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail();
  const own = Reflect.ownKeys(value);
  if (keys && (own.length !== keys.length || keys.some(key => !own.includes(key)))) fail();
  for (const key of own) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !d || !d.enumerable || !Object.hasOwn(d, 'value')) fail();
  }
  return value;
}
function array(value, max) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max) fail();
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d || !Object.hasOwn(d, 'value') || !d.enumerable) fail();
  }
  if (Reflect.ownKeys(value).length !== value.length + 1) fail();
  return value;
}
function caseRecord(item) {
  record(item, ['id', 'file', 'status']);
  if (typeof item.id !== 'string' || !HASH.test(item.id) || typeof item.file !== 'string' ||
      item.file.length >= 240 || !/^tests\/[A-Za-z0-9_./-]+$/.test(item.file) ||
      item.file.split('/').some(segment => !segment || segment === '.' || segment === '..') ||
      !['failed', 'passed'].includes(item.status)) fail();
  return { id: item.id, file: item.file, status: item.status };
}
function storedJest(value) {
  if (value === null) return null;
  record(value, ['seed', 'observed', 'omitted', 'omittedFailures', 'omittedWatchedPasses', 'cases']);
  if (value.seed !== '42' || ![value.observed, value.omitted, value.omittedFailures, value.omittedWatchedPasses].every(time)) fail();
  const cases = array(value.cases, 100).map(caseRecord);
  const accounted = [value.omitted, value.omittedFailures, value.omittedWatchedPasses, cases.length]
    .reduce((sum, item) => sum + item, 0);
  if (!Number.isSafeInteger(accounted) || accounted > value.observed) fail();
  if (new Set(cases.map(item => item.id)).size !== cases.length ||
      cases.some((item, i) => item.status === 'failed' && cases.slice(0, i).some(previous => previous.status === 'passed'))) fail();
  return { seed: '42', observed: value.observed, omitted: value.omitted,
    omittedFailures: value.omittedFailures, omittedWatchedPasses: value.omittedWatchedPasses, cases };
}
function storedRun(value) {
  record(value);
  const hasNative = Object.hasOwn(value, 'native');
  record(value, ['runId', 'candidateTree', 'comparisonBase', 'sourceDigest', 'dependencyDigest', 'policyDigest',
    'toolchainDigest', 'environmentDigest', 'startedAt', 'endedAt', 'outcome', 'commands', 'jest', ...(hasNative ? ['native'] : [])]);
  if (typeof value.runId !== 'string' || !UUID.test(value.runId) || typeof value.candidateTree !== 'string' ||
      !TREE.test(value.candidateTree) || typeof value.toolchainDigest !== 'string' || !HASH.test(value.toolchainDigest) ||
      typeof value.environmentDigest !== 'string' || !HASH.test(value.environmentDigest) ||
      typeof value.comparisonBase !== 'string' || !TREE.test(value.comparisonBase) ||
      !['sourceDigest', 'dependencyDigest', 'policyDigest'].every(key => typeof value[key] === 'string' && HASH.test(value[key])) ||
      !time(value.startedAt) || !time(value.endedAt) || value.endedAt < value.startedAt ||
      !['passed', 'failed', 'aborted'].includes(value.outcome) || value.outcome === 'aborted' && value.jest !== null) fail();
  const commands = array(value.commands, IDS.size).map(item => {
    record(item, ['id', 'status']);
    if (!IDS.has(item.id) || !['failed', 'infrastructure'].includes(item.status)) fail();
    return { id: item.id, status: item.status };
  });
  if (new Set(commands.map(item => item.id)).size !== commands.length) fail();
  const native = hasNative ? parseNativeList(value.native, parseNativeBoundary) : null;
  if (hasNative && (!native || value.outcome !== 'failed' || !commands.some(item => item.id === 'test' && item.status === 'failed'))) fail();
  return { runId: value.runId, candidateTree: value.candidateTree, comparisonBase: value.comparisonBase, sourceDigest: value.sourceDigest,
    dependencyDigest: value.dependencyDigest, policyDigest: value.policyDigest, toolchainDigest: value.toolchainDigest,
    environmentDigest: value.environmentDigest, startedAt: value.startedAt, endedAt: value.endedAt,
    outcome: value.outcome, commands, jest: storedJest(value.jest), ...(native ? { native } : {}) };
}
const compare = (a, b) => a.startedAt - b.startedAt || a.runId.localeCompare(b.runId);
function validateRecurrenceHistory(value) {
  record(value, ['version', 'runs']);
  if (value.version !== 1) fail();
  const runs = array(value.runs, 30).map(storedRun);
  if (!runs.length || new Set(runs.map(item => item.runId)).size !== runs.length ||
      runs.some((item, index) => index && compare(runs[index - 1], item) >= 0)) fail();
  return { version: 1, runs };
}
function directory(cwd) {
  const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { noLazyFetch: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, maxBuffer: 4096 }).trim();
  if (!path.isAbsolute(common) || path.resolve(common) !== common || fs.realpathSync(common) !== common ||
      trustedDirectory(common).uid !== process.getuid()) fail();
  return path.join(common, 'gate-recurrence-v1');
}
function readHistory(dir) {
  try {
    return validateRecurrenceHistory(JSON.parse(readPrivateRegularFile(path.join(dir, 'history.json'), { maxBytes: MAX_BYTES }).text));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
function readGateRecurrence(options = {}) {
  try {
    record(options);
    const { cwd = process.cwd() } = options;
    const dir = directory(cwd);
    try { trustedDirectory(dir, { privateMode: true }); }
    catch (error) { if (error.code === 'ENOENT') return { status: 'no-history' }; throw error; }
    return withSourceDirectoryLock(dir, () => {
      const history = readHistory(dir);
      return history ? { status: 'observed', history } : { status: 'no-history' };
    }, { privateMode: true });
  } catch (_) { return { status: 'unavailable' }; }
}
function inputCommands(commands) {
  const seen = new Set(), result = [];
  for (const item of array(commands, IDS.size)) {
    record(item, ['id', 'status', 'signal']);
    if (!IDS.has(item.id) || seen.has(item.id) || !['pass', 'fail', 'error', 'skipped', 'skipped-by-fail-fast', 'cancelled'].includes(item.status) ||
        !(item.signal === null || typeof item.signal === 'string' && SIGNAL.test(item.signal))) fail();
    seen.add(item.id);
    if (item.signal || item.status === 'error') result.push({ id: item.id, status: 'infrastructure' });
    else if (item.status === 'fail') result.push({ id: item.id, status: 'failed' });
  }
  return result;
}
function validatedJest(value) {
  if (value === null) return null;
  record(value, ['version', 'seed', 'observed', 'omitted', 'cases']);
  for (const item of array(value.cases, 40000)) record(item, ['id', 'file', 'status']);
  const parsed = parseJestRecurrence(value);
  if (!parsed) fail();
  return parsed;
}
function inputJest(value, watched) {
  if (value === null) return null;
  const order = (a, b) => a.id.localeCompare(b.id) || a.file.localeCompare(b.file);
  const failures = [], passes = [];
  let failureCount = 0, passCount = 0;
  for (const item of value.cases) {
    const target = item.status === 'failed' ? failures : watched.has(item.id) ? passes : null;
    if (!target) continue;
    if (target === failures) failureCount++; else passCount++;
    target.push(item);
    target.sort(order);
    if (target.length > 100) target.pop();
  }
  const kept = [...failures, ...passes].slice(0, 100);
  return { seed: '42', observed: value.observed, omitted: value.omitted,
    omittedFailures: Math.max(0, failureCount - 100),
    omittedWatchedPasses: Math.max(0, passCount - Math.max(0, 100 - failureCount)), cases: kept };
}
function recordGateRecurrence(options = {}) {
  try {
    record(options);
    const hasNative = Object.hasOwn(options, 'native');
    const { cwd = process.cwd(), runId, candidate, startedAt, endedAt, outcome, commands, jest, native } = options;
    record(options, ['runId', 'candidate', 'startedAt', 'endedAt', 'outcome', 'commands', 'jest',
      ...(Object.hasOwn(options, 'cwd') ? ['cwd'] : []), ...(hasNative ? ['native'] : [])]);
    record(candidate);
    const parsedJest = validatedJest(jest);
    if (outcome === 'aborted' && parsedJest !== null) fail();
    const base = { runId, candidateTree: candidate.candidateTree, comparisonBase: candidate.comparisonBase, sourceDigest: candidate.sourceDigest,
      dependencyDigest: candidate.dependencyDigest, policyDigest: candidate.policyDigest, toolchainDigest: candidate.toolchainDigest,
      environmentDigest: candidate.environmentDigest, startedAt, endedAt, outcome,
      commands: inputCommands(commands), jest: null, ...(hasNative ? { native } : {}) };
    storedRun(base);
    const dir = directory(cwd);
    try { fs.mkdirSync(dir, { mode: 0o700 }); fsyncDirectory(fs, path.dirname(dir)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = trustedDirectory(dir, { privateMode: true });
    return withSourceDirectoryLock(dir, () => {
      const history = readHistory(dir) || { version: 1, runs: [] };
      const previous = history.runs.find(item => item.runId === runId);
      const watched = new Set([...history.runs.filter(item => item.runId !== runId), base].sort(compare).slice(-30).filter(item => item !== base && compare(item, base) < 0)
        .flatMap(item => item.jest?.cases.filter(entry => entry.status === 'failed').map(entry => entry.id) || []));
      base.jest = inputJest(parsedJest, watched);
      if (previous) return JSON.stringify(previous) === JSON.stringify(storedRun(base));
      // This rolling window covers retained observations only, not unrecorded executions.
      history.runs.push(storedRun(base));
      history.runs.sort(compare);
      history.runs = history.runs.slice(-30);
      const data = JSON.stringify(validateRecurrenceHistory(history));
      if (Buffer.byteLength(data) > MAX_BYTES) fail();
      writeFileAtomicDurable(fs, path.join(dir, 'history.json'), data, { mode: 0o600 });
      return true;
    }, { privateMode: true, expected: { device: stat.dev, inode: stat.ino } });
  } catch (_) { return false; }
}

module.exports = { recordGateRecurrence, readGateRecurrence, validateRecurrenceHistory };
