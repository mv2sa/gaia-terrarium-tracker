'use strict';

// BW-C20:F comparison report profile builder.
//
// PURE, ALLOWLISTED, DIAGNOSTIC-ONLY projection of existing comparison and pilot
// paired-cost receipts into an unranked comparison profile. It projects the paired
// metrics the real receipts actually carry and labels measurement completeness per
// field and per source.
//
// It NEVER promotes receipt-shaped JSON into verified trust or native admission:
// inputs are report/diagnostic data only, carry no authority or capability, and can
// never claim a new qualified pipeline. Correctness is copied as REPORTED (the
// receipt's own claim), never independently verified, and native admission stays
// BLOCKED / fullPointAdmission false no matter what an input asserts.
//
// Only closed-known labels and allowlisted numeric metrics/digests are copied.
// Arbitrary unknown strings (engine names, statuses, reasons, cut keys, labels),
// raw paths, env, private keys and care payloads are never passed through. Missing
// or partial metrics are labelled UNMEASURED/PARTIAL, never fabricated as zero.

const PROFILE_TYPE = 'BW_C20_COMPARISON_DIAGNOSTIC_PROFILE';
const PROFILE_VERSION = 1;
const UNMEASURED = 'UNMEASURED';
const MEASURED = 'MEASURED';
const PARTIAL = 'PARTIAL';
const REPORTED = 'REPORTED';
const NOT_INDEPENDENTLY_VERIFIED = 'NOT_INDEPENDENTLY_VERIFIED';
const DIAGNOSTIC = 'DIAGNOSTIC';

const SUPPORTED_ENGINES = Object.freeze(['restic', 'borg']);
const KNOWN_CUTS = Object.freeze(['C1', 'C2', 'C1_after_C2', 'Idle']);
const KNOWN_CONDITIONS = Object.freeze(['fresh', 'reused']);
const KNOWN_COMPARISON_STATUS = Object.freeze(['COMPLETED', 'DIAGNOSTIC_NONQUALIFYING']);
const KNOWN_CELL_STATUS = Object.freeze(['OBSERVED_MATCHED_WRITE_PAIR', 'NONQUALIFYING']);
const KNOWN_IO_QUALIFICATION = Object.freeze(['CLASSIC_TRACED_COMPLETE', 'INCOMPLETE', 'NOT_MEASURED']);
const KNOWN_SYSCALL_STATUS = Object.freeze(['COMPLETE', 'INCOMPLETE', 'NOT_MEASURED']);
const KNOWN_TRACE_STATUS = Object.freeze(['REGISTERED', 'UNREGISTERED']);
const KNOWN_MEASUREMENT_STATUS = Object.freeze(['COMPLETE', 'INCOMPLETE']);
const KNOWN_ARCHITECTURES = Object.freeze(['x86_64', 'amd64', 'arm64', 'aarch64', 'armv7l']);
const KNOWN_REFERENCE_BOARD = 'Raspberry Pi 3B/4-class';
const KNOWN_NATIVE_ADMISSION_REASON = 'UNMET_HELD: Control comparison establishes legacy fold/oracle/transport equivalence only; not routine native candidate admission';
const ALLOWED_ROLES = Object.freeze(['source', 'witness', 'sharedAuthorityDb', 'staging', 'metadata']);
const MTU_MAX = 1280;
const MTU_DEFAULT = 1280;
const TARGET_KEYS = Object.freeze(['architecture', 'referenceBoard', 'mtu', 'docsReference', 'sourceHostArchitecture']);

const BOARD_SUPPORT = Object.freeze({
  boardClass: KNOWN_REFERENCE_BOARD,
  docsReference: 'docs/hardware/bom.md',
  releaseArchitectures: Object.freeze(['amd64', 'arm64']),
  architectureParity: 'DOCUMENTED'
});

const EXPLICITLY_UNMEASURED = Object.freeze({
  engineBlockDedupMaterialization: UNMEASURED,
  targetCpu: UNMEASURED,
  defaultRuntimeIo: UNMEASURED,
  physicalSourceIo: UNMEASURED,
  namespaceChildCpuRss: UNMEASURED,
  engineExecSubtrees: UNMEASURED,
  authOutboxWorkflowCost: UNMEASURED,
  assignmentMachineWorkflowCost: UNMEASURED
});

const CAVEATS = Object.freeze([
  'Constant labels describe documented configuration; they are not an immutability or adoption claim.',
  'Correctness values are the receipt\'s own REPORTED claims, not independently verified truth.',
  'Comparison and cost receipts are diagnostic report inputs and grant no authority or capability.',
  'Restic and Borg are retained unranked; no engine, encryption, format or passphrase is adopted.'
]);

// Delta-able metric fields. CPU/wall and logical observations are non-negative; the
// paired delta is a signed difference and may legitimately be negative. IO deltas are
// only produced when both sides are COMPLETE syscall traces AND the cell is a
// CLASSIC_TRACED_COMPLETE qualification, matching the producer's IO gate.
const DELTA_CPU_FIELDS = Object.freeze(['wallDurationMs', 'rootCpuMs', 'userCpuMs', 'systemCpuMs']);
const DELTA_LOGICAL_FIELDS = Object.freeze(['logicalBytes', 'logicalHashedBytes']);
const DELTA_IO_FIELDS = Object.freeze([
  ['sourceReadsBytes', 'syscallSourceReadsBytes'],
  ['sourceWritesBytes', 'syscallSourceWritesBytes'],
  ['witnessReadsBytes', 'syscallWitnessReadsBytes'],
  ['witnessWritesBytes', 'syscallWitnessWritesBytes'],
  ['sharedAuthorityDbReadsBytes', 'syscallSharedAuthorityDbReadsBytes'],
  ['sharedAuthorityDbWritesBytes', 'syscallSharedAuthorityDbWritesBytes'],
  ['stagingWritesBytes', 'syscallStagingWritesBytes']
]);
const ALL_DELTA_FIELDS = Object.freeze([
  ...DELTA_CPU_FIELDS, ...DELTA_LOGICAL_FIELDS, ...DELTA_IO_FIELDS.map(([name]) => name)
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeNonNegative(value) {
  return (typeof value === 'number' && Number.isFinite(value) && value >= 0) ? value : null;
}

function safeInteger(value) {
  return (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) ? value : null;
}

function safeBoolean(value) {
  return typeof value === 'boolean' ? value : null;
}

function knownValue(value, allowed) {
  return (typeof value === 'string' && allowed.includes(value)) ? value : null;
}

function safeCommit(value) {
  return (typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)) ? value : null;
}

function safeDigest(value) {
  return (typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)) ? value : null;
}

function safeIso(value) {
  return (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) && Number.isFinite(Date.parse(value)))
    ? value
    : null;
}

// Relative documentation reference only; absolute or traversal paths are rejected.
function safeDocsRef(value) {
  if (typeof value !== 'string' || !/^docs\/[A-Za-z0-9._/-]+$/.test(value) || value.includes('..')) return null;
  return value;
}

function safeOrdinal(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const num = Number(value);
    return Number.isSafeInteger(num) ? num : null;
  }
  return null;
}

function readEngineList(rawEngines) {
  const supported = [];
  let refusedEngineCount = 0;
  const list = Array.isArray(rawEngines) ? rawEngines : [];
  for (const raw of list) {
    if (typeof raw === 'string' && SUPPORTED_ENGINES.includes(raw)) {
      if (!supported.includes(raw)) supported.push(raw);
    } else {
      refusedEngineCount += 1;
    }
  }
  return { supported, refusedEngineCount };
}

function readIoRole(role, complete) {
  if (!isPlainObject(role)) return null;
  return {
    readBytes: complete ? safeNonNegative(role.readBytes) : null,
    writeBytes: complete ? safeNonNegative(role.writeBytes) : null,
    readCalls: safeInteger(role.readCalls ?? role.readsCount),
    writeCalls: safeInteger(role.writeCalls ?? role.writesCount),
    metadataCalls: safeInteger(role.metadataCalls)
  };
}

// Allowlisted projection of the actual ioSummary shape (roles read/write bytes/calls).
function readIoSummary(raw) {
  if (!isPlainObject(raw)) return UNMEASURED;
  const complete = raw.status === 'COMPLETE';
  const roles = {};
  for (const name of ALLOWED_ROLES) {
    roles[name] = readIoRole(raw.buckets?.[name] || raw.roles?.[name], complete);
  }
  return {
    status: complete ? 'COMPLETE' : (raw.status === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'INCOMPLETE'),
    roles,
    otherReadsBytes: complete ? safeNonNegative(raw.otherReadsBytes) : null,
    otherWritesBytes: complete ? safeNonNegative(raw.otherWritesBytes) : null,
    lockingCalls: safeInteger(raw.lockingCalls),
    syncCalls: safeInteger(raw.syncCalls),
    directoryCalls: safeInteger(raw.directoryCalls)
  };
}

function readEngineCut(rawCut) {
  const cut = isPlainObject(rawCut) ? rawCut : {};
  const engines = {};
  const rawEngines = isPlainObject(cut.engines) ? cut.engines : {};
  for (const engine of SUPPORTED_ENGINES) {
    const res = rawEngines[engine];
    if (!isPlainObject(res)) continue;
    engines[engine] = {
      status: REPORTED,
      tablesChecked: safeInteger(res.tablesChecked),
      filesChecked: safeInteger(res.filesChecked),
      matched: safeBoolean(res.matched),
      sourceDenied: safeBoolean(res.sourceDenied)
    };
  }
  let refusedEngineCount = 0;
  for (const key of Object.keys(rawEngines)) if (!SUPPORTED_ENGINES.includes(key)) refusedEngineCount += 1;
  return {
    ordinal: safeOrdinal(cut.ordinal),
    componentCutSha256: safeDigest(cut.componentCutSha256),
    verified: safeBoolean(cut.verified),
    engines,
    refusedEngineCount
  };
}

// Only known cut names are read; arbitrary/__proto__/constructor keys are ignored.
function readControlCuts(rawCuts) {
  const cuts = {};
  if (!isPlainObject(rawCuts)) return cuts;
  for (const name of KNOWN_CUTS) {
    if (rawCuts[name] === undefined) continue;
    cuts[name] = readEngineCut(rawCuts[name]);
  }
  return cuts;
}

function readExactIds(rawExactIds, supported) {
  if (!isPlainObject(rawExactIds)) return {};
  const out = {};
  for (const engine of supported) {
    const entry = rawExactIds[engine];
    if (!isPlainObject(entry)) continue;
    out[engine] = {
      c1AppNativeId: safeDigest(entry.c1AppNativeId),
      c1MediaNativeId: safeDigest(entry.c1MediaNativeId),
      c2AppNativeId: safeDigest(entry.c2AppNativeId),
      c2MediaNativeId: safeDigest(entry.c2MediaNativeId)
    };
  }
  return out;
}

// Accept either the runner's sanitized wrapper (controlComparison) or a raw control
// comparison receipt that self-identifies with the exact comparisonType. Arbitrary
// receipt-shaped JSON is never treated as a control comparison.
function resolveControl(comparison) {
  if (isPlainObject(comparison.controlComparison)) return comparison.controlComparison;
  if (comparison.comparisonType === 'COMPONENT_LEGACY_CONTROL_COMPARISON') return comparison;
  return {};
}

function buildQualification(comparison) {
  const incomingFullPoint = comparison.fullPointAdmission === true;
  const incomingAdmitted = comparison.nativeAdmissionStatus === 'ADMITTED';
  return {
    nativeAdmissionStatus: 'BLOCKED',
    fullPointAdmission: false,
    qualifiedPipeline: false,
    sourceQualified: false,
    completeness: 'NOT_F_COMPLETE',
    reason: knownValue(comparison.nativeAdmissionReason, [KNOWN_NATIVE_ADMISSION_REASON]),
    incomingClaimIgnored: incomingFullPoint || incomingAdmitted
  };
}

function buildProvenance(comparison, cost) {
  const sp = isPlainObject(comparison.sourceProvenance) ? comparison.sourceProvenance : {};
  const cp = isPlainObject(cost?.sourceProvenance) ? cost.sourceProvenance : {};
  const disposition = knownValue(comparison.provenanceDisposition, ['QUALIFYING_PROVENANCE', 'NONQUALIFYING_PROVENANCE']);
  const injected = safeBoolean(sp.injected);
  return {
    comparison: {
      status: knownValue(comparison.status, KNOWN_COMPARISON_STATUS),
      disposition,
      unitMode: safeBoolean(comparison.unitMode),
      injected,
      provenanceLabel: (injected === true || disposition === 'NONQUALIFYING_PROVENANCE') ? 'DIAGNOSTIC_INJECTED' : REPORTED
    },
    sourceProvenance: {
      headCommit: safeCommit(sp.headCommit),
      sourceDigest: safeDigest(sp.sourceDigest),
      fileCount: safeInteger(sp.fileCount),
      injected,
      dirty: safeBoolean(sp.dirty),
      codeUnchanged: safeBoolean(sp.codeUnchanged),
      disposition
    },
    costProvenance: {
      sourceDigest: safeDigest(cp.sourceDigest),
      headCommit: safeCommit(cp.head?.commit) || safeCommit(cp.headCommit),
      codeUnchanged: safeBoolean(cp.codeUnchanged),
      authoritativeIdentity: knownValue(cp.authoritativeIdentity, ['HEAD_AND_CODE_TREE', 'CODE_TREE_DIGEST']),
      algorithm: knownValue(cp.algorithm, ['sha256-root-relative-v2+scope', 'sha256-root-relative-v2']),
      fileCount: safeInteger(cp.fileCount)
    }
  };
}

function buildCorrectness(comparison) {
  const control = resolveControl(comparison);
  const { supported, refusedEngineCount } = readEngineList(control.engine);
  return {
    granularity: 'ENGINE_X_CUT',
    reported: true,
    verification: NOT_INDEPENDENTLY_VERIFIED,
    measurement: REPORTED,
    tablesChecked41: safeInteger(control.tablesChecked41),
    typedBytesMatched: safeBoolean(control.typedBytesMatched),
    legacyClassARootsMatched: safeBoolean(control.legacyClassARootsMatched),
    earlierCutVerifiedAfterLaterCut: safeBoolean(control.earlierCutVerifiedAfterLaterCut),
    componentCapsVerified: safeBoolean(comparison.componentCapsVerified),
    engines: supported,
    refusedEngineCount,
    exactIDs: readExactIds(control.exactIDs, supported),
    cuts: readControlCuts(control.cuts)
  };
}

// Engine×cut cost is deliberately UNMEASURED: the cost receipt is a workflow×scale
// aggregate and per-engine cost cannot be ascribed without fabricating a grid.
function buildEngineCost(comparison) {
  const control = resolveControl(comparison);
  const { supported, refusedEngineCount } = readEngineList(control.engine);
  return {
    granularity: 'ENGINE_X_CUT',
    measurement: UNMEASURED,
    perEngine: supported.map(engine => ({ engine, cost: UNMEASURED })),
    refusedEngineCount,
    note: 'Cost receipt is a workflow×scale aggregate; per-engine cost is not derivable and is left UNMEASURED'
  };
}

function readRecords(raw) {
  if (!isPlainObject(raw)) return UNMEASURED;
  return {
    deltaOperations: safeInteger(raw.deltaOperations),
    dbEventsAdded: safeInteger(raw.dbEventsAdded),
    fileAppended: safeInteger(raw.fileAppended),
    purposeUpdated: safeInteger(raw.purposeUpdated),
    profilePut: safeInteger(raw.profilePut),
    publicIntentBytes: safeInteger(raw.publicIntentBytes),
    witnessBytesRead: safeInteger(raw.witnessBytesRead)
  };
}

function readWindow(raw) {
  if (!isPlainObject(raw)) return UNMEASURED;
  return {
    durationMs: safeNonNegative(raw.durationMs),
    logicalBytes: safeNonNegative(raw.logicalBytes)
  };
}

function readIdleWindow(raw) {
  if (!isPlainObject(raw)) return UNMEASURED;
  const fields = {};
  const coverage = {};
  for (const name of [...DELTA_CPU_FIELDS, 'logicalBytes']) {
    fields[name] = safeNonNegative(raw[name]);
    coverage[name] = fields[name] === null ? UNMEASURED : MEASURED;
  }
  return { ...fields, durationMs: fields.wallDurationMs, coverage };
}

// Projects one variant's actual write-window shape with per-field coverage. A single
// numeric wall value on both sides is NOT a complete pair of all metrics.
function readWorkflowVariant(raw) {
  if (!isPlainObject(raw)) {
    return { measurement: UNMEASURED, variant: null, syscallStatus: null, cumulativeMaxRssKb: UNMEASURED, fields: {}, coverage: {}, startupHealth: UNMEASURED, witnessRead: UNMEASURED, idleWindow: UNMEASURED, records: UNMEASURED };
  }
  const ww = isPlainObject(raw.writeWindow) ? raw.writeWindow : {};
  const fields = {};
  const coverage = {};
  const set = (name, value) => {
    fields[name] = value;
    coverage[name] = value === null ? UNMEASURED : MEASURED;
  };
  for (const field of DELTA_CPU_FIELDS) set(field, safeNonNegative(ww[field]));
  for (const field of DELTA_LOGICAL_FIELDS) set(field, safeNonNegative(ww[field]));
  for (const [name, source] of DELTA_IO_FIELDS) set(name, ww.syscallStatus === 'COMPLETE' ? safeNonNegative(ww[source]) : null);
  const coreFields = [...DELTA_CPU_FIELDS, ...DELTA_LOGICAL_FIELDS];
  const measuredCore = coreFields.filter(field => coverage[field] === MEASURED).length;
  const measurement = measuredCore === 0 ? UNMEASURED : (measuredCore === coreFields.length ? MEASURED : PARTIAL);
  return {
    measurement,
    variant: knownValue(raw.variant, ['bare', 'coupled']),
    syscallStatus: knownValue(ww.syscallStatus, KNOWN_SYSCALL_STATUS),
    cumulativeMaxRssKb: [UNMEASURED, 'NOT_MEASURED'].includes(raw.cumulativeMaxRssKb) ? UNMEASURED : safeNonNegative(raw.cumulativeMaxRssKb),
    fields,
    coverage,
    startupHealth: readStartupHealth(raw.startupHealth),
    witnessRead: readWindow(raw.witnessRead),
    idleWindow: readIdleWindow(raw.idleWindow),
    records: readRecords(raw.records)
  };
}

function readStartupHealth(raw) {
  if (!isPlainObject(raw)) return UNMEASURED;
  const durationMs = safeNonNegative(raw.durationMs);
  const rootCpuMs = safeNonNegative(raw.rootCpuMs);
  if (durationMs === null && rootCpuMs === null) return UNMEASURED;
  return { durationMs, rootCpuMs };
}

function readParentSetup(raw) {
  if (!isPlainObject(raw)) return UNMEASURED;
  return {
    wallMs: safeNonNegative(raw.wallMs),
    userCpuMs: safeNonNegative(raw.userCpuMs),
    systemCpuMs: safeNonNegative(raw.systemCpuMs),
    syscall: knownValue(raw.syscall, ['UNKNOWN', 'COMPLETE', 'INCOMPLETE', 'NOT_MEASURED'])
  };
}

function pairedDelta(bareValue, coupledValue) {
  return (typeof bareValue === 'number' && typeof coupledValue === 'number') ? coupledValue - bareValue : null;
}

function buildWorkflowCell(raw, index, seen) {
  const scale = safeInteger(raw.scale);
  const condition = knownValue(raw.processCondition, KNOWN_CONDITIONS);
  const expectedCellId = (scale !== null && scale > 0 && condition) ? `${scale}-${condition}` : null;
  if (expectedCellId === null || raw.cellId !== expectedCellId) {
    return { index, status: 'INVALID_CELL', reason: 'INVALID_SCALE_OR_CELL_FORMAT' };
  }
  if (seen.has(expectedCellId)) {
    return { index, status: 'DUPLICATE_CELL', reason: 'DUPLICATE_SCALE_CONDITION' };
  }
  seen.add(expectedCellId);

  const bare = readWorkflowVariant(raw.bare);
  const coupled = readWorkflowVariant(raw.coupled);
  const ioQualification = knownValue(raw.ioQualification, KNOWN_IO_QUALIFICATION);
  const ioAllowed = bare.syscallStatus === 'COMPLETE' && coupled.syscallStatus === 'COMPLETE' && ioQualification === 'CLASSIC_TRACED_COMPLETE';

  const signedDelta = {};
  for (const field of DELTA_CPU_FIELDS) signedDelta[field] = pairedDelta(bare.fields[field], coupled.fields[field]);
  for (const field of DELTA_LOGICAL_FIELDS) signedDelta[field] = pairedDelta(bare.fields[field], coupled.fields[field]);
  for (const [name] of DELTA_IO_FIELDS) signedDelta[name] = ioAllowed ? pairedDelta(bare.fields[name], coupled.fields[name]) : null;

  const fieldCoverage = {};
  let measuredCount = 0;
  for (const field of ALL_DELTA_FIELDS) {
    const measured = signedDelta[field] !== null;
    fieldCoverage[field] = measured ? MEASURED : UNMEASURED;
    if (measured) measuredCount += 1;
  }

  return {
    index,
    scale,
    condition,
    cellId: expectedCellId,
    status: knownValue(raw.status, KNOWN_CELL_STATUS),
    ioQualification,
    fieldCoverage,
    pairedFieldCoverage: { measured: measuredCount, total: ALL_DELTA_FIELDS.length },
    measurement: measuredCount === 0 ? UNMEASURED : (measuredCount === ALL_DELTA_FIELDS.length ? MEASURED : PARTIAL),
    parentSetup: readParentSetup(raw.parentSetup),
    traceArtifacts: readTraceArtifacts(isPlainObject(raw.traceArtifacts) ? raw.traceArtifacts : {}),
    bare,
    coupled,
    signedDelta: { ...signedDelta, clamped: false, source: 'RECOMPUTED_FROM_BARE_COUPLED' },
    processEnvelopesNonAdditive: condition === 'reused'
  };
}

function buildWorkflow(cost, controlScales) {
  if (!isPlainObject(cost)) {
    return {
      granularity: 'WORKFLOW_X_SCALE', measurement: UNMEASURED, cells: [], scales: [], invalidCellCount: 0, duplicateCellCount: 0,
      crossScaleEngineReconstruction: { status: UNMEASURED, reason: 'CONTROL_SINGLE_SOURCE_DATASET' },
      note: 'No cost receipt supplied'
    };
  }
  const rawCells = Array.isArray(cost.cells) ? cost.cells : [];
  const cells = [];
  const scales = [];
  const seen = new Set();
  let invalidCellCount = 0;
  let duplicateCellCount = 0;
  rawCells.forEach((raw, index) => {
    if (!isPlainObject(raw)) return;
    const cell = buildWorkflowCell(raw, index, seen);
    if (cell.status === 'INVALID_CELL') invalidCellCount += 1;
    if (cell.status === 'DUPLICATE_CELL') duplicateCellCount += 1;
    if (cell.status !== 'INVALID_CELL' && cell.status !== 'DUPLICATE_CELL' && !scales.includes(cell.scale)) scales.push(cell.scale);
    cells.push(cell);
  });
  const controlScaleCount = Array.isArray(controlScales) ? controlScales.filter(value => safeInteger(value) !== null).length : 0;
  return {
    granularity: 'WORKFLOW_X_SCALE',
    measurement: cells.some(cell => cell.measurement === MEASURED) ? MEASURED : (cells.some(cell => cell.measurement === PARTIAL) ? PARTIAL : UNMEASURED),
    scales,
    cells,
    invalidCellCount,
    duplicateCellCount,
    // Cross-scale engine reconstruction has no per-engine×scale cost data in this lane.
    crossScaleEngineReconstruction: {
      status: UNMEASURED,
      reason: controlScaleCount <= 1 ? 'CONTROL_SINGLE_SOURCE_DATASET' : 'NO_PER_ENGINE_SCALE_COST_DATA'
    }
  };
}

// The pilot paired-cost receipt does not carry these aggregate metadata counters.
// Missing values stay UNMEASURED; supplied foreign counters are REPORTED, not measured.
function buildPortableMetadata(cost) {
  const src = isPlainObject(cost) ? cost : {};
  const accounted = safeNonNegative(src.accountedMetadataBytesIncludingSeed);
  const seed = safeNonNegative(src.seedCaptureOutputBytes);
  const delta = safeNonNegative(src.deltaCaptureOutputBytes);
  const anyPresent = accounted !== null || seed !== null || delta !== null;
  return {
    measurement: anyPresent ? REPORTED : UNMEASURED,
    accountedMetadataBytesIncludingSeed: accounted !== null ? accounted : UNMEASURED,
    seedCaptureOutputBytes: seed !== null ? seed : UNMEASURED,
    deltaCaptureOutputBytes: delta !== null ? delta : UNMEASURED,
    availability: anyPresent ? 'PRESENT_IN_RECEIPT' : 'NOT_PRESENT_IN_PILOT_PAIRED_COST_RECEIPT',
    note: 'Logical metadata/output counters only; not source syscall bytes'
  };
}

function readTraceArtifacts(raw) {
  const out = {};
  for (const variant of ['bare', 'coupled']) {
    const v = isPlainObject(raw[variant]) ? raw[variant] : null;
    if (!v) continue;
    const write = isPlainObject(v.write) ? v.write : {};
    out[variant] = {
      writeStatus: knownValue(write.status, KNOWN_TRACE_STATUS),
      writeMeasurementStatus: knownValue(write.measurement?.measurementStatus, KNOWN_MEASUREMENT_STATUS),
      writeProcessPresent: isPlainObject(write.process),
      reusedProcessEnvelopesNonAdditive: safeBoolean(v.reusedProcessEnvelopesNonAdditive)
    };
  }
  return out;
}

// This report has NO independent namespace closure. FULL is never claimed from the mere
// presence of rootTotals/unassignedIo objects; coverage stays UNMEASURED/PARTIAL_ROOT_ONLY
// and reused/non-additive envelopes are reported per cell, not inferred from one cell.
function buildStartupUnassigned(cost, workflow) {
  const src = isPlainObject(cost) ? cost : {};
  const acceptedCells = workflow.cells.filter(cell => cell.status !== 'INVALID_CELL' && cell.status !== 'DUPLICATE_CELL');
  const cells = [];
  for (const cell of acceptedCells) {
    cells.push({
      scale: cell.scale,
      condition: cell.condition,
      startupHealth: { bare: cell.bare.startupHealth, coupled: cell.coupled.startupHealth },
      parentSetup: cell.parentSetup,
      traceArtifacts: cell.traceArtifacts,
      reusedProcessEnvelopesNonAdditive: cell.processEnvelopesNonAdditive
    });
  }
  const rootTotals = readIoSummary(src.rootTotals);
  const unassignedIo = readIoSummary(src.unassignedIo ?? src.phaseAttributions?.unassigned);
  const rootComplete = isPlainObject(rootTotals) && rootTotals.status === 'COMPLETE';
  return {
    measurement: cells.length > 0 ? REPORTED : UNMEASURED,
    cells,
    rootTotals: rootTotals === UNMEASURED ? UNMEASURED : rootTotals,
    unassignedIo: unassignedIo === UNMEASURED ? UNMEASURED : unassignedIo,
    namespaceCoverage: rootComplete ? 'PARTIAL_ROOT_ONLY' : UNMEASURED,
    namespaceClosure: 'NOT_INDEPENDENTLY_ESTABLISHED',
    note: 'Per-cell reported startup/setup/trace scope only; no independent namespace closure and no FULL claim'
  };
}

function buildRetention() {
  return {
    engines: SUPPORTED_ENGINES.map(name => ({ name, retained: true, performanceRanking: 'NOT_RANKED', adoption: 'NONE' })),
    note: 'Restic and Borg retained unranked; no engine, encryption, format or passphrase adoption'
  };
}

function buildTarget(targetContext) {
  if (targetContext !== null && targetContext !== undefined && !isPlainObject(targetContext)) {
    throw new TypeError('targetContext must be a plain object when supplied');
  }
  const t = isPlainObject(targetContext) ? targetContext : {};
  for (const key of Object.keys(t)) {
    // Do not echo the offending key: it may itself be a path-bearing label.
    if (!TARGET_KEYS.includes(key)) throw new TypeError('targetContext contains a non-allowlisted key');
  }
  if (t.mtu !== undefined && (typeof t.mtu !== 'number' || !Number.isSafeInteger(t.mtu) || t.mtu <= 0 || t.mtu > MTU_MAX)) {
    throw new RangeError(`targetContext.mtu must be a positive integer <= ${MTU_MAX}`);
  }
  if (t.docsReference !== undefined && safeDocsRef(t.docsReference) === null) {
    throw new TypeError('targetContext.docsReference must be a relative docs/ reference');
  }
  if (t.architecture !== undefined && knownValue(t.architecture, KNOWN_ARCHITECTURES) === null) {
    throw new TypeError('targetContext.architecture must be a known architecture enum');
  }
  if (t.sourceHostArchitecture !== undefined && knownValue(t.sourceHostArchitecture, KNOWN_ARCHITECTURES) === null) {
    throw new TypeError('targetContext.sourceHostArchitecture must be a known architecture enum');
  }
  if (t.referenceBoard !== undefined && t.referenceBoard !== KNOWN_REFERENCE_BOARD) {
    throw new TypeError('targetContext.referenceBoard must be the documented reference board');
  }
  const sourceHost = knownValue(t.sourceHostArchitecture, KNOWN_ARCHITECTURES);
  return {
    architecture: knownValue(t.architecture, KNOWN_ARCHITECTURES),
    referenceBoard: t.referenceBoard === KNOWN_REFERENCE_BOARD ? KNOWN_REFERENCE_BOARD : null,
    mtu: typeof t.mtu === 'number' ? t.mtu : MTU_DEFAULT,
    docsReference: safeDocsRef(t.docsReference),
    boardSupport: BOARD_SUPPORT,
    // Host identity is only claimed when actually supplied; never hardcoded or derived
    // from the receipt. The current test process is distinguished from the receipt.
    measurementHost: sourceHost || UNMEASURED,
    measurementHostProvenance: sourceHost ? 'DECLARED_INPUT' : UNMEASURED,
    currentProcessArchitecture: process.arch,
    receiptMeasurementHost: UNMEASURED,
    targetPerformance: UNMEASURED,
    note: 'Reference-board performance is UNMEASURED on this host; no Pi3B/4 numbers are extrapolated'
  };
}

function buildComparisonProfile({ comparisonReceipt, costReceipt = null, targetContext = null } = {}) {
  if (!isPlainObject(comparisonReceipt)) {
    throw new TypeError('comparisonReceipt plain object is required');
  }
  const cost = isPlainObject(costReceipt) ? costReceipt : null;
  const workflow = buildWorkflow(cost, comparisonReceipt.scales);
  const profile = {
    profileType: PROFILE_TYPE,
    version: PROFILE_VERSION,
    generatedAt: safeIso(comparisonReceipt.generatedAt) || safeIso(cost?.generatedAt),
    disposition: DIAGNOSTIC,
    qualification: buildQualification(comparisonReceipt),
    provenance: buildProvenance(comparisonReceipt, cost),
    correctness: buildCorrectness(comparisonReceipt),
    engineCost: buildEngineCost(comparisonReceipt),
    workflow,
    portableMetadata: buildPortableMetadata(cost),
    startupUnassigned: buildStartupUnassigned(cost, workflow),
    explicitlyUnmeasured: { ...EXPLICITLY_UNMEASURED },
    retention: buildRetention(),
    target: buildTarget(targetContext),
    caveats: [...CAVEATS]
  };
  return deepFreeze(profile);
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key]);
    return out;
  }
  return value;
}

// Deterministic serialization for stable comparison/profile hashing.
function stableJson(value) {
  return JSON.stringify(sortKeysDeep(value));
}

module.exports = {
  PROFILE_TYPE,
  PROFILE_VERSION,
  UNMEASURED,
  SUPPORTED_ENGINES,
  EXPLICITLY_UNMEASURED,
  BOARD_SUPPORT,
  buildComparisonProfile,
  stableJson,
  deepFreeze
};
