'use strict';

const fs = require('node:fs');
const { once } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const { groupAlive, identity } = require('../scripts/local-ci/delivery-supervision');

function within(pending, ms) {
  const watcher = new AbortController();
  const deadline = once(AbortSignal.timeout(ms), 'abort', { signal: watcher.signal }).then(() => {
    throw new Error('Fixture runner did not settle before its deadline.');
  });
  return Promise.race([pending, deadline]).finally(() => watcher.abort());
}

test('sequential inspect and run kill an unexpected detached survivor while retaining custody', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae05-scope-test-'));
  const mount = '/sys/fs/cgroup/ae05-fixture';
  const original = Object.fromEntries(['openSync', 'lstatSync', 'realpathSync', 'statfsSync',
    'mkdirSync', 'accessSync', 'writeFileSync'].map(key => [key, fs[key].bind(fs)]));
  const mapped = name => typeof name === 'string' && name.startsWith(mount) ? root + name.slice(mount.length) : name;
  let scope, descendant, runner, pending, killCalled = false, runnerExited = false, runnerClosed = false, killBeforeClose = false;
  let placedPid, membershipVerified = false, failPlacement = false;
  const registered = new Set(), spawns = [], placements = [], acknowledgments = [];
  try {
    for (const name of ['lstatSync', 'accessSync']) {
      jest.spyOn(fs, name).mockImplementation((file, ...args) => original[name](mapped(file), ...args));
    }
    jest.spyOn(fs, 'realpathSync').mockImplementation((file, ...args) =>
      typeof file === 'string' && file.startsWith(mount) ? file : original.realpathSync(file, ...args));
    jest.spyOn(fs, 'statfsSync').mockImplementation((file, ...args) =>
      typeof file === 'string' && file.startsWith(mount) ? { type: 0x63677270 } : original.statfsSync(file, ...args));
    jest.spyOn(fs, 'mkdirSync').mockImplementation((file, ...args) => {
      const result = original.mkdirSync(mapped(file), ...args);
      if (typeof file === 'string' && file.startsWith(mount + '/')) {
        scope = file;
        for (const [name, data] of [['cgroup.events', 'populated 0\n'], ['cgroup.procs', ''], ['cgroup.kill', '']]) {
          original.writeFileSync(path.join(mapped(file), name), data);
        }
      }
      return result;
    });
    jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
      if (typeof file === 'string' && /^\/proc\/\d+\/cgroup$/.test(file)) {
        const record = path.join(root, 'membership');
        const pid = Number(file.split('/')[2]);
        const matches = pid === placedPid;
        if (matches) membershipVerified = true;
        original.writeFileSync(record, matches ? `0::${scope.slice('/sys/fs/cgroup'.length)}\n` : '0::/elsewhere\n');
        return original.openSync(record, ...args);
      }
      if (killCalled && file === `${scope}/cgroup.events` && !groupAlive(descendant)) {
        original.writeFileSync(path.join(mapped(scope), 'cgroup.events'), 'populated 0\n');
      }
      return original.openSync(mapped(file), ...args);
    });
    jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, ...args) => {
      if (file === `${scope}/cgroup.procs`) {
        const pid = Number(data);
        placedPid = pid;
        membershipVerified = false;
        placements.push({ pid, data, registered: registered.has(pid), start: identity(pid).start });
        if (failPlacement) throw new Error('Simulated uncertain cgroup write.');
      }
      if (file === `${scope}/cgroup.kill`) {
        killCalled = true;
        killBeforeClose = runnerExited && !runnerClosed;
        const owned = JSON.parse(fs.readFileSync(path.join(root, 'descendant'), 'utf8'));
        if (identity(owned.pid).start !== owned.start) throw new Error('Unexpected fixture descendant identity.');
        descendant = owned.pid;
        process.kill(descendant, 'SIGKILL');
      }
      return original.writeFileSync(mapped(file), data, ...args);
    });
    const childProcess = require('node:child_process');
    const realSpawn = childProcess.spawn;
    jest.spyOn(childProcess, 'spawn').mockImplementation((command, args, options) => {
      const child = realSpawn(command, args, options);
      if (args[0]?.endsWith('/scripts/local-ci/snapshot-runner.js')) {
        runner = child;
        spawns.push({ command, pid: child.pid });
        const end = child.stdio[4].end.bind(child.stdio[4]);
        child.stdio[4].end = data => {
          if (data === undefined) return end();
          acknowledgments.push({ data, pid: child.pid, placedPid, membershipVerified });
          return end(data);
        };
      }
      if (args[0]?.endsWith('/scripts/local-ci/snapshot-runner.js') && args.at(-1) === 'run') {
        child.once('exit', () => { runnerExited = true; });
        child.once('close', () => { runnerClosed = true; });
      }
      return child;
    });
    const inputs = require('../scripts/local-ci/candidate-inputs');
    jest.spyOn(inputs, 'sourceIdentity').mockReturnValue({ candidateTree: 'tree', sourceDigest: 'digest' });
    const { createSlotContainment, placeInSlot } = require('../scripts/local-ci/ae05/slot-containment');
    const { runSnapshotProcess } = require('../scripts/local-ci/snapshot-process');
    const capability = createSlotContainment(mount, 1);
    expect(() => placeInSlot(capability, process.pid, 'wrong-birth')).toThrow('AE05_SCOPE_PID_CHANGED');
    expect(placements).toEqual([]);
    const cwd = path.join(root, 'snapshot');
    fs.mkdirSync(path.join(cwd, 'scripts/local-ci'), { recursive: true });
    fs.writeFileSync(path.join(root, 'python-source.json'), JSON.stringify({ version: 1, root: cwd,
      origin: '/origin', tree: 'tree' }));
    const scripts = path.join(cwd, 'scripts/local-ci');
    fs.mkdirSync(path.join(scripts, 'ae05'));
    fs.copyFileSync(require.resolve('../scripts/local-ci/snapshot-runner'), path.join(scripts, 'snapshot-runner.js'));
    fs.copyFileSync(require.resolve('../scripts/local-ci/ae05/snapshot-timing'), path.join(scripts, 'ae05/snapshot-timing.js'));
    const modules = {
      'command-manifest': `
        require('fs').appendFileSync(${JSON.stringify(path.join(root, 'acks'))}, process.argv[2] + '\\n');
        exports.STAGE_ORDER=[]; exports.ALL_STAGE_COMMANDS=[{id:'one'}]; exports.commandIdentity=c=>c.id;
      `,
      'lane-runner': `
        const fs = require('fs'), cp = require('child_process');
        exports.laneTmpDir=()=>''; exports.runLanes=async()=>{
        if (!fs.existsSync(${JSON.stringify(path.join(root, 'clean-run'))})) {
          const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 3] });
          child.unref();
          const stat = fs.readFileSync('/proc/' + child.pid + '/stat', 'utf8');
          const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
          fs.writeFileSync(${JSON.stringify(path.join(root, 'descendant'))}, JSON.stringify({ pid: child.pid, start }));
          fs.writeFileSync(${JSON.stringify(path.join(mapped(scope), 'cgroup.events'))}, 'populated 1\\n');
        }
        return { results: [], wallTimeMs: 0 }; };
      `,
      'scratch-env': "exports.prepareScratch=()=>{}; exports.cleanVisionBasetemp=()=>{}; exports.buildCommandEnv=()=>({}); exports.tmpScratchDir=()=>'';",
      preflight: 'exports.runTier1Checks=()=>({ok:true});',
      'gate-evidence': 'exports.browserEvidenceCapture=()=>()=>{};'
    };
    for (const [name, source] of Object.entries(modules)) fs.writeFileSync(path.join(scripts, `${name}.js`), source);
    const candidate = { candidateTree: 'tree', sourceDigest: 'digest',
      execution: { node: process.execPath, browserRoot: '/browsers', launcherDir: path.dirname(process.execPath) },
      environment: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` } };
    const options = { cwd, origin: '/origin', candidate, signal: new AbortController().signal,
      slotContainment: capability };
    const release = jest.fn();
    const registerConsumer = async ({ pid }) => { registered.add(pid); return release; };
    expect(await runSnapshotProcess({ ...options, mode: 'inspect', registerConsumer }))
      .toEqual({ commands: ['one'] });
    expect(release).toHaveBeenCalledTimes(1);
    // snapshotEnvironment deliberately creates fresh runtime files for each snapshot.
    fs.rmSync(path.join(root, 'runtime'), { recursive: true, force: true });
    const beforeHeavyWork = jest.fn();
    const onExecution = jest.fn();
    fs.writeFileSync(path.join(root, 'clean-run'), '');
    const result = await runSnapshotProcess({ ...options, mode: 'run', beforeHeavyWork, onExecution,
      registerConsumer });
    expect(onExecution.mock.calls).toEqual([
      ['native-start', result.executionTiming.startAt], ['native-execution-end', result.executionTiming.executionEndAt]
    ]);
    expect(release).toHaveBeenCalledTimes(2);
    fs.unlinkSync(path.join(root, 'clean-run'));
    fs.rmSync(path.join(root, 'runtime'), { recursive: true, force: true });
    runnerExited = false; runnerClosed = false;
    const started = Date.now();
    pending = runSnapshotProcess({ ...options, mode: 'run', beforeHeavyWork, onExecution,
      registerConsumer });
    const outcome = await within(pending.then(() => null, error => error), 6500);
    expect(outcome).toMatchObject({ cleanupUnknown: true });
    expect(Date.now() - started).toBeLessThan(7000);
    expect(beforeHeavyWork).toHaveBeenCalledWith('run');
    expect(killCalled).toBe(true);
    expect(killBeforeClose).toBe(true);
    expect(groupAlive(descendant)).toBe(false);
    expect(release).toHaveBeenCalledTimes(2);
    expect(placements).toHaveLength(3);
    expect(new Set(placements.map(record => record.pid)).size).toBe(3);
    expect(acknowledgments).toEqual(['admitted\n', 'admitted ae05\n', 'admitted ae05\n'].map((data, i) => ({
      data, pid: placements[i].pid, placedPid: placements[i].pid, membershipVerified: true
    })));
    expect(fs.readFileSync(path.join(root, 'acks'), 'utf8')).toBe('inspect\nrun\nrun\n');
    fs.rmSync(path.join(root, 'runtime'), { recursive: true, force: true });
    const failedCapability = createSlotContainment(mount, 2);
    failPlacement = true;
    pending = runSnapshotProcess({ ...options, slotContainment: failedCapability, mode: 'inspect', registerConsumer });
    const placementFailure = await within(pending.then(() => null, error => error), 6500);
    expect(placementFailure).toMatchObject({ cleanupUnknown: true });
    expect(placements).toHaveLength(4);
    expect(spawns).toEqual(placements.map(({ pid }) => ({ command: process.execPath, pid })));
    expect(placements).toEqual(spawns.map(({ pid }) => ({
      pid, data: `${pid}\n`, registered: true, start: expect.stringMatching(/^\d+$/)
    })));
    expect(acknowledgments).toHaveLength(3);
    expect(release).toHaveBeenCalledTimes(2);
  } finally {
    // The record belongs to this fixture alone; verify its birth identity before
    // signalling, including on the watchdog path where cgroup.kill never ran.
    try {
      const owned = JSON.parse(fs.readFileSync(path.join(root, 'descendant'), 'utf8'));
      if (identity(owned.pid).start === owned.start) process.kill(owned.pid, 'SIGKILL');
    } catch (_) { /* already gone, or no descendant was launched */ }
    if (runner && runner.exitCode === null && runner.signalCode === null) runner.kill('SIGKILL');
    if (pending) await within(pending, 500).catch(() => {});
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 10000);

test.each(['modified bytes', 'same-byte symlink'])('slot runner with %s after checkpoint is refused before spawn', async variant => {
  jest.resetModules();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae05-runner-refusal-'));
  const cwd = path.join(root, 'snapshot'), scripts = path.join(cwd, 'scripts/local-ci');
  const marker = path.join(root, 'marker'), runnerFile = path.join(scripts, 'snapshot-runner.js');
  const childProcess = require('node:child_process');
  const spawn = jest.spyOn(childProcess, 'spawn');
  try {
    fs.mkdirSync(scripts, { recursive: true });
    fs.copyFileSync(require.resolve('../scripts/local-ci/snapshot-runner'), runnerFile);
    const { runSnapshotProcess } = require('../scripts/local-ci/snapshot-process');
    const candidate = { execution: { node: process.execPath, browserRoot: '/browsers',
      launcherDir: path.dirname(process.execPath) }, environment: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` } };
    const beforeHeavyWork = jest.fn(() => {
      if (variant === 'same-byte symlink') {
        const target = path.join(root, 'reviewed-runner.js');
        fs.renameSync(runnerFile, target);
        fs.symlinkSync(target, runnerFile);
        return;
      }
      const original = fs.readFileSync(runnerFile);
      fs.writeFileSync(runnerFile, Buffer.concat([
        Buffer.from(`require('fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\n`), original
      ]));
    });
    await expect(runSnapshotProcess({ cwd, origin: '/origin', candidate, mode: 'inspect',
      signal: new AbortController().signal, slotContainment: {}, beforeHeavyWork }))
      .rejects.toMatchObject({ code: 'AE05_RUNNER_UNVERIFIED', message: 'AE05_RUNNER_UNVERIFIED' });
    expect(beforeHeavyWork).toHaveBeenCalledWith('inspect');
    expect(spawn).not.toHaveBeenCalled();
    expect(fs.existsSync(marker)).toBe(false);
  } finally {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
