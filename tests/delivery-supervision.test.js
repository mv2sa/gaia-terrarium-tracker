'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { EventEmitter, once } = require('events');
const { fork, spawn, execFileSync } = require('child_process');
const { createSupervision, bridgeEnvironment, identity, POLICY,
  isConfirmedTerminationObservation, validateControlParent, consumeProcStatReadWitness } = require('../scripts/local-ci/delivery-supervision');
const { operation } = require('../scripts/delivery/cli-process');
const { waitForChildMessage, waitForChildClose, waitForReadableEnd, waitForJsonFile } = require('./helpers/delivery-waits');
const { FIELD, ordinaryProcStat, serializeProcStat, terminalFields, terminalProcStat } = require('./helpers/native-proc-stat-fixture');
const modulePath = name => JSON.stringify(path.resolve(__dirname, '../scripts', name));
function running(pid) {
  try { return !['Z', 'X'].includes(identity(pid).state); } catch (_) { return false; }
}

describe('cleanup capability and real Git hook detached group ownership', () => {
  let root, supervision, child;
  afterEach(async () => {
    if (supervision) { await supervision.terminate(); await supervision.close(); }
    if (child) { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { /* Reaped. */ } }
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = supervision = child = undefined;
    jest.restoreAllMocks();
  });
  it.each(['cancel', 'deadline', 'disconnect'])('kills native descendants and the nested detached snapshot through real pre-push: %s', async kind => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-spike-'));
    const repo = path.join(root, 'repo'), remote = path.join(root, 'remote'), snapshot = path.join(root, 'snapshot');
    fs.mkdirSync(repo); fs.mkdirSync(path.join(snapshot, 'scripts/local-ci'), { recursive: true });
    const git = (cwd, args) => execFileSync('/usr/bin/git', args, { cwd, env: { PATH: '/usr/bin:/bin', HOME: root }, stdio: 'pipe' }).toString().trim();
    git(repo, ['init', '-b', 'master']); git(root, ['init', '--bare', remote]);
    fs.chmodSync(repo, 0o700);
    fs.chmodSync(path.join(repo, '.git'), 0o700);
    fs.writeFileSync(path.join(repo, 'tracked'), 'fixture'); git(repo, ['add', '.']);
    git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture']);
    git(repo, ['update-ref', 'refs/remotes/origin/master', 'HEAD']);
    const tree = git(repo, ['rev-parse', 'HEAD^{tree}']);
    const pidFile = path.join(root, 'pids.json');
    const hookStoppedFile = path.join(root, 'hook-stopped.json');
    fs.writeFileSync(path.join(snapshot, 'scripts/local-ci/snapshot-runner.js'), `
      const fs = require('fs'), { spawn } = require('child_process');
      const input = fs.createReadStream(null, { fd: 4 }); let ack = '';
      input.on('data', data => ack += data);
      input.on('end', () => {
        if (ack !== 'admitted\\n') return process.exit(1);
        const grandchild = spawn('/bin/sleep', ['300'], { stdio: 'ignore' });
        fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, grandchild.pid]));
        setInterval(() => {}, 1000);
      });
    `);
    const hookScript = path.join(root, 'hook.js');
    fs.writeFileSync(hookScript, `
      const { connectSupervision, bridgeFromEnvironment } = require(${modulePath('local-ci/delivery-supervision.js')});
      const { runPrePush } = require(${modulePath('local-ci/pre-push.js')});
      const { runSnapshotProcess } = require(${modulePath('local-ci/snapshot-process.js')});
      const controller = new AbortController();
      let snapshotCleanupKnown = false;
      process.on('SIGTERM', () => controller.abort());
      (async () => {
        const supervision = await connectSupervision(bridgeFromEnvironment(), { signal: controller.signal });
        try { await runPrePush({ supervision,
          captureCandidateImpl: async () => ({ candidateTree: ${JSON.stringify(tree)}, fingerprint: 'fixture' }),
          contextChecksImpl: async () => ({ ok: true }),
          ensureFullGateImpl: async ({ signal }) => {
            try {
              const result = await runSnapshotProcess({ cwd: ${JSON.stringify(snapshot)},
                origin: ${JSON.stringify(repo)}, mode: 'inspect', signal,
                candidate: { execution: { node: ${JSON.stringify(process.execPath)}, browserRoot: ${JSON.stringify(root)} },
                  environment: { PATH: '/usr/bin:/bin' } } });
              snapshotCleanupKnown = true;
              return result;
            } catch (error) {
              snapshotCleanupKnown = error?.cleanupUnknown === false;
              throw error;
            }
          }
        }); } finally { supervision.close(); }
      })().catch(() => { process.exitCode = 1; }).finally(() => {
        require('fs').writeFileSync(${JSON.stringify(hookStoppedFile)}, JSON.stringify({snapshotClosed:snapshotCleanupKnown}));
      });
    `);
    fs.writeFileSync(path.join(repo, '.git/hooks/pre-push'), `#!/bin/sh\nexec '${process.execPath}' '${hookScript}'\n`, { mode: 0o700 });
    const worker = path.join(root, 'worker.js');
    fs.writeFileSync(worker, `
      const { installWorker } = require(${modulePath('delivery/cli-worker.js')});
      const { createSourceCommand } = require(${modulePath('delivery/source-command.js')});
      installWorker(process, { createSourceDelivery: deps => ({ push: async () => {
        await createSourceCommand(deps).git(['push', ${JSON.stringify(remote)}, 'HEAD:refs/heads/supervision-test']);
        return { ok: true };
      } }) });
    `);
    let pending, closed;
    const observations = [];
    const onObservation = value => { observations.push(value); };
    const controller = new AbortController();
    if (kind === 'disconnect') {
      supervision = await createSupervision({ rootPid: () => child?.pid, termMs: 100, killMs: 1000,
        requestId: 'a'.repeat(32), onObservation });
      // Deliberate IPC loss can lose Node's child-close notification. Observe
      // native exit and the owned pipe drain, then independently check PIDs and
      // registered groups; never substitute a settling sleep for evidence.
      child = fork(worker, [], { cwd: repo, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], execArgv: [],
        env: { PATH: '/usr/bin:/bin', HOME: root } });
      child.stderr.resume();
      closed = Promise.all([
        waitForReadableEnd(child.stdout, { message: 'Root output-drain deadline.' }),
        once(child, 'exit', { signal: AbortSignal.timeout(POLICY.startupMs) })
      ]);
      void closed.catch(() => {});
      child.send({ version: 1, requestId: 'a'.repeat(32), type: 'start', action: 'source', method: 'push', options: { cwd: repo }, control: supervision.control });
    } else {
      pending = operation('source', { cwd: repo, signal: controller.signal }, 'push', {
        runtimeMs: 3000, onObservation,
        fork: (_module, args, options) => {
          child = fork(worker, args, options);
          closed = waitForChildClose(child);
          return child;
        },
        createSupervision: async options => {
          supervision = await createSupervision({ ...options, termMs: 100, killMs: 1000 });
          return supervision;
        }
      });
    }
    const pids = await waitForJsonFile(pidFile);
    expect(identity(pids[0]).group).toBe(pids[0]);
    expect(identity(pids[1]).group).toBe(pids[0]);
    const registration = observations.find(value => value.type === 'registered' && value.groups.some(group => group.pid === pids[0]));
    expect(registration).toBeDefined(); // Native stage start followed persistence and admission ACK.
    expect(isConfirmedTerminationObservation(registration)).toBe(false);
    let stoppedBeforeFinalSweep, outcome;
    if (kind === 'disconnect') {
      const hookStopped = waitForJsonFile(hookStoppedFile, { message: 'Hook snapshot-close marker deadline.' });
      child.disconnect();
      const hookMarker = await hookStopped;
      expect(hookMarker.snapshotClosed).toBe(true);
      await closed;
      stoppedBeforeFinalSweep = [child.pid, ...pids].every(pid => !running(pid));
      outcome = { ok: false, ...await supervision.terminate() };
    } else {
      if (kind === 'cancel') controller.abort();
      outcome = await pending;
      stoppedBeforeFinalSweep = [child.pid, ...pids].every(pid => !running(pid));
      supervision = undefined; // operation owns socket teardown after drained close.
    }
    expect(outcome).toEqual({ ok: false, cleanup: 'confirmed' });
    expect(stoppedBeforeFinalSweep).toBe(true);
    const terminal = observations[observations.length - 1];
    expect(isConfirmedTerminationObservation(terminal)).toBe(true);
    expect(terminal).toMatchObject({ requestId: registration.requestId, status: 'terminal-confirmed', registrationSealed: true,
      owner: { pid: child.pid, pgid: child.pid, start: expect.stringMatching(/^\d+$/), bootId: expect.any(String) } });
    expect(terminal.groups).toContainEqual(expect.objectContaining({ pid: pids[0], pgid: pids[0] }));
    expect(terminal.groups.length).toBeLessThanOrEqual(POLICY.groups);
    expect(Object.isFrozen(terminal)).toBe(true);
    expect(Object.isFrozen(terminal.groups)).toBe(true);
    expect(terminal.groups.every(Object.isFrozen)).toBe(true);
    expect(() => { terminal.groups[0].pid = 1; }).toThrow();
    expect(isConfirmedTerminationObservation(JSON.parse(JSON.stringify(terminal)))).toBe(false);
    expect(isConfirmedTerminationObservation({ status: 'terminal-confirmed', registrationSealed: true })).toBe(false);
    await closed;
    expect(pids.every(pid => !running(pid))).toBe(true);
    expect(git(remote, ['for-each-ref'])).toBe('');
  }, 20000);
  it('refuses startup before snapshot stage code runs once admission is cancelled', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-refusal-'));
    supervision = await createSupervision({ rootPid: () => undefined, termMs: 1, killMs: 1 });
    await supervision.terminate();
    expect(supervision.observation()).toMatchObject({ status: 'unknown', owner: null, groups: [] });
    expect(isConfirmedTerminationObservation(supervision.observation())).toBe(false);
    const marker = path.join(root, 'started');
    const file = path.join(root, 'child.js');
    fs.writeFileSync(file, `const { connectSupervision } = require(${modulePath('local-ci/delivery-supervision.js')});
      connectSupervision(JSON.parse(process.argv[2])).then(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'started')).catch(() => { process.exitCode = 1; });`);
    child = fork(file, [JSON.stringify(supervision.control)], { detached: true, stdio: 'ignore', execArgv: [] });
    await waitForChildClose(child);
    expect(fs.existsSync(marker)).toBe(false);
  });
  it('retains cleanup uncertainty when termination cannot be confirmed', async () => {
    supervision = await createSupervision({ rootPid: () => 12345, signalGroupImpl: () => { throw new Error('Denied'); },
      groupAliveImpl: () => true, termMs: 1, killMs: 1 });
    expect(await supervision.terminate()).toEqual({ cleanup: 'unknown' });
    expect(isConfirmedTerminationObservation(supervision.observation())).toBe(false);
  });
  it('does not confuse a missing original owner with termination of its registered detached group', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-owner-exit-'));
    const worker = path.join(root, 'worker.js');
    fs.writeFileSync(worker, `
      const { connectSupervision } = require(${modulePath('local-ci/delivery-supervision.js')});
      const { spawn } = require('child_process');
      process.once('message', async control => {
        const client = await connectSupervision(control);
        const detached = spawn('/bin/sleep', ['300'], { detached: true, stdio: 'ignore' });
        await client.registerGroup(detached.pid);
        process.send({ pid: detached.pid }, () => process.exit(0));
      });
    `);
    supervision = await createSupervision({ rootPid: () => child?.pid, termMs: 100, killMs: 1000 });
    child = fork(worker, [], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] });
    const pidMessage = waitForChildMessage(child);
    const closed = waitForChildClose(child);
    child.send(supervision.control);
    const { pid } = await pidMessage;
    await closed;
    expect(running(child.pid)).toBe(false);
    expect(running(pid)).toBe(true);
    expect(supervision.observation().status).toBe('unknown');
    expect(isConfirmedTerminationObservation(supervision.observation())).toBe(false);
    expect(await supervision.terminate()).toEqual({ cleanup: 'confirmed' });
    expect(running(pid)).toBe(false);
    expect(isConfirmedTerminationObservation(supervision.observation())).toBe(true);
  });
  it('actual snapshot entrypoint refuses inspection before startup ACK, without loading candidate code', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-startup-'));
    fs.mkdirSync(path.join(root, 'scripts/local-ci'), { recursive: true });
    fs.copyFileSync(path.resolve(__dirname, '../scripts/local-ci/snapshot-runner.js'), path.join(root, 'scripts/local-ci/snapshot-runner.js'));
    const marker = path.join(root, 'inspected');
    fs.writeFileSync(path.join(root, 'scripts/local-ci/command-manifest.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'inspected');`);
    child = spawn(process.execPath, [path.join(root, 'scripts/local-ci/snapshot-runner.js'), 'inspect'], {
      cwd: root, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin' }
    });
    child.stdio[4].end('refused\n');
    expect((await waitForChildClose(child)).code).toBe(1);
    expect(fs.existsSync(marker)).toBe(false);
  });
  it('exports only closed cleanup capability fields', () => {
    expect(() => bridgeEnvironment({ socket: '/tmp/socket', token: 'a'.repeat(64), bypass: true })).toThrow();
  });
  it('runs validate across real JSON IPC with a null method and drains the fixed worker result', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-ipc-'));
    const worker = path.join(root, 'worker.js');
    fs.writeFileSync(worker, `require(${modulePath('delivery/cli-worker.js')}).installWorker(process, {
      ensureFullGate: async () => ({ success: true, runId: 'fixture-run' })
    });`);
    expect(await operation('validate', { cwd: root }, undefined, {
      fork: (_module, args, options) => { child = fork(worker, args, options); return child; }
    })).toMatchObject({ ok: true, runId: 'fixture-run' });
  });
  it('refuses admission before inspection when trusted observation persistence throws', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-observation-failure-'));
    const worker = path.join(root, 'worker.js'), marker = path.join(root, 'inspected'), observations = [];
    fs.writeFileSync(worker, `require(${modulePath('delivery/cli-worker.js')}).installWorker(process, {
      ensureFullGate: async () => { require('fs').writeFileSync(${JSON.stringify(marker)}, 'started'); return { success: true }; }
    });`);
    expect(await operation('validate', { cwd: root }, undefined, {
      onObservation: value => { observations.push(value); throw new Error('Storage unavailable.'); },
      fork: (_module, args, options) => { child = fork(worker, args, options); return child; }
    })).toMatchObject({ ok: false, cleanup: 'unknown' });
    expect(fs.existsSync(marker)).toBe(false);
    expect(isConfirmedTerminationObservation(observations[observations.length - 1])).toBe(false);
  });
  it('never brands injected process-liveness booleans as native termination proof', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-injected-proof-'));
    const worker = path.join(root, 'worker.js'), observations = [];
    fs.writeFileSync(worker, `require(${modulePath('delivery/cli-worker.js')}).installWorker(process, {
      ensureFullGate: async () => ({ success: true })
    });`);
    await operation('validate', { cwd: root }, undefined, {
      onObservation: value => { observations.push(value); return true; },
      createSupervision: options => createSupervision({ ...options, signalGroupImpl: () => {}, groupAliveImpl: () => false }),
      fork: (_module, args, options) => { child = fork(worker, args, options); return child; }
    });
    expect(observations[observations.length - 1].status).toBe('unknown');
    expect(isConfirmedTerminationObservation(observations[observations.length - 1])).toBe(false);
  });
  it('refuses descendant operation binding although its coordinator is admitted', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-descendant-bind-'));
    const descendant = path.join(root, 'descendant.js'), worker = path.join(root, 'worker.js');
    fs.writeFileSync(descendant, `
      const { connectSupervision } = require(${modulePath('local-ci/delivery-supervision')});
      (async () => {
        const client = await connectSupervision(JSON.parse(process.argv[2]));
        try { await client.bindOperation('a'.repeat(32)); process.exit(2); }
        catch (_) { client.close(); process.exit(0); }
      })().catch(() => process.exit(3));
    `);
    fs.writeFileSync(worker, `
      const { connectSupervision } = require(${modulePath('local-ci/delivery-supervision')});
      process.once('message', async control => {
        await connectSupervision(control);
        const child = require('child_process').spawn(process.execPath, [${JSON.stringify(descendant)}, JSON.stringify(control)], { stdio: 'ignore' });
        child.on('close', code => process.send({ code }));
      });
      setInterval(() => {}, 1000);
    `);
    const onBindOperation = jest.fn();
    supervision = await createSupervision({ rootPid: () => child?.pid, onBindOperation, termMs: 50, killMs: 1000 });
    child = fork(worker, [], { detached: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const result = waitForChildMessage(child);
    child.send(supervision.control);
    expect(await result).toEqual({ code: 0 });
    expect(onBindOperation).not.toHaveBeenCalled();
    expect((await supervision.terminate()).cleanup).toBe('unknown');
  }, 15000);
  it('caps group inventory at 32 including the actual worker and refuses group 33 before effect', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-group-cap-'));
    const worker = path.join(root, 'worker.js');
    const extraPids = [];
    fs.writeFileSync(worker, `
      const { connectSupervision } = require(${modulePath('local-ci/delivery-supervision')});
      process.once('message', async control => {
        const client = await connectSupervision(control);
        for (let i = 0; i < 32; i++) {
          const child = require('child_process').spawn('/bin/sleep', ['300'], { detached: true, stdio: 'ignore' });
          process.send({ pid: child.pid });
          try { await client.registerGroup(child.pid); }
          catch (_) { process.send({ refused: i + 1 }); break; }
        }
      });
      setInterval(() => {}, 1000);
    `);
    supervision = await createSupervision({ rootPid: () => child?.pid, termMs: 50, killMs: 1000 });
    child = fork(worker, [], { detached: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const result = waitForChildMessage(child, { accept: value => {
      if (value.pid) extraPids.push(value.pid);
      return Boolean(value.refused);
    } });
    child.send(supervision.control);
    try {
      expect((await result).refused).toBe(32);
      expect(POLICY.groups).toBe(32);
      expect(supervision.observation().groups).toHaveLength(32);
    } finally {
      for (const pid of extraPids) { try { process.kill(-pid, 'SIGKILL'); } catch (_) { /* Reaped. */ } }
    }
  }, 15000);
  it('retains unknown evidence if the boot identity changes despite native group cleanup', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-boot-proof-'));
    const worker = path.join(root, 'worker.js'), observations = [];
    fs.writeFileSync(worker, `require(${modulePath('delivery/cli-worker.js')}).installWorker(process, {
      ensureFullGate: async () => ({ success: true })
    });`);
    const originalRead = fs.readFileSync;
    let changed = false;
    jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
      if (changed && file === '/proc/sys/kernel/random/boot_id') return '00000000-0000-0000-0000-000000000000';
      return originalRead(file, ...args);
    });
    await operation('validate', { cwd: root }, undefined, {
      onObservation: value => { observations.push(value); if (value.type === 'registered') changed = true; },
      fork: (_module, args, options) => { child = fork(worker, args, options); return child; }
    });
    expect(observations[observations.length - 1].status).toBe('unknown');
    expect(isConfirmedTerminationObservation(observations[observations.length - 1])).toBe(false);
  });
  it('admits and cancels real registered groups under a long checkout-local TMPDIR using only short private controls', async () => {
    const scratch = path.join(process.cwd(), '.local-ci-tmp');
    fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
    root = fs.mkdtempSync(path.join(scratch, 'delivery-control-long-'));
    const longTmp = path.join(root, 'long-'.repeat(35), 'runtime-tmp');
    fs.mkdirSync(longTmp, { recursive: true, mode: 0o700 });
    expect(Buffer.byteLength(longTmp)).toBeGreaterThan(108);
    const worker = path.join(root, 'worker.js');
    fs.writeFileSync(worker, `
      const { connectSupervision } = require(${modulePath('local-ci/delivery-supervision.js')});
      process.once('message', async control => {
        const client = await connectSupervision(control);
        const detached = require('child_process').spawn('/bin/sleep', ['300'], { detached:true, stdio:'ignore' });
        await client.registerGroup(detached.pid);
        process.send({ pid:detached.pid, tmp:require('os').tmpdir() });
      });
      setInterval(() => {}, 1000);
    `);
    const priorTmp = process.env.TMPDIR;
    try {
      process.env.TMPDIR = longTmp;
      supervision = await createSupervision({ rootPid: () => child?.pid, termMs: 100, killMs: 1000 });
      const controlDir = path.dirname(supervision.control.socket);
      expect(path.dirname(controlDir)).toBe('/tmp');
      expect(Buffer.byteLength(supervision.control.socket)).toBeLessThan(104);
      expect(fs.lstatSync(controlDir).mode & 0o777).toBe(0o700);
      expect(fs.lstatSync(controlDir).uid).toBe(process.getuid());
      const socket = fs.lstatSync(supervision.control.socket);
      expect(socket.isSocket()).toBe(true);
      expect(socket.mode & 0o777).toBe(0o600);
      expect(socket.uid).toBe(process.getuid());
      child = fork(worker, [], { cwd: root, detached: true, execArgv: [],
        env: { PATH: '/usr/bin:/bin', TMPDIR: longTmp }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      const admitted = waitForChildMessage(child, { message: 'Fixture admission deadline.' });
      child.send(supervision.control);
      const { pid, tmp } = await admitted;
      expect(tmp).toBe(longTmp); // Runtime data was not redirected to the control parent.
      expect(running(pid)).toBe(true);
      expect(supervision.observation().groups).toContainEqual(expect.objectContaining({ pid, pgid: pid }));
      expect(await supervision.terminate()).toEqual({ cleanup: 'confirmed' });
      expect(running(pid)).toBe(false);
      expect(running(child.pid)).toBe(false);
      expect(isConfirmedTerminationObservation(supervision.observation())).toBe(true);
      await supervision.close();
      expect(fs.existsSync(controlDir)).toBe(false);
    } finally {
      if (priorTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = priorTmp;
    }
  });
  it.each(['owner', 'writable', 'symlink', 'alias', 'not-directory'])('refuses unsafe fixed platform control parent: %s', async attack => {
    const stat = { uid: 0, mode: 0o1777, isDirectory: () => true, isSymbolicLink: () => false };
    if (attack === 'owner') stat.uid = 12345;
    if (attack === 'writable') stat.mode = 0o0777;
    if (attack === 'symlink') stat.isSymbolicLink = () => true;
    if (attack === 'not-directory') stat.isDirectory = () => false;
    const fsImpl = { lstatSync: jest.fn(() => stat), realpathSync: jest.fn(() => attack === 'alias' ? '/other' : '/tmp') };
    const allocate = jest.spyOn(fs, 'mkdtempSync');
    expect(() => validateControlParent({ fsImpl })).toThrow('Unsafe supervision control parent');
    expect(fsImpl.lstatSync).toHaveBeenCalledWith('/tmp');
    expect(allocate).not.toHaveBeenCalled();
  });
  it.each([0o1777, 0o0755])('admits only the fixed root-owned sticky or non-writable platform parent: %s', mode => {
    const fsImpl = { lstatSync: () => ({ uid: 0, mode, isDirectory: () => true, isSymbolicLink: () => false }), realpathSync: () => '/tmp' };
    expect(validateControlParent({ fsImpl })).toBe('/tmp');
  });
  it('cleans event subscriptions and the deadline after an observed fixture message', async () => {
    jest.useFakeTimers();
    try {
      const child = new EventEmitter();
      const result = waitForChildMessage(child);
      child.emit('message', { admitted: true });
      expect(await result).toEqual({ admitted: true });
      expect(child.listenerCount('message')).toBe(0);
      expect(child.listenerCount('close')).toBe(0);
      expect(child.listenerCount('error')).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    } finally { jest.useRealTimers(); }
  });
  it('rejects deadline expiry instead of treating elapsed time as fixture progress, removing all listeners', async () => {
    jest.useFakeTimers();
    try {
      const child = new EventEmitter();
      const result = waitForChildMessage(child, { timeoutMs: 25 });
      const refusal = expect(result).rejects.toThrow('Fixture event deadline');
      jest.advanceTimersByTime(25);
      await refusal;
      expect(child.listenerCount('message')).toBe(0);
      expect(child.listenerCount('close')).toBe(0);
      expect(child.listenerCount('error')).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    } finally { jest.useRealTimers(); }
  });

  describe('private one-shot proc-stat read witnesses', () => {
    function inspectStat(pid, text) {
      const target = `/proc/${pid}/stat`, originalRead = fs.readFileSync.bind(fs), reads = [];
      const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
        if (file === target) { reads.push({ file, args }); return text; }
        return originalRead(file, ...args);
      });
      let value, error;
      try { value = identity(pid); } catch (caught) { error = caught; }
      return { value, error, reads, spy };
    }

    function terminalInput(pid, changes = {}) {
      const comm = changes.comm === undefined ? 'terminal (worker)' : changes.comm;
      const fields = changes.fields || terminalFields();
      return serializeProcStat({ pid, comm, fields, ...changes });
    }

    it('keeps ordinary identity keys, one read and group zero unchanged', () => {
      const pid = 78101, result = inspectStat(pid, ordinaryProcStat(pid, { parent: 0, group: 0, start: '77' }));
      expect(result.error).toBeUndefined();
      expect(result.value).toEqual({ pid, parent: 0, group: 0, start: '77', state: 'S' });
      expect(Object.keys(result.value).sort()).toEqual(['group', 'parent', 'pid', 'start', 'state']);
      expect(result.reads).toHaveLength(1);
      expect(result.reads[0].args).toEqual(['utf8']);
    });

    it('preserves the original terminal parse error while minting one exact witness from one read', () => {
      const pid = 78102, fields = terminalFields();
      fields[FIELD.flags] = '18446744073709551615';
      fields[FIELD.childUserTime] = '-9223372036854775808';
      const result = inspectStat(pid, terminalInput(pid, { comm: 'node (worker) (nested)', fields }));
      expect(result.value).toBeUndefined();
      expect(result.error).toBeInstanceOf(Error);
      expect(result.error.message).toBe('Unavailable process identity.');
      expect(result.reads).toHaveLength(1);
      expect(result.reads[0].args).toEqual(['utf8']);
      const properties = Reflect.ownKeys(result.error);
      expect(consumeProcStatReadWitness(result.error, pid)).toBe('terminal-teardown');
      expect(Reflect.ownKeys(result.error)).toEqual(properties);
      expect(consumeProcStatReadWitness(result.error, pid)).toBeNull();
    });

    it('accepts a printable comm at the exact 64-character boundary', () => {
      const pid = 78103, result = inspectStat(pid, terminalProcStat(pid, { comm: 'x'.repeat(64) }));
      expect(result.error?.message).toBe('Unavailable process identity.');
      expect(result.reads).toHaveLength(1);
      expect(consumeProcStatReadWitness(result.error, pid)).toBe('terminal-teardown');
    });

    const invalidTerminalSelectors = [
      { label: 'lowercase state', mutate: ({ fields }) => { fields[FIELD.state] = 'x'; } },
      { label: 'ordinary live state', mutate: ({ fields }) => { fields[FIELD.state] = 'S'; } },
      { label: 'parent default', mutate: ({ fields }) => { fields[FIELD.parent] = '1'; } },
      { label: 'process-group default', mutate: ({ fields }) => { fields[FIELD.group] = '-2'; } },
      { label: 'session default', mutate: ({ fields }) => { fields[FIELD.session] = '1'; } },
      { label: 'tty-number default', mutate: ({ fields }) => { fields[FIELD.tty] = '1'; } },
      { label: 'foreground-tty-group default', mutate: ({ fields }) => { fields[FIELD.foreground] = '-2'; } },
      { label: 'thread-count default', mutate: ({ fields }) => { fields[FIELD.threads] = '1'; } },
      { label: 'interval-timer default', mutate: ({ fields }) => { fields[FIELD.intervalTimer] = '1'; } },
      { label: 'RSS-limit default', mutate: ({ fields }) => { fields[FIELD.rssLimit] = '1'; } },
      { label: 'ignored-mask default', mutate: ({ fields }) => { fields[FIELD.ignored] = '1'; } },
      { label: 'caught-mask default', mutate: ({ fields }) => { fields[FIELD.caught] = '1'; } },
      { label: 'swap-field default', mutate: ({ fields }) => { fields[FIELD.swaps] = '1'; } },
      { label: 'child-swap-field default', mutate: ({ fields }) => { fields[FIELD.childSwaps] = '1'; } },
      { label: 'zero start time', mutate: ({ fields }) => { fields[FIELD.start] = '0'; } },
      { label: 'negative start time', mutate: ({ fields }) => { fields[FIELD.start] = '-1'; } },
      { label: 'noncanonical start time', mutate: ({ fields }) => { fields[FIELD.start] = '01'; } },
      { label: 'start-time overflow', mutate: ({ fields }) => { fields[FIELD.start] = '18446744073709551616'; } },
      { label: 'numeric plus sign', mutate: ({ fields }) => { fields[FIELD.parent] = '+0'; } },
      { label: 'numeric leading zero', mutate: ({ fields }) => { fields[FIELD.parent] = '00'; } },
      { label: 'numeric exponent', mutate: ({ fields }) => { fields[FIELD.flags] = '1e0'; } },
      { label: 'unsigned negative zero', mutate: ({ fields }) => { fields[FIELD.flags] = '-0'; } },
      { label: 'negative user time', mutate: ({ fields }) => { fields[FIELD.userTime] = '-1'; } },
      { label: 'negative system time', mutate: ({ fields }) => { fields[FIELD.systemTime] = '-1'; } },
      { label: 'negative RSS', mutate: ({ fields }) => { fields[FIELD.rss] = '-1'; } },
      { label: 'unsigned overflow', mutate: ({ fields }) => { fields[FIELD.flags] = '18446744073709551616'; } },
      { label: 'signed positive overflow', mutate: ({ fields }) => { fields[FIELD.childUserTime] = '9223372036854775808'; } },
      { label: 'signed negative overflow', mutate: ({ fields }) => { fields[FIELD.childUserTime] = '-9223372036854775809'; } },
      { label: 'child guest-time positive overflow', mutate: ({ fields }) => { fields[FIELD.childGuestTime] = '9223372036854775808'; } },
      { label: 'child guest-time negative overflow', mutate: ({ fields }) => { fields[FIELD.childGuestTime] = '-9223372036854775809'; } },
      { label: 'wrong requested PID', mutate: ({ pid, changes }) => { changes.prefix = `${pid + 1} (terminal (worker))`; } },
      { label: 'noncanonical PID frame', mutate: ({ pid, changes }) => { changes.prefix = `0${pid} (terminal (worker))`; } },
      { label: 'missing PID-open-parenthesis frame', mutate: ({ pid, changes }) => { changes.prefix = `${pid} terminal (worker))`; } },
      { label: 'extra space in PID frame', mutate: ({ pid, changes }) => { changes.prefix = `${pid}  (terminal (worker))`; } },
      { label: 'missing final separator', mutate: ({ changes }) => { changes.separator = ''; } },
      { label: 'noncanonical numeric spacing', mutate: ({ changes }) => { changes.fieldSeparator = '  '; } },
      { label: 'minus-zero process group remains ordinary', expectedSuccess: true, expectedGroup: -0, expectedStart: '12345',
        mutate: ({ fields }) => { fields[FIELD.group] = '-0'; } },
      { label: 'tab numeric spacing', mutate: ({ changes }) => { changes.fieldSeparator = '\t'; } },
      { label: 'short post-comm field count', mutate: ({ fields }) => { fields.pop(); } },
      { label: 'long post-comm field count', mutate: ({ fields }) => { fields.push('0'); } },
      { label: 'control character in comm', mutate: ({ changes }) => { changes.comm = 'terminal\x1fworker'; } },
      { label: 'DEL in comm', mutate: ({ changes }) => { changes.comm = 'terminal\x7fworker'; } },
      { label: 'non-ASCII comm', mutate: ({ changes }) => { changes.comm = 'terminal-é'; } },
      { label: 'comm longer than 64 characters', mutate: ({ changes }) => { changes.comm = 'x'.repeat(65); } },
      { label: 'missing final LF', mutate: ({ changes }) => { changes.lineEnding = ''; } },
      { label: 'multiple final LFs', mutate: ({ changes }) => { changes.lineEnding = '\n\n'; } },
      { label: 'trailing data', mutate: ({ changes }) => { changes.suffix = ' junk'; } },
      { label: 'classifier input above 4 KiB', mutate: ({ changes }) => { changes.suffix = ` ${'x'.repeat(4096)}`; } }
    ];

    it.each(invalidTerminalSelectors)('keeps the original identity behavior when the selector changes at $label',
    ({ mutate, expectedSuccess = false, expectedGroup, expectedStart }) => {
      const pid = 78200, fields = terminalFields(), changes = { pid, comm: 'terminal (worker)', fields };
      mutate({ pid, fields, changes });
      const result = inspectStat(pid, terminalInput(pid, changes));
      expect(result.value === undefined).toBe(!expectedSuccess);
      expect(result.error?.message).toBe(expectedSuccess ? undefined : 'Unavailable process identity.');
      expect(result.error ? consumeProcStatReadWitness(result.error, pid) : null).toBeNull();
      expect(result.value?.pid).toBe(expectedSuccess ? pid : undefined);
      expect(result.value?.parent).toBe(expectedSuccess ? 0 : undefined);
      expect(result.value?.group).toBe(expectedSuccess ? expectedGroup : undefined);
      expect(result.value?.start).toBe(expectedSuccess ? expectedStart : undefined);
      expect(result.value?.state).toBe(expectedSuccess ? 'X' : undefined);
      expect(Object.keys(result.value || {}).sort()).toEqual(expectedSuccess
        ? ['group', 'parent', 'pid', 'start', 'state'] : []);
      expect(result.reads).toHaveLength(1);
    });

    it.each([
      { label: 'maximum unsigned field', index: FIELD.flags, value: '18446744073709551615' },
      { label: 'maximum user time', index: FIELD.userTime, value: '18446744073709551615' },
      { label: 'maximum system time', index: FIELD.systemTime, value: '18446744073709551615' },
      { label: 'maximum RSS', index: FIELD.rss, value: '18446744073709551615' },
      { label: 'maximum signed field', index: FIELD.childUserTime, value: '9223372036854775807' },
      { label: 'minimum signed field', index: FIELD.childUserTime, value: '-9223372036854775808' },
      { label: 'maximum child guest time', index: FIELD.childGuestTime, value: '9223372036854775807' },
      { label: 'minimum child guest time', index: FIELD.childGuestTime, value: '-9223372036854775808' },
      { label: 'maximum start-time field', index: FIELD.start, value: '18446744073709551615' }
    ])('accepts the canonical 64-bit $label boundary', ({ index, value }) => {
      const pid = 78201, fields = terminalFields();
      fields[index] = value;
      const result = inspectStat(pid, terminalInput(pid, { fields }));
      expect(result.error?.message).toBe('Unavailable process identity.');
      expect(result.reads).toHaveLength(1);
      expect(consumeProcStatReadWitness(result.error, pid)).toBe('terminal-teardown');
    });

    it.each(['valid identity', 'invalid input', 'read failure'])('invalidates an abandoned terminal witness on the next %s identity call', mode => {
      const pid = 78202, stale = inspectStat(pid, terminalProcStat(pid));
      expect(stale.error.message).toBe('Unavailable process identity.');
      stale.spy.mockRestore();
      const nextPid = pid + 1;
      let nextValue, caught, expectedCaught, readCount = 0;
      if (mode === 'valid identity') {
        const next = inspectStat(nextPid, ordinaryProcStat(nextPid));
        nextValue = next.value;
        readCount = next.reads.length;
      } else if (mode === 'invalid input') {
        try { identity(1); } catch (error) { caught = error; expectedCaught = error; }
      } else {
        const fault = Object.assign(new Error('controlled I/O failure'), { code: 'EIO' });
        const originalRead = fs.readFileSync.bind(fs);
        const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
          if (file === `/proc/${nextPid}/stat`) throw fault;
          return originalRead(file, ...args);
        });
        try { identity(nextPid); } catch (error) { caught = error; }
        expectedCaught = fault;
        readCount = spy.mock.calls.length;
      }
      expect(nextValue?.pid).toBe(mode === 'valid identity' ? nextPid : undefined);
      expect(caught).toBe(expectedCaught);
      expect(caught?.message).toBe(mode === 'invalid input' ? 'Invalid process identity.'
        : mode === 'read failure' ? 'controlled I/O failure' : undefined);
      expect(readCount).toBe(mode === 'invalid input' ? 0 : 1);
      expect(consumeProcStatReadWitness(stale.error, pid)).toBeNull();
    });

    it('consumes a terminal witness on a wrong-PID attempt and never accepts a copied error', () => {
      const pid = 78203, result = inspectStat(pid, terminalProcStat(pid));
      const copy = Object.assign(new Error(result.error.message), { code: 'ENOENT' });
      expect(consumeProcStatReadWitness(copy, pid)).toBeNull();
      expect(consumeProcStatReadWitness(result.error, pid + 1)).toBeNull();
      expect(consumeProcStatReadWitness(result.error, pid)).toBeNull();
    });

    it('brands only the identical actual missing-read Error once and leaves its properties untouched', () => {
      const pid = Number.MAX_SAFE_INTEGER, target = `/proc/${pid}/stat`;
      const originalRead = fs.readFileSync.bind(fs);
      let error, readError;
      const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
        if (file === target) {
          try { return originalRead(file, ...args); } catch (caught) { readError = caught; throw caught; }
        }
        return originalRead(file, ...args);
      });
      try { identity(pid); } catch (caught) { error = caught; }
      expect(util.types.isNativeError(error)).toBe(true);
      expect(error).toBe(readError);
      expect(error.code).toBe('ENOENT');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(`/proc/${pid}/stat`, 'utf8');
      const properties = Reflect.ownKeys(error);
      expect(consumeProcStatReadWitness(error, pid)).toBe('absent');
      expect(Reflect.ownKeys(error)).toEqual(properties);
      expect(consumeProcStatReadWitness(error, pid)).toBeNull();
    });

    it('consumes an actual absence witness on a wrong-PID attempt', () => {
      const pid = Number.MAX_SAFE_INTEGER;
      let error;
      try { identity(pid); } catch (caught) { error = caught; }
      expect(error?.code).toBe('ENOENT');
      expect(consumeProcStatReadWitness(error, pid + 1)).toBeNull();
      expect(consumeProcStatReadWitness(error, pid)).toBeNull();
    });

    it('invalidates an unconsumed native absence witness when the next identity call begins', () => {
      const missingPid = Number.MAX_SAFE_INTEGER;
      let stale;
      try { identity(missingPid); } catch (error) { stale = error; }
      expect(stale?.code).toBe('ENOENT');
      const nextPid = missingPid - 1, next = inspectStat(nextPid, ordinaryProcStat(nextPid));
      expect(next.value.pid).toBe(nextPid);
      expect(consumeProcStatReadWitness(stale, missingPid)).toBeNull();
    });

    it('refuses permission errors and rethrows the exact original object without reading its code getter', () => {
      const pid = 78204, target = `/proc/${pid}/stat`, originalRead = fs.readFileSync.bind(fs);
      let getterCalls = 0;
      const fault = new Error('controlled permission fault');
      Object.defineProperty(fault, 'code', { get() { getterCalls++; throw new Error('code getter invoked'); } });
      const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
        if (file === target) throw fault;
        return originalRead(file, ...args);
      });
      let caught;
      try { identity(pid); } catch (error) { caught = error; }
      expect(caught).toBe(fault);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(getterCalls).toBe(0);
      expect(consumeProcStatReadWitness(caught, pid)).toBeNull();
    });

    it('rethrows a plain ENOENT-shaped read object without branding absence', () => {
      const pid = 78207, target = `/proc/${pid}/stat`, originalRead = fs.readFileSync.bind(fs);
      const fault = { code: 'ENOENT' };
      const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
        if (file === target) throw fault;
        return originalRead(file, ...args);
      });
      let caught;
      try { identity(pid); } catch (error) { caught = error; }
      expect(caught).toBe(fault);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(consumeProcStatReadWitness(caught, pid)).toBeNull();
    });

    it('rethrows an Error with an inherited ENOENT getter without invoking it or branding absence', () => {
      const pid = 78208, target = `/proc/${pid}/stat`, originalRead = fs.readFileSync.bind(fs);
      const fault = new Error('inherited ENOENT code');
      const inheritedPrototype = Object.create(Error.prototype);
      let getterCalls = 0;
      Object.defineProperty(inheritedPrototype, 'code', { get() { getterCalls++; return 'ENOENT'; } });
      Object.setPrototypeOf(fault, inheritedPrototype);
      const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
        if (file === target) throw fault;
        return originalRead(file, ...args);
      });
      let caught;
      try { identity(pid); } catch (error) { caught = error; }
      expect(caught).toBe(fault);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(getterCalls).toBe(0);
      expect(consumeProcStatReadWitness(caught, pid)).toBeNull();
    });

    it('does not treat an inherited ENOENT data property as an own read witness', () => {
      const pid = 78209, target = `/proc/${pid}/stat`, originalRead = fs.readFileSync.bind(fs);
      const fault = new Error('inherited ENOENT data code');
      const inheritedPrototype = Object.create(Error.prototype);
      Object.defineProperty(inheritedPrototype, 'code', { value: 'ENOENT' });
      Object.setPrototypeOf(fault, inheritedPrototype);
      const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
        if (file === target) throw fault;
        return originalRead(file, ...args);
      });
      let caught;
      try { identity(pid); } catch (error) { caught = error; }
      expect(caught).toBe(fault);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(Object.prototype.hasOwnProperty.call(caught, 'code')).toBe(false);
      expect(consumeProcStatReadWitness(caught, pid)).toBeNull();
    });

    it('does not inspect Proxy traps or caller-created errno when consuming a witness', () => {
      const pid = 78205, result = inspectStat(pid, terminalProcStat(pid));
      const copy = Object.assign(new Error('caller-created errno'), { code: 'ENOENT' });
      let traps = 0, getterCalls = 0;
      const proxy = new Proxy(result.error, {
        get() { traps++; throw new Error('proxy get trap invoked'); },
        getOwnPropertyDescriptor() { traps++; throw new Error('proxy descriptor trap invoked'); },
        getPrototypeOf() { traps++; throw new Error('proxy prototype trap invoked'); },
        ownKeys() { traps++; throw new Error('proxy keys trap invoked'); }
      });
      const accessor = {};
      Object.defineProperty(accessor, 'code', { get() { getterCalls++; throw new Error('accessor invoked'); } });
      expect(consumeProcStatReadWitness(proxy, pid)).toBeNull();
      expect(consumeProcStatReadWitness(accessor, pid)).toBeNull();
      expect(consumeProcStatReadWitness(copy, pid)).toBeNull();
      expect(consumeProcStatReadWitness(new Error('ordinary error'), pid)).toBeNull();
      expect(traps).toBe(0);
      expect(getterCalls).toBe(0);
      expect(consumeProcStatReadWitness(result.error, pid)).toBe('terminal-teardown');
    });

    it('rethrows a Proxy read error without evaluating any Proxy trap', () => {
      const pid = 78206, target = `/proc/${pid}/stat`, originalRead = fs.readFileSync.bind(fs);
      const originalError = new Error('controlled Proxy read failure');
      let traps = 0;
      const proxy = new Proxy(originalError, {
        get() { traps++; throw new Error('proxy get trap invoked'); },
        getOwnPropertyDescriptor() { traps++; throw new Error('proxy descriptor trap invoked'); },
        getPrototypeOf() { traps++; throw new Error('proxy prototype trap invoked'); },
        ownKeys() { traps++; throw new Error('proxy keys trap invoked'); }
      });
      const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
        if (file === target) throw proxy;
        return originalRead(file, ...args);
      });
      let caught;
      try { identity(pid); } catch (error) { caught = error; }
      expect(caught).toBe(proxy);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(consumeProcStatReadWitness(caught, pid)).toBeNull();
      expect(traps).toBe(0);
    });
  });
});
