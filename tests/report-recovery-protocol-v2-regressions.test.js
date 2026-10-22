'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const express = require('express');
const request = require('supertest');

const {
  validReportId,
  parseReportId,
  recordTerminalReceipt,
  getTerminalReceipt,
  getReportProgressV2,
  createDumpProgressHandler,
  stepRecordProgress,
  stepFormattingProgress,
  FAILURE_CODES
} = require('../lib/report-progress');
const {
  createTelemetryProgressTracker
} = require('../lib/diagnostic-telemetry-presentation');
const {
  ReportProgressLedger,
  calculateScanRatio
} = require('../lib/report-work-pipeline');
const { createService, makePaths } = require('./helpers/report-service-fixture');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { createArcadiaScopePolicyMiddleware } = require('../lib/middleware/arcadia-scope-policy');
const { validReport } = require('./report-latest-fixture');
const { validateLatestRecord } = require('../lib/report-response-validation');

describe('Report Recovery & Progress Protocol v2 Regressions Test Suite', () => {
  let root;
  const AS_OF = '2026-10-15T12:00:00.000Z';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rep-rec-v2-reg-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('7. Edge cases for getReportProgressV2 and reportProgressV2', () => {
    test('reportProgressV2 returns idle for empty, null, or non-string reportId', async () => {
      const paths = makePaths(root);
      const { service } = createService(root, {
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      expect(await service.reportProgressV2(paths, 'custom-enclosure', '')).toEqual({ status: 'idle', report_id: null });
      expect(await service.reportProgressV2(paths, 'custom-enclosure', null)).toEqual({ status: 'idle', report_id: null });
      expect(await service.reportProgressV2(paths, 'custom-enclosure', undefined)).toEqual({ status: 'idle', report_id: null });
      expect(await service.reportProgressV2(paths, 'custom-enclosure', 123)).toEqual({ status: 'idle', report_id: null });
    });

    test('getReportProgressV2 handles reference scope kind and default dateFactory', async () => {
      const activeMap = new Map();
      activeMap.set('ref-zone:r-ref', {
        step: 1,
        total_steps: 4,
        action: 'Starting…',
        stage: 'acquisition',
        pct: 5,
        started_at: Date.now() - 100
      });

      const refResult = await getReportProgressV2({
        activeReportProgress: activeMap,
        scope: { id: 'ref-zone', kind: 'reference' },
        reportId: 'r-ref'
      });

      expect(refResult.scope.kind).toBe('reference');
      expect(refResult.status).toBe('generating');
      expect(refResult.completed_units).toBeNull();
      expect(refResult.total_units).toBeNull();
      expect(refResult.unit).toBeNull();
      expect(refResult.elapsed_ms).toBeGreaterThanOrEqual(0);
    });

    test('getReportProgressV2 handles throwing store safely and returns unknown', async () => {
      const store = {
        read: jest.fn(async () => {
          throw new Error('store failure');
        })
      };

      const result = await getReportProgressV2({
        activeReportProgress: new Map(),
        terminalReceipts: new Map(),
        reportLatestStore: store,
        scope: { id: 'test-encl', kind: 'enclosure' },
        reportId: 'rep-throw'
      });

      expect(result.status).toBe('unknown');
    });
  });

  describe('8. Conflict safety on active and persisted report IDs', () => {
    test('generateLatestReport rejects report ID if already active in progress map', async () => {
      const paths = makePaths(root);
      const activeReportProgress = new Map();
      activeReportProgress.set('custom-enclosure:active-rep-1', {
        step: 1,
        total_steps: 4,
        action: 'Active generation',
        pct: 10
      });

      const { service } = createService(root, {
        activeReportProgress,
        reportLatestStore: { withGeneration: async (_id, op) => op() },
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      await expect(service.generateLatestReport(paths, {
        timeframe: '7',
        sensors: 'false',
        reportId: 'active-rep-1'
      }, 'custom-enclosure')).rejects.toMatchObject({ code: 'REPORT_GENERATION_IN_PROGRESS' });
    });

    test('generateLatestReport rejects report ID if already saved in reportLatestStore', async () => {
      const paths = makePaths(root);
      const store = {
        withGeneration: async (_id, op) => op(),
        read: jest.fn(async () => ({
          status: 'saved',
          report_id: 'already-saved-id',
          report: { contract_version: 'keeper-report-v1', report_id: 'already-saved-id' }
        }))
      };

      const { service } = createService(root, {
        reportLatestStore: store,
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      await expect(service.generateLatestReport(paths, {
        timeframe: '7',
        sensors: 'false',
        reportId: 'already-saved-id'
      }, 'custom-enclosure')).rejects.toMatchObject({ code: 'REPORT_GENERATION_IN_PROGRESS' });
    });

    test('records terminal failure receipt when validation fails and cleans up active progress', async () => {
      const paths = makePaths(root);
      const activeReportProgress = new Map();
      const terminalReportReceipts = new Map();

      const { service } = createService(root, {
        activeReportProgress,
        terminalReportReceipts,
        reportLatestStore: { withGeneration: async (_id, op) => op() },
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' }),
        buildContextBaselineMarkdown: () => '' // empty or breaking if needed
      });

      // Pass an invalid date parameter that fails report compilation
      const failResult = await service.generateLatestReport(paths, {
        startDate: 'not-a-date',
        endDate: '2026-10-12',
        sensors: 'false',
        reportId: 'rep-val-failed'
      }, 'custom-enclosure');

      expect(failResult.status).toBe(400);
      expect(activeReportProgress.has('custom-enclosure:rep-val-failed')).toBe(false);
      const terminal = await service.reportProgressV2(paths, 'custom-enclosure', 'rep-val-failed');
      expect(terminal.status).toBe('failed');
      expect(terminal.code).toBe('DATA_REPORT_RANGE_INVALID');
    });

    test('records terminal uncertain receipt when store throws REPORT_SAVE_UNCERTAIN', async () => {
      const paths = makePaths(root);
      const activeReportProgress = new Map();
      const terminalReportReceipts = new Map();
      const store = {
        withGeneration: async (_id, op) => op(),
        publish: () => {
          throw Object.assign(new Error('uncertain durability'), { code: 'REPORT_SAVE_UNCERTAIN' });
        }
      };

      const { service } = createService(root, {
        activeReportProgress,
        terminalReportReceipts,
        reportLatestStore: store,
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      await expect(service.generateLatestReport(paths, {
        timeframe: '7',
        sensors: 'false',
        reportId: 'rep-uncertain-store'
      }, 'custom-enclosure')).rejects.toMatchObject({ code: 'REPORT_SAVE_UNCERTAIN' });

      expect(activeReportProgress.has('custom-enclosure:rep-uncertain-store')).toBe(false);
      const terminal = await service.reportProgressV2(paths, 'custom-enclosure', 'rep-uncertain-store');
      expect(terminal.status).toBe('uncertain');
    });

    test('records terminal failed receipt when store throws REPORT_SAVE_TOO_LARGE', async () => {
      const paths = makePaths(root);
      const activeReportProgress = new Map();
      const terminalReportReceipts = new Map();
      const store = {
        withGeneration: async (_id, op) => op(),
        publish: () => {
          throw Object.assign(new Error('too large'), { code: 'REPORT_SAVE_TOO_LARGE' });
        }
      };

      const { service } = createService(root, {
        activeReportProgress,
        terminalReportReceipts,
        reportLatestStore: store,
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      await expect(service.generateLatestReport(paths, {
        timeframe: '7',
        sensors: 'false',
        reportId: 'rep-large-store'
      }, 'custom-enclosure')).rejects.toMatchObject({ code: 'REPORT_SAVE_TOO_LARGE' });

      expect(activeReportProgress.has('custom-enclosure:rep-large-store')).toBe(false);
      const terminal = await service.reportProgressV2(paths, 'custom-enclosure', 'rep-large-store');
      expect(terminal.status).toBe('failed');
      expect(terminal.code).toBe('REPORT_SAVE_TOO_LARGE');
    });
  });

  describe('9. Real ledger-backed acquisition streaming end-to-end', () => {
    test('streams acquisition chunks through sensorsService onProgress and advances visibly', async () => {
      const paths = makePaths(root);
      const recordedSteps = [];
      const activeReportProgress = new Map();
      const origSet = activeReportProgress.set.bind(activeReportProgress);
      activeReportProgress.set = (k, v) => {
        recordedSteps.push({ ...v });
        return origSet(k, v);
      };

      const streamHistory = jest.fn(async ({ onProgress }) => {
        // Stream chunk 1: 25% of enclosure scan
        onProgress?.({
          target: 'enclosure',
          rowCount: 250,
          currentTimestamp: '2026-10-09T00:00:00Z',
          startISO: '2026-10-08T00:00:00Z',
          endISO: '2026-10-12T00:00:00Z',
          hasMore: true
        });
        // Stream chunk 2: 75% of enclosure scan
        onProgress?.({
          target: 'enclosure',
          rowCount: 750,
          currentTimestamp: '2026-10-11T00:00:00Z',
          startISO: '2026-10-08T00:00:00Z',
          endISO: '2026-10-12T00:00:00Z',
          hasMore: true
        });
        // Stream chunk 3: complete scan
        onProgress?.({
          target: 'enclosure',
          rowCount: 1000,
          currentTimestamp: '2026-10-12T00:00:00Z',
          startISO: '2026-10-08T00:00:00Z',
          endISO: '2026-10-12T00:00:00Z',
          hasMore: false
        });

        return {
          source: 'canonical',
          diagnostics: [],
          terrariumHistory: {
            contract_version: 'sensor-telemetry-v2',
            probe_series: [{ series_id: 'p1', name: 'Probe 1', recorded_label: 'p1' }],
            rows: [
              { timestamp: '2026-10-10T12:00:00Z', readings: { p1: { temp_c: 24, humidity_pct: 60 } } }
            ]
          }
        };
      });

      const sensorsService = {
        trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
        fetchLatest: jest.fn(async () => ({
          contract_version: 'sensor-telemetry-v2',
          timestamp: AS_OF,
          probe_series: [{ series_id: 'p1', name: 'Probe 1', recorded_label: 'p1' }],
          readings: { p1: { temp_c: 24, humidity_pct: 60 } }
        })),
        loadSensorHistoryWindow: streamHistory
      };

      const store = {
        withGeneration: async (_id, op) => op(),
        publish: jest.fn((scope, report, options) => ({
          contract_version: 'keeper-report-latest-v1',
          scope,
          status: 'saved',
          saved_at: AS_OF,
          report,
          report_id: options?.reportId
        }))
      };

      const { service } = createService(root, {
        activeReportProgress,
        sensorsService,
        reportLatestStore: store,
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      const result = await service.generateLatestReport(paths, {
        timeframe: '7',
        sensors: 'true',
        reportId: 'rep-stream-real'
      }, 'custom-enclosure');

      expect(result.body.status).toBe('saved');
      expect(streamHistory).toHaveBeenCalledTimes(1);

      // Verify that progress recorded visibly advancing percentages during acquisition
      const acqSteps = recordedSteps.filter(s => s.stage === 'acquisition');
      expect(acqSteps.length).toBeGreaterThanOrEqual(4);
      expect(acqSteps[0].pct).toBe(0); // initial admission
      expect(acqSteps.some(s => s.pct === 2 && s.action.includes('latest'))).toBe(true);
      expect(acqSteps.some(s => s.pct === 5 && s.action.includes('historical'))).toBe(true);

      // Strictly monotonic across all steps
      for (let i = 1; i < recordedSteps.length; i++) {
        expect(recordedSteps[i].pct).toBeGreaterThanOrEqual(recordedSteps[i - 1].pct);
      }
      // Reached 100 on durable commit
      expect(recordedSteps.at(-1).pct).toBe(100);
      expect(recordedSteps.at(-1).stage).toBe('assembly');
    });
  });

  describe('10. Composed oracle remediation regressions', () => {
    test('1) envelope report_id sole authoritative identity: envelope A nested B rejects; legacy without envelope ID cannot correlate', async () => {
      const scope = { id: 'custom-enclosure', kind: 'enclosure' };
      const report = validReport();
      report.report_id = 'nested-B';

      // Conflicting envelope A vs nested B must be rejected by validator
      const conflictingRecord = {
        contract_version: 'keeper-report-latest-v1',
        scope,
        status: 'saved',
        saved_at: AS_OF,
        report,
        report_id: 'envelope-A'
      };
      expect(() => validateLatestRecord(conflictingRecord, scope)).toThrow(
        expect.objectContaining({ code: 'REPORT_RECORD_INVALID' })
      );

      // getReportProgressV2 MUST NOT fallback to nested report.report_id
      const storeWithNestedOnly = {
        read: jest.fn(async () => ({
          status: 'saved',
          saved_at: AS_OF,
          report: { contract_version: 'keeper-report-v1', report_id: 'nested-B' }
          // NO envelope report_id
        }))
      };

      const result = await getReportProgressV2({
        activeReportProgress: new Map(),
        terminalReceipts: new Map(),
        reportLatestStore: storeWithNestedOnly,
        scope,
        reportId: 'nested-B'
      });
      // MUST NOT return saved! Legacy without envelope ID cannot correlate!
      expect(result.status).toBe('unknown');
    });

    test('2) restore-blocked status and admission performs 0 artifact reads', async () => {
      const paths = makePaths(root);
      const store = {
        withGeneration: async (_id, op) => op(),
        read: jest.fn(async () => ({ status: 'saved' }))
      };
      const fence = { isBlocked: jest.fn(() => true), epoch: () => 0 };

      const { service } = createService(root, {
        reportLatestStore: store,
        reportRestoreFence: fence,
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      // 1. Admission of generateLatestReport throws REPORT_RESTORE_BLOCKED with 0 artifact reads
      await expect(service.generateLatestReport(paths, {
        timeframe: '7',
        sensors: 'false',
        reportId: 'fence-rep-1'
      }, 'custom-enclosure')).rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });
      expect(store.read).toHaveBeenCalledTimes(0);

      // 2. reportProgressV2 when fence is blocked returns unknown with 0 artifact reads
      const prog = await service.reportProgressV2(paths, 'custom-enclosure', 'fence-unstarted-rep');
      expect(prog.status).toBe('unknown');
      expect(store.read).toHaveBeenCalledTimes(0);
    });

    test('3) post-publish progress.set fault preserves saved receipt; unexpected publish fault marks uncertain', async () => {
      const paths = makePaths(root);
      const activeReportProgress = new Map();
      const terminalReportReceipts = new Map();
      let published = false;

      // Faulty progress setter that throws immediately after publish
      const origSet = activeReportProgress.set.bind(activeReportProgress);
      activeReportProgress.set = (k, v) => {
        if (published) {
          throw new Error('synthetic notification failure post-commit');
        }
        return origSet(k, v);
      };

      const store = {
        withGeneration: async (_id, op) => op(),
        publish: jest.fn((scope, report, options) => {
          published = true;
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
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      // Generation should succeed and mark saved receipt even if notification throws
      const result = await service.generateLatestReport(paths, {
        timeframe: '7',
        sensors: 'false',
        reportId: 'postcommit-fault-rep'
      }, 'custom-enclosure');

      expect(result.body.status).toBe('saved');
      const terminal = await service.reportProgressV2(paths, 'custom-enclosure', 'postcommit-fault-rep');
      expect(terminal.status).toBe('saved');

      // Unexpected publication error must be classified as uncertain, never fabricated as definite no-save
      const uncertainStore = {
        withGeneration: async (_id, op) => op(),
        publish: () => {
          throw new Error('unexpected disk controller failure');
        }
      };
      const { service: uncertainService } = createService(root, {
        activeReportProgress: new Map(),
        terminalReportReceipts,
        reportLatestStore: uncertainStore,
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      await expect(uncertainService.generateLatestReport(paths, {
        timeframe: '7',
        sensors: 'false',
        reportId: 'unexpected-pub-rep'
      }, 'custom-enclosure')).rejects.toThrow();

      const uncertainReceipt = await uncertainService.reportProgressV2(paths, 'custom-enclosure', 'unexpected-pub-rep');
      expect(uncertainReceipt.status).toBe('uncertain');
    });

    test('4) shared ID parser rejects arrays, whitespace/padded IDs, and conflicting aliases in prod and Demo', async () => {
      const app = express();
      const service = {
        generateLatestReport: jest.fn(),
        reportProgressV2: jest.fn()
      };
      app.use((req, _res, next) => {
        const isDemo = req.query.terrarium === 'demo-arcadia';
        req.tPaths = { terrarium: { id: req.query.terrarium || 'custom-enclosure' }, demo: isDemo };
        next();
      });
      app.use(createArcadiaScopePolicyMiddleware());
      app.use(createDiagnosticRouter({ routes: ['reports'], service }));

      // Production POST rejects arrays, padded IDs, and conflicting aliases with 400
      expect((await request(app).post('/api/reports').query({ terrarium: 'custom-enclosure', reportId: ['a', 'b'] })).status).toBe(400);
      expect((await request(app).post('/api/reports').query({ terrarium: 'custom-enclosure', reportId: '  padded-id  ' })).status).toBe(400);
      expect((await request(app).post('/api/reports').query({ terrarium: 'custom-enclosure', reportId: 'id-a', report_id: 'id-b' })).status).toBe(400);

      // Demo POST rejects arrays, padded IDs, and conflicting aliases with 400
      expect((await request(app).post('/api/reports').query({ terrarium: 'demo-arcadia', reportId: ['a', 'b'] })).status).toBe(400);
      expect((await request(app).post('/api/reports').query({ terrarium: 'demo-arcadia', reportId: '  padded-id  ' })).status).toBe(400);
      expect((await request(app).post('/api/reports').query({ terrarium: 'demo-arcadia', reportId: 'id-a', report_id: 'id-b' })).status).toBe(400);

      // Production GET progress returns unknown with empty report_id (no raw echo)
      const prodProgArr = await request(app).get('/api/reports/progress').query({ terrarium: 'custom-enclosure', reportId: ['a', 'b'] });
      expect(prodProgArr.status).toBe(200);
      expect(prodProgArr.body).toEqual({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'custom-enclosure', kind: 'enclosure' },
        report_id: '',
        status: 'unknown'
      });

      const prodProgPadded = await request(app).get('/api/reports/progress').query({ terrarium: 'custom-enclosure', reportId: '  padded  ' });
      expect(prodProgPadded.body.status).toBe('unknown');
      expect(prodProgPadded.body.report_id).toBe('');

      // Demo GET progress returns unknown with empty report_id (no raw echo)
      const demoProgArr = await request(app).get('/api/reports/progress').query({ terrarium: 'demo-arcadia', reportId: ['a', 'b'] });
      expect(demoProgArr.body).toEqual({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'demo-arcadia', kind: 'enclosure' },
        report_id: '',
        status: 'unknown',
        synthetic: true
      });
    });

    test('5) composed tracker: partial17 -> {} stays at 17 without jumping to 60; composed legitimate empty completes only explicit', () => {
      const calls = [];
      const setProgress = (...args) => calls.push(args);
      const tracker = createTelemetryProgressTracker(setProgress, true, {
        hasReference: true,
        referenceZoneId: 'room-ref'
      });

      // Stream partial chunk reaching 22%
      tracker({
        target: 'reference',
        terrariumId: 'room-ref',
        rowCount: 100,
        currentTimestamp: '2026-10-03T00:00:00Z',
        startISO: '2026-10-01T00:00:00Z',
        endISO: '2026-10-05T00:00:00Z',
        hasMore: true
      });
      expect(calls.at(-1)[2]).toBe(22);

      // Receiving empty payload {} MUST NOT jump to completion! MUST stay at 22%!
      tracker({});
      expect(calls.at(-1)[2]).toBe(22);

      // Composed legitimate empty: explicit hasMore === false with 0 rows
      const emptyCalls = [];
      const emptyTracker = createTelemetryProgressTracker((...args) => emptyCalls.push(args), true, {
        hasReference: false
      });
      emptyTracker({
        target: 'enclosure',
        rowCount: 0,
        hasMore: false
      });
      expect(emptyCalls.at(-1)[2]).toBe(80); // explicit completion reaches 80
    });

    test('6) withGeneration admission initializes active metadata before first await; deferred store read sees generating', async () => {
      const paths = makePaths(root);
      const activeReportProgress = new Map();
      const terminalReportReceipts = new Map();

      let resolveDeferredRead;
      const deferredReadPromise = new Promise(resolve => {
        resolveDeferredRead = resolve;
      });

      const store = {
        withGeneration: async (_id, op) => op(),
        read: jest.fn(async () => {
          // Defer the first storage read
          await deferredReadPromise;
          return { status: 'absent' };
        }),
        publish: jest.fn((scope, report, options) => ({
          contract_version: 'keeper-report-latest-v1',
          scope,
          status: 'saved',
          saved_at: AS_OF,
          report,
          report_id: options?.reportId
        }))
      };

      const { service } = createService(root, {
        activeReportProgress,
        terminalReportReceipts,
        reportLatestStore: store,
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      // Start generation (which pauses inside the deferred read)
      const genPromise = service.generateLatestReport(paths, {
        timeframe: '7',
        sensors: 'false',
        reportId: 'deferred-read-rep'
      }, 'custom-enclosure');

      // Before store read resolves, progress MUST be generating (NOT unknown!)
      const inFlight = await service.reportProgressV2(paths, 'custom-enclosure', 'deferred-read-rep');
      expect(inFlight.status).toBe('generating');
      expect(inFlight.pct).toBe(0);

      // Now resolve the deferred storage read
      resolveDeferredRead();

      // Generation completes to late settle with status saved
      const result = await genPromise;
      expect(result.body.status).toBe('saved');
      const settled = await service.reportProgressV2(paths, 'custom-enclosure', 'deferred-read-rep');
      expect(settled.status).toBe('saved');
    });

    test('covers report-progress, report-work-pipeline, and telemetry-presentation remaining branch edge cases', async () => {
      // 1. getReportProgressV2 with null scope and missing reader/store
      const nullScopeResult = await getReportProgressV2({
        scope: null,
        reportId: 'valid-id'
      });
      expect(nullScopeResult.scope).toEqual({ id: undefined, kind: 'enclosure' });
      expect(nullScopeResult.status).toBe('unknown');

      // 2. createDumpProgressHandler without progressKey and without activeReportProgress
      const noKeyMap = new Map();
      const noKeyHandler = createDumpProgressHandler({
        reportId: 'no-key-rep',
        structured: true,
        progressKey: '',
        activeReportProgress: noKeyMap
      });
      expect(noKeyHandler).toBeDefined();

      // 3. createDumpProgressHandler structured with ledger but without explicit pct in stageWork
      const ledgerMap = new Map();
      const ledger = new ReportProgressLedger({ forLatestSave: true });
      const ledgerHandler = createDumpProgressHandler({
        reportId: 'ledger-rep',
        structured: true,
        progressKey: 'k:ledger-rep',
        activeReportProgress: ledgerMap,
        ledger
      });
      ledgerHandler(1, 'reading', null, 4, { stage: 'acquisition' });
      expect(ledgerMap.get('k:ledger-rep').pct).toBe(0);
      ledgerHandler(1, 'reading-pct', undefined, 4, { stage: 'acquisition', pct: 25 });
      expect(ledgerMap.get('k:ledger-rep').pct).toBe(25);

      // 4. createDumpProgressHandler legacy non-staged
      const legMap = new Map();
      const legHandler = createDumpProgressHandler({
        reportId: 'leg-rep',
        structured: false,
        progressKey: 'k:leg',
        fallbackKey: 'f:leg',
        activeReportProgress: legMap
      });
      legHandler(1, 'legacy non-staged', 10, 5);
      expect(legMap.get('k:leg').pct).toBe(10);
      expect(legMap.get('f:leg').pct).toBe(10);

      // 5. stepRecordProgress & stepFormattingProgress without yieldEventLoop and structured: false
      const stepCalls = [];
      const setProg = (...args) => stepCalls.push(args);
      await stepRecordProgress(setProg, false, { includeSensors: true }, null);
      expect(stepCalls.length).toBe(1);
      await stepFormattingProgress(setProg, false, { includeSensors: true }, null);
      expect(stepCalls.length).toBe(2);

      // 6. ReportProgressLedger recordAcquisitionRows and recordAcquisitionPct with invalid inputs
      const testLedger = new ReportProgressLedger({ forLatestSave: true });
      testLedger.recordAcquisitionRows('not-a-number');
      expect(testLedger.completedUnits).toBe(0);
      testLedger.recordAcquisitionRows(NaN);
      expect(testLedger.completedUnits).toBe(0);
      testLedger.recordAcquisitionPct('invalid-pct');
      expect(testLedger.pct).toBe(0);
      testLedger.recordAcquisitionPct(NaN);
      expect(testLedger.pct).toBe(0);

      // 7. ReportProgressLedger pct when downstreamPlanned is 0
      const emptyDownstreamWithAcq = new ReportProgressLedger({ forLatestSave: true });
      emptyDownstreamWithAcq.seal({
        attemptedAcquisitions: ['acquire:latest'],
        includeSensors: false,
        forLatestSave: false
      });
      // Force plannedIds to only have acquire
      emptyDownstreamWithAcq._plannedIds = new Set(['acquire:latest']);
      emptyDownstreamWithAcq._completedIds = new Set(['acquire:latest']);
      expect(emptyDownstreamWithAcq.pct).toBe(99);

      const emptyDownstreamNoAcq = new ReportProgressLedger({ forLatestSave: false });
      emptyDownstreamNoAcq.seal({
        attemptedAcquisitions: [],
        includeSensors: false,
        forLatestSave: false
      });
      emptyDownstreamNoAcq._plannedIds = new Set();
      emptyDownstreamNoAcq._completedIds = new Set();
      expect(emptyDownstreamNoAcq.pct).toBe(99);

      // 8. calculateScanRatio edge cases
      expect(calculateScanRatio()).toBeNull();
      expect(calculateScanRatio({ failed: true })).toBe(1);
      expect(calculateScanRatio({ hasMore: true, startISO: 'invalid', endISO: '2026-10-01' })).toBe(0);
      expect(calculateScanRatio({ hasMore: undefined, startISO: 'invalid', endISO: '2026-10-01' })).toBeNull();

      // 9. routes/diagnostic.js GET /api/reports/progress with empty reportId on v2-capable service
      const app = express();
      app.use((req, _res, next) => {
        req.tPaths = { terrarium: { id: 'test-v2-scope' }, demo: false };
        next();
      });
      app.use(createDiagnosticRouter({ routes: ['reports'], service: { reportProgressV2: async () => ({}) } }));
      const emptyIdRes = await request(app).get('/api/reports/progress').query({ terrarium: 'test-v2-scope', reportId: '' });
      expect(emptyIdRes.body).toEqual({ status: 'idle', report_id: null });
    });
  });
});
