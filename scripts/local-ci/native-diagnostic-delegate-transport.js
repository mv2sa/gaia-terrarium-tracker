'use strict';

// Private diagnostic transport: neither a receipt nor an authorization.
const fs = require('fs');
const path = require('path');
const { randomBytes } = require('crypto');
const { spawn } = require('child_process');
const { currentSupervision, groupAlive, identity, POLICY } = require('./delivery-supervision');

// This association is private transport evidence, not lease or source authority.
const failureProofs = new WeakMap();
const nativeDelegateFailureProof = error => failureProofs.get(error) || null;
const passProofs = new WeakMap();
const nativeDelegatePassProof = result => passProofs.get(result) || null;

function privatePython(execution) {
  const node = execution.node;
  const root = path.resolve(node, '../../..');
  if (node !== path.join(root, 'node/bin/node') || execution.launcherDir !== path.join(root, 'launchers')) {
    throw new Error('Invalid private toolset layout.');
  }
  for (const directory of [root, path.join(root, 'venv'), path.join(root, 'venv/bin')]) {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
        (stat.mode & 0o022) || fs.realpathSync(directory) !== directory ||
        directory === root && (stat.mode & 0o077)) throw new Error('Unsafe private toolset.');
  }
  const python = path.join(root, 'venv/bin/python');
  const stat = fs.lstatSync(python);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o022) ||
      fs.realpathSync(python) !== python) throw new Error('Unsafe private Python.');
  fs.accessSync(python, fs.constants.X_OK);
  return python;
}

function helperPath(cwd) {
  const file = path.join(cwd, 'scripts/local-ci/native-diagnostic-delegate.py');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
      (stat.mode & 0o022) || fs.realpathSync(file) !== file) throw new Error('Unsafe diagnostic delegate.');
  return file;
}

function canonicalLine(line, nonce, kind) {
  let value;
  try { value = JSON.parse(line); } catch (_) { throw new Error('Invalid delegate status.'); }
  if (!value || value.version !== 1 || value.kind !== kind || value.nonce !== nonce ||
      !Number.isSafeInteger(value.runnerPid) || value.runnerPid < 2 ||
      !/^(?:0|[1-9][0-9]{0,19})$/.test(value.startTicks || '') || value.startTicks === '0' ||
      value.runnerPgid !== value.runnerPid) throw new Error('Invalid delegate status.');
  const canonical = { version: 1, kind, nonce, runnerPid: value.runnerPid,
    startTicks: value.startTicks, runnerPgid: value.runnerPgid };
  if (kind === 'runner-drained') {
    if (![0, 1].includes(value.exitCode) || value.signal !== null ||
        !Number.isSafeInteger(value.adoptedCount) || value.adoptedCount < 0 || value.adoptedCount > 256 ||
        value.terminal !== 'echild') throw new Error('Invalid delegate seal.');
    Object.assign(canonical, { exitCode: value.exitCode, signal: null,
      adoptedCount: value.adoptedCount, terminal: 'echild' });
  }
  if (JSON.stringify(canonical) !== line) throw new Error('Noncanonical delegate status.');
  return canonical;
}

function runNativeDelegate({ cwd, candidate, env, signal, registerConsumer }) {
  const python = privatePython(candidate.execution), helper = helperPath(cwd);
  const nonce = randomBytes(16).toString('hex');
  const supervision = currentSupervision();
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', '-S', '-B', helper, '--closeout-v2', candidate.execution.node, nonce], {
      cwd, env, detached: true, stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe', 'pipe']
    });
    let delegateStart, runner, seal, release, consumerRelease, admitted = false, closed = false;
    let output = '', status = '', pending = '', eof = false, outputEof = false, premature = false, forced = false, failure = null;
    let settlementConfirmed = false;
    let settled = false, watchdog, runnerStopAttempted = false;
    let admission = Promise.resolve();
    const fail = error => { failure ||= error instanceof Error ? error : new Error('Native delegate transport failed.'); };
    const abort = () => stop(new Error('Snapshot run interrupted.'));
    function finish(value, error) {
      if (settled) return;
      settled = true;
      if (watchdog) clearTimeout(watchdog);
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(value);
    }
    function refuse() {
      const refusal = new Error('Native delegate settlement unavailable.');
      refusal.cleanupUnknown = true;
      finish(undefined, refusal);
    }
    function stop(error) {
      if (settled) return;
      fail(error);
      if (!watchdog) watchdog = setTimeout(() => {
        if (!closed && delegateStart) {
          try {
            const found = identity(child.pid);
            if (found.start === delegateStart && found.parent === process.pid && found.group === child.pid &&
                !['Z', 'X'].includes(found.state)) process.kill(-child.pid, 'SIGKILL');
          } catch (_) { /* No signal without the exact live delegate incarnation. */ }
        }
        refuse();
        for (const fd of [3, 4, 5]) child.stdio[fd].destroy();
      }, POLICY.killMs);
      child.stdio[4].destroy();
      if (!runner || runnerStopAttempted || closed) return;
      runnerStopAttempted = true;
      forced = true;
      try {
        const delegate = identity(child.pid), found = identity(runner.runnerPid);
        if (delegate.start !== delegateStart || delegate.parent !== process.pid || delegate.group !== child.pid) return;
        if (found.parent !== child.pid || found.group !== runner.runnerPid || found.start !== runner.startTicks ||
            ['Z', 'X'].includes(found.state)) return;
        process.kill(-runner.runnerPid, 'SIGKILL');
      } catch (_) { /* Unknown ownership remains uncertain; never guess a group. */ }
    }
    signal.addEventListener('abort', abort, { once: true });
    child.on('spawn', () => {
      if (settled || failure) return;
      try {
        const found = identity(child.pid);
        if (found.parent !== process.pid || found.group !== child.pid || ['Z', 'X'].includes(found.state)) {
          throw new Error('Invalid delegate identity.');
        }
        delegateStart = found.start;
      } catch (error) { stop(error); }
    });
    const liveRunner = frame => {
      const delegate = identity(child.pid), found = identity(frame.runnerPid);
      if (!delegateStart || delegate.start !== delegateStart || delegate.parent !== process.pid ||
          delegate.group !== child.pid || ['Z', 'X'].includes(delegate.state) ||
          found.parent !== child.pid || found.group !== frame.runnerPid || found.start !== frame.startTicks ||
          ['Z', 'X'].includes(found.state)) throw new Error('Invalid delegate runner identity.');
    };
    function started(line) {
      const frame = canonicalLine(line, nonce, 'runner-started');
      liveRunner(frame);
      runner = frame;
      admission = Promise.resolve().then(async () => {
        if (settled || closed || failure || signal.aborted || supervision?.signal.aborted) throw new Error('Delegate admission refused.');
        consumerRelease = await registerConsumer({ pid: frame.runnerPid });
        if (settled || closed || failure || signal.aborted || supervision?.signal.aborted) throw new Error('Delegate admission refused.');
        if (typeof consumerRelease !== 'function') throw new Error('Missing consumer registration.');
        if (supervision) {
          release = await supervision.registerGroup(frame.runnerPid);
          if (settled || closed || failure || signal.aborted || supervision.signal.aborted) throw new Error('Delegate admission refused.');
          if (typeof release !== 'function') throw new Error('Missing supervision registration.');
        }
        if (closed || failure || signal.aborted || supervision?.signal.aborted) throw new Error('Delegate admission refused.');
        liveRunner(frame);
        child.stdio[4].once('finish', () => { if (!settled && !failure && !closed) admitted = true; });
        child.stdio[4].end('admitted\n');
      }).catch(stop);
    }
    child.stdio[3].on('data', data => {
      if (settled || failure) return;
      if (outputEof) return stop(new Error('Delegate output after EOF.'));
      if (!admitted) premature = true;
      if (Buffer.byteLength(output) + data.length > 1024 * 1024) return stop(new Error('Delegate output limit.'));
      output += data.toString('utf8');
    });
    child.stdio[3].on('end', () => { if (!settled) outputEof = true; });
    child.stdio[3].on('error', stop);
    child.stdio[4].on('error', stop);
    child.stdio[5].on('data', data => {
      if (settled || failure) return;
      status += data.toString('latin1');
      if (status.length > 4096 || /[^\x0a\x20-\x7e]/.test(status)) return stop(new Error('Invalid delegate status.'));
      pending += data.toString('latin1');
      try {
        let index;
        while ((index = pending.indexOf('\n')) !== -1) {
          const line = pending.slice(0, index);
          pending = pending.slice(index + 1);
          if (!runner) started(line);
          else if (!seal && admitted) {
            seal = canonicalLine(line, nonce, 'runner-drained');
            if (seal.runnerPid !== runner.runnerPid || seal.startTicks !== runner.startTicks ||
                seal.runnerPgid !== runner.runnerPgid) throw new Error('Mismatched delegate seal.');
          } else throw new Error('Unexpected delegate status.');
        }
      } catch (error) { stop(error); }
    });
    child.stdio[5].on('end', () => { if (!settled) eof = true; });
    child.stdio[5].on('error', stop);
    child.on('error', error => stop(error));
    child.on('close', (code, closeSignal) => {
      if (settled || closed) return;
      closed = true;
      if (!admitted) stop(new Error('Delegate closed before admission.'));
      const terminalFor = path => Object.freeze({
        path, runnerExit: seal.exitCode, runnerSignal: seal.signal,
        transport: 'frame-and-eof', delegateExit: code, delegateSignal: closeSignal,
        delegateTransport: 'bound-frame-and-eof', admissionAck: true, actualRunnerRegistered: true,
        allEnrolledReleased: true, allDescendantsSettled: true, unexpectedForce: false,
        interrupted: false, aborted: false, releaseTerminated: false,
        runnerPid: runner.runnerPid, runnerStart: runner.startTicks, runnerPgid: runner.runnerPgid,
        delegatePid: child.pid, delegateStart, nonce
      });
      const finalize = async () => {
        await admission;
        if (settled || failure || code !== 0 || closeSignal !== null ||
            typeof delegateStart !== 'string' || !/^[1-9][0-9]{0,19}$/.test(delegateStart) || !runner || !seal ||
            !Number.isSafeInteger(child.pid) || child.pid < 2 || child.pid === runner.runnerPid ||
            !eof || !outputEof || pending || !admitted || premature || forced || signal.aborted ||
            supervision?.signal.aborted || typeof consumerRelease !== 'function') {
          throw failure || new Error('Native delegate settlement unavailable.');
        }
        if (groupAlive(runner.runnerPid)) throw new Error('Native runner group remains.');
        let result;
        if (seal.exitCode === 1) {
          const { FRAME } = require('./native-diagnostic-terminal');
          if (output !== JSON.stringify(FRAME)) throw new Error('Invalid native diagnostic frame.');
          result = Object.freeze({ ...FRAME });
        } else {
          result = JSON.parse(output);
          require('./native-qualification-profile').validateNativeDiagnosticResult(result, 'diagnostic-native-closeout-v2');
        }
        await consumerRelease();
        if (settled || failure || forced || signal.aborted || supervision?.signal.aborted) throw new Error('Native delegate interrupted.');
        if (release) await release();
        if (settled || failure || forced || signal.aborted || supervision?.signal.aborted) throw failure || new Error('Native delegate interrupted.');
        settlementConfirmed = true;
        if (seal.exitCode === 1) {
          const error = new Error('Snapshot runner failed.');
          error.nativeDiagnosticObservation = result;
          error.nativeDelegateSettlement = 'delegate-echild';
          error.cleanupUnknown = false;
          const terminal = terminalFor('delegate-normal-failed');
          failureProofs.set(error, Object.freeze({ nativeDiagnosticObservation: result,
            nativeDelegateSettlement: 'delegate-echild', terminal }));
          throw error;
        }
        return result;
      };
      finalize().then(value => {
        if (!settled && settlementConfirmed && !failure && !forced && !signal.aborted &&
            !supervision?.signal.aborted && output === JSON.stringify(value)) {
          passProofs.set(value, Object.freeze({ nativeDelegateSettlement: 'delegate-echild',
            terminal: terminalFor('delegate-normal-pass') }));
        }
        finish(value);
      }, error => {
        if (settlementConfirmed) finish(undefined, error);
        else refuse();
      });
    });
    if (signal.aborted) abort();
  });
}

module.exports = { runNativeDelegate, nativeDelegateFailureProof, nativeDelegatePassProof };
