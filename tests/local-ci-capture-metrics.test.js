'use strict';

const {
  createCandidateCaptureMetrics,
  createToolsetCaptureMetrics,
  createAdmissionCaptureMetrics
} = require('../scripts/local-ci/capture-metrics');

function makeCandidateCapture(sourceDigest = 'a'.repeat(64)) {
  let time = 0n;
  const clock = () => { time += 1000000n; return time; };
  const candidateMetrics = createCandidateCaptureMetrics({ clock });
  for (const phase of ['sourceBefore', 'toolset', 'sourceAfter']) {
    candidateMetrics.measure(phase, () => {
      if (phase === 'sourceBefore' || phase === 'sourceAfter') {
        candidateMetrics.sourceReader(phase)(3);
        candidateMetrics.sourceReader(phase)(5);
        candidateMetrics.recordSourceSnapshot(phase, sourceDigest);
      }
    });
  }

  const toolsetMetrics = createToolsetCaptureMetrics({ clock });
  for (const phase of ['discovery', 'preliminaryFingerprint', 'nativeClosure', 'combinedFingerprint', 'driftVerification']) {
    toolsetMetrics.measure(phase, () => {});
    if (phase === 'preliminaryFingerprint' || phase === 'combinedFingerprint') {
      toolsetMetrics.recordFingerprint(phase, { files: 4, bytes: 20 });
    }
  }
  return {
    sourceDigest,
    toolchainDigest: 'b'.repeat(64),
    dependencyDigest: 'c'.repeat(64),
    captureMetrics: candidateMetrics.snapshot({ captureMetrics: toolsetMetrics.snapshot() })
  };
}

test('admission aggregation separates repeated inspections from unique candidate content', async () => {
  let time = 0n;
  const clock = () => { time += 500000n; return time; };
  const admission = createAdmissionCaptureMetrics('admission', { clock });
  admission.measureSync('initialCandidate', () => makeCandidateCapture());
  await admission.measureAsync('publicationCandidate', () => Promise.resolve(makeCandidateCapture()));
  const result = admission.snapshot();

  expect(result).toMatchObject({
    schemaVersion: 1,
    durationUnit: 'ms',
    captureCount: 2,
    completedCaptureCount: 2,
    metricCaptureCount: 2,
    totals: {
      sourceInspectionPassCount: { status: 'available', count: 4 },
      toolsetCaptureCount: { status: 'available', count: 2 },
      toolsetFingerprintPassCount: { status: 'available', count: 4 },
      sourceInspections: { status: 'available', files: 8, bytes: 32 },
      sourceUniqueContent: { status: 'available', files: 2, bytes: 8 },
      toolsetFingerprintInspections: { status: 'available', files: 16, bytes: 80 },
      toolsetUniqueContent: { status: 'available', files: 4, bytes: 20 }
    }
  });
  expect(result.captures.map(item => item.phase)).toEqual([
    'initialCandidate', 'publicationCandidate', 'evidenceFenceCandidate'
  ]);
  expect(JSON.stringify(result)).not.toMatch(/[a-f0-9]{64}/);
  expect(JSON.stringify(result)).not.toContain('node_modules');
});

test('invalid metric clocks and failed phases preserve the original outcome and bounded unknown states', () => {
  const primary = new Error('private primary failure');
  const candidateMetrics = createCandidateCaptureMetrics({ clock: () => { throw new Error('private clock detail'); } });
  let observed;
  try { candidateMetrics.measure('toolset', () => { throw primary; }); }
  catch (error) { observed = error; }
  expect(observed).toBe(primary);

  const admission = createAdmissionCaptureMetrics('verification', { clock: () => ({ invalid: true }) });
  try { admission.measureSync('freshCandidate', () => { throw primary; }); }
  catch (error) { expect(error).toBe(primary); }
  const result = admission.snapshot();
  expect(result).toMatchObject({
    captureCount: 1,
    completedCaptureCount: 0,
    captures: [
      { phase: 'freshCandidate', status: 'failed', timingStatus: 'unknown', durationMs: null },
      { phase: 'outgoingFenceCandidate', status: 'not-started', timingStatus: 'not-started', durationMs: null }
    ],
    totals: { captureDurationStatus: 'unknown', captureDurationMs: null }
  });
  expect(JSON.stringify(result)).not.toContain('private primary failure');
  expect(JSON.stringify(candidateMetrics.snapshot())).not.toContain('private clock detail');
});
