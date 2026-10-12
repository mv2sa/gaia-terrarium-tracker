'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { extractVariantMetrics, computeSignedDelta, runPairedPilotCosts } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-costs');
const trace = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-trace');

describe('Pilot cost evidence cannot qualify from labels or incomplete measurements', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cost-evidence-')); });
  afterEach(() => fs.rmSync(root, { recursive: true }));

  test('finite-looking incomplete byte counts do not produce paired I/O deltas', () => {
    const metrics = (status, n) => ({ writeWindow: { syscallStatus: status,
      syscallSourceReadsBytes: n, syscallWitnessReadsBytes: n, syscallStagingWritesBytes: n }, cumulativeMaxRssKb: null });
    const delta = computeSignedDelta(metrics('COMPLETE', 8), metrics('INCOMPLETE', 13));
    expect(delta.sourceReadsBytes).toBeNull();
    expect(delta.witnessReadsBytes).toBeNull();
    expect(delta.stagingWritesBytes).toBeNull();
  });

  test('null CPU operands remain unavailable, and caller-labelled COMPLETE trace cannot supply bytes', () => {
    const worker = { variant: 'bare', traceMode: 'classic', traceMeasurement: { measurementStatus: 'COMPLETE' },
      phases: [{ phase: 'bare_native_write', cpu: { userMs: null, systemMs: null },
        syscall: { status: 'COMPLETE', sourceReadsBytes: 99 } },
      { phase: 'startup-openhealth', cpu: { userMs: null, systemMs: 4 } }] };
    const metrics = extractVariantMetrics(worker, 'bare_native_write');
    expect(metrics.writeWindow.rootCpuMs).toBeNull();
    expect(metrics.startupHealth.rootCpuMs).toBeNull();
    expect(metrics.writeWindow.syscallSourceReadsBytes).toBeNull();
    expect(metrics.writeWindow.syscallStatus).toBe('INCOMPLETE');
  });

  test('external calibration and a public pure validator cannot mint calibration provenance', () => {
    const fake = { ok: true, status: 'COMPLETE', measuredReads: 42 };
    expect(trace.mintCalibrationProvenance).toBeUndefined();
    expect(trace.getCalibrationProvenance(fake)).toBeNull();
    expect(() => trace.assertCalibrationProvenance(fake)).toThrow('EXTERNAL_CALIBRATION_REJECTED');
  });

  test('actual calibration is immutable, scoped, and bound to retained private trace bytes', async () => {
    const calibration = await trace.captureCostCalibration({ scratchRoot: root, runId: 'actual-run', cellId: '8-fresh' });
    expect(calibration.measuredReads).toBe(42);
    expect(Object.isFrozen(calibration)).toBe(true);
    expect(() => trace.assertCalibrationProvenance(calibration, { runId: 'other-run', cellId: '8-fresh' })).toThrow('RUN_MISMATCH');
    expect(() => trace.assertCalibrationProvenance({ ...calibration }, { runId: 'actual-run', cellId: '8-fresh' })).toThrow('EXTERNAL_CALIBRATION_REJECTED');
    expect(() => trace.assertCalibrationProvenance(calibration, { runId: 'actual-run', cellId: '8-fresh' })).not.toThrow();
    fs.appendFileSync(calibration.traceFile, '\n');
    expect(() => trace.assertCalibrationProvenance(calibration, { runId: 'actual-run', cellId: '8-fresh' })).toThrow('TRACE_DRIFT');
  });

  test('a nonempty evidence root is refused without overwriting its prior files', async () => {
    const sentinel = path.join(root, 'old-evidence.json');
    fs.writeFileSync(sentinel, 'retained', { mode: 0o600 });
    await expect(runPairedPilotCosts({ scratchRoot: root, scales: [8] })).rejects.toThrow('STALE_EVIDENCE_REJECTED');
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('retained');
    expect(fs.readdirSync(root)).toEqual(['old-evidence.json']);
  });
});
