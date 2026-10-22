'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  ReportProgressLedger
} = require('../lib/report-work-pipeline');
const {
  createDumpProgressHandler,
  getReportProgressExact,
  reportProgressKey
} = require('../lib/report-progress');
const {
  analyzeSensorTelemetryEvidence,
  analyzeSensorTelemetryEvidenceAsync,
  resolveReportWindows
} = require('../lib/sensor-report-telemetry');
const {
  createDiagnosticTelemetryReport
} = require('../lib/diagnostic-telemetry');
const {
  createTelemetryProgressTracker
} = require('../lib/diagnostic-telemetry-presentation');
const { createService, makePaths } = require('./helpers/report-service-fixture');

function captureCheckpoint(value) {
  return { ...value, inventory: value.ledger.sealed ? [...value.ledger.plannedIds] : null,
    completed: [...value.ledger.completedIds], durable: value.ledger.durablePublished };
}

function assertExactTrace(trace) {
  let previous = 0;
  let inventory;
  const stageFor = id => id.startsWith('acquire:') ? 'acquisition' : id.startsWith('telemetry:') ? 'calculation'
    : 'assembly';
  for (const update of trace) {
    expect(update.pct).toBeGreaterThanOrEqual(previous);
    previous = update.pct;
    if (!update.inventory) {
      expect(update.pct).toBeGreaterThanOrEqual(0);
      expect(update.pct).toBeLessThanOrEqual(80);
      expect(update.total_units).toBeNull();
      continue;
    }
    if (inventory) expect(update.inventory.every(id => inventory.includes(id))).toBe(true);
    inventory = update.inventory;
    expect(update.completed.every(id => inventory.includes(id))).toBe(true);
    const downstreamPlanned = inventory.filter(id => !id.startsWith('acquire:'));
    const downstreamCompleted = update.completed.filter(id => !id.startsWith('acquire:'));
    const hasAcq = inventory.some(id => id.startsWith('acquire:'));
    const acqPct = update.ledger?._acquisitionPct || 0;
    let expectedPct;
    if (update.durable) {
      expectedPct = 100;
    } else if (hasAcq) {
      const calcPlanned = downstreamPlanned.filter(id => id.startsWith('telemetry:')).length;
      const calcCompleted = downstreamCompleted.filter(id => id.startsWith('telemetry:')).length;
      const assemblyPlanned = downstreamPlanned.length - calcPlanned;
      const assemblyCompleted = downstreamCompleted.length - calcCompleted;
      let rawPct;
      if (calcPlanned > 0 && calcCompleted < calcPlanned) {
        rawPct = 80 + Math.floor(12 * calcCompleted / calcPlanned);
      } else if (assemblyPlanned > 0) {
        rawPct = 92 + Math.floor(7 * assemblyCompleted / assemblyPlanned);
      } else {
        rawPct = 80 + Math.floor(19 * downstreamCompleted.length / downstreamPlanned.length);
      }
      expectedPct = Math.min(99, Math.max(acqPct, rawPct));
    } else {
      expectedPct = Math.min(99, Math.floor(99 * downstreamCompleted.length / downstreamPlanned.length));
    }
    expect(update.pct).toBe(expectedPct);
    const stageItems = inventory.filter(id => stageFor(id) === update.stage);
    expect(update.total_units).toBe(stageItems.length);
    expect(update.completed_units).toBe(stageItems.filter(id => update.completed.includes(id)).length);
  }
}

describe('Reports Reliability Progress & Checkpoint Ledger Suite', () => {
  let root;
  const AS_OF = '2026-10-15T12:00:00.000Z';
  const TIMEZONE = 'America/New_York';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rep-rel-prog-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeSampleEnvelope(terrariumId, count = 10) {
    const rows = [];
    const baseTime = Date.parse('2026-10-08T00:00:00.000Z');
    for (let i = 0; i < count; i++) {
      rows.push({
        timestamp: new Date(baseTime + i * 3600000 * 12).toISOString(),
        readings: {
          'probe-1': { temp_c: 24.5, humidity_pct: 70.0 }
        }
      });
    }
    return {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [
        { series_id: 'probe-1', name: 'Probe 1', recorded_label: 'Basking' }
      ],
      rows
    };
  }

  describe('1. ReportProgressLedger unit contracts', () => {
    test('holds pct 0 during acquisition and records rows; sealing fixes planned inventory', () => {
      const ledger = new ReportProgressLedger({ forLatestSave: true });
      expect(ledger.sealed).toBe(false);
      expect(ledger.pct).toBe(0);
      expect(ledger.unit).toBe('history_rows');
      expect(ledger.totalUnits).toBeNull();
      expect(ledger.completedUnits).toBe(0);

      // Record incoming rows during acquisition
      ledger.recordAcquisitionRows(150);
      expect(ledger.completedUnits).toBe(150);
      expect(ledger.pct).toBe(0);
      expect(ledger.unit).toBe('history_rows');

      // Seal inventory with 2 acquisitions and calculation work items
      ledger.seal({
        attemptedAcquisitions: ['acquire:latest', 'acquire:history'],
        includeSensors: true,
        hasSensors: true,
        windows: [{ id: 'w1', available: true, mode: 'rolling_24h' }],
        descriptors: [{ series_id: 'p1', recorded_label: 'p1' }],
        ambientRows: 0,
        hasRoomReference: false,
        inclusions: { includeWeights: true, includeLengths: false, includeNotes: true },
        suppressResidentRecords: false,
        hasNotesDir: true,
        forLatestSave: true
      });

      expect(ledger.sealed).toBe(true);
      expect(ledger.unit).toBe('work_items');
      expect(typeof ledger.totalUnits).toBe('number');
      expect(ledger.totalUnits).toBeGreaterThan(0);
      // The 2 attempted acquisitions were pre-credited upon seal
      expect(ledger.completedUnits).toBe(2);
      expect(ledger.pct).toBe(80);

      // Attempting to seal again must NOT change planned inventory (no denominator growth)
      const initialTotal = ledger.totalUnits;
      ledger.seal({ attemptedAcquisitions: ['extra:task'] });
      expect(ledger.totalUnits).toBe(initialTotal);
    });

    test('deduplicates completed IDs and adheres to min(99, floor(100*done/planned)) until durable publish', () => {
      const ledger = new ReportProgressLedger({ forLatestSave: true });
      ledger.seal({
        attemptedAcquisitions: ['a1'],
        includeSensors: false,
        inclusions: { includeWeights: false, includeLengths: false, includeNotes: false },
        forLatestSave: true
      });

      const total = ledger.totalUnits;
      // Complete operations one by one
      for (const id of ledger.plannedIds) {
        if (id === 'pipeline:publish') continue; // keep publish uncompleted
        ledger.complete(id);
        // Calling complete twice for same id does not advance count
        ledger.complete(id);
      }

      // Even when all operations except publish are done, pct is strictly capped at 99
      expect(ledger.pct).toBeLessThanOrEqual(99);
      expect(ledger.durablePublished).toBe(false);

      // Successful durable publish return enables 100
      ledger.markDurablePublished();
      expect(ledger.durablePublished).toBe(true);
      expect(ledger.pct).toBe(100);
    });

    test('fail-soft pruning removes only unstarted descendants', () => {
      const ledger = new ReportProgressLedger({ forLatestSave: false });
      ledger.seal({
        attemptedAcquisitions: ['a1'],
        includeSensors: true,
        hasSensors: true,
        windows: [{ id: 'w1', available: true, mode: 'rolling_24h' }],
        descriptors: [{ series_id: 'p1', recorded_label: 'p1' }],
        ambientRows: 10,
        ambientWindows: [{ id: 'w1', available: true, mode: 'rolling_24h' }],
        ambientDescriptors: [{ series_id: 'amb1', recorded_label: 'amb1' }],
        forLatestSave: false
      });

      const totalBefore = ledger.totalUnits;
      // Complete window setup
      ledger.complete('telemetry:ambient_window_setup:w1');
      const completedBefore = ledger.completedUnits;

      // Fail-soft ambient error occurs: prune unstarted ambient tasks
      ledger.pruneUnstartedPrefix('telemetry:ambient_');
      expect(ledger.totalUnits).toBeLessThan(totalBefore);
      // The already completed task was NOT removed from completedIds
      expect(ledger.completedUnits).toBe(completedBefore);
    });

    test('read-only GET (forLatestSave: false) never plans publish and never reaches 100', () => {
      const ledger = new ReportProgressLedger({ forLatestSave: false });
      ledger.seal({
        attemptedAcquisitions: ['a1'],
        includeSensors: false,
        inclusions: {},
        forLatestSave: false
      });

      expect(ledger.plannedIds.has('pipeline:publish')).toBe(false);
      for (const id of ledger.plannedIds) {
        ledger.complete(id);
      }
      expect(ledger.completedUnits).toBe(ledger.totalUnits);
      // Must hold at 99, never claiming durable completion
      expect(ledger.pct).toBe(99);
    });
  });

  describe('2. Telemetry asynchronous evaluation & sync parity', () => {
    test('evaluateWindowEvidenceAsync matches synchronous evaluateWindowEvidence byte-for-byte with per-metric yields', async () => {
      const history = makeSampleEnvelope('t1', 14);
      const windows = resolveReportWindows({
        asOf: AS_OF,
        selectedDays: 7,
        timezone: TIMEZONE,
        terrariumHistory: history
      });
      const schedule = [{ start_time: '08:00', end_time: '20:00' }];

      const syncResult = analyzeSensorTelemetryEvidence({
        asOf: AS_OF,
        timezone: TIMEZONE,
        terrariumHistory: history,
        windows,
        mainLightsSchedule: schedule
      });

      const yields = [];
      const completedOps = [];
      const yieldFn = jest.fn(async () => { yields.push(Date.now()); });
      const onOperationComplete = jest.fn(op => { completedOps.push(op.id); });

      const asyncResult = await analyzeSensorTelemetryEvidenceAsync({
        asOf: AS_OF,
        timezone: TIMEZONE,
        terrariumHistory: history,
        windows,
        mainLightsSchedule: schedule,
        yieldEventLoop: yieldFn,
        onOperationComplete
      });

      expect(asyncResult).toEqual(syncResult);
      expect(yieldFn).toHaveBeenCalled();
      // Verify individual metric evaluations were signaled
      expect(completedOps.some(id => id.includes(':metric_eval:') && id.endsWith(':temp_c'))).toBe(true);
      expect(completedOps.some(id => id.includes(':metric_eval:') && id.endsWith(':humidity_pct'))).toBe(true);
      expect(completedOps.some(id => id.includes(':window_setup:'))).toBe(true);
      expect(completedOps.some(id => id.includes(':daily_consistency:'))).toBe(true);
    });
  });

  describe('3. Deselected and suppressed work allocation', () => {
    test('sensors disabled or deselected allocates zero telemetry tasks', () => {
      const ledger = new ReportProgressLedger({ forLatestSave: true });
      ledger.seal({
        includeSensors: false,
        hasSensors: true,
        inclusions: { includeWeights: false, includeLengths: false, includeNotes: false },
        forLatestSave: true
      });

      for (const id of ledger.plannedIds) {
        expect(id.startsWith('telemetry:')).toBe(false);
      }
    });

    test('telemetry override seam allocates exactly one opaque checkpoint', () => {
      const ledger = new ReportProgressLedger({ forLatestSave: true });
      ledger.seal({
        attemptedAcquisitions: ['acquire:latest'],
        telemetryOverride: true,
        includeSensors: true,
        hasSensors: true,
        windows: [{ id: 'w1', available: true }],
        descriptors: [{ series_id: 'p1' }, { series_id: 'p2' }],
        forLatestSave: true
      });

      expect(ledger.plannedIds.has('telemetry:override')).toBe(true);
      // No individual window or metric checkpoints allocated for override
      expect(ledger.plannedIds.has('telemetry:window_setup:w1')).toBe(false);
      expect(ledger.plannedIds.has('telemetry:metric_eval:w1:p1:temp_c')).toBe(false);
    });

    test('suppressResidentRecords prevents planning weights and lengths collectors', () => {
      const ledger = new ReportProgressLedger({ forLatestSave: true });
      ledger.seal({
        includeSensors: false,
        inclusions: { includeWeights: true, includeLengths: true, includeNotes: true },
        suppressResidentRecords: true,
        hasNotesDir: true,
        forLatestSave: true
      });

      expect(ledger.plannedIds.has('pipeline:collect_weights')).toBe(false);
      expect(ledger.plannedIds.has('pipeline:collect_lengths')).toBe(false);
      expect(ledger.plannedIds.has('pipeline:collect_notes')).toBe(true);
    });
  });

  describe('4. Full generateLatestReport pipeline carries same ledger without saving reset', () => {
    test('progress advances monotonically through publish and only reaches 100 after durable commit', async () => {
      const tPaths = makePaths(root, { id: 'prog-encl', name: 'Progress Habitat', has_sensors: true });
      const historyEnvelope = makeSampleEnvelope(tPaths.terrarium.id, 10);
      const ambientEnvelope = makeSampleEnvelope('ambient-room', 5);

      const publishedRecords = [];
      const recordedProgress = [];
      let serviceInstance;

      const store = {
        withGeneration: async (_id, op) => op(),
        publish: jest.fn((scope, report) => {
          publishedRecords.push(report);
          // Query progress DURING publish execution: must NOT be 100 yet!
          const inFlight = serviceInstance.reportProgressExact(scope.id, 'monotonic-test-rep');
          expect(inFlight.status).toBe('generating');
          expect(inFlight.stage).toBe('assembly');
          expect(inFlight.pct).toBeLessThanOrEqual(99);
          expect(inFlight.unit).toBe('work_items');
          return { contract_version: 'keeper-report-latest-v1', scope, status: 'saved', saved_at: AS_OF, report };
        }),
        read: jest.fn()
      };

      const sensorsService = {
        trendWindowResolver: { getTimezone: () => TIMEZONE },
        fetchLatest: jest.fn(async () => ({
          contract_version: 'sensor-telemetry-v2',
          timestamp: AS_OF,
          heater_active: false,
          probe_series: [{ series_id: 'probe-1', name: 'Probe 1' }],
          readings: { 'probe-1': { temp_c: 24.5, humidity_pct: 65.0 } }
        })),
        loadSensorHistoryWindow: jest.fn(async (options) => {
          if (options.onProgress) {
            options.onProgress({
              rowCount: 10,
              currentTimestamp: '2026-10-10T00:00:00Z',
              hasMore: false,
              target: 'enclosure'
            });
          }
          return {
            terrariumHistory: historyEnvelope,
            ambientHistory: ambientEnvelope,
            diagnostics: []
          };
        })
      };

      const activeReportProgress = new Map();
      const origSet = activeReportProgress.set.bind(activeReportProgress);
      activeReportProgress.set = (k, v) => {
        recordedProgress.push(captureCheckpoint(v));
        return origSet(k, v);
      };

      const { service } = createService(root, {
        activeReportProgress,
        sensorsService,
        reportLatestStore: store,
        dateFactory: () => new Date(AS_OF),
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });
      serviceInstance = service;

      const result = await service.generateLatestReport(tPaths, {
        timeframe: '7',
        reportId: 'monotonic-test-rep'
      }, 'prog-encl');

      expect(result.body.status).toBe('saved');
      expect(store.publish).toHaveBeenCalledTimes(1);

      // Verify captured progress trace
      expect(recordedProgress.length).toBeGreaterThan(0);
      assertExactTrace(recordedProgress);
      expect(recordedProgress.at(-1).completed.slice().sort()).toEqual(recordedProgress.at(-1).inventory.slice().sort());

      // Acquisition phase: pct visibly advances, unit history_rows
      const acqUpdates = recordedProgress.filter(p => p.stage === 'acquisition');
      expect(acqUpdates.length).toBeGreaterThan(0);
      for (const u of acqUpdates) {
        expect(u.pct).toBeGreaterThanOrEqual(0);
        expect(u.pct).toBeLessThanOrEqual(80);
        expect(u.unit).toBe('history_rows');
        expect(u.total_units).toBeNull();
      }

      // Calculation phase: unit work_items, stage-local completed and total units
      const calcUpdates = recordedProgress.filter(p => p.stage === 'calculation');
      expect(calcUpdates.length).toBeGreaterThan(0);
      for (const u of calcUpdates) {
        expect(u.unit).toBe('work_items');
        expect(u.completed_units).toBeLessThanOrEqual(u.total_units);
      }

      // Assembly phase folds records/formatting/saving into one visible stage
      const assemblyUpdates = recordedProgress.filter(p => p.stage === 'assembly');
      expect(assemblyUpdates.length).toBeGreaterThan(0);
      for (const u of assemblyUpdates) {
        expect(u.unit).toBe('work_items');
        expect(u.completed_units).toBeLessThanOrEqual(u.total_units);
      }

      // Saving completion: prior to durable commit, pct never exceeds 99
      expect(assemblyUpdates[0].pct).toBeLessThanOrEqual(99);
      expect(assemblyUpdates.some(u => u.completed_units > 0)).toBe(true); // no saving reset!
      expect(assemblyUpdates.at(-1).pct).toBe(100);
      expect(assemblyUpdates.at(-1).action).toBe('Report saved');

      // Global strict monotonicity throughout
      for (let i = 1; i < recordedProgress.length; i++) {
        expect(recordedProgress[i].pct).toBeGreaterThanOrEqual(recordedProgress[i - 1].pct);
      }

      // Verify reportId was cleaned up at completion
      expect(service.reportProgressExact('prog-encl', 'monotonic-test-rep')).toEqual({ status: 'idle' });
    });

    test('captured service trace: skipped path allocates zero telemetry tasks and progresses monotonically', async () => {
      const tPaths = makePaths(root, { id: 'skip-encl', name: 'Skip Habitat', has_sensors: false });
      const recordedProgress = [];
      const activeReportProgress = new Map();
      const origSet = activeReportProgress.set.bind(activeReportProgress);
      activeReportProgress.set = (k, v) => {
        recordedProgress.push(captureCheckpoint(v));
        return origSet(k, v);
      };

      const store = {
        withGeneration: async (_id, op) => op(),
        publish: jest.fn((scope, report) => ({
          contract_version: 'keeper-report-latest-v1', scope, status: 'saved', saved_at: AS_OF, report
        })),
        read: jest.fn()
      };

      const { service } = createService(root, {
        activeReportProgress,
        reportLatestStore: store,
        dateFactory: () => new Date(AS_OF),
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      const result = await service.generateLatestReport(tPaths, {
        timeframe: '7',
        sensors: 'false',
        reportId: 'skipped-test-rep'
      }, 'skip-encl');

      expect(result.body.status).toBe('saved');
      // Zero calculation stage tasks
      expect(recordedProgress.some(p => p.stage === 'calculation')).toBe(false);
      // Assembly (records/formatting/saving) executed
      expect(recordedProgress.some(p => p.stage === 'assembly')).toBe(true);
      expect(recordedProgress.at(-1).pct).toBe(100);
      assertExactTrace(recordedProgress);
    });

    test('captured service trace: unavailable history error prunes calculation tasks without crashing remaining pipeline', async () => {
      const tPaths = makePaths(root, { id: 'unavail-encl', name: 'Unavail Habitat', has_sensors: true });
      const recordedProgress = [];
      const activeReportProgress = new Map();
      const origSet = activeReportProgress.set.bind(activeReportProgress);
      activeReportProgress.set = (k, v) => {
        recordedProgress.push(captureCheckpoint(v));
        return origSet(k, v);
      };

      const store = {
        withGeneration: async (_id, op) => op(),
        publish: jest.fn((scope, report) => ({
          contract_version: 'keeper-report-latest-v1', scope, status: 'saved', saved_at: AS_OF, report
        })),
        read: jest.fn()
      };

      const sensorsService = {
        trendWindowResolver: { getTimezone: () => TIMEZONE },
        fetchLatest: async () => ({
          contract_version: 'sensor-telemetry-v2',
          timestamp: AS_OF,
          probe_series: [{ series_id: 'p1', name: 'Probe 1', recorded_label: 'Probe 1' }],
          readings: { p1: { temp_c: 24.0, humidity_pct: 60.0 } }
        }),
        loadSensorHistoryWindow: async () => {
          throw Object.assign(new Error('authority query down'), { code: 'SENSOR_HISTORY_QUERY_FAILED' });
        }
      };

      const { service } = createService(root, {
        activeReportProgress,
        sensorsService,
        reportLatestStore: store,
        dateFactory: () => new Date(AS_OF),
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      const result = await service.generateLatestReport(tPaths, {
        timeframe: '7',
        reportId: 'unavail-test-rep'
      }, 'unavail-encl');

      expect(result.body.status).toBe('saved');
      expect(recordedProgress.at(-1).pct).toBe(100);
      expect(recordedProgress.at(-1).action).toBe('Report saved');
      expect(recordedProgress.at(-1).pct).toBe(100);
      assertExactTrace(recordedProgress);
    });
  });

  describe('5. Comprehensive branch coverage for ReportProgressLedger and progress handlers', () => {
    test('covers unavailable ambient windows, pre-seal completion, falsy id, and getter branches', () => {
      const ledger = new ReportProgressLedger({ forLatestSave: true });
      expect(ledger.forLatestSave).toBe(true);
      expect(ledger.completedIds.size).toBe(0);

      // complete before seal
      ledger.complete('early:step');
      expect(ledger.completedIds.has('early:step')).toBe(true);

      // complete with falsy id
      ledger.complete(null);
      ledger.complete('');

      // pruneUnstarted and pruneUnstartedPrefix when not sealed
      ledger.pruneUnstarted(['early:step']);
      ledger.pruneUnstartedPrefix('early');

      // stage methods on unsealed ledger
      expect(ledger.stageCompletedUnits('acquisition')).toBe(0);
      expect(ledger.stageTotalUnits('acquisition')).toBeNull();
      expect(ledger.stageUnit('acquisition')).toBe('history_rows');
      expect(ledger.stageCompletedUnits('calculation')).toBe(0);
      expect(ledger.stageTotalUnits('calculation')).toBeNull();
      expect(ledger.stageUnit('calculation')).toBe('history_rows');
      expect(ledger.stageOf(null)).toBeNull();
      expect(ledger.stageOf('unknown:format')).toBeNull();

      // seal with unavailable ambient window, unavailable main window, and room reference
      ledger.seal({
        attemptedAcquisitions: [],
        includeSensors: true,
        hasSensors: true,
        windows: [
          { id: 'w1', available: true, mode: 'rolling_24h' },
          { id: 'w-unavail', available: false }
        ],
        descriptors: [],
        ambientRows: 5,
        ambientWindows: [{ id: 'amb-unavail', available: false }],
        ambientDescriptors: [],
        hasRoomReference: true,
        forLatestSave: true
      });

      expect(ledger.plannedIds.has('telemetry:window_unavailable:w-unavail')).toBe(true);
      expect(ledger.plannedIds.has('telemetry:ambient_window_unavailable:amb-unavail')).toBe(true);
      expect(ledger.plannedIds.has('telemetry:room_latest')).toBe(true);

      // pruneUnstarted with unstarted id to test lines 228-230
      expect(ledger.plannedIds.has('telemetry:room_latest')).toBe(true);
      ledger.pruneUnstarted(['telemetry:room_latest']);
      expect(ledger.plannedIds.has('telemetry:room_latest')).toBe(false);

      // complete unknown id after seal (line 221 false branch)
      ledger.complete('non_existent:task');

      // pruneUnstarted with unknown id or already completed id (line 229 false branch)
      ledger.complete('pipeline:changes');
      ledger.pruneUnstarted(['non_existent:task', 'pipeline:changes']);

      // pruneUnstarted invalid inputs
      ledger.pruneUnstarted(null);
      ledger.pruneUnstartedPrefix(null);
    });

    test('covers remaining pipeline, ledger, telemetry and context branches', async () => {
      // 1. prunePrimaryCalculationTasks when not sealed
      const unsealedLedger = new ReportProgressLedger();
      unsealedLedger.prunePrimaryCalculationTasks();

      // 2. formatAcquisitionLabel branches
      const { formatAcquisitionLabel } = require('../lib/report-work-pipeline');
      expect(formatAcquisitionLabel({ target: 'reference', hasMore: false, currentTimestamp: '2026-10-10' }))
        .toBe('Reference acquisition complete');
      expect(formatAcquisitionLabel({ target: 'reference', failed: true }))
        .toBe('Reference acquisition unavailable');
      expect(formatAcquisitionLabel({ target: 'enclosure', failed: true }))
        .toBe('Enclosure history unavailable');

      // 3. stepRecordProgress legacy with yieldEventLoop
      const { stepRecordProgress } = require('../lib/report-progress');
      const yieldFn = jest.fn();
      await stepRecordProgress(jest.fn(), false, { includeSensors: true }, yieldFn);
      expect(yieldFn).toHaveBeenCalled();

      // 4. collectStructuredRecords without kind
      const { collectStructuredRecords } = require('../lib/report-context');
      const frags = collectStructuredRecords({
        tPaths: { notesDir: root },
        inclusions: { includeWeights: false, includeLengths: false, includeNotes: false },
        collectors: {}
      });
      expect(frags).toEqual({ weights: '', lengths: '', notes: '' });

      // 5. Discovery failure in resolveTelemetryInventory
      const throwingEnvelope = {
        contract_version: 'sensor-telemetry-v2',
        rows: [],
        get probe_series() { throw new Error('discovery failure'); }
      };
      const helper = createDiagnosticTelemetryReport({
        sensorsService: {
          loadSensorHistoryWindow: async () => ({ terrariumHistory: throwingEnvelope, diagnostics: [] }),
          fetchLatest: async () => ({ contract_version: 'sensor-telemetry-v2', timestamp: AS_OF, probe_series: [], readings: {} })
        },
        dateFactory: () => new Date(AS_OF)
      });
      const discResult = await helper.buildSensorTelemetryReport({ id: 'throw-encl', has_sensors: true }, { asOf: AS_OF });
      expect(discResult.details.history.error_code).toBe('SENSOR_HISTORY_UNAVAILABLE');

      // 6. evaluateWindowEvidenceAsync with isAmbient: true and onOperationComplete: null
      const { evaluateWindowEvidenceAsync } = require('../lib/sensor-report-telemetry');
      const ambWinResult = await evaluateWindowEvidenceAsync({
        window: { id: 'w1', available: true, mode: 'selected_period', start_ms: 1000, end_ms: 2000 },
        history: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] },
        descriptors: [{ series_id: 'p1', recorded_label: 'p1' }],
        timezone: 'UTC',
        scheduleInput: null,
        yieldFn: async () => {},
        onOperationComplete: null,
        isAmbient: true
      });
      expect(ambWinResult).toBeDefined();

      // 7. evaluateWindowEvidenceAsync when window.available === false and onOperationComplete is null
      const unavailWinResult = await evaluateWindowEvidenceAsync({
        window: { id: 'unavail', available: false },
        history: {},
        descriptors: [],
        timezone: 'UTC',
        scheduleInput: null,
        yieldFn: async () => {},
        onOperationComplete: null,
        isAmbient: false
      });
      expect(unavailWinResult.schedule.available).toBe(false);

      // 8. buildSensorTelemetryMarkdown with telemetryOverride
      const { createService } = require('./helpers/report-service-fixture');
      const overrideSvc = createService(root, {
        buildSensorTelemetryMarkdown: async () => 'OVERRIDDEN MARKDOWN'
      }).service;
      const md = await overrideSvc.buildSensorTelemetryMarkdown({ id: 'e1' });
      expect(md).toBe('OVERRIDDEN MARKDOWN');

      // 9. analyzeAmbientEvidence synchronous via unstructured buildSensorTelemetryMarkdown
      const syncAmbientHistory = {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: 'a1', recorded_label: 'Ambient 1' }],
        rows: [{ timestamp: '2026-10-14T00:00:00Z', readings: { a1: { temp_c: 21, humidity_pct: 55 } } }]
      };
      const syncHelper = createDiagnosticTelemetryReport({
        sensorsService: {
          loadSensorHistoryWindow: async () => ({
            terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] },
            ambientHistory: syncAmbientHistory,
            diagnostics: []
          }),
          fetchLatest: async () => ({ contract_version: 'sensor-telemetry-v2', timestamp: AS_OF, probe_series: [], readings: {} })
        },
        dateFactory: () => new Date(AS_OF)
      });
      const unstructMd = await syncHelper.buildSensorTelemetryMarkdown({ id: 'sync-amb', has_sensors: true }, {
        asOf: AS_OF,
        structured: false,
        referenceContext: { referenceZone: { id: 'amb-1', role: 'reference' }, configurationError: null }
      });
      expect(unstructMd).toBeDefined();

      // 10. analyzeAmbientEvidence synchronous error catch branch (line 574)
      const throwingSyncAmbientHistory = {
        contract_version: 'sensor-telemetry-v2',
        rows: [{ timestamp: '2026-10-14T00:00:00Z', readings: {} }],
        get probe_series() { throw new Error('sync ambient fail'); }
      };
      const syncFailHelper = createDiagnosticTelemetryReport({
        sensorsService: {
          loadSensorHistoryWindow: async () => ({
            terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] },
            ambientHistory: throwingSyncAmbientHistory,
            diagnostics: []
          }),
          fetchLatest: async () => ({ contract_version: 'sensor-telemetry-v2', timestamp: AS_OF, probe_series: [], readings: {} })
        },
        dateFactory: () => new Date(AS_OF)
      });
      const unstructFailMd = await syncFailHelper.buildSensorTelemetryMarkdown({ id: 'sync-amb-fail', has_sensors: true }, {
        asOf: AS_OF,
        structured: false,
        referenceContext: { referenceZone: { id: 'amb-1', role: 'reference' }, configurationError: null }
      });
      expect(unstructFailMd).toBeDefined();
    });

    test('createDumpProgressHandler attaches work.ledger dynamically and respects unsealed vs sealed state', () => {
      const activeMap = new Map();
      const progressKey = 'test-encl:dynamic-rep';
      const fallbackKey = 'test-encl';
      const handler = createDumpProgressHandler({
        reportId: 'dynamic-rep',
        structured: true,
        progressKey,
        fallbackKey,
        startedAt: 1000,
        activeReportProgress: activeMap
      });

      const dynamicLedger = new ReportProgressLedger({ forLatestSave: false });
      // Call handler passing work.ledger
      handler(1, 'Reading evidence', null, 4, {
        stage: 'acquisition',
        completed_units: 50,
        ledger: dynamicLedger
      });

      let entry = activeMap.get(progressKey);
      expect(entry.pct).toBe(0);
      expect(entry.completed_units).toBe(50);
      expect(entry.unit).toBe('history_rows');

      // Seal dynamic ledger
      dynamicLedger.seal({
        attemptedAcquisitions: ['a1'],
        includeSensors: false,
        inclusions: {},
        forLatestSave: false
      });

      handler(2, 'Calculating', null, 4, {
        stage: 'calculation'
      });

      entry = activeMap.get(progressKey);
      expect(entry.unit).toBe('work_items');
      expect(entry.total_units).toBe(dynamicLedger.stageTotalUnits('calculation'));
      expect(entry.pct).toBe(dynamicLedger.pct);

      handler(3, 'Records', null, 4, {
        stage: 'records'
      });
      entry = activeMap.get(progressKey);
      expect(entry.total_units).toBe(dynamicLedger.stageTotalUnits('assembly'));
      expect(entry.stage).toBe('assembly');

      // Branch coverage for completed_units: null during acquisition with ledger
      const unsealedLedger = new ReportProgressLedger({ forLatestSave: false });
      handler(1, 'Reading evidence', null, 4, {
        stage: 'acquisition',
        completed_units: null,
        ledger: unsealedLedger
      });
      expect(activeMap.get(progressKey).completed_units).toBe(0);

      // Branch coverage for step functions when yieldEventLoop is omitted
      const mockSet = jest.fn();
      const { stepRecordProgress, stepFormattingProgress, stepSavingProgress } = require('../lib/report-progress');
      stepRecordProgress(mockSet, true, { includeSensors: true });
      stepFormattingProgress(mockSet, true, { includeSensors: true });
      stepSavingProgress(mockSet, true, false);
      expect(mockSet).toHaveBeenCalledTimes(3);
    });
  });
});
