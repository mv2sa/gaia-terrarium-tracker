'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createService, makePaths } = require('./helpers/report-service-fixture');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { validReport } = require('./report-latest-fixture');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-receipt-outcomes-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('a rejected persisted-ID replay preserves the original saved receipt and releases admission', async () => {
  const paths = makePaths(root);
  const scope = { id: paths.terrarium.id, kind: 'enclosure' };
  const store = createReportLatestStore({ fs, path, notesDir: root });
  const saved = store.publish(scope, validReport(scope.id), { reportId: 'persisted-request' });
  const publish = jest.spyOn(store, 'publish');
  const { service } = createService(root, {
    reportLatestStore: store,
    resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
  });
  expect(await service.reportProgressV2(paths, scope.id, 'persisted-request')).toMatchObject({ status: 'saved' });
  await expect(service.generateLatestReport(paths, { sensors: 'false', reportId: 'persisted-request' }, scope.id))
    .rejects.toMatchObject({ code: 'REPORT_GENERATION_IN_PROGRESS' });
  expect(await service.reportProgressV2(paths, scope.id, 'persisted-request')).toMatchObject({ status: 'saved' });
  expect(publish).not.toHaveBeenCalled();
  expect(store.read(scope)).toEqual(saved);
  await expect(store.withGeneration(scope.id, async () => 'released')).resolves.toBe('released');
});

test('an occupied scope refuses only the new ID, preserving active and saved replays', async () => {
  const paths = makePaths(root), id = paths.terrarium.id;
  const scope = { id, kind: 'enclosure' };
  const store = createReportLatestStore({ fs, path, notesDir: root });
  const prior = store.publish(scope, validReport(id), { reportId: 'previous' });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const reportExecutor = { inspectLatestMetadata: async () => ({ status: 'saved', reportId: 'previous' }),
    coordinateLatestGeneration: () => pending };
  const { service } = createService(root, { reportLatestStore: store, reportExecutor, resolveRegisteredReportScope: () => scope });
  const start = reportId => service.generateLatestReport(paths, { sensors: 'false', reportId }, id);
  const progress = reportId => service.reportProgressV2(paths, id, reportId);
  const first = start('running');
  try {
    for (const reportId of ['running', 'previous', 'different']) {
      await expect(start(reportId)).rejects.toMatchObject({ code: 'REPORT_GENERATION_IN_PROGRESS' });
    }
    expect(await progress('running')).toMatchObject({ status: 'generating' });
    expect(await progress('previous')).toMatchObject({ status: 'saved' });
    expect(store.read(scope)).toEqual(prior);
    expect(await progress('different')).toMatchObject({ status: 'failed', report_id: 'different', code: 'REPORT_GENERATION_IN_PROGRESS' });
  } finally { release(prior); await first; }
});

test('busy admission checks the persisted ID before classifying a refusal and fails closed on unreadable snapshots', async () => {
  const paths = makePaths(root), id = paths.terrarium.id;
  const scope = { id, kind: 'enclosure' };
  const store = createReportLatestStore({ fs, path, notesDir: root });
  store.publish(scope, validReport(id), { reportId: 'saved-before-restart' });
  const { service } = createService(root, { reportLatestStore: store, resolveRegisteredReportScope: () => scope });
  const reject = reportId => expect(service.generateLatestReport(paths, { reportId }, id)).rejects.toMatchObject({ code: 'REPORT_GENERATION_IN_PROGRESS' });
  await store.withGeneration(id, async () => {
    await reject('saved-before-restart'); await reject('new-request');
    jest.spyOn(store, 'read').mockImplementationOnce(() => { throw new Error('Unavailable'); });
    await reject('unverified');
  });
  const progress = reportId => service.reportProgressV2(paths, id, reportId);
  expect(await progress('saved-before-restart')).toMatchObject({ status: 'saved' });
  expect(await progress('new-request')).toMatchObject({ status: 'failed', code: 'REPORT_GENERATION_IN_PROGRESS' });
  expect(await progress('unverified')).toMatchObject({ status: 'unknown' });
});

test.each([
  ['REPORT_SAVE_FAILED', 'failed'],
  ['REPORT_SAVE_TOO_LARGE', 'failed'],
  ['REPORT_SAVE_UNCERTAIN', 'uncertain'],
  ['UNEXPECTED_PUBLICATION_FAULT', 'uncertain']
])('publication error %s has truthful terminal classification %s', async (code, status) => {
  const paths = makePaths(root);
  const store = {
    withGeneration: async (_scopeId, operation) => operation(),
    read: () => ({ status: 'absent' }),
    publish: () => { throw Object.assign(new Error('injected publication fault'), { code }); }
  };
  const { service } = createService(root, {
    reportLatestStore: store,
    resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
  });
  await expect(service.generateLatestReport(paths, { sensors: 'false', reportId: 'faulted-request' }, paths.terrarium.id))
    .rejects.toMatchObject({ code });
  const receipt = await service.reportProgressV2(paths, paths.terrarium.id, 'faulted-request');
  expect(receipt.status).toBe(status);
  if (status === 'failed') expect(receipt.code).toBe(code);
  else expect(receipt).not.toHaveProperty('code');
});
