'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createService, makePaths } = require('./helpers/report-service-fixture');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');

const TERRARIUM = 'projection-test';
const SAVED_AT = '2026-10-12T12:00:00.000Z';
const report = { scope: { id: TERRARIUM, name: 'Projection Test' }, period: { startDate: '2026-10-11', endDate: '2026-10-12' },
  temperature_unit: 'c', sections: [] };

describe('diagnostic latest projection factory contract', () => {
  let root;
  let scopeKind;
  let restoreEpoch;
  const paths = { terrarium: { id: TERRARIUM, name: 'Projection Test' } };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'diagnostic-projection-'));
    scopeKind = 'enclosure';
    restoreEpoch = 1;
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function makeService(overrides = {}) {
    const reportLatestStore = Object.hasOwn(overrides, 'reportLatestStore') ? overrides.reportLatestStore : { read: jest.fn(() => ({
      status: 'saved', scope: { id: TERRARIUM, kind: 'enclosure' }, saved_at: SAVED_AT, report
    })) };
    return createService(root, {
      reportLatestStore,
      resolveRegisteredReportScope: id => ({ id, kind: scopeKind }),
      reportRestoreFence: { epoch: () => restoreEpoch, isBlocked: () => false },
      ...overrides
    }).service;
  }

  test('weekly supervisor requires a revision and rejects a substituted snapshot', async () => {
    const revision = 'weekly-enclosure-2026-10-10-1791676800000';
    const model = { id: 'synthetic', name: 'Synthetic' };
    const projectLatestReport = jest.fn(async ({ scope }) => ({
      status: 'saved', scope, report_id: 'another', saved_at: SAVED_AT, projection: { evidenceMap: new Map() }
    }));
    const service = makeService({ reportExecutor: { supervisor: { projectLatestReport } } });
    await expect(service.getWeeklyReportProjection(paths, TERRARIUM)).rejects.toMatchObject({ code: 'REPORT_WEEKLY_INVALID' });
    await expect(service.getWeeklyReportProjection(paths, TERRARIUM, revision, { model }))
      .rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
    expect(projectLatestReport).toHaveBeenCalledTimes(1);
    expect(projectLatestReport).toHaveBeenCalledWith(expect.objectContaining({ revision, model, includeNotes: false }));
  });

  test('weekly sweep reads the strict registry and skips an already published week', async () => {
    const loadRegistry = jest.fn(() => [paths.terrarium]);
    const listWeekly = jest.fn(() => [{ saturday: '2026-10-10' }]);
    const publish = jest.fn();
    const service = makeService({ loadRegistry, getRegistryTerrariums: registry => registry,
      getTerrariumPaths: () => paths, installationTimezone: 'UTC', reportLatestStore: { listWeekly },
      reportExecutor: { generateWeeklyReport: publish } });
    await service.weeklyReports.sweep();
    expect(loadRegistry).toHaveBeenCalledWith({ strict: true });
    expect(listWeekly).toHaveBeenCalledWith({ id: TERRARIUM, kind: 'enclosure' }, { prune: true });
    expect(publish).not.toHaveBeenCalled();
    expect(service.inspectReportDiagnostics(TERRARIUM)).toMatchObject({ active_generation: false, weekly_failed_week: null });
  });

  test('hardware flag failure does not discard manually recorded baseline hardware', async () => {
    const scoped = makePaths(root, paths.terrarium);
    fs.writeFileSync(scoped.baselineJsonFile, JSON.stringify({ hardware: [{ name: 'Day lamp', type: 'light', mode: 'manual' }] }));
    const hardwareCardsEnabled = jest.fn(() => { throw new Error('flag unavailable'); });
    const service = makeService({ hardwareCardsEnabled });
    const result = await service.buildReport(scoped, { schedules: 'true', sensors: 'false' });
    expect(hardwareCardsEnabled).toHaveBeenCalled();
    expect(result.body.markdown).toContain('Day lamp');
  });

  test('direct injected store uses the shared builder, defaults and absent response', async () => {
    const store = { read: jest.fn(() => ({ status: 'saved', scope: { id: TERRARIUM, kind: 'enclosure' }, saved_at: SAVED_AT, report })) };
    const service = makeService({ reportLatestStore: store });
    const direct = await service.getLatestReportProjection(paths, TERRARIUM);
    const expected = buildReportProjection({ report, savedAt: SAVED_AT, includeNotes: false,
      model: { id: 'unknown', name: 'Unknown' } });
    expect(direct.projection.snapshotId).toBe(expected.snapshotId);
    expect(direct.projection.evidenceMap).toEqual(expected.evidenceMap);
    expect(direct.projection.manifest.model).toEqual({ id: 'unknown', name: 'Unknown' });
    expect(direct.scope).toEqual({ id: TERRARIUM, kind: 'enclosure' });

    store.read.mockReturnValueOnce({ status: 'absent', scope: { id: TERRARIUM, kind: 'enclosure' }, saved_at: null });
    const absent = await service.getLatestReportProjection(paths, TERRARIUM, { includeNotes: true, model: false });
    expect(absent).toEqual({ status: 'absent', scope: { id: TERRARIUM, kind: 'enclosure' }, saved_at: null });
  });

  test('executor method is called with explicit model/notes, exact scope and restore checks', async () => {
    const projection = buildReportProjection({ report, savedAt: SAVED_AT, includeNotes: true,
      model: { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' } });
    const executor = { projectLatestReport: jest.fn(async () => ({ status: 'saved', scope: { id: TERRARIUM, kind: 'enclosure' },
      saved_at: SAVED_AT, report_id: 'rep-1', projection })) };
    const service = makeService({ reportExecutor: executor });
    const result = await service.getLatestReportProjection(paths, TERRARIUM, { includeNotes: true,
      model: { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' } });
    expect(executor.projectLatestReport).toHaveBeenCalledWith({ scope: { id: TERRARIUM, kind: 'enclosure' },
      includeNotes: true, model: { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' }, signal: undefined });
    expect(result.projection.snapshotId).toBe(projection.snapshotId);

    const changedFence = { projectLatestReport: jest.fn(async () => {
      restoreEpoch++;
      return { status: 'absent', scope: { id: TERRARIUM, kind: 'enclosure' }, saved_at: null };
    }) };
    await expect(makeService({ reportExecutor: changedFence }).getLatestReportProjection(paths, TERRARIUM))
      .rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });

    restoreEpoch = 1;
    const changedScope = { projectLatestReport: jest.fn(async () => {
      const result = { status: 'absent', scope: { id: TERRARIUM, kind: 'enclosure' }, saved_at: null };
      scopeKind = 'reference';
      return result;
    }) };
    await expect(makeService({ reportExecutor: changedScope }).getLatestReportProjection(paths, TERRARIUM))
      .rejects.toMatchObject({ code: 'REPORT_SCOPE_UNAVAILABLE' });
  });

  test('executor seams fail closed without store fallback for missing, corrupt or mismatched results', async () => {
    const store = { read: jest.fn(() => ({ status: 'absent' })) };
    await expect(makeService({ reportExecutor: {}, reportLatestStore: store }).getLatestReportProjection(paths, TERRARIUM))
      .rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
    expect(store.read).not.toHaveBeenCalled();

    const mismatchedScope = { projectLatestReport: jest.fn(async () => ({ status: 'absent',
      scope: { id: 'other', kind: 'enclosure' }, saved_at: null })) };
    await expect(makeService({ reportExecutor: mismatchedScope, reportLatestStore: store }).getLatestReportProjection(paths, TERRARIUM))
      .rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });

    const invalidProjection = { projectLatestReport: jest.fn(async () => ({ status: 'saved',
      scope: { id: TERRARIUM, kind: 'enclosure' }, saved_at: SAVED_AT, projection: { evidenceMap: [] } })) };
    await expect(makeService({ reportExecutor: invalidProjection, reportLatestStore: store }).getLatestReportProjection(paths, TERRARIUM))
      .rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
    expect(store.read).not.toHaveBeenCalled();

    const unavailableStatus = { projectLatestReport: jest.fn(async () => ({ status: 'unavailable',
      scope: { id: TERRARIUM, kind: 'enclosure' }, saved_at: null })) };
    await expect(makeService({ reportExecutor: unavailableStatus, reportLatestStore: store }).getLatestReportProjection(paths, TERRARIUM))
      .rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
  });

  test('missing store and invalid registered scope remain closed', async () => {
    await expect(makeService({ reportLatestStore: null }).getLatestReportProjection(paths, TERRARIUM))
      .rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
    const noScope = createService(root, { reportLatestStore: { read: jest.fn() }, resolveRegisteredReportScope: () => null }).service;
    await expect(noScope.getLatestReportProjection(paths, TERRARIUM)).rejects.toMatchObject({ code: 'REPORT_SCOPE_UNAVAILABLE' });
  });
});
