'use strict';

const fs = require('fs');
const path = require('path');
const { attributeTrace } = require('./qualification-trace');
const {
  parseStraceOutput,
  parseGnuTimeOutput,
  readProcIo,
  calibrateStraceProbe,
  runInstrumentedProcess,
  NodeExecutionMeter
} = require('../bw-c20-source-proof/meter');

const NAMED_PHASES = Object.freeze([
  'writer-native',
  'added-witnessing',
  'seal-pinning',
  'source-read',
  'witness-read',
  'filter-hash-encode',
  'staging-io',
  'growing-metadata',
  'transport-readback',
  'oracle-reconstruction-scrub',
  'namespace-input-copy'
]);

function getMarkerPath(markerDir, phaseName, eventType, index = null) {
  if (index !== null && index !== undefined) {
    return path.join(markerDir, `.marker-bnd-${index}-${phaseName}-${eventType}.marker`);
  }
  return path.join(markerDir, `.marker-phase-${phaseName}-${eventType}`);
}

function emitPhaseMarker(markerDir, phaseName, eventType, index = null) {
  if (!markerDir || typeof markerDir !== 'string') {
    throw new TypeError('markerDir string is required to emit phase marker');
  }
  if (!phaseName || typeof phaseName !== 'string') {
    throw new TypeError('phaseName string is required');
  }
  if (eventType !== 'start' && eventType !== 'end') {
    throw new TypeError('eventType must be "start" or "end"');
  }

  fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
  const markerFile = getMarkerPath(markerDir, phaseName, eventType, index);

  if (!fs.existsSync(markerFile)) {
    fs.writeFileSync(markerFile, `${phaseName} ${eventType} ${index ?? ''}\n`, { mode: 0o600 });
  }

  // Dedicated successful marker-open event in strace
  const fd = fs.openSync(markerFile, 'r');
  try {
    fs.fstatSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return markerFile;
}

function parseMarkerFromLine(line) {
  if (!line || typeof line !== 'string') return null;
  // Dedicated successful marker open event only
  if (!/openat\b/.test(line) || !/\bO_RDONLY\b/.test(line)) return null;
  if (!/=\s*\d+/.test(line)) return null;

  const indexedMatch = line.match(/\.marker-bnd-(\d+)-([a-zA-Z0-9_-]+)-(start|end)\.marker/);
  if (indexedMatch) {
    return {
      index: parseInt(indexedMatch[1], 10),
      phaseName: indexedMatch[2],
      eventType: indexedMatch[3],
      key: `${indexedMatch[1]}:${indexedMatch[2]}`
    };
  }

  const legacyMatch = line.match(/\.marker-phase-([a-zA-Z0-9_-]+)-(start|end)/);
  if (legacyMatch) {
    return {
      index: null,
      phaseName: legacyMatch[1],
      eventType: legacyMatch[2],
      key: legacyMatch[1]
    };
  }
  return null;
}

function partitionStraceByMarkers(straceText, { sourceBoundary = null } = {}) {
  if (!straceText || typeof straceText !== 'string' || !straceText.trim()) {
    return {
      status: 'UNAVAILABLE',
      slices: {},
      phasesSeen: [],
      unclosedPhases: [],
      overlappingDetected: false,
      startupSlice: '',
      interPhaseSlice: '',
      shutdownSlice: '',
      unassignedSourceReadsBytes: 0,
      error: 'Empty or missing strace text'
    };
  }

  const lines = straceText.split('\n');
  const slices = {};
  const phasesSeen = [];
  const startupLines = [];
  const interPhaseLines = [];
  const shutdownLines = [];
  let currentPhase = null;
  let overlappingDetected = false;
  let mismatchedEnd = false;
  const unclosedPhases = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const marker = parseMarkerFromLine(line);
    if (marker) {
      if (marker.eventType === 'start') {
        if (currentPhase !== null) {
          overlappingDetected = true;
          unclosedPhases.push(currentPhase.key || currentPhase.name);
        }
        currentPhase = {
          name: marker.phaseName,
          key: marker.key,
          index: marker.index
        };
        phasesSeen.push(marker.phaseName);
        if (!slices[marker.key]) slices[marker.key] = [];
      } else if (marker.eventType === 'end') {
        if (!currentPhase || currentPhase.key !== marker.key) {
          mismatchedEnd = true;
        }
        currentPhase = null;
      }
      continue;
    }

    if (currentPhase !== null) {
      if (slices[currentPhase.key]) slices[currentPhase.key].push(rawLine);
    } else if (phasesSeen.length === 0) {
      startupLines.push(rawLine);
    } else {
      interPhaseLines.push(rawLine);
    }
  }

  if (currentPhase !== null) {
    unclosedPhases.push(currentPhase.key || currentPhase.name);
  }

  // Account for all unassigned source calls (startup, inter-phase, shutdown)
  let unassignedSourceReadsBytes = 0;
  let unassignedSourceStatus = 'COMPLETE';
  if (sourceBoundary) {
    const unassignedText = [...startupLines, ...interPhaseLines, ...shutdownLines].join('\n');
    if (unassignedText.trim()) {
      const parsed = parseStraceOutput(unassignedText, { sourceBoundary });
      unassignedSourceReadsBytes = parsed.source_reads_bytes || 0;
      if (parsed.status !== 'COMPLETE') {
        unassignedSourceStatus = 'INCOMPLETE';
      }
    }
  }

  const isComplete = !overlappingDetected &&
    !mismatchedEnd &&
    unclosedPhases.length === 0 &&
    phasesSeen.length > 0 &&
    unassignedSourceStatus === 'COMPLETE';

  return {
    status: isComplete ? 'COMPLETE' : 'INCOMPLETE',
    slices: Object.fromEntries(
      Object.entries(slices).map(([key, lineArr]) => [key, lineArr.join('\n')])
    ),
    phasesSeen,
    unclosedPhases,
    overlappingDetected,
    mismatchedEnd,
    startupSlice: startupLines.join('\n'),
    interPhaseSlice: interPhaseLines.join('\n'),
    shutdownSlice: shutdownLines.join('\n'),
    unassignedSourceReadsBytes,
    error: isComplete ? null : 'Overlapping, unclosed, mismatched phase markers, or unassigned source call failure in trace'
  };
}

function attributePhaseStraceSlice(sliceText, options = {}) {
  return attributeTrace(sliceText, options);
}

function assertFreshCalibration(calibrationResult) {
  if (!calibrationResult || typeof calibrationResult !== 'object') {
    throw new Error('Fresh complete 42-byte calibration is mandatory; no calibration result provided');
  }
  if (!calibrationResult.ok || calibrationResult.status !== 'COMPLETE' || calibrationResult.measuredReads !== 42) {
    throw new Error(`Fresh complete 42-byte calibration is mandatory; got ${calibrationResult.measuredReads} (${calibrationResult.status})`);
  }
  return calibrationResult;
}

class QualificationMeter {
  constructor({
    accounting = null,
    markerDir = null,
    sourceBoundaries = [],
    witnessBoundaries = [],
    stagingBoundaries = [],
    sharedAuthorityDbBoundaries = [],
    traceMode = 'classic',
    calibration = null
  } = {}) {
    this.accounting = accounting;
    this.markerDir = markerDir;
    this.sourceBoundaries = Array.isArray(sourceBoundaries) ? [...sourceBoundaries] : (sourceBoundaries ? [sourceBoundaries] : []);
    this.witnessBoundaries = Array.isArray(witnessBoundaries) ? [...witnessBoundaries] : (witnessBoundaries ? [witnessBoundaries] : []);
    this.stagingBoundaries = Array.isArray(stagingBoundaries) ? [...stagingBoundaries] : (stagingBoundaries ? [stagingBoundaries] : []);
    this.sharedAuthorityDbBoundaries = Array.isArray(sharedAuthorityDbBoundaries)
      ? [...sharedAuthorityDbBoundaries]
      : (sharedAuthorityDbBoundaries ? [sharedAuthorityDbBoundaries] : []);
    this.traceMode = traceMode;
    this.calibration = calibration;
    this.activePhase = null;
    this.markerIndex = 0;
    this.phaseRecords = [];
    this.caseContext = {};
    this.hashMeter = new NodeExecutionMeter();
  }

  assertCalibrated() {
    return assertFreshCalibration(this.calibration);
  }

  startPhase(phaseName, { category = null, metadata = {} } = {}) {
    if (!phaseName || typeof phaseName !== 'string') {
      throw new TypeError('phaseName must be a non-empty string');
    }
    if (this.activePhase !== null) {
      throw new Error(`OVERLAPPING_PHASE_FORBIDDEN: Phase "${this.activePhase.name}" is already active. Overlapping phases are forbidden.`);
    }

    const currentIndex = this.markerIndex++;
    if (this.markerDir) {
      emitPhaseMarker(this.markerDir, phaseName, 'start', currentIndex);
    }

    const startHrtime = process.hrtime.bigint();
    const startTime = Date.now();
    const startCpu = process.cpuUsage();
    const startResource = process.resourceUsage ? process.resourceUsage() : null;

    if (!this.hashMeter.active) {
      this.hashMeter.start();
    }
    const startHashedBytes = this.hashMeter.getMetrics().hashed_bytes;

    this.activePhase = {
      index: currentIndex,
      name: phaseName,
      category: category || phaseName,
      startHrtime,
      startTime,
      startCpu,
      startResource,
      startHashedBytes,
      metadata: { ...this.caseContext, ...metadata }
    };

    return { phase: phaseName, startTime, index: currentIndex };
  }

  endPhase(phaseName, {
    logicalBytes = 0,
    syscallMetrics = null,
    metadata = {}
  } = {}) {
    if (!this.activePhase) {
      throw new Error(`PHASE_SEQUENCE_ERROR: No active phase to end. Attempted to end "${phaseName}".`);
    }
    if (this.activePhase.name !== phaseName) {
      throw new Error(`PHASE_SEQUENCE_ERROR: Active phase is "${this.activePhase.name}", cannot end "${phaseName}".`);
    }

    const endHrtime = process.hrtime.bigint();
    const durationMs = Number(endHrtime - this.activePhase.startHrtime) / 1e6;

    const cpuDelta = process.cpuUsage(this.activePhase.startCpu);
    const userCpuMs = cpuDelta.user / 1000;
    const systemCpuMs = cpuDelta.system / 1000;

    const endResource = process.resourceUsage ? process.resourceUsage() : null;
    const cumulativeMaxRssKb = endResource ? endResource.maxRSS : null;

    // Delta hash computation per phase (MUST FIX 5)
    const currentHashed = this.hashMeter.getMetrics().hashed_bytes;
    const phaseHashedBytes = currentHashed - this.activePhase.startHashedBytes;

    if (this.markerDir) {
      emitPhaseMarker(this.markerDir, phaseName, 'end', this.activePhase.index);
    }
    this.hashMeter.stop();

    let parsedSyscall = null;
    if (syscallMetrics && typeof syscallMetrics === 'object') {
      parsedSyscall = syscallMetrics;
    } else if (typeof syscallMetrics === 'string') {
      parsedSyscall = attributePhaseStraceSlice(syscallMetrics, {
        sourceBoundaries: this.sourceBoundaries,
        witnessBoundaries: this.witnessBoundaries,
        stagingBoundaries: this.stagingBoundaries,
        sharedAuthorityDbBoundaries: this.sharedAuthorityDbBoundaries
      });
    }

    const occurrenceIndex = this.activePhase.index;

    const record = {
      phase: phaseName,
      occurrenceIndex,
      category: this.activePhase.category,
      durationMs,
      cpu: {
        userMs: userCpuMs,
        systemMs: systemCpuMs
      },
      memory: {
        cumulativeMaxRssKb: cumulativeMaxRssKb !== null ? cumulativeMaxRssKb : 'NOT_MEASURED',
        note: 'process cumulative maxRSS per Linux kernel rusage contract; not local delta'
      },
      logical: {
        bytes: typeof logicalBytes === 'number' ? logicalBytes : 0,
        hashedBytes: phaseHashedBytes,
        attribution: 'JS-level measured work (e.g. serialized/hashed/staged)'
      },
      syscall: {
        status: parsedSyscall ? parsedSyscall.status : 'NOT_MEASURED',
        sourceReadsBytes: parsedSyscall ? parsedSyscall.sourceReadsBytes : 'NOT_MEASURED',
        witnessReadsBytes: parsedSyscall ? parsedSyscall.witnessReadsBytes : 'NOT_MEASURED',
        sharedAuthorityDbReadsBytes: parsedSyscall ? parsedSyscall.sharedAuthorityDbReadsBytes : 'NOT_MEASURED',
        stagingWritesBytes: parsedSyscall ? parsedSyscall.stagingWritesBytes : 'NOT_MEASURED',
        stagingReadsBytes: parsedSyscall ? parsedSyscall.stagingReadsBytes : 'NOT_MEASURED',
        otherReadsBytes: parsedSyscall ? parsedSyscall.otherReadsBytes : 'NOT_MEASURED',
        otherWritesBytes: parsedSyscall ? parsedSyscall.otherWritesBytes : 'NOT_MEASURED',
        attribution: parsedSyscall
          ? 'Strace attributed syscall IO'
          : 'NOT_MEASURED: native SQLite/OS operations bypass in-process JS runtime counters'
      },
      metadata: { ...this.activePhase.metadata, ...metadata }
    };

    // Retain all occurrences sequentially in phaseRecords (MUST FIX 5)
    this.phaseRecords.push(record);
    if (this.accounting && typeof this.accounting.recordPhaseMetrics === 'function') {
      this.accounting.recordPhaseMetrics(phaseName, record);
    }

    this.activePhase = null;
    return record;
  }

  async measurePhase(phaseName, options, fn) {
    if (typeof options === 'function') {
      fn = options;
      options = {};
    }
    this.startPhase(phaseName, options);
    let result;
    try {
      result = await fn();
    } catch (err) {
      try {
        this.endPhase(phaseName, { metadata: { error: err.message } });
      } catch (_) {}
      throw err;
    }
    const endOpts = {
      logicalBytes: result?.logicalBytes ?? 0,
      syscallMetrics: result?.syscallMetrics ?? null,
      metadata: result?.metadata ?? {}
    };
    const phaseRecord = this.endPhase(phaseName, endOpts);
    return { result, phaseRecord };
  }

  close() {
    this.hashMeter.stop();
    this.activePhase = null;
  }

  getSnapshot() {
    const totalDurationMs = this.phaseRecords.reduce((acc, p) => acc + p.durationMs, 0);
    const totalUserCpuMs = this.phaseRecords.reduce((acc, p) => acc + p.cpu.userMs, 0);
    const totalSystemCpuMs = this.phaseRecords.reduce((acc, p) => acc + p.cpu.systemMs, 0);
    const latestRss = this.phaseRecords.length > 0
      ? this.phaseRecords[this.phaseRecords.length - 1].memory.cumulativeMaxRssKb
      : 'NOT_MEASURED';

    return {
      phases: [...this.phaseRecords],
      phaseCount: this.phaseRecords.length,
      totalDurationMs,
      totalUserCpuMs,
      totalSystemCpuMs,
      cumulativeMaxRssKb: latestRss,
      traceMode: this.traceMode,
      representativeness: this.traceMode === 'classic'
        ? 'CONTROLLED_CLASSIC_IO: not default Node/runtime performance'
        : 'DEFAULT_RUNTIME_IO',
      // MUST FIX 5: always NOT_MEASURED unless independently verified COMPLETE actual entire workload
      defaultRuntime: 'NOT_MEASURED',
      calibration: this.calibration
    };
  }
}

function extractChildProcessMetrics(execRes) {
  if (!execRes || typeof execRes !== 'object') {
    return {
      gnuTime: { elapsed_s: null, user_cpu_s: null, sys_cpu_s: null, max_rss_kb: null },
      procIo: null,
      exitCode: null
    };
  }

  return {
    gnuTime: execRes.timeMetrics || { elapsed_s: null, user_cpu_s: null, sys_cpu_s: null, max_rss_kb: null },
    durationMs: execRes.durationMs ?? null,
    exitCode: execRes.execResult?.code ?? null,
    signal: execRes.execResult?.signal ?? null,
    instrumentation: execRes.instrumentation || null
  };
}

module.exports = {
  NAMED_PHASES,
  getMarkerPath,
  emitPhaseMarker,
  parseMarkerFromLine,
  partitionStraceByMarkers,
  attributePhaseStraceSlice,
  assertFreshCalibration,
  QualificationMeter,
  extractChildProcessMetrics,
  calibrateStraceProbe,
  parseGnuTimeOutput,
  readProcIo,
  runInstrumentedProcess
};
