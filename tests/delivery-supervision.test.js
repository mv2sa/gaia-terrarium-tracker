'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { fork, spawn, execFileSync } = require('child_process');
const { createSupervision, bridgeEnvironment, identity, POLICY,
  isConfirmedTerminationObservation, validateControlParent } = require('../scripts/local-ci/delivery-supervision');
const { operation } = require('../scripts/delivery/cli-process');
const { waitForChildMessage, waitForChildClose, waitForReadableEnd, waitForJsonFile } = require('./helpers/delivery-waits');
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
      process.on('SIGTERM', () => controller.abort());
      (async () => {
        const supervision = await connectSupervision(bridgeFromEnvironment(), { signal: controller.signal });
        try { await runPrePush({ supervision,
          captureCandidateImpl: async () => ({ candidateTree: ${JSON.stringify(tree)}, fingerprint: 'fixture' }),
          contextChecksImpl: async () => ({ ok: true }),
          ensureFullGateImpl: async ({ signal }) => runSnapshotProcess({ cwd: ${JSON.stringify(snapshot)},
            origin: ${JSON.stringify(repo)}, mode: 'inspect', signal,
            candidate: { execution: { node: ${JSON.stringify(process.execPath)}, browserRoot: ${JSON.stringify(root)} },
              environment: { PATH: '/usr/bin:/bin' } } })
        }); } finally { supervision.close(); }
      })().catch(() => { process.exitCode = 1; }).finally(() => {
        require('fs').writeFileSync(${JSON.stringify(hookStoppedFile)}, JSON.stringify({snapshotClosed:true}));
      });
    `);
    fs.writeFileSync(path.join(repo, '.git/hooks/pre-push'), `#!/bin/sh\nexec '${process.execPath}' '${hookScript}'\n`, { mode: 0o700 });
    const worker = path.join(root, 'worker.js');
    fs.writeFileSync(worker, `
      const { installWorker } = require(${modulePath('delivery/cli-worker.js')});
      const { createSourceCommand } = require(${modulePath('delivery/source-command.js')});
      installWorker(process, { createSourceDelivery: deps => ({ push: async () => {
        await createSourceCommand(deps).git(['push', ${JSON.stringify(remote)}, 'HEAD:refs/heads/master']);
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
      // Deliberate IPC loss can lose Node's child-close notification. Observe a
      // real root-owned pipe EOF instead, then independently check native PIDs
      // and registered groups; never substitute a settling sleep for evidence.
      child = fork(worker, [], { cwd: repo, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], execArgv: [],
        env: { PATH: '/usr/bin:/bin', HOME: root } });
      child.stderr.resume();
      closed = waitForReadableEnd(child.stdout, { message: 'Root output-drain deadline.' });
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
      await hookStopped;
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
});
