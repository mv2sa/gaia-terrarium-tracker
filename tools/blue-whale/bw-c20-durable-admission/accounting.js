'use strict';

class IntegrationAccounting {
  constructor() {
    this.routineCaptureBytes = 0;
    this.seedCaptureBytes = 0;
    this.deltaCaptureBytes = 0;
    this.routineMetadataBytes = 0;
    this.routineWriterWork = 0;
    this.routineSourceReadBytes = 0;
    this.oracleScrubBytes = 0;
    this.readbackBytes = 0;
    this.namespaceSetupMs = 0;
    this.namespaceExecutionMs = 0;
    this.calibrationBytes = null;
    this.calibrationDetails = null;
    this.validationsCount = 0;
    this.writerWorkDetails = [];
    this.oracleScrubDetails = [];
    this.engineTraceResults = [];
    this.physicalSourceIo = 'NOT_MEASURED';
    this.defaultNodeIo = 'NOT_MEASURED';

    // Qualification phase and cost extensions
    this.phases = new Map();
    this.phaseOrder = [];
    this.phaseOccurrences = [];
    this.witnessReadBytes = 0;
    this.witnessReadDetails = [];
    this.filterHashEncodeBytes = 0;
    this.stagingIoBytes = 0;
    this.historicalPayloadReadsInRoutine = null;
    this.growingMetadataBreakdown = {
      transactionsShards: 0,
      fileShards: 0,
      manifests: 0,
      seals: 0,
      publications: 0
    };
  }

  recordCaptureBytes(bytes, phase = 'delta') {
    if (typeof bytes === 'number' && bytes > 0) {
      this.routineCaptureBytes += bytes;
      if (phase === 'seed') this.seedCaptureBytes += bytes;
      else this.deltaCaptureBytes += bytes;
    }
  }

  recordMetadataBytes(bytes, category = null) {
    if (typeof bytes === 'number' && bytes > 0) {
      this.routineMetadataBytes += bytes;
      if (category && this.growingMetadataBreakdown[category] !== undefined) {
        this.growingMetadataBreakdown[category] += bytes;
      }
    }
  }

  recordWriterWork(bytes, description = '') {
    if (typeof bytes === 'number' && bytes > 0) {
      this.routineWriterWork += bytes;
      this.writerWorkDetails.push({ bytes, description });
    }
  }

  recordSourceReadBytes(bytes) {
    if (typeof bytes === 'number' && bytes > 0) {
      this.routineSourceReadBytes += bytes;
    }
  }

  recordWitnessReadBytes(bytes, description = '') {
    if (typeof bytes === 'number' && bytes > 0) {
      this.witnessReadBytes += bytes;
      this.witnessReadDetails.push({ bytes, description });
    }
  }

  recordFilterHashEncodeBytes(bytes) {
    if (typeof bytes === 'number' && bytes > 0) {
      this.filterHashEncodeBytes += bytes;
    }
  }

  recordStagingIoBytes(bytes) {
    if (typeof bytes === 'number' && bytes > 0) {
      this.stagingIoBytes += bytes;
    }
  }

  recordHistoricalPayloadRead(bytes, file = '') {
    if (typeof bytes === 'number' && bytes > 0) {
      this.historicalPayloadReadsInRoutine += bytes;
    }
  }

  recordOracleScrubBytes(bytes, description = '') {
    if (typeof bytes === 'number' && bytes > 0) {
      this.oracleScrubBytes += bytes;
      this.oracleScrubDetails.push({ bytes, description });
    }
  }

  recordReadbackBytes(bytes) {
    if (typeof bytes === 'number' && bytes > 0) {
      this.readbackBytes += bytes;
    }
  }

  recordNamespaceMetrics({ setupMs = 0, executionMs = 0 } = {}) {
    if (typeof setupMs === 'number' && setupMs > 0) {
      this.namespaceSetupMs += setupMs;
    }
    if (typeof executionMs === 'number' && executionMs > 0) {
      this.namespaceExecutionMs += executionMs;
    }
  }

  recordCalibration(calibrationResult) {
    if (!calibrationResult || typeof calibrationResult !== 'object') {
      this.calibrationBytes = null;
      this.calibrationDetails = { status: 'UNAVAILABLE', error: 'No calibration result' };
      return;
    }

    this.calibrationDetails = {
      ok: Boolean(calibrationResult.ok),
      status: calibrationResult.status || (calibrationResult.ok ? 'COMPLETE' : 'FAILED'),
      measuredReads: calibrationResult.measuredReads ?? null,
      traceMode: calibrationResult.traceMode || 'default',
      representativeness: calibrationResult.representativeness || null,
      error: calibrationResult.error || null
    };

    if (calibrationResult.ok && calibrationResult.status === 'COMPLETE' && typeof calibrationResult.measuredReads === 'number') {
      this.calibrationBytes = calibrationResult.measuredReads;
    } else {
      this.calibrationBytes = null;
    }
  }

  recordEngineTrace(traceInfo) {
    if (traceInfo && typeof traceInfo === 'object') {
      this.engineTraceResults.push(traceInfo);
    }
  }

  recordValidation() {
    this.validationsCount++;
  }

  recordPhaseMetrics(phaseName, metrics) {
    if (!phaseName || typeof phaseName !== 'string') {
      throw new TypeError('phaseName must be a non-empty string');
    }
    if (!metrics || typeof metrics !== 'object') {
      throw new TypeError('metrics must be an object');
    }
    const occurrenceIndex = this.phaseOccurrences.filter(p => p.phase === phaseName).length;
    const record = {
      phase: phaseName,
      occurrenceIndex,
      occurrenceKey: `${phaseName}#${occurrenceIndex}`,
      recordedAt: new Date().toISOString(),
      ...metrics
    };
    this.phaseOccurrences.push(record);
    this.phases.set(record.occurrenceKey, record);
    this.phases.set(phaseName, record);
    if (!this.phaseOrder.includes(phaseName)) {
      this.phaseOrder.push(phaseName);
    }
  }

  getPhase(phaseName) {
    return this.phases.get(phaseName) || null;
  }

  getAllPhases() {
    return [...this.phaseOccurrences];
  }

  discloseCostSummary() {
    return {
      growingMetadataBytes: this.routineMetadataBytes,
      growingMetadataBreakdown: { ...this.growingMetadataBreakdown },
      writerValidationCosts: {
        validationsCount: this.validationsCount,
        writerWorkBytes: this.routineWriterWork,
        writerWorkDetailsCount: this.writerWorkDetails.length
      },
      routineCapturePayloadAudit: {
        historicalPayloadReadsInRoutine: this.historicalPayloadReadsInRoutine !== null
          ? this.historicalPayloadReadsInRoutine
          : 'NOT_MEASURED',
        policy: 'NO_FULL_HISTORICAL_PAYLOAD_READS_OR_COPIES_IN_ROUTINE_CAPTURE',
        namedCappedAuthorities: ['registry', 'enclosure_baseline', 'preferences_1mib', 'profile', 'config_256kib'],
        growingHistories: ['sensor_events', 'care', 'observations', 'continuity', 'media']
      },
      witnessWorkSeparation: {
        witnessReadBytes: this.witnessReadBytes,
        routineSourceReadBytes: this.routineSourceReadBytes,
        witnessVersusSourceSeparated: true,
        growingWitnessReadsCount: this.witnessReadDetails.length,
        writerWitnessCoupling: {
          status: 'NOT_SEPARATELY_MEASURED',
          note: 'SQLite authority DB shared pages physically couple authority and witness IO'
        }
      },
      syscallVsLogicalIntegrity: {
        physicalSourceIo: this.physicalSourceIo,
        defaultNodeIo: this.defaultNodeIo,
        routineCaptureSyscallReadBytes: null,
        routineCaptureSyscallAttribution: 'NOT_MEASURED: emitted logical bytes are not source syscall reads'
      },
      sourceSyscallVersusDeltaContract: {
        promisedSyscallEqualsDelta: false,
        policy: 'DO_NOT_PROMISE_SOURCE_SYSCALL_READS_EQUAL_DELTA_BYTES',
        explanation: 'Actual SQLite page IO (4096-byte pages), b-tree indexing, headers, and metadata bypass and exceed logical delta bytes; logical counters are not syscall reads.'
      }
    };
  }

  snapshot() {
    return {
      accountedCaptureOutputBytesIncludingSeed: this.routineCaptureBytes,
      seedCaptureOutputBytes: this.seedCaptureBytes,
      deltaCaptureOutputBytes: this.deltaCaptureBytes,
      accountedMetadataBytesIncludingSeed: this.routineMetadataBytes,
      accountedWriterWorkBytes: this.routineWriterWork,
      accountedLogicalReadBytesIncludingFullOracle: this.routineSourceReadBytes,
      oracleScrubBytes: this.oracleScrubBytes,
      readbackBytes: this.readbackBytes || null,
      namespaceSetupMs: this.namespaceSetupMs || null,
      routineCaptureSyscallReadBytes: null,
      routineCaptureSyscallAttribution: 'NOT_MEASURED: emitted logical bytes are not source syscall reads',
      wholeWorkflowAccounting: 'INCOMPLETE: named logical counters and measured native-engine phases only',
      namespaceExecutionMs: this.namespaceExecutionMs,
      calibrationBytes: this.calibrationBytes,
      calibrationDetails: this.calibrationDetails ? { ...this.calibrationDetails } : null,
      validationsCount: this.validationsCount,
      physicalSourceIo: this.physicalSourceIo,
      defaultNodeIo: this.defaultNodeIo,
      writerWorkDetails: [...this.writerWorkDetails],
      oracleScrubDetails: [...this.oracleScrubDetails],
      engineTraceCount: this.engineTraceResults.length,
      engineTraceMeasurements: this.engineTraceResults.map(({ engine, modality, snapshotTag, operation = 'backup', trace }) => ({
        engine, modality, snapshotTag, operation,
        time: trace?.timeMetrics || null,
        syscall: trace?.straceMetrics || null
      })),
      // Qualification affordance extensions
      witnessReadBytes: this.witnessReadBytes,
      witnessReadDetails: [...this.witnessReadDetails],
      filterHashEncodeBytes: this.filterHashEncodeBytes,
      stagingIoBytes: this.stagingIoBytes,
      historicalPayloadReadsInRoutine: this.historicalPayloadReadsInRoutine !== null
        ? this.historicalPayloadReadsInRoutine
        : 'NOT_MEASURED',
      phases: Object.fromEntries(this.phases),
      phaseOrder: [...this.phaseOrder],
      phaseOccurrences: [...this.phaseOccurrences],
      costDisclosures: this.discloseCostSummary()
    };
  }
}

function createAccounting() {
  return new IntegrationAccounting();
}

module.exports = {
  IntegrationAccounting,
  createAccounting,
  QualificationAccounting: IntegrationAccounting,
  createQualificationAccounting: createAccounting
};
