const { fork } = require('child_process');
const fs = require('fs');
const path = require('path');

function validateFixtureRoot(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value ||
      !path.basename(value).startsWith('ex04-browser-')) throw new Error('EX04_FIXTURE_ROOT_INVALID');
  let stat;
  try { stat = fs.lstatSync(value); }
  catch { throw new Error('EX04_FIXTURE_ROOT_INVALID'); }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o777) !== 0o700 || fs.realpathSync(value) !== value) {
    throw new Error('EX04_FIXTURE_ROOT_INVALID');
  }
  return value;
}

function fixtureError(code, fixtureRoot, outcome = null) {
  const error = new Error(code);
  error.code = code;
  if (fixtureRoot) Object.defineProperty(error, 'fixtureRoot', { value: fixtureRoot, enumerable: false });
  if (outcome) Object.defineProperty(error, 'stopOutcome', { value: outcome, enumerable: false });
  return error;
}

function validStopOptions(options) {
  if (options === undefined) return { preserveRoot: false, preserveRootIf: null };
  if (options === null || typeof options !== 'object' || Array.isArray(options) ||
      (Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null) ||
      Reflect.ownKeys(options).some(key => !['preserveRoot', 'preserveRootIf'].includes(key))) {
    throw fixtureError('EX04_STOP_OPTIONS_INVALID');
  }
  const descriptors = Object.getOwnPropertyDescriptors(options);
  const preserve = descriptors.preserveRoot;
  const predicate = descriptors.preserveRootIf;
  if ((preserve && (!Object.hasOwn(preserve, 'value') || typeof preserve.value !== 'boolean')) ||
      (predicate && (!Object.hasOwn(predicate, 'value') || typeof predicate.value !== 'function'))) {
    throw fixtureError('EX04_STOP_OPTIONS_INVALID');
  }
  return { preserveRoot: preserve?.value === true, preserveRootIf: predicate?.value || null };
}

function validStopOutcome(value, fixtureRoot) {
  return Boolean(value && value.stopped === true && value.fixtureRoot === fixtureRoot &&
    ['drained', 'failed', 'timed_out', 'unknown'].includes(value.lifecycleStatus) &&
    typeof value.rootRemoved === 'boolean' && typeof value.rootPreserved === 'boolean' &&
    value.rootRemoved !== value.rootPreserved &&
    (value.failureCode === null || (typeof value.failureCode === 'string' && /^EX04_[A-Z0-9_]+$/.test(value.failureCode))));
}

async function startWeightFixture({ sensorMap = false, shutdownControl = null, externalSourceRoot = false, experimentalFeatures = false } = {}) {
  if (typeof externalSourceRoot !== 'boolean') throw fixtureError('EX04_EXTERNAL_SOURCE_ROOT_INVALID');
  if (typeof experimentalFeatures !== 'boolean') throw fixtureError('EX04_EXPERIMENTAL_FEATURES_INVALID');
  if (![null, 'failed', 'unknown'].includes(shutdownControl)) throw fixtureError('EX04_SHUTDOWN_CONTROL_INVALID');
  const childEnv = { ...process.env, EX04_LOCAL_SENSOR_MAP: sensorMap ? '1' : '0' };
  delete childEnv.EX04_EXTERNAL_SOURCE_ROOT;
  if (externalSourceRoot) childEnv.EX04_EXTERNAL_SOURCE_ROOT = '1';
  delete childEnv.EX04_TEST_SHUTDOWN_CONTROL;
  if (shutdownControl) childEnv.EX04_TEST_SHUTDOWN_CONTROL = shutdownControl;
  const child = fork(require.resolve('./ex04-server'), [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: childEnv });
  let sequence = 0, fixtureRoot = null, stopOutcome = null, retentionRequested = false, cleanupReady = false;
  let stopPromise, resolveStop, rejectStop, stopTimer, fault = null, exited = false, exitCode, exitSignal;
  let writesPending = 0, finalizationSent = false, finalizationReview = false, closed = false, readyReject, readyTimer;
  let deletionAckCompleted = false, terminalStopped = false;
  child.on('error', () => {
    uncertain();
    if (readyReject && !fixtureRoot) readyReject(fault);
  });
  child.once('exit', (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
    if (stopPromise) settle();
  });
  child.once('close', () => {
    closed = true;
    clearTimeout(readyTimer);
    if (!fixtureRoot && readyReject) readyReject(fault || fixtureError('EX04_FIXTURE_EXITED_BEFORE_READY', null));
    if (stopPromise) settle();
  });
  function uncertain() {
    retentionRequested = true;
    if (!fault) fault = fixtureError('EX04_FIXTURE_STOP_UNCERTAIN', fixtureRoot, stopOutcome);
    if (rejectStop) rejectStop(fault);
  }
  function sendShutdown(message) {
    if (exited || closed || !child.connected) { uncertain(); return; }
    writesPending++;
    let completed = false;
    const complete = error => {
      if (completed) return;
      completed = true;
      writesPending--;
      if (error) uncertain();
      else if (message.action === 'finalize-stop' && message.preserveRoot === false) deletionAckCompleted = true;
      maybeFinalize();
      settle();
    };
    try { child.send(message, complete); }
    catch (error) { complete(error); }
  }
  function maybeFinalize() {
    if (!cleanupReady || terminalStopped || finalizationSent || finalizationReview || writesPending || exited || closed || !stopPromise) return;
    finalizationReview = true;
    const preserve = fault || preserveRootAtFinalizationAck();
    finalizationReview = false;
    if (writesPending || exited || closed || terminalStopped) return;
    if (!child.connected) { uncertain(); return; }
    finalizationSent = true;
    sendShutdown({ action: 'finalize-stop', preserveRoot: Boolean(fault || retentionRequested || preserve) });
  }
  function settle() {
    if (!stopPromise) return;
    if (fault) {
      rejectStop(fault);
      if (exited || closed) clearTimeout(stopTimer);
      return;
    }
    if (closed && (!exited || !stopOutcome)) {
      uncertain();
      clearTimeout(stopTimer);
      return;
    }
    if (!exited || writesPending) return;
    if (exitCode !== 0 || exitSignal || (stopOutcome && stopOutcome.failureCode)) {
      clearTimeout(stopTimer);
      rejectStop(fixtureError(stopOutcome?.failureCode || 'EX04_FIXTURE_STOP_FAILED', fixtureRoot, stopOutcome));
      return;
    }
    if (!stopOutcome) return;
    clearTimeout(stopTimer);
    if (!validStopOutcome(stopOutcome, fixtureRoot) || stopOutcome.lifecycleStatus !== 'drained' ||
        (stopOutcome.rootRemoved && !deletionAckCompleted) ||
        (retentionRequested && !stopOutcome.rootPreserved) || (!retentionRequested && !stopOutcome.rootRemoved)) {
      rejectStop(fixtureError('EX04_FIXTURE_STOP_FAILED', fixtureRoot, stopOutcome));
      return;
    }
    resolveStop(stopOutcome);
  }
  const preserveRootPredicates = [];
  function requiresRetention(predicate) {
    // Only an explicit false authorizes deletion; true, unknown, and thrown predicates retain.
    try { return Reflect.apply(predicate, undefined, []) !== false; }
    catch (_) { return true; }
  }
  function preserveRootAtFinalizationAck() {
    if (retentionRequested) return true;
    for (const predicate of preserveRootPredicates) {
      if (requiresRetention(predicate)) { retentionRequested = true; break; }
    }
    return retentionRequested;
  }
  for (const stream of [child.stdout, child.stderr]) stream.resume();
  const requests = new Map();
  const ready = new Promise((resolve, reject) => {
    readyReject = error => { clearTimeout(readyTimer); reject(error); };
    const timer = readyTimer = setTimeout(() => readyReject(fixtureError('EX04_FIXTURE_STARTUP_TIMEOUT', fixtureRoot)), 20000);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (!fixtureRoot) reject(fixtureError('EX04_FIXTURE_EXITED_BEFORE_READY', null));
    });
    child.on('message', message => {
      if (message.ready) {
        // Shutdown readiness and deletion ACKs belong to the first validated root.
        if (fixtureRoot) {
          if (message.fixtureRoot !== fixtureRoot) uncertain();
          return;
        }
        try {
          fixtureRoot = validateFixtureRoot(message.fixtureRoot);
          clearTimeout(timer);
          resolve({ ...message, fixtureRoot });
        } catch { clearTimeout(timer); reject(fixtureError('EX04_FIXTURE_ROOT_INVALID')); }
      } else if (message.stopped) {
        terminalStopped = true;
        if (!validStopOutcome(message, fixtureRoot) ||
            (message.lifecycleStatus !== 'drained' && !message.failureCode) ||
            (stopOutcome && (message.fixtureRoot !== stopOutcome.fixtureRoot ||
              message.lifecycleStatus !== stopOutcome.lifecycleStatus ||
              message.failureCode !== stopOutcome.failureCode ||
              message.rootRemoved !== stopOutcome.rootRemoved ||
              message.rootPreserved !== stopOutcome.rootPreserved))) uncertain();
        stopOutcome = message;
        settle();
      } else if (message.cleanupReady) {
        if (message.fixtureRoot !== fixtureRoot || message.lifecycleStatus !== 'drained' ||
            message.failureCode !== null || message.removeRequested !== true) uncertain();
        else cleanupReady = true;
        maybeFinalize();
      } else if (message.id) requests.get(message.id)?.(message);
      else if (message.error) {
        if (fixtureRoot) { uncertain(); return; }
        try { fixtureRoot = validateFixtureRoot(message.fixtureRoot); } catch { /* No trusted root metadata. */ }
        clearTimeout(timer);
        reject(fixtureError(/^EX04_[A-Z0-9_]+$/.test(message.error) ? message.error : 'EX04_STARTUP_FAILED', fixtureRoot));
      }
    });
  });
  const stop = options => {
    let intent;
    try { intent = validStopOptions(options); }
    catch (error) { return Promise.reject(error); }
    if (intent.preserveRoot) retentionRequested = true;
    if (intent.preserveRootIf) {
      if (finalizationSent && !retentionRequested) {
        if (finalizationReview) retentionRequested = true;
        else {
          finalizationReview = true;
          if (requiresRetention(intent.preserveRootIf)) retentionRequested = true;
          finalizationReview = false;
        }
      } else if (!finalizationSent && !preserveRootPredicates.includes(intent.preserveRootIf)) {
        preserveRootPredicates.push(intent.preserveRootIf);
      }
    }
    if (stopPromise) {
      if (retentionRequested && stopOutcome?.rootRemoved) {
        return Promise.reject(fixtureError('EX04_RETENTION_TOO_LATE', fixtureRoot, stopOutcome));
      }
      if (retentionRequested && child.connected && !exited && !closed) sendShutdown({ action: 'retain-root' });
      else maybeFinalize();
      return stopPromise;
    }
    stopPromise = new Promise((resolve, reject) => { resolveStop = resolve; rejectStop = reject; });
    if (!closed) stopTimer = setTimeout(() => {
      uncertain();
      if (!exited && !closed) child.kill('SIGKILL');
    }, 10000);
    if (fault) uncertain();
    if (exited || closed) settle();
    else sendShutdown({ action: 'stop', preserveRoot: retentionRequested });
    return stopPromise;
  };
  try {
    const result = { ...await ready, stop, command: action => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { requests.delete(id); reject(new Error('EX04 fixture command timed out')); }, 10000);
      requests.set(id, message => { clearTimeout(timer); requests.delete(id); if (message.error) reject(new Error(message.error)); else resolve(message.value); });
      child.send({ action, id });
    }) };
    if (experimentalFeatures) {
      const stateFile = path.join(result.fixtureRoot, 'notes', 'auth', 'experimental-features.json');
      fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(stateFile, '{"features":{"keeper_ai":false,"blue_whale":true}}\n', { encoding: 'utf8', mode: 0o600 });
    }
    return result;
  } catch (error) {
    const errorRoot = error.fixtureRoot || fixtureRoot;
    try { await stop({ preserveRoot: true }); }
    catch (stopError) {
      if (stopError?.code) Object.defineProperty(error, 'cleanupFailureCode', {
        value: stopError.code, enumerable: false, configurable: true
      });
    }
    if (errorRoot && !error.fixtureRoot) Object.defineProperty(error, 'fixtureRoot', {
      value: errorRoot, enumerable: false, configurable: true
    });
    throw error;
  }
}
module.exports = { startWeightFixture };
