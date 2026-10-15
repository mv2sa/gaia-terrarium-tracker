'use strict';

const {
  createDumpProgressHandler,
  getReportProgress,
  getReportProgressExact,
  stepRecordProgress,
  stepFormattingProgress,
  stepSavingProgress,
  reportProgressKey
} = require('../lib/report-progress');
const {
  STAGE_BOUNDS,
  computeCumulativeProgressPct,
  calculateScanRatio,
  combineAcquisitionRatios,
  formatAcquisitionLabel
} = require('../lib/report-work-pipeline');
const {
  createTelemetryProgressTracker,
  jsonSafeTelemetryValue,
  renderTelemetryEvidenceMarkdown
} = require('../lib/diagnostic-telemetry-presentation');

describe('Cumulative Monotonic Reports Progress (0..99)', () => {
  describe('computeCumulativeProgressPct unit rules', () => {
    test('weights match specification: acquisition 0..60, calculation 60..85, records 85..93, formatting 93..97, saving 97..100', () => {
      expect(STAGE_BOUNDS.acquisition).toEqual({ min: 0, max: 60 });
      expect(STAGE_BOUNDS.calculation).toEqual({ min: 60, max: 85 });
      expect(STAGE_BOUNDS.records).toEqual({ min: 85, max: 93 });
      expect(STAGE_BOUNDS.formatting).toEqual({ min: 93, max: 97 });
      expect(STAGE_BOUNDS.saving).toEqual({ min: 97, max: 100 });
    });

    test('monotonicity: pct never decreases even if stage units reset to zero', () => {
      let pct = 0;
      pct = computeCumulativeProgressPct({ currentPct: pct, stage: 'acquisition', completedUnits: 0, totalUnits: null });
      expect(pct).toBe(0);

      pct = computeCumulativeProgressPct({ currentPct: pct, stage: 'acquisition', explicitPct: 35 });
      expect(pct).toBe(35);

      // Transition to calculation with completedUnits: 0 — pct must not fall below 35 or calculation floor 60
      pct = computeCumulativeProgressPct({ currentPct: pct, stage: 'calculation', completedUnits: 0, totalUnits: 2 });
      expect(pct).toBe(60);

      // Halfway through calculation
      pct = computeCumulativeProgressPct({ currentPct: pct, stage: 'calculation', completedUnits: 1, totalUnits: 2 });
      expect(pct).toBe(73); // 60 + Math.round(0.5 * 25) = 73

      // Transition to records with completedUnits: 0 — pct must not fall below 73 or records floor 85
      pct = computeCumulativeProgressPct({ currentPct: pct, stage: 'records', completedUnits: 0, totalUnits: 11 });
      expect(pct).toBe(85);

      // Lower explicit pct call attempted — monotonicity rejects decrease
      pct = computeCumulativeProgressPct({ currentPct: pct, stage: 'records', explicitPct: 20 });
      expect(pct).toBe(85);
    });

    test('capping at 99 during generation until full save completion', () => {
      let pct = computeCumulativeProgressPct({ currentPct: 90, stage: 'formatting', completedUnits: 1, totalUnits: 1 });
      expect(pct).toBe(97);

      // Before save completion, saving stage stays capped at 99
      pct = computeCumulativeProgressPct({ currentPct: pct, stage: 'saving', completedUnits: 0, totalUnits: 1 });
      expect(pct).toBe(97);

      pct = computeCumulativeProgressPct({ currentPct: pct, stage: 'saving', explicitPct: 99 });
      expect(pct).toBe(99);

      // Attempting 100 explicit without save complete still caps at 99 if stage is not saving or explicit < 100
      expect(computeCumulativeProgressPct({ currentPct: 99, stage: 'formatting', explicitPct: 100 })).toBe(99);

      // Full save completion owns final 100
      const completePct = computeCumulativeProgressPct({ currentPct: 99, stage: 'saving', completedUnits: 1, totalUnits: 1 });
      expect(completePct).toBe(100);

      const explicitComplete = computeCumulativeProgressPct({ currentPct: 99, stage: 'saving', explicitPct: 100 });
      expect(explicitComplete).toBe(100);
    });

    test('handles unknown stages, non-finite values, and empty options gracefully', () => {
      expect(computeCumulativeProgressPct({})).toBe(0);
      expect(computeCumulativeProgressPct({ currentPct: 40, stage: 'unknown_stage' })).toBe(40);
      expect(computeCumulativeProgressPct({ currentPct: 40, stage: 'unknown_stage', explicitPct: NaN })).toBe(40);
      expect(computeCumulativeProgressPct({ currentPct: 40, stage: 'unknown_stage', explicitPct: null })).toBe(40);
      expect(computeCumulativeProgressPct({ currentPct: -10 })).toBe(0);
      expect(computeCumulativeProgressPct({ currentPct: 150 })).toBe(99);
    });
  });

  describe('calculateScanRatio and combineAcquisitionRatios', () => {
    test('calculateScanRatio handles normal progression and caps at 0.99 while cursor is not exhausted', () => {
      const startISO = '2026-10-01T00:00:00.000Z';
      const endISO = '2026-10-05T00:00:00.000Z'; // 4 days span

      // 0%
      expect(calculateScanRatio({ currentTimestamp: '2026-10-01T00:00:00.000Z', startISO, endISO, hasMore: true })).toBe(0);

      // 50%
      expect(calculateScanRatio({ currentTimestamp: '2026-10-03T00:00:00.000Z', startISO, endISO, hasMore: true })).toBeCloseTo(0.5, 5);

      // At end boundary but hasMore is true -> capped at 0.99 (not complete until cursor exhausted)
      expect(calculateScanRatio({ currentTimestamp: '2026-10-05T00:00:00.000Z', startISO, endISO, hasMore: true })).toBe(0.99);

      // Cursor exhausted -> 1.0
      expect(calculateScanRatio({ currentTimestamp: '2026-10-05T00:00:00.000Z', startISO, endISO, hasMore: false })).toBe(1);
    });

    test('calculateScanRatio edge cases: invalid dates, zero span, missing timestamps', () => {
      expect(calculateScanRatio({ currentTimestamp: null, startISO: null, endISO: null, hasMore: true })).toBe(0);
      expect(calculateScanRatio({ currentTimestamp: null, startISO: null, endISO: null, hasMore: false })).toBe(1);
      expect(calculateScanRatio({ currentTimestamp: 'bad-date', startISO: '2026-10-01', endISO: '2026-10-05', hasMore: true })).toBe(0);
      expect(calculateScanRatio({ currentTimestamp: '2026-10-02', startISO: '2026-10-05', endISO: '2026-10-01', hasMore: false })).toBe(1);
    });

    test('combineAcquisitionRatios: enclosure-only vs combined enclosure and reference', () => {
      // Enclosure only
      expect(combineAcquisitionRatios({ enclosureRatio: 0.5, hasReference: false })).toBe(0.5);

      // With reference: averages the two streams
      expect(combineAcquisitionRatios({ enclosureRatio: 0.5, referenceRatio: 0, hasReference: true })).toBe(0.25);
      expect(combineAcquisitionRatios({ enclosureRatio: 1, referenceRatio: 0, hasReference: true })).toBe(0.5);
      expect(combineAcquisitionRatios({ enclosureRatio: 1, referenceRatio: 0.5, hasReference: true })).toBe(0.75);
      expect(combineAcquisitionRatios({ enclosureRatio: 1, referenceRatio: 1, hasReference: true })).toBe(1);
    });

    test('formatAcquisitionLabel provides honest scan position, not fake data coverage', () => {
      expect(formatAcquisitionLabel({ target: 'enclosure', currentTimestamp: null })).toBe('Reading enclosure history…');
      expect(formatAcquisitionLabel({ target: 'reference', currentTimestamp: null })).toBe('Reference acquisition…');
      expect(formatAcquisitionLabel({ target: 'enclosure', currentTimestamp: '2026-10-02T12:00:00Z', hasMore: true }))
        .toBe('Reading enclosure history through 2026-10-02');
      expect(formatAcquisitionLabel({ target: 'enclosure', currentTimestamp: '2026-10-05T00:00:00Z', hasMore: false }))
        .toBe('Enclosure history scan complete');
      expect(formatAcquisitionLabel({ target: 'reference', currentTimestamp: '2026-10-03T00:00:00Z', hasMore: true }))
        .toBe('Reference acquisition through 2026-10-03');
      expect(formatAcquisitionLabel({ target: 'reference', currentTimestamp: '2026-10-05T00:00:00Z', hasMore: false }))
        .toBe('Reference acquisition complete');
    });
  });

  describe('createDumpProgressHandler with activeReportProgress map', () => {
    test('structured report handler publishes monotonic pct and retains stage-local units', () => {
      const activeMap = new Map();
      const handler = createDumpProgressHandler({
        reportId: 'test-rep-1',
        structured: true,
        progressKey: reportProgressKey('t1', 'test-rep-1'),
        fallbackKey: reportProgressKey('t1'),
        startedAt: 1000,
        activeReportProgress: activeMap
      });

      // Acquisition start: units null, pct 0
      handler(1, 'Reading retained evidence', null, 4, {
        stage: 'acquisition',
        completed_units: 0,
        total_units: null,
        unit: 'history_rows'
      });
      let prog = getReportProgressExact(activeMap, () => new Date(1500), 't1', 'test-rep-1');
      expect(prog).toMatchObject({
        status: 'generating',
        step: 1,
        total_steps: 4,
        stage: 'acquisition',
        completed_units: 0,
        total_units: null,
        unit: 'history_rows',
        pct: 0,
        elapsed_ms: 500
      });

      // Real latest fetch
      handler(1, 'Reading latest sensor readings…', 2, 4, {
        stage: 'acquisition',
        completed_units: 0,
        total_units: null,
        unit: 'history_rows'
      });
      prog = getReportProgressExact(activeMap, () => new Date(1500), 't1', 'test-rep-1');
      expect(prog.pct).toBe(2);
      expect(prog.action).toBe('Reading latest sensor readings…');

      // Enclosure history scan 50%
      handler(1, 'Reading enclosure history through 2026-10-03', 31, 4, {
        stage: 'acquisition',
        completed_units: 500,
        total_units: null,
        unit: 'history_rows'
      });
      prog = getReportProgressExact(activeMap, () => new Date(1500), 't1', 'test-rep-1');
      expect(prog.pct).toBe(31);
      expect(prog.completed_units).toBe(500);

      // Calculation stage start
      handler(2, 'Calculating climate windows', 60, 4, {
        stage: 'calculation',
        completed_units: 0,
        total_units: 2,
        unit: 'windows'
      });
      prog = getReportProgressExact(activeMap, () => new Date(1500), 't1', 'test-rep-1');
      expect(prog.pct).toBe(60);
      expect(prog.stage).toBe('calculation');
      expect(prog.completed_units).toBe(0);
      expect(prog.total_units).toBe(2);
      expect(prog.unit).toBe('windows');

      // Calculation window 1 of 2 complete
      handler(2, 'Calculating climate windows: selected_7d', 71, 4, {
        stage: 'calculation',
        completed_units: 1,
        total_units: 2,
        unit: 'windows'
      });
      prog = getReportProgressExact(activeMap, () => new Date(1500), 't1', 'test-rep-1');
      expect(prog.pct).toBe(71);
      expect(prog.completed_units).toBe(1);

      // Calculation all windows complete
      handler(2, 'Calculating climate windows complete', 82, 4, {
        stage: 'calculation',
        completed_units: 2,
        total_units: 2,
        unit: 'windows'
      });
      prog = getReportProgressExact(activeMap, () => new Date(1500), 't1', 'test-rep-1');
      expect(prog.pct).toBe(82);

      // Room reference and event-response
      handler(2, 'Analyzing room reference and event-response', 85, 4, {
        stage: 'calculation',
        completed_units: 2,
        total_units: 2,
        unit: 'windows'
      });
      prog = getReportProgressExact(activeMap, () => new Date(1500), 't1', 'test-rep-1');
      expect(prog.pct).toBe(85);

      // Records stage: initial 0/11
      handler(3, 'Preparing saved records', null, 4, {
        stage: 'records',
        completed_units: 0,
        total_units: 11,
        unit: 'sections'
      });
      prog = getReportProgressExact(activeMap, () => new Date(1500), 't1', 'test-rep-1');
      expect(prog.pct).toBe(85);
      expect(prog.stage).toBe('records');
      expect(prog.completed_units).toBe(0);
      expect(prog.total_units).toBe(11);
      expect(prog.unit).toBe('sections');

      // Records prepared: 11/11
      handler(3, 'Saved records prepared', null, 4, {
        stage: 'records',
        completed_units: 11,
        total_units: 11,
        unit: 'sections'
      });
      prog = getReportProgressExact(activeMap, () => new Date(1500), 't1', 'test-rep-1');
      expect(prog.pct).toBe(93);
      expect(prog.completed_units).toBe(11);

      // Formatting stage: initial 0/1
      handler(4, 'Formatting report', null, 4, {
        stage: 'formatting',
        completed_units: 0,
        total_units: 1,
        unit: null
      });
      prog = getReportProgressExact(activeMap, () => new Date(1500), 't1', 'test-rep-1');
      expect(prog.pct).toBe(93);

      // Formatting complete: 1/1
      handler(4, 'Report formatting complete', null, 4, {
        stage: 'formatting',
        completed_units: 1,
        total_units: 1,
        unit: null
      });
      prog = getReportProgressExact(activeMap, () => new Date(1500), 't1', 'test-rep-1');
      expect(prog.pct).toBe(97);

      // Saving stage: 0/1 -> 97..99
      handler(4, 'Saving report', 98, 4, {
        stage: 'saving',
        completed_units: 0,
        total_units: 1,
        unit: null
      });
      prog = getReportProgressExact(activeMap, () => new Date(1500), 't1', 'test-rep-1');
      expect(prog.pct).toBe(98);

      // Full save complete -> 100
      handler(4, 'Report saved', 100, 4, {
        stage: 'saving',
        completed_units: 1,
        total_units: 1,
        unit: null
      });
      prog = getReportProgressExact(activeMap, () => new Date(1500), 't1', 'test-rep-1');
      expect(prog.pct).toBe(100);
    });

    test('stepRecordProgress and stepFormattingProgress and stepSavingProgress functions operate correctly', async () => {
      const calls = [];
      const setProgress = (...args) => calls.push(args);
      const yieldFn = jest.fn(async () => {});

      await stepRecordProgress(setProgress, true, { includeSensors: true }, yieldFn);
      expect(calls[0]).toEqual([
        3,
        'Preparing saved records',
        85,
        4,
        { stage: 'records', completed_units: 0, total_units: 11, unit: 'sections' }
      ]);
      expect(yieldFn).toHaveBeenCalledTimes(1);

      await stepFormattingProgress(setProgress, true, { includeSensors: true }, yieldFn);
      expect(calls[1]).toEqual([
        4,
        'Formatting report',
        93,
        4,
        { stage: 'formatting', completed_units: 0, total_units: 1, unit: null }
      ]);
      expect(yieldFn).toHaveBeenCalledTimes(2);

      await stepSavingProgress(setProgress, true, false, yieldFn);
      expect(calls[2]).toEqual([
        4,
        'Saving report',
        97,
        4,
        { stage: 'saving', completed_units: 0, total_units: 1, unit: 'report' }
      ]);

      await stepSavingProgress(setProgress, true, true, yieldFn);
      expect(calls[3]).toEqual([
        4,
        'Report saved',
        100,
        4,
        { stage: 'saving', completed_units: 1, total_units: 1, unit: 'report' }
      ]);

      // When setProgress is null or undefined, helpers do not throw
      await expect(stepRecordProgress(null, true, {}, yieldFn)).resolves.toBeUndefined();
      await expect(stepFormattingProgress(null, true, {}, yieldFn)).resolves.toBeUndefined();
      await expect(stepSavingProgress(null, true, true, yieldFn)).resolves.toBeUndefined();
    });

    test('deselected sensors / no sensors jump directly to records (85%) and advance monotonically', () => {
      const activeMap = new Map();
      const handler = createDumpProgressHandler({
        reportId: 'no-sensors-rep',
        structured: true,
        progressKey: reportProgressKey('t-no-sens', 'no-sensors-rep'),
        fallbackKey: reportProgressKey('t-no-sens'),
        startedAt: 2000,
        activeReportProgress: activeMap
      });

      // No acquisition or calculation run — handler starts at records
      handler(3, 'Preparing saved records', 85, 4, {
        stage: 'records',
        completed_units: 0,
        total_units: 11,
        unit: 'sections'
      });
      let prog = getReportProgressExact(activeMap, () => new Date(2100), 't-no-sens', 'no-sensors-rep');
      expect(prog.pct).toBe(85);
      expect(prog.stage).toBe('records');

      // Sections complete
      handler(3, 'Saved records prepared', null, 4, {
        stage: 'records',
        completed_units: 11,
        total_units: 11,
        unit: 'sections'
      });
      prog = getReportProgressExact(activeMap, () => new Date(2200), 't-no-sens', 'no-sensors-rep');
      expect(prog.pct).toBe(93);

      // Formatting
      handler(4, 'Report formatting complete', null, 4, {
        stage: 'formatting',
        completed_units: 1,
        total_units: 1,
        unit: null
      });
      prog = getReportProgressExact(activeMap, () => new Date(2300), 't-no-sens', 'no-sensors-rep');
      expect(prog.pct).toBe(97);
    });

    test('stale or unknown report IDs fail closed to idle status', () => {
      const activeMap = new Map();
      expect(getReportProgressExact(activeMap, () => new Date(), 't1', 'nonexistent')).toEqual({ status: 'idle' });
      expect(getReportProgressExact(activeMap, () => new Date(), 't1', null)).toEqual({ status: 'idle' });
      expect(getReportProgressExact(activeMap, () => new Date(), 't1', '   ')).toEqual({ status: 'idle' });
      expect(getReportProgress(activeMap, () => new Date(), 'unknown-t')).toEqual({ status: 'idle' });
    });
  });

  describe('createTelemetryProgressTracker structured combinations', () => {
    test('enclosure + reference combining streams monotonically without ratio reset', () => {
      const calls = [];
      const setProgress = (...args) => calls.push(args);
      const tracker = createTelemetryProgressTracker(setProgress, true, { hasReference: true, referenceZoneId: 'room-z' });

      // Enclosure first page (25% scan of enclosure)
      tracker({
        target: 'enclosure',
        rowCount: 100,
        currentTimestamp: '2026-10-02T00:00:00Z',
        startISO: '2026-10-01T00:00:00Z',
        endISO: '2026-10-05T00:00:00Z',
        hasMore: true
      });
      // combined = 0.25 / 2 = 0.125; pct = Math.round(2 + 0.125 * 58) = 9
      const c1 = calls[calls.length - 1];
      expect(c1[1]).toBe('Reading enclosure history through 2026-10-02');
      expect(c1[2]).toBe(9);
      expect(c1[4].completed_units).toBe(100);

      // Enclosure completes (100% scan of enclosure)
      tracker({
        target: 'enclosure',
        rowCount: 400,
        currentTimestamp: '2026-10-05T00:00:00Z',
        startISO: '2026-10-01T00:00:00Z',
        endISO: '2026-10-05T00:00:00Z',
        hasMore: false
      });
      // combined = (1 + 0) / 2 = 0.5; pct = Math.round(2 + 0.5 * 58) = 31
      const c2 = calls[calls.length - 1];
      expect(c2[1]).toBe('Enclosure history scan complete');
      expect(c2[2]).toBe(31);
      expect(c2[4].completed_units).toBe(400);

      // Reference begins: even at start, pct NEVER drops below 31!
      tracker({
        target: 'reference',
        terrariumId: 'room-z',
        rowCount: 50,
        currentTimestamp: '2026-10-02T00:00:00Z',
        startISO: '2026-10-01T00:00:00Z',
        endISO: '2026-10-05T00:00:00Z',
        hasMore: true
      });
      // combined = (1 + 0.25) / 2 = 0.625; pct = Math.round(2 + 0.625 * 58) = 38
      const c3 = calls[calls.length - 1];
      expect(c3[1]).toBe('Reference acquisition through 2026-10-02');
      expect(c3[2]).toBe(38);
      expect(c3[4].completed_units).toBe(450); // 400 + 50

      // Reference completes
      tracker({
        target: 'reference',
        terrariumId: 'room-z',
        rowCount: 200,
        currentTimestamp: '2026-10-05T00:00:00Z',
        startISO: '2026-10-01T00:00:00Z',
        endISO: '2026-10-05T00:00:00Z',
        hasMore: false
      });
      // combined = (1 + 1) / 2 = 1.0; pct = Math.round(2 + 1 * 58) = 60
      const c4 = calls[calls.length - 1];
      expect(c4[1]).toBe('Reference acquisition complete');
      expect(c4[2]).toBe(60);
      expect(c4[4].completed_units).toBe(600); // 400 + 200
    });

    test('tracker ignores non-object payloads or null handler', () => {
      expect(createTelemetryProgressTracker(null, true)).toBeNull();
      const tracker = createTelemetryProgressTracker(jest.fn(), true);
      expect(() => tracker(null)).not.toThrow();
      expect(() => tracker('string')).not.toThrow();
    });

    test('mixed stream regression: legacy tracker ignores target reference and retains enclosure progress', () => {
      const calls = [];
      const setProgress = (...args) => calls.push(args);
      const tracker = createTelemetryProgressTracker(setProgress, false, {
        hasReference: true,
        referenceZoneId: 'ambient-ref'
      });

      // 1. Enclosure history reaches 6/7 span with 5000 rows
      tracker({
        target: 'enclosure',
        terrariumId: 'encl-1',
        rowCount: 5000,
        currentTimestamp: '2026-10-07T00:00:00Z',
        startISO: '2026-10-01T00:00:00Z',
        endISO: '2026-10-08T00:00:00Z',
        hasMore: true
      });

      expect(calls.length).toBe(1);
      const encCall = calls[0];
      expect(encCall[0]).toBe(4); // step 4
      expect(encCall[2]).toBe(77); // pct 77
      expect(encCall[1]).toContain('5,000 readings loaded');

      // 2. Reference history at 1/7 span with 300 rows comes in next
      tracker({
        target: 'reference',
        terrariumId: 'ambient-ref',
        rowCount: 300,
        currentTimestamp: '2026-10-02T00:00:00Z',
        startISO: '2026-10-01T00:00:00Z',
        endISO: '2026-10-08T00:00:00Z',
        hasMore: true
      });

      // Crucial: tracker MUST ignore reference stream in legacy mode and NOT regress to step 1/2 or pct 17!
      expect(calls.length).toBe(1);
      expect(calls[calls.length - 1][0]).toBe(4);
      expect(calls[calls.length - 1][2]).toBe(77);
    });
  });

  describe('Legacy and helper branch coverage', () => {
    test('getReportProgress returns active record for explicit key and fallback keyGeneral', () => {
      const activeMap = new Map();
      const dateFactory = () => new Date(2500);

      // 1. With reportId matching keyWithId
      activeMap.set('t1:repA', {
        step: 2,
        total_steps: 4,
        action: 'Calculating',
        stage: 'calculation',
        pct: 70,
        completed_units: 1,
        total_units: 2,
        unit: 'windows',
        started_at: 2000
      });

      const resWithId = getReportProgress(activeMap, dateFactory, 't1', 'repA');
      expect(resWithId).toEqual({
        status: 'generating',
        step: 2,
        total_steps: 4,
        action: 'Calculating',
        stage: 'calculation',
        pct: 70,
        completed_units: 1,
        total_units: 2,
        unit: 'windows',
        elapsed_ms: 500
      });

      // 2. Without reportId, matching keyGeneral
      activeMap.set('t2', {
        step: 1,
        total_steps: 5,
        action: 'Querying',
        stage: null,
        pct: 10,
        started_at: 2100
      });
      const resGeneral = getReportProgress(activeMap, dateFactory, 't2', null);
      expect(resGeneral).toMatchObject({
        status: 'generating',
        step: 1,
        total_steps: 5,
        action: 'Querying',
        stage: null,
        pct: 10,
        completed_units: null,
        total_units: null,
        unit: null,
        elapsed_ms: 400
      });
    });

    test('createDumpProgressHandler with null reportId returns null', () => {
      expect(createDumpProgressHandler({ reportId: null })).toBeNull();
    });

    test('createDumpProgressHandler legacy (structured = false) handles staged and unstaged entries', () => {
      const activeMap = new Map();
      const handler = createDumpProgressHandler({
        reportId: 'leg-rep',
        structured: false,
        progressKey: 't1:leg-rep',
        fallbackKey: 't1',
        startedAt: 1000,
        activeReportProgress: activeMap
      });

      // Unstaged legacy call
      handler(1, 'Legacy query', 25, 5);
      expect(activeMap.get('t1:leg-rep')).toMatchObject({
        step: 1,
        total_steps: 5,
        action: 'Legacy query',
        pct: 25
      });
      expect(activeMap.get('t1')).toMatchObject({
        step: 1,
        total_steps: 5,
        action: 'Legacy query',
        pct: 25
      });

      // Staged legacy call (isStaged = true -> pct is null)
      handler(2, 'Legacy staged', 50, { stage: 'records', completed_units: 1, total_units: 10, unit: 'items' });
      expect(activeMap.get('t1:leg-rep')).toMatchObject({
        step: 2,
        total_steps: 5,
        action: 'Legacy staged',
        pct: null,
        stage: 'records',
        completed_units: 1,
        total_units: 10,
        unit: 'items'
      });
    });

    test('unstructured stepRecordProgress and stepFormattingProgress handle inclusions branches', async () => {
      const calls = [];
      const setProgress = (...args) => calls.push(args);
      const yieldFn = jest.fn(async () => {});

      // stepRecordProgress unstructured with includeSensors: true
      await stepRecordProgress(setProgress, false, { includeSensors: true }, yieldFn);
      expect(calls.at(-1)).toEqual([
        5,
        'Compiling enclosure records and formatting final Data Report…',
        90,
        5
      ]);

      // stepRecordProgress unstructured with includeSensors: false
      await stepRecordProgress(setProgress, false, { includeSensors: false }, yieldFn);
      expect(calls.at(-1)).toEqual([
        1,
        'Compiling enclosure records and formatting final Data Report…',
        50,
        5
      ]);

      // stepFormattingProgress unstructured with includeSensors: true
      await stepFormattingProgress(setProgress, false, { includeSensors: true }, yieldFn);
      expect(calls.at(-1)).toEqual([
        5,
        'Formatting final Data Report Markdown…',
        100,
        5
      ]);

      // stepFormattingProgress unstructured with includeSensors: false
      await stepFormattingProgress(setProgress, false, { includeSensors: false }, yieldFn);
      expect(calls.at(-1)).toEqual([
        2,
        'Formatting final Data Report Markdown…',
        100,
        2
      ]);

      // stepSavingProgress unstructured is no-op
      const prevCount = calls.length;
      await stepSavingProgress(setProgress, false, false, yieldFn);
      expect(calls.length).toBe(prevCount);
    });

    test('computeCumulativeProgressPct floor branches when totalUnits is null', async () => {
      // completedUnits === 0 && safeCurrent < min
      expect(computeCumulativeProgressPct({ currentPct: 0, stage: 'records', completedUnits: 0, totalUnits: null })).toBe(85);
      // completedUnits > 0 but totalUnits is null and safeCurrent < min
      expect(computeCumulativeProgressPct({ currentPct: 0, stage: 'records', completedUnits: 5, totalUnits: null })).toBe(85);
      // safeCurrent >= min
      expect(computeCumulativeProgressPct({ currentPct: 90, stage: 'records', completedUnits: 5, totalUnits: null })).toBe(90);

      // Remaining edge branches in pipeline calculations
      expect(calculateScanRatio({ startISO: null, endISO: '2026-10-01', hasMore: false })).toBe(1);
      expect(calculateScanRatio({ startISO: '2026-10-01', endISO: null, hasMore: false })).toBe(1);
      expect(calculateScanRatio({ startISO: 'invalid', endISO: '2026-10-01', hasMore: false })).toBe(1);
      expect(calculateScanRatio({ startISO: '2026-10-01', endISO: 'invalid', hasMore: false })).toBe(1);
      expect(calculateScanRatio({ startISO: '2026-10-02', endISO: '2026-10-01', hasMore: false })).toBe(1);
      expect(calculateScanRatio({ startISO: '2026-10-01', endISO: '2026-10-02', currentTimestamp: 'invalid', hasMore: false })).toBe(1);
      expect(combineAcquisitionRatios()).toBe(0);
      expect(combineAcquisitionRatios({ hasReference: true })).toBe(0);
      expect(combineAcquisitionRatios({ enclosureRatio: null, referenceRatio: undefined, hasReference: true })).toBe(0);
      expect(formatAcquisitionLabel({ target: 'enclosure', currentTimestamp: '2026-10', hasMore: true })).toBe('Reading enclosure history through 2026-10');
      expect(formatAcquisitionLabel({ target: 'reference', currentTimestamp: '2026-10', hasMore: true })).toBe('Reference acquisition through 2026-10');
      expect(formatAcquisitionLabel({ target: 'reference', failed: true })).toBe('Reference acquisition unavailable');
      expect(formatAcquisitionLabel({ target: 'enclosure', failed: true })).toBe('Enclosure history unavailable');
      expect(calculateScanRatio({ failed: true })).toBe(1);

      // stepSavingProgress default completed parameter and without yieldEventLoop argument
      const simpleCalls = [];
      await stepSavingProgress((...args) => simpleCalls.push(args), true);
      expect(simpleCalls.length).toBe(1);
      expect(simpleCalls[0][1]).toBe('Saving report');
      expect(simpleCalls[0][2]).toBe(97);
      expect(simpleCalls[0][4].unit).toBe('report');

      // Handler with work.pct explicit and empty work fields
      const map = new Map();
      const h = createDumpProgressHandler({ reportId: 'r', structured: true, progressKey: 'k', fallbackKey: 'f', startedAt: 0, activeReportProgress: map });
      h(1, 'act', null, 4, { pct: 75, stage: 'custom' });
      expect(map.get('k').pct).toBe(75);
      h(1, 'act', null, 4, { stage: null, completed_units: null, total_units: null, unit: null });
      expect(map.get('k')).toMatchObject({ step: 1, total_steps: 4, stage: null, completed_units: null, total_units: null, unit: null });

      // getReportProgressExact with null unit counts in record
      map.set('t1:null-units', {
        step: 1,
        total_steps: 4,
        action: 'Starting',
        stage: null,
        pct: 10,
        completed_units: undefined,
        total_units: undefined,
        unit: undefined,
        started_at: 0
      });
      const exactNulls = getReportProgressExact(map, () => new Date(10), 't1', 'null-units');
      expect(exactNulls.completed_units).toBeNull();
      expect(exactNulls.total_units).toBeNull();
      expect(exactNulls.unit).toBeNull();

      // calculateScanRatio span === 0 with hasMore: true
      expect(calculateScanRatio({ startISO: '2026-10-01T00:00:00Z', endISO: '2026-10-01T00:00:00Z', hasMore: true })).toBe(0);

      // jsonSafeTelemetryValue Set and cyclic Set
      const setVal = new Set(['a', 1]);
      expect(jsonSafeTelemetryValue(setVal)).toEqual(['a', 1]);
      const cyclicSet = new Set();
      cyclicSet.add(cyclicSet);
      expect(jsonSafeTelemetryValue(cyclicSet)).toEqual([[]]);

      // renderTelemetryEvidenceMarkdown with non-unparseable exclusion and clampedWindow
      const contextWithExclusions = {
        asOfIso: '2026-10-15T12:00:00.000Z',
        timezone: 'UTC',
        timeframe: 7,
        history: { source: 'canonical' },
        historyStatus: 'ok',
        latestStatus: 'ok',
        diagnostics: [],
        descriptors: [],
        latest: null,
        roomReference: null,
        temperatureUnit: 'c',
        structured: true,
        evidence: {
          descriptors: [],
          source_exclusion_provenance: [
            { scope: { type: 'report' }, count: 3, reason: 'heater_active', source_stage: 'load' }
          ],
          windows: [
            {
              window: {
                is_clamped: true,
                range_days: 7,
                effective_start_date: '2026-10-10',
                effective_days: 5,
                end_date: '2026-10-15'
              }
            }
          ]
        }
      };
      const renderedMd = renderTelemetryEvidenceMarkdown(contextWithExclusions, {
        windowSection: () => '',
        renderEventResponseMarkdown: () => '',
        sensorCode: c => c
      });
      expect(renderedMd).toContain('reading(s) excluded at load (reason: heater\\_active)');
      expect(renderedMd).toContain('Note on Data Window:');
    });
  });
});
