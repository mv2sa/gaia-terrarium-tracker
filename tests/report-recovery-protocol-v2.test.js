'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const express = require('express');
const request = require('supertest');

const {
  validReportId,
  recordTerminalReceipt,
  getTerminalReceipt,
  getReportProgressV2,
  getActiveScopeProgressV2,
  FAILURE_CODES
} = require('../lib/report-progress');

test('scope progress finds ID and anonymous work without exposing internal state', () => {
  const scope = { id: 'canopy', kind: 'enclosure' };
  const activeReportProgress = new Map();
  const dateFactory = () => new Date(2000);
  const read = () => getActiveScopeProgressV2({ activeReportProgress, dateFactory, scope });
  expect(read()).toEqual({ status: 'idle', report_id: null });
  activeReportProgress.set('canopy:abc', { scopeId: 'canopy', reportId: 'abc', started_at: 1000, pct: 110, ledger: '/private', generationId: 'secret' });
  expect(read()).toMatchObject({ status: 'generating', report_id: 'abc', pct: 99, elapsed_ms: 1000 });
  expect(JSON.stringify(read())).not.toMatch(/private|secret|ledger|generationId/);
  activeReportProgress.set('canopy', { scopeId: 'canopy', reportId: null, started_at: 1000, pct: -5 });
  expect(read()).toMatchObject({ status: 'generating', report_id: null, pct: 0 });
});
test('scope progress ignores untagged context dump entries', () => {
  const activeReportProgress = new Map();
  const read = () => getActiveScopeProgressV2({ activeReportProgress, scope: { id: 'canopy' } });
  activeReportProgress.set('canopy', { reportId: 'dump', started_at: 1 });
  activeReportProgress.set('canopy:dump', { reportId: 'dump', started_at: 1 });
  expect(read()).toEqual({ status: 'idle', report_id: null });
  activeReportProgress.set('canopy:report', { scopeId: 'canopy', reportId: 'report', started_at: 1 });
  expect(read()).toMatchObject({ status: 'generating', report_id: 'report' });
});
const {
  createTelemetryProgressTracker
} = require('../lib/diagnostic-telemetry-presentation');
const {
  ReportProgressLedger
} = require('../lib/report-work-pipeline');
const { createService, makePaths } = require('./helpers/report-service-fixture');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { createWeeklyReports } = require('../lib/weekly-reports');
const { createArcadiaScopePolicyMiddleware } = require('../lib/middleware/arcadia-scope-policy');

test('latest report signals active generation without changing its body', async () => {
  const body = { status: 'absent' };
  const service = {
    getLatestReport: jest.fn(async () => body),
    reportProgressV2: jest.fn(async () => ({ status: 'generating', report_id: 'report-1' })),
    weeklyReports: {
      get: jest.fn(async () => ({ running: true, running_week: '2026-07-11' }))
    }
  };
  const app = express();
  const paths = { terrarium: { id: 'canopy' } };
  app.use((req, res, next) => { req.tPaths = paths; next(); });
  app.use(createDiagnosticRouter({ service, routes: ['reports'] }));
  const active = await request(app).get('/api/reports/latest?terrarium=canopy').expect(200);
  expect(active.body).toEqual(body);
  expect(active.headers['x-gaia-report-generating']).toBe('report-1');
  expect(active.headers['x-gaia-weekly-generating']).toBe('2026-07-11');
  expect(service.reportProgressV2).toHaveBeenCalledWith(paths, 'canopy', null);
  expect(service.weeklyReports.get).toHaveBeenCalledWith(paths, 'canopy');
  service.reportProgressV2.mockResolvedValue({ status: 'idle' });
  service.weeklyReports.get.mockResolvedValue({ running: false });
  const idle = await request(app).get('/api/reports/latest?terrarium=canopy').expect(200);
  expect(idle.headers['x-gaia-report-generating']).toBeUndefined();
  expect(idle.headers['x-gaia-weekly-generating']).toBeUndefined();
});

test('latest report reads real weekly running state using canonical store scope', async () => {
  const scope = { id: 'canopy', kind: 'enclosure' };
  const paths = { terrarium: { id: 'canopy' } };
  let finish;
  const store = {
    listWeekly: jest.fn(value => {
      if (value?.id !== scope.id || value?.kind !== scope.kind) throw new Error('REPORT_SCOPE_INVALID');
      return [];
    }),
    publishPrepared: jest.fn()
  };
  const weeklyReports = createWeeklyReports({
    store, executor: { generateWeeklyReport: () => new Promise(resolve => { finish = resolve; }) },
    timezone: 'Etc/UTC', now: () => Date.parse('2026-12-05T13:00:00Z'),
    scopes: () => [scope], pathsFor: () => paths, resolveScope: () => scope,
    restoreEpoch: () => 0, logger: { error: jest.fn() }
  });
  const app = express();
  app.use((req, _res, next) => { req.tPaths = paths; next(); });
  app.use(createDiagnosticRouter({ routes: ['reports'], service: { weeklyReports, getLatestReport: async () => ({ status: 'absent' }) } }));
  const sweep = weeklyReports.sweep('2026-12-05');
  const active = await request(app).get('/api/reports/latest?terrarium=canopy').expect(200);
  expect(active.headers['x-gaia-weekly-generating']).toBe('2026-12-05');
  finish({ manifest: { reportId: 'weekly-enclosure-2026-12-05-1796475600000' }, spoolDir: '', releaseLease: jest.fn() });
  await sweep;
  const idle = await request(app).get('/api/reports/latest?terrarium=canopy').expect(200);
  expect(idle.headers['x-gaia-weekly-generating']).toBeUndefined();
  expect(store.listWeekly).toHaveBeenCalledWith(scope);
});

describe('Report Recovery & Progress Protocol v2 Test Suite', () => {
  let root;
  const AS_OF = '2026-10-15T12:00:00.000Z';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rep-rec-v2-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('scope progress service ignores untagged context dumps', async () => {
    const activeReportProgress = new Map();
    const { service } = createService(root, { activeReportProgress, resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' }) });
    const paths = makePaths(root);
    const id = paths.terrarium.id;
    for (const key of [id, `${id}:dump`]) {
      activeReportProgress.set(key, { reportId: 'dump', started_at: 1 });
      expect(await service.reportProgressV2(paths, id, null)).toEqual({ status: 'idle', report_id: null });
    }
    activeReportProgress.set(`${id}:report`, { scopeId: id, reportId: 'report', started_at: 1 });
    expect(await service.reportProgressV2(paths, id, null)).toMatchObject({ status: 'generating', report_id: 'report' });
  });

  describe('1. validReportId contract', () => {
    test('accepts valid opaque bounded report identifiers', () => {
      expect(validReportId('abc')).toBe(true);
      expect(validReportId('Report-123_XYZ')).toBe(true);
      expect(validReportId('a'.repeat(128))).toBe(true);
      expect(validReportId('r')).toBe(true);
      expect(validReportId('0123456789')).toBe(true);
    });

    test('rejects invalid, empty, or unbound report identifiers', () => {
      expect(validReportId('')).toBe(false);
      expect(validReportId(null)).toBe(false);
      expect(validReportId(undefined)).toBe(false);
      expect(validReportId(12345)).toBe(false);
      expect(validReportId({})).toBe(false);
      expect(validReportId('has space')).toBe(false);
      expect(validReportId('has/slash')).toBe(false);
      expect(validReportId('has.dot')).toBe(false);
      expect(validReportId('has:colon')).toBe(false);
      expect(validReportId('a'.repeat(129))).toBe(false);
    });

    test('parseReportId handles null queries, non-strings, array aliases, and missing flags', () => {
      const { parseReportId } = require('../lib/services/diagnostic');
      expect(parseReportId(null, { allowMissing: true })).toEqual({ valid: true, reportId: null });
      expect(parseReportId(null, { allowMissing: false })).toEqual({ valid: false, reportId: null, error: 'Report identifier is required.' });
      expect(parseReportId({ report_id: ['arr'] })).toEqual({ valid: false, reportId: null, error: 'Report identifier must not be an array.' });
      expect(parseReportId({ reportId: 12345 })).toEqual({ valid: false, reportId: null, error: 'Report identifier must be a string.' });
      expect(parseReportId({ reportId: '' }, { allowMissing: false })).toEqual({ valid: false, reportId: null, error: 'Report identifier is required.' });
      expect(parseReportId({ reportId: '' }, { allowMissing: true })).toEqual({ valid: true, reportId: null });
    });
  });

  describe('2. Bounded terminal receipts contract', () => {
    test('records terminal states and caps receipts per scope at 20 (FIFO eviction)', () => {
      const receipts = new Map();
      const scopeId = 'encl-alpha';

      // Record 25 receipts
      for (let i = 1; i <= 25; i++) {
        recordTerminalReceipt(receipts, scopeId, `report-${i}`, 'saved');
      }

      const scopeMap = receipts.get(scopeId);
      expect(scopeMap.size).toBe(20);
      // Oldest (1 to 5) evicted
      for (let i = 1; i <= 5; i++) {
        expect(getTerminalReceipt(receipts, scopeId, `report-${i}`)).toBeNull();
      }
      // Newest (6 to 25) present
      for (let i = 6; i <= 25; i++) {
        expect(getTerminalReceipt(receipts, scopeId, `report-${i}`)).toEqual({ status: 'saved' });
      }
    });

    test('re-recording existing receipt updates it and refreshes position', () => {
      const receipts = new Map();
      const scopeId = 'encl-alpha';

      recordTerminalReceipt(receipts, scopeId, 'rep-1', 'failed', 'REPORT_SAVE_FAILED');
      expect(getTerminalReceipt(receipts, scopeId, 'rep-1')).toEqual({
        status: 'failed',
        code: 'REPORT_SAVE_FAILED'
      });

      // Update to saved
      recordTerminalReceipt(receipts, scopeId, 'rep-1', 'saved');
      expect(getTerminalReceipt(receipts, scopeId, 'rep-1')).toEqual({ status: 'saved' });
    });

    test('maps unknown failure codes to allowlisted REPORT_GENERATION_FAILED', () => {
      const receipts = new Map();
      const scopeId = 'encl-alpha';

      recordTerminalReceipt(receipts, scopeId, 'rep-unknown-err', 'failed', 'UNEXPECTED_SYSTEM_ERROR');
      const item = getTerminalReceipt(receipts, scopeId, 'rep-unknown-err');
      expect(item.status).toBe('failed');
      expect(item.code).toBe('REPORT_GENERATION_FAILED');

      // Allowlisted codes are preserved
      recordTerminalReceipt(receipts, scopeId, 'rep-known-err', 'failed', 'RESIDENT_CONTEXT_UNAVAILABLE');
      expect(getTerminalReceipt(receipts, scopeId, 'rep-known-err')).toEqual({
        status: 'failed',
        code: 'RESIDENT_CONTEXT_UNAVAILABLE'
      });
    });

    test('safe handling of falsy or missing arguments', () => {
      expect(getTerminalReceipt(null, 'scope', 'id')).toBeNull();
      expect(getTerminalReceipt(new Map(), '', 'id')).toBeNull();
      expect(getTerminalReceipt(new Map(), 'scope', '')).toBeNull();

      // Does not throw
      recordTerminalReceipt(null, 's', 'id', 'saved');
      recordTerminalReceipt(new Map(), '', 'id', 'saved');
      recordTerminalReceipt(new Map(), 's', '', 'saved');
    });
  });

  describe('3. getReportProgressV2 status protocol', () => {
    test('returns unknown status for invalid or empty reportId', async () => {
      const result = await getReportProgressV2({
        activeReportProgress: new Map(),
        terminalReceipts: new Map(),
        reportLatestStore: null,
        dateFactory: () => new Date(),
        scope: { id: 'test-encl', kind: 'enclosure' },
        reportId: 'bad id with spaces'
      });
      expect(result).toEqual({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'test-encl', kind: 'enclosure' },
        report_id: '',
        status: 'unknown'
      });
    });

    test('returns generating status with honest stage fields when active', async () => {
      const activeMap = new Map();
      activeMap.set('test-encl:rep-active-1', {
        step: 2,
        total_steps: 4,
        action: 'Calculating climate windows',
        stage: 'calculation',
        pct: 68,
        completed_units: 3,
        total_units: 10,
        unit: 'work_items',
        started_at: 1000
      });

      const result = await getReportProgressV2({
        activeReportProgress: activeMap,
        terminalReceipts: new Map(),
        reportLatestStore: null,
        dateFactory: () => new Date(2500),
        scope: { id: 'test-encl', kind: 'enclosure' },
        reportId: 'rep-active-1'
      });

      expect(result).toEqual({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'test-encl', kind: 'enclosure' },
        report_id: 'rep-active-1',
        status: 'generating',
        step: 2,
        total_steps: 4,
        action: 'Calculating climate windows',
        stage: 'calculation',
        pct: 68,
        completed_units: 3,
        total_units: 10,
        unit: 'work_items',
        cursor_date: null,
        elapsed_ms: 1500
      });
    });

    test('exposes an actual timestamp-derived cursor_date during acquisition and omits it otherwise', async () => {
      const activeMap = new Map();
      activeMap.set('test-encl:rep-cursor', {
        step: 1,
        total_steps: 3,
        action: 'Reading enclosure history through 2026-10-03',
        stage: 'acquisition',
        pct: 45,
        completed_units: 900,
        total_units: null,
        unit: 'history_rows',
        cursor_date: '2026-10-03',
        started_at: 1000
      });

      const generating = await getReportProgressV2({
        activeReportProgress: activeMap,
        terminalReceipts: new Map(),
        reportLatestStore: null,
        dateFactory: () => new Date(2500),
        scope: { id: 'test-encl', kind: 'enclosure' },
        reportId: 'rep-cursor'
      });
      expect(generating.cursor_date).toBe('2026-10-03');
      expect(generating.stage).toBe('acquisition');
      expect(generating.step).toBe(1);
      expect(generating.total_steps).toBe(3);

      // A record without a cursor never fabricates one.
      activeMap.set('test-encl:rep-nocursor', {
        step: 2, total_steps: 3, action: 'Calculating', stage: 'calculation',
        pct: 84, completed_units: 1, total_units: 2, unit: 'windows', started_at: 1000
      });
      const noCursor = await getReportProgressV2({
        activeReportProgress: activeMap,
        terminalReceipts: new Map(),
        reportLatestStore: null,
        dateFactory: () => new Date(2500),
        scope: { id: 'test-encl', kind: 'enclosure' },
        reportId: 'rep-nocursor'
      });
      expect(noCursor.cursor_date).toBeNull();
    });

    test('returns terminal receipts for saved, failed, and uncertain outcomes', async () => {
      const receipts = new Map();
      recordTerminalReceipt(receipts, 'test-encl', 'rep-saved', 'saved');
      recordTerminalReceipt(receipts, 'test-encl', 'rep-failed', 'failed', 'REPORT_SAVE_TOO_LARGE');
      recordTerminalReceipt(receipts, 'test-encl', 'rep-uncertain', 'uncertain');

      const saved = await getReportProgressV2({
        activeReportProgress: new Map(),
        terminalReceipts: receipts,
        scope: { id: 'test-encl', kind: 'enclosure' },
        reportId: 'rep-saved'
      });
      expect(saved).toEqual({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'test-encl', kind: 'enclosure' },
        report_id: 'rep-saved',
        status: 'saved'
      });

      const failed = await getReportProgressV2({
        activeReportProgress: new Map(),
        terminalReceipts: receipts,
        scope: { id: 'test-encl', kind: 'enclosure' },
        reportId: 'rep-failed'
      });
      expect(failed).toEqual({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'test-encl', kind: 'enclosure' },
        report_id: 'rep-failed',
        status: 'failed',
        code: 'REPORT_SAVE_TOO_LARGE'
      });

      const uncertain = await getReportProgressV2({
        activeReportProgress: new Map(),
        terminalReceipts: receipts,
        scope: { id: 'test-encl', kind: 'enclosure' },
        reportId: 'rep-uncertain'
      });
      expect(uncertain).toEqual({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'test-encl', kind: 'enclosure' },
        report_id: 'rep-uncertain',
        status: 'uncertain'
      });
    });

    test('recovers saved status from store if receipt was lost (restart recovery)', async () => {
      const store = {
        read: jest.fn(async () => ({
          status: 'saved',
          report_id: 'rep-persisted',
          report: { contract_version: 'keeper-report-v1', report_id: 'rep-persisted' }
        }))
      };

      const result = await getReportProgressV2({
        activeReportProgress: new Map(),
        terminalReceipts: new Map(), // empty receipts!
        reportLatestStore: store,
        scope: { id: 'test-encl', kind: 'enclosure' },
        reportId: 'rep-persisted'
      });

      expect(result).toEqual({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'test-encl', kind: 'enclosure' },
        report_id: 'rep-persisted',
        status: 'saved'
      });
    });

    test('returns unknown when reportId does not match persisted report', async () => {
      const store = {
        read: jest.fn(async () => ({
          status: 'saved',
          report_id: 'rep-other-id',
          report: { contract_version: 'keeper-report-v1', report_id: 'rep-other-id' }
        }))
      };

      const result = await getReportProgressV2({
        activeReportProgress: new Map(),
        terminalReceipts: new Map(),
        reportLatestStore: store,
        scope: { id: 'test-encl', kind: 'enclosure' },
        reportId: 'rep-wanted'
      });

      expect(result).toEqual({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'test-encl', kind: 'enclosure' },
        report_id: 'rep-wanted',
        status: 'unknown'
      });
    });

    test('old snapshots without report_id do not correlate and return unknown', async () => {
      const store = {
        read: jest.fn(async () => ({
          status: 'saved',
          saved_at: '2026-10-10T12:00:00Z',
          report: { contract_version: 'keeper-report-v1' } // legacy snapshot without report_id
        }))
      };

      const result = await getReportProgressV2({
        activeReportProgress: new Map(),
        terminalReceipts: new Map(),
        reportLatestStore: store,
        scope: { id: 'test-encl', kind: 'enclosure' },
        reportId: 'rep-new'
      });

      expect(result).toEqual({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'test-encl', kind: 'enclosure' },
        report_id: 'rep-new',
        status: 'unknown'
      });
    });
  });

  describe('4. generateLatestReport admission, conflict prevention, and settlement', () => {
    test('manual POST with valid reportId admits immediately and completes with saved status', async () => {
      const paths = makePaths(root);
      const activeReportProgress = new Map();
      const terminalReportReceipts = new Map();
      let publishedReportId = null;

      let inFlightPromise = null;
      const store = {
        withGeneration: async (_id, op) => op(),
        publish: jest.fn((scope, report, options) => {
          publishedReportId = options?.reportId;
          inFlightPromise = service.reportProgressV2(paths, 'custom-enclosure', 'rep-end-to-end-1');
          return {
            contract_version: 'keeper-report-latest-v1',
            scope,
            status: 'saved',
            saved_at: AS_OF,
            report,
            report_id: options?.reportId
          };
        }),
        read: jest.fn(async () => ({ status: 'absent' }))
      };

      const { service } = createService(root, {
        activeReportProgress,
        terminalReportReceipts,
        reportLatestStore: store,
        dateFactory: () => new Date(AS_OF),
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      const result = await service.generateLatestReport(paths, {
        timeframe: '7',
        sensors: 'false',
        reportId: 'rep-end-to-end-1'
      }, 'custom-enclosure');

      // During generation, reportProgressV2 saw generating
      const inFlight = await inFlightPromise;
      expect(inFlight).not.toBeNull();
      expect(inFlight.status).toBe('generating');
      expect(inFlight.contract_version).toBe('keeper-report-progress-v2');
      expect(inFlight.report_id).toBe('rep-end-to-end-1');

      expect(result.body.status).toBe('saved');
      expect(publishedReportId).toBe('rep-end-to-end-1');

      // After generation: active progress deleted, terminal receipt is saved
      expect(service.reportProgressExact('custom-enclosure', 'rep-end-to-end-1')).toEqual({ status: 'idle' });
      const completed = await service.reportProgressV2(paths, 'custom-enclosure', 'rep-end-to-end-1');
      expect(completed.status).toBe('saved');
      expect(completed.report_id).toBe('rep-end-to-end-1');
    });

    test('rejects duplicate or replayed report ID with conflict REPORT_GENERATION_IN_PROGRESS', async () => {
      const paths = makePaths(root);
      const activeReportProgress = new Map();
      const terminalReportReceipts = new Map();

      const store = {
        withGeneration: async (_id, op) => op(),
        publish: jest.fn((scope, report, options) => ({
          contract_version: 'keeper-report-latest-v1',
          scope,
          status: 'saved',
          saved_at: AS_OF,
          report,
          report_id: options?.reportId
        })),
        read: jest.fn(async () => ({ status: 'absent' }))
      };

      const { service } = createService(root, {
        activeReportProgress,
        terminalReportReceipts,
        reportLatestStore: store,
        dateFactory: () => new Date(AS_OF),
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      // 1. Run first generation
      await service.generateLatestReport(paths, {
        timeframe: '7',
        sensors: 'false',
        reportId: 'rep-replay-prevented'
      }, 'custom-enclosure');

      // 2. Replaying the same completed reportId must reject with 409 REPORT_GENERATION_IN_PROGRESS
      await expect(service.generateLatestReport(paths, {
        timeframe: '7',
        sensors: 'false',
        reportId: 'rep-replay-prevented'
      }, 'custom-enclosure')).rejects.toMatchObject({ code: 'REPORT_GENERATION_IN_PROGRESS' });
    });

    test('rejects malformed reportId on generateLatestReport', async () => {
      const paths = makePaths(root);
      const store = { withGeneration: async (_id, op) => op() };
      const { service } = createService(root, {
        reportLatestStore: store,
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      await expect(service.generateLatestReport(paths, {
        timeframe: '7',
        sensors: 'false',
        reportId: 'invalid/slashes/here'
      }, 'custom-enclosure')).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
    });
  });

  describe('5. Streaming acquisition with asymmetric and reversed reference streams', () => {
    test('asymmetric acquisition: reference arrives first, then enclosure arrives, advancing monotonically', () => {
      const calls = [];
      const setProgress = (...args) => calls.push(args);
      const tracker = createTelemetryProgressTracker(setProgress, true, {
        hasReference: true,
        referenceZoneId: 'ref-zone'
      });

      // 1. Reference first chunk (50% of reference window)
      tracker({
        target: 'reference',
        terrariumId: 'ref-zone',
        rowCount: 200,
        currentTimestamp: '2026-10-03T00:00:00Z',
        startISO: '2026-10-01T00:00:00Z',
        endISO: '2026-10-05T00:00:00Z',
        hasMore: true
      });
      // ref ratio = 0.5, enc ratio = 0; combined = 0.25; pct = Math.round(2 + 0.25 * 78) = 22
      expect(calls.at(-1)[2]).toBe(22);
      expect(calls.at(-1)[4].completed_units).toBe(200);

      // 2. Reference completes (100% of reference window)
      tracker({
        target: 'reference',
        terrariumId: 'ref-zone',
        rowCount: 500,
        currentTimestamp: '2026-10-05T00:00:00Z',
        startISO: '2026-10-01T00:00:00Z',
        endISO: '2026-10-05T00:00:00Z',
        hasMore: false
      });
      // ref ratio = 1.0, enc ratio = 0; combined = 0.5; pct = Math.round(2 + 0.5 * 78) = 41
      expect(calls.at(-1)[2]).toBe(41);
      expect(calls.at(-1)[4].completed_units).toBe(500);

      // 3. Enclosure now starts (25% of enclosure window)
      tracker({
        target: 'enclosure',
        rowCount: 100,
        currentTimestamp: '2026-10-02T00:00:00Z',
        startISO: '2026-10-01T00:00:00Z',
        endISO: '2026-10-05T00:00:00Z',
        hasMore: true
      });
      // ref ratio = 1.0, enc ratio = 0.25; combined = (1 + 0.25)/2 = 0.625; pct = Math.round(2 + 0.625 * 78) = 51
      expect(calls.at(-1)[2]).toBe(51);
      expect(calls.at(-1)[4].completed_units).toBe(600); // 500 ref + 100 enc

      // 4. Enclosure completes (100% of enclosure window)
      tracker({
        target: 'enclosure',
        rowCount: 600,
        currentTimestamp: '2026-10-05T00:00:00Z',
        startISO: '2026-10-01T00:00:00Z',
        endISO: '2026-10-05T00:00:00Z',
        hasMore: false
      });
      // combined = (1 + 1)/2 = 1.0; pct = 80
      expect(calls.at(-1)[2]).toBe(80);
      expect(calls.at(-1)[4].completed_units).toBe(1100);

      // Verify strict monotonicity across all updates
      for (let i = 1; i < calls.length; i++) {
        expect(calls[i][2]).toBeGreaterThanOrEqual(calls[i - 1][2]);
      }
    });

    test('handles failed acquisition stream by setting ratio to 1 and continuing safely', () => {
      const calls = [];
      const setProgress = (...args) => calls.push(args);
      const tracker = createTelemetryProgressTracker(setProgress, true, {
        hasReference: true,
        referenceZoneId: 'ref-zone'
      });

      // Reference fails immediately
      tracker({
        target: 'reference',
        terrariumId: 'ref-zone',
        rowCount: 0,
        failed: true
      });
      // Failed ratio treated as 1, combined = (0 + 1)/2 = 0.5; pct = 41
      expect(calls.at(-1)[2]).toBe(41);
      expect(calls.at(-1)[1]).toBe('Reference acquisition unavailable');
    });
  });

  describe('6. HTTP endpoint contracts & Demo isolation', () => {
    test.each(['run-1', null])('GET progress without an ID observes active generation %s', async reportId => {
      const paths = makePaths(root);
      const activeReportProgress = new Map();
      let finish;
      let entered;
      const started = new Promise(resolve => { entered = resolve; });
      const reportExecutor = {
        coordinateLatestGeneration: jest.fn(() => {
          entered();
          return new Promise(resolve => { finish = resolve; });
        })
      };
      const { service } = createService(root, {
        activeReportProgress, reportExecutor,
        reportLatestStore: { withGeneration: async (_id, op) => op() },
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });
      const app = express();
      app.use((req, _res, next) => { req.tPaths = paths; next(); });
      app.use(createDiagnosticRouter({ routes: ['reports'], service }));
      const generation = service.generateLatestReport(paths, reportId ? { reportId } : {}, 'custom-enclosure');
      await started;
      const res = await request(app).get('/api/reports/progress').query({ terrarium: 'custom-enclosure' });
      expect(res.body).toMatchObject({ status: 'generating', report_id: reportId });
      expect(JSON.stringify(res.body)).not.toMatch(/ledger|generationId|spool|private/);
      finish({ body: {} });
      await generation;
      const idle = await request(app).get('/api/reports/progress').query({ terrarium: 'custom-enclosure' });
      expect(idle.body).toEqual({ status: 'idle', report_id: null });
    });

    test('GET /api/reports/progress returns private, no-store and v2 protocol', async () => {
      const app = express();
      const service = {
        reportProgressV2: jest.fn(async (_paths, scopeId, reportId) => ({
          contract_version: 'keeper-report-progress-v2',
          scope: { id: scopeId, kind: 'enclosure' },
          report_id: reportId,
          status: 'unknown'
        }))
      };
      app.use((req, _res, next) => {
        req.tPaths = { terrarium: { id: 'cust-scope' }, demo: false };
        next();
      });
      app.use(createDiagnosticRouter({ routes: ['reports'], service }));

      const res = await request(app).get('/api/reports/progress').query({
        terrarium: 'cust-scope',
        reportId: 'poll-rep-1'
      });

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.body).toEqual({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'cust-scope', kind: 'enclosure' },
        report_id: 'poll-rep-1',
        status: 'unknown'
      });
    });

    test('Demo scope POST /api/reports accepts valid reportId and returns synthetic envelope', async () => {
      const app = express();
      app.use((req, _res, next) => {
        req.tPaths = { terrarium: { id: 'demo-arcadia' }, demo: true };
        next();
      });
      app.use(createArcadiaScopePolicyMiddleware());
      app.use(createDiagnosticRouter({ routes: ['reports'], service: {} }));

      // 1. Valid reportId
      const res = await request(app).post('/api/reports').query({
        terrarium: 'demo-arcadia',
        reportId: 'demo-manual-1'
      });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.body.status).toBe('synthetic');
      expect(res.body.report_id).toBe('demo-manual-1');
      expect(res.body.report.report_id).toBeUndefined();

      // 2. Invalid reportId returns 400
      const badRes = await request(app).post('/api/reports').query({
        terrarium: 'demo-arcadia',
        reportId: 'invalid/char!'
      });
      expect(badRes.status).toBe(400);

      // 3. Progress on demo returns v2 unknown with private, no-store
      const progRes = await request(app).get('/api/reports/progress').query({
        terrarium: 'demo-arcadia',
        reportId: 'demo-manual-1'
      });
      expect(progRes.status).toBe(200);
      expect(progRes.headers['cache-control']).toBe('private, no-store');
      expect(progRes.body).toEqual({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'demo-arcadia', kind: 'enclosure' },
        report_id: 'demo-manual-1',
        status: 'unknown',
        synthetic: true
      });
    });

    test('GET /api/reports/progress scope enforcement and error fallback', async () => {
      const app = express();
      const service = {
        reportProgressV2: jest.fn(async () => {
          throw new Error('synthetic progress failure');
        })
      };
      app.use((req, _res, next) => {
        req.tPaths = { terrarium: { id: 'cust-scope' }, demo: false };
        next();
      });
      app.use(createDiagnosticRouter({ routes: ['reports'], service }));

      // Missing terrarium scope returns 400
      const missingScope = await request(app).get('/api/reports/progress');
      expect(missingScope.status).toBe(400);

      // Mismatched terrarium scope returns 400
      const wrongScope = await request(app).get('/api/reports/progress').query({
        terrarium: 'wrong-scope',
        reportId: 'r1'
      });
      expect(wrongScope.status).toBe(400);

      // When reportProgressV2 throws, route falls back to v2 unknown status safely
      const failingProg = await request(app).get('/api/reports/progress').query({
        terrarium: 'cust-scope',
        reportId: 'r-fail'
      });
      expect(failingProg.status).toBe(200);
      expect(failingProg.body).toEqual({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'cust-scope', kind: 'enclosure' },
        report_id: 'r-fail',
        status: 'unknown'
      });

      // When reportProgressV2 throws with no reportId, route falls back to idle safely
      const failingNoId = await request(app).get('/api/reports/progress').query({
        terrarium: 'cust-scope'
      });
      expect(failingNoId.status).toBe(200);
      expect(failingNoId.body).toEqual({ status: 'idle', report_id: null });
    });

    test('POST /api/reports handles resident context unavailable and ambiguous status', async () => {
      const app = express();
      const service = {
        generateLatestReport: jest.fn()
          .mockResolvedValueOnce({ status: 503, body: { code: 'RESIDENT_CONTEXT_UNAVAILABLE' } })
          .mockResolvedValueOnce({ status: 503, body: { code: 'RESIDENT_CONTEXT_AMBIGUOUS' } })
      };
      app.use((req, _res, next) => {
        req.tPaths = { terrarium: { id: 'ctx-scope' }, demo: false };
        next();
      });
      app.use(createDiagnosticRouter({ routes: ['reports'], service }));

      const resUnavail = await request(app).post('/api/reports').query({ terrarium: 'ctx-scope' });
      expect(resUnavail.status).toBe(503);
      expect(resUnavail.body).toEqual({
        error: 'Saved enclosure context is unavailable.',
        code: 'RESIDENT_CONTEXT_UNAVAILABLE'
      });

      const resAmbiguous = await request(app).post('/api/reports').query({ terrarium: 'ctx-scope' });
      expect(resAmbiguous.status).toBe(503);
      expect(resAmbiguous.body).toEqual({
        error: 'Saved enclosure context is ambiguous.',
        code: 'RESIDENT_CONTEXT_AMBIGUOUS'
      });
    });
  });
});
