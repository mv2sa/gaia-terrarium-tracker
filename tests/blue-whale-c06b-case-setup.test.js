'use strict';

const { prepareOrdinaryCase } = require('./helpers/blue-whale-c06b-case-setup');
const { phaseBudget } = require('./helpers/blue-whale-c06b-profile-budgets');
const { openLoopback, closeLoopbacks, ownedLoopbackCount } = require('./helpers/blue-whale-c06b-profile-http');

test.each([
  ['entries-5000', false],
  ['pattern-512mib', true]
])('ordinary phase ordering preserves %s fixture arguments and setup flags', async (id, baselineMigration) => {
  const workspace = '/private/test-workspace';
  const passphrase = 'fixed private fixture material';
  const expected = new Map([['notes/habitat/config.json', { size: 12, sha256: 'a'.repeat(64) }]]);
  const archive = Object.freeze({ path: '/private/final-archive.zip', size: 256, sha256: 'b'.repeat(64) });
  const fixture = { archive, expected, manifest: { shouldRemainInternal: true } };
  const events = [];
  const environment = { target: 'isolated-http-environment' };
  const makeEnvironment = async (installationRoot, label, options) => {
    events.push(['environment', installationRoot, label, options]);
    return environment;
  };
  const prepareFixture = async (...args) => {
    events.push(['fixture', ...args.slice(0, 3)]);
    expect(args[3]).toBe(phase);
    return fixture;
  };
  const phase = async (name, action) => {
    expect(phaseBudget(id, name)).toBe(120000);
    events.push(['phase-start', name]);
    const result = await action();
    events.push(['phase-settled', name]);
    return result;
  };
  const attachStorageObserver = (...args) => events.push(['storage', ...args]);
  const prepareTarget = value => events.push(['target', value]);

  const result = await prepareOrdinaryCase({ id, workspace, passphrase, baselineMigration, phase,
    makeEnvironment, prepareFixture, attachStorageObserver, prepareTarget,
    closeOwnedServers: async () => { events.push(['unexpected-close']); } });

  expect(result).toEqual({ environment, fixture });
  expect(events.map(event => event[0])).toEqual([
    'phase-start', 'environment', 'phase-settled', 'fixture', 'storage', 'target'
  ]);
  expect(events[0][1]).toBe('compose-isolated-http-restore-environment');
  expect(events[1]).toEqual(['environment', `${workspace}/installation`, id,
    { interruptAfterSecondWrite: baselineMigration, baselineMigration }]);
  expect(events[3].slice(1)).toEqual([id, workspace, passphrase]);
  expect(events[4]).toEqual(['storage', environment, archive.path, workspace]);
  expect(events[5]).toEqual(['target', environment]);
  expect(result.fixture.archive).toBe(archive);
  expect([...result.fixture.expected.entries()]).toEqual([...expected.entries()]);
  expect(events.some(event => event[0] === 'unexpected-close')).toBe(false);
});

test('fixture failure after opening a real owned loopback triggers coordinator teardown', async () => {
  const events = [];
  const primary = new Error('injected fixture setup failure');
  const phase = async (_name, action) => action();
  const makeEnvironment = async () => {
    const app = await openLoopback((_request, response) => response.end('owned test listener'));
    events.push(['listener-opened', app]);
    return { app };
  };
  const prepareFixture = async () => {
    events.push(['fixture-failed']);
    throw primary;
  };
  const closeOwnedServers = jest.fn(async () => {
    events.push(['owned-close']);
    return closeLoopbacks();
  });

  try {
    await expect(prepareOrdinaryCase({ id: 'entries-5000', workspace: '/private/fixture-failure',
      passphrase: 'fixture secret', baselineMigration: false, phase, makeEnvironment, prepareFixture,
      attachStorageObserver() { throw new Error('must not attach without archive'); },
      prepareTarget() { throw new Error('must not prepare target without archive'); },
      closeOwnedServers })).rejects.toBe(primary);
    expect(events.map(event => event[0])).toEqual(['listener-opened', 'fixture-failed', 'owned-close']);
    expect(closeOwnedServers).toHaveBeenCalledTimes(1);
    expect(ownedLoopbackCount()).toBe(0);
  } finally { await closeLoopbacks(); }
});
