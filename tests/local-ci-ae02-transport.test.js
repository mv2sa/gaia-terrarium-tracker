'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createTransport } = require('../scripts/local-ci/ae02/transport');
const { templates, loadProfile, PIN } = require('../scripts/local-ci/ae02/profile');
const { createAdmissionStore } = require('../scripts/local-ci/ae02/store');
const { snapshotFixtureDirectory } = require('./helpers/local-ci-snapshot-fixture');

const id = 'a'.repeat(32);
const profile = { binary: '/owned/dagu', config: '/owned/config', workflow: '/owned/probe', dir: '/owned', port: 1234 };
const metadata = { binary: '/owned/dagu', sha256: PIN, port: 2400, username: 'u'.repeat(24),
  password: 'p'.repeat(48), workerCheckout: '/owned/worker' };

test('uses fixed exact scoped argv and checks exact status after enqueue', async () => {
  const execute = jest.fn((binary, args, options, callback) => callback(null, 'untrusted output'));
  const load = jest.fn(() => profile);
  const transport = createTransport({ store: {}, load, execute });
  const enqueue = transport.prepareSubmit();
  expect(execute).not.toHaveBeenCalled();
  expect(await enqueue(id)).toEqual({ ok: true, code: 'AE02_TRANSPORT_OK' });
  expect(execute.mock.calls[0][1]).toEqual(['enqueue', '--config', profile.config, '--context', 'local', `--run-id=${id}`, profile.workflow]);
  expect(execute.mock.calls[1][1]).toEqual(['status', '--config', profile.config, '--context', 'local', `--run-id=${id}`, profile.workflow]);
  expect(load).toHaveBeenCalledTimes(1);
  expect(await transport.dequeue(id)).toEqual({ ok: true, code: 'AE02_TRANSPORT_OK' });
  expect(execute.mock.calls[2][1]).toEqual(['dequeue', '--config', profile.config, '--context', 'local', `--dag-run=probe:${id}`, 'ae-pilot']);
  expect(execute.mock.calls[0][2].env).not.toHaveProperty('DAG_RUN_ID');
  expect(JSON.stringify(execute.mock.calls)).not.toContain('Authorization');
  expect(execute.mock.calls[0][2].killSignal).toBe('SIGKILL');
});

test('failure and nonzero status are unknown and never expose process output', async () => {
  const execute = jest.fn((binary, args, options, callback) => callback(args[0] === 'status' ? new Error('secret') : null, 'secret'));
  const transport = createTransport({ store: {}, load: () => profile, execute });
  expect(await transport.prepareSubmit()(id)).toEqual({ ok: false, code: 'AE02_TRANSPORT_UNKNOWN' });
  expect(execute).toHaveBeenCalledTimes(2);
  const failed = createTransport({ store: {}, load: () => profile, execute: (a, b, c, cb) => cb(new Error('secret')) });
  expect(await failed.dequeue(id)).toEqual({ ok: false, code: 'AE02_TRANSPORT_UNKNOWN' });
  await expect(failed.dequeue('../bad')).rejects.toThrow('AE02_INVALID_ID');
});

test('nonzero enqueue does not run status or retry', async () => {
  const execute = jest.fn((a, b, c, cb) => cb(new Error('failure')));
  const enqueue = createTransport({ store: {}, load: () => profile, execute }).prepareSubmit();
  expect(await enqueue(id)).toEqual({ ok: false, code: 'AE02_TRANSPORT_UNKNOWN' });
  expect(execute).toHaveBeenCalledTimes(1);
});

test('failed profile preparation does not spawn', () => {
  const execute = jest.fn();
  const transport = createTransport({ store: {}, load: () => { throw new Error('AE02_PROFILE_UNSAFE'); }, execute });
  expect(() => transport.prepareSubmit()).toThrow('AE02_PROFILE_UNSAFE');
  expect(execute).not.toHaveBeenCalled();
});

test('template has one fixed non-authorizing workflow and pinned binary digest', () => {
  const output = templates('/owned/profile', metadata);
  expect(output.workflow).toContain('/usr/bin/node /owned/worker/scripts/local-ci/ae02/cli.js probe-run');
  expect(output.workflow).toContain('  - id: probe');
  expect(output.config).toContain('host: 127.0.0.1\n');
  expect(output.config).toContain('run_dags: false');
  expect(templates('/owned/profile', { ...metadata })).toEqual(output);
  expect(() => templates('/unsafe/path with space', metadata)).toThrow('AE02_PROFILE_PATH');
  expect(() => templates('/owned/profile', { ...metadata, workerCheckout: '/bad;command' })).toThrow('AE02_PROFILE_PATH');
  expect(() => templates('/owned/profile', { ...metadata, password: 'bad' })).toThrow('AE02_PROFILE_SCHEMA');
  expect(PIN).toHaveLength(64);
});

test('private profile rejects mutations, hardlinks and wrong worker scope', () => {
  const { directory: root, cleanup } = snapshotFixtureDirectory();
  try {
    const store = { directory: path.join(root, 'store') };
    const dir = path.join(store.directory, 'profile');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const sub of ['dags', 'data', 'logs', 'proc', 'queue']) fs.mkdirSync(path.join(dir, sub), { mode: 0o700 });
    const workerCheckout = path.join(root, 'worker');
    fs.mkdirSync(path.join(workerCheckout, 'scripts/local-ci/ae02'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(workerCheckout, 'scripts/local-ci/ae02/cli.js'), '', { mode: 0o600 });
    const data = { ...metadata, workerCheckout };
    const rendered = templates(dir, data);
    const put = (name, content) => fs.writeFileSync(path.join(dir, name), content, { mode: 0o600 });
    put('profile.json', JSON.stringify(data));
    put('config.yaml', rendered.config);
    put('base.yaml', rendered.base);
    put('dags/probe.yaml', rendered.workflow);
    const seams = { createStore: () => store, verifyBinary: jest.fn() };
    expect(loadProfile(store, seams).workflow).toBe(path.join(dir, 'dags/probe.yaml'));
    expect(() => loadProfile(store, { ...seams, createStore: () => ({ directory: '/wrong' }) })).toThrow('AE02_WORKER_SCOPE');
    fs.appendFileSync(path.join(dir, 'dags/probe.yaml'), '# mutation\n');
    expect(() => loadProfile(store, seams)).toThrow('AE02_PROFILE_TEMPLATE');
    fs.linkSync(path.join(dir, 'config.yaml'), path.join(dir, 'link'));
    expect(() => loadProfile(store, seams)).toThrow('AE02_PROFILE_UNSAFE');
  } finally { cleanup(); }
});

test('rejects writable linked worker ancestry before checking Git scope', () => {
  const { directory: root, cleanup } = snapshotFixtureDirectory();
  try {
    const repo = path.join(root, 'repo');
    const ancestor = path.join(root, 'workers');
    const workerCheckout = path.join(ancestor, 'worker');
    fs.mkdirSync(repo, { mode: 0o700 });
    fs.mkdirSync(ancestor, { mode: 0o700 });
    const env = { PATH: '/usr/bin:/bin', HOME: root, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
    const git = (...args) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-C', repo, ...args], { env });
    git('init', '-q');
    fs.chmodSync(path.join(repo, '.git'), 0o700);
    git('commit', '--quiet', '--allow-empty', '-m', 'fixture');
    git('worktree', 'add', '--quiet', '--detach', workerCheckout);
    fs.chmodSync(workerCheckout, 0o700);
    fs.mkdirSync(path.join(workerCheckout, 'scripts/local-ci/ae02'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(workerCheckout, 'scripts/local-ci/ae02/cli.js'), '', { mode: 0o600 });
    const store = createAdmissionStore({ cwd: repo });
    const dir = path.join(store.directory, 'profile');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const sub of ['dags', 'data', 'logs', 'proc', 'queue']) fs.mkdirSync(path.join(dir, sub), { mode: 0o700 });
    const data = { ...metadata, workerCheckout };
    const rendered = templates(dir, data);
    for (const [name, content] of Object.entries({ 'profile.json': JSON.stringify(data),
      'config.yaml': rendered.config, 'base.yaml': rendered.base, 'dags/probe.yaml': rendered.workflow })) {
      fs.writeFileSync(path.join(dir, name), content, { mode: 0o600 });
    }
    const createStore = jest.fn(createAdmissionStore);
    const seams = { createStore, verifyBinary: jest.fn() };
    expect(loadProfile(store, seams).workflow).toBe(path.join(dir, 'dags/probe.yaml'));
    expect(createStore).toHaveBeenCalledTimes(1);
    expect(fs.statSync(ancestor).uid).toBe(process.getuid());
    fs.chmodSync(ancestor, 0o720);
    expect(() => loadProfile(store, seams)).toThrow('AE02_WORKER_PATH');
    expect(createStore).toHaveBeenCalledTimes(1);
  } finally { cleanup(); }
});
