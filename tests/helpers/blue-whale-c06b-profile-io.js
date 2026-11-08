'use strict';

const nodeFs = require('node:fs');

const MAX_STATIC_PHASES = 16;
const PHASE_PATTERN = /^[a-z0-9:-]{1,100}$/;
const STAGES = Object.freeze(['datasetOpening', 'verifiedSourceUse']);
const IO_METHODS = Object.freeze([
  'openSync', 'closeSync', 'readSync', 'writeSync', 'fsyncSync',
  'fstatSync', 'lstatSync', 'realpathSync'
]);
const ALLOWED_MEMORY_KEYS = Object.freeze([
  'rss', 'heapUsed', 'heapTotal', 'external', 'arrayBuffers', 'maxRssBytes'
]);

function defaultMemorySupplier() {
  const mem = process.memoryUsage();
  let maxRssBytes = 0;
  if (typeof process.resourceUsage === 'function') {
    try {
      const res = process.resourceUsage();
      if (res && typeof res.maxRSS === 'number' && Number.isFinite(res.maxRSS)) {
        maxRssBytes = Math.round(res.maxRSS * 1024);
      }
    } catch (_) {}
  }
  return {
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    heapTotal: mem.heapTotal,
    external: mem.external,
    arrayBuffers: mem.arrayBuffers,
    maxRssBytes
  };
}

function safeSampleMemory(supplier) {
  try {
    if (typeof supplier !== 'function') return null;
    const raw = supplier();
    if (!raw || typeof raw !== 'object') return null;
    const snapshot = {};
    for (const key of ALLOWED_MEMORY_KEYS) {
      const val = raw[key];
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        return null;
      }
      snapshot[key] = val;
    }
    return snapshot;
  } catch (_) {
    return null;
  }
}

function copyMemory(mem) {
  if (!mem || typeof mem !== 'object') return null;
  const copy = {};
  for (const key of ALLOWED_MEMORY_KEYS) {
    copy[key] = mem[key];
  }
  return copy;
}

function emptyIoCounts() {
  return {
    openCalls: 0,
    closeCalls: 0,
    readCalls: 0,
    readBytes: 0,
    writeCalls: 0,
    writeBytes: 0,
    fsyncCalls: 0,
    fsyncTotalMs: 0,
    fsyncMaxMs: 0,
    statCalls: 0,
    realpathCalls: 0
  };
}

function emptyPhase() {
  return {
    openingCalls: 0,
    openingSuccess: 0,
    openingFailure: 0,
    authenticatedEntries: 0,
    openElapsedMs: 0,
    firstFsyncMemory: null,
    firstFsyncAttempted: false,
    stages: {
      datasetOpening: emptyIoCounts(),
      verifiedSourceUse: emptyIoCounts()
    }
  };
}

function safeTime(now) {
  try {
    const value = now();
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  } catch (_) {
    return 0;
  }
}

function phaseName(currentPhase) {
  try {
    const value = currentPhase();
    return typeof value === 'string' && PHASE_PATTERN.test(value) ? value : 'other';
  } catch (_) {
    return 'other';
  }
}

function copyCounts(counts) {
  return {
    openCalls: counts.openCalls,
    closeCalls: counts.closeCalls,
    readCalls: counts.readCalls,
    readBytes: counts.readBytes,
    writeCalls: counts.writeCalls,
    writeBytes: counts.writeBytes,
    fsyncCalls: counts.fsyncCalls,
    fsyncTotalMs: counts.fsyncTotalMs,
    fsyncMaxMs: counts.fsyncMaxMs,
    statCalls: counts.statCalls,
    realpathCalls: counts.realpathCalls
  };
}

function createInstrumentedFs(baseFs, getCounts, getStage, now, onDatasetOpeningFsync) {
  const instrumentedFs = Object.create(baseFs);

  for (const method of IO_METHODS) {
    Object.defineProperty(instrumentedFs, method, {
      configurable: true,
      enumerable: true,
      writable: true,
      value: function instrumentedSyncMethod(...args) {
        const stageName = getStage();
        const counts = getCounts(stageName);
        const baseMethod = baseFs[method];
        if (method === 'openSync') counts.openCalls++;
        else if (method === 'closeSync') counts.closeCalls++;
        else if (method === 'readSync') counts.readCalls++;
        else if (method === 'writeSync') counts.writeCalls++;
        else if (method === 'fsyncSync') counts.fsyncCalls++;
        else if (method === 'fstatSync' || method === 'lstatSync') counts.statCalls++;
        else if (method === 'realpathSync') counts.realpathCalls++;

        if (method === 'fsyncSync' && stageName === 'datasetOpening' && typeof onDatasetOpeningFsync === 'function') {
          try {
            onDatasetOpeningFsync();
          } catch (_) {}
        }

        const fsyncStart = method === 'fsyncSync' ? safeTime(now) : null;
        try {
          const result = baseMethod.apply(baseFs, args);
          if (method === 'readSync' && Number.isSafeInteger(result) && result > 0) counts.readBytes += result;
          if (method === 'writeSync' && Number.isSafeInteger(result) && result > 0) counts.writeBytes += result;
          return result;
        } finally {
          if (method === 'fsyncSync') {
            const elapsed = Math.max(0, safeTime(now) - fsyncStart);
            counts.fsyncTotalMs += elapsed;
            counts.fsyncMaxMs = Math.max(counts.fsyncMaxMs, elapsed);
          }
        }
      }
    });
  }

  return instrumentedFs;
}

function installDatasetIoObservation({
  datasetModule,
  fsImpl = nodeFs,
  currentPhase = () => 'other',
  now = () => Number(process.hrtime.bigint()) / 1e6,
  memorySupplier = defaultMemorySupplier
} = {}) {
  if (!datasetModule || typeof datasetModule.openEncryptedRestoreDataset !== 'function') {
    throw new TypeError('datasetModule.openEncryptedRestoreDataset must be a function.');
  }

  const originalOpen = datasetModule.openEncryptedRestoreDataset;
  const phases = new Map();
  const namedPhases = new Set();
  let restored = false;

  function getPhaseMetrics(label) {
    let phase = phases.get(label);
    if (phase) return phase;
    const key = label === 'other' || namedPhases.size >= MAX_STATIC_PHASES ? 'other' : label;
    if (key !== 'other') namedPhases.add(key);
    phase = phases.get(key);
    if (!phase) {
      phase = emptyPhase();
      phases.set(key, phase);
    }
    return phase;
  }

  const observedOpen = async function observedOpenEncryptedRestoreDataset(...args) {
    const label = phaseName(currentPhase);
    const phase = getPhaseMetrics(label);
    const started = safeTime(now);
    phase.openingCalls++;
    let ioStage;
    try {
      const originalOptions = args[0];
      const validOptions = originalOptions === undefined ||
        (originalOptions !== null && typeof originalOptions === 'object');
      const baseFs = validOptions && originalOptions?.fsImpl ? originalOptions.fsImpl : fsImpl;
      ioStage = { name: 'datasetOpening' };
      const onDatasetOpeningFsync = () => {
        if (!phase.firstFsyncAttempted) {
          phase.firstFsyncAttempted = true;
          phase.firstFsyncMemory = safeSampleMemory(memorySupplier);
        }
      };
      const instrumentedFs = createInstrumentedFs(
        baseFs,
        stage => phase.stages[stage],
        () => ioStage.name,
        now,
        onDatasetOpeningFsync
      );
      const forwardedArgs = args.slice();
      if (validOptions) {
        forwardedArgs[0] = { ...(originalOptions || {}), fsImpl: instrumentedFs };
      }
      const handle = await originalOpen.apply(this, forwardedArgs);
      phase.openingSuccess++;
      try {
        if (Array.isArray(handle?.entries)) phase.authenticatedEntries += handle.entries.length;
      } catch (_) {}
      phase.openElapsedMs += Math.max(0, safeTime(now) - started);
      ioStage.name = 'verifiedSourceUse';
      return handle;
    } catch (error) {
      phase.openingFailure++;
      phase.openElapsedMs += Math.max(0, safeTime(now) - started);
      throw error;
    }
  };

  datasetModule.openEncryptedRestoreDataset = observedOpen;

  return {
    report() {
      const copied = {};
      for (const [label, phase] of phases) {
        copied[label] = {
          openingCalls: phase.openingCalls,
          openingSuccess: phase.openingSuccess,
          openingFailure: phase.openingFailure,
          authenticatedEntries: phase.authenticatedEntries,
          openElapsedMs: phase.openElapsedMs,
          firstFsyncMemory: copyMemory(phase.firstFsyncMemory),
          stages: {
            datasetOpening: copyCounts(phase.stages.datasetOpening),
            verifiedSourceUse: copyCounts(phase.stages.verifiedSourceUse)
          }
        };
      }
      return {
        phases: copied,
        scope: 'Synchronous filesystem calls are observed; fsync wall time is not a physical-I/O duration. First-fsync memory is a numeric process snapshot, not per-call allocation accounting.'
      };
    },
    restore() {
      if (restored) return;
      restored = true;
      if (datasetModule.openEncryptedRestoreDataset === observedOpen) {
        datasetModule.openEncryptedRestoreDataset = originalOpen;
      }
    }
  };
}

module.exports = { installDatasetIoObservation };
