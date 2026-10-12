'use strict';

const {
  FORMAT_RECEIPT,
  FORMAT_VERSION,
  buildQualificationReceipt,
  deriveRootTraceComplete
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-receipt');

function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }
  Object.freeze(obj);
  for (const val of Object.values(obj)) {
    deepFreeze(val);
  }
  return obj;
}

const VALID_BASE_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const VALID_HARNESS_DIGEST = 'a'.repeat(64);
const VALID_CAPTURED_AT = '2026-10-01T12:00:00.000Z';

function makeMockNativeSummary({ omitMatrix = false, withRefusal = true } = {}) {
  const summary = {
    nature: 'bounded-native-qualification-evidence',
    scalesEvaluated: [16, 128],
    scaleEvidence: [
      {
        scale: 16,
        success: true,
        workflows: {
          ingest: { status: 'PASSED', checkpointsCount: 9 },
          assignment: { status: 'PASSED', checkpointsCount: 10 },
          concurrency: { status: 'PASSED', processesSpawned: 2 },
          sigkill: { status: 'PASSED', signal: 'SIGKILL' },
          incompatibility: { incompatibilityProven: true },
          negativeCuts: {
            status: 'PASSED',
            checksCount: 11,
            actualCoordinatorRefusal: {
              status: 'PASS',
              refused: ['root-A-pristine', 'borrowed-recorder', 'forged-context'],
              downstreamCalls: 0,
              sealCreated: false,
              publicationCreated: false,
              positiveNativeAdmission: 'UNMET/HELD'
            }
          },
          fileCohorts: {
            functionalSuccess: true,
            admissionDispositions: { N: 'BLOCKED', T: 'BLOCKED', R: 'BLOCKED' },
            missingContractsCount: 5
          }
        },
        disposition: {
          rootA: 'BLOCKED',
          reason: 'PRISTINE_NATIVE_SCHEMA_FINGERPRINT_IMMUTABLE',
          positiveAdmittedCut: 'UNMET/HELD',
          negativeBlockedCut: 'ENFORCED'
        }
      }
    ],
    disposition: {
      rootA: 'BLOCKED',
      positiveAdmittedCut: 'UNMET/HELD',
      negativeBlockedCut: 'ENFORCED'
    }
  };

  if (!omitMatrix) {
    summary.supportedModelMatrix = {
      total: 47,
      active: 34,
      blocked: 7,
      dropped: 6
    };
  }

  if (withRefusal) {
    summary.actualCoordinatorRefusal = {
      status: 'PASS',
      refused: ['root-A-pristine', 'borrowed-recorder', 'forged-context'],
      downstreamCalls: 0,
      sealCreated: false,
      publicationCreated: false,
      positiveNativeAdmission: 'UNMET/HELD'
    };
  }

  return summary;
}

function makeMockTrialCurrentShape({
  workflowSuccess = true,
  measurementStatus = 'COMPLETE',
  omitMetadataRole = false,
  observedZero = true
} = {}) {
  const roles = {
    source: { readBytes: 4096, writeBytes: observedZero ? 0 : 100, readCalls: 2, writeCalls: 0, metadataCalls: 1 },
    witness: { readBytes: 512, writeBytes: 0, readCalls: 1, writeCalls: 0, metadataCalls: 0 },
    sharedAuthorityDb: { readBytes: 8192, writeBytes: 0, readCalls: 4, writeCalls: 0, metadataCalls: 2 },
    staging: { readBytes: 0, writeBytes: 2048, readCalls: 0, writeCalls: 1, metadataCalls: 0 }
  };
  if (!omitMetadataRole) {
    roles.metadata = { readBytes: 0, writeBytes: 0, readCalls: 0, writeCalls: 0, metadataCalls: 0 };
  }

  return {
    scale: 128,
    condition: 'fresh-process',
    repeat: 0,
    workload: 'fixed-change',
    result: {
      workflowSuccess,
      measurementStatus,
      rootNodeOverall: { status: measurementStatus },
      childGnuTime: {
        elapsed_s: 0.25,
        user_cpu_s: 0.12,
        sys_cpu_s: 0.08,
        max_rss_kb: 45000
      },
      phases: [
        {
          phase: 'writer-native',
          category: 'writer-native',
          occurrenceIndex: 0,
          durationMs: 4.5,
          cpu: { userMs: 3.1, systemMs: 1.2 },
          memory: { cumulativeMaxRssKb: 42000, note: 'rusage-monotonic' },
          logical: { bytes: 1024, hashedBytes: 512, attribution: 'hash-input-separate' },
          syscall: {
            status: measurementStatus,
            sourceReadsBytes: 4096,
            witnessReadsBytes: 512,
            sharedAuthorityDbReadsBytes: 8192,
            stagingWritesBytes: 2048,
            stagingReadsBytes: 0,
            lockingCalls: 2,
            syncCalls: 1,
            directoryCalls: 0,
            mappedCoordinationCount: 1,
            roles
          },
          metadata: {
            trialId: 'trial-128-fresh-0',
            engine: 'borg',
            cutOrdinal: 1,
            isNoChangeCut: false
          }
        }
      ],
      workerOutput: {
        meterSnapshot: {
          calibration: {
            measuredReads: 42,
            status: 'COMPLETE',
            ok: true
          }
        },
        scaleResult: {
          scale: 128,
          cuts: 2,
          publishedCount: 3,
          multiCutRetentions: [
            { engine: 'borg', verified: true },
            { engine: 'restic', verified: true }
          ],
          nativePointEvidence: [
            { cutOrdinal: 1, engines: ['borg', 'restic'], sourceCompared: true },
            { cutOrdinal: 2, engines: ['borg', 'restic'], sourceCompared: true }
          ],
          metrics: {
            engineTraceMeasurements: [
              {
                engine: 'borg',
                modality: 'native',
                snapshotTag: 'cut-1',
                operation: 'backup',
                time: { elapsed_s: 0.45, user_cpu_s: 0.2, sys_cpu_s: 0.1, max_rss_kb: 50000 },
                syscall: { status: 'COMPLETE', source_reads_bytes: 4096, staging_reads_bytes: 0, staging_writes_bytes: 2048 }
              },
              {
                engine: 'restic',
                modality: 'native',
                snapshotTag: 'cut-1',
                operation: 'readback',
                time: { elapsed_s: 0.38, user_cpu_s: 0.18, sys_cpu_s: 0.09, max_rss_kb: 48000 },
                syscall: { status: 'COMPLETE', source_reads_bytes: 2048, staging_reads_bytes: 0, staging_writes_bytes: 0 }
              }
            ]
          }
        }
      }
    }
  };
}

function makeMockReusedPair() {
  const sharedGroupEvidence = {
    groupId: 'group-reused-128',
    scope: 'Whole reused-process group; non-additive with referenced trial marker windows',
    rootNodeOverall: {
      status: 'COMPLETE',
      roles: {
        source: { readBytes: 8192, writeBytes: 0, readCalls: 17, writeCalls: 0, metadataCalls: 2 },
        witness: { readBytes: 1024, writeBytes: 0, readCalls: 2, writeCalls: 0, metadataCalls: 0 },
        sharedAuthorityDb: { readBytes: 16384, writeBytes: 0, readCalls: 8, writeCalls: 0, metadataCalls: 4 },
        staging: { readBytes: 0, writeBytes: 4096, readCalls: 0, writeCalls: 2, metadataCalls: 0 },
        metadata: { readBytes: 0, writeBytes: 0, readCalls: 0, writeCalls: 0, metadataCalls: 0 }
      },
      syncCalls: 2,
      lockingCalls: 4,
      directoryCalls: 0,
      mappedCoordinationCount: 2
    },
    unassignedIo: {
      status: 'COMPLETE',
      roles: {
        source: { readBytes: 12288, writeBytes: 0, readCalls: 18, writeCalls: 0, metadataCalls: 0 },
        witness: null,
        sharedAuthorityDb: null,
        staging: null,
        metadata: null
      }
    },
    childGnuTime: {
      elapsed_s: 1.25,
      user_cpu_s: 0.65,
      sys_cpu_s: 0.22,
      max_rss_kb: 75000
    }
  };

  function makeReusedTrial(repeat, readCalls) {
    return {
      scale: 128,
      condition: 'reused-process',
      repeat,
      workload: 'fixed-change',
      result: {
        groupId: 'group-reused-128',
        ioScope: 'Trial marker windows only; shared startup/unassigned belongs to the group envelope',
        workflowSuccess: true,
        measurementStatus: 'COMPLETE',
        rootNodeOverall: {
          status: 'COMPLETE',
          roles: {
            source: { readBytes: readCalls * 341, writeBytes: 0, readCalls, writeCalls: 0, metadataCalls: 1 },
            witness: { readBytes: 512, writeBytes: 0, readCalls: 1, writeCalls: 0, metadataCalls: 0 },
            sharedAuthorityDb: { readBytes: 8192, writeBytes: 0, readCalls: 4, writeCalls: 0, metadataCalls: 2 },
            staging: { readBytes: 0, writeBytes: 2048, readCalls: 0, writeCalls: 1, metadataCalls: 0 },
            metadata: { readBytes: 0, writeBytes: 0, readCalls: 0, writeCalls: 0, metadataCalls: 0 }
          },
          syncCalls: 1,
          lockingCalls: 2
        },
        phaseAttributions: {
          [`${repeat}:writer-native`]: { status: 'COMPLETE' }
        },
        sharedGroupEvidence,
        childGnuTime: sharedGroupEvidence.childGnuTime,
        phases: [
          {
            phase: 'writer-native',
            category: 'writer-native',
            occurrenceIndex: repeat,
            durationMs: 3.5,
            cpu: { userMs: 2.1, systemMs: 0.8 },
            memory: { cumulativeMaxRssKb: 55000 + repeat * 10000 },
            logical: { bytes: 1024, hashedBytes: 512 },
            syscall: {
              status: 'COMPLETE',
              sourceReadsBytes: readCalls * 341,
              witnessReadsBytes: 512,
              sharedAuthorityDbReadsBytes: 8192,
              stagingWritesBytes: 2048,
              stagingReadsBytes: 0,
              lockingCalls: 2,
              syncCalls: 1,
              directoryCalls: 0,
              mappedCoordinationCount: 1,
              roles: {
                source: { readBytes: readCalls * 341, writeBytes: 0, readCalls, writeCalls: 0, metadataCalls: 1 }
              }
            }
          }
        ]
      }
    };
  }

  const trial1 = makeReusedTrial(0, 6);
  const trial2 = makeReusedTrial(1, 11);
  return { trial1, trial2, sharedGroupEvidence };
}

describe('UNIT_NOT_QUALIFICATION: BW-C20 Qualification Receipt Serializer Regression Suite', () => {
  test('UNIT_NOT_QUALIFICATION: actual CURRENT shape yields correct CPU/RSS/hash/GNU/native readback numbers', () => {
    const nativeSummary = makeMockNativeSummary();
    const trial = makeMockTrialCurrentShape();

    const receipt = buildQualificationReceipt({
      baseCommit: VALID_BASE_COMMIT,
      harnessDigest: VALID_HARNESS_DIGEST,
      capturedAt: VALID_CAPTURED_AT,
      nativeSummary,
      trials: [trial]
    });

    expect(receipt.metadata.topClaim.rootTraceComplete).toBe(true);
    expect(receipt.metadata.topClaim.wholeWorkflowStatus).toBe('INCOMPLETE');
    expect(receipt.metadata.topClaim.policyStatus).toBe('HELD');

    const t0 = receipt.trials[0];
    expect(t0.childGnuTime).toEqual({
      envelopeScope: 'standalone-process',
      elapsed_s: 0.25,
      user_cpu_s: 0.12,
      sys_cpu_s: 0.08,
      max_rss_kb: 45000
    });

    const p0 = t0.phases[0];
    expect(p0.cpu).toEqual({ userMs: 3.1, systemMs: 1.2 });
    expect(p0.memory).toEqual({ cumulativeMaxRssKb: 42000, note: 'rusage-monotonic' });
    expect(p0.logical).toEqual({
      bytes: 1024,
      hashedBytes: 512,
      attribution: 'hash-input-separate'
    });

    expect(p0.syscall.status).toBe('COMPLETE');
    expect(p0.syscall.sourceReadsBytes).toBe(4096);
    expect(p0.syscall.metadataCalls.lockingCalls).toBe(2);
    expect(p0.syscall.metadataCalls.syncCalls).toBe(1);

    expect(t0.engineTrace).toHaveLength(2);
    expect(t0.engineTrace[0].engine).toBe('borg');
    expect(t0.engineTrace[0].operation).toBe('backup');
    expect(t0.engineTrace[0].time.elapsed_s).toBe(0.45);
    expect(t0.engineTrace[0].syscall.source_reads_bytes).toBe(4096);

    expect(receipt.nativePublications[0].verificationStatus).toBe('PASS');
    expect(receipt.nativePublications[0].nativePointEvidence).toHaveLength(2);

    expect(receipt.observedCalibration).toEqual({
      measuredBytes: 42,
      status: 'COMPLETE',
      calibrated: true
    });
  });

  test('UNIT_NOT_QUALIFICATION: reused trial group separation, 6/11 source counts, sync 1 each group 2, unassigned 18 group ONLY', () => {
    const { trial1, trial2 } = makeMockReusedPair();
    const nativeSummary = makeMockNativeSummary();

    const receipt = buildQualificationReceipt({
      baseCommit: VALID_BASE_COMMIT,
      harnessDigest: VALID_HARNESS_DIGEST,
      capturedAt: VALID_CAPTURED_AT,
      nativeSummary,
      trials: [trial1, trial2]
    });

    expect(receipt.trials).toHaveLength(2);
    const t0 = receipt.trials[0];
    const t1 = receipt.trials[1];

    expect(t0.groupId).toBe('group-reused-128');
    expect(t0.groupEvidenceRef).toBe('group-reused-128');
    expect(t1.groupId).toBe('group-reused-128');
    expect(t1.groupEvidenceRef).toBe('group-reused-128');

    expect(t0.rootTotals.roles.source.readCalls).toBe(6);
    expect(t1.rootTotals.roles.source.readCalls).toBe(11);
    expect(t0.rootTotals.syncCalls).toBe(1);
    expect(t1.rootTotals.syncCalls).toBe(1);

    expect(t0.unassignedIo).toBeNull();
    expect(t1.unassignedIo).toBeNull();

    expect(t0.childGnuTime.envelopeScope).toBe('shared-group-referenced-non-additive');
    expect(t0.childGnuTime.groupId).toBe('group-reused-128');

    expect(receipt.sharedGroups).toHaveLength(1);
    const group0 = receipt.sharedGroups[0];
    expect(group0.groupId).toBe('group-reused-128');
    expect(group0.scope).toBe('Whole reused-process group; non-additive with referenced trial marker windows');
    expect(group0.rootNodeOverall.syncCalls).toBe(2);
    expect(group0.unassignedIo.roles.source.readCalls).toBe(18);
    expect(group0.childGnuTime.envelopeScope).toBe('group-non-additive');
    expect(group0.childGnuTime.elapsed_s).toBe(1.25);
  });

  test('UNIT_NOT_QUALIFICATION: contradictory different group payload with same ID is rejected', () => {
    const { trial1, trial2 } = makeMockReusedPair();
    const nativeSummary = makeMockNativeSummary();

    const conflictingTrial2 = {
      ...trial2,
      result: {
        ...trial2.result,
        sharedGroupEvidence: {
          ...trial2.result.sharedGroupEvidence,
          unassignedIo: {
            status: 'COMPLETE',
            roles: {
              source: { readBytes: 99999, writeBytes: 0, readCalls: 99, writeCalls: 0, metadataCalls: 0 }
            }
          }
        }
      }
    };

    expect(() => {
      buildQualificationReceipt({
        baseCommit: VALID_BASE_COMMIT,
        harnessDigest: VALID_HARNESS_DIGEST,
        capturedAt: VALID_CAPTURED_AT,
        nativeSummary,
        trials: [trial1, conflictingTrial2]
      });
    }).toThrow(/Contradictory different sharedGroupEvidence payload detected for groupId: group-reused-128/);
  });

  test('UNIT_NOT_QUALIFICATION: reused trial groupId mismatch or conflict is rejected', () => {
    const { trial1 } = makeMockReusedPair();
    const nativeSummary = makeMockNativeSummary();

    const mismatchedTrial = {
      ...trial1,
      result: {
        ...trial1.result,
        groupId: 'group-A',
        sharedGroupEvidence: {
          ...trial1.result.sharedGroupEvidence,
          groupId: 'group-B'
        }
      }
    };

    expect(() => {
      buildQualificationReceipt({
        baseCommit: VALID_BASE_COMMIT,
        harnessDigest: VALID_HARNESS_DIGEST,
        capturedAt: VALID_CAPTURED_AT,
        nativeSummary,
        trials: [mismatchedTrial]
      });
    }).toThrow(/Conflict rejected/);

    expect(deriveRootTraceComplete([mismatchedTrial])).toBe(false);
  });

  test('UNIT_NOT_QUALIFICATION: reused trial without groupId or sharedGroupEvidence is rejected', () => {
    const nativeSummary = makeMockNativeSummary();
    const trialNoGroup = {
      scale: 128,
      condition: 'reused-process',
      repeat: 0,
      workload: 'fixed-change',
      result: {
        workflowSuccess: true,
        measurementStatus: 'COMPLETE',
        rootNodeOverall: { status: 'COMPLETE' },
        phases: [{ phase: 'test', syscall: { status: 'COMPLETE' } }]
      }
    };

    expect(() => {
      buildQualificationReceipt({
        baseCommit: VALID_BASE_COMMIT,
        harnessDigest: VALID_HARNESS_DIGEST,
        capturedAt: VALID_CAPTURED_AT,
        nativeSummary,
        trials: [trialNoGroup]
      });
    }).toThrow(/Reused-process trial requires non-empty canonical groupId/);

    expect(deriveRootTraceComplete([trialNoGroup])).toBe(false);
  });

  test('UNIT_NOT_QUALIFICATION: empty refusal {} produces UNKNOWN status and no ENFORCED disposition', () => {
    const summaryEmptyRefusal = makeMockNativeSummary();
    summaryEmptyRefusal.actualCoordinatorRefusal = {};
    summaryEmptyRefusal.scaleEvidence[0].workflows.negativeCuts.actualCoordinatorRefusal = {};
    summaryEmptyRefusal.scaleEvidence[0].disposition.negativeBlockedCut = 'ENFORCED';

    const trial = makeMockTrialCurrentShape();
    const receipt = buildQualificationReceipt({
      baseCommit: VALID_BASE_COMMIT,
      harnessDigest: VALID_HARNESS_DIGEST,
      capturedAt: VALID_CAPTURED_AT,
      nativeSummary: summaryEmptyRefusal,
      trials: [trial]
    });

    const refusal = receipt.nativeSummary.actualCoordinatorRefusal;
    expect(refusal.status).toBe('UNKNOWN');
    expect(refusal.refused).toEqual([]);
    expect(refusal.downstreamCalls).toBeNull();
    expect(refusal.sealCreated).toBeNull();
    expect(refusal.publicationCreated).toBeNull();

    expect(receipt.nativeSummary.scaleEvidence[0].disposition.negativeBlockedCut).toBe('UNKNOWN');
    expect(receipt.nativeSummary.disposition.negativeBlockedCut).toBe('UNKNOWN');
  });

  test('UNIT_NOT_QUALIFICATION: top disposition derives all scales and requires explicit refusal proof for ENFORCED', () => {
    const multiScaleSummary = makeMockNativeSummary();
    multiScaleSummary.scaleEvidence.push({
      scale: 128,
      success: true,
      workflows: {
        negativeCuts: {
          status: 'FAIL',
          actualCoordinatorRefusal: {
            status: 'FAIL',
            refused: [],
            downstreamCalls: 1,
            sealCreated: true,
            publicationCreated: false
          }
        }
      },
      disposition: {
        rootA: 'BLOCKED',
        positiveAdmittedCut: 'UNMET/HELD',
        negativeBlockedCut: 'ENFORCED'
      }
    });

    const trial = makeMockTrialCurrentShape();
    const receipt = buildQualificationReceipt({
      baseCommit: VALID_BASE_COMMIT,
      harnessDigest: VALID_HARNESS_DIGEST,
      capturedAt: VALID_CAPTURED_AT,
      nativeSummary: multiScaleSummary,
      trials: [trial]
    });

    expect(receipt.nativeSummary.scaleEvidence[0].disposition.negativeBlockedCut).toBe('ENFORCED');
    expect(receipt.nativeSummary.scaleEvidence[1].disposition.negativeBlockedCut).toBe('UNKNOWN');
    expect(receipt.nativeSummary.disposition.negativeBlockedCut).toBe('UNKNOWN');
  });

  test('UNIT_NOT_QUALIFICATION: incomplete or EMPTY none rootTraceComplete false', () => {
    const nativeSummary = makeMockNativeSummary();

    const receiptEmpty = buildQualificationReceipt({
      baseCommit: VALID_BASE_COMMIT,
      harnessDigest: VALID_HARNESS_DIGEST,
      capturedAt: VALID_CAPTURED_AT,
      nativeSummary,
      trials: []
    });
    expect(receiptEmpty.metadata.topClaim.rootTraceComplete).toBe(false);
    expect(deriveRootTraceComplete([])).toBe(false);

    const trialIncomplete = makeMockTrialCurrentShape({
      workflowSuccess: false,
      measurementStatus: 'INCOMPLETE'
    });
    const receiptIncomplete = buildQualificationReceipt({
      baseCommit: VALID_BASE_COMMIT,
      harnessDigest: VALID_HARNESS_DIGEST,
      capturedAt: VALID_CAPTURED_AT,
      nativeSummary,
      trials: [trialIncomplete]
    });
    expect(receiptIncomplete.metadata.topClaim.rootTraceComplete).toBe(false);
    expect(deriveRootTraceComplete([trialIncomplete])).toBe(false);
  });

  test('UNIT_NOT_QUALIFICATION: unknown role missing returns null, not 0', () => {
    const nativeSummary = makeMockNativeSummary();
    const trialMissingRole = makeMockTrialCurrentShape({ omitMetadataRole: true });

    const receipt = buildQualificationReceipt({
      baseCommit: VALID_BASE_COMMIT,
      harnessDigest: VALID_HARNESS_DIGEST,
      capturedAt: VALID_CAPTURED_AT,
      nativeSummary,
      trials: [trialMissingRole]
    });

    const roles = receipt.trials[0].phases[0].syscall.roles;
    expect(roles).toBeDefined();
    expect(roles.metadata).toBeNull();
    expect(roles.source).not.toBeNull();
  });

  test('UNIT_NOT_QUALIFICATION: observed 0 stays 0 via ?? not ||', () => {
    const nativeSummary = makeMockNativeSummary();
    const trialWithZero = makeMockTrialCurrentShape({ observedZero: true });

    const receipt = buildQualificationReceipt({
      baseCommit: VALID_BASE_COMMIT,
      harnessDigest: VALID_HARNESS_DIGEST,
      capturedAt: VALID_CAPTURED_AT,
      nativeSummary,
      trials: [trialWithZero]
    });

    const sourceRole = receipt.trials[0].phases[0].syscall.roles.source;
    expect(sourceRole.writeBytes).toBe(0);
    expect(sourceRole.writeCalls).toBe(0);
  });

  test('UNIT_NOT_QUALIFICATION: missing model matrix is rejected, does not invent 47/34/7/6', () => {
    const trial = makeMockTrialCurrentShape();
    const summaryOmitMatrix = makeMockNativeSummary({ omitMatrix: true });

    expect(() => {
      buildQualificationReceipt({
        baseCommit: VALID_BASE_COMMIT,
        harnessDigest: VALID_HARNESS_DIGEST,
        capturedAt: VALID_CAPTURED_AT,
        nativeSummary: summaryOmitMatrix,
        trials: [trial]
      });
    }).toThrow(/nativeSummary\.supportedModelMatrix is required/);
  });

  test('UNIT_NOT_QUALIFICATION: actualCoordinatorRefusal is preserved in allowlist', () => {
    const nativeSummary = makeMockNativeSummary({ withRefusal: true });
    const trial = makeMockTrialCurrentShape();

    const receipt = buildQualificationReceipt({
      baseCommit: VALID_BASE_COMMIT,
      harnessDigest: VALID_HARNESS_DIGEST,
      capturedAt: VALID_CAPTURED_AT,
      nativeSummary,
      trials: [trial]
    });

    expect(receipt.nativeSummary.actualCoordinatorRefusal).toEqual({
      status: 'PASS',
      refused: ['root-A-pristine', 'borrowed-recorder', 'forged-context'],
      downstreamCalls: 0,
      sealCreated: false,
      publicationCreated: false,
      positiveNativeAdmission: 'UNMET/HELD'
    });
  });

  test('UNIT_NOT_QUALIFICATION: a scale cannot borrow a top-level passing refusal', () => {
    const nativeSummary = makeMockNativeSummary({ withRefusal: true });
    const refusal = nativeSummary.actualCoordinatorRefusal;
    nativeSummary.scaleEvidence = [
      { scale: 128, disposition: { negativeBlockedCut: 'ENFORCED' },
        workflows: { negativeCuts: { actualCoordinatorRefusal: refusal } } },
      { scale: 2048, disposition: { negativeBlockedCut: 'ENFORCED' }, workflows: {} }
    ];
    const receipt = buildQualificationReceipt({
      baseCommit: VALID_BASE_COMMIT, harnessDigest: VALID_HARNESS_DIGEST,
      capturedAt: VALID_CAPTURED_AT, nativeSummary, trials: []
    });
    expect(receipt.nativeSummary.scaleEvidence.map(item => item.disposition.negativeBlockedCut))
      .toEqual(['ENFORCED', 'UNKNOWN']);
    expect(receipt.nativeSummary.disposition.negativeBlockedCut).toBe('UNKNOWN');
  });

  test('UNIT_NOT_QUALIFICATION: strips malicious private fields, preserves literal UNMET/HELD', () => {
    const maliciousTrial = {
      scale: 128,
      condition: 'fresh-process',
      repeat: 0,
      workload: 'fixed-change',
      dotEnv: 'DATABASE_URL=postgres://user:pass@localhost/db',
      secretKey: 'SECRET_CANARY_VALUE_999',
      result: {
        workflowSuccess: true,
        measurementStatus: 'COMPLETE',
        childGnuTime: { elapsed_s: 0.1, user_cpu_s: 0.05, sys_cpu_s: 0.02, max_rss_kb: 30000 },
        phases: [
          {
            phase: 'writer-native',
            occurrenceIndex: 0,
            durationMs: 3.0,
            cpu: { userMs: 2.0, systemMs: 1.0 },
            memory: { cumulativeMaxRssKb: 30000 },
            logical: { bytes: 256, hashedBytes: 128 },
            syscall: {
              status: 'COMPLETE',
              sourceReadsBytes: 1024,
              roles: {
                source: { readBytes: 1024, writeBytes: 0, readCalls: 1, writeCalls: 0, metadataCalls: 0 }
              }
            }
          }
        ],
        workerOutput: {
          fixtureDetails: {
            dbPath: '/home/keeper/private/authority.db',
            roots: { N: '/tmp/notes', T: '/tmp/media', R: '/tmp/profiles' },
            secretCanary: 'GAIA_SYNTHETIC_CANARY'
          }
        }
      }
    };

    const nativeSummary = makeMockNativeSummary();
    const receipt = buildQualificationReceipt({
      baseCommit: VALID_BASE_COMMIT,
      harnessDigest: VALID_HARNESS_DIGEST,
      capturedAt: VALID_CAPTURED_AT,
      nativeSummary,
      trials: [maliciousTrial]
    });

    const receiptJson = JSON.stringify(receipt);

    expect(receipt.nativeSummary.disposition.positiveAdmittedCut).toBe('UNMET/HELD');
    expect(receiptJson).toContain('"positiveAdmittedCut":"UNMET/HELD"');

    expect(receiptJson).not.toContain('/home/');
    expect(receiptJson).not.toContain('/tmp/');
    expect(receiptJson).not.toContain('SECRET_CANARY');
    expect(receiptJson).not.toContain('GAIA_SYNTHETIC');
    expect(receiptJson).not.toContain('DATABASE_URL');
  });

  test('UNIT_NOT_QUALIFICATION: input immutability verified under deepFreeze', () => {
    const trial = deepFreeze(makeMockTrialCurrentShape());
    const nativeSummary = deepFreeze(makeMockNativeSummary());

    expect(() => {
      buildQualificationReceipt({
        baseCommit: VALID_BASE_COMMIT,
        harnessDigest: VALID_HARNESS_DIGEST,
        capturedAt: VALID_CAPTURED_AT,
        nativeSummary,
        trials: [trial]
      });
    }).not.toThrow();

    expect(trial.scale).toBe(128);
    expect(nativeSummary.supportedModelMatrix.total).toBe(47);
  });
});
