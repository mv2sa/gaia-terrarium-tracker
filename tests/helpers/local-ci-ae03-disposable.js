'use strict';

// Manual only. Run inside the bwrap invocation documented in the final report.
// No production runner, native lease, or actual ci:all is exercised here.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { setInterval: ticks } = require('node:timers/promises');

const repo = path.resolve(__dirname, '../..');
const evidencePath = '/tmp/ae03-evidence';
const PIN = 'd8e319e15d3afde8bc7759a19192aba924ff3e23203fc29ce61f92f505fdf9bc';
const privateFile = (file, data) => fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
const mkdir = dir => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const env = { PATH: '/usr/bin:/bin', LANG: 'C', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1' };
const IDS = { success: '1'.repeat(32), stop: '2'.repeat(32), cancel: '3'.repeat(32) };
let stage = 'confinement';
let evidenceReady = false;
let latestState = null;
let cliExit = null;
let cliCode = null;
let dagEntries = null;
let daguStatusExit = null;
let daguError = null;

function command(bin, args, cwd, timeout = 15000, childEnv = env) {
  const result = spawnSync(bin, args, { cwd, env: childEnv, encoding: 'utf8', timeout, maxBuffer: 16384 });
  if (result.error) throw result.error;
  return result;
}

function confined() {
  assert.equal(process.platform, 'linux');
  assert.equal(process.env.AE03_DISPOSABLE_OPT_IN, 'yes');
  assert.deepEqual(os.networkInterfaces() && Object.keys(os.networkInterfaces()), ['lo']);
  const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n');
  assert(mounts.some(line => / \/tmp .* - tmpfs /.test(line)));
  assert(mounts.some(line => / \/ .* ro[, ]/.test(line)));
  // PID 1 in the namespace must be our bwrap reaper, not the host init.
  const init = fs.readFileSync('/proc/1/comm', 'utf8').trim();
  assert(['bwrap', 'node'].includes(init), 'private PID namespace required');
  const evidence = fs.lstatSync(evidencePath);
  assert(evidence.isDirectory() && !evidence.isSymbolicLink());
  assert.equal(fs.realpathSync(evidencePath), evidencePath);
  assert.equal(evidence.uid, process.getuid());
  assert.equal(evidence.mode & 0o7777, 0o700);
  assert.deepEqual(fs.readdirSync(evidencePath), []);
  const mount = mounts.find(line => line.split(' ')[4] === evidencePath);
  assert(mount, 'dedicated evidence mount required');
  const filesystem = mount.split(' - ')[1]?.split(' ')[0];
  assert(['ext4', 'xfs', 'btrfs', 'tmpfs'].includes(filesystem), 'local evidence filesystem required');
  evidenceReady = true;
}

// Resolve the static, relative require closure, substituting only fixture-side
// native execution and the coordinator's network observation.
function copyClosure(checkout) {
  const roots = ['scripts/local-ci/ae03/cli.js', 'scripts/local-ci/ae03/supervise.js'];
  const seen = new Set();
  function copy(relative) {
    if (seen.has(relative) || relative === 'scripts/local-ci/ae03/runner.js') return;
    seen.add(relative);
    const source = path.join(repo, relative);
    const text = relative === 'scripts/delivery/readonly-remote.js'
      ? `exports.createReadonlyRemote = () => async () => ({ref:'refs/heads/master',object:{type:'commit',sha:'a'.repeat(40)}});`
      : fs.readFileSync(source, 'utf8');
    const target = path.join(checkout, relative);
    mkdir(path.dirname(target));
    fs.writeFileSync(target, text, { mode: 0o600 });
    for (const match of text.matchAll(/require\(['"](\.[^'"]+)['"]\)/g)) {
      let dependency = path.normalize(path.join(path.dirname(relative), match[1]));
      assert(!dependency.startsWith('../'));
      if (!path.extname(dependency)) dependency += '.js';
      copy(dependency);
    }
  }
  roots.forEach(copy);
}

const runner = `
'use strict';
const { superviseGate } = require('./supervise');
const expected = 'a'.repeat(40), ids = ${JSON.stringify(IDS)};
exports.checkGrant = ({ grant }) =>
  Object.hasOwn(ids, grant.queueItem) && grant.id === ids[grant.queueItem] &&
  grant.runtimeMs === 3600000 && Object.values(grant.candidate).every(value => value === expected);
exports.runPilot = async ({ grant, profile, requestStart, waitForStart, claim, signal }) => {
  const result = (outcome, cleanup) => ({ outcome, cleanup, nativeRunId: 'inert-' + grant.id });
  if (!exports.checkGrant({ grant }) || signal.aborted) return result('refused', 'not-started');
  const { nonce } = requestStart();
  if (!await waitForStart(nonce) || !await claim(nonce)) return result('refused', 'not-started');
  const child = await superviseGate({ cwd: profile.workerCheckout, scratchParent: profile.scratchParent,
    npm: profile.workerCheckout + '/recorder', env: { PATH: '/usr/bin:/bin', HOME: profile.scratchParent,
      AE03_MODE: grant.queueItem, AE03_EFFECT: profile.scratchParent + '/effect' },
    signal, runtimeMs: 30000 });
  if (!child.closed || !child.groupGone) return result('unknown', 'unknown');
  if (child.stopped || signal.aborted) return result('aborted', 'confirmed');
  return result(child.code === 0 && child.signal === null ? 'passed' : 'failed', 'confirmed');
};
`;
const recorder = `#!/usr/bin/node
'use strict';
const fs = require('node:fs');
fs.appendFileSync(process.env.AE03_EFFECT, 'effect\\n', { mode: 0o600 });
if (process.env.AE03_MODE === 'stop') {
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
}
`;

function setup(binary, root, mode, port) {
  const checkout = path.join(root, 'checkout'), scratch = path.join(root, 'scratch');
  mkdir(root); mkdir(checkout); mkdir(scratch);
  const git = command('/usr/bin/git', ['init', '-q', checkout], root);
  assert.equal(git.status, 0, 'git init');
  copyClosure(checkout);
  fs.writeFileSync(path.join(checkout, 'scripts/local-ci/ae03/runner.js'), runner, { mode: 0o600 });
  fs.writeFileSync(path.join(checkout, 'recorder'), recorder, { mode: 0o700 });
  const directory = path.join(checkout, '.git/ae03-dagu-v1'), profileDir = path.join(directory, 'profile');
  mkdir(profileDir);
  for (const subdir of ['dags', 'data', 'logs', 'proc', 'queue']) mkdir(path.join(profileDir, subdir));
  const profile = { binary, workerCheckout: checkout, scratchParent: scratch, sha256: PIN, port,
    username: 'disposable_user_1234', password: 'disposable_password_1234' };
  const templates = require(path.join(checkout, 'scripts/local-ci/ae03/profile')).templates(profileDir, profile);
  privateFile(path.join(profileDir, 'profile.json'), JSON.stringify(profile));
  privateFile(path.join(profileDir, 'config.yaml'), templates.config);
  privateFile(path.join(profileDir, 'base.yaml'), templates.base);
  privateFile(path.join(profileDir, 'dags/ci-all.yaml'), templates.workflow);
  const id = IDS[mode];
  const keys = ['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest',
    'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'fingerprint'];
  const grant = { id, queueItem: mode, runtimeMs: 3600000, expiresAt: Date.now() + 600000,
    candidate: Object.fromEntries(keys.map(key => [key, 'a'.repeat(40)])) };
  const grantFile = path.join(scratch, 'grant.json');
  privateFile(grantFile, JSON.stringify(grant));
  return { checkout, scratch, profileDir, id, grantFile };
}

async function waitFor(fn, label, timeout = 30000) {
  const signal = AbortSignal.timeout(timeout);
  const initial = fn();
  if (initial && !signal.aborted) return initial;
  try {
    for await (const _ of ticks(100, undefined, { signal })) {
      const value = fn();
      if (value && !signal.aborted) return value;
    }
  } catch (error) { if (error.name !== 'AbortError') throw error; }
  throw new Error(`timeout: ${label}`);
}

async function scenario(binary, root, mode, port) {
  stage = 'fixture';
  const fixture = setup(binary, root, mode, port);
  const { checkout, scratch, profileDir, id, grantFile } = fixture;
  const log = fs.openSync(path.join(scratch, 'dagu.log'), 'wx', 0o600);
  const daemon = spawn(binary, [mode === 'cancel' ? 'server' : 'start-all', '--config', path.join(profileDir, 'config.yaml'),
    '--context', 'local'], { cwd: profileDir, env: { ...env, HOME: profileDir, DAGU_HOME: profileDir },
    stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let daemonExited = false;
  let logBytes = 0, logOverflow = false;
  for (const stream of [daemon.stdout, daemon.stderr]) stream.on('data', chunk => {
    const remaining = Math.max(0, 1024 * 1024 - logBytes);
    if (remaining) fs.writeSync(log, chunk.subarray(0, remaining));
    logBytes += chunk.length;
    if (logBytes > 1024 * 1024) {
      logOverflow = true;
      try { process.kill(-daemon.pid, 'SIGKILL'); } catch (_) { /* already gone */ }
    }
  });
  daemon.on('close', () => { daemonExited = true; });
  daemon.on('error', () => { daemonExited = true; });
  const cli = (action, arg) => command('/usr/bin/node',
    [path.join(checkout, 'scripts/local-ci/ae03/cli.js'), action, arg], checkout);
  const status = () => {
    const out = cli('status', id);
    if (out.status !== 0) return null;
    const value = JSON.parse(out.stdout);
    latestState = { phase: value.phase, outcome: value.result?.outcome || null,
      cleanup: value.result?.cleanup || null, stopRequested: value.stopRequested };
    return value;
  };
  try {
    stage = 'startup';
    // Authenticated loopback API readiness; no response body or credentials are reported.
    await waitFor(() => {
      if (daemonExited) throw new Error('dagu exited during startup');
      const probe = command('/usr/bin/curl', ['-sS', '-o', '/dev/null', '-w', '%{http_code}',
        '-u', 'disposable_user_1234:disposable_password_1234', `http://127.0.0.1:${port}/api/v1/dags`], root, 2000);
      return probe.status === 0 && /^2\d\d$/.test(probe.stdout);
    }, 'authenticated startup');
    stage = 'submit';
    dagEntries = fs.readdirSync(path.join(profileDir, 'dags')).filter(name => /^[A-Za-z0-9_.-]{1,32}$/.test(name)).slice(0, 8);
    const submitted = cli('submit', grantFile);
    cliExit = submitted.status;
    const errorCode = submitted.stderr.trim();
    if (/^AE03_[A-Z_]{1,40}$/.test(errorCode)) cliCode = errorCode;
    if (submitted.stdout && submitted.status !== 0) {
      const value = JSON.parse(submitted.stdout);
      if (/^AE03_[A-Z_]{1,40}$/.test(value.code || '')) cliCode = value.code;
      latestState = value;
      const dagu = command(binary, ['status', '--config', path.join(profileDir, 'config.yaml'), '--context',
        'local', `--run-id=${id}`, path.join(profileDir, 'dags/ci-all.yaml')], profileDir, 15000,
      { ...env, HOME: profileDir, DAGU_HOME: profileDir });
      daguStatusExit = dagu.status;
      daguError = ['failed to extract attempt', 'failed to extract DAG name', 'failed to read DAG', 'failed to read status',
        'failed to retrieve current status', 'failed to load', 'no such file', 'permission denied']
        .find(code => dagu.stderr.includes(code) || dagu.stdout.includes(code)) || null;
    }
    assert.equal(submitted.status, 0, 'submit and exact-ID confirmation');
    const submittedState = JSON.parse(submitted.stdout);
    assert.equal(submittedState.id, id);
    assert(['queued', 'claimed', 'finished'].includes(submittedState.phase));
    assert.notEqual(cli('status', 'f'.repeat(32)).status, 0, 'unknown ID rejected');
    assert.notEqual(cli('submit', grantFile).status, 0, 'same grant cannot enqueue again');
    if (mode === 'cancel') {
      stage = 'queued-cancel';
      assert.equal(status()?.phase, 'queued');
      const blocked = command('/usr/bin/curl', ['-sS', '-o', '/dev/null', '-w', '%{http_code}',
        '-u', 'disposable_user_1234:disposable_password_1234',
        `http://127.0.0.1:${port}/api/v1/dag-runs/ci-all/${id}/dequeue`], root, 2000);
      assert.equal(blocked.stdout, '403', 'authenticated browser API mutation must refuse');
      assert.equal(status()?.phase, 'queued');
      const cancelled = cli('cancel', id);
      assert.equal(cancelled.status, 0, 'exact local dequeue succeeded');
      assert.equal(status()?.dequeue, 'confirmed');
      assert.equal(status()?.phase, 'cancelled');
      assert.equal(fs.existsSync(path.join(scratch, 'effect')), false);
      assert.equal(fs.existsSync(path.join(checkout, '.git/ex02-full-gate')), false);
      return;
    }
    stage = 'confirm-start';
    await waitFor(() => status()?.start === 'awaiting-live-base', 'worker awaiting live base');
    assert.equal(fs.existsSync(path.join(scratch, 'effect')), false);
    assert.equal(cli('confirm-start', id).status, 0, 'fixed synthetic live-base observation confirmed');
    if (mode === 'stop') {
      stage = 'active-stop';
      await waitFor(() => status()?.phase === 'claimed' && fs.existsSync(path.join(scratch, 'effect')),
        'active worker');
      const stopped = cli('stop', id);
      assert.equal(stopped.status, 0, 'stop transport');
      assert.equal(JSON.parse(stopped.stdout).stopTransport, 'requested');
    }
    stage = 'terminal';
    const final = await waitFor(() => {
      const state = status();
      return state?.phase === 'finished' && state;
    }, 'terminal state');
    assert.equal(final.id, id);
    assert.equal(final.result.cleanup, 'confirmed');
    assert.equal(final.result.outcome, mode === 'stop' ? 'aborted' : 'passed');
    assert.equal(final.result.nativeRunId, `inert-${id}`);
    assert.equal(fs.existsSync(path.join(checkout, '.git/ex02-full-gate')), false);
    assert.equal(final.stopRequested, mode === 'stop');
    assert.equal(fs.readFileSync(path.join(scratch, 'effect'), 'utf8'), 'effect\n');
    assert.equal(logOverflow, false, 'daemon log limit');
  } finally {
    if (!daemonExited && daemon.pid) {
      try { process.kill(-daemon.pid, 'SIGTERM'); } catch (_) { /* already gone */ }
      await waitFor(() => daemonExited, 'daemon shutdown', 5000).catch(async () => {
        try { process.kill(-daemon.pid, 'SIGKILL'); } catch (_) { /* already gone */ }
        await waitFor(() => daemonExited, 'daemon shutdown confirmation', 2000);
      });
    }
    fs.closeSync(log);
  }
}

async function main() {
  confined();
  stage = 'arguments';
  assert.equal(process.argv.length, 5, 'expected --inside /absolute/verified/dagu success|stop|cancel');
  assert.equal(process.argv[2], '--inside');
  const binary = process.argv[3];
  const mode = process.argv[4];
  assert(Object.hasOwn(IDS, mode));
  require('../../scripts/local-ci/ae02/profile').validateBinary(binary);
  const root = fs.mkdtempSync('/tmp/ae03-disposable-');
  await scenario(binary, path.join(root, mode), mode, 19871);
  privateFile(path.join(evidencePath, 'result.json'),
    `${JSON.stringify({ scenario: mode, outcome: 'passed', fullRun: false, receiptPublished: false, authority: false })}\n`);
  process.stdout.write(`AE03 disposable: ${mode} scenario passed; no real gate ran.\n`);
}

if (require.main === module) main().catch(() => {
  if (evidenceReady) {
    // Only bounded, allowlisted state categories; never copy logs, credentials or environment.
    const phases = ['submitting', 'queued', 'claimed', 'cancelled', 'finished'];
    const outcomes = ['passed', 'failed', 'refused', 'aborted', 'unknown'];
    const cleanups = ['confirmed', 'unknown', 'not-started'];
    const safeState = latestState && {
      phase: phases.includes(latestState.phase) ? latestState.phase : null,
      outcome: outcomes.includes(latestState.outcome) ? latestState.outcome : null,
      cleanup: cleanups.includes(latestState.cleanup) ? latestState.cleanup : null,
      stopRequested: latestState.stopRequested === true,
    };
    try { privateFile(path.join(evidencePath, 'failure.json'),
      JSON.stringify({ stage, state: safeState, cliExit, cliCode, dagEntries, daguStatusExit, daguError }) + '\n'); }
    catch (_) { /* No unsafe fallback or secret-bearing diagnostics. */ }
  }
  process.stderr.write(`AE03 disposable failed at ${stage}; see private evidence if available.\n`);
  process.exitCode = 1;
});
