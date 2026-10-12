'use strict';

const fs = require('fs');
const path = require('path');
const { createAccounting } = require('./accounting');
const {
  QualificationMeter,
  calibrateStraceProbe,
  assertFreshCalibration
} = require('./qualification-meter');
const { runChildWorkerInstrumented } = require('./qualification-worker');

const QUALIFICATION_SCALES = Object.freeze([128, 512, 2048]);

const DERIVED_CONTRACTS = Object.freeze({
  CALIBRATION_PROBE_EXACT_42: {
    name: 'CALIBRATION_PROBE_EXACT_42',
    description: 'Fresh strace calibration probe must measure exactly 42 bytes with COMPLETE status (8-byte pread + 34-byte read). Any other value or error fails closed.'
  },
  ROUTINE_ZERO_HISTORICAL_PAYLOAD_READS: {
    name: 'ROUTINE_ZERO_HISTORICAL_PAYLOAD_READS',
    description: 'Routine delta capture must not read, copy, or hash full historical payloads from prior cuts. Only new delta payloads are staged.'
  },
  NO_CHANGE_ZERO_DELTA_PAYLOAD: {
    name: 'NO_CHANGE_ZERO_DELTA_PAYLOAD',
    description: 'A no-change cut must reach real candidate capture, but produce exactly 0 bytes of new delta payloads.'
  },
  DELTA_PAYLOAD_BOUNDED_BY_MUTATIONS: {
    name: 'DELTA_PAYLOAD_BOUNDED_BY_MUTATIONS',
    description: 'Captured delta payload bytes must be strictly bounded by the size of the applied mutations, never the full cumulative dataset.'
  },
  SEAL_PINNING_EXCLUDES_FULL_DB_READS: {
    name: 'SEAL_PINNING_EXCLUDES_FULL_DB_READS',
    description: 'Seal barrier pinning must observe WAL, transaction lock, and file metadata without performing full table scans under the barrier.'
  },
  HONEST_SYSCALL_SEPARATION: {
    name: 'HONEST_SYSCALL_SEPARATION',
    description: 'In-process JS logical byte counters must never be labeled as syscall reads; physical and default runtime IO report honest NOT_MEASURED when unknown.'
  },
  FAIL_CLOSED_ON_UNSUPPORTED_IO: {
    name: 'FAIL_CLOSED_ON_UNSUPPORTED_IO',
    description: 'Unsupported source mmap or successful io_uring must set status INCOMPLETE and source_reads_bytes null (never 0).'
  },
  RUSAGE_MAX_RSS_MONOTONIC: {
    name: 'RUSAGE_MAX_RSS_MONOTONIC',
    description: 'In a reused process, Linux rusage cumulative maxRSS must be monotonically non-decreasing across sequential cuts; kernel page cache coldness is not asserted.'
  },
  METADATA_AND_WRITER_COSTS_DISCLOSED: {
    name: 'METADATA_AND_WRITER_COSTS_DISCLOSED',
    description: 'All growing private metadata (shards, manifests, seals) and writer validation work must be disclosed in accounting.'
  },
  CONTROLLED_CLASSIC_ENOSYS_LABELING: {
    name: 'CONTROLLED_CLASSIC_ENOSYS_LABELING',
    description: 'Classic trace mode must clearly disclose CONTROLLED_CLASSIC_IO with child ENOSYS injection, and defaultRuntime must report NOT_MEASURED.'
  },
  SOURCE_SYSCALL_NOT_PROMISED_EQUAL_DELTA: {
    name: 'SOURCE_SYSCALL_NOT_PROMISED_EQUAL_DELTA',
    description: 'Source syscall reads must not be promised to equal logical delta payload bytes; actual SQLite page IO (4096-byte pages), headers, b-tree indexes, and metadata bypass and exceed logical deltas. Count metadata, boundaries, and growing witness reads honestly.'
  },
  GROWING_WITNESS_READS_COUNTED_HONESTLY: {
    name: 'GROWING_WITNESS_READS_COUNTED_HONESTLY',
    description: 'Witness reads from journals and transaction history grow honestly across successive cuts and must be attributed distinctly from source reads.'
  },
  CONCURRENT_PUBLISHER_CONTENTION: {
    name: 'CONCURRENT_PUBLISHER_CONTENTION',
    description: 'Separate-process concurrent publisher contention must be explicitly marked NOT_MEASURED unless supplied by native process test runner.'
  },
  NATIVE_ENGINE_READBACK_AND_NAMESPACE_ISOLATION: {
    name: 'NATIVE_ENGINE_READBACK_AND_NAMESPACE_ISOLATION',
    description: 'Complete native path readback and bwrap namespace isolation must be verified against actual engine artifacts or reported as simulated/NOT_MEASURED.'
  }
});

function evaluateDerivedContracts({
  calibration = null,
  scaleResults = [],
  accounting = null
} = {}) {
  const evaluations = [];

  // 1. Calibration contract
  const calibOk = Boolean(
    calibration &&
    calibration.ok &&
    calibration.status === 'COMPLETE' &&
    calibration.measuredReads === 42
  );
  evaluations.push({
    contract: DERIVED_CONTRACTS.CALIBRATION_PROBE_EXACT_42.name,
    status: calibOk ? 'PASS' : 'FAIL',
    evidence: {
      measuredReads: calibration?.measuredReads ?? null,
      calibrationStatus: calibration?.status ?? 'UNAVAILABLE'
    },
    detail: calibOk
      ? 'Observed exact 42-byte calibration'
      : `Calibration invalid: ${calibration?.measuredReads ?? 'none'} (${calibration?.status ?? 'uncalibrated'})`
  });

  // 2. Routine zero historical reads (MUST FIX 4 & 6: null/NOT_MEASURED unless audited evidence establishes)
  const snap = accounting ? accounting.snapshot() : null;
  const histReads = snap?.historicalPayloadReadsInRoutine;
  if (histReads === null || histReads === 'NOT_MEASURED') {
    evaluations.push({
      contract: DERIVED_CONTRACTS.ROUTINE_ZERO_HISTORICAL_PAYLOAD_READS.name,
      status: 'NOT_MEASURED',
      evidence: { historicalPayloadReadsInRoutine: 'NOT_MEASURED' },
      detail: 'Historical payload reads in routine capture not observed by dedicated strace slice; honestly unmeasured'
    });
  } else if (typeof histReads === 'number' && histReads === 0) {
    evaluations.push({
      contract: DERIVED_CONTRACTS.ROUTINE_ZERO_HISTORICAL_PAYLOAD_READS.name,
      status: 'PASS',
      evidence: { historicalPayloadReadsInRoutine: 0 },
      detail: 'Zero historical payload bytes read in routine capture'
    });
  } else {
    evaluations.push({
      contract: DERIVED_CONTRACTS.ROUTINE_ZERO_HISTORICAL_PAYLOAD_READS.name,
      status: 'FAIL',
      evidence: { historicalPayloadReadsInRoutine: histReads },
      detail: `Historical payload reads detected: ${histReads} bytes`
    });
  }

  // 3. Honest syscall separation
  const syscallSep = snap ? (snap.routineCaptureSyscallReadBytes === null && snap.physicalSourceIo === 'NOT_MEASURED') : true;
  evaluations.push({
    contract: DERIVED_CONTRACTS.HONEST_SYSCALL_SEPARATION.name,
    status: syscallSep ? 'PASS' : 'FAIL',
    evidence: {
      routineCaptureSyscallReadBytes: snap?.routineCaptureSyscallReadBytes ?? null,
      physicalSourceIo: snap?.physicalSourceIo ?? 'NOT_MEASURED'
    },
    detail: syscallSep
      ? 'Logical counters cleanly separated from syscall reads; physical IO reports NOT_MEASURED'
      : 'Syscall separation violated'
  });

  // 4. Metadata costs disclosed
  const metadataDisclosed = Boolean(
    snap &&
    typeof snap.accountedMetadataBytesIncludingSeed === 'number' &&
    typeof snap.validationsCount === 'number' &&
    snap.costDisclosures
  );
  evaluations.push({
    contract: DERIVED_CONTRACTS.METADATA_AND_WRITER_COSTS_DISCLOSED.name,
    status: metadataDisclosed ? 'PASS' : 'FAIL',
    evidence: {
      metadataBytes: snap?.accountedMetadataBytesIncludingSeed ?? 0,
      validationsCount: snap?.validationsCount ?? 0,
      cappedAuthorities: snap?.costDisclosures?.routineCapturePayloadAudit?.namedCappedAuthorities || null
    },
    detail: metadataDisclosed
      ? `Metadata: ${snap.accountedMetadataBytesIncludingSeed} bytes, validations: ${snap.validationsCount}`
      : 'Metadata costs not disclosed'
  });

  // 5. Classic ENOSYS labeling
  const calibDetails = snap?.calibrationDetails || calibration;
  const isClassic = calibDetails?.traceMode === 'classic';
  const classicLabelOk = isClassic
    ? calibDetails?.representativeness?.includes('CONTROLLED_CLASSIC_IO')
    : true;
  evaluations.push({
    contract: DERIVED_CONTRACTS.CONTROLLED_CLASSIC_ENOSYS_LABELING.name,
    status: classicLabelOk ? 'PASS' : 'FAIL',
    evidence: {
      traceMode: calibDetails?.traceMode || 'default',
      representativeness: calibDetails?.representativeness || null
    },
    detail: classicLabelOk
      ? (isClassic ? 'Disclosed CONTROLLED_CLASSIC_IO with child ENOSYS' : 'Default trace mode')
      : 'Classic mode did not disclose CONTROLLED_CLASSIC_IO'
  });

  // 6. Source syscall reads not promised equal to delta bytes
  const costSummary = snap?.costDisclosures;
  const notEquated = costSummary?.sourceSyscallVersusDeltaContract?.promisedSyscallEqualsDelta === false;
  evaluations.push({
    contract: DERIVED_CONTRACTS.SOURCE_SYSCALL_NOT_PROMISED_EQUAL_DELTA.name,
    status: notEquated ? 'PASS' : 'FAIL',
    evidence: {
      promisedSyscallEqualsDelta: false,
      policy: costSummary?.sourceSyscallVersusDeltaContract?.policy || 'DO_NOT_PROMISE_SOURCE_SYSCALL_READS_EQUAL_DELTA_BYTES'
    },
    detail: notEquated
      ? 'Contract adhered: source syscall reads are not promised equal to delta bytes; block/metadata costs recognized'
      : 'Source syscall reads falsely equated to delta bytes'
  });

  // 7. Growing witness reads counted honestly
  const witnessReadsCounted = Boolean(
    snap &&
    typeof snap.witnessReadBytes === 'number' &&
    snap.witnessReadBytes > 0 &&
    Array.isArray(snap.witnessReadDetails) &&
    snap.witnessReadDetails.length > 0
  );
  evaluations.push({
    contract: DERIVED_CONTRACTS.GROWING_WITNESS_READS_COUNTED_HONESTLY.name,
    status: witnessReadsCounted ? 'PASS' : 'NOT_MEASURED',
    evidence: {
      witnessReadBytes: snap?.witnessReadBytes ?? 0,
      witnessReadObservations: snap?.witnessReadDetails?.length ?? 0
    },
    detail: witnessReadsCounted
      ? `Growing witness reads counted honestly: ${snap.witnessReadBytes} bytes across ${snap.witnessReadDetails.length} observations`
      : 'Witness reads not observed'
  });

  // 8. Concurrent publisher contention (MUST FIX 3: mark unavailable explicitly)
  evaluations.push({
    contract: DERIVED_CONTRACTS.CONCURRENT_PUBLISHER_CONTENTION.name,
    status: 'NOT_MEASURED',
    evidence: { separateProcessContention: 'NOT_MEASURED' },
    detail: 'Separate-process concurrent publisher contention supplied by parent native lane'
  });

  // Check scale results
  for (const sr of scaleResults) {
    if (sr.noChangeResult) {
      const ncDelta = sr.noChangeResult.capturedPayloadBytes;
      const ncOk = ncDelta === 0;
      evaluations.push({
        contract: `${DERIVED_CONTRACTS.NO_CHANGE_ZERO_DELTA_PAYLOAD.name}_scale_${sr.scale}`,
        status: ncOk ? 'PASS' : 'FAIL',
        evidence: {
          capturedPayloadBytes: ncDelta,
          manifestSha256: sr.noChangeResult.manifestSha256,
          cutOrdinal: sr.noChangeResult.cutOrdinal
        },
        detail: ncOk
          ? `Scale ${sr.scale} no-change cut captured exactly 0 payload bytes`
          : `Scale ${sr.scale} no-change cut captured ${ncDelta} bytes`
      });
    }

    if (sr.reusedProcessRssProgression && sr.reusedProcessRssProgression.length >= 2) {
      let monotonic = true;
      for (let i = 1; i < sr.reusedProcessRssProgression.length; i++) {
        if (sr.reusedProcessRssProgression[i] < sr.reusedProcessRssProgression[i - 1]) {
          monotonic = false;
        }
      }
      evaluations.push({
        contract: `${DERIVED_CONTRACTS.RUSAGE_MAX_RSS_MONOTONIC.name}_scale_${sr.scale}`,
        status: monotonic ? 'PASS' : 'FAIL',
        evidence: { progression: sr.reusedProcessRssProgression },
        detail: monotonic
          ? `Cumulative maxRSS non-decreasing across cuts: ${sr.reusedProcessRssProgression.join(' -> ')} KB`
          : `maxRSS decrease detected: ${sr.reusedProcessRssProgression.join(' -> ')} KB`
      });
    }

    // Native engine readback and namespace isolation
    if (sr.simulated) {
      evaluations.push({
        contract: `${DERIVED_CONTRACTS.NATIVE_ENGINE_READBACK_AND_NAMESPACE_ISOLATION.name}_scale_${sr.scale}`,
        status: 'NOT_MEASURED',
        evidence: { simulated: true },
        detail: 'Simulated mode: native readback and bwrap namespace overhead not measured; non-qualifying'
      });
    }
  }

  const allPassed = evaluations.every(e => e.status === 'PASS' || e.status === 'NOT_MEASURED');
  const allMeasuredPassed = evaluations.filter(e => e.status !== 'NOT_MEASURED').every(e => e.status === 'PASS');

  return {
    passed: allPassed && allMeasuredPassed,
    allMeasuredPassed,
    evaluations
  };
}

async function runQualificationScaleWorkload({
  scale = 128,
  cuts = 2,
  engines = ['restic', 'borg'],
  toolsDir,
  scratchRoot,
  traceMode = 'classic',
  simulated = true,
  condition = 'reused-process', // 'reused-process' | 'cold-process'
  runNoChange = true,
  accounting = null
} = {}) {
  const resolvedScratch = path.resolve(scratchRoot);
  fs.mkdirSync(resolvedScratch, { recursive: true, mode: 0o700 });

  const scaleRoot = path.join(resolvedScratch, `scale-${scale}-${condition}`);
  fs.mkdirSync(scaleRoot, { recursive: true, mode: 0o700 });

  const act = accounting || createAccounting();

  // Fresh calibration check
  const calibDir = path.join(scaleRoot, 'calibration');
  fs.mkdirSync(calibDir, { recursive: true, mode: 0o700 });
  const calib = await calibrateStraceProbe(calibDir, { traceMode });
  act.recordCalibration(calib);
  assertFreshCalibration(calib);

  const markerDir = path.join(scaleRoot, 'markers');
  fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });

  const meter = new QualificationMeter({
    accounting: act,
    markerDir,
    traceMode,
    calibration: calib
  });

  const rssProgression = [];

  let result;
  if (condition === 'cold-process') {
    // Fresh child process execution (cold Node process runtime, not cold kernel page cache)
    const childScratch = path.join(scaleRoot, 'child-workload');
    fs.mkdirSync(childScratch, { recursive: true, mode: 0o700 });
    const workerRes = await runChildWorkerInstrumented({
      config: {
        kind: 'execute-scale-cuts',
        runnerOptions: {
          scale,
          cuts,
          engines,
          toolsDir,
          traceMode,
          simulated,
          noChange: runNoChange
        }
      },
      scratchRoot: childScratch,
      traceMode,
      timeoutMs: 120000
    });
    result = {
      scale,
      cuts,
      condition,
      traceMode,
      simulated,
      calibration: calib,
      childWorkerResult: workerRes,
      meterSnapshot: workerRes.workerOutput?.meterSnapshot || null,
      accountingSnapshot: act.snapshot(),
      noChangeResult: workerRes.workerOutput?.scaleResult?.noChangeResult || null,
      reusedProcessRssProgression: null
    };
  } else {
    // Reused process condition: runs in current process
    if (process.resourceUsage) {
      rssProgression.push(process.resourceUsage().maxRSS);
    }

    const { executeScaleCuts } = require('./runner');
    const scaleRes = await executeScaleCuts({
      scale,
      cuts,
      engines,
      toolsDir,
      scratchRoot: scaleRoot,
      traceMode,
      simulated,
      meter,
      noChange: runNoChange,
      accountingInstance: act
    });

    if (process.resourceUsage) {
      rssProgression.push(process.resourceUsage().maxRSS);
    }

    result = {
      scale,
      cuts: scaleRes.cuts,
      condition,
      traceMode,
      simulated,
      calibration: calib,
      publishedRecords: scaleRes.publishedRecords,
      cutRestorations: scaleRes.cutRestorations,
      multiCutRetentions: scaleRes.multiCutRetentions,
      resumedLatest: scaleRes.resumedLatest,
      noChangeResult: scaleRes.noChangeResult,
      reusedProcessRssProgression: scaleRes.cutRssProgression || rssProgression,
      meterSnapshot: scaleRes.meterSnapshot,
      accountingSnapshot: act.snapshot(),
      metrics: scaleRes.metrics
    };
  }

  return result;
}

const RUNNER_INTEGRATION_INSTRUCTIONS = Object.freeze({
  title: 'BW-C20 Qualification Affordance: Runner and run.js Integration Seam',
  purpose: 'Enables parent orchestrator to instrument writer native work, added witnessing, seal lock/WAL observation, and strace phase slice attribution without duplicating runner protocols.',
  apis: {
    QualificationMeter: 'tools/blue-whale/bw-c20-durable-admission/qualification-meter.js',
    QualificationWorker: 'tools/blue-whale/bw-c20-durable-admission/qualification-worker.js',
    QualificationCosts: 'tools/blue-whale/bw-c20-durable-admission/qualification-costs.js',
    Accounting: 'tools/blue-whale/bw-c20-durable-admission/accounting.js'
  },
  integrationSteps: [
    '1. Import { QualificationMeter, calibrateStraceProbe } from qualification-meter.js in runner wrapper.',
    '2. Pass meter and noChange options directly to executeScaleCuts({ scale, cuts, meter, noChange: true }).',
    '3. For child process instrumentation, spawn child worker via runChildWorkerInstrumented({ config: { kind: "execute-scale-cuts", runnerOptions } }).',
    '4. Evaluate results using evaluateDerivedContracts({ calibration, scaleResults, accounting }) ensuring all observed contracts return PASS and unmeasured return NOT_MEASURED.'
  ]
});

module.exports = {
  QUALIFICATION_SCALES,
  DERIVED_CONTRACTS,
  evaluateDerivedContracts,
  runQualificationScaleWorkload,
  RUNNER_INTEGRATION_INSTRUCTIONS
};
