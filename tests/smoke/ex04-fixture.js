const { fork } = require('child_process');
const { once } = require('events');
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
  const preserveRootPredicates = [];
  function preserveRootAtFinalizationAck() {
    if (retentionRequested) return true;
    for (const predicate of preserveRootPredicates) {
      let decision;
      try { decision = Reflect.apply(predicate, undefined, []); }
      catch (_) { decision = undefined; }
      // Only an explicit false authorizes deletion; true, unknown, and thrown predicates retain.
      if (decision !== false) { retentionRequested = true; break; }
    }
    return retentionRequested;
  }
  for (const stream of [child.stdout, child.stderr]) stream.resume();
  const requests = new Map();
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(fixtureError('EX04_FIXTURE_STARTUP_TIMEOUT', fixtureRoot)), 20000);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (!fixtureRoot) reject(fixtureError('EX04_FIXTURE_EXITED_BEFORE_READY', null));
    });
    child.on('message', message => {
      if (message.ready) {
        try {
          fixtureRoot = validateFixtureRoot(message.fixtureRoot);
          clearTimeout(timer);
          resolve({ ...message, fixtureRoot });
        } catch { clearTimeout(timer); reject(fixtureError('EX04_FIXTURE_ROOT_INVALID')); }
      } else if (message.stopped) {
        stopOutcome = message;
      } else if (message.cleanupReady) {
        cleanupReady = true;
        if (message.fixtureRoot !== fixtureRoot || message.lifecycleStatus !== 'drained' ||
            message.failureCode !== null || message.removeRequested !== true) retentionRequested = true;
        if (child.connected) {
          const preserve = preserveRootAtFinalizationAck();
          try { child.send({ action: 'finalize-stop', preserveRoot: preserve }); }
          catch {
            retentionRequested = true;
            try { child.send({ action: 'retain-root' }); } catch (_) { /* Disconnect also keeps the generated root. */ }
          }
        }
      } else if (message.id) requests.get(message.id)?.(message);
      else if (message.error) {
        try { fixtureRoot = validateFixtureRoot(message.fixtureRoot); } catch { /* No trusted root metadata. */ }
        clearTimeout(timer);
        reject(fixtureError(/^EX04_[A-Z0-9_]+$/.test(message.error) ? message.error : 'EX04_STARTUP_FAILED', fixtureRoot));
      }
    });
  });
  let stopPromise;
  const stop = options => {
    let intent;
    try { intent = validStopOptions(options); }
    catch (error) { return Promise.reject(error); }
    if (intent.preserveRoot) retentionRequested = true;
    if (intent.preserveRootIf && !preserveRootPredicates.includes(intent.preserveRootIf)) {
      preserveRootPredicates.push(intent.preserveRootIf);
    }
    if (stopPromise) {
      if (intent.preserveRoot && stopOutcome?.rootRemoved) {
        return Promise.reject(fixtureError('EX04_RETENTION_TOO_LATE', fixtureRoot, stopOutcome));
      }
      if (intent.preserveRootIf && cleanupReady && child.connected) {
        const preserve = preserveRootAtFinalizationAck();
        try { child.send({ action: 'finalize-stop', preserveRoot: preserve }); }
        catch { retentionRequested = true; }
      } else if (retentionRequested && child.connected) {
        try {
          child.send(cleanupReady ? { action: 'finalize-stop', preserveRoot: true } : { action: 'retain-root' });
        } catch (_) { /* disconnect also makes retention sticky in the child */ }
      }
      return stopPromise;
    }
    stopPromise = (async () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        if (child.exitCode !== 0 || !validStopOutcome(stopOutcome, fixtureRoot) || stopOutcome.failureCode) {
          throw fixtureError(stopOutcome?.failureCode || 'EX04_FIXTURE_STOP_UNCERTAIN', fixtureRoot, stopOutcome);
        }
        if ((retentionRequested && !stopOutcome.rootPreserved) ||
            (!retentionRequested && !stopOutcome.rootRemoved)) {
          throw fixtureError('EX04_FIXTURE_STOP_UNCERTAIN', fixtureRoot, stopOutcome);
        }
        return stopOutcome;
      }
      const exited = once(child, 'exit');
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
      try { child.send({ action: 'stop', preserveRoot: retentionRequested }); }
      catch { clearTimeout(timer); throw fixtureError('EX04_FIXTURE_STOP_UNCERTAIN', fixtureRoot, stopOutcome); }
      let code;
      try { [code] = await exited; }
      catch { clearTimeout(timer); throw fixtureError('EX04_FIXTURE_STOP_UNCERTAIN', fixtureRoot, stopOutcome); }
      clearTimeout(timer);
      if (code !== 0 || !validStopOutcome(stopOutcome, fixtureRoot) || stopOutcome.failureCode ||
          (retentionRequested && !stopOutcome.rootPreserved) ||
          (!retentionRequested && (stopOutcome.lifecycleStatus !== 'drained' || !stopOutcome.rootRemoved))) {
        throw fixtureError(stopOutcome?.failureCode || 'EX04_FIXTURE_STOP_FAILED', fixtureRoot, stopOutcome);
      }
      return stopOutcome;
    })();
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
