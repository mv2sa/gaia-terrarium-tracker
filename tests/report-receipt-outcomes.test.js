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
