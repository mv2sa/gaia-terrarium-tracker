'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createQueueTransport } = require('../scripts/local-ci/queue/transport');
const { serviceCheckoutSupportsReadableId } = require('../scripts/local-ci/queue/profile');
const { readLocalBranch } = require('../scripts/local-ci/queue/reconcile');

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
