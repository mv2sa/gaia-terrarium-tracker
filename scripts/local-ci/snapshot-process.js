'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { sourceIdentity } = require('./candidate-inputs');
const { currentSupervision, groupAlive, identity, POLICY } = require('./delivery-supervision');
const { portMapForSlot, validateSlotPorts } = require('./ae05/ports');
const { placeInSlot, waitForSlotPlacement, settleSlotContainment, assertSlotEmpty } = require('./ae05/slot-containment');
const { monotonicMs, validateExecutionTiming } = require('./ae05/snapshot-timing');

function inside(parent, child) { return child === parent || child.startsWith(parent + path.sep); }

function readVerifiedRunner(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    const same = stat => stat.isFile() && stat.dev === before.dev && stat.ino === before.ino &&
      stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
    if (!before.isFile() || before.size > 1048576n || fs.realpathSync(file) !== file || !same(fs.lstatSync(file, { bigint: true }))) {
      throw new Error('Unsafe runner.');
    }
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0, count;
    while (length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, null)) > 0) length += count;
    if (length !== Number(before.size) || !same(fs.fstatSync(fd, { bigint: true })) ||
        fs.realpathSync(file) !== file || !same(fs.lstatSync(file, { bigint: true }))) throw new Error('Runner changed.');
    return bytes.subarray(0, length);
  } finally {
    fs.closeSync(fd);
  }
}

function assertVerifiedRunner(cwd) {
  try {
    // Before the FD-4 admission barrier snapshot-runner imports only Node builtins;
    // snapshot-timing and all other repository imports occur after admission. Any
    // future pre-admission local dependency must be included in this check.
    const trusted = readVerifiedRunner(path.join(__dirname, 'snapshot-runner.js'));
    const snapshot = readVerifiedRunner(path.join(cwd, 'scripts/local-ci/snapshot-runner.js'));
    if (!trusted.equals(snapshot)) throw new Error('Runner differs.');
  } catch (_) {
    throw Object.assign(new Error('AE05_RUNNER_UNVERIFIED'), { code: 'AE05_RUNNER_UNVERIFIED' });
  }
}

function snapshotEnvironment(candidate, origin, cwd, slotPorts) {
  if (slotPorts !== undefined) validateSlotPorts(slotPorts);
  const { execution, environment } = candidate;
  if (!execution || !path.isAbsolute(execution.node || '') || !path.isAbsolute(execution.browserRoot || '') || inside(origin, cwd)) {
    throw new Error('Controlled toolset execution paths and external snapshot are required.');
  }
  // Only the captured toolset's search path is admitted. Its private installations
  // may live in the origin Git directory, but arbitrary origin/ancestor bins may not.
  const admitted = new Set([execution.launcherDir, '/usr/bin', '/bin',
    ...['node', 'npm', 'npx', 'python', 'ruff', 'yamllint', 'git', 'shellcheck', 'hadolint', 'docker']
      .filter(name => execution[name]).map(name => {
        if (!path.isAbsolute(execution[name])) throw new Error('Relative captured executable is forbidden.');
        return path.dirname(execution[name]);
      })]);
  const dirs = environment.PATH.split(path.delimiter);
  if (dirs.some(dir => !path.isAbsolute(dir) || !admitted.has(dir) || dir.split(path.sep).includes('node_modules'))) {
    throw new Error('Uncaptured gate tool PATH is forbidden.');
  }
  const home = path.join(path.dirname(cwd), 'runtime');
  for (const dir of ['', 'config', 'cache', 'data', 'npm', 'pycache', 'tmp']) {
    fs.mkdirSync(path.join(home, dir), { recursive: true, mode: 0o700 });
  }
  const userConfig = path.join(home, 'npm-user.conf'), globalConfig = path.join(home, 'npm-global.conf');
  // npm rejects double-loading the same config filename as both user and global.
  for (const file of [userConfig, globalConfig]) fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  // Knip constructs Jiti even for ordinary configuration discovery. Its default
  // filesystem cache creates node_modules/.cache/jiti. Jiti 2.7 parses its env
  // option as boolean (path strings become true), so disable only the disk cache.
  // Config execution/module caching remain enabled; no inherited JITI switches survive.
  // This fixed policy is bound by the candidate's scripts/source policy digest.
  const controlled = Object.fromEntries(Object.entries(environment)
    .filter(([key]) => !key.startsWith('JITI_') && !key.startsWith('DELIVERY_CONTROL_') &&
      !Object.hasOwn(portMapForSlot(1), key)));
  return { ...controlled, CI: '1', PATH: dirs.join(path.delimiter), HOME: home,
    JITI_FS_CACHE: 'false',
    XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'), XDG_DATA_HOME: path.join(home, 'data'),
    npm_config_userconfig: userConfig, npm_config_globalconfig: globalConfig, npm_config_cache: path.join(home, 'npm'),
    PYTHONPYCACHEPREFIX: path.join(home, 'pycache'), TMPDIR: path.join(home, 'tmp'),
    PLAYWRIGHT_BROWSERS_PATH: execution.browserRoot, ...(slotPorts || {}) };
}

function runSnapshotProcess({ cwd, origin, candidate, signal, mode, registerConsumer, adminBinding, adminBindingPath, cohort,
  settledNativeDiagnostic = false, slotPorts, slotContainment, beforeHeavyWork, onExecution }) {
  if ((slotPorts !== undefined && mode !== 'run') ||
      (slotContainment !== undefined && !['inspect', 'run'].includes(mode))) {
    throw new Error('Slot ports and containment require full gate mode.');
  }
  if (typeof settledNativeDiagnostic !== 'boolean' ||
      settledNativeDiagnostic && (mode !== 'diagnostic-native-closeout-v2' || typeof registerConsumer !== 'function')) {
    throw new Error('Invalid settled native diagnostic option.');
  }
  const adminMode = ['admin-release-reservation-v1', 'admin-project-closeout-v1'].includes(mode);
  const projectCloseoutV2Mode = mode === 'admin-project-closeout-v2';
  const diagnosticMode = ['diagnostic-native-closeout-v2', 'diagnostic-native-cohort-v1', 'diagnostic-native-companions-v1'].includes(mode);
  if (!['inspect', 'run', 'delivery-preflight', 'delivery-ready'].includes(mode) && !adminMode && !projectCloseoutV2Mode && !diagnosticMode) {
    throw new Error('Invalid snapshot runner mode.');
  }
  if (!adminMode && !projectCloseoutV2Mode && (adminBinding !== undefined || adminBindingPath !== undefined)) {
    throw new Error('Administrative binding requires an explicit fixed mode.');
  }
  if (mode === 'delivery-ready' && cohort !== undefined && !['native', 'browser'].includes(cohort)) {
    throw new Error('Invalid delivery-ready cohort.');
  }
  if (mode !== 'delivery-ready' && cohort !== undefined) throw new Error('Cohort selection requires delivery-ready mode.');
  const expectedBindingPath = path.join(path.dirname(cwd), projectCloseoutV2Mode
    ? 'project-closeout-v2-binding.json' : 'admin-profile-binding.json');
  if ((adminMode || projectCloseoutV2Mode) && (!adminBinding || adminBindingPath !== expectedBindingPath)) {
    throw new Error('Missing fixed administrative snapshot binding.');
  }
  const env = snapshotEnvironment(candidate, origin, cwd, slotPorts);
  // This control value is coordinator-owned, never inherited from user environment.
  delete env.EX02_PYTHON_SNAPSHOT;
  delete env.EX02_ADMIN_PROFILE_BINDING;
  delete env.EX02_PROJECT_CLOSEOUT_V2_BINDING;
  if (mode !== 'inspect') {
    const bindingPath = path.join(path.dirname(cwd), 'python-source.json');
    const binding = JSON.parse(fs.readFileSync(bindingPath, 'utf8'));
    const source = sourceIdentity(cwd);
    if (binding.version !== 1 || binding.root !== cwd || binding.origin !== origin || binding.tree !== candidate.candidateTree ||
        source.candidateTree !== candidate.candidateTree || source.sourceDigest !== candidate.sourceDigest) throw new Error('Python snapshot source binding differs.');
    env.EX02_PYTHON_SNAPSHOT = bindingPath;
  }
  if (adminMode) {
    const { readAdminProfileBinding } = require('./admin-profile');
    const binding = readAdminProfileBinding({ cwd, mode, file: adminBindingPath, candidate });
    if (!require('util').isDeepStrictEqual(binding, adminBinding)) throw new Error('Administrative binding changed before snapshot execution.');
    env.EX02_ADMIN_PROFILE_BINDING = adminBindingPath;
  }
  if (projectCloseoutV2Mode) {
    const { readProjectCloseoutBinding } = require('../delivery/project-closeout-profile');
    const binding = readProjectCloseoutBinding({ cwd, mode, file: adminBindingPath, candidate });
    if (!require('util').isDeepStrictEqual(binding, adminBinding)) throw new Error('Project closeout v2 binding changed before snapshot execution.');
    env.EX02_PROJECT_CLOSEOUT_V2_BINDING = adminBindingPath;
  }
  if (mode === 'delivery-ready') {
    const bindingFile = path.join(cwd, '.local-ci-tmp/delivery-ready-binding.json');
    fs.mkdirSync(path.dirname(bindingFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(bindingFile, JSON.stringify({ version: 1, root: cwd, origin,
      candidateTree: candidate.candidateTree, comparisonBase: candidate.comparisonBase,
      ...(cohort ? { cohort } : {}) }), { flag: 'wx', mode: 0o600 });
  }
  const node = candidate.execution.node;
  fs.accessSync(node, fs.constants.X_OK);
  if (node.split(path.sep).includes('node_modules')) throw new Error('Unsafe Node executable.');
  if (signal.aborted) throw new Error('Snapshot run interrupted.');
  if (settledNativeDiagnostic) {
    return require('./native-diagnostic-delegate-transport').runNativeDelegate({
      cwd, candidate, env, signal, registerConsumer
    });
  }
  const launch = () => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Snapshot run interrupted.'));
    const options = {
      cwd, env, detached: true, stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe']
    };
    if (slotContainment) assertVerifiedRunner(cwd);
    const child = spawn(node, [path.join(cwd, 'scripts/local-ci/snapshot-runner.js'), mode], options);
    let output = '', failure = null, release, consumerRelease, closed = false, exited = false, settled = false;
    let expectedStart, admitted = false, premature = false, forced = false, timingLower;
    let teardown, fallback, finishing = false, exitCode, exitSignal, placementUncertain = false;
    const beginTeardown = aborted => {
      if (!slotContainment || teardown) return;
      // Resolve to an error value so an early settlement failure cannot become an
      // unhandled rejection while inherited pipes keep the close event pending.
      teardown = settleSlotContainment(slotContainment, aborted).then(() => null, error => error);
      fallback = setTimeout(() => {
        child.stdio[3].destroy();
        child.stdio[4].destroy();
        finish(exitCode, exitSignal, true);
      }, 4500);
    };
    const retainFailure = error => { failure ||= error instanceof Error ? error : new Error('Snapshot run interrupted or invalid output.'); };
    const signalOwnedGroup = () => {
      try {
        const found = identity(child.pid);
        if (expectedStart && found.start !== expectedStart) throw new Error('Snapshot process identity changed.');
      } catch (error) {
        if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
      }
      try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    const stop = error => {
      if (settled) return;
      retainFailure(error);
      beginTeardown(signal.aborted);
      try { signalOwnedGroup(); } catch (cleanupError) { retainFailure(cleanupError); failure.cleanupUnknown = true; }
    };
    const abort = () => stop();
    signal.addEventListener('abort', abort, { once: true });
    child.stdio[3].on('data', data => {
      if (!admitted) premature = true;
      if (output.length + data.length > 1024 * 1024) stop();
      else output += data.toString('utf8');
    });
    child.stdio[3].on('error', stop);
    child.on('error', error => { retainFailure(new Error('Snapshot runner could not start.', { cause: error })); beginTeardown(true); });
    child.once('exit', (code, closeSignal) => {
      exited = true;
      exitCode = code; exitSignal = closeSignal;
      beginTeardown(signal.aborted);
    });
    const supervision = currentSupervision();
    const admission = Promise.resolve().then(async () => {
      expectedStart = identity(child.pid).start;
      if (registerConsumer) consumerRelease = await registerConsumer({ pid: child.pid });
      if (supervision) release = await supervision.registerGroup(child.pid);
      if (closed || exited || signal.aborted || supervision?.signal.aborted) return stop();
      if (slotContainment) {
        placementUncertain = true;
        placeInSlot(slotContainment, child.pid, expectedStart);
        await waitForSlotPlacement(slotContainment, child.pid, expectedStart);
        placementUncertain = false;
      }
      if (closed || exited || signal.aborted || supervision?.signal.aborted) return stop();
      if (slotContainment && mode === 'run') timingLower = monotonicMs();
      child.stdio[4].once('finish', () => { admitted = true; });
      child.stdio[4].end(slotContainment && mode === 'run' ? 'admitted ae05\n' : 'admitted\n');
    }).catch(error => stop(error));
    const finish = (code, closeSignal, timedOut = false) => {
      if (finishing) return;
      finishing = true;
      closed = true;
      let cleanupConfirmed = false;
      const finalize = async () => {
        await admission;
        if (slotContainment) {
          beginTeardown(signal.aborted);
          const teardownError = await teardown;
          if (timedOut || teardownError) throw teardownError || new Error('Snapshot pipes did not close.');
          assertSlotEmpty(slotContainment);
        }
        if (groupAlive(child.pid)) {
          forced = true;
          retainFailure(new Error('Snapshot consumer group outlived its runner.'));
          signalOwnedGroup();
          const deadline = Date.now() + POLICY.killMs;
          while (groupAlive(child.pid) && Date.now() < deadline) {
            await new Promise(done => setTimeout(done, POLICY.pollMs));
          }
          if (groupAlive(child.pid)) throw new Error('Snapshot group cleanup unconfirmed.');
        }
        if (placementUncertain) throw new Error('Snapshot slot placement unconfirmed.');
        // Registration is released only after positive group termination, and
        // persistence/transport failures settle the promise as uncertain cleanup.
        if (mode === 'diagnostic-native-closeout-v2' && code === 1 && closeSignal === null) {
          await consumerRelease?.();
          await release?.();
        } else {
          consumerRelease?.();
          release?.();
        }
        cleanupConfirmed = true;
        if (failure || code !== 0 || signal.aborted) {
          const error = failure || new Error('Snapshot runner failed.');
          if (!failure && code === 1 && closeSignal === null && !signal.aborted && !supervision?.signal.aborted &&
              mode === 'diagnostic-native-closeout-v2' && admitted && !premature && !forced &&
              typeof consumerRelease === 'function' && Buffer.byteLength(output) <= 512) {
            try {
              const { FRAME } = require('./native-diagnostic-terminal');
              if (output === JSON.stringify(FRAME)) error.nativeDiagnosticObservation = { ...FRAME };
            } catch (_) { /* Failed transport never changes the primary verdict. */ }
          }
          throw error;
        }
        const result = JSON.parse(output);
        if (slotContainment && mode === 'run') {
          const timing = validateExecutionTiming(result.executionTiming, timingLower, monotonicMs());
          onExecution?.('native-start', timing.startAt);
          onExecution?.('native-execution-end', timing.executionEndAt);
        }
        if (diagnosticMode) {
          const { validateNativeDiagnosticResult } = require('./native-qualification-profile');
          validateNativeDiagnosticResult(result, mode);
          return result;
        }
        if (!Array.isArray(result.commands) || !result.commands.length || result.commands.some(id => typeof id !== 'string') ||
            new Set(result.commands).size !== result.commands.length) throw new Error('Invalid snapshot command manifest.');
        return result;
      };
      finalize().then(result => {
        clearTimeout(fallback); settled = true; signal.removeEventListener('abort', abort); resolve(result);
      }, error => {
        // Retain ownership if release/group observation failed. Never lose the
        // original admission error, but expose cleanup uncertainty independently.
        error.cleanupUnknown = !cleanupConfirmed;
        clearTimeout(fallback); settled = true; signal.removeEventListener('abort', abort);
        reject(error);
      });
    };
    child.on('close', (code, closeSignal) => finish(code, closeSignal));
    child.stdio[4].on('error', stop);
    if (signal.aborted) stop();
  });
  return beforeHeavyWork && ['inspect', 'run'].includes(mode)
    ? Promise.resolve().then(() => beforeHeavyWork(mode)).then(launch)
    : launch();
}

module.exports = { runSnapshotProcess, snapshotEnvironment };
