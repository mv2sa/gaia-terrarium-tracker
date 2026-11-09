'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createNativeVerifierObserver, TRANSPORT_PROTOCOL } = require('./source-push-recovery-native-observation');

const CONTEXTS = new Set(TRANSPORT_PROTOCOL.contexts);
const { sourceRelative: SOURCE_RELATIVE, maxSidecarBytes: MAX_SIDECAR_BYTES,
  maxDetailedRecords: MAX_DETAILED_RECORDS,
  maxSidecarsPerDirectory: MAX_SIDECARS_PER_DIRECTORY, maxDirectories: MAX_DIRECTORIES,
  maxObservations: MAX_OBSERVATIONS, maxDiagnosticBytes: MAX_DIAGNOSTIC_BYTES,
  projectNativeVerifierObservation, projectNativeVerifierSummary, projectNativeVerifierDiagnostics } = TRANSPORT_PROTOCOL;

const NATIVE_STACK_BOOTSTRAP_SOURCE = String.raw`'use strict';
const nativeStackProvenance = (() => {
  const { types } = require('util');
  const ownKeys = Reflect.ownKeys, getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const getPrototypeOf = Object.getPrototypeOf, hasOwn = Object.hasOwn, apply = Reflect.apply;
  const freeze = Object.freeze, isFrozen = Object.isFrozen;
  const errorConstructor = Error, errorPrototype = errorConstructor.prototype;
  const objectPrototype = Object.prototype, globalObject = globalThis;
  const pack = descriptor => descriptor && freeze({ data: hasOwn(descriptor, 'value'),
    value: hasOwn(descriptor, 'value') ? descriptor.value : undefined, get: descriptor.get, set: descriptor.set,
    writable: descriptor.writable, enumerable: descriptor.enumerable, configurable: descriptor.configurable });
  const snapshot = target => freeze(ownKeys(target).map(key => freeze({ key,
    descriptor: pack(getOwnPropertyDescriptor(target, key)) })));
  const firstError = new errorConstructor('native stack baseline'), secondError = new errorConstructor('native stack baseline');
  const firstStack = getOwnPropertyDescriptor(firstError, 'stack'), secondStack = getOwnPropertyDescriptor(secondError, 'stack');
  const stackAccessor = Boolean(firstStack && secondStack && !hasOwn(firstStack, 'value') &&
    !hasOwn(secondStack, 'value') && typeof firstStack.get === 'function' && firstStack.get === secondStack.get &&
    firstStack.set === secondStack.set);
  const sameKeys = (left, right) => left.length === right.length && left.every((key, index) => key === right[index]);
  const firstErrorKeys = freeze(ownKeys(firstError)), secondErrorKeys = freeze(ownKeys(secondError));
  const prepareStackTraceDescriptor = pack(getOwnPropertyDescriptor(errorConstructor, 'prepareStackTrace'));
  const globalErrorDescriptor = pack(getOwnPropertyDescriptor(globalObject, 'Error'));
  const errorConstructorPrototypeDescriptor = pack(getOwnPropertyDescriptor(errorConstructor, 'prototype'));
  const errorPrototypeParent = getPrototypeOf(errorPrototype), objectPrototypeParent = getPrototypeOf(objectPrototype);
  const isNativeError = types.isNativeError, isProxy = types.isProxy;
  return freeze({ version: 1,
    available: stackAccessor && prepareStackTraceDescriptor?.data === true &&
      typeof prepareStackTraceDescriptor.value === 'function' && globalErrorDescriptor?.data === true &&
      globalErrorDescriptor.value === errorConstructor && errorConstructorPrototypeDescriptor?.data === true &&
      errorConstructorPrototypeDescriptor.value === errorPrototype && sameKeys(firstErrorKeys, secondErrorKeys) &&
      errorPrototypeParent === objectPrototype && objectPrototypeParent === null &&
      isNativeError(firstError) && isNativeError(secondError) && !isProxy(firstError) && !isProxy(secondError),
    errorConstructor, errorPrototype, objectPrototype, globalObject, stackGetter: stackAccessor ? firstStack.get : null,
    stackSetter: stackAccessor ? firstStack.set : null, stackDescriptor: pack(firstStack), firstErrorKeys,
    firstErrorDescriptors: snapshot(firstError), secondErrorKeys, secondErrorDescriptors: snapshot(secondError),
    globalErrorDescriptor, errorConstructorPrototypeDescriptor, prepareStackTraceDescriptor,
    errorPrototypeParent, objectPrototypeParent, errorPrototypeDescriptors: snapshot(errorPrototype),
    objectPrototypeDescriptors: snapshot(objectPrototype), ownKeys, getOwnPropertyDescriptor, getPrototypeOf,
    hasOwn, apply, freeze, isFrozen, isNativeError, isProxy });
})();`;

function privateDirectory(directory, io = fs) {
  const stat = io.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o700 || io.realpathSync(directory) !== directory) throw new Error('NATIVE_OBSERVATION_DIRECTORY_UNSAFE');
  return stat;
}

function ownedObservationDirectory(workerRecords, candidate, io = fs) {
  try {
    privateDirectory(workerRecords, io);
    const root = io.realpathSync(workerRecords), stat = io.lstatSync(candidate);
    const directory = io.realpathSync(candidate), relative = path.relative(root, directory);
    return directory === candidate && /^native-observations-[a-f0-9]{32}$/.test(path.basename(directory)) &&
      relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep) &&
      stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() &&
      (stat.mode & 0o7777) === 0o700;
  } catch (_) { return false; }
}

function createNativeVerifierObservationDirectory(workerRecords, context, io = fs) {
  if (!CONTEXTS.has(context)) throw new Error('NATIVE_OBSERVATION_CONTEXT_INVALID');
  privateDirectory(workerRecords, io);
  const directory = path.join(workerRecords, `native-observations-${crypto.randomBytes(16).toString('hex')}`);
  io.mkdirSync(directory, { mode: 0o700 });
  io.chmodSync(directory, 0o700);
  privateDirectory(directory, io);
  return directory;
}

function writeSidecar(directory, name, value, project, io = fs) {
  privateDirectory(directory, io);
  const safe = project(value);
  if (!safe) throw new Error('NATIVE_OBSERVATION_INVALID');
  const bytes = Buffer.from(JSON.stringify(safe));
  if (bytes.length > MAX_SIDECAR_BYTES) throw new Error('NATIVE_OBSERVATION_LIMIT');
  const file = path.join(directory, name), fd = io.openSync(file, 'wx', 0o600);
  let identity;
  try {
    const opened = io.fstatSync(fd); identity = { dev: opened.dev, ino: opened.ino };
    io.fchmodSync(fd, 0o600);
    const before = io.fstatSync(fd);
    if (!before.isFile() || before.uid !== process.getuid() || (before.mode & 0o7777) !== 0o600 || before.nlink !== 1) {
      throw new Error('NATIVE_OBSERVATION_FILE_UNSAFE');
    }
    io.writeFileSync(fd, bytes); io.fsyncSync(fd);
    const after = io.fstatSync(fd), current = io.lstatSync(file);
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== bytes.length || after.nlink !== 1 ||
        after.uid !== process.getuid() || (after.mode & 0o7777) !== 0o600 || current.dev !== before.dev ||
        current.ino !== before.ino || current.nlink !== 1 || current.uid !== process.getuid() ||
        (current.mode & 0o7777) !== 0o600 || current.size !== bytes.length || io.realpathSync(file) !== file) {
      throw new Error('NATIVE_OBSERVATION_FILE_CHANGED');
    }
  } catch (error) {
    if (identity) {
      try {
        const current = io.lstatSync(file);
        if (current.dev === identity.dev && current.ino === identity.ino && current.nlink === 1) io.unlinkSync(file);
      } catch (_) { /* never remove a substituted sidecar */ }
    }
    throw error;
  } finally { io.closeSync(fd); }
  return file;
}

function writeNativeVerifierObservation(directory, record, io = fs) {
  const safe = projectNativeVerifierObservation(record);
  if (!safe) throw new Error('NATIVE_OBSERVATION_INVALID');
  return writeSidecar(directory, `observation-${safe.sequence}.json`, safe, projectNativeVerifierObservation, io);
}

function writeNativeVerifierSummary(directory, summary, io = fs) {
  return writeSidecar(directory, 'summary.json', summary, projectNativeVerifierSummary, io);
}

function readSidecar(file, io = fs) {
  const before = io.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() ||
      (before.mode & 0o7777) !== 0o600 || before.nlink !== 1 || before.size > MAX_SIDECAR_BYTES ||
      io.realpathSync(file) !== file) throw new Error('NATIVE_OBSERVATION_FILE_UNSAFE');
  const fd = io.openSync(file, io.constants.O_RDONLY | io.constants.O_NOFOLLOW);
  let bytes;
  try {
    const opened = io.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1 ||
        opened.uid !== process.getuid() || (opened.mode & 0o7777) !== 0o600 || opened.size !== before.size) {
      throw new Error('NATIVE_OBSERVATION_FILE_CHANGED');
    }
    const buffer = Buffer.alloc(MAX_SIDECAR_BYTES + 1);
    let used = 0, count;
    while ((count = io.readSync(fd, buffer, used, buffer.length - used, null)) > 0) {
      used += count;
      if (used > MAX_SIDECAR_BYTES) throw new Error('NATIVE_OBSERVATION_LIMIT');
    }
    const after = io.fstatSync(fd), current = io.lstatSync(file);
    if (used !== before.size || after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1 ||
        after.uid !== process.getuid() || (after.mode & 0o7777) !== 0o600 || current.dev !== before.dev ||
        current.ino !== before.ino || current.nlink !== 1 || current.uid !== process.getuid() ||
        (current.mode & 0o7777) !== 0o600 || current.size !== before.size || io.realpathSync(file) !== file) {
      throw new Error('NATIVE_OBSERVATION_FILE_CHANGED');
    }
    bytes = Buffer.from(buffer.subarray(0, used));
  } finally { io.closeSync(fd); }
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('NATIVE_OBSERVATION_INVALID_UTF8');
  const value = JSON.parse(text);
  if (JSON.stringify(value) !== text) throw new Error('NATIVE_OBSERVATION_NONCANONICAL');
  return value;
}

function readNativeVerifierDiagnostics(workerRecords, io = fs) {
  let directories, invalidSidecars = 0, missingSummaries = 0, truncated = false;
  const observations = [], summaries = [];
  try {
    privateDirectory(workerRecords, io);
    directories = io.readdirSync(workerRecords, { withFileTypes: true });
  } catch (_) {
    return projectNativeVerifierDiagnostics({ version: 1, captureComplete: false, observations: [], summaries: [],
      invalidSidecars: 1, missingSummaries: 0, truncated: false });
  }
  const candidates = directories.filter(entry => entry.name.startsWith('native-observations-'));
  if (!candidates.length) missingSummaries++;
  if (candidates.length > MAX_DIRECTORIES) { truncated = true; invalidSidecars += candidates.length - MAX_DIRECTORIES; }
  for (const entry of candidates.slice(0, MAX_DIRECTORIES)) {
    const directory = path.join(workerRecords, entry.name);
    if (!/^native-observations-[a-f0-9]{32}$/.test(entry.name) || !entry.isDirectory()) { invalidSidecars++; continue; }
    let entries;
    try { privateDirectory(directory, io); entries = io.readdirSync(directory); }
    catch (_) { invalidSidecars++; continue; }
    const observationNames = entries.filter(name => /^observation-[1-9]\d{0,6}\.json$/.test(name)).sort((a, b) =>
      Number(a.slice(12, -5)) - Number(b.slice(12, -5)));
    if (entries.some(name => name !== 'summary.json' && !/^observation-[1-9]\d{0,6}\.json$/.test(name))) invalidSidecars++;
    if (observationNames.length > MAX_SIDECARS_PER_DIRECTORY) {
      truncated = true; invalidSidecars += observationNames.length - MAX_SIDECARS_PER_DIRECTORY;
    }
    const records = [];
    for (const name of observationNames.slice(0, MAX_SIDECARS_PER_DIRECTORY)) {
      try {
        const value = readSidecar(path.join(directory, name), io), record = projectNativeVerifierObservation(value);
        if (!record || Number(name.slice(12, -5)) !== record.sequence) throw new Error('NATIVE_OBSERVATION_INVALID');
        records.push(record);
      } catch (_) { invalidSidecars++; }
    }
    records.sort((left, right) => Number(right.outcome === 'threw') - Number(left.outcome === 'threw') ||
      left.sequence - right.sequence);
    if (records.length > MAX_DETAILED_RECORDS) { records.length = MAX_DETAILED_RECORDS; truncated = true; }
    let summary = null;
    if (entries.includes('summary.json')) {
      try { summary = projectNativeVerifierSummary(readSidecar(path.join(directory, 'summary.json'), io)); }
      catch (_) { invalidSidecars++; }
    }
    if (!summary) missingSummaries++;
    if (summary) {
      if (records.some(record => record.context !== summary.context ||
          record.processHash !== summary.processHash || record.fence.sourceSha256 !== summary.sourceSha256)) invalidSidecars++;
      const detailedSuccesses = records.filter(record => record.outcome === 'returned');
      const detailedRefusals = records.filter(record => record.outcome === 'threw');
      const detailedIdentityCounts = records.reduce((total, record) => ({
        calls: total.calls + record.identityCallCount,
        returned: total.returned + record.identityReturnedCount,
        errno: total.errno + record.identityKnownErrnoCount,
        unclassified: total.unclassified + record.identityUnclassifiedErrorCount
      }), { calls: 0, returned: 0, errno: 0, unclassified: 0 });
      if (detailedSuccesses.length > summary.verifierSuccessCount ||
          detailedRefusals.length > summary.verifierRefusalCount ||
          detailedIdentityCounts.calls > summary.identityCallCount ||
          detailedIdentityCounts.returned > summary.identityReturnedCount ||
          detailedIdentityCounts.errno > summary.identityKnownErrnoCount ||
          detailedIdentityCounts.unclassified > summary.identityUnclassifiedErrorCount ||
          summary.captureComplete && detailedRefusals.length !== summary.verifierRefusalCount) {
        invalidSidecars++;
      }
      truncated ||= summary.recordsTruncated;
      summaries.push(summary);
    }
    observations.push(...records);
  }
  observations.sort((left, right) => Number(right.outcome === 'threw') - Number(left.outcome === 'threw') ||
    left.sequence - right.sequence);
  if (observations.length > MAX_OBSERVATIONS) { observations.length = MAX_OBSERVATIONS; truncated = true; }
  return projectNativeVerifierDiagnostics({ version: 1,
    captureComplete: invalidSidecars === 0 && missingSummaries === 0 && !truncated && summaries.every(summary => summary.captureComplete),
    observations, summaries: summaries.slice(0, MAX_DIRECTORIES), invalidSidecars, missingSummaries, truncated });
}

function createNativeVerifierDiagnosticEmitter(workerRecords) {
  let emitted = false;
  return () => {
    if (emitted) return;
    emitted = true;
    try { process.stderr.write(`[native-verifier-refusal] ${JSON.stringify(readNativeVerifierDiagnostics(workerRecords))}\n`); }
    catch (_) { /* Diagnostic transport cannot mask fixture cleanup or its primary error. */ }
  };
}

function createNativeVerifierWorkerObserver({ workerRecords, observationDirectory, writeSummaryOnExit = true,
  fsImpl = fs, ...observerOptions }) {
  const ownedDirectory = observerOptions.context === 'cli-worker' &&
    ownedObservationDirectory(workerRecords, observationDirectory, fsImpl) ? observationDirectory : null;
  const writeObservation = observerOptions.writeObservation ||
    (ownedDirectory ? record => writeNativeVerifierObservation(ownedDirectory, record, fsImpl) : undefined);
  const observer = createNativeVerifierObserver({ ...observerOptions, fsImpl, sidecarRequired: true,
    writeObservation });
  observer.writeSummary = () => {
    if (!ownedDirectory) return false;
    try { writeNativeVerifierSummary(ownedDirectory, observer.summary(), fsImpl); return true; }
    catch (_) { return false; }
  };
  if (ownedDirectory && writeSummaryOnExit) process.once('exit', observer.writeSummary);
  return observer;
}

function createNativeVerifierWorkerObserverFromConfig({ evidenceModule, supervisionModule, initialConfig,
  observationDirectory, configPath, nativeStackProvenance, fsImpl = fs, writeSummaryOnExit = true }) {
  const checkout = process.cwd();
  return createNativeVerifierWorkerObserver({ evidenceModule, supervisionModule, fsImpl, checkout,
    sourceFile: path.join(checkout, SOURCE_RELATIVE),
    expectedSourceSha256: initialConfig.nativeVerifierSourceSha256, context: 'cli-worker',
    recordedRootPids: initialConfig.nativeRootPids, recordedRootIdentities: initialConfig.nativeRootIdentities,
    workerRecords: initialConfig.workerRecords, observationDirectory, configPath, nativeStackProvenance,
    writeSummaryOnExit });
}

function verifyCurrentPushTerminationWithObservation({ checkout, operationId, sourceSha256, recordedRootPids,
  recordedRootIdentities, observationDirectory }) {
  const sourceFile = path.join(checkout, SOURCE_RELATIVE);
  const observer = createNativeVerifierObserver({
    evidenceModule: require(sourceFile),
    supervisionModule: require(path.join(checkout, 'scripts/local-ci/delivery-supervision')),
    checkout, sourceFile, expectedSourceSha256: sourceSha256, context: 'fixture-setup',
    recordedRootPids, recordedRootIdentities, sidecarRequired: true,
    writeIdentityRefusal: record => process.stderr.write(`[native-identity-refusal] ${JSON.stringify(record)}\n`),
    writeObservation: record => writeNativeVerifierObservation(observationDirectory, record)
  });
  try { return observer.verifyCurrentPushTermination({ cwd: checkout, operationId }); }
  finally {
    try { writeNativeVerifierSummary(observationDirectory, observer.summary()); }
    catch (_) { /* Missing summary is projected as capture-incomplete. */ }
  }
}

module.exports = {
  createNativeVerifierObservationDirectory,
  writeNativeVerifierObservation,
  writeNativeVerifierSummary,
  readNativeVerifierDiagnostics,
  createNativeVerifierDiagnosticEmitter,
  createNativeVerifierWorkerObserver,
  createNativeVerifierWorkerObserverFromConfig,
  verifyCurrentPushTerminationWithObservation,
  NATIVE_STACK_BOOTSTRAP_SOURCE
};
