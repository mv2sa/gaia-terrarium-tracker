'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { templates, PIN } = require('../scripts/local-ci/ae05/dagu-profile');
const { createIngress, requestOutcome } = require('../scripts/local-ci/ae05/dagu-bridge');
const { verifyConfinement } = require('./helpers/local-ci-ae05-disposable');

const options = { port: 19872, capacity: 2, bridgeAddress: '/tmp/private/socket',
  workerEntry: '/tmp/worker/scripts/local-ci/ae05/cli.js',
  username: 'disposable_user_1234', password: 'disposable_password_1234' };

test('profile is fixed, loopback-only, and explicitly capacity one or two', () => {
  const result = templates('/tmp/profile', options);
  expect(result.config).toContain('host: 127.0.0.1\n');
  expect(result.config).toContain('max_concurrency: 2\n');
  expect(result.workflow).toContain('/usr/bin/node /tmp/worker/scripts/local-ci/ae05/cli.js dagu-worker /tmp/private/socket');
  expect(templates('/tmp/profile', { ...options, capacity: 1 }).config).toContain('max_concurrency: 1\n');
  expect(() => templates('/tmp/profile', { ...options, capacity: 3 })).toThrow();
  expect(() => templates('/tmp/profile', { ...options, workerEntry: '/tmp/other' })).toThrow();
  expect(PIN).toMatch(/^[0-9a-f]{64}$/);
});

test('disposable launcher refuses before using the host transport without explicit opt-in', () => {
  const old = process.env.AE05_DISPOSABLE_OPT_IN;
  delete process.env.AE05_DISPOSABLE_OPT_IN;
  try { expect(verifyConfinement).toThrow(); }
  finally { if (old !== undefined) process.env.AE05_DISPOSABLE_OPT_IN = old; }
});

test('bridge passes only IDs and bounded final outcomes, with independent workers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae05-bridge-'));
  fs.mkdirSync(path.join(dir, 'private'), { mode: 0o700 });
  const fd = fs.openSync(dir, 'r');
  const address = `/proc/self/fd/${fd}/private/socket`;
  const pending = new Map();
  const { promise: registered, resolve: bothRegistered } = Promise.withResolvers();
  const bridge = createIngress({ address, onRun: id => new Promise(resolve => {
    pending.set(id, resolve);
    if (pending.size === 2) bothRegistered();
  }) });
  try {
    await bridge.listen();
    const a = 'a'.repeat(32), b = 'b'.repeat(32);
    const first = requestOutcome(address, a);
    const second = requestOutcome(address, b);
    await registered;
    expect([...pending.keys()].sort()).toEqual([a, b]);
    expect(await requestOutcome(address, a)).toBe('refused');
    await expect(requestOutcome(address, 'not-an-id')).rejects.toThrow('AE05_BRIDGE_ID');
    pending.get(b)('passed');
    expect(await second).toBe('passed');
    pending.get(a)({ secret: 'never returned' });
    expect(await first).toBe('unknown');
  } finally {
    await bridge.close();
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
