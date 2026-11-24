'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SOURCE_RELATIVE = 'scripts/delivery/source-supervision-evidence.js';
const VERIFIED_GUARD_SHA256 = '7c8cf939109d7f0faa21354e00d2b3e3f5045489ec34a4bf4e2e3557367f9365';
const CONTEXTS = new Set(['fixture-setup', 'cli-worker']);
const OPERATIONS = new Set(['verify-current', 'verify-transferred']);
const ERRNOS = new Set(['EACCES', 'EAGAIN', 'EBADF', 'EIO', 'EINVAL', 'EISDIR', 'EMFILE', 'ENFILE',
  'ENOTDIR', 'EPERM', 'ESTALE', 'EOVERFLOW', 'ENOENT', 'ESRCH']);
const LEGACY_IDENTITY_ERRNOS = new Set(['EACCES', 'EAGAIN', 'EBADF', 'EIO', 'EINVAL', 'EISDIR', 'EMFILE',
  'ENFILE', 'ENOTDIR', 'EPERM', 'ESTALE', 'EOVERFLOW']);
const STATES = new Set(['R', 'S', 'D', 'Z', 'T', 't', 'X', 'x', 'K', 'W', 'P', 'I']);
const FENCES = new Map([
  [531, ['strictAbsence', 'strictAbsence.owned-pid-presence-or-read-error']],
  [534, ['strictAbsence', 'strictAbsence.owned-pid-presence']],
  [552, ['strictAbsence', 'strictAbsence.proc-entry-read-or-terminal-conflict']],
  [566, ['strictAbsence', 'strictAbsence.proc-membership-or-candidate-reappearance']],
  [591, ['stableNativeProof', 'stableNativeProof.consistency-check']],
  [594, ['stableNativeProof', 'stableNativeProof.consistency-check']],
  [595, ['stableNativeProof', 'stableNativeProof.consistency-check']],
  [596, ['stableNativeProof', 'stableNativeProof.consistency-check']],
  [597, ['stableNativeProof', 'stableNativeProof.proof-construction']],
  [598, ['stableNativeProof', 'stableNativeProof.expected-proof']],
  [130, ['readVerifiedChain', 'readVerifiedChain.chain-match']],
  [772, ['verifyTransferredPushTermination', 'verifyTransferredPushTermination.view-validation']],
  [775, ['verifyTransferredPushTermination', 'verifyTransferredPushTermination.recovery-reread']],
  [777, ['verifyTransferredPushTermination', 'verifyTransferredPushTermination.recovery-consistency']],
  [779, ['verifyTransferredPushTermination', 'verifyTransferredPushTermination.current-state']],
  [783, ['verifyTransferredPushTermination', 'verifyTransferredPushTermination.current-operation']],
  [791, ['verifyTransferredPushTermination', 'verifyTransferredPushTermination.old-snapshot']],
  [793, ['verifyTransferredPushTermination', 'verifyTransferredPushTermination.reservation-reread']]
]);
const PROC_FENCES = new Set([
  'strictAbsence.owned-pid-presence', 'strictAbsence.owned-pid-presence-or-read-error',
  'strictAbsence.proc-entry-read-or-terminal-conflict', 'strictAbsence.proc-membership-or-candidate-reappearance',
  'strictAbsence.proc-enumeration-read-error', 'strictAbsence.proc-membership'
]);
const FENCE_SITES = new Set([
  'returned', 'unclassified', ...[...FENCES.values()].map(([, site]) => site),
  'strictAbsence.proc-enumeration-read-error', 'strictAbsence.proc-membership',
  'readVerifiedChain.chain-validation', 'stableNativeProof.consistency-check',
  'verifyCurrentPushTermination.unclassified-guard', 'captureCurrentReservation.reservation',
  'verifyClaimNativeBinding.binding', 'readOldPredecessorSnapshot.snapshot',
  'validateTransferredView.ownership', 'verifyTransferredPushTermination.postproof'
]);
const OBSERVATION_KEYS = [
  'version', 'context', 'processHash', 'sourceVerified', 'sequence', 'operation', 'outcome',
  'verifierErrorClass', 'verifierErrno', 'fence', 'identityCallCount', 'identityReturnedCount',
  'identityKnownErrnoCount', 'identityUnclassifiedErrorCount', 'identityObservationsTruncated',
  'lastIdentity', 'causalIdentitySequence', 'procObservation', 'captureComplete'
];
const FENCE_KEYS = ['function', 'site', 'line', 'sourceSha256'];
const LAST_IDENTITY_KEYS = [
  'sequence', 'pidHash', 'recordedRootMembership', 'rootGroupMembership', 'incarnation', 'outcome',
  'errno', 'pidMatchesRequest', 'parentValid', 'groupValid', 'startValid', 'startNonzero', 'stateClass'
];
const PROC_KEYS = [
  'identitySequence', 'readType', 'empty', 'parentValid', 'groupValid', 'startValid', 'startNonzero',
  'stateClass', 'readErrorClass', 'readErrno'
];
const SUMMARY_KEYS = [
  'version', 'context', 'processHash', 'sourceSha256', 'verifierCalls', 'verifierSuccessCount',
  'verifierRefusalCount', 'identityCallCount', 'identityReturnedCount', 'identityKnownErrnoCount',
  'identityUnclassifiedErrorCount', 'captureComplete', 'recordsTruncated', 'writerFailed'
];
const DIAGNOSTIC_KEYS = [
  'version', 'captureComplete', 'observations', 'summaries', 'invalidSidecars', 'missingSummaries', 'truncated'
];
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_SIDECAR_BYTES = 16 * 1024;
const MAX_SIDECARS_PER_DIRECTORY = 18;
const MAX_DIRECTORIES = 16;
const MAX_OBSERVATIONS = 64;
const MAX_DIAGNOSTIC_BYTES = 3072;
const MAX_CALLS = 16;
const MAX_COUNT = 1000000;

function ownData(object, key) {
  if (object === null || !['object', 'function'].includes(typeof object)) return { found: false };
  try {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    return descriptor && Object.hasOwn(descriptor, 'value')
      ? { found: true, value: descriptor.value } : { found: false };
  } catch (_) { return { found: false }; }
}

function exactKeys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  try { return Object.keys(value).sort().join(',') === [...expected].sort().join(','); }
  catch (_) { return false; }
}

function projectFields(value, expected) {
  if (!exactKeys(value, expected)) return null;
  const result = {};
  for (const key of expected) {
    const field = ownData(value, key);
    if (!field.found) return null;
    result[key] = field.value;
  }
  return result;
}

function dataArray(value, maximum) {
  if (!Array.isArray(value)) return null;
  const length = ownData(value, 'length');
  if (!length.found || !Number.isSafeInteger(length.value) || length.value < 0 || length.value > maximum) return null;
  const result = [];
  for (let index = 0; index < length.value; index++) {
    const entry = ownData(value, String(index));
    if (!entry.found) return null;
    result.push(entry.value);
  }
  return result;
}

function boolOrNull(value) { return value === null || typeof value === 'boolean'; }
function count(value, maximum = MAX_COUNT) { return Number.isSafeInteger(value) && value >= 0 && value <= maximum; }
function validHash(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }
function validPidHash(value) { return typeof value === 'string' && /^[a-f0-9]{24}$/.test(value); }
function safeErrno(value) { return typeof value === 'string' && ERRNOS.has(value) ? value : null; }

function safeSourceInfo({ checkout, sourceFile, expectedSourceSha256, fsImpl = fs } = {}) {
  try {
    const root = fsImpl.realpathSync(checkout);
    const expectedFile = path.join(root, SOURCE_RELATIVE);
    if (!path.isAbsolute(sourceFile || '') || sourceFile !== expectedFile || fsImpl.realpathSync(sourceFile) !== sourceFile) {
      return { verified: false, sha256: null, file: expectedFile };
    }
    const before = fsImpl.lstatSync(sourceFile);
    if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() ||
        (before.mode & 0o022) || before.nlink !== 1 || before.size > MAX_SOURCE_BYTES) {
      return { verified: false, sha256: null, file: expectedFile };
    }
    const fd = fsImpl.openSync(sourceFile, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
    let bytes;
    try {
      const opened = fsImpl.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1 ||
          opened.size !== before.size || (opened.mode & 0o022)) return { verified: false, sha256: null, file: expectedFile };
      bytes = fsImpl.readFileSync(fd);
      const after = fsImpl.fstatSync(fd);
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.nlink !== 1) {
        return { verified: false, sha256: null, file: expectedFile };
      }
    } finally { fsImpl.closeSync(fd); }
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    return { verified: expectedSourceSha256 === VERIFIED_GUARD_SHA256 && sha256 === VERIFIED_GUARD_SHA256,
      sha256, file: expectedFile };
  } catch (_) { return { verified: false, sha256: null, file: null }; }
}

function normalizeRoots(recordedRootPids, recordedRootIdentities) {
  const pids = dataArray(recordedRootPids, 16), identities = dataArray(recordedRootIdentities || [], 16);
  const roots = new Map();
  let valid = Boolean(pids && identities), rootPidsAvailable = Boolean(pids);
  for (const pid of pids || []) {
    if (!Number.isSafeInteger(pid) || pid < 2) { valid = false; rootPidsAvailable = false; continue; }
    if (roots.has(pid)) { valid = false; rootPidsAvailable = false; }
    roots.set(pid, { start: null, pgid: null });
  }
  const seenIdentities = new Set();
  for (const value of identities || []) {
    const pid = ownData(value, 'pid'), start = ownData(value, 'start'), pgid = ownData(value, 'pgid');
    if (!pid.found || !Number.isSafeInteger(pid.value) || !roots.has(pid.value)) { valid = false; continue; }
    if (seenIdentities.has(pid.value)) {
      valid = false;
      roots.set(pid.value, { start: null, pgid: null });
      continue;
    }
    seenIdentities.add(pid.value);
    const root = roots.get(pid.value);
    if (start.found && typeof start.value === 'string' && /^\d+$/.test(start.value)) root.start = start.value;
    else if (start.found && start.value !== null) valid = false;
    if (pgid.found && Number.isSafeInteger(pgid.value) && pgid.value >= 0) root.pgid = pgid.value;
    else if (pgid.found && pgid.value !== null) valid = false;
  }
  return { roots, valid, rootPidsAvailable };
}

function procShape(value) {
  const readType = typeof value === 'string' ? 'string' : Buffer.isBuffer(value) ? 'buffer' : 'other';
  if (readType === 'other') return { data: { readType, empty: null, parentValid: null, groupValid: null,
    startValid: null, startNonzero: null, stateClass: 'unknown', readErrorClass: 'none', readErrno: null }, rawStart: null, rawGroup: null };
  const text = readType === 'string' ? value : Buffer.prototype.toString.call(value, 'utf8');
  const close = text.lastIndexOf(')');
  const fields = text.slice(close + 2).split(' ');
  const parent = Number(fields[1]), group = Number(fields[2]), start = fields[19] || '', state = fields[0] || '';
  const startValid = /^\d+$/.test(start);
  return { data: { readType, empty: text.length === 0,
    parentValid: Number.isSafeInteger(parent) && parent >= 0,
    groupValid: Number.isSafeInteger(group) && group >= 0,
    startValid, startNonzero: startValid ? start !== '0' : false,
    stateClass: STATES.has(state) ? state : state ? 'other' : 'unknown',
    readErrorClass: 'none', readErrno: null }, rawStart: startValid ? start : null,
    rawGroup: Number.isSafeInteger(group) && group >= 0 ? group : null };
}

function safeErrorData(error, key, provenance) {
  if (provenance && error !== null && ['object', 'function'].includes(typeof error)) {
    try { if (provenance.isProxy(error)) return { found: false }; }
    catch (_) { return { found: false }; }
  }
  return ownData(error, key);
}

function procReadError(error, provenance) {
  const code = safeErrorData(error, 'code', provenance), errno = code.found ? safeErrno(code.value) : null;
  return { data: { readType: 'error', empty: null, parentValid: null, groupValid: null,
    startValid: null, startNonzero: null, stateClass: 'unknown',
    readErrorClass: errno ? 'known-errno' : 'identity-parse-or-unclassified', readErrno: errno }, rawStart: null, rawGroup: null };
}

function unobservedProc() {
  return { data: { readType: 'unobserved', empty: null, parentValid: null, groupValid: null,
    startValid: null, startNonzero: null, stateClass: 'unknown', readErrorClass: 'none', readErrno: null },
    rawStart: null, rawGroup: null };
}

function returnFields(value, pid) {
  const fields = Object.fromEntries(['pid', 'parent', 'group', 'start', 'state'].map(key => [key, ownData(value, key)]));
  const foundPid = fields.pid.found && Number.isSafeInteger(fields.pid.value) ? fields.pid.value : null;
  const parent = fields.parent.found ? fields.parent.value : null;
  const group = fields.group.found ? fields.group.value : null;
  const start = fields.start.found && typeof fields.start.value === 'string' ? fields.start.value : null;
  const state = fields.state.found && typeof fields.state.value === 'string' ? fields.state.value : '';
  return { complete: Object.values(fields).every(field => field.found),
    pidMatchesRequest: foundPid === null ? null : foundPid === pid,
    parentValid: Number.isSafeInteger(parent) && parent >= 0,
    groupValid: Number.isSafeInteger(group) && group >= 0,
    startValid: typeof start === 'string' && /^\d+$/.test(start),
    startNonzero: typeof start === 'string' && /^\d+$/.test(start) ? start !== '0' : false,
    stateClass: STATES.has(state) ? state : state ? 'other' : 'unknown',
    returnedStart: start, returnedGroup: Number.isSafeInteger(group) ? group : null };
}

function rootLabels(pid, group, start, roots) {
  const root = roots.roots.get(pid);
  const recordedRootMembership = !roots.rootPidsAvailable ? 'unknown'
    : root ? 'recorded-root' : 'not-recorded-root';
  const rootGroupMembership = group === null || ![...roots.roots.values()].some(value => Number.isSafeInteger(value.pgid))
    ? 'unknown'
    : [...roots.roots.values()].some(value => value.pgid === group) ? 'recorded-root-group' : 'not-recorded-root-group';
  const incarnation = !roots.rootPidsAvailable ? 'unknown'
    : !root ? 'not-recorded-root'
    : !root.start || typeof start !== 'string' || !/^\d+$/.test(start) ? 'unknown'
      : root.start === start ? 'same-recorded-incarnation' : 'different-recorded-incarnation';
  return { recordedRootMembership, rootGroupMembership, incarnation };
}

function fenceForLine(line) {
  const exact = FENCES.get(line);
  if (exact) return { function: exact[0], site: exact[1] };
  if (line >= 111 && line <= 183) return { function: 'readVerifiedChain', site: 'readVerifiedChain.chain-validation' };
  if (line >= 582 && line <= 596) return { function: 'stableNativeProof', site: 'stableNativeProof.consistency-check' };
  if (line >= 617 && line <= 632) return { function: 'verifyCurrentPushTermination', site: 'verifyCurrentPushTermination.unclassified-guard' };
  if (line >= 638 && line <= 649) return { function: 'captureCurrentReservation', site: 'captureCurrentReservation.reservation' };
  if (line >= 650 && line <= 686) return { function: 'verifyClaimNativeBinding', site: 'verifyClaimNativeBinding.binding' };
  if (line >= 687 && line <= 704) return { function: 'readOldPredecessorSnapshot', site: 'readOldPredecessorSnapshot.snapshot' };
  if (line >= 705 && line <= 763) return { function: 'validateTransferredView', site: 'validateTransferredView.ownership' };
  if (line >= 764 && line <= 796) return { function: 'verifyTransferredPushTermination', site: 'verifyTransferredPushTermination.postproof' };
  return null;
}

function sameNativeDescriptor(actual, expected, provenance, compareValue = true) {
  if (!actual || !expected) return !actual && !expected;
  const hasValue = provenance.hasOwn(actual, 'value');
  if (hasValue !== expected.data ||
      hasValue && compareValue && actual.value !== expected.value ||
      !hasValue && (actual.get !== expected.get || actual.set !== expected.set)) return false;
  return actual.writable === expected.writable && actual.enumerable === expected.enumerable &&
    actual.configurable === expected.configurable;
}

function sameKeySequence(actual, expected) {
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function nativeDescriptorSnapshotMatches(target, expected, provenance) {
  const keys = provenance.ownKeys(target);
  if (!sameKeySequence(keys, expected.map(entry => entry.key))) return false;
  return expected.every(entry => sameNativeDescriptor(
    provenance.getOwnPropertyDescriptor(target, entry.key), entry.descriptor, provenance));
}

function nativeErrorOwnPropertiesMatch(error, provenance) {
  const keys = provenance.ownKeys(error);
  if (!sameKeySequence(keys, provenance.firstErrorKeys)) return false;
  for (const key of provenance.firstErrorKeys) {
    const descriptor = provenance.getOwnPropertyDescriptor(error, key);
    const baseline = provenance.firstErrorDescriptors.find(entry => entry.key === key)?.descriptor;
    if (key === 'message') {
      if (!descriptor || !provenance.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string' ||
          descriptor.value.length > 32768 || !sameNativeDescriptor(descriptor, baseline, provenance, false)) return false;
    } else if (!sameNativeDescriptor(descriptor, baseline, provenance)) return false;
  }
  return true;
}

function trustedNativeStackAccessor(error, stackDescriptor, provenance) {
  try {
    if (!provenance || provenance.version !== 1 || !provenance.isFrozen(provenance) || !provenance.available ||
        provenance.isProxy(error) || !provenance.isNativeError(error) ||
        provenance.getPrototypeOf(error) !== provenance.errorPrototype ||
        provenance.getPrototypeOf(provenance.errorPrototype) !== provenance.objectPrototype ||
        provenance.getPrototypeOf(provenance.objectPrototype) !== null ||
        !sameNativeDescriptor(provenance.getOwnPropertyDescriptor(provenance.globalObject, 'Error'),
          provenance.globalErrorDescriptor, provenance) ||
        !sameNativeDescriptor(provenance.getOwnPropertyDescriptor(provenance.errorConstructor, 'prototype'),
          provenance.errorConstructorPrototypeDescriptor, provenance) ||
        !sameNativeDescriptor(provenance.getOwnPropertyDescriptor(provenance.errorConstructor, 'prepareStackTrace'),
          provenance.prepareStackTraceDescriptor, provenance) ||
        !nativeDescriptorSnapshotMatches(provenance.errorPrototype, provenance.errorPrototypeDescriptors, provenance) ||
        !nativeDescriptorSnapshotMatches(provenance.objectPrototype, provenance.objectPrototypeDescriptors, provenance) ||
        !nativeErrorOwnPropertiesMatch(error, provenance) ||
        !sameNativeDescriptor(stackDescriptor, provenance.stackDescriptor, provenance)) return false;
    return stackDescriptor.get === provenance.stackGetter && stackDescriptor.set === provenance.stackSetter;
  } catch (_) { return false; }
}

function safeStackText(error, provenance) {
  if (error === null || !['object', 'function'].includes(typeof error)) return null;
  let descriptor;
  try {
    if (provenance && provenance.isProxy(error)) return null;
    descriptor = provenance ? provenance.getOwnPropertyDescriptor(error, 'stack')
      : Object.getOwnPropertyDescriptor(error, 'stack');
  } catch (_) { return null; }
  if (!descriptor) return null;
  const hasValue = provenance ? provenance.hasOwn(descriptor, 'value') : Object.hasOwn(descriptor, 'value');
  let stack;
  if (hasValue) stack = descriptor.value;
  else {
    if (!trustedNativeStackAccessor(error, descriptor, provenance)) return null;
    try { stack = provenance.apply(provenance.stackGetter, error, []); }
    catch (_) { return null; }
  }
  return typeof stack === 'string' && stack.length <= 32768 ? stack : null;
}

function parseFence(error, source, nativeStackProvenance) {
  const unknown = { function: 'unknown', site: 'unclassified', line: null,
    sourceSha256: source.verified ? source.sha256 : null };
  if (!source.verified) return { fence: unknown, sourceVerified: false, captureComplete: false };
  const stack = safeStackText(error, nativeStackProvenance);
  if (stack === null) return { fence: unknown, sourceVerified: true, captureComplete: false };
  const frames = stack.split(/\r?\n/).slice(1, 65);
  for (const frame of frames) {
    const marker = `${source.file}:`, index = frame.lastIndexOf(marker);
    if (index < 0) continue;
    const location = /^(\d+):(\d+)\)?$/.exec(frame.slice(index + marker.length).trim());
    if (!location) continue;
    const prefix = frame.slice(0, index).trim().replace(/^at\s+/, '').replace(/\s+\($/, '');
    const functionName = prefix ? prefix.split('.').pop() : 'unknown';
    if (functionName === 'fail') continue;
    const line = Number(location[1]), mapped = fenceForLine(line);
    if (!mapped || mapped.function !== functionName) return { fence: { ...unknown, line }, sourceVerified: true, captureComplete: true };
    return { fence: { ...mapped, line, sourceSha256: source.sha256 }, sourceVerified: true, captureComplete: true };
  }
  return { fence: unknown, sourceVerified: true, captureComplete: true };
}

function identityOutcome(error, didThrow, provenance) {
  if (!didThrow) return { outcome: 'returned', errno: null };
  const code = safeErrorData(error, 'code', provenance), errno = code.found ? safeErrno(code.value) : null;
  return errno ? { outcome: 'known-errno', errno } : { outcome: 'identity-parse-or-unclassified', errno: null };
}

function identityReadFailure(lastIdentity, procObservation) {
  if (!lastIdentity || !['known-errno', 'identity-parse-or-unclassified'].includes(lastIdentity.outcome) || !procObservation) {
    return false;
  }
  return procObservation.readType === 'error' || ['string', 'buffer'].includes(procObservation.readType) &&
    (procObservation.empty === true || procObservation.parentValid === false || procObservation.groupValid === false ||
      procObservation.startValid === false);
}

function verifierErrorClass(threw, fence, lastIdentity, procObservation) {
  if (!threw) return 'none';
  if (fence.site === 'strictAbsence.owned-pid-presence-or-read-error' &&
      identityReadFailure(lastIdentity, procObservation)) return 'identity-read-error';
  return fence.site === 'unclassified' ? 'unclassified' : 'guard-refusal';
}

function createNativeVerifierObserver({ evidenceModule, supervisionModule, fsImpl = fs, checkout, sourceFile,
  expectedSourceSha256, context, recordedRootPids, recordedRootIdentities = [], writeObservation,
  writeIdentityRefusal, sidecarRequired = false, configPath, nativeStackProvenance } = {}) {
  if (!CONTEXTS.has(context)) throw new Error('NATIVE_OBSERVATION_CONTEXT_INVALID');
  const source = safeSourceInfo({ checkout, sourceFile, expectedSourceSha256, fsImpl });
  const roots = normalizeRoots(recordedRootPids, recordedRootIdentities);
  const hashKey = crypto.randomBytes(32);
  const processHash = crypto.createHmac('sha256', hashKey).update(String(process.pid)).digest('hex').slice(0, 24);
  const current = ownData(evidenceModule, 'verifyCurrentPushTermination');
  const transferred = ownData(evidenceModule, 'verifyTransferredPushTermination');
  const identityExport = ownData(supervisionModule, 'identity');
  const originalIdentity = identityExport.found && typeof identityExport.value === 'function' ? identityExport.value : null;
  const state = { captureComplete: source.verified && roots.valid, writerFailed: false, verifierCalls: 0,
    verifierSuccessCount: 0, verifierRefusalCount: 0, identityCallCount: 0, identityReturnedCount: 0,
    identityKnownErrnoCount: 0, identityUnclassifiedErrorCount: 0, recordsTruncated: false, records: [] };
  if (!originalIdentity || !current.found || typeof current.value !== 'function' ||
      !transferred.found || typeof transferred.value !== 'function' ||
      sidecarRequired && typeof writeObservation !== 'function') state.captureComplete = false;
  if (sidecarRequired && typeof writeObservation !== 'function') state.writerFailed = true;

  function incrementCounter(key) {
    if (state[key] >= MAX_COUNT) { state.captureComplete = false; return false; }
    state[key]++;
    return true;
  }

  function observeIdentityCall(originalIdentity, receiver, args, invocation) {
    const pid = args[0], pidValue = Number.isSafeInteger(pid) && pid >= 2 ? String(pid) : 'invalid-pid';
    if (invocation.identityCalls >= MAX_COUNT || state.identityCallCount >= MAX_COUNT) {
      invocation.identityObservationsTruncated = true;
      state.captureComplete = false;
    }
    invocation.identityCalls = Math.min(MAX_COUNT, invocation.identityCalls + 1);
    incrementCounter('identityCallCount');
    const sequence = invocation.identityCalls;
    let proc = unobservedProc(), readCount = 0;
    const readDescriptor = Object.getOwnPropertyDescriptor(fsImpl, 'readFileSync');
    const originalRead = readDescriptor && Object.hasOwn(readDescriptor, 'value') && typeof readDescriptor.value === 'function'
      ? readDescriptor.value : null;
    let readPatched = false;
    const expectedProcPath = Number.isSafeInteger(pid) && pid >= 2 ? `/proc/${pid}/stat` : null;
    if (originalRead && (readDescriptor.writable || readDescriptor.configurable)) {
      const observedRead = function observeSameProcRead(file, ...readArgs) {
        if (expectedProcPath && file === expectedProcPath) {
          readCount++;
          try {
            const value = Reflect.apply(originalRead, this, [file, ...readArgs]);
            proc = procShape(value);
            return value;
          } catch (error) {
            proc = procReadError(error, nativeStackProvenance);
            throw error;
          }
        }
        return Reflect.apply(originalRead, this, [file, ...readArgs]);
      };
      try {
        Object.defineProperty(fsImpl, 'readFileSync', { ...readDescriptor, value: observedRead });
        readPatched = true;
      } catch (_) { state.captureComplete = false; }
    } else state.captureComplete = false;

    let result, thrown, didThrow = false;
    try { result = Reflect.apply(originalIdentity, receiver, args); }
    catch (error) { didThrow = true; thrown = error; }
    finally {
      if (readPatched) {
        try { Object.defineProperty(fsImpl, 'readFileSync', readDescriptor); }
        catch (_) { state.captureComplete = false; }
      }
    }
    const outcome = identityOutcome(thrown, didThrow, nativeStackProvenance);
    let returned = { complete: false, pidMatchesRequest: null, parentValid: null, groupValid: null,
      startValid: null, startNonzero: null, stateClass: 'unknown', returnedStart: null, returnedGroup: null };
    if (!didThrow) returned = returnFields(result, pid);
    if (!returned.complete && !didThrow) state.captureComplete = false;
    if (Number.isSafeInteger(pid) && pid >= 2 && readCount !== 1) state.captureComplete = false;
    if (readCount > 1) state.captureComplete = false;

    if (outcome.outcome === 'returned') {
      invocation.identityReturnedCount++;
      incrementCounter('identityReturnedCount');
    } else if (outcome.outcome === 'known-errno') {
      invocation.identityKnownErrnoCount++;
      incrementCounter('identityKnownErrnoCount');
    } else {
      invocation.identityUnclassifiedErrorCount++;
      incrementCounter('identityUnclassifiedErrorCount');
    }
    const observedStart = returned.returnedStart || proc.rawStart;
    const observedGroup = returned.returnedGroup !== null ? returned.returnedGroup : proc.rawGroup;
    const labels = rootLabels(pid, observedGroup, observedStart, roots);
    const last = {
      sequence, pidHash: crypto.createHmac('sha256', hashKey).update(pidValue).digest('hex').slice(0, 24),
      ...labels, outcome: outcome.outcome, errno: outcome.errno,
      pidMatchesRequest: returned.pidMatchesRequest, parentValid: returned.parentValid,
      groupValid: returned.groupValid, startValid: returned.startValid, startNonzero: returned.startNonzero,
      stateClass: returned.stateClass
    };
    invocation.lastIdentity = { public: last, internalProc: proc.data };
    if (didThrow && roots.rootPidsAvailable && !invocation.legacyRefusalWritten &&
        !['ENOENT', 'ESRCH'].includes(outcome.errno)) {
      invocation.legacyRefusalWritten = true;
      const errno = LEGACY_IDENTITY_ERRNOS.has(outcome.errno) ? outcome.errno : null;
      const refusal = { failure: errno ? 'known-errno' : 'identity-parse-or-unclassified',
        ...(errno ? { errno } : {}), pidHash: last.pidHash, recordedRootMembership: labels.recordedRootMembership };
      try { if (typeof writeIdentityRefusal === 'function') writeIdentityRefusal(refusal); }
      catch (_) { /* Legacy diagnostic transport cannot mask the exact identity error. */ }
    }
    if (didThrow) throw thrown;
    return result;
  }

  function invoke(operation, verifierField, thisValue, args) {
    const nextSequence = state.verifierCalls + 1;
    const sequenceAvailable = nextSequence <= MAX_COUNT;
    const sequence = Math.min(nextSequence, MAX_COUNT);
    incrementCounter('verifierCalls');
    if (!sequenceAvailable) {
      state.recordsTruncated = true;
      state.captureComplete = false;
    }
    const descriptor = Object.getOwnPropertyDescriptor(supervisionModule || {}, 'identity');
    const identityFunction = descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'function'
      ? descriptor.value : null;
    const invocation = { identityCalls: 0, identityReturnedCount: 0, identityKnownErrnoCount: 0,
      identityUnclassifiedErrorCount: 0, lastIdentity: null, identityObservationsTruncated: false };
    let result, thrown, didThrow = false, identityPatched = false;
    const canPatchIdentity = Boolean(identityFunction && descriptor && (descriptor.writable || descriptor.configurable));
    try {
      if (canPatchIdentity) {
        const observer = function observedIdentity(...identityArgs) {
          return observeIdentityCall(identityFunction, this, identityArgs, invocation);
        };
        try {
          Object.defineProperty(supervisionModule, 'identity', { ...descriptor, value: observer });
          identityPatched = true;
        } catch (_) { state.captureComplete = false; }
      } else state.captureComplete = false;
      const verifier = ownData(evidenceModule, verifierField);
      if (!verifier.found || typeof verifier.value !== 'function') throw new Error('NATIVE_OBSERVER_API_UNAVAILABLE');
      try { result = Reflect.apply(verifier.value, thisValue, args); }
      catch (error) { didThrow = true; thrown = error; }
    } catch (error) {
      didThrow = true;
      thrown = error;
    } finally {
      if (identityPatched) {
        try { Object.defineProperty(supervisionModule, 'identity', descriptor); }
        catch (_) { state.captureComplete = false; }
      }
    }
    incrementCounter(didThrow ? 'verifierRefusalCount' : 'verifierSuccessCount');
    const parsedFence = didThrow ? parseFence(thrown, source, nativeStackProvenance) : { sourceVerified: source.verified,
      fence: { function: operation === 'verify-current' ? 'verifyCurrentPushTermination' : 'verifyTransferredPushTermination',
        site: 'returned', line: null, sourceSha256: source.verified ? source.sha256 : null }, captureComplete: source.verified };
    if (!parsedFence.sourceVerified || !parsedFence.captureComplete) state.captureComplete = false;
    const procSupported = didThrow && PROC_FENCES.has(parsedFence.fence.site);
    const lastIdentity = !didThrow || procSupported ? invocation.lastIdentity?.public || null : null;
    const causal = procSupported && lastIdentity ? lastIdentity.sequence : null;
    const procObservation = causal !== null ? { identitySequence: causal, ...invocation.lastIdentity.internalProc } : null;
    const thrownCode = didThrow ? safeErrorData(thrown, 'code', nativeStackProvenance) : { found: false };
    const verifierErrno = thrownCode.found ? safeErrno(thrownCode.value) : null;
    const record = {
      version: 1, context, processHash, sourceVerified: parsedFence.sourceVerified,
      sequence, operation, outcome: didThrow ? 'threw' : 'returned',
      verifierErrorClass: verifierErrorClass(didThrow, parsedFence.fence, lastIdentity, procObservation), verifierErrno,
      fence: parsedFence.fence, identityCallCount: invocation.identityCalls,
      identityReturnedCount: invocation.identityReturnedCount, identityKnownErrnoCount: invocation.identityKnownErrnoCount,
      identityUnclassifiedErrorCount: invocation.identityUnclassifiedErrorCount,
      identityObservationsTruncated: invocation.identityObservationsTruncated,
      lastIdentity, causalIdentitySequence: causal, procObservation,
      captureComplete: state.captureComplete
    };
    const projected = projectNativeVerifierObservation(record);
    const successfulDetails = state.records.filter(item => item.outcome === 'returned').length;
    const recordAllowed = sequenceAvailable && state.records.length < MAX_CALLS &&
      (didThrow || successfulDetails < MAX_CALLS - 1);
    if (!projected) {
      state.captureComplete = false;
      if (didThrow) state.recordsTruncated = true;
    } else if (recordAllowed) {
      state.records.push(projected);
      if (typeof writeObservation === 'function') {
        try { writeObservation(projected); }
        catch (_) {
          state.writerFailed = true; state.captureComplete = false;
          if (didThrow) state.recordsTruncated = true;
        }
      } else if (sidecarRequired) {
        state.writerFailed = true; state.captureComplete = false;
        if (didThrow) state.recordsTruncated = true;
      }
    } else if (didThrow) { state.recordsTruncated = true; state.captureComplete = false; }
    if (didThrow) throw thrown;
    return result;
  }

  function verifyCurrentPushTermination(...args) {
    if (!configPath) return invoke('verify-current', 'verifyCurrentPushTermination', this, args);
    const config = JSON.parse(fsImpl.readFileSync(configPath, 'utf8'));
    if (config.observeNativeProof !== true) return invoke('verify-current', 'verifyCurrentPushTermination', this, args);
    config.nativeCurrentProofCalls = (config.nativeCurrentProofCalls || 0) + 1;
    try {
      const result = invoke('verify-current', 'verifyCurrentPushTermination', this, args);
      config.nativeCurrentProofPasses = (config.nativeCurrentProofPasses || 0) + 1;
      try { fsImpl.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 }); }
      catch (_) { /* Preserve the verifier result when diagnostic counters cannot persist. */ }
      return result;
    } catch (error) {
      config.nativeCurrentProofRefusals = (config.nativeCurrentProofRefusals || 0) + 1;
      try { fsImpl.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 }); }
      catch (_) { /* Preserve the exact verifier error when diagnostic counters cannot persist. */ }
      throw error;
    }
  }
  const observer = {
    verifyCurrentPushTermination,
    verifyTransferredPushTermination(...args) {
      return invoke('verify-transferred', 'verifyTransferredPushTermination', this, args);
    },
    records() { return state.records.map(record => ({ ...record })); },
      summary() {
        return projectNativeVerifierSummary({ version: 1, context, processHash, sourceSha256: source.verified ? source.sha256 : null,
        verifierCalls: state.verifierCalls, verifierSuccessCount: state.verifierSuccessCount,
        verifierRefusalCount: state.verifierRefusalCount, identityCallCount: state.identityCallCount,
        identityReturnedCount: state.identityReturnedCount, identityKnownErrnoCount: state.identityKnownErrnoCount,
        identityUnclassifiedErrorCount: state.identityUnclassifiedErrorCount,
        captureComplete: state.captureComplete && !state.writerFailed,
        recordsTruncated: state.recordsTruncated, writerFailed: state.writerFailed });
    }
  };
  return observer;
}

function projectLastIdentity(value) {
  const record = projectFields(value, LAST_IDENTITY_KEYS);
  if (!record || !count(record.sequence) || !validPidHash(record.pidHash) ||
      !['recorded-root', 'not-recorded-root', 'unknown'].includes(record.recordedRootMembership) ||
      !['recorded-root-group', 'not-recorded-root-group', 'unknown'].includes(record.rootGroupMembership) ||
      !['same-recorded-incarnation', 'different-recorded-incarnation', 'unknown', 'not-recorded-root'].includes(record.incarnation) ||
      !['returned', 'known-errno', 'identity-parse-or-unclassified'].includes(record.outcome) ||
      !(record.errno === null || ERRNOS.has(record.errno)) || !boolOrNull(record.pidMatchesRequest) ||
      !boolOrNull(record.parentValid) || !boolOrNull(record.groupValid) || !boolOrNull(record.startValid) ||
      !boolOrNull(record.startNonzero) || !(record.stateClass === 'other' || record.stateClass === 'unknown' ||
        STATES.has(record.stateClass))) return null;
  if (record.outcome === 'known-errno' ? !ERRNOS.has(record.errno) : record.errno !== null) return null;
  return record;
}

function projectProcObservation(value) {
  const result = projectFields(value, PROC_KEYS);
  if (!result || !count(result.identitySequence) ||
      !['string', 'buffer', 'other', 'error', 'unobserved'].includes(result.readType) ||
      !boolOrNull(result.empty) || !boolOrNull(result.parentValid) || !boolOrNull(result.groupValid) ||
      !boolOrNull(result.startValid) || !boolOrNull(result.startNonzero) ||
      !(result.stateClass === 'other' || result.stateClass === 'unknown' || STATES.has(result.stateClass)) ||
      !['none', 'known-errno', 'identity-parse-or-unclassified'].includes(result.readErrorClass) ||
      !(result.readErrno === null || ERRNOS.has(result.readErrno))) return null;
  if (result.readErrorClass === 'known-errno' ? !ERRNOS.has(result.readErrno) : result.readErrno !== null) return null;
  return result;
}

function projectNativeVerifierObservation(value) {
  const record = projectFields(value, OBSERVATION_KEYS);
  if (!record) return null;
  const fence = projectFields(record.fence, FENCE_KEYS);
  if (record.version !== 1 || !CONTEXTS.has(record.context) || !validPidHash(record.processHash) ||
      typeof record.sourceVerified !== 'boolean' || !count(record.sequence, MAX_COUNT) || record.sequence < 1 ||
      !OPERATIONS.has(record.operation) || !['returned', 'threw'].includes(record.outcome) ||
      !['none', 'guard-refusal', 'identity-read-error', 'unclassified'].includes(record.verifierErrorClass) ||
      !(record.verifierErrno === null || ERRNOS.has(record.verifierErrno)) || !fence ||
      !['returned', 'strictAbsence', 'stableNativeProof', 'verifyCurrentPushTermination',
        'verifyTransferredPushTermination', 'readVerifiedChain', 'validateTransferredView', 'verifyClaimNativeBinding',
        'readOldPredecessorSnapshot', 'captureCurrentReservation', 'unknown'].includes(fence.function) ||
      !FENCE_SITES.has(fence.site) ||
      !(fence.line === null || Number.isSafeInteger(fence.line) && fence.line >= 1 && fence.line <= 100000) ||
      !(fence.sourceSha256 === null || validHash(fence.sourceSha256))) return null;
  const { identityCallCount, identityReturnedCount, identityKnownErrnoCount, identityUnclassifiedErrorCount,
    identityObservationsTruncated, lastIdentity: lastRaw, causalIdentitySequence: causal,
    procObservation: procRaw, captureComplete } = record;
  if (![identityCallCount, identityReturnedCount, identityKnownErrnoCount, identityUnclassifiedErrorCount]
    .every(value => count(value)) ||
      identityReturnedCount + identityKnownErrnoCount + identityUnclassifiedErrorCount > identityCallCount ||
      typeof identityObservationsTruncated !== 'boolean' || typeof captureComplete !== 'boolean' ||
      !(causal === null || count(causal))) return null;
  const lastIdentity = lastRaw === null ? null : projectLastIdentity(lastRaw);
  if (lastRaw !== null && !lastIdentity) return null;
  const procObservation = procRaw === null ? null : projectProcObservation(procRaw);
  if (procRaw !== null && !procObservation) return null;
  if (lastIdentity && (lastIdentity.sequence > identityCallCount || lastIdentity.outcome === 'returned' &&
      identityReturnedCount === 0 || lastIdentity.outcome === 'known-errno' && identityKnownErrnoCount === 0 ||
      lastIdentity.outcome === 'identity-parse-or-unclassified' && identityUnclassifiedErrorCount === 0)) return null;
  const supportsProc = PROC_FENCES.has(fence.site);
  if (procObservation !== null && (!supportsProc || causal === null || procObservation.identitySequence !== causal ||
      lastIdentity?.sequence !== causal)) return null;
  if (supportsProc && causal !== null && lastIdentity?.sequence !== causal) return null;
  if (!supportsProc && (causal !== null || procObservation !== null)) return null;
  if (record.outcome === 'returned' && (record.verifierErrorClass !== 'none' || fence.site !== 'returned' || fence.line !== null)) return null;
  if (record.outcome === 'threw' && record.verifierErrorClass === 'none') return null;
  if (record.verifierErrorClass === 'identity-read-error' &&
      (!['strictAbsence.owned-pid-presence-or-read-error', 'strictAbsence.proc-enumeration-read-error'].includes(fence.site) ||
        !identityReadFailure(lastIdentity, procObservation))) return null;
  if (record.sourceVerified ? !validHash(fence.sourceSha256) : fence.sourceSha256 !== null) return null;
  if (record.captureComplete && (!record.sourceVerified || identityObservationsTruncated ||
      identityReturnedCount + identityKnownErrnoCount + identityUnclassifiedErrorCount !== identityCallCount)) return null;
  record.fence = fence;
  record.lastIdentity = lastIdentity;
  record.procObservation = procObservation;
  return record;
}

function projectNativeVerifierSummary(value) {
  const out = projectFields(value, SUMMARY_KEYS);
  if (!out) return null;
  if (out.version !== 1 || !CONTEXTS.has(out.context) || !validPidHash(out.processHash) ||
      !(out.sourceSha256 === null || validHash(out.sourceSha256)) ||
      !count(out.verifierCalls, MAX_COUNT) || !count(out.verifierSuccessCount, MAX_COUNT) ||
      !count(out.verifierRefusalCount, MAX_COUNT) || !count(out.identityCallCount, MAX_COUNT) ||
      !count(out.identityReturnedCount, MAX_COUNT) || !count(out.identityKnownErrnoCount, MAX_COUNT) ||
      !count(out.identityUnclassifiedErrorCount, MAX_COUNT) ||
      typeof out.captureComplete !== 'boolean' || typeof out.recordsTruncated !== 'boolean' ||
      typeof out.writerFailed !== 'boolean') return null;
  if (out.captureComplete && (!validHash(out.sourceSha256) || out.writerFailed || out.recordsTruncated ||
      out.verifierSuccessCount + out.verifierRefusalCount !== out.verifierCalls ||
      out.identityReturnedCount + out.identityKnownErrnoCount + out.identityUnclassifiedErrorCount !== out.identityCallCount)) {
    return null;
  }
  return out;
}

function projectNativeVerifierDiagnostics(value) {
  const input = projectFields(value, DIAGNOSTIC_KEYS);
  const observationValues = input && dataArray(input.observations, MAX_OBSERVATIONS);
  const summaryValues = input && dataArray(input.summaries, MAX_DIRECTORIES);
  if (!input || input.version !== 1 || typeof input.captureComplete !== 'boolean' || !observationValues || !summaryValues ||
      !count(input.invalidSidecars, 100000) || !count(input.missingSummaries, 100000) || typeof input.truncated !== 'boolean') return null;
  const observations = observationValues.map(projectNativeVerifierObservation);
  const summaries = summaryValues.map(projectNativeVerifierSummary);
  if (observations.some(value => !value) || summaries.some(value => !value)) return null;
  if (input.captureComplete && observations.some(record => !summaries.some(summary => summary.context === record.context &&
      summary.processHash === record.processHash && summary.sourceSha256 === record.fence.sourceSha256))) return null;
  const prioritizedObservations = observations.map((record, index) => ({ record, index }))
    .sort((left, right) => Number(right.record.outcome === 'threw') - Number(left.record.outcome === 'threw') ||
      left.index - right.index).map(entry => entry.record);
  const summaryHasRefusal = summary => observations.some(record => record.outcome === 'threw' &&
    record.context === summary.context && record.processHash === summary.processHash &&
    record.fence.sourceSha256 === summary.sourceSha256);
  const prioritizedSummaries = summaries.map((summary, index) => ({ summary, index }))
    .sort((left, right) => Number(summaryHasRefusal(right.summary)) - Number(summaryHasRefusal(left.summary)) ||
      left.index - right.index).map(entry => entry.summary);
  const projection = { version: 1,
    captureComplete: input.captureComplete && !input.invalidSidecars && !input.missingSummaries && !input.truncated &&
      prioritizedObservations.every(record => record.captureComplete) && prioritizedSummaries.every(summary => summary.captureComplete),
    observations: prioritizedObservations, summaries: prioritizedSummaries,
    invalidSidecars: input.invalidSidecars, missingSummaries: input.missingSummaries,
    truncated: input.truncated };
  const firstRefusal = projection.observations.find(record => record.outcome === 'threw');
  const matches = (record, summary) => record && record.context === summary.context &&
    record.processHash === summary.processHash && record.fence.sourceSha256 === summary.sourceSha256;
  while (Buffer.byteLength(JSON.stringify(projection)) > MAX_DIAGNOSTIC_BYTES) {
    const success = projection.observations.findLastIndex(record => record.outcome === 'returned');
    const disposableSummary = projection.summaries.findLastIndex(summary => !matches(firstRefusal, summary));
    if (success >= 0) projection.observations.splice(success, 1);
    else if (disposableSummary >= 0) {
      const [removed] = projection.summaries.splice(disposableSummary, 1);
      projection.observations = projection.observations.filter(record => !matches(record, removed));
    } else if (projection.observations.length > 1) projection.observations.pop();
    else return null; // Never erase the only refusal to manufacture a fitting witness.
    projection.captureComplete = false;
    projection.truncated = true;
  }
  if (Buffer.byteLength(JSON.stringify(projection)) > MAX_DIAGNOSTIC_BYTES) return null;
  return projection;
}

const TRANSPORT_PROTOCOL = Object.freeze({
  contexts: Object.freeze([...CONTEXTS]),
  sourceRelative: SOURCE_RELATIVE,
  maxDetailedRecords: MAX_CALLS,
  maxSidecarBytes: MAX_SIDECAR_BYTES,
  maxSidecarsPerDirectory: MAX_SIDECARS_PER_DIRECTORY,
  maxDirectories: MAX_DIRECTORIES,
  maxObservations: MAX_OBSERVATIONS,
  maxDiagnosticBytes: MAX_DIAGNOSTIC_BYTES,
  projectNativeVerifierObservation,
  projectNativeVerifierSummary,
  projectNativeVerifierDiagnostics
});

module.exports = {
  createNativeVerifierObserver,
  projectNativeVerifierObservation,
  projectNativeVerifierSummary,
  projectNativeVerifierDiagnostics,
  TRANSPORT_PROTOCOL
};
