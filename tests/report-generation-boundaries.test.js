'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createService, makePaths } = require('./helpers/report-service-fixture');
const { validReport } = require('./report-latest-fixture');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-generation-boundaries-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function store(overrides = {}) {
  return {
    withGeneration: async (_scope, operation) => operation(),
    read: async () => ({ status: 'absent' }),
    publish: jest.fn((scope, report, options) => ({ contract_version: 'keeper-report-latest-v1', scope,
      status: 'saved', saved_at: '2026-10-12T12:00:00.000Z', report, ...(options ? { report_id: options.reportId } : {}) })),
    ...overrides
  };
}

async function withCompiledResponse(response, operation) {
  await jest.isolateModulesAsync(async () => {
    jest.doMock('../lib/report-context', () => ({ ...jest.requireActual('../lib/report-context'),
      finalizeStructuredDump: async () => typeof response === 'function' ? response() : response }));
    try {
      const fixture = require('./helpers/report-service-fixture');
      await operation(fixture);
    } finally {
      jest.dontMock('../lib/report-context');
    }
  });
}

test.each([undefined, 'failed-compilation'])('structured compilation failure remains bounded with request identity %s', async reportId => {
  await withCompiledResponse({ status: 500, body: {} }, async fixture => {
    const paths = fixture.makePaths(root);
    const persistence = store();
    const { service } = fixture.createService(root, { reportLatestStore: persistence,
      resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' }) });
    const result = await service.generateLatestReport(paths, { sensors: 'false', ...(reportId ? { reportId } : {}) }, paths.terrarium.id);
    expect(result).toEqual({ status: 500, body: {} });
    expect(persistence.publish).not.toHaveBeenCalled();
    if (reportId) expect(await service.reportProgressV2(paths, paths.terrarium.id, reportId))
      .toMatchObject({ status: 'failed', code: 'REPORT_GENERATION_FAILED' });
  });
});

test('an invalid generated report without an ID does not publish or create a receipt', async () => {
  await withCompiledResponse({ body: {} }, async fixture => {
    const paths = fixture.makePaths(root);
    const persistence = store();
    const { service } = fixture.createService(root, { reportLatestStore: persistence,
      resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' }) });
    expect(await service.generateLatestReport(paths, { sensors: 'false' }, paths.terrarium.id))
      .toMatchObject({ status: 500, body: { code: 'REPORT_VALIDATION_FAILED' } });
    expect(persistence.publish).not.toHaveBeenCalled();
  });
});

test.each(['removed', 'partial'])('lost %s progress metadata does not prevent durable publication', async kind => {
  const progress = new Map();
  await withCompiledResponse(() => {
    const key = 'custom-enclosure:lost-progress';
    if (kind === 'removed') progress.delete(key);
    else progress.set(key, { started_at: 0 });
    return { body: validReport('custom-enclosure') };
  }, async fixture => {
    const paths = fixture.makePaths(root);
    const persistence = store();
    const { service } = fixture.createService(root, { reportLatestStore: persistence, activeReportProgress: progress,
      resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' }) });
    expect(await service.generateLatestReport(paths, { sensors: 'false', reportId: 'lost-progress' }, paths.terrarium.id))
      .toMatchObject({ body: { status: 'saved', report_id: 'lost-progress' } });
    expect(persistence.publish).toHaveBeenCalledTimes(1);
    expect(await service.reportProgressV2(paths, paths.terrarium.id, 'lost-progress')).toMatchObject({ status: 'saved' });
  });
});

test('a persisted replay remains saved if its initial progress entry was independently removed', async () => {
  const paths = makePaths(root);
  const progress = new Map();
  const persistence = store({ read: async () => {
    progress.clear();
    return { status: 'saved', report_id: 'persisted' };
  } });
  const { service } = createService(root, { activeReportProgress: progress, reportLatestStore: persistence,
    resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' }) });
  await expect(service.generateLatestReport(paths, { reportId: 'persisted' }, paths.terrarium.id))
    .rejects.toMatchObject({ code: 'REPORT_GENERATION_IN_PROGRESS' });
  expect(await service.reportProgressV2(paths, paths.terrarium.id, 'persisted')).toMatchObject({ status: 'saved' });
  expect(persistence.publish).not.toHaveBeenCalled();
});

test('a publication fault without request identity propagates without inventing terminal metadata', async () => {
  const paths = makePaths(root);
  const receipts = new Map();
  const persistence = store({ publish: () => { throw new Error('injected storage fault'); } });
  const { service } = createService(root, { terminalReportReceipts: receipts, reportLatestStore: persistence,
    resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' }) });
  await expect(service.generateLatestReport(paths, { sensors: 'false' }, paths.terrarium.id)).rejects.toThrow('injected storage fault');
  expect(receipts.size).toBe(0);
});

test.each([undefined, 'REPORT_SAVE_UNCERTAIN'])('post-compilation scope lookup failure is classified conservatively: %s', async code => {
  const paths = makePaths(root);
  let lookups = 0;
  const persistence = store();
  const { service } = createService(root, { reportLatestStore: persistence,
    resolveRegisteredReportScope: id => {
      if (++lookups === 3) throw Object.assign(new Error('injected scope lookup fault'), code ? { code } : {});
      return { id, kind: 'enclosure' };
    } });
  await expect(service.generateLatestReport(paths, { sensors: 'false', reportId: 'lookup-fault' }, paths.terrarium.id))
    .rejects.toThrow('injected scope lookup fault');
  expect(await service.reportProgressV2(paths, paths.terrarium.id, 'lookup-fault')).toMatchObject(code
    ? { status: 'uncertain' } : { status: 'failed', code: 'REPORT_GENERATION_FAILED' });
  expect(persistence.publish).not.toHaveBeenCalled();
});

test('diagnostic metadata with no configured sensor object remains an empty descriptor inventory', async () => {
  const createDiagnosticsBundle = jest.fn(async () => ({ buffer: Buffer.alloc(0), sha256: 'synthetic-hash' }));
  const { service } = createService(root, {
    env: {}, registryFile: path.join(root, 'registry.json'), loadRegistry: () => ({}),
    getRegistryTerrariums: () => [{ id: 'synthetic-enclosure' }], buildSetupChecks: () => ({}),
    getTerrariumPaths: () => ({ configFile: path.join(root, 'config.json') }), loadConfig: () => ({}),
    withConfigDefaults: value => value, smtpValidationCheck: () => ({}), createDiagnosticsBundle
  });
  expect(await service.diagnosticsBundle('')).toMatchObject({ buffer: Buffer.alloc(0) });
  expect(createDiagnosticsBundle).toHaveBeenCalledWith(expect.objectContaining({ sensorDescriptors: [] }));
});

test.each(['removed', 'partial'])('real compilation retains its completed ledger after %s observable metadata', async kind => {
  const paths = makePaths(root);
  const trace = [];
  let published = false;
  let executionLedger;
  class ObservableProgress extends Map {
    set(key, record) {
      trace.push({ action: record.action, pct: record.pct, completed: record.completed_units,
        total: record.total_units, unit: record.unit, durable: published });
      if (record.action === 'Report formatting complete') {
        executionLedger = record.ledger;
        if (kind === 'removed') { super.delete(key); return this; }
        return super.set(key, { started_at: record.started_at });
      }
      return super.set(key, record);
    }
  }
  const progress = new ObservableProgress();
  const persistence = store({ publish: jest.fn((scope, report) => {
    published = true;
    return { contract_version: 'keeper-report-latest-v1', scope, status: 'saved',
      saved_at: '2026-10-12T12:00:00.000Z', report, report_id: 'retained-ledger' };
  }) });
  const { service } = createService(root, { activeReportProgress: progress, reportLatestStore: persistence,
    resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' }) });
  await service.generateLatestReport(paths, { sensors: 'false', reportId: 'retained-ledger' }, paths.terrarium.id);
  const saving = trace.find(record => record.action === 'Saving report');
  const saved = trace.find(record => record.action === 'Report saved');
  expect(saving).toMatchObject({ completed: 1, total: 2, unit: 'work_items', durable: false });
  expect(saved).toMatchObject({ pct: 100, completed: 2, total: 2, unit: 'work_items', durable: true });
  for (let i = 1; i < trace.length; i++) expect(trace[i].pct).toBeGreaterThanOrEqual(trace[i - 1].pct);
  expect(trace.filter(record => !record.durable).every(record => record.pct < 100)).toBe(true);
  expect(executionLedger.sealed).toBe(true);
  expect(executionLedger.durablePublished).toBe(true);
  expect(await service.reportProgressV2(paths, paths.terrarium.id, 'retained-ledger')).toMatchObject({ status: 'saved' });
  expect(progress.size).toBe(0);
});
