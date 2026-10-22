'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { createService, makePaths } = require('./helpers/report-service-fixture');

test('latest report service persists a complete shared-pipeline result and revalidates scope before publication', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-latest-service-'));
  try {
    const paths = makePaths(root);
    const store = createReportLatestStore({ fs, path, notesDir: root });
    const registeredScope = jest.fn(() => ({ id: 'custom-enclosure', kind: 'enclosure' }));
    const { service } = createService(root, {
      reportLatestStore: store,
      resolveRegisteredReportScope: registeredScope,
      reportRestoreFence: { isBlocked: () => false, epoch: () => 1 }
    });
    const absent = await service.getLatestReport(paths, 'custom-enclosure');
    expect(absent).toMatchObject({ status: 'absent', scope: { id: 'custom-enclosure', kind: 'enclosure' } });
    const result = await service.generateLatestReport(paths, { timeframe: '3', reportId: 'latest-generation' }, 'custom-enclosure');
    expect(result.body).toMatchObject({ contract_version: 'keeper-report-latest-v1', status: 'saved' });
    expect(result.body.report.contract_version).toBe('keeper-report-v1');
    expect(result.body.report.markdown).toContain('Timeframe: 3 local dates');
    expect((await service.getLatestReport(paths, 'custom-enclosure')).report).toEqual(result.body.report);
    const admitted = service.generateLatestReport(paths, { timeframe: '7', sensors: 'false', reportId: 'parallel-admitted' }, 'custom-enclosure');
    await expect(service.generateLatestReport(paths, { timeframe: '14', sensors: 'false' }, 'custom-enclosure'))
      .rejects.toMatchObject({ code: 'REPORT_GENERATION_IN_PROGRESS' });
    const admittedResult = await admitted;
    expect(admittedResult.body.status).toBe('saved');
    const callsBeforeInvalid = registeredScope.mock.calls.length;
    await expect(service.getLatestReport(paths, 'alias-to-custom')).rejects.toMatchObject({ code: 'REPORT_SCOPE_REQUIRED' });
    expect(registeredScope).toHaveBeenCalledTimes(callsBeforeInvalid);

    let validationCalls = 0;
    registeredScope.mockImplementation(() => {
      validationCalls += 1;
      return validationCalls === 1 ? { id: 'custom-enclosure', kind: 'enclosure' } : null;
    });
    await expect(service.generateLatestReport(paths, { timeframe: '3' }, 'custom-enclosure'))
      .rejects.toMatchObject({ code: 'REPORT_SCOPE_UNAVAILABLE' });
    expect((await store.read({ id: 'custom-enclosure', kind: 'enclosure' })).report).toEqual(admittedResult.body.report);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('restore maintenance blocks latest reads and an epoch crossing prevents publication', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-latest-restore-fence-'));
  try {
    const paths = makePaths(root);
    const store = createReportLatestStore({ fs, path, notesDir: root });
    const scopeResolver = () => ({ id: 'custom-enclosure', kind: 'enclosure' });
    const blocked = createService(root, {
      reportLatestStore: store, resolveRegisteredReportScope: scopeResolver,
      reportRestoreFence: { isBlocked: () => true, epoch: () => 1 }
    });
    await expect(blocked.service.getLatestReport(paths, 'custom-enclosure')).rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });
    await expect(blocked.service.generateLatestReport(paths, { sensors: 'false' }, 'custom-enclosure'))
      .rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });

    let epoch = 0;
    const crossed = createService(root, {
      reportLatestStore: store, resolveRegisteredReportScope: scopeResolver,
      reportRestoreFence: { isBlocked: () => false, epoch: () => { epoch += 1; return epoch; } }
    });
    await expect(crossed.service.generateLatestReport(paths, { sensors: 'false' }, 'custom-enclosure'))
      .rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });
    expect((await store.read({ id: 'custom-enclosure', kind: 'enclosure' })).status).toBe('absent');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('save progress keeps the same report id at 97 until publish and reports 100 only after durable completion', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-save-progress-'));
  const nativeSetImmediate = global.setImmediate;
  let service;
  let published = false;
  let savingProgress;
  let completedProgress;
  try {
    const paths = makePaths(root);
    const durableStore = createReportLatestStore({ fs, path, notesDir: root });
    const latestStore = {
      withGeneration: durableStore.withGeneration,
      read: durableStore.read,
      publish(scope, report) {
        savingProgress = service.reportProgressExact(scope.id, 'save-stage-report');
        published = true;
        return durableStore.publish(scope, report);
      }
    };
    const deps = createService(root, {
      reportLatestStore: latestStore,
      resolveRegisteredReportScope: () => ({ id: 'custom-enclosure', kind: 'enclosure' }),
      reportRestoreFence: { isBlocked: () => false, epoch: () => 0 }
    });
    service = deps.service;
    global.setImmediate = (callback, ...args) => nativeSetImmediate((...callbackArgs) => {
      if (published && !completedProgress) completedProgress = service.reportProgressExact('custom-enclosure', 'save-stage-report');
      callback(...callbackArgs);
    }, ...args);
    const result = await service.generateLatestReport(paths,
      { sensors: 'false', reportId: 'save-stage-report' }, 'custom-enclosure');
    expect(result.body.status).toBe('saved');
    expect(savingProgress).toMatchObject({
      status: 'generating', stage: 'assembly', action: 'Saving report', pct: 86,
      completed_units: 7, total_units: 8, unit: 'work_items'
    });
    expect(completedProgress).toMatchObject({
      status: 'generating', stage: 'assembly', action: 'Report saved', pct: 100,
      completed_units: 8, total_units: 8, unit: 'work_items'
    });
    expect(service.reportProgressExact('custom-enclosure', 'save-stage-report')).toEqual({ status: 'idle' });
  } finally {
    global.setImmediate = nativeSetImmediate;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('indeterminate publication never emits terminal 100-percent progress', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-uncertain-progress-'));
  const nativeSetImmediate = global.setImmediate;
  let service;
  let publishStarted = false;
  let savingProgress;
  let terminalProgress;
  try {
    const paths = makePaths(root);
    const reportLatestStore = {
      withGeneration: async (_scopeId, operation) => operation(),
      read: jest.fn(),
      publish(scope) {
        savingProgress = service.reportProgressExact(scope.id, 'uncertain-stage-report');
        publishStarted = true;
        throw Object.assign(new Error('write durability is indeterminate'), { code: 'REPORT_SAVE_UNCERTAIN' });
      }
    };
    const deps = createService(root, {
      reportLatestStore,
      resolveRegisteredReportScope: () => ({ id: 'custom-enclosure', kind: 'enclosure' }),
      reportRestoreFence: { isBlocked: () => false, epoch: () => 0 }
    });
    service = deps.service;
    global.setImmediate = (callback, ...args) => nativeSetImmediate((...callbackArgs) => {
      if (publishStarted && !terminalProgress) terminalProgress = service.reportProgressExact('custom-enclosure', 'uncertain-stage-report');
      callback(...callbackArgs);
    }, ...args);
    await expect(service.generateLatestReport(paths, {
      sensors: 'false', reportId: 'uncertain-stage-report'
    }, 'custom-enclosure')).rejects.toMatchObject({ code: 'REPORT_SAVE_UNCERTAIN' });
    expect(savingProgress).toMatchObject({ stage: 'assembly', pct: 86, completed_units: 7, total_units: 8, unit: 'work_items' });
    expect(terminalProgress).toBeUndefined();
    expect(service.reportProgressExact('custom-enclosure', 'uncertain-stage-report')).toEqual({ status: 'idle' });
  } finally {
    global.setImmediate = nativeSetImmediate;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fatal report compilation does not replace the current latest snapshot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-latest-failure-'));
  try {
    const paths = makePaths(root);
    const store = createReportLatestStore({ fs, path, notesDir: root });
    const { service } = createService(root, {
      reportLatestStore: store,
      resolveRegisteredReportScope: () => ({ id: 'custom-enclosure', kind: 'enclosure' }),
      reportRestoreFence: { isBlocked: () => false, epoch: () => 0 }
    });
    const first = await service.generateLatestReport(paths, { sensors: 'false' }, 'custom-enclosure');
    const failed = await service.generateLatestReport(paths, {
      startDate: 'invalid', endDate: '2026-10-12', sensors: 'false', reportId: 'fatal-generation'
    }, 'custom-enclosure');
    expect(failed).toMatchObject({ status: 400, body: { code: 'DATA_REPORT_RANGE_INVALID' } });
    expect(service.reportProgressExact('custom-enclosure', 'fatal-generation')).toEqual({ status: 'idle' });
    expect((await store.read({ id: 'custom-enclosure', kind: 'enclosure' })).report).toEqual(first.body.report);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
