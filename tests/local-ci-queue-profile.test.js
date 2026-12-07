'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { PIN } = require('../scripts/local-ci/ae02/profile');
const { DEFAULT_PORT, DEFAULT_TAILSCALE_PORT, QUEUE_NAME, DAG_NAME, PASSWORD_FILE_NAME,
  validateProfileSchema, templates, loadProfile, renderSystemdUnit, initProfile, createQueueTransport,
  probeDaemon } = require('../scripts/local-ci/queue/profile');

let root, store, options;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-queue-'));
  const checkout = path.join(root, 'checkout'), scratch = path.join(root, 'scratch');
  fs.mkdirSync(path.join(checkout, 'scripts/local-ci/queue'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(checkout, 'scripts/local-ci/queue/cli.js'), '', { mode: 0o600 });
  fs.mkdirSync(scratch, { mode: 0o700 });
  store = { directory: path.join(root, 'store'), commonDir: root };
  options = { store, binary: '/usr/bin/dagu', serviceCheckout: checkout, scratchParent: scratch,
    homeDir: root, verifyBinary: jest.fn(), resolveCommonDir: () => root };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('initializes and verifies private templates without exposing credentials', () => {
  const result = initProfile({ ...options, username: 'user_0123456789abcdef', password: 'secret_0123456789abcdefghijklmnop' });
  expect(result.port).toBe(DEFAULT_PORT);
  expect(result.tailscalePort).toBe(DEFAULT_TAILSCALE_PORT);
  expect(JSON.stringify(result)).not.toMatch(/user_0123456789abcdef|secret_0123456789abcdefghijklmnop/);
  expect(result.tailscaleServeCommand).toBe('tailscale serve --bg --https=8445 http://127.0.0.1:8845');
  const loaded = loadProfile(store, options);
  expect(loaded.identity).toBe(result.identity);
  expect(loaded.sha256).toBe(PIN);
  expect(loaded.passwordFile).toBe(path.join(result.profileDir, PASSWORD_FILE_NAME));
  expect(fs.statSync(loaded.passwordFile).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(loaded.workflow, 'utf8')).toContain(`queue: ${QUEUE_NAME}\n`);
  expect(fs.readFileSync(loaded.workflow, 'utf8')).not.toMatch(/^name:/m);
  expect(path.basename(loaded.workflow)).toBe(`${DAG_NAME}.yaml`);
  expect(result.systemdUnit).toContain('KillMode=control-group');
  expect(result.systemdUnit).toContain('ConditionUser=!root');
  expect(() => renderSystemdUnit({ binary: '/bin/dagu', configPath: '/config',
    profileDir: '/profile', homeDir: '/root' })).toThrow('GAIA_QUEUE_PROFILE_OWNER');
  expect(result.systemdUnit).not.toMatch(/PrivateTmp|MemoryDenyWriteExecute|Delegate=yes/);
  expect(() => initProfile(options)).toThrow('GAIA_QUEUE_PROFILE_EXISTS');
});

test('schema rejects malformed and unsafe values', () => {
  initProfile(options);
  const profile = JSON.parse(fs.readFileSync(path.join(store.directory, 'profile/profile.json')));
  expect(() => validateProfileSchema(profile)).not.toThrow();
  for (const update of [{ port: 1023 }, { username: 'short' }, { sha256: 'wrong' },
    { binary: '/tmp/unsafe path' }, { extra: true }]) {
    expect(() => validateProfileSchema({ ...profile, ...update })).toThrow('GAIA_QUEUE_PROFILE_SCHEMA');
  }
  expect(() => templates('/unsafe path', profile)).toThrow();
  expect(() => renderSystemdUnit({ binary: '/unsafe path' })).toThrow();
});

test('rejects tampering, incorrect scope and unexpected DAG entries', () => {
  const result = initProfile(options);
  expect(() => loadProfile(store, { ...options, resolveCommonDir: () => '/other' })).toThrow('GAIA_QUEUE_PROFILE_SCOPE');
  const wiki = path.join(result.profileDir, 'dags/wiki');
  fs.mkdirSync(wiki, { mode: 0o700 });
  expect(() => loadProfile(store, options)).not.toThrow();
  fs.writeFileSync(path.join(wiki, 'bad'), '');
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_TEMPLATE');
  fs.rmSync(wiki, { recursive: true });
  fs.appendFileSync(result.config, 'unexpected: true\n');
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_TEMPLATE');
});

test('rejects invalid credentials and invalid tailscale port', () => {
  expect(() => initProfile({ ...options, password: 'bad_secret' })).toThrow('GAIA_QUEUE_PROFILE_PASSWORD');
  expect(() => initProfile({ ...options, tailscalePort: 80 })).toThrow('GAIA_QUEUE_PROFILE_SCHEMA');
  const result = initProfile(options);
  fs.writeFileSync(path.join(result.profileDir, PASSWORD_FILE_NAME), 'bad');
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_PASSWORD');
});

test('transports restrict mutations while allowing status in any existing phase', async () => {
  const id = 'a'.repeat(32), calls = [];
  let phase = 'submitting';
  const transport = createQueueTransport({ store: { getRequest: () => phase ? { phase } : null },
    profile: { binary: '/bin/dagu', dir: root, config: '/config', workflow: '/workflow' },
    execute: (binary, args, opts, callback) => { calls.push(args[0]); callback(null); } });
  expect(await transport.submit(id)).toEqual({ ok: true });
  expect(calls).toEqual(['enqueue', 'status']);
  phase = 'queued';
  expect(await transport.status(id)).toEqual({ ok: true });
  await expect(transport.submit(id)).rejects.toThrow('GAIA_QUEUE_TRANSPORT_PHASE');
  phase = 'stale-base';
  expect(await transport.dequeue(id)).toEqual({ ok: true });
  phase = 'running';
  expect(await transport.stop(id)).toEqual({ ok: true });
  phase = null;
  await expect(transport.status(id)).rejects.toThrow('GAIA_QUEUE_TRANSPORT_PHASE');
});

test('daemon probe handles connection and refusal', async () => {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  expect(await probeDaemon({ port })).toBe(true);
  await new Promise(resolve => server.close(resolve));
  expect(await probeDaemon({ port })).toBe(false);
});
