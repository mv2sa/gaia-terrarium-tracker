'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { portMapForSlot, assertPortsAvailable, validateSlotPorts } = require('../scripts/local-ci/ae05/ports');
const { snapshotEnvironment, runSnapshotProcess } = require('../scripts/local-ci/snapshot-process');

jest.mock('@playwright/test', () => ({
  defineConfig: config => config, devices: { 'Desktop Chrome': {} }
}), { virtual: true });

test('slot maps are immutable, exact, distinct and avoid ordinary ports', () => {
  const one = portMapForSlot(1), two = portMapForSlot(2);
  expect(one).toEqual({ VISUAL_TEST_PORT: '3313', ARCADIA_TEST_PORT: '3315',
    EVERGREEN_TEST_PORT: '3317', EVERGREEN_OWNER_TEST_PORT: '3318' });
  expect(Object.values(two)).toEqual(['3323', '3325', '3327', '3328']);
  expect(Object.isFrozen(one) && Object.isFrozen(two)).toBe(true);
  expect(new Set([...Object.values(one), ...Object.values(two), '3303', '3305', '3307', '3308']).size).toBe(12);
  for (const slot of [0, 3, '1', null]) expect(() => portMapForSlot(slot)).toThrow();
});

test('only exact recognized maps are accepted', () => {
  const one = portMapForSlot(1);
  for (const map of [{ ...one, extra: '1' }, { ...one, VISUAL_TEST_PORT: '3323' },
    { ...one, VISUAL_TEST_PORT: 3313 }, {}, Object.create(one), null]) {
    expect(() => validateSlotPorts(map)).toThrow();
  }
  expect(validateSlotPorts({ ...one })).toEqual(one);
});

test('probes each slot on loopback and refuses busy or unknown ports', async () => {
  const probe = jest.fn().mockResolvedValue(undefined);
  await assertPortsAvailable(2, probe);
  expect(probe.mock.calls).toEqual([3323, 3325, 3327, 3328].map(port => [port, '127.0.0.1']));
  await expect(assertPortsAvailable(1, jest.fn().mockRejectedValue(new Error('busy')))).rejects.toThrow('3313 unavailable');
  await expect(assertPortsAvailable(4, probe)).rejects.toThrow('Unknown');
});

test('snapshot applies only validated port maps, without inherited overrides', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae05-ports-'));
  try {
    const candidate = { execution: { node: '/usr/bin/node', browserRoot: '/browsers', launcherDir: '/usr/bin' },
      environment: { PATH: '/usr/bin:/bin', VISUAL_TEST_PORT: '9999' } };
    const make = (name, map) => snapshotEnvironment(candidate, '/origin', path.join(root, name, 'snapshot'), map);
    expect(make('normal').VISUAL_TEST_PORT).toBeUndefined();
    expect(make('slot', portMapForSlot(1))).toEqual(expect.objectContaining(portMapForSlot(1)));
    expect(() => make('bad', { VISUAL_TEST_PORT: '3313' })).toThrow('Invalid AE05');
    expect(() => runSnapshotProcess({ mode: 'diagnostic-native-closeout-v2', slotPorts: portMapForSlot(1) }))
      .toThrow('full gate');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test.each([
  ['../playwright.config', 'VISUAL_TEST_PORT', '3303'],
  ['../playwright.arcadia.config', 'ARCADIA_TEST_PORT', '3305'],
  ['../playwright.evergreen.config', 'EVERGREEN_TEST_PORT', '3307'],
  ['../playwright.evergreen-owner.config', 'EVERGREEN_OWNER_TEST_PORT', '3308']
])('%s binds loopback and retains default port', (file, key, port) => {
  const old = process.env[key];
  delete process.env[key];
  try {
    jest.resetModules();
    const config = require(file);
    expect(config.webServer.command).toContain(`BIND_HOST=127.0.0.1 PORT=${port}`);
    expect(config.webServer.reuseExistingServer).toBe(false);
    expect(config.webServer.url).toContain(`http://127.0.0.1:${port}`);
  } finally { if (old !== undefined) process.env[key] = old; }
});
