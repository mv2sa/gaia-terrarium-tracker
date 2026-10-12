'use strict';

const { buildQualificationReceipt, summarizePhase } = require('../tools/blue-whale/bw-c20-durable-admission/qualification-receipt');
const { attributeTrace } = require('../tools/blue-whale/bw-c20-durable-admission/qualification-trace');

const phase = { phase: 'capture', durationMs: 1, cpu: { userMs: 2, systemMs: 3 }, memory: { cumulativeMaxRssKb: 4 },
  logical: { hashedBytes: 5 }, syscall: { status: 'COMPLETE' } };
const nativeSummary = { supportedModelMatrix: { total: 47, active: 34, blocked: 7, dropped: 6 } };
const options = { baseCommit: 'a'.repeat(40), harnessDigest: 'b'.repeat(64), capturedAt: '2026-10-07T12:00:00.000Z', nativeSummary };
const trial = { scale: 128, condition: 'fresh-process', repeat: 1, workload: 'fixed-change',
  result: { workflowSuccess: true, measurementStatus: 'COMPLETE', rootNodeOverall: { status: 'COMPLETE' }, phases: [phase] } };

describe('Qualification evidence does not promote missing observations', () => {
  test('Real retention phase label survives numeric ordinal validation', () => {
    expect(summarizePhase({ ...phase, metadata: { cutOrdinal: 'cut-1-after-cut-2', engine: 'restic' } }, true).metadata.cutOrdinal)
      .toBe('cut-1-after-cut-2');
    expect(() => summarizePhase({ ...phase, metadata: { cutOrdinal: 'arbitrary-label' } }, true)).toThrow();
  });

  test('Completeness requires overall and per-phase syscall records', () => {
    expect(buildQualificationReceipt({ ...options, trials: [trial] }).metadata.topClaim.rootTraceComplete).toBe(true);
    expect(buildQualificationReceipt({ ...options, trials: [{ ...trial, result: { ...trial.result, rootNodeOverall: undefined } }] })
      .metadata.topClaim.rootTraceComplete).toBe(false);
    expect(buildQualificationReceipt({ ...options, trials: [{ ...trial, result: { ...trial.result, phases: [{ phase: 'capture' }] } }] })
      .metadata.topClaim.rootTraceComplete).toBe(false);
  });

  test('Unavailable native trace is never re-labelled COMPLETE', () => {
    const result = { ...trial.result, workerOutput: { scaleResult: { metrics: { engineTraceMeasurements: [
      { engine: 'restic', modality: 'app', operation: 'backup', syscall: { status: 'UNAVAILABLE' } }
    ] } } } };
    const receipt = buildQualificationReceipt({ ...options, trials: [{ ...trial, result }] });
    expect(receipt.trials[0].engineTrace[0].syscall.status).toBe('UNAVAILABLE');
  });

  test('Undeclared role boundaries retain null, while declared observed zero remains zero', () => {
    const observed = attributeTrace('1 fstat(3</source/file>, {st_size=42}) = 0', { sourceBoundaries: ['/source'] });
    expect(observed.status).toBe('COMPLETE');
    expect(observed.buckets.source.readBytes).toBe(0);
    expect(observed.buckets.witness.readBytes).toBeNull();
    expect(observed.buckets.sharedAuthorityDb.readBytes).toBeNull();
    expect(observed.buckets.metadata.metadataCalls).toBeNull();
  });

  test('Driver/native writer/root/unassigned evidence is allowlisted, non-additive and immutable', () => {
    const roles = { source: { readBytes: 71, writeBytes: 9, readCalls: 2, writeCalls: 1, metadataCalls: 3 } };
    const overall = { status: 'COMPLETE', buckets: roles, privatePath: '/private/raw-data', pid: 111 };
    const result = { ...trial.result, rootNodeOverall: overall,
      phaseAttributions: { unassigned: { ...overall, buckets: { source: { ...roles.source, readBytes: 17 } } } },
      workerOutput: { phases: [phase] } };
    const source = { ...options, trials: [{ ...trial, result }],
      nativeWriterMeasurements: [{ scale: 128, result }],
      parentEnvelope: { elapsedMs: 101, cpuUserMs: 13, cpuSystemMs: 19, cumulativeMaxRssKb: 333, secret: 'SECRET_CANARY' } };
    const original = JSON.stringify(source);
    const receipt = buildQualificationReceipt(source);
    expect(receipt.parentEnvelope.cpuUserMs).toBe(13);
    expect(receipt.nativeWriterMeasurements[0].rootTotals.roles.source.readBytes).toBe(71);
    expect(receipt.trials[0].rootTotals.roles.source.readBytes).toBe(71);
    expect(receipt.trials[0].unassignedIo.roles.source.readBytes).toBe(17);
    expect(JSON.stringify(receipt)).not.toMatch(/private\/raw-data|SECRET_CANARY|"pid"/);
    expect(JSON.stringify(source)).toBe(original);
  });
});
