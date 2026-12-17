'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createQueueTransport } = require('../scripts/local-ci/queue/transport');
const { serviceCheckoutSupportsReadableId } = require('../scripts/local-ci/queue/profile');
const { readLocalBranch, scanQueueClientProcesses, enableReadableIds } = require('../scripts/local-ci/queue/reconcile');
const { createQueueStore } = require('../scripts/local-ci/queue/store');

const QUEUE_SRC_DIR = path.resolve(__dirname, '../scripts/local-ci/queue');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-queue-transport-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('queue transport accepts readable IDs, passes validated Dagu labels on enqueue, and rejects invalid IDs', async () => {
  const readableId = `pr60-sensor-prune-${'a'.repeat(12)}`, invocations = [];
  let req = { phase: 'submitting', label: 'pr60-v3.25:Sensor/Prune' };
  const transport = createQueueTransport({
    store: { getRequest: () => req },
    profile: { binary: '/bin/dagu', dir: root, config: '/config', workflow: '/workflow' },
    execute: (binary, args, opts, callback) => { invocations.push({ binary, args, opts }); callback(null); }
  });
  expect(await transport.submit(readableId)).toEqual({ ok: true });
  expect(invocations).toHaveLength(2);
  expect(invocations[0].args).toEqual([
    'enqueue', '--config', '/config', '--context', 'local', `--run-id=${readableId}`,
    '--labels=pr=60,label=pr60-v3.25-sensor/prune', '/workflow'
  ]);
  expect(invocations[1].args).toEqual([
    'status', '--config', '/config', '--context', 'local', `--run-id=${readableId}`, '/workflow'
  ]);
  req = { phase: 'cancelled', label: 'pr60-v3.25:Sensor/Prune' };
  expect(await transport.dequeue(readableId)).toEqual({ ok: true });
  expect(invocations[2].args).toEqual([
    'dequeue', '--config', '/config', '--context', 'local', `--dag-run=ci-all:${readableId}`, 'ae-pilot'
  ]);
  req = { phase: 'running', label: 'pr60-v3.25:Sensor/Prune' };
  expect(await transport.stop(readableId)).toEqual({ ok: true });
  expect(invocations[3].args).toEqual([
    'stop', '--config', '/config', '--context', 'local', `--run-id=${readableId}`, '/workflow'
  ]);
  await expect(transport.status('latest')).rejects.toThrow('GAIA_QUEUE_ID_INVALID');
  await expect(transport.submit('bad')).rejects.toThrow('GAIA_QUEUE_ID_INVALID');
  req = { phase: 'submitting', label: null };
  expect(await transport.submit('b'.repeat(32))).toEqual({ ok: true });
  expect(invocations[4].args).not.toContain(expect.stringMatching(/^--labels=/));
});

test('queue transport fails cleanly when enqueue errors or execute throws', async () => {
  const id = `pr12-check-${'c'.repeat(12)}`;
  const req = { phase: 'submitting', label: 'pr12-check' };
  const failing = createQueueTransport({
    store: { getRequest: () => req },
    profile: { binary: '/bin/dagu', dir: root, config: '/config', workflow: '/workflow' },
    execute: (_binary, _args, _opts, callback) => callback(new Error('boom'))
  });
  expect(await failing.submit(id)).toEqual({ ok: false });

  const throwing = createQueueTransport({
    store: { getRequest: () => req },
    profile: { binary: '/bin/dagu', dir: root, config: '/config', workflow: '/workflow' },
    execute: () => { throw new Error('spawn failed'); }
  });
  expect(await throwing.submit(id)).toEqual({ ok: false });
});

test('serviceCheckoutSupportsReadableId verifies exact state.js parity and fails closed otherwise', () => {
  const checkout = path.join(root, 'service');
  const queueDir = path.join(checkout, 'scripts/local-ci/queue');
  fs.mkdirSync(queueDir, { recursive: true, mode: 0o700 });
  expect(serviceCheckoutSupportsReadableId(checkout)).toBe(false);
  const statePath = path.join(queueDir, 'state.js');
  fs.writeFileSync(statePath, fs.readFileSync(path.join(QUEUE_SRC_DIR, 'state.js')), { mode: 0o600 });
  expect(serviceCheckoutSupportsReadableId(checkout)).toBe(true);
  fs.appendFileSync(statePath, '\n// outdated\n');
  expect(serviceCheckoutSupportsReadableId(checkout)).toBe(false);
  fs.unlinkSync(statePath);
  fs.symlinkSync(path.join(QUEUE_SRC_DIR, 'state.js'), statePath);
  expect(serviceCheckoutSupportsReadableId(checkout)).toBe(false);
});

test('readLocalBranch returns the checked-out branch name and null on detached HEAD or non-repo', () => {
  const nonRepo = path.join(root, 'plain');
  fs.mkdirSync(nonRepo, { mode: 0o700 });
  expect(readLocalBranch(nonRepo)).toBeNull();

  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { mode: 0o700 });
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'feat/dagu-readable-run-ids');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'file.txt'), 'ok\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  expect(readLocalBranch(repo)).toBe('feat/dagu-readable-run-ids');
  git('checkout', '-q', '--detach', 'HEAD');
  expect(readLocalBranch(repo)).toBeNull();
});

test('scanQueueClientProcesses ignores dagu daemon, detects live queue readers, and fails closed on unreadable proc', () => {
  const procRoot = path.join(root, 'proc');
  const mkProc = (pid, comm, cmdline, cwdTarget = root) => {
    const dir = path.join(procRoot, String(pid));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'comm'), `${comm}\n`);
    fs.writeFileSync(path.join(dir, 'cmdline'), cmdline);
    fs.symlinkSync(cwdTarget, path.join(dir, 'cwd'));
  };
  const uid = process.getuid();
  const idFn = pid => ({ pid, parent: 1, start: '100', state: 'S' });
  mkProc(200, 'dagu', '/tools/dagu\0start-all\0--config\0/profile/config.yaml\0');
  mkProc(201, 'node', '/usr/bin/node\0/other/app.js\0');
  expect(scanQueueClientProcesses({ procRoot, uid, currentPid: 999, identity: idFn })).toEqual({ status: 'clear', matchedPids: [] });

  mkProc(202, 'node', '/usr/bin/node\0/repo/scripts/local-ci/queue/cli.js\0wait\0' + 'a'.repeat(32) + '\0');
  expect(scanQueueClientProcesses({ procRoot, uid, currentPid: 999, identity: idFn })).toEqual({ status: 'active', matchedPids: [202] });
  fs.rmSync(path.join(procRoot, '202'), { recursive: true, force: true });

  const relQueueDir = path.join(root, 'scripts/local-ci/queue');
  const parentLocalCiDir = path.join(root, 'scripts/local-ci');
  const siblingAe03Dir = path.join(root, 'scripts/local-ci/ae03');
  fs.mkdirSync(relQueueDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(siblingAe03Dir, { recursive: true, mode: 0o700 });
  mkProc(203, 'node', '/usr/bin/node\0cli.js\0cancel\0' + 'a'.repeat(32) + '\0', relQueueDir);
  expect(scanQueueClientProcesses({ procRoot, uid, currentPid: 999, identity: idFn })).toEqual({ status: 'active', matchedPids: [203] });
  fs.rmSync(path.join(procRoot, '203'), { recursive: true, force: true });

  mkProc(204, 'node', '/usr/bin/node\0queue/cli.js\0wait\0' + 'a'.repeat(32) + '\0', parentLocalCiDir);
  expect(scanQueueClientProcesses({ procRoot, uid, currentPid: 999, identity: idFn })).toEqual({ status: 'active', matchedPids: [204] });
  fs.rmSync(path.join(procRoot, '204'), { recursive: true, force: true });

  mkProc(205, 'node', '/usr/bin/node\0../queue/cli.js\0wait\0' + 'a'.repeat(32) + '\0', siblingAe03Dir);
  expect(scanQueueClientProcesses({ procRoot, uid, currentPid: 999, identity: idFn })).toEqual({ status: 'active', matchedPids: [205] });
  fs.rmSync(path.join(procRoot, '205'), { recursive: true, force: true });

  mkProc(206, 'node', '/usr/bin/node\0--require=./queue/store.js\0other.js\0', parentLocalCiDir);
  expect(scanQueueClientProcesses({ procRoot, uid, currentPid: 999, identity: idFn })).toEqual({ status: 'active', matchedPids: [206] });
  fs.rmSync(path.join(procRoot, '206'), { recursive: true, force: true });

  fs.chmodSync(path.join(procRoot, '201', 'cmdline'), 0o000);
  try {
    expect(scanQueueClientProcesses({ procRoot, uid, currentPid: 999, identity: idFn }).status).toBe('unknown');
  } finally {
    fs.chmodSync(path.join(procRoot, '201', 'cmdline'), 0o600);
  }
});

test('enableReadableIds verifies service checkout parity, idle store, and clear readers before committing', () => {
  const common = path.join(root, 'common');
  fs.mkdirSync(common, { mode: 0o700 });
  const store = createQueueStore({ commonDir: common, clock: () => ({ boot: 'boot-1', monotonic: 10, wall: 1000 }) });
  const sha = 'a'.repeat(40);
  const sourcePin = { head: sha, candidateTree: sha, comparisonBase: sha, sourceDigest: sha, policyDigest: sha };
  const candidatePin = { ...sourcePin, dependencyDigest: sha, toolchainDigest: sha, environmentDigest: sha, fingerprint: sha };
  const legacyId = '1'.repeat(32);
  store.reserve({ id: legacyId, kind: 'validate', checkout: '/checkout', expectedBase: sha, sourcePin, candidatePin });
  store.confirm(legacyId);
  store.cancel(legacyId, { reason: 'cancelled' });
  store.noteDequeue(legacyId, 'confirmed');

  const profile = { serviceCheckout: '/service' };
  const outdated = enableReadableIds({
    store, profile, apply: false, supportsReadableId: () => false,
    scanQueueClients: () => ({ status: 'clear', matchedPids: [] })
  });
  expect(outdated).toMatchObject({ ok: true, dryRun: true, canEnable: false, serviceCheckoutReady: false, readersClear: true });
  expect(() => enableReadableIds({
    store, profile, apply: true, supportsReadableId: () => false,
    scanQueueClients: () => ({ status: 'clear', matchedPids: [] })
  })).toThrow('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');

  expect(() => enableReadableIds({
    store, profile, apply: true, supportsReadableId: () => true,
    scanQueueClients: () => ({ status: 'active', matchedPids: [42] })
  })).toThrow('GAIA_QUEUE_READABLE_IDS_CUTOVER_REFUSED');

  // Re-checked inside the store lock: a racing reader detected in beforeCommit still refuses cutover.
  let scanCount = 0;
  expect(() => enableReadableIds({
    store, profile, apply: true, supportsReadableId: () => true,
    scanQueueClients: () => (++scanCount === 1 ? { status: 'clear', matchedPids: [] } : { status: 'active', matchedPids: [77] })
  })).toThrow('GAIA_QUEUE_READABLE_IDS_CUTOVER_REFUSED');
  expect(store.readableIdsEnabled()).toBe(false);

  const dry = enableReadableIds({
    store, profile, apply: false, supportsReadableId: () => true,
    scanQueueClients: () => ({ status: 'clear', matchedPids: [] })
  });
  expect(dry).toMatchObject({ ok: true, dryRun: true, canEnable: true, alreadyEnabled: false });

  const applied = enableReadableIds({
    store, profile, apply: true, supportsReadableId: () => true,
    scanQueueClients: () => ({ status: 'clear', matchedPids: [] })
  });
  expect(applied).toMatchObject({ ok: true, dryRun: false, alreadyEnabled: false, enabled: true });
  expect(store.readableIdsEnabled()).toBe(true);

  const idempotent = enableReadableIds({
    store, profile, apply: true, supportsReadableId: () => true,
    scanQueueClients: () => ({ status: 'clear', matchedPids: [] })
  });
  expect(idempotent).toMatchObject({ ok: true, dryRun: false, alreadyEnabled: true, enabled: true });
});
