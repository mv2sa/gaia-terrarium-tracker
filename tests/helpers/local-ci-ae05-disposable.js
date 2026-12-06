'use strict';

// Stock-Dagu fixture. This exercises no real gate or delegated host cgroup.
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { templates, validateBinary } = require('../../scripts/local-ci/ae05/dagu-profile');
const { createIngress } = require('../../scripts/local-ci/ae05/dagu-bridge');
const { assertPortsAvailable } = require('../../scripts/local-ci/ae05/ports');
const { groupAlive, identity } = require('../../scripts/local-ci/delivery-supervision');

const binary = '/tools/dagu';
const evidence = '/tmp/ae05-evidence';
const ids = ['1', '2', '3', '4'].map(value => value.repeat(32));
const auth = { username: 'disposable_user_1234', password: 'disposable_password_1234' };
let stage = 'confinement';
let evidenceReady = false;

async function waitFor(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(100);
  }
  throw new Error('fixture deadline');
}

function namespaceMounts() {
  assert.equal(process.env.AE05_DISPOSABLE_OPT_IN, 'yes');
  assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
  const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n');
  assert(mounts.some(line => / \/tmp .* - tmpfs /.test(line)));
  assert(mounts.some(line => / \/ .* ro[, ]/.test(line)));
  assert(['bwrap', 'node'].includes(fs.readFileSync('/proc/1/comm', 'utf8').trim()));
  return mounts;
}

function verifyConfinement() {
  const mounts = namespaceMounts();
  const stat = fs.lstatSync(evidence);
  assert(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700);
  assert.deepEqual(fs.readdirSync(evidence), []);
  assert(mounts.some(line => line.split(' ')[4] === evidence));
}

function profileFiles(capacity) {
  const profile = `/tmp/profile-${capacity}`, address = `/tmp/bridge-${capacity}/socket`;
  for (const dir of [profile, path.dirname(address), ...['dags', 'data', 'logs', 'proc', 'queue'].map(name => `${profile}/${name}`)]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const worker = '/src/scripts/local-ci/ae05/cli.js';
  const result = templates(profile, { port: 19870 + capacity, capacity, bridgeAddress: address, workerEntry: worker, ...auth });
  for (const [name, data] of [['config.yaml', result.config], ['base.yaml', result.base],
    ['dags/ci-all.yaml', result.workflow]]) fs.writeFileSync(`${profile}/${name}`, data, { mode: 0o600 });
  return { profile, address };
}

async function exerciseStock(capacity) {
  const { profile, address } = profileFiles(capacity);
  const env = { PATH: '/usr/bin:/bin', LANG: 'C', HOME: profile, DAGU_HOME: profile };
  const started = [], release = new Map();
  const scratch = `/tmp/fixtures-${capacity}`;
  fs.mkdirSync(scratch, { mode: 0o700 });
  const ingress = createIngress({ address, onRun: id => {
    const file = path.join(scratch, id);
    fs.writeFileSync(file, 'owned canary', { flag: 'wx', mode: 0o600 });
    started.push(id);
    return new Promise(resolve => release.set(id, outcome => {
      fs.unlinkSync(file);
      release.delete(id);
      resolve(outcome);
    }));
  } });
  await ingress.listen();
  const common = ['--config', `${profile}/config.yaml`, '--context', 'local'];
  const workflow = `${profile}/dags/ci-all.yaml`;
  const daemon = spawn(binary, ['start-all', ...common], { cwd: profile, env, stdio: 'ignore', detached: true });
  const exited = once(daemon, 'close');
  const record = (operation, id) => operation === 'dequeue'
    ? [operation, ...common, `--dag-run=ci-all:${id}`, 'ae-pilot']
    : [operation, ...common, `--run-id=${id}`, workflow];
  const command = (operation, id) => {
    const result = spawnSync(binary, record(operation, id), { cwd: profile, env, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0);
    return result.stdout;
  };
  try {
    await waitFor(() => {
      if (daemon.exitCode !== null || daemon.signalCode !== null) throw new Error('daemon exited');
      const probe = spawnSync('/usr/bin/curl', ['-sS', '-o', '/dev/null', '-w', '%{http_code}',
        '-u', `${auth.username}:${auth.password}`, `http://127.0.0.1:${19870 + capacity}/api/v1/dags`],
      { env, encoding: 'utf8', timeout: 2000 });
      return probe.status === 0 && /^2\d\d$/.test(probe.stdout);
    });
    const queue = capacity === 1 ? ids.slice(0, 2) : ids;
    for (const id of queue.slice(0, capacity)) {
      command('enqueue', id);
      await waitFor(() => started.includes(id));
    }
    for (const id of queue.slice(capacity)) command('enqueue', id);
    for (const id of queue.slice(capacity)) command('status', id);
    assert.deepEqual(started, queue.slice(0, capacity));
    if (capacity === 2) {
      command('dequeue', ids[3]);
      command('stop', ids[0]);
      await waitFor(() => started.includes(ids[2]));
      assert.deepEqual(started, ids.slice(0, 3));
      release.get(ids[0])('aborted');
      assert.equal(fs.readFileSync(path.join(scratch, ids[1]), 'utf8'), 'owned canary');
    } else {
      release.get(ids[0])('passed');
      await waitFor(() => started.includes(ids[1]));
      assert.deepEqual(started, ids.slice(0, 2));
    }
    for (const resolve of release.values()) resolve('passed');
    assert.deepEqual(fs.readdirSync(scratch), []);
  } finally {
    for (const resolve of release.values()) resolve('aborted');
    if (daemon.exitCode === null && daemon.signalCode === null) process.kill(-daemon.pid, 'SIGTERM');
    await exited;
    await ingress.close();
    assert.equal(groupAlive(daemon.pid), false);
  }
}

async function checkPort() {
  const server = net.createServer();
  server.listen({ port: 3313, host: '127.0.0.1', exclusive: true });
  await once(server, 'listening');
  try {
    await assert.rejects(assertPortsAvailable(1), /3313.*unavailable/);
    await assertPortsAvailable(2);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  await assertPortsAvailable(1);
}

async function orphanProbe() {
  const marker = randomUUID();
  const flag = `/tmp/${marker}`;
  const nested = spawn(process.execPath, [__filename, 'orphan-owner', flag, marker], { stdio: 'ignore' });
  const closed = once(nested, 'close');
  const descendant = () => fs.readdirSync('/proc').filter(entry => /^\d+$/.test(entry)).find(pid => {
    try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(`descendant-${marker}`); }
    catch (_) { return false; }
  });
  await waitFor(descendant);
  const owned = identity(Number(descendant()));
  assert.equal(owned.group, owned.pid);
  assert.equal(owned.parent, nested.pid);
  fs.writeFileSync(flag, '', { flag: 'wx', mode: 0o600 });
  assert.equal((await closed)[0], 23);
  assert.equal(identity(owned.pid).start, owned.start);
  assert.equal(groupAlive(owned.group), true);
  process.kill(-owned.group, 'SIGTERM');
  await waitFor(() => !groupAlive(owned.group));
  assert.equal(descendant(), undefined);
}

async function main(args) {
  if (args[0] === 'orphan-owner') {
    namespaceMounts();
    assert.equal(args[1], `/tmp/${args[2]}`);
    assert.match(args[2] || '', /^[a-f0-9-]{36}$/);
    const survivor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', `descendant-${args[2]}`],
      { detached: true, stdio: 'ignore' });
    survivor.unref();
    await waitFor(() => fs.existsSync(args[1]));
    return 23;
  }
  verifyConfinement();
  evidenceReady = true;
  stage = 'binary';
  validateBinary(binary);
  stage = 'port-conflict';
  await checkPort();
  stage = 'stock-pair';
  await exerciseStock(2);
  stage = 'stock-single';
  await exerciseStock(1);
  stage = 'namespace-orphan';
  await orphanProbe();
  fs.writeFileSync(`${evidence}/result.json`, JSON.stringify({
    outcome: 'passed', overlap: true, fifoAfterRelease: true, exactCancel: true, exactStop: true,
    siblingCanary: true, rollbackCapacityOne: true, busyPortRefused: true, namespaceOrphanSettled: true,
    liveCgroupQualified: false, realGate: false,
  }) + '\n', { mode: 0o600, flag: 'wx' });
  return 0;
}

if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; }, () => {
  if (evidenceReady) fs.writeFileSync(`${evidence}/failure.json`, JSON.stringify({ stage }) + '\n', { mode: 0o600, flag: 'wx' });
  process.stderr.write(`AE05 disposable failed at ${stage}\n`);
  process.exitCode = 1;
});

module.exports = { verifyConfinement };
