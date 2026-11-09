'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { attributeTrace } = require('./qualification-trace');
const { parseMarkerFromLine } = require('./qualification-meter');

const MAX_LINE_LENGTH = 1024 * 1024; // 1 MiB line boundary limit
const BLOCK_SIZE = 1000; // 1000 lines per block attribution

function caseRoles(details) {
  if (!details) return {};
  return {
    sourceBoundaries: Object.values(details.roots || {}),
    witnessBoundaries: details.journalRoot ? [details.journalRoot] : [],
    stagingBoundaries: details.stagingRoot ? [details.stagingRoot] : [],
    metadataBoundaries: [details.sealRoot, details.publicationRoot].filter(Boolean),
    sharedAuthorityDbBoundaries: details.dbPath ? [details.dbPath, `${details.dbPath}-wal`] : [],
    coordinationShm: details.dbPath ? [`${details.dbPath}-shm`] : []
  };
}

function unionRoles(rolesList = []) {
  const union = {
    sourceBoundaries: [],
    witnessBoundaries: [],
    stagingBoundaries: [],
    metadataBoundaries: [],
    sharedAuthorityDbBoundaries: [],
    coordinationShm: []
  };
  for (const r of rolesList) {
    if (!r) continue;
    for (const key of Object.keys(union)) {
      if (Array.isArray(r[key])) {
        union[key].push(...r[key]);
      }
    }
  }
  for (const key of Object.keys(union)) {
    union[key] = [...new Set(union[key])];
  }
  return union;
}

function createAttributionAccumulator() {
  return {
    status: 'COMPLETE',
    boundariesValid: true,
    buckets: {
      source: { readBytes: 0, writeBytes: 0, readCalls: 0, writeCalls: 0, metadataCalls: 0 },
      witness: { readBytes: 0, writeBytes: 0, readCalls: 0, writeCalls: 0, metadataCalls: 0 },
      staging: { readBytes: 0, writeBytes: 0, readCalls: 0, writeCalls: 0, metadataCalls: 0 },
      sharedAuthorityDb: { readBytes: 0, writeBytes: 0, readCalls: 0, writeCalls: 0, metadataCalls: 0 },
      metadata: { readBytes: 0, writeBytes: 0, readCalls: 0, writeCalls: 0, metadataCalls: 0 }
    },
    lockingCalls: 0,
    syncCalls: 0,
    directoryCalls: 0,
    publicationCalls: 0,
    syscallSeconds: 0,
    mappedCoordinationCount: 0,
    mappedCoordinationExtentBytes: 0,
    otherReadsBytes: 0,
    otherWritesBytes: 0,
    mmapSourceDetected: false,
    ioUringDetected: false,
    ioUringAttempts: 0,
    ioUringFailedAttempts: 0,
    unresolvedResumed: 0,
    unfinishedRemaining: 0,
    unparsedSourceCalls: 0,
    unknownSourceFds: 0,
    traceLinesParsed: 0,
    hasBlocks: false
  };
}

function mergeAttribution(accum, res) {
  if (!res) return;
  accum.hasBlocks = true;
  if (!res.boundariesValid) accum.boundariesValid = false;
  if (res.traceLinesParsed > 0 && res.status !== 'COMPLETE') {
    accum.status = 'INCOMPLETE';
  }
  if (res.mmapSourceDetected || res.ioUringDetected || res.unresolvedResumed > 0 ||
      res.unfinishedRemaining > 0 || res.unparsedSourceCalls > 0 || res.unknownSourceFds > 0) {
    accum.status = 'INCOMPLETE';
  }
  for (const role of ['source', 'witness', 'staging', 'sharedAuthorityDb', 'metadata']) {
    const ab = accum.buckets[role];
    const rb = res.buckets?.[role];
    if (rb) {
      if (typeof rb.readBytes === 'number') ab.readBytes = (ab.readBytes || 0) + rb.readBytes;
      if (typeof rb.writeBytes === 'number') ab.writeBytes = (ab.writeBytes || 0) + rb.writeBytes;
      if (typeof rb.readCalls === 'number') ab.readCalls = (ab.readCalls || 0) + rb.readCalls;
      if (typeof rb.writeCalls === 'number') ab.writeCalls = (ab.writeCalls || 0) + rb.writeCalls;
      if (typeof rb.metadataCalls === 'number') ab.metadataCalls = (ab.metadataCalls || 0) + rb.metadataCalls;
    }
  }
  accum.lockingCalls += res.lockingCalls || 0;
  accum.syncCalls += res.syncCalls || 0;
  accum.directoryCalls += res.directoryCalls || 0;
  accum.publicationCalls += res.publicationCalls || 0;
  accum.syscallSeconds += res.syscallSeconds || 0;
  accum.mappedCoordinationCount += res.mappedCoordinationCount || 0;
  accum.mappedCoordinationExtentBytes += res.mappedCoordinationExtentBytes || 0;
  accum.otherReadsBytes += res.otherReadsBytes || 0;
  accum.otherWritesBytes += res.otherWritesBytes || 0;
  if (res.mmapSourceDetected) accum.mmapSourceDetected = true;
  if (res.ioUringDetected) accum.ioUringDetected = true;
  accum.ioUringAttempts += res.ioUringAttempts || 0;
  accum.ioUringFailedAttempts += res.ioUringFailedAttempts || 0;
  accum.unresolvedResumed += res.unresolvedResumed || 0;
  accum.unfinishedRemaining += res.unfinishedRemaining || 0;
  accum.unparsedSourceCalls += res.unparsedSourceCalls || 0;
  accum.unknownSourceFds += res.unknownSourceFds || 0;
  accum.traceLinesParsed += res.traceLinesParsed || 0;
}

function finalizeAttribution(accum, roles = {}) {
  const complete = accum.status === 'COMPLETE' &&
    accum.boundariesValid &&
    !accum.mmapSourceDetected &&
    !accum.ioUringDetected &&
    accum.unknownSourceFds === 0 &&
    accum.unparsedSourceCalls === 0;

  const status = complete ? 'COMPLETE' : 'INCOMPLETE';
  const buckets = {};

  for (const role of ['source', 'witness', 'staging', 'sharedAuthorityDb', 'metadata']) {
    const roleKey = role === 'sharedAuthorityDb' ? 'sharedAuthorityDbBoundaries' : `${role}Boundaries`;
    const bounds = roles[roleKey] || roles[role];
    if (!bounds || !bounds.length) {
      buckets[role] = {
        readBytes: null,
        writeBytes: null,
        readCalls: null,
        writeCalls: null,
        metadataCalls: null
      };
    } else {
      buckets[role] = {
        readBytes: complete ? accum.buckets[role].readBytes : null,
        writeBytes: complete ? accum.buckets[role].writeBytes : null,
        readCalls: accum.buckets[role].readCalls,
        writeCalls: accum.buckets[role].writeCalls,
        metadataCalls: accum.buckets[role].metadataCalls
      };
    }
  }

  return {
    status,
    boundariesValid: accum.boundariesValid,
    buckets,
    lockingCalls: accum.lockingCalls,
    syncCalls: accum.syncCalls,
    directoryCalls: accum.directoryCalls,
    publicationCalls: accum.publicationCalls,
    syscallSeconds: accum.syscallSeconds,
    mappedCoordinationCount: accum.mappedCoordinationCount,
    mappedCoordinationExtentBytes: accum.mappedCoordinationExtentBytes,
    sourceReadsBytes: buckets.source.readBytes,
    sourceReadsCount: buckets.source.readCalls,
    sourceMetadataCalls: buckets.source.metadataCalls,
    witnessReadsBytes: buckets.witness.readBytes,
    witnessReadsCount: buckets.witness.readCalls,
    witnessMetadataCalls: buckets.witness.metadataCalls,
    sharedAuthorityDbReadsBytes: buckets.sharedAuthorityDb.readBytes,
    sharedAuthorityDbIoLabeled: true,
    stagingReadsBytes: buckets.staging.readBytes,
    stagingWritesBytes: buckets.staging.writeBytes,
    stagingWritesCount: buckets.staging.writeCalls,
    stagingMetadataCalls: buckets.staging.metadataCalls,
    otherReadsBytes: complete ? accum.otherReadsBytes : null,
    otherWritesBytes: complete ? accum.otherWritesBytes : null,
    mmapSourceDetected: accum.mmapSourceDetected,
    ioUringDetected: accum.ioUringDetected,
    ioUringAttempts: accum.ioUringAttempts,
    ioUringFailedAttempts: accum.ioUringFailedAttempts,
    unresolvedResumed: accum.unresolvedResumed,
    unfinishedRemaining: accum.unfinishedRemaining,
    unparsedSourceCalls: accum.unparsedSourceCalls,
    unknownSourceFds: accum.unknownSourceFds,
    traceLinesParsed: accum.traceLinesParsed,
    measurementScope: 'Root Node and non-exec threads; native engine exec subtrees measured independently; namespace child CPU/RSS not measured'
  };
}

async function analyzeTraceFile({
  traceFile,
  roles = {},
  phases = [],
  caseRolesMap = null,
  groupId = null
}) {
  if (!traceFile || typeof traceFile !== 'string') {
    throw new TypeError('traceFile path string is required');
  }
  if (!fs.existsSync(traceFile)) {
    throw new Error(`traceFile does not exist: ${traceFile}`);
  }

  const effectiveRoles = caseRolesMap ? unionRoles(Object.values(caseRolesMap)) : roles;

  let counterIntegrity = true;
  let normalizedTraceStatus = 'COMPLETE';
  let partitionStatus = 'COMPLETE';
  let overlappingDetected = false;
  let mismatchedEnd = false;
  let ambiguousCrossPhaseResume = false;

  const pendingUnfinished = new Map();
  const phasesSeen = [];
  const unclosedPhases = [];
  let currentMarkerKey = null;

  // Root accumulator for overall process
  const rootAccum = createAttributionAccumulator();

  // Unassigned accumulator (startup, inter-phase, shutdown)
  const unassignedAccum = createAttributionAccumulator();
  let unassignedLines = [];

  // Per-marker accumulators
  const phaseAccums = {};
  const phaseLines = {};

  // For multi-case reused batches: per-trial tracking
  const hasCaseRoles = Boolean(caseRolesMap && typeof caseRolesMap === 'object' && Object.keys(caseRolesMap).length > 0);
  const trialPhaseMap = new Map(); // markerKey -> trialId
  const expectedMarkers = new Set();
  let duplicateExpectedOccurrence = false;
  let malformedDeclaredPhases = false;
  if (!Array.isArray(phases)) {
    if (phases !== undefined && phases !== null) {
      malformedDeclaredPhases = true;
      partitionStatus = 'INCOMPLETE';
    }
  } else {
    for (const ph of phases) {
      if (!ph || typeof ph !== 'object' || typeof ph.phase !== 'string' || !ph.phase.trim()) {
        malformedDeclaredPhases = true;
        partitionStatus = 'INCOMPLETE';
        continue;
      }
      if (ph.occurrenceIndex !== undefined && ph.occurrenceIndex !== null) {
        if (!Number.isSafeInteger(ph.occurrenceIndex) || ph.occurrenceIndex < 0) {
          malformedDeclaredPhases = true;
          partitionStatus = 'INCOMPLETE';
          continue;
        }
      }
      const key = (ph.occurrenceIndex !== undefined && ph.occurrenceIndex !== null)
        ? `${ph.occurrenceIndex}:${ph.phase}`
        : `${ph.phase}`;
      if (expectedMarkers.has(key)) {
        duplicateExpectedOccurrence = true;
        partitionStatus = 'INCOMPLETE';
      }
      expectedMarkers.add(key);
      if (ph.metadata?.trialId) {
        trialPhaseMap.set(key, ph.metadata.trialId);
      }
    }
  }

  const startedMarkers = new Set();
  const completedMarkers = new Set();
  const startCounts = new Map();
  const endCounts = new Map();
  let repeatedCompletedPair = false;
  let reusedMarkerDetected = false;
  let unexpectedMarkerDetected = false;

  function flushPhase(mKey) {
    const pBuf = phaseLines[mKey];
    if (!pBuf || !pBuf.length) return;
    const chunkText = pBuf.join('\n');
    const chunkAttribution = attributeTrace(chunkText, effectiveRoles);
    if (!phaseAccums[mKey]) phaseAccums[mKey] = createAttributionAccumulator();
    mergeAttribution(phaseAccums[mKey], chunkAttribution);
    mergeAttribution(rootAccum, chunkAttribution);
    pBuf.length = 0;
  }

  function flushUnassigned() {
    if (!unassignedLines.length) return;
    const chunkText = unassignedLines.join('\n');
    const chunkAttribution = attributeTrace(chunkText, effectiveRoles);
    mergeAttribution(unassignedAccum, chunkAttribution);
    mergeAttribution(rootAccum, chunkAttribution);
    unassignedLines.length = 0;
  }

  function dispatchCompletedLine(line, markerKey) {
    if (markerKey) {
      if (!phaseAccums[markerKey]) {
        phaseAccums[markerKey] = createAttributionAccumulator();
        phaseLines[markerKey] = [];
      }
      phaseLines[markerKey].push(line);
      if (phaseLines[markerKey].length >= BLOCK_SIZE) {
        flushPhase(markerKey);
      }
    } else {
      unassignedLines.push(line);
      if (unassignedLines.length >= BLOCK_SIZE) {
        flushUnassigned();
      }
    }
  }

  function handleMarker(marker) {
    if (expectedMarkers.size > 0 && !expectedMarkers.has(marker.key)) {
      unexpectedMarkerDetected = true;
      partitionStatus = 'INCOMPLETE';
    }

    if (marker.eventType === 'start') {
      const sCount = (startCounts.get(marker.key) || 0) + 1;
      startCounts.set(marker.key, sCount);

      if (startedMarkers.has(marker.key) || completedMarkers.has(marker.key) || sCount > 1) {
        reusedMarkerDetected = true;
        partitionStatus = 'INCOMPLETE';
      }
      startedMarkers.add(marker.key);

      if (currentMarkerKey !== null) {
        overlappingDetected = true;
        partitionStatus = 'INCOMPLETE';
        unclosedPhases.push(currentMarkerKey);
        flushPhase(currentMarkerKey);
      } else {
        flushUnassigned();
      }
      currentMarkerKey = marker.key;
      phasesSeen.push(marker.phaseName);
      if (!phaseAccums[currentMarkerKey]) {
        phaseAccums[currentMarkerKey] = createAttributionAccumulator();
        phaseLines[currentMarkerKey] = [];
      }
    } else if (marker.eventType === 'end') {
      const eCount = (endCounts.get(marker.key) || 0) + 1;
      endCounts.set(marker.key, eCount);

      if (!currentMarkerKey || currentMarkerKey !== marker.key) {
        mismatchedEnd = true;
        partitionStatus = 'INCOMPLETE';
      }
      if (completedMarkers.has(marker.key) || eCount > 1) {
        repeatedCompletedPair = true;
        partitionStatus = 'INCOMPLETE';
      }
      if (!startedMarkers.has(marker.key)) {
        mismatchedEnd = true;
        partitionStatus = 'INCOMPLETE';
      }

      completedMarkers.add(marker.key);
      if (currentMarkerKey) {
        flushPhase(currentMarkerKey);
      }
      currentMarkerKey = null;
    }
  }

  const stream = fs.createReadStream(traceFile);
  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Infinity
  });

  for await (const rawLine of rl) {
    if (rawLine.length > MAX_LINE_LENGTH) {
      counterIntegrity = false;
      normalizedTraceStatus = 'INCOMPLETE';
      continue;
    }

    const line = rawLine.trim();
    if (!line) continue;

    const pidMatch = line.match(/^(?:\[pid\s+(\d+)\]\s+|(\d+)\s+)?(.*)$/);
    const pid = (pidMatch && (pidMatch[1] || pidMatch[2])) || 'main';
    const rest = pidMatch ? pidMatch[3] : line;

    // Check unfinished call
    const unfinishedMatch = rest.match(/^(\w+)\((.*?)<unfinished \.\.\.>$/);
    if (unfinishedMatch) {
      const key = `${pid}:${unfinishedMatch[1]}`;
      if (pendingUnfinished.has(key)) {
        normalizedTraceStatus = 'INCOMPLETE';
      }
      if (pendingUnfinished.size >= 4096) throw new Error('Trace pending-call bound exceeded');
      pendingUnfinished.set(key, {
        prefix: pidMatch && (pidMatch[1] || pidMatch[2]) ? (pidMatch[0].startsWith('[') ? `[pid ${pid}] ` : `${pid} `) : '',
        beginning: rest.replace(/<unfinished \.\.\.>$/, ''),
        markerKey: currentMarkerKey
      });
      continue;
    }

    // Check resumed call
    const resumedMatch = rest.match(/^<\.\.\.\s+(\w+)\s+resumed>(.*)$/);
    if (resumedMatch) {
      const key = `${pid}:${resumedMatch[1]}`;
      const start = pendingUnfinished.get(key);
      if (!start) {
        normalizedTraceStatus = 'INCOMPLETE';
        dispatchCompletedLine(rawLine, currentMarkerKey);
      } else {
        pendingUnfinished.delete(key);
        const completedLine = start.prefix + start.beginning + resumedMatch[2];
        if (start.markerKey !== currentMarkerKey) {
          ambiguousCrossPhaseResume = true;
          normalizedTraceStatus = 'INCOMPLETE';
        }
        const completedPidMatch = completedLine.match(/^(?:\[pid\s+(\d+)\]\s+|(\d+)\s+)?(.*)$/);
        const completedRest = completedPidMatch ? completedPidMatch[3] : completedLine;
        const completedMarker = parseMarkerFromLine(completedRest);
        if (completedMarker) handleMarker(completedMarker);
        else dispatchCompletedLine(completedLine, start.markerKey);
      }
      continue;
    }

    // Check for phase marker
    const marker = parseMarkerFromLine(rest);
    if (marker) {
      handleMarker(marker);
      continue;
    }

    dispatchCompletedLine(rawLine, currentMarkerKey);
  }

  // Finalize stream-level state
  if (pendingUnfinished.size > 0) {
    normalizedTraceStatus = 'INCOMPLETE';
  }
  if (currentMarkerKey !== null) {
    unclosedPhases.push(currentMarkerKey);
    partitionStatus = 'INCOMPLETE';
    flushPhase(currentMarkerKey);
  }
  if (phasesSeen.length === 0) {
    partitionStatus = 'INCOMPLETE';
  }
  if (
    malformedDeclaredPhases ||
    duplicateExpectedOccurrence ||
    overlappingDetected ||
    mismatchedEnd ||
    reusedMarkerDetected ||
    repeatedCompletedPair ||
    unexpectedMarkerDetected ||
    unclosedPhases.length > 0
  ) {
    partitionStatus = 'INCOMPLETE';
  }
  for (const count of startCounts.values()) {
    if (count !== 1) partitionStatus = 'INCOMPLETE';
  }
  for (const count of endCounts.values()) {
    if (count !== 1) partitionStatus = 'INCOMPLETE';
  }
  if ([...expectedMarkers].some(key => !completedMarkers.has(key)) || completedMarkers.size !== expectedMarkers.size) {
    partitionStatus = 'INCOMPLETE';
  }

  // Flush all remaining line buffers
  flushUnassigned();
  for (const mKey of Object.keys(phaseLines)) {
    flushPhase(mKey);
  }

  const rootNodeOverall = finalizeAttribution(rootAccum, effectiveRoles);
  const phaseAttributions = {};
  for (const mKey of Object.keys(phaseAccums)) {
    phaseAttributions[mKey] = finalizeAttribution(phaseAccums[mKey], effectiveRoles);
  }
  phaseAttributions.unassigned = finalizeAttribution(unassignedAccum, effectiveRoles);

  if (
    malformedDeclaredPhases ||
    overlappingDetected ||
    mismatchedEnd ||
    duplicateExpectedOccurrence ||
    reusedMarkerDetected ||
    repeatedCompletedPair ||
    unexpectedMarkerDetected ||
    unclosedPhases.length > 0
  ) {
    partitionStatus = 'INCOMPLETE';
  }

  // For multi-case reused batches: construct clean trialSummaries
  let trialSummaries = null;
  if (hasCaseRoles) {
    trialSummaries = {};
    for (const [trialId, tRoles] of Object.entries(caseRolesMap)) {
      const tAccum = createAttributionAccumulator();

      // Aggregate only this trial's marker windows
      const tPhaseAttributions = {};
      for (const [mKey, pAttr] of Object.entries(phaseAttributions)) {
        if (mKey === 'unassigned') continue;
        if (trialPhaseMap.get(mKey) === trialId) {
          tPhaseAttributions[mKey] = pAttr;
          mergeAttribution(tAccum, pAttr);
        }
      }

      const tRootNode = finalizeAttribution(tAccum, tRoles);
      trialSummaries[trialId] = {
        trialId,
        measurementStatus: normalizedTraceStatus === 'COMPLETE' && partitionStatus === 'COMPLETE' && tRootNode.status === 'COMPLETE' ? 'COMPLETE' : 'INCOMPLETE',
        rootNodeOverall: tRootNode,
        phaseAttributions: tPhaseAttributions,
        groupId: groupId || 'reused',
        ioScope: 'Trial marker windows only; shared startup/unassigned belongs to the group envelope',
        processEnvelopeScope: `Shared reused-process envelope for group ${groupId || 'reused'}; not additive across its trials`
      };
    }
  }

  const measurementStatus = (
    normalizedTraceStatus === 'COMPLETE' &&
    partitionStatus === 'COMPLETE' &&
    counterIntegrity === true &&
    rootNodeOverall.status === 'COMPLETE'
  ) ? 'COMPLETE' : 'INCOMPLETE';

  if (measurementStatus !== 'COMPLETE') {
    for (const item of [rootNodeOverall, ...Object.values(phaseAttributions),
      ...Object.values(trialSummaries || {}).map(trial => trial.rootNodeOverall)]) {
      item.status = 'INCOMPLETE';
      for (const bucket of Object.values(item.buckets)) { bucket.readBytes = null; bucket.writeBytes = null; }
      for (const field of ['sourceReadsBytes', 'witnessReadsBytes', 'sharedAuthorityDbReadsBytes', 'stagingReadsBytes',
        'stagingWritesBytes', 'otherReadsBytes', 'otherWritesBytes']) item[field] = null;
    }
    for (const trial of Object.values(trialSummaries || {})) trial.measurementStatus = 'INCOMPLETE';
  }

  return {
    measurementStatus,
    rootNodeOverall,
    phaseAttributions,
    trialSummaries,
    sharedGroupEvidence: hasCaseRoles ? { groupId: groupId || 'reused',
      scope: 'Whole reused-process group; non-additive with referenced trial marker windows',
      rootNodeOverall, unassignedIo: phaseAttributions.unassigned } : null,
    normalizedTraceStatus,
    partitionStatus,
    counterIntegrity
  };
}

module.exports = {
  analyzeTraceFile,
  caseRoles,
  unionRoles,
  createAttributionAccumulator,
  mergeAttribution,
  finalizeAttribution,
  MAX_LINE_LENGTH,
  BLOCK_SIZE
};
