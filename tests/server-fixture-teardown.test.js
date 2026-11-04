'use strict';

const fs = require('fs');
const path = require('path');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');

function deferred() {
  let resolve;
  const promise = new Promise(settle => { resolve = settle; });
  return { promise, resolve };
}

function loadFixtureHooks(lifecycle) {
  const afterAllCallbacks = [], beforeEachCallbacks = [];
  const envKeys = ['NOTES_DIR', 'TIMELAPSE_DIR', 'TIMELAPSE_HOST_DIR', 'PUBLIC_DIR'];
  const previousEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const afterAllSpy = jest.spyOn(global, 'afterAll').mockImplementation(callback => afterAllCallbacks.push(callback));
  const beforeEachSpy = jest.spyOn(global, 'beforeEach').mockImplementation(callback => beforeEachCallbacks.push(callback));
  const serverModulePath = path.resolve(__dirname, '../server.js');
  let helpers;
  jest.doMock(serverModulePath, () => ({ __runtimeContext: { lifecycle } }));
  try {
    jest.isolateModules(() => { helpers = require('./server/helpers'); });
    helpers.installServerTestHooks({
      primaryDir: helpers.primaryNotesDir,
      photosDir: path.join(helpers.primaryNotesDir, 'photos'),
      secondaryPhotosDir: path.join(helpers.testTempDir, 'secondary', 'photos'),
      obsDir: path.join(helpers.primaryNotesDir, 'observations'),
      secondaryObsDir: path.join(helpers.testTempDir, 'secondary', 'observations'),
      stagingDir: path.join(helpers.testTempDir, 'notes', 'staging_photos')
    });
  } finally {
    afterAllSpy.mockRestore();
    beforeEachSpy.mockRestore();
    jest.dontMock(serverModulePath);
    jest.dontMock('child_process');
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
  return { helpers, afterAllCallbacks, beforeEachCallbacks };
}

describe('shared server fixture teardown', () => {
  test('awaits the existing shutdown promise before deleting the fixture, including an already-stopping runtime', async () => {
    const work = deferred();
    const lifecycle = createRuntimeLifecycle({ timeoutMs: 1000, cancelReserveMs: 100 });
    const operation = lifecycle.run('fixture-held-operation', () => work.promise);
    const shutdown = jest.spyOn(lifecycle, 'shutdown');
    const alreadyStopping = lifecycle.shutdown('pre-existing-shutdown');
    const { helpers, afterAllCallbacks, beforeEachCallbacks } = loadFixtureHooks(lifecycle);

    expect(afterAllCallbacks).toHaveLength(1);
    expect(beforeEachCallbacks).toHaveLength(1);
    const fixturePath = helpers.testTempDir;
    const teardown = afterAllCallbacks[0]();
    expect(shutdown).toHaveBeenCalledTimes(2);
    expect(shutdown.mock.results[1].value).toBe(alreadyStopping);
    expect(fs.existsSync(fixturePath)).toBe(true);

    work.resolve();
    await expect(teardown).resolves.toMatchObject({ status: 'drained' });
    await operation;
    expect(fs.existsSync(fixturePath)).toBe(false);
  });

  test('preserves the fixture and fails teardown when runtime resource cleanup fails', async () => {
    const lifecycle = createRuntimeLifecycle({ timeoutMs: 1000, cancelReserveMs: 100 });
    lifecycle.registerResource('fixture-cleanup-failure', () => ({ status: 500 }));
    const { helpers, afterAllCallbacks } = loadFixtureHooks(lifecycle);
    expect(afterAllCallbacks).toHaveLength(1);
    const fixturePath = helpers.testTempDir;

    try {
      await expect(afterAllCallbacks[0]()).rejects.toThrow(/shutdown failed.*fixture-cleanup-failure/);
      expect(fs.existsSync(fixturePath)).toBe(true);
    } finally {
      fs.rmSync(fixturePath, { recursive: true, force: true });
    }
  });

  test('preserves the fixture and reports pending work when shutdown times out', async () => {
    const work = deferred();
    let nextTimerId = 0;
    const timers = new Map();
    const lifecycle = createRuntimeLifecycle({ timeoutMs: 50, cancelReserveMs: 10,
      setTimeoutFn: (callback, delay) => {
        const timer = { callback, delay, active: true };
        const id = ++nextTimerId;
        timers.set(id, timer);
        return id;
      },
      clearTimeoutFn: id => { if (timers.has(id)) timers.get(id).active = false; }
    });
    const operation = lifecycle.run('fixture-pending-operation', () => work.promise);
    const { helpers, afterAllCallbacks } = loadFixtureHooks(lifecycle);
    expect(afterAllCallbacks).toHaveLength(1);
    const fixturePath = helpers.testTempDir;
    const teardown = afterAllCallbacks[0]();
    const deadline = [...timers.values()].find(timer => timer.active && timer.delay === 50);
    expect(deadline).toBeDefined();
    deadline.callback();

    try {
      await expect(teardown).rejects.toThrow(/shutdown timed_out; pending: fixture-pending-operation/);
      expect(fs.existsSync(fixturePath)).toBe(true);
      expect([...timers.values()].some(timer => timer.active)).toBe(false);
    } finally {
      work.resolve();
      await operation;
      fs.rmSync(fixturePath, { recursive: true, force: true });
    }
  });
});
