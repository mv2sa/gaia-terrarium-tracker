'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('../lib/server-wiring/report-execution-group', () => ({
  createReportExecutionGroup: jest.fn()
}));

jest.mock('../lib/server-wiring/sensor-authority-group', () => {
  const actual = jest.requireActual('../lib/server-wiring/sensor-authority-group');
  return { ...actual, createSensorAuthorityGroup: jest.fn() };
});

const { createReportExecutionGroup } = require('../lib/server-wiring/report-execution-group');
const { createSensorAuthorityGroup } = require('../lib/server-wiring/sensor-authority-group');
const actualCreateSensorAuthorityGroup = jest.requireActual('../lib/server-wiring/sensor-authority-group').createSensorAuthorityGroup;
const { createLivenessHarness } = require('./helpers/report-liveness-harness');

let groupStates;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function captureReportResources(options) {
  return {
    root: path.dirname(options.notesDir),
    fixtureRoot: path.dirname(options.dbPath),
    dbPath: options.dbPath
  };
}

function mockReportExecutor(executor) {
  const resources = {};
  createReportExecutionGroup.mockImplementation(options => {
    Object.assign(resources, captureReportResources(options));
    return executor;
  });
  return resources;
}

function createSiblingCanary() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-v10-liveness-canary-'));
  const marker = path.join(directory, 'unrelated-canary.txt');
  fs.writeFileSync(marker, 'synthetic sibling canary');
  return { directory, marker };
}

function removeFreshOwnedDirectory(directory, prefix) {
  if (!directory || path.dirname(directory) !== os.tmpdir() || !path.basename(directory).startsWith(prefix)) return;
  if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true, force: true });
}

async function disposeTestHarness({ harness, resources = {}, groupState, canaryDirectory }) {
  harness?.releaseHeldLatest?.();
  if (harness?.server?.listening) {
    harness.server.closeAllConnections();
    await new Promise((resolve, reject) => {
      harness.server.close(error => error ? reject(error) : resolve());
    });
  }

  if (groupState?.close) await groupState.close();
  const mainDb = harness?.mainDb || groupState?.mainDb;
  if (mainDb?.open) await mainDb.close();

  removeFreshOwnedDirectory(harness?.v9Fixture?.tempDir || resources.fixtureRoot, 'v10-migration-test-');
  removeFreshOwnedDirectory(harness?.root || resources.root, 'reports-v10-liveness-');
  removeFreshOwnedDirectory(canaryDirectory, 'reports-v10-liveness-canary-');
}

beforeEach(() => {
  createReportExecutionGroup.mockReset();
  createSensorAuthorityGroup.mockReset();
  groupStates = [];

  createSensorAuthorityGroup.mockImplementation(options => {
    const group = actualCreateSensorAuthorityGroup(options);
    const state = { group, mainDb: null };
    const open = group.service.open.bind(group.service);
    group.service.open = (...args) => {
      const database = open(...args);
      state.mainDb = database;
      return database;
    };
    const close = group.close;
    state.close = jest.fn(() => close());
    state.harnessGroup = { ...group, close: state.close };
    groupStates.push(state);
    return state.harnessGroup;
  });
});

test('waits for executor settlement before releasing only owned roots', async () => {
  const stopStarted = deferred();
  const stopGate = deferred();
  const executor = {
    stop: jest.fn(() => {
      stopStarted.resolve();
      return stopGate.promise;
    })
  };
  const resources = mockReportExecutor(executor);
  let harness;
  let canary;
  let cleanupPromise;
  let cleanupOutcome;
  let removeSpy;

  try {
    harness = await createLivenessHarness({ backingHistoryDays: 1 });
    Object.assign(resources, {
      root: harness.root,
      fixtureRoot: harness.v9Fixture.tempDir,
      dbPath: harness.v9Fixture.dbPath
    });
    canary = createSiblingCanary();
    removeSpy = jest.spyOn(fs, 'rmSync');

    cleanupPromise = harness.cleanup();
    cleanupOutcome = cleanupPromise.then(
      value => ({ status: 'resolved', value }),
      error => ({ status: 'rejected', error })
    );
    await stopStarted.promise;

    expect(harness.server.listening).toBe(false);
    expect(executor.stop).toHaveBeenCalledTimes(1);
    expect(groupStates[0].close).not.toHaveBeenCalled();
    expect(groupStates[0].mainDb.open).toBe(true);
    expect(fs.existsSync(resources.root)).toBe(true);
    expect(fs.existsSync(resources.fixtureRoot)).toBe(true);
    expect(fs.existsSync(resources.dbPath)).toBe(true);
    expect(removeSpy.mock.calls.some(([target]) => target === resources.root || target === resources.fixtureRoot)).toBe(false);
    expect(fs.existsSync(canary.marker)).toBe(true);

    stopGate.resolve();
    expect(await cleanupOutcome).toEqual({ status: 'resolved', value: undefined });
    expect(groupStates[0].close).toHaveBeenCalledTimes(1);
    expect(groupStates[0].mainDb.open).toBe(false);
    expect(fs.existsSync(resources.root)).toBe(false);
    expect(fs.existsSync(resources.fixtureRoot)).toBe(false);
    expect(removeSpy.mock.calls.some(([target]) => target === resources.root)).toBe(true);
    expect(removeSpy.mock.calls.some(([target]) => target === resources.fixtureRoot)).toBe(true);
    expect(fs.existsSync(canary.marker)).toBe(true);
  } finally {
    stopGate.resolve();
    if (cleanupPromise) await cleanupPromise.then(() => undefined, () => undefined);
    await disposeTestHarness({ harness, resources, groupState: groupStates[0], canaryDirectory: canary?.directory });
    removeSpy?.mockRestore();
  }
}, 30000);

test('stops the executor before setup-error cleanup and preserves the initialization error', async () => {
  const stopStarted = deferred();
  const stopGate = deferred();
  const primaryError = new Error('synthetic warmup failure');
  const executor = {
    stop: jest.fn(() => {
      stopStarted.resolve();
      return stopGate.promise;
    })
  };
  const resources = mockReportExecutor(executor);
  const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(primaryError);
  let setupOutcome;

  try {
    setupOutcome = createLivenessHarness({ backingHistoryDays: 1, warmup: true }).then(
      harness => ({ harness }),
      error => ({ error })
    );

    const firstSettlement = await Promise.race([
      stopStarted.promise.then(() => ({ kind: 'stop-started' })),
      setupOutcome.then(outcome => ({ kind: 'setup-settled', outcome }))
    ]);
    expect(firstSettlement.kind).toBe('stop-started');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(executor.stop).toHaveBeenCalledTimes(1);
    expect(groupStates[0].close).not.toHaveBeenCalled();
    expect(groupStates[0].mainDb.open).toBe(true);
    expect(fs.existsSync(resources.root)).toBe(true);
    expect(fs.existsSync(resources.fixtureRoot)).toBe(true);
    expect(fs.existsSync(resources.dbPath)).toBe(true);

    stopGate.resolve();
    const outcome = await setupOutcome;
    expect(outcome.error).toBe(primaryError);
    expect(groupStates[0].close).toHaveBeenCalledTimes(1);
    expect(groupStates[0].mainDb.open).toBe(false);
    expect(fs.existsSync(resources.root)).toBe(false);
    expect(fs.existsSync(resources.fixtureRoot)).toBe(false);
  } finally {
    stopGate.resolve();
    if (setupOutcome) {
      const outcome = await setupOutcome;
      if (outcome.harness) await outcome.harness.cleanup().then(() => undefined, () => undefined);
    }
    await disposeTestHarness({ resources, groupState: groupStates[0] });
    fetchSpy.mockRestore();
  }
}, 30000);

test('retains roots and surfaces an executor stop rejection', async () => {
  const stopError = new Error('synthetic executor stop failure');
  const groupCloseError = new Error('synthetic sensor authority close failure');
  const executor = { stop: jest.fn(() => Promise.reject(stopError)) };
  const resources = mockReportExecutor(executor);
  let harness;

  try {
    harness = await createLivenessHarness({ backingHistoryDays: 1 });
    Object.assign(resources, {
      root: harness.root,
      fixtureRoot: harness.v9Fixture.tempDir,
      dbPath: harness.v9Fixture.dbPath
    });

    const cleanupOutcome = await harness.cleanup().then(
      () => ({ status: 'resolved' }),
      error => ({ status: 'rejected', error })
    );
    expect(cleanupOutcome.status).toBe('rejected');
    expect(cleanupOutcome.error).toBe(stopError);
    expect(executor.stop).toHaveBeenCalledTimes(1);
    expect(groupStates[0].close).not.toHaveBeenCalled();
    expect(groupStates[0].mainDb.open).toBe(true);
    expect(fs.existsSync(resources.root)).toBe(true);
    expect(fs.existsSync(resources.fixtureRoot)).toBe(true);
    expect(fs.existsSync(resources.dbPath)).toBe(true);

    executor.stop.mockResolvedValue(undefined);
    groupStates[0].close.mockImplementationOnce(() => Promise.reject(groupCloseError));
    const closeOutcome = await harness.cleanup().then(
      () => ({ status: 'resolved' }),
      error => ({ status: 'rejected', error })
    );
    expect(closeOutcome.status).toBe('rejected');
    expect(closeOutcome.error).toBe(groupCloseError);
    expect(groupStates[0].mainDb.open).toBe(true);
    expect(fs.existsSync(resources.root)).toBe(true);
    expect(fs.existsSync(resources.fixtureRoot)).toBe(true);
  } finally {
    await disposeTestHarness({ harness, resources, groupState: groupStates[0] });
  }
}, 30000);

test('retains resources and reports both setup and stop failures', async () => {
  const primaryError = new Error('synthetic warmup failure');
  const stopError = new Error('synthetic executor stop failure');
  const executor = { stop: jest.fn(() => Promise.reject(stopError)) };
  const resources = mockReportExecutor(executor);
  const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(primaryError);
  let setupOutcome;

  try {
    setupOutcome = createLivenessHarness({ backingHistoryDays: 1, warmup: true }).then(
      harness => ({ harness }),
      error => ({ error })
    );
    const outcome = await setupOutcome;

    expect(outcome.error).toBeInstanceOf(AggregateError);
    expect(outcome.error.errors).toContain(primaryError);
    expect(outcome.error.errors).toContain(stopError);
    expect(outcome.error.cause).toBe(primaryError);
    expect(executor.stop).toHaveBeenCalledTimes(1);
    expect(groupStates[0].close).not.toHaveBeenCalled();
    expect(groupStates[0].mainDb.open).toBe(true);
    expect(fs.existsSync(resources.root)).toBe(true);
    expect(fs.existsSync(resources.fixtureRoot)).toBe(true);
    expect(fs.existsSync(resources.dbPath)).toBe(true);
  } finally {
    if (setupOutcome) {
      const outcome = await setupOutcome;
      if (outcome.harness) await outcome.harness.cleanup().then(() => undefined, () => undefined);
    }
    await disposeTestHarness({ resources, groupState: groupStates[0] });
    fetchSpy.mockRestore();
  }
}, 30000);
