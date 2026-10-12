'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createBareCostFixture,
  createCoupledCostFixture
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-fixtures');
const {
  executePairedCell,
  computeSignedDelta,
  getNativeWorkerProvenance,
  spawnChildWorker
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-costs');
const {
  deriveCostRoles,
  validateTracedWorkerConfig,
  buildTracedMeasurementEnvelope,
  assertFreshCalibration,
  getCalibrationProvenance,
  assertCalibrationProvenance,
  TRACE_MODE_CLASSIC
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-trace');
const { analyzeTraceFile } = require('../tools/blue-whale/bw-c20-durable-admission/qualification-trace-stream');
const { computePublicSeedDigest } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-fixtures');

jest.setTimeout(180000);

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

describe('BW-C20 Pilot Cost Classic Trace Lane: Roles, Calibration, Analyzer Negatives', () => {
  let root;
  beforeEach(() => { root = tempDir('bw-c20-cost-classic-'); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  describe('1. Role Derivation and Disjointness', () => {
    test('derives disjoint role boundaries from fixtureDetails without whole-fixture over-inclusion', () => {
      const fixtureRoot = path.join(root, 'fixture');
      const fixture = createCoupledCostFixture({ scratchRoot: fixtureRoot, scale: 8 });
      try {
        const roles = deriveCostRoles(fixture, { outputRoot: path.join(root, 'output') });
        expect(roles.sourceBoundaries.length).toBe(3);
        expect(roles.witnessBoundaries).toEqual([fixture.journalRoot]);
        expect(roles.sharedAuthorityDbBoundaries).toContain(fixture.dbPath);
        expect(roles.coordinationShm).toEqual([`${fixture.dbPath}-shm`]);
        // fixtureRoot itself must never be a boundary source; it would swallow the journal.
        expect(roles.sourceBoundaries).not.toContain(fixtureRoot);
        expect(roles.metadataBoundaries).toEqual([path.join(root, 'output')]);
      } finally {
        fixture.close();
      }
    });

    test('rejects traced worker config with missing mandatory fields or unknown kind', () => {
      expect(() => validateTracedWorkerConfig({})).toThrow(/missing mandatory field/);
      expect(() => validateTracedWorkerConfig({
        kind: 'unknown-kind', variant: 'bare', scale: 8, window: 'delta', condition: 'fresh'
      })).toThrow(/UNKNOWN_WORKER_KIND/);
      expect(() => validateTracedWorkerConfig({
        kind: 'pilot-component-cost', variant: 'bare', scale: 0, window: 'delta', condition: 'fresh'
      })).toThrow(/positive integer scale/);
      expect(() => validateTracedWorkerConfig({
        kind: 'pilot-component-cost', variant: 'bare', scale: 8, window: 'delta', condition: 'stale'
      })).toThrow(/Invalid traced cost condition/);
      expect(() => validateTracedWorkerConfig({
        kind: 'pilot-component-cost', variant: 'bare', scale: 8, window: 'delta', condition: 'fresh'
      })).toThrow(/explicit terrariumId/);
      expect(() => validateTracedWorkerConfig({
        kind: 'pilot-component-cost', variant: 'bare', scale: 8, window: 'delta', condition: 'fresh', terrariumId: 'forest-1'
      })).not.toThrow();
    });
  });

  describe('2. Calibration Fail-Closed Classification', () => {
    test('assertFreshCalibration rejects unavailable, incomplete, and wrong-size calibration', () => {
      expect(() => assertFreshCalibration(null)).toThrow(/mandatory; no calibration result/);
      expect(() => assertFreshCalibration({ ok: false, status: 'INCOMPLETE', measuredReads: 42 })).toThrow(/Fresh complete 42-byte/);
      expect(() => assertFreshCalibration({ ok: true, status: 'COMPLETE', measuredReads: 41 })).toThrow(/got 41/);
      expect(() => assertFreshCalibration({ ok: true, status: 'COMPLETE', measuredReads: 42 })).not.toThrow();
    });

    test('a syntactically valid plain calibration cannot gain native provenance', () => {
      const plain = {
        ok: true,
        status: 'COMPLETE',
        measuredReads: 42,
        traceMode: TRACE_MODE_CLASSIC,
        traceFile: path.join(root, 'never-minted.trace')
      };
      // The legacy pure check is syntactic and passes...
      expect(() => assertFreshCalibration(plain)).not.toThrow();
      // ...but only a real fresh probe minted in-process can carry native provenance.
      expect(getCalibrationProvenance(plain)).toBeNull();
      expect(() => assertCalibrationProvenance(plain, {})).toThrow(/EXTERNAL_CALIBRATION_REJECTED/);
    });
  });

  describe('3. Signed Paired Delta Honesty', () => {
    test('syscall role deltas stay null unless both sides are completed numeric observed values', () => {
      const bare = { writeWindow: {
        wallDurationMs: 10, rootCpuMs: 5, userCpuMs: 4, systemCpuMs: 1, logicalBytes: 100, logicalHashedBytes: 50,
        syscallSourceReadsBytes: 3849, syscallWitnessReadsBytes: 'NOT_MEASURED', syscallStagingWritesBytes: 200,
        syscallStatus: 'COMPLETE'
      }, cumulativeMaxRssKb: 80000 };
      const coupled = { writeWindow: {
        wallDurationMs: 12, rootCpuMs: 6, userCpuMs: 5, systemCpuMs: 1, logicalBytes: 140, logicalHashedBytes: 90,
        syscallSourceReadsBytes: 2934, syscallWitnessReadsBytes: 619, syscallStagingWritesBytes: 260,
        syscallStatus: 'COMPLETE'
      }, cumulativeMaxRssKb: 90000 };

      const delta = computeSignedDelta(bare, coupled);
      expect(delta.sourceReadsBytes).toBe(2934 - 3849); // negative preserved
      expect(delta.stagingWritesBytes).toBe(60);
      expect(delta.witnessReadsBytes).toBeNull(); // one side NOT_MEASURED
      expect(delta.maxRssKb).toBeUndefined();
      expect(delta.memoryObservation.bareCumulativeMaxRssKb).toBe(80000);
      expect(delta.memoryObservation.coupledCumulativeMaxRssKb).toBe(90000);

      // Finite role bytes require COMPLETE status on BOTH sides; otherwise they stay null.
      const incomplete = { writeWindow: { ...bare.writeWindow, syscallStatus: 'INCOMPLETE' }, cumulativeMaxRssKb: 80000 };
      const incompleteDelta = computeSignedDelta(incomplete, coupled);
      expect(incompleteDelta.sourceReadsBytes).toBeNull();
      expect(incompleteDelta.stagingWritesBytes).toBeNull();
      expect(incompleteDelta.witnessReadsBytes).toBeNull();
    });
  });

  describe('4. Analyzer Negative Classification (unit fakes never qualify native truth)', () => {
    async function writeTrace(name, content) {
      const file = path.join(root, name);
      fs.writeFileSync(file, content, { mode: 0o600 });
      return file;
    }

    test('overlapping role boundaries fail closed to INCOMPLETE with null byte metrics', async () => {
      const src = path.join(root, 'source');
      const trace = await writeTrace('overlap.trace', [
        `openat(AT_FDCWD, "${path.join(src, '.marker-bnd-0-write-start.marker')}", O_RDONLY) = 3`,
        'read(3, "data", 4) = 4',
        `openat(AT_FDCWD, "${path.join(src, '.marker-bnd-0-write-end.marker')}", O_RDONLY) = 4`
      ].join('\n') + '\n');
      const analysis = await analyzeTraceFile({
        traceFile: trace,
        roles: { sourceBoundaries: [src], witnessBoundaries: [src], stagingBoundaries: [] },
        phases: [{ occurrenceIndex: 0, phase: 'write' }]
      });
      expect(analysis.measurementStatus).toBe('INCOMPLETE');
      expect(analysis.rootNodeOverall.status).toBe('INCOMPLETE');
      expect(analysis.rootNodeOverall.buckets.source.readBytes).toBeNull();
    });

    test('missing expected phase markers fail closed to INCOMPLETE', async () => {
      const trace = await writeTrace('gap.trace', 'read(3, "x", 1) = 1\n');
      const analysis = await analyzeTraceFile({
        traceFile: trace,
        roles: { sourceBoundaries: [path.join(root, 'source')], witnessBoundaries: [], stagingBoundaries: [] },
        phases: [{ occurrenceIndex: 0, phase: 'write' }]
      });
      expect(analysis.measurementStatus).toBe('INCOMPLETE');
      expect(analysis.partitionStatus).toBe('INCOMPLETE');
    });

    test('unfinished call without resume fails closed to INCOMPLETE', async () => {
      const src = path.join(root, 'source');
      const trace = await writeTrace('unfinished.trace', [
        `openat(AT_FDCWD, "${path.join(src, '.marker-bnd-0-write-start.marker')}", O_RDONLY) = 3`,
        'read(3, "x", 1 <unfinished ...>',
        `openat(AT_FDCWD, "${path.join(src, '.marker-bnd-0-write-end.marker')}", O_RDONLY) = 4`
      ].join('\n') + '\n');
      const analysis = await analyzeTraceFile({
        traceFile: trace,
        roles: { sourceBoundaries: [src], witnessBoundaries: [], stagingBoundaries: [] },
        phases: [{ occurrenceIndex: 0, phase: 'write' }]
      });
      expect(analysis.measurementStatus).toBe('INCOMPLETE');
      expect(analysis.normalizedTraceStatus).toBe('INCOMPLETE');
    });

    test('unknown bare source fd read fails closed to INCOMPLETE', async () => {
      const src = path.join(root, 'source');
      const trace = await writeTrace('unknown-fd.trace', [
        `openat(AT_FDCWD, "${path.join(src, '.marker-bnd-0-write-start.marker')}", O_RDONLY) = 3`,
        'read(3, "x", 1) = 1',
        `openat(AT_FDCWD, "${path.join(src, '.marker-bnd-0-write-end.marker')}", O_RDONLY) = 4`
      ].join('\n') + '\n');
      const analysis = await analyzeTraceFile({
        traceFile: trace,
        roles: { sourceBoundaries: [src], witnessBoundaries: [], stagingBoundaries: [] },
        phases: [{ occurrenceIndex: 0, phase: 'write' }]
      });
      expect(analysis.measurementStatus).toBe('INCOMPLETE');
      expect(analysis.rootNodeOverall.unknownSourceFds).toBeGreaterThan(0);
      expect(analysis.rootNodeOverall.buckets.source.readBytes).toBeNull();
    });

    test('oversized trace line (truncation boundary) fails closed to INCOMPLETE', async () => {
      const src = path.join(root, 'source');
      const huge = 'x'.repeat(1024 * 1024 + 16);
      const trace = await writeTrace('trunc.trace', [
        `openat(AT_FDCWD, "${path.join(src, '.marker-bnd-0-write-start.marker')}", O_RDONLY) = 3`,
        huge,
        `openat(AT_FDCWD, "${path.join(src, '.marker-bnd-0-write-end.marker')}", O_RDONLY) = 4`
      ].join('\n') + '\n');
      const analysis = await analyzeTraceFile({
        traceFile: trace,
        roles: { sourceBoundaries: [src], witnessBoundaries: [], stagingBoundaries: [] },
        phases: [{ occurrenceIndex: 0, phase: 'write' }]
      });
      expect(analysis.measurementStatus).toBe('INCOMPLETE');
      expect(analysis.counterIntegrity).toBe(false);
    });
  });

  describe('5. Public Envelope Sanitization', () => {
    test('measurement envelope exposes only relative basenames and digests, never host absolute paths', () => {
      const hostDir = path.join(root, 'host-absolute-dir');
      fs.mkdirSync(hostDir, { recursive: true, mode: 0o700 });
      const traceFile = path.join(hostDir, 'trace-abc.log');
      const timeFile = path.join(hostDir, 'time-abc.log');
      fs.writeFileSync(traceFile, 'trace-bytes', { mode: 0o600 });
      fs.writeFileSync(timeFile, 'time-bytes', { mode: 0o600 });

      const envelope = buildTracedMeasurementEnvelope({
        analysis: { measurementStatus: 'COMPLETE', normalizedTraceStatus: 'COMPLETE', partitionStatus: 'COMPLETE' },
        calibration: { ok: true, status: 'COMPLETE', measuredReads: 42, traceFile },
        traced: { traceFile, timeFile },
        workerOutput: { status: 'COMPLETE' }
      });

      const serialized = JSON.stringify(envelope);
      expect(serialized).not.toContain(hostDir);
      expect(envelope.artifacts.trace.name).toBe('trace-abc.log');
      expect(envelope.artifacts.trace.digest).toMatch(/^[0-9a-f]{64}$/);
      // The analyzer digest fingerprints analyzer CODE, not the bytes of this trace.
      expect(envelope.analyzerSourceDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(envelope.analyzerSourceDigest).not.toBe(envelope.artifacts.trace.digest);
      expect(envelope.rawMeasurementDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(envelope.rawMeasurementDigest).not.toBe(envelope.analyzerSourceDigest);
    });
  });

  describe('6. Fake Injected Worker Cannot Mint a Positive', () => {
    test('injected fake worker results stay NONQUALIFYING even with matching state evidence', async () => {
      const cellRoot = path.join(root, 'fake-cell');
      const fakeWorker = async ({ config }) => ({
        kind: 'pilot-component-cost',
        status: 'COMPLETE',
        variant: config.variant,
        scale: config.scale,
        processCondition: config.processCondition,
        window: config.window,
        pid: { warmup: 4101, delta: 4102, idle: 4103 }[config.window] ?? 4100,
        resourceUsage: { maxRSS: 50000 },
        stateEvidence: { before: 'a'.repeat(64), after: 'b'.repeat(64), idleUnchanged: true, workloadDigest: 'c'.repeat(64) },
        phases: [
          { phase: 'startup-openhealth', durationMs: 1, cpu: { userMs: 1, systemMs: 0 }, logical: { bytes: 0 } },
          { phase: config.variant === 'coupled' ? 'coupled_native_write' : 'bare_native_write', durationMs: 1, cpu: { userMs: 1, systemMs: 0 }, logical: { bytes: 10 } },
          { phase: 'idle-window', durationMs: 1, cpu: { userMs: 0, systemMs: 0 }, logical: { bytes: 0 } }
        ]
      });

      const cell = await executePairedCell({
        scale: 8,
        condition: 'fresh',
        scratchRoot: cellRoot,
        runInstrumentedWorker: fakeWorker,
        dependencies: { mockFixtures: true, mockSeedDigest: 'a'.repeat(64) }
      });
      expect(cell.status).toBe('NONQUALIFYING');
      expect(cell.ioQualification).toBe('NOT_MEASURED');
      expect(cell.parentSetup.syscall).toBe('UNKNOWN');
      expect(cell.writerWorkflow.acknowledgementScanSeparate).toBe(false);
      expect(cell.writerWorkflow.acknowledgementScanIncludedInNativeWrite).toBe(true);
    });

    test('seed mismatch between declared public digest and observed pre-state stays NONQUALIFYING', async () => {
      const cellRoot = path.join(root, 'seed-miss-cell');
      const fakeWorker = async ({ config }) => ({
        kind: 'pilot-component-cost',
        status: 'COMPLETE',
        variant: config.variant,
        scale: config.scale,
        processCondition: config.processCondition,
        window: config.window,
        pid: { warmup: 7101, delta: 7102, idle: 7103 }[config.window] ?? 7100,
        resourceUsage: { maxRSS: 40000 },
        stateEvidence: { before: 'b'.repeat(64), after: 'c'.repeat(64), idleUnchanged: true, workloadDigest: 'd'.repeat(64) },
        phases: [
          { phase: 'startup-openhealth', durationMs: 1, cpu: { userMs: 1, systemMs: 0 }, logical: { bytes: 0 } },
          { phase: config.variant === 'coupled' ? 'coupled_native_write' : 'bare_native_write', durationMs: 1, cpu: { userMs: 1, systemMs: 0 }, logical: { bytes: 10 } }
        ]
      });

      const cell = await executePairedCell({
        scale: 8,
        condition: 'fresh',
        scratchRoot: cellRoot,
        runInstrumentedWorker: fakeWorker,
        // Declared seed digest differs from the worker's observed pre-state.
        dependencies: { mockFixtures: true, mockSeedDigest: 'e'.repeat(64) }
      });
      expect(cell.status).toBe('NONQUALIFYING');
      expect(cell.publicSeedDigest).toBe('e'.repeat(64));
    });
  });

  describe('7. Reopened Source Metadata Stability', () => {
    test('reopening the cost source keeps the same DB inode and pre-change digest', () => {
      const fixtureRoot = path.join(root, 'reopen');
      const fixture = createCoupledCostFixture({ scratchRoot: fixtureRoot, scale: 8 });
      const inode = fs.statSync(fixture.dbPath).ino;
      const digest = fixture.publicSeedDigest;
      fixture.close();

      const reopened = createCoupledCostFixture({ scratchRoot: fixtureRoot, scale: 8, openExisting: true });
      try {
        expect(fs.statSync(reopened.dbPath).ino).toBe(inode);
        expect(reopened.publicSeedDigest).toBe(digest);
        expect(computePublicSeedDigest(reopened)).toBe(digest);
      } finally {
        reopened.close();
      }
    });
  });

  describe('8. Real Classic Traced Smoke (actual measured roles)', () => {
    test('fresh and reused matched cells trace COMPLETE with real measured source and witness reads', async () => {
      const smokeRoot = path.join(root, 'smoke');

      const fresh = await executePairedCell({ scale: 8, condition: 'fresh', scratchRoot: smokeRoot, traceMode: TRACE_MODE_CLASSIC });
      expect(fresh.status).toBe('OBSERVED_MATCHED_WRITE_PAIR');
      expect(fresh.ioQualification).toBe('CLASSIC_TRACED_COMPLETE');
      expect(fresh.bare.writeWindow.syscallStatus).toBe('COMPLETE');
      expect(fresh.coupled.writeWindow.syscallStatus).toBe('COMPLETE');
      expect(fresh.bare.writeWindow.syscallSourceReadsBytes).toBeGreaterThan(0);
      expect(fresh.coupled.writeWindow.syscallWitnessReadsBytes).toBeGreaterThan(0);
      expect(fresh.lifecycleEvidence.bare.distinctPids).toBe(true);
      expect(fresh.lifecycleEvidence.coupled.distinctPids).toBe(true);

      const reused = await executePairedCell({ scale: 8, condition: 'reused', scratchRoot: smokeRoot, traceMode: TRACE_MODE_CLASSIC });
      expect(reused.status).toBe('OBSERVED_MATCHED_WRITE_PAIR');
      expect(reused.ioQualification).toBe('CLASSIC_TRACED_COMPLETE');
      expect(reused.lifecycleEvidence.bare.samePid).toBe(true);
      expect(reused.lifecycleEvidence.coupled.samePid).toBe(true);
    });
  });
});
