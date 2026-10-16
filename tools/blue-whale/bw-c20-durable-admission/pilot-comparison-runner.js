'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { verifyBinary, RESTIC_SHA256, BORG_SHA256 } = require('../bw-c20-synthetic-evaluation/engines');
const { isBwrapAvailable } = require('./restore-child');
const { createCoupledCostFixture } = require('./pilot-cost-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('./pilot-context');
const { captureTrustedSeed } = require('./pilot-component-seed');
const { stageComponentDelta } = require('./pilot-component-stage');
const { verifyComponentDelta, isVerifiedCut, getVerifiedCutProvenance } = require('./pilot-component-verify');
const { runPairedPilotCosts } = require('./pilot-costs');
const { captureSourceProvenance, writeSourceManifest, DEFAULT_BOUNDED_ROOTS } = require('./qualification-source-provenance');
const { canonicalJson, IntegrationContractError } = require('./contracts');
const { bridgeSeedToControl, bridgeCutDeltaToControl } = require('./pilot-comparison-bridge');
const { freezePilotControlSourceOracle } = require('./pilot-control-oracle');
const { runPilotControlComparison } = require('./pilot-control-runner');
const { createPilotControlMeter } = require('./pilot-control-meter');

const DEFAULT_SCALES = [128, 512, 2048];
const CANONICAL_REPO_ROOT = path.resolve(__dirname, '../../..');

function meterSync(meter, name, metadata, fn) {
  if (!meter) return fn();
  meter.startPhase(name, { metadata });
  const result = fn();
  meter.endPhase(name);
  return result;
}

function assertIdleComponentCut(verifiedCut) {
  const provenance = getVerifiedCutProvenance(verifiedCut);
  const candidate = provenance?.candidate;
  if (!candidate) {
    throw new IntegrationContractError('IDLE_CUT_UNVERIFIED', 'Idle cut must be an independently verified component cut');
  }
  const authorityIdle = canonicalJson(candidate.authority.after) === canonicalJson(candidate.authority.through) &&
    candidate.authority.fragment === null;
  const filesIdle = canonicalJson(candidate.files.after) === canonicalJson(candidate.files.through) &&
    candidate.files.fragment === null;
  const metadataOnly = Array.isArray(candidate.new_objects) &&
    candidate.new_objects.every(obj => obj.role === 'descriptor');
  if (!authorityIdle || !filesIdle || !metadataOnly) {
    throw new IntegrationContractError(
      'IDLE_CUT_NOT_IDLE',
      'Idle cut must have equal authority/file cursors, no payload fragments and metadata-only new objects'
    );
  }
  return true;
}

function validatePreflightTools(toolsDir, engines = ['restic', 'borg']) {
  if (!toolsDir || typeof toolsDir !== 'string') {
    throw new IntegrationContractError('TOOLS_DIR_REQUIRED', 'toolsDir string path required for native comparison');
  }
  const resolvedTools = path.resolve(toolsDir);
  if (!fs.existsSync(resolvedTools)) {
    throw new IntegrationContractError('TOOLS_DIR_MISSING', `toolsDir does not exist: ${resolvedTools}`);
  }
  const activeEngines = Array.isArray(engines) ? engines : [engines];
  if (activeEngines.includes('restic')) verifyBinary(path.join(resolvedTools, 'restic'), RESTIC_SHA256);
  if (activeEngines.includes('borg')) verifyBinary(path.join(resolvedTools, 'borg'), BORG_SHA256);
  if (!isBwrapAvailable()) {
    throw new IntegrationContractError('BWRAP_UNAVAILABLE', 'Native proof requires bubblewrap (bwrap) for isolation; unisolated execution is forbidden');
  }
  return resolvedTools;
}

function captureGitHeadCommit(dependencies = {}) {
  if (typeof dependencies.mockHead === 'string' && dependencies.mockHead) return dependencies.mockHead;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: CANONICAL_REPO_ROOT, encoding: 'utf8' }).trim();
  } catch (err) {
    throw new Error(`Failed to obtain git HEAD commit: ${err.message}`);
  }
}

function assertExclusiveOwnedRoot(root) {
  const resolved = path.resolve(root);
  if (fs.existsSync(resolved)) {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new IntegrationContractError('SCRATCH_ROOT_INVALID', `Scratch root must be a regular directory: ${resolved}`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new IntegrationContractError('SCRATCH_ROOT_FOREIGN', `Scratch root owner must match caller UID: ${resolved}`);
    }
    if ((st.mode & 0o777) !== 0o700) {
      throw new IntegrationContractError('SCRATCH_ROOT_MODE', `Scratch root must be exact 0700: ${resolved}`);
    }
    if (fs.readdirSync(resolved).length) {
      throw new IntegrationContractError('SCRATCH_ROOT_NOT_EMPTY', `Scratch root must be fresh/empty: ${resolved}`);
    }
    return resolved;
  }
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  return resolved;
}

function captureSourceClosure(dependencies = {}) {
  const injected = typeof dependencies.mockHead === 'string' && dependencies.mockHead;
  const provenanceFn = typeof dependencies.captureProvenance === 'function' ? dependencies.captureProvenance : captureSourceProvenance;
  const gitRunner = typeof dependencies.gitRunner === 'function'
    ? dependencies.gitRunner
    : (args, opts) => execFileSync('git', args, opts);
  const prov = provenanceFn();
  const dirtyPaths = Array.isArray(prov?.scope) && prov.scope.length ? prov.scope : DEFAULT_BOUNDED_ROOTS;
  let headCommit;
  let dirty = false;
  if (injected) {
    headCommit = dependencies.mockHead;
  } else {
    headCommit = gitRunner(['rev-parse', 'HEAD'], { cwd: CANONICAL_REPO_ROOT, encoding: 'utf8' }).trim();
    const status = gitRunner(['status', '--porcelain', '--', ...dirtyPaths], { cwd: CANONICAL_REPO_ROOT, encoding: 'utf8' }).trim();
    dirty = status.length > 0;
  }
  return Object.freeze({
    injected: Boolean(injected),
    headCommit,
    dirty,
    sourceDigest: prov.sourceDigest,
    fileCount: prov.fileCount,
    manifest: prov.manifest || null
  });
}

async function executeWorkloadAndProfileDelete({ fixture, terrariumId }) {
  await fixture.applyWorkload(2);
  const residentArchived = `resident-${terrariumId}-archived`;
  const profPath = path.join(fixture.roots.R, terrariumId, `${residentArchived}.json`);
  if (fs.existsSync(profPath)) {
    const currentDoc = JSON.parse(fs.readFileSync(profPath, 'utf8'));
    await fixture.cohort.deleteProfile({
      transactionId: 'tx-workload-del-2',
      terrariumId,
      residentId: residentArchived,
      contextEpoch: fixture.cohort.registry.contexts[terrariumId],
      expectedRevision: currentDoc.revision
    });
  }
}

async function runComponentCutsLifecycle({
  fixture,
  dbContext,
  fileContext,
  seedRef,
  componentStaging,
  controlRoot,
  seedTables,
  seedFiles,
  terrariumId,
  meter = null
}) {
  const source = { dbLedger: fixture.ledger, fileCohort: fixture.cohort };
  const staging1 = path.join(componentStaging, 'cut-1');
  const staging2 = path.join(componentStaging, 'cut-2');
  const staging3 = path.join(componentStaging, 'cut-3');

  await fixture.applyWorkload(1);
  const candidate1 = stageComponentDelta({
    dbContext, fileContext, source, parentVerifiedCut: null, ownedStagingRoot: staging1, verifiedSeed: seedRef
  });
  const verifiedCut1 = meterSync(meter, 'control-full-history-hash', { cutOrdinal: '1' }, () => verifyComponentDelta({
    candidate: candidate1, parentVerifiedCut: null, stagingRoot: staging1
  }));
  const c1Control = meterSync(meter, 'legacy-view-materialization', { cutOrdinal: '1' }, () => bridgeCutDeltaToControl({
    verifiedCut: verifiedCut1, candidate: candidate1, source, seedTables, seedFiles,
    controlRoot: path.join(controlRoot, 'c1'), parentControlView: null
  }));

  const c1Oracle = freezePilotControlSourceOracle({
    db: fixture.db, dbPath: fixture.dbPath, roots: fixture.roots, registry: fixture.cohort.registry,
    journalRoot: fixture.journalRoot, seal: c1Control.controlView.seal, materialize: false
  });
  c1Control.controlView.oracleSnapshot = c1Oracle;
  c1Control.controlView.cutOrdinal = 1;

  await executeWorkloadAndProfileDelete({ fixture, terrariumId });
  const candidate2 = stageComponentDelta({
    dbContext, fileContext, source, parentVerifiedCut: verifiedCut1, ownedStagingRoot: staging2, verifiedSeed: seedRef
  });
  const verifiedCut2 = meterSync(meter, 'control-full-history-hash', { cutOrdinal: '2' }, () => verifyComponentDelta({
    candidate: candidate2, parentVerifiedCut: verifiedCut1, stagingRoot: staging2
  }));
  const c2Control = meterSync(meter, 'legacy-view-materialization', { cutOrdinal: '2' }, () => bridgeCutDeltaToControl({
    verifiedCut: verifiedCut2, candidate: candidate2, source, seedTables: null, seedFiles: [],
    controlRoot: path.join(controlRoot, 'c2'), parentControlView: c1Control.controlView
  }));

  const c2Oracle = freezePilotControlSourceOracle({
    db: fixture.db, dbPath: fixture.dbPath, roots: fixture.roots, registry: fixture.cohort.registry,
    journalRoot: fixture.journalRoot, seal: c2Control.controlView.seal, materialize: false
  });
  c2Control.controlView.oracleSnapshot = c2Oracle;
  c2Control.controlView.cutOrdinal = 2;

  const candidate3 = stageComponentDelta({
    dbContext, fileContext, source, parentVerifiedCut: verifiedCut2, ownedStagingRoot: staging3, verifiedSeed: seedRef
  });
  const verifiedCut3 = meterSync(meter, 'control-full-history-hash', { cutOrdinal: '3' }, () => verifyComponentDelta({
    candidate: candidate3, parentVerifiedCut: verifiedCut2, stagingRoot: staging3
  }));

  return { verifiedCut1, verifiedCut2, verifiedCut3, c1View: c1Control.controlView, c2View: c2Control.controlView };
}

function sanitizeEngineResult(engineResult) {
  if (!engineResult || typeof engineResult !== 'object') return engineResult;
  return {
    appNativeId: engineResult.appNativeId, mediaNativeId: engineResult.mediaNativeId,
    tablesChecked: engineResult.tablesChecked, filesChecked: engineResult.filesChecked,
    matched: engineResult.matched, sourceDenied: engineResult.sourceDenied
  };
}

function sanitizeControlComparisonReceipt(controlReceipt) {
  if (!controlReceipt || typeof controlReceipt !== 'object') return null;
  const cuts = {};
  for (const [name, cut] of Object.entries(controlReceipt.cuts || {})) {
    const engines = {};
    for (const [engine, engineResult] of Object.entries(cut.engines || {})) {
      engines[engine] = sanitizeEngineResult(engineResult);
    }
    cuts[name] = {
      ordinal: cut.ordinal, componentCutSha256: cut.componentCutSha256, sealSha256: cut.sealSha256,
      descriptorSha256: cut.descriptorSha256, closureSha256: cut.closureSha256, publicationSha256: cut.publicationSha256,
      originalSealSha256: cut.originalSealSha256, reconstructedFromOriginalArchiveIds: cut.reconstructedFromOriginalArchiveIds, engines
    };
  }
  return {
    comparisonType: controlReceipt.comparisonType, status: controlReceipt.status,
    nativeAdmissionStatus: controlReceipt.nativeAdmissionStatus, nativeAdmissionReason: controlReceipt.nativeAdmissionReason,
    componentCutSha256: controlReceipt.componentCutSha256, controlManifestSha256: controlReceipt.controlManifestSha256,
    sourceCursorBinding: controlReceipt.sourceCursorBinding, derivedFileCursorBinding: controlReceipt.derivedFileCursorBinding,
    engine: controlReceipt.engine, exactIDs: controlReceipt.exactIDs, registeredOriginIdentity: controlReceipt.registeredOriginIdentity,
    independentOracleId: controlReceipt.independentOracleId, tablesChecked41: controlReceipt.tablesChecked41,
    typedBytesMatched: controlReceipt.typedBytesMatched, legacyClassARootsMatched: controlReceipt.legacyClassARootsMatched,
    earlierCutVerifiedAfterLaterCut: controlReceipt.earlierCutVerifiedAfterLaterCut, fullPointAdmission: controlReceipt.fullPointAdmission,
    nativeBlocked: controlReceipt.nativeBlocked, denialSummary: controlReceipt.denialSummary, cuts
  };
}

function buildComparisonSanitizedReceipt({
  verifiedCut1, verifiedCut2, verifiedCut3, controlReceipt, costReceipt,
  preClosure, postClosure, rawReportPath, unitMode = false, skipCostGrid = false, dependencies = {}
}) {
  const functionalChecksPassed = Boolean(
    isVerifiedCut(verifiedCut1) && isVerifiedCut(verifiedCut2) && isVerifiedCut(verifiedCut3) &&
    controlReceipt && controlReceipt.tablesChecked41 === 41 && controlReceipt.typedBytesMatched === true
  );
  const injectedMockHead = typeof dependencies.mockHead === 'string' && dependencies.mockHead;
  const injectedProvenance = typeof dependencies.captureProvenance === 'function';
  const injected = Boolean(preClosure?.injected || injectedMockHead || injectedProvenance);
  const provenanceDisposition = (!injected && !unitMode && !skipCostGrid) ? 'QUALIFYING_PROVENANCE' : 'NONQUALIFYING_PROVENANCE';
  const qualifyingProvenance = provenanceDisposition === 'QUALIFYING_PROVENANCE';
  const closureStable = Boolean(preClosure && postClosure && preClosure.sourceDigest === postClosure.sourceDigest && preClosure.headCommit === postClosure.headCommit);
  const codeUnchanged = closureStable && qualifyingProvenance;
  const idleAsserted = assertIdleComponentCut(verifiedCut3);
  return Object.freeze({
    comparisonType: 'PILOT_COMPONENT_LEGACY_CONTROL_COMPARISON',
    status: qualifyingProvenance ? 'COMPLETED' : 'DIAGNOSTIC_NONQUALIFYING',
    nativeAdmissionStatus: 'BLOCKED',
    nativeAdmissionReason: 'UNMET_HELD: Control comparison establishes legacy fold/oracle/transport equivalence only; not routine native candidate admission',
    fullPointAdmission: false, nativeBlocked: true, procedureSuccess: functionalChecksPassed,
    qualifiedPipeline: false, sourceQualified: false, provenanceDisposition,
    unitMode: Boolean(unitMode), skipCostGrid: Boolean(skipCostGrid),
    injectedDependencies: Object.freeze({ mockHead: Boolean(injectedMockHead), captureProvenance: injectedProvenance }),
    componentCapsVerified: isVerifiedCut(verifiedCut1) && isVerifiedCut(verifiedCut2) && isVerifiedCut(verifiedCut3),
    verifiedCutsCount: 3,
    cuts: {
      C1: { ordinal: '1', componentCutSha256: verifiedCut1.sha256, verified: true },
      C2: { ordinal: '2', componentCutSha256: verifiedCut2.sha256, verified: true },
      Idle: { ordinal: '3', componentCutSha256: verifiedCut3.sha256, verified: true, isIdle: idleAsserted }
    },
    controlComparison: sanitizeControlComparisonReceipt(controlReceipt),
    pairedCostGrid: costReceipt ? { cellsCount: costReceipt.cellsCount, summary: costReceipt.summary } : { status: 'UNQUALIFIED_COSTS', note: 'Cost grid not measured in this run' },
    sourceProvenance: {
      headCommit: postClosure.headCommit, sourceDigest: postClosure.sourceDigest, fileCount: postClosure.fileCount,
      injected, dirty: postClosure.dirty, codeTreeDigest: postClosure.sourceDigest, candidateTreeDirty: Boolean(postClosure.dirty),
      codeUnchanged, disposition: provenanceDisposition
    },
    rawReportStoredPrivately: Boolean(rawReportPath && fs.existsSync(rawReportPath))
  });
}

async function executeComparisonPipeline({
  fixture, resolvedTools, preClosure, seedCaptureRoot, componentStaging,
  controlRoot, comparisonScratch, costRoot, scales, terrariumId, traceMode,
  meter, unitMode, skipCostGrid, dependencies
}) {
  if (preClosure && preClosure.manifest) {
    writeSourceManifest(path.join(path.dirname(seedCaptureRoot), 'source-manifest.pre.json'), preClosure.manifest);
  }

  const epoch = fixture.db.prepare("SELECT value FROM _bw_meta WHERE key='epoch'").get()?.value;
  const dbContext = mintPilotDbContext({ ledger: fixture.ledger, dbPath: fixture.dbPath, epoch, registry: fixture.cohort.registry });
  const fileContext = mintPilotFileContext({
    cohort: fixture.cohort, roots: fixture.roots, registry: fixture.cohort.registry,
    journalRoot: fixture.journalRoot, incarnations: fixture.cohort.cursor().rootIncarnations
  });

  const { seedRef, seedData } = captureTrustedSeed({
    db: fixture.db, dbContext, fileContext, source: { dbLedger: fixture.ledger, fileCohort: fixture.cohort },
    stagingRoot: seedCaptureRoot
  });
  const { seedTables, seedFiles } = bridgeSeedToControl({ seedData, seedRef });

  const cutResults = await runComponentCutsLifecycle({
    fixture, dbContext, fileContext, seedRef, componentStaging, controlRoot,
    seedTables, seedFiles, terrariumId, meter
  });

  const denyPaths = [fixture.dbPath, fixture.roots.N, fixture.roots.T, fixture.roots.R, fixture.journalRoot, componentStaging];
  const controlReceipt = await runPilotControlComparison({
    cuts: [cutResults.c1View, cutResults.c2View], toolsDir: resolvedTools, outputRoot: comparisonScratch,
    denyPaths, traceMode, meter
  });

  let costReceipt = null;
  if (!skipCostGrid && !unitMode) {
    costReceipt = await runPairedPilotCosts({ scratchRoot: costRoot, scales, terrariumId, traceMode });
  }

  const postClosure = captureSourceClosure(dependencies);
  if (preClosure.sourceDigest !== postClosure.sourceDigest || preClosure.headCommit !== postClosure.headCommit) {
    throw new Error('PROVENANCE_DRIFT_DETECTED: Source code modified during frozen execution');
  }

  const rawReportPath = path.join(path.dirname(seedCaptureRoot), 'component-comparison.raw.json');
  const rawBytes = Buffer.from(JSON.stringify({
    timestamp: new Date().toISOString(), cutResults, controlReceipt, costReceipt,
    phaseEvidence: meter && typeof meter.getRecords === 'function' ? meter.getRecords() : [],
    sourceProvenance: { preClosure, postClosure }
  }, null, 2) + '\n', 'utf8');
  const rawFd = fs.openSync(rawReportPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeSync(rawFd, rawBytes, 0, rawBytes.length, 0);
    fs.fsyncSync(rawFd);
  } finally {
    fs.closeSync(rawFd);
  }

  return { cutResults, controlReceipt, costReceipt, preClosure, postClosure, rawReportPath };
}

async function runPilotComponentComparison({
  scratchRoot, toolsDir, scales = DEFAULT_SCALES, cuts = 2, engines = ['restic', 'borg'],
  traceMode = 'classic', terrariumId = 'forest-1', unitMode = false, skipCostGrid = false,
  meter = null, dependencies = {}
} = {}) {
  if (!scratchRoot || typeof scratchRoot !== 'string') {
    throw new IntegrationContractError('SCRATCH_ROOT_REQUIRED', 'scratchRoot non-empty string path is required');
  }
  if (!Array.isArray(engines) || engines.length !== 2 || !engines.includes('restic') || !engines.includes('borg')) {
    throw new IntegrationContractError('ENGINES_INVALID', 'Component comparison requires both engines [restic, borg]');
  }
  if (cuts !== 2) {
    throw new IntegrationContractError('CUTS_INVALID', 'Component comparison requires exactly 2 cuts');
  }

  const resolvedTools = validatePreflightTools(toolsDir, ['restic', 'borg']);
  const resolvedScratch = assertExclusiveOwnedRoot(scratchRoot);
  const activeMeter = meter || createPilotControlMeter();
  const preClosure = captureSourceClosure(dependencies);

  const fixture = createCoupledCostFixture({ scratchRoot: path.join(resolvedScratch, 'source-fixture'), scale: scales[0] || 16, terrariumId });
  let pipeline;
  try {
    pipeline = await executeComparisonPipeline({
      fixture, resolvedTools, preClosure, seedCaptureRoot: path.join(resolvedScratch, 'seed-capture'),
      componentStaging: path.join(resolvedScratch, 'component-staging'), controlRoot: path.join(resolvedScratch, 'control'),
      comparisonScratch: path.join(resolvedScratch, 'comparison'), costRoot: path.join(resolvedScratch, 'costs'),
      scales, terrariumId, traceMode, meter: activeMeter, unitMode, skipCostGrid, dependencies
    });
  } finally {
    fixture.close();
  }

  return buildComparisonSanitizedReceipt({
    verifiedCut1: pipeline.cutResults.verifiedCut1, verifiedCut2: pipeline.cutResults.verifiedCut2,
    verifiedCut3: pipeline.cutResults.verifiedCut3, controlReceipt: pipeline.controlReceipt,
    costReceipt: pipeline.costReceipt, preClosure: pipeline.preClosure, postClosure: pipeline.postClosure,
    rawReportPath: pipeline.rawReportPath, unitMode, skipCostGrid, dependencies
  });
}

function summarizeSnapshotDenial(result, denyPaths, simulated) {
  if (simulated) return { sourceDenied: false, denyEvidence: [] };
  const roles = new Map(denyPaths.map((file, index) => [file,
    ['authority', 'notes', 'profiles', 'raw-media'][index]]));
  const raw = Array.isArray(result?.denyEvidence) ? result.denyEvidence : [];
  const valid = raw.length === denyPaths.length && new Set(raw.map(item => item.path)).size === raw.length &&
    raw.every(item => roles.has(item.path) && ['ENOENT', 'EACCES'].includes(item.code));
  return {
    sourceDenied: result?.sourceDenied === true && valid,
    denyEvidence: raw.map(item => ({
      role: roles.get(item.path) || 'unknown',
      code: ['ENOENT', 'EACCES'].includes(item.code) ? item.code : null
    }))
  };
}

async function runSnapshotBComparison({
  scratchRoot, toolsDir, scales = [128], cuts = 2, engines = ['restic'],
  traceMode = 'classic', terrariumIds = ['terra', 'desert-2'], simulated = false, dependencies = {}
} = {}) {
  if (!scratchRoot || typeof scratchRoot !== 'string') {
    throw new IntegrationContractError('SCRATCH_ROOT_REQUIRED', 'scratchRoot non-empty string path is required');
  }
  if (!Array.isArray(scales) || scales.length === 0) {
    throw new IntegrationContractError('SCALES_REQUIRED', 'scales must be a non-empty array');
  }
  if (scales.length > 1) {
    throw new IntegrationContractError('MULTIPLE_SCALES_REJECTED', `Multiple scales rejected for snapshot-first component comparison: got [${scales.join(', ')}]. Exactly one scale allowed.`);
  }
  const scale = scales[0];
  if (!Number.isSafeInteger(scale) || scale <= 0 || scale > 2048) {
    throw new IntegrationContractError('SCALE_INVALID', `Scale must be positive integer <= 2048, got ${scale}`);
  }
  if (!Array.isArray(engines) || engines.length !== 1 || !['restic', 'borg'].includes(engines[0])) {
    throw new IntegrationContractError('ENGINES_INVALID', `Snapshot-first Strategy B requires exactly one supported candidate engine (['restic'] or ['borg']), got [${(engines || []).join(', ')}]`);
  }
  if (cuts !== 2) {
    throw new IntegrationContractError('CUTS_INVALID', 'Snapshot-first component comparison requires exactly 2 cuts');
  }

  const resolvedScratch = assertExclusiveOwnedRoot(scratchRoot);
  const resolvedTools = simulated ? null : validatePreflightTools(toolsDir, engines);
  const preClosure = captureSourceClosure(dependencies);

  const engineContexts = {};
  if (!simulated && resolvedTools) {
    const { EngineContext } = require('../bw-c20-synthetic-evaluation/engines');
    for (const eng of engines) {
      const ctx = new EngineContext({
        engineName: eng, toolsDir: resolvedTools, scratchDir: path.join(resolvedScratch, 'engine-repos', eng)
      });
      await ctx.initRepos();
      engineContexts[eng] = ctx;
    }
  }

  const { createSnapshotFixture } = require('./pilot-snapshot-fixture');
  const { captureSnapshotCut } = require('./pilot-snapshot-capture');
  const { backupEnginePoint } = require('../bw-c20-source-proof/engine-points');
  const { runSnapshotBChildReconstruction } = require('./restore-child');

  const fixture = createSnapshotFixture({
    scratchRoot: path.join(resolvedScratch, 'source-fixture'),
    scale,
    terrariumIds
  });

  const cutsOutput = {};
  let allVerified = true;
  const markerPath = path.join(resolvedScratch, 'latest-point-marker.json');
  const hasInjected = Boolean(preClosure?.injected || dependencies.mockHead || dependencies.captureProvenance);
  const isRealNative = !simulated && !hasInjected && Boolean(resolvedTools);

  function updatePointMarker(ordinal, digest, engData) {
    if (!isRealNative || !Object.values(engData).every(item => item.verified && item.sourceDenied === true)) return;
    const closure = captureSourceClosure();
    if (closure.sourceDigest !== preClosure.sourceDigest || closure.headCommit !== preClosure.headCommit) {
      throw new Error('PROVENANCE_DRIFT_DETECTED: source changed before point publication');
    }
    const pending = path.join(resolvedScratch, `point-${crypto.randomUUID()}.pending`);
    const fd = fs.openSync(pending, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({
        completedCutOrdinal: ordinal, descriptorDigest: digest, engines: engData,
        sourceDigest: closure.sourceDigest, headCommit: closure.headCommit, timestamp: new Date().toISOString()
      }, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(pending, markerPath);
  }

  let c1, c2, c1AfterC2Engines, idleCut, durablePayloadUnchanged, metadataChangesDisclosed;

  try {
    const denyPaths = [fixture.dbPath, fixture.roots.N, fixture.roots.R, fixture.roots.T];

    async function restoreAndVerifyCut(eng, appNativeId, mediaNativeId, snapshotTagPrefix, appViewDir, mediaViewDir, restoredTarget, expected, descriptorDigest) {
      let restoredResult = null;
      if (!simulated && engineContexts[eng]) {
        const ctx = engineContexts[eng];
        restoredResult = await runSnapshotBChildReconstruction({
          engineDetails: {
            engineName: eng, binPath: ctx.binPath, appRepo: ctx.appRepo, mediaRepo: ctx.mediaRepo,
            appNativeId, appSnapshotTag: `app-${snapshotTagPrefix}`,
            mediaNativeId, mediaSnapshotTag: `media-${snapshotTagPrefix}`,
            appKeyHolder: ctx.appKeyHolder, mediaKeyHolder: ctx.mediaKeyHolder,
            appExportKeyHolder: ctx.appExportKeyHolder, mediaExportKeyHolder: ctx.mediaExportKeyHolder
          },
          freshTarget: restoredTarget, denyPaths, expected, descriptorDigest,
          limits: { maxAggregateBytes: 536870912, maxChunkBytes: 52428800 }
        });
      } else {
        restoredResult = await runSnapshotBChildReconstruction({
          simulated: true, restoredAppArtifacts: appViewDir, restoredMediaArtifacts: mediaViewDir,
          freshTarget: restoredTarget, denyPaths: [], expected, descriptorDigest,
          limits: { maxAggregateBytes: 536870912, maxChunkBytes: 52428800 }
        });
      }

      const denial = summarizeSnapshotDenial(restoredResult, denyPaths, simulated);
      const verified = Boolean(
        restoredResult &&
        restoredResult.success === true &&
        restoredResult.tablesReconstructed === 41 &&
        restoredResult.rootsFilesReconstructed === expected.expectedFiles.length &&
        (simulated || denial.sourceDenied)
      );
      if (!verified) allVerified = false;

      return {
        appNativeId, mediaNativeId, verified,
        tablesChecked41: restoredResult ? restoredResult.tablesReconstructed : 0,
        filesChecked: restoredResult ? restoredResult.filesReconstructed : 0,
        ...denial
      };
    }

    async function executeCutLifecycle(cutOrdinal, isIdle = false) {
      const capture = await captureSnapshotCut({
        fixture, cutOrdinal, scratchDir: path.join(resolvedScratch, `capture-c${cutOrdinal}`)
      });

      const cutEngines = {};
      for (const eng of engines) {
        let appNativeId, mediaNativeId;
        if (!simulated && engineContexts[eng]) {
          const ctx = engineContexts[eng];
          const engScratch = path.join(resolvedScratch, `engine-scratch-${eng}-c${cutOrdinal}`);
          fs.mkdirSync(engScratch, { mode: 0o700, recursive: true });
          const appBackup = await backupEnginePoint({
            engineCtx: ctx, modality: 'app', viewDir: capture.appViewDir,
            snapshotTag: `app-cut-${cutOrdinal}`, scratchDir: engScratch, traceMode
          });
          const mediaBackup = await backupEnginePoint({
            engineCtx: ctx, modality: 'media', viewDir: capture.mediaViewDir,
            snapshotTag: `media-cut-${cutOrdinal}`, scratchDir: engScratch, traceMode
          });
          appNativeId = appBackup.nativeId;
          mediaNativeId = mediaBackup.nativeId;
        } else {
          appNativeId = crypto.createHash('sha256').update(`sim-app-${cutOrdinal}`).digest('hex');
          mediaNativeId = crypto.createHash('sha256').update(`sim-media-${cutOrdinal}`).digest('hex');
        }

        cutEngines[eng] = await restoreAndVerifyCut(
          eng, appNativeId, mediaNativeId, `cut-${cutOrdinal}`,
          capture.appViewDir, capture.mediaViewDir,
          path.join(resolvedScratch, 'restored', `${eng}-c${cutOrdinal}`),
          capture.expected, capture.descriptorDigest
        );
      }

      return { ordinal: cutOrdinal, isIdle, capture, engines: cutEngines };
    }

    // Cut 1
    c1 = await executeCutLifecycle(1);
    cutsOutput.C1 = {
      ordinal: 1, verified: Object.values(c1.engines).every(e => e.verified), engines: c1.engines
    };
    if (cutsOutput.C1.verified) {
      updatePointMarker(1, c1.capture.descriptorDigest, c1.engines);
    }

    // Cut 2
    fixture.mutate(2);
    c2 = await executeCutLifecycle(2);
    cutsOutput.C2 = {
      ordinal: 2, verified: Object.values(c2.engines).every(e => e.verified), engines: c2.engines
    };
    if (cutsOutput.C2.verified) {
      updatePointMarker(2, c2.capture.descriptorDigest, c2.engines);
    }

    // C1_after_C2: readback C1 from original native IDs and compare with frozen C1 expectations
    c1AfterC2Engines = {};
    for (const eng of engines) {
      const origC1 = c1.engines[eng];
      const res = await restoreAndVerifyCut(
        eng, origC1.appNativeId, origC1.mediaNativeId, 'cut-1',
        c1.capture.appViewDir, c1.capture.mediaViewDir,
        path.join(resolvedScratch, 'restored', `${eng}-c1-after-c2`),
        c1.capture.expected, c1.capture.descriptorDigest
      );
      c1AfterC2Engines[eng] = { ...res, readOriginalC1Ids: true };
    }
    cutsOutput.C1_after_C2 = {
      ordinal: '1_after_2', readOriginalC1Ids: true,
      verified: Object.values(c1AfterC2Engines).every(e => e.verified), engines: c1AfterC2Engines
    };

    // Idle Cut (Cut 3)
    fixture.mutate(3);
    idleCut = await executeCutLifecycle(3, true);

    const isMetadata = p => p === 'sensor-authority/manifest.json' || p === 'sensor-authority/companion-v2.json';
    const c2DurablePaths = c2.capture.descriptor.exactRelativePaths.filter(p => !isMetadata(p)).sort();
    const idleDurablePaths = idleCut.capture.descriptor.exactRelativePaths.filter(p => !isMetadata(p)).sort();

    const pathSetsEqual = c2DurablePaths.length === idleDurablePaths.length &&
      c2DurablePaths.every((p, i) => p === idleDurablePaths[i]);

    const durableHashesEqual = pathSetsEqual && c2DurablePaths.length > 0 &&
      c2DurablePaths.every(p => c2.capture.descriptor.hashes[p] === idleCut.capture.descriptor.hashes[p]);

    durablePayloadUnchanged = pathSetsEqual && durableHashesEqual;

    metadataChangesDisclosed = {
      manifestChanged: c2.capture.descriptor.hashes['sensor-authority/manifest.json'] !== idleCut.capture.descriptor.hashes['sensor-authority/manifest.json'],
      companionChanged: c2.capture.descriptor.hashes['sensor-authority/companion-v2.json'] !== idleCut.capture.descriptor.hashes['sensor-authority/companion-v2.json']
    };

    if (!durablePayloadUnchanged) allVerified = false;

    cutsOutput.Idle = {
      ordinal: 3, isIdle: true, durablePayloadUnchanged, metadataChangesDisclosed,
      verified: Object.values(idleCut.engines).every(e => e.verified) && durablePayloadUnchanged,
      engines: idleCut.engines
    };
  } finally {
    fixture.close();
  }

  // Provenance drift check MUST throw always
  const postClosure = captureSourceClosure(dependencies);
  if (preClosure.sourceDigest !== postClosure.sourceDigest || preClosure.headCommit !== postClosure.headCommit) {
    throw new Error('PROVENANCE_DRIFT_DETECTED: Source code modified during frozen execution');
  }

  const nativeDenialVerified = isRealNative && Object.values(cutsOutput).every(cut =>
    Object.values(cut.engines || {}).every(e => e.sourceDenied === true && Array.isArray(e.denyEvidence) && e.denyEvidence.length > 0)
  );

  const isCompleted = isRealNative && allVerified && nativeDenialVerified;
  const status = isCompleted ? 'COMPLETED' : 'DIAGNOSTIC_NONQUALIFYING';
  const fixtureVerified = Boolean(isCompleted);
  const exactNativeIdReadbacks = Boolean(isCompleted);
  const sourceDenied = isRealNative ? Boolean(nativeDenialVerified) : null;
  const codeUnchanged = isRealNative;
  const disposition = isCompleted ? 'QUALIFYING_PROVENANCE' : 'DIAGNOSTIC_NONQUALIFYING';

  // Bind exact engine IDs, cuts, version, descriptor digests, and expected used in private completion record published LAST
  const rawReportPath = path.join(resolvedScratch, 'snapshot-b-completion.raw.json');
  const rawCompletion = {
    strategy: 'B',
    version: 'V10-SNAPSHOT-FIRST-B',
    timestamp: new Date().toISOString(),
    status,
    fixtureVerified,
    procedureSuccess: allVerified,
    engines,
    cuts: {
      C1: { ordinal: 1, descriptorDigest: c1.capture.descriptorDigest, expectedFilesCount: c1.capture.expected.expectedFiles.length, engines: c1.engines },
      C2: { ordinal: 2, descriptorDigest: c2.capture.descriptorDigest, expectedFilesCount: c2.capture.expected.expectedFiles.length, engines: c2.engines },
      C1_after_C2: { ordinal: '1_after_2', descriptorDigest: c1.capture.descriptorDigest, engines: c1AfterC2Engines },
      Idle: { ordinal: 3, descriptorDigest: idleCut.capture.descriptorDigest, durablePayloadUnchanged, metadataChangesDisclosed, engines: idleCut.engines }
    },
    sourceProvenance: { preClosure, postClosure },
    captureMetrics: { c1: c1.capture.metrics, c2: c2.capture.metrics, idle: idleCut.capture.metrics }
  };

  const rawBytes = Buffer.from(JSON.stringify(rawCompletion, null, 2) + '\n', 'utf8');
  const rawFd = fs.openSync(rawReportPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeSync(rawFd, rawBytes, 0, rawBytes.length, 0);
    fs.fsyncSync(rawFd);
  } finally {
    fs.closeSync(rawFd);
  }

  return Object.freeze({
    strategy: 'B',
    comparisonType: 'PILOT_COMPONENT_SNAPSHOT_FIRST_COMPARISON',
    status,
    fixtureVerified,
    procedureSuccess: Boolean(allVerified),
    qualificationScope: 'generated-fixture-only',
    nativeAdmissionStatus: 'BLOCKED',
    nativeAdmissionReason: 'UNMET_HELD: Snapshot-first B comparison establishes generated-fixture recovery proof only; not routine native candidate admission',
    fullPointAdmission: false,
    nativeBlocked: true,
    productionAdoptionHeld: true,
    wholeWorkflow: 'INCOMPLETE',
    exactNativeIdReadbacks,
    sourceDenied,
    cutsCount: 3,
    cuts: cutsOutput,
    engines,
    metrics: {
      defaultRuntimeIo: 'NOT_MEASURED',
      physicalSourceIo: 'EXCLUDED',
      sourcePhysicalIo: 'EXCLUDED',
      rootRssBytes: null,
      stagingPeakScratchBytes: null,
      captureMetricScope: 'Per-cut capture observations only; whole-workflow peaks are not measured',
      perCutCapture: Object.fromEntries([['C1', c1], ['C2', c2], ['Idle', idleCut]].map(([name, cut]) => [name,
        Object.fromEntries(['logicalBytes', 'filesCount', 'elapsedMs', 'writerPauseMs', 'rootRssBytes',
          'stagingPeakScratchBytes', 'inputReadBytes', 'outputWriteBytes'].map(key => [key,
          Number.isFinite(cut.capture.metrics?.[key]) && cut.capture.metrics[key] >= 0 ? cut.capture.metrics[key] : null]))])),
      physicalIoReadBytes: null,
      physicalIoWriteBytes: null,
      wholeWorkflow: 'INCOMPLETE'
    },
    sourceProvenance: {
      headCommit: postClosure.headCommit,
      sourceDigest: postClosure.sourceDigest,
      fileCount: postClosure.fileCount,
      injected: Boolean(hasInjected),
      dirty: postClosure.dirty,
      codeTreeDigest: postClosure.sourceDigest,
      candidateTreeDirty: Boolean(postClosure.dirty),
      codeUnchanged,
      disposition
    },
    limitations: {
      defaultRuntimeIo: 'NOT_MEASURED',
      physicalSourceIo: 'EXCLUDED',
      sourcePhysicalIo: 'EXCLUDED',
      engineExecSubtrees: 'EXCLUDED',
      namespaceChildCPURSS: 'NOT_MEASURED',
      wholeWorkflow: 'INCOMPLETE',
      nativeAdmission: 'BLOCKED',
      fullPointAdmission: false,
      engineRanking: 'NONE',
      productionAdoption: 'HELD'
    },
    rawReportStoredPrivately: fs.existsSync(rawReportPath)
  });
}

module.exports = {
  validatePreflightTools,
  captureGitHeadCommit,
  captureSourceClosure,
  runComponentCutsLifecycle,
  buildComparisonSanitizedReceipt,
  runPilotComponentComparison,
  runSnapshotBComparison,
  runComponentComparison: runSnapshotBComparison
};
