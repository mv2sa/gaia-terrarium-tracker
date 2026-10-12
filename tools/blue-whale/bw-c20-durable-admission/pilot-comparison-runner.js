'use strict';

const fs = require('fs');
const path = require('path');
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

// Wrap a synchronous phase in the shared control meter so real work (view build,
// full readback hashing) is actually measured rather than assumed. A null meter
// is a no-op; a meter failure propagates and aborts the run.
function meterSync(meter, name, metadata, fn) {
  if (!meter) return fn();
  meter.startPhase(name, { metadata });
  const result = fn();
  meter.endPhase(name);
  return result;
}

// Idle lineage is only claimed when the verified C3 candidate really is idle:
// authority and file cursors unchanged from the parent, no payload fragments and
// metadata-only new objects. A cut that silently carried a mutation is rejected.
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

function validatePreflightTools(toolsDir) {
  if (!toolsDir || typeof toolsDir !== 'string') {
    throw new IntegrationContractError('TOOLS_DIR_REQUIRED', 'toolsDir string path required for native comparison');
  }
  const resolvedTools = path.resolve(toolsDir);
  if (!fs.existsSync(resolvedTools)) {
    throw new IntegrationContractError('TOOLS_DIR_MISSING', `toolsDir does not exist: ${resolvedTools}`);
  }
  verifyBinary(path.join(resolvedTools, 'restic'), RESTIC_SHA256);
  verifyBinary(path.join(resolvedTools, 'borg'), BORG_SHA256);
  if (!isBwrapAvailable()) {
    throw new IntegrationContractError(
      'BWRAP_UNAVAILABLE',
      'Native proof requires bubblewrap (bwrap) for isolation; unisolated execution is forbidden'
    );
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

const CANONICAL_REPO_ROOT = path.resolve(__dirname, '../../..');

// Exclusive owned scratch allocation: a fresh non-existent path is created with
// mode 0700; an existing path is accepted only when it is an owned, exact 0700,
// EMPTY directory. Foreign owners, symlinks, non-directories and non-empty roots
// fail closed. Never adopts or chmods a pre-existing tree.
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

// Source closure identity: git HEAD at the canonical repository root plus the
// scoped staged/unstaged dirty state, bound to the independent source digest.
// The dirty path list is derived from the SAME bounded provenance scope that the
// code-tree digest hashes, so a package.json/package-lock.json change cannot be
// excluded from the dirty check while still altering the digest. Injected
// heads/digests are recorded as injected so no run can claim a frozen source
// qualification. Personal paths are never placed in the public receipt.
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

  // Cut 1: Workload step 1
  await fixture.applyWorkload(1);
  const candidate1 = stageComponentDelta({
    dbContext,
    fileContext,
    source,
    parentVerifiedCut: null,
    ownedStagingRoot: staging1,
    verifiedSeed: seedRef
  });
  const verifiedCut1 = meterSync(meter, 'control-full-history-hash', { cutOrdinal: '1' }, () => verifyComponentDelta({
    candidate: candidate1,
    parentVerifiedCut: null,
    stagingRoot: staging1
  }));
  const c1Control = meterSync(meter, 'legacy-view-materialization', { cutOrdinal: '1' }, () => bridgeCutDeltaToControl({
    verifiedCut: verifiedCut1,
    candidate: candidate1,
    source,
    seedTables,
    seedFiles,
    controlRoot: path.join(controlRoot, 'c1'),
    parentControlView: null
  }));

  // Pin C1's independent source oracle BEFORE C2 mutates the source. Only the
  // SQLite read transaction and O_NOFOLLOW file descriptors are captured here;
  // the full SQL/FILE materialization is deferred and later reads these pinned
  // handles inside the explicit source-oracle-materialization phase (not eager
  // before-C2 materialization).
  const c1Oracle = freezePilotControlSourceOracle({
    db: fixture.db,
    dbPath: fixture.dbPath,
    roots: fixture.roots,
    registry: fixture.cohort.registry,
    journalRoot: fixture.journalRoot,
    seal: c1Control.controlView.seal,
    materialize: false
  });
  c1Control.controlView.oracleSnapshot = c1Oracle;
  c1Control.controlView.cutOrdinal = 1;

  // Cut 2: Workload step 2 + Profile delete
  await executeWorkloadAndProfileDelete({ fixture, terrariumId });
  const candidate2 = stageComponentDelta({
    dbContext,
    fileContext,
    source,
    parentVerifiedCut: verifiedCut1,
    ownedStagingRoot: staging2,
    verifiedSeed: seedRef
  });
  const verifiedCut2 = meterSync(meter, 'control-full-history-hash', { cutOrdinal: '2' }, () => verifyComponentDelta({
    candidate: candidate2,
    parentVerifiedCut: verifiedCut1,
    stagingRoot: staging2
  }));
  const c2Control = meterSync(meter, 'legacy-view-materialization', { cutOrdinal: '2' }, () => bridgeCutDeltaToControl({
    verifiedCut: verifiedCut2,
    candidate: candidate2,
    source,
    seedTables: null,
    seedFiles: [],
    controlRoot: path.join(controlRoot, 'c2'),
    parentControlView: c1Control.controlView
  }));

  const c2Oracle = freezePilotControlSourceOracle({
    db: fixture.db,
    dbPath: fixture.dbPath,
    roots: fixture.roots,
    registry: fixture.cohort.registry,
    journalRoot: fixture.journalRoot,
    seal: c2Control.controlView.seal,
    materialize: false
  });
  c2Control.controlView.oracleSnapshot = c2Oracle;
  c2Control.controlView.cutOrdinal = 2;

  // Idle Cut: Ordinal 3
  const candidate3 = stageComponentDelta({
    dbContext,
    fileContext,
    source,
    parentVerifiedCut: verifiedCut2,
    ownedStagingRoot: staging3,
    verifiedSeed: seedRef
  });
  const verifiedCut3 = meterSync(meter, 'control-full-history-hash', { cutOrdinal: '3' }, () => verifyComponentDelta({
    candidate: candidate3,
    parentVerifiedCut: verifiedCut2,
    stagingRoot: staging3
  }));

  return {
    verifiedCut1,
    verifiedCut2,
    verifiedCut3,
    c1View: c1Control.controlView,
    c2View: c2Control.controlView
  };
}

function sanitizeEngineResult(engineResult) {
  if (!engineResult || typeof engineResult !== 'object') return engineResult;
  return {
    appNativeId: engineResult.appNativeId,
    mediaNativeId: engineResult.mediaNativeId,
    tablesChecked: engineResult.tablesChecked,
    filesChecked: engineResult.filesChecked,
    matched: engineResult.matched,
    sourceDenied: engineResult.sourceDenied
  };
}

// Public sanitized projection of the legacy control receipt: allowlisted identity,
// cursor bindings and counts only. No absolute paths, raw inventories, key material
// or child reconstruction payloads ever leave the private raw report.
function sanitizeControlComparisonReceipt(controlReceipt) {
  if (!controlReceipt || typeof controlReceipt !== 'object') return null;
  const cuts = {};
  for (const [name, cut] of Object.entries(controlReceipt.cuts || {})) {
    const engines = {};
    for (const [engine, engineResult] of Object.entries(cut.engines || {})) {
      engines[engine] = sanitizeEngineResult(engineResult);
    }
    cuts[name] = {
      ordinal: cut.ordinal,
      componentCutSha256: cut.componentCutSha256,
      sealSha256: cut.sealSha256,
      descriptorSha256: cut.descriptorSha256,
      closureSha256: cut.closureSha256,
      publicationSha256: cut.publicationSha256,
      originalSealSha256: cut.originalSealSha256,
      reconstructedFromOriginalArchiveIds: cut.reconstructedFromOriginalArchiveIds,
      engines
    };
  }
  return {
    comparisonType: controlReceipt.comparisonType,
    status: controlReceipt.status,
    nativeAdmissionStatus: controlReceipt.nativeAdmissionStatus,
    nativeAdmissionReason: controlReceipt.nativeAdmissionReason,
    componentCutSha256: controlReceipt.componentCutSha256,
    controlManifestSha256: controlReceipt.controlManifestSha256,
    sourceCursorBinding: controlReceipt.sourceCursorBinding,
    derivedFileCursorBinding: controlReceipt.derivedFileCursorBinding,
    engine: controlReceipt.engine,
    exactIDs: controlReceipt.exactIDs,
    registeredOriginIdentity: controlReceipt.registeredOriginIdentity,
    independentOracleId: controlReceipt.independentOracleId,
    tablesChecked41: controlReceipt.tablesChecked41,
    typedBytesMatched: controlReceipt.typedBytesMatched,
    legacyClassARootsMatched: controlReceipt.legacyClassARootsMatched,
    earlierCutVerifiedAfterLaterCut: controlReceipt.earlierCutVerifiedAfterLaterCut,
    fullPointAdmission: controlReceipt.fullPointAdmission,
    nativeBlocked: controlReceipt.nativeBlocked,
    denialSummary: controlReceipt.denialSummary,
    cuts
  };
}

function buildComparisonSanitizedReceipt({
  verifiedCut1,
  verifiedCut2,
  verifiedCut3,
  controlReceipt,
  costReceipt,
  preClosure,
  postClosure,
  rawReportPath,
  unitMode = false,
  skipCostGrid = false,
  dependencies = {}
}) {
  const functionalChecksPassed = Boolean(
    isVerifiedCut(verifiedCut1) &&
    isVerifiedCut(verifiedCut2) &&
    isVerifiedCut(verifiedCut3) &&
    controlReceipt &&
    controlReceipt.tablesChecked41 === 41 &&
    controlReceipt.typedBytesMatched === true
  );
  const injectedMockHead = typeof dependencies.mockHead === 'string' && dependencies.mockHead;
  const injectedProvenance = typeof dependencies.captureProvenance === 'function';
  const injected = Boolean(preClosure?.injected || injectedMockHead || injectedProvenance);
  // Procedure success is NOT measurement/provenance qualification. A run that
  // injected provenance hooks, or ran in unit/skip-cost mode, is explicitly
  // non-qualifying; only a real post-execution source capture may qualify.
  const provenanceDisposition = (!injected && !unitMode && !skipCostGrid)
    ? 'QUALIFYING_PROVENANCE'
    : 'NONQUALIFYING_PROVENANCE';
  const qualifyingProvenance = provenanceDisposition === 'QUALIFYING_PROVENANCE';
  const closureStable = Boolean(
    preClosure &&
    postClosure &&
    preClosure.sourceDigest === postClosure.sourceDigest &&
    preClosure.headCommit === postClosure.headCommit
  );
  // A frozen-source claim is only honest for a real, non-injected, non-unit run.
  // Injected/unit runs must never advertise codeUnchanged=true.
  const codeUnchanged = closureStable && qualifyingProvenance;
  const idleAsserted = assertIdleComponentCut(verifiedCut3);
  return Object.freeze({
    comparisonType: 'PILOT_COMPONENT_LEGACY_CONTROL_COMPARISON',
    status: qualifyingProvenance ? 'COMPLETED' : 'DIAGNOSTIC_NONQUALIFYING',
    nativeAdmissionStatus: 'BLOCKED',
    nativeAdmissionReason: 'UNMET_HELD: Control comparison establishes legacy fold/oracle/transport equivalence only; not routine native candidate admission',
    fullPointAdmission: false,
    nativeBlocked: true,
    procedureSuccess: functionalChecksPassed,
    // This lane never claims a frozen-source qualified pipeline or a full point.
    qualifiedPipeline: false,
    sourceQualified: false,
    provenanceDisposition,
    unitMode: Boolean(unitMode),
    skipCostGrid: Boolean(skipCostGrid),
    injectedDependencies: Object.freeze({
      mockHead: Boolean(injectedMockHead),
      captureProvenance: injectedProvenance
    }),
    componentCapsVerified: isVerifiedCut(verifiedCut1) && isVerifiedCut(verifiedCut2) && isVerifiedCut(verifiedCut3),
    verifiedCutsCount: 3,
    cuts: {
      C1: {
        ordinal: '1',
        componentCutSha256: verifiedCut1.sha256,
        verified: true
      },
      C2: {
        ordinal: '2',
        componentCutSha256: verifiedCut2.sha256,
        verified: true
      },
      Idle: {
        ordinal: '3',
        componentCutSha256: verifiedCut3.sha256,
        verified: true,
        isIdle: idleAsserted
      }
    },
    controlComparison: sanitizeControlComparisonReceipt(controlReceipt),
    pairedCostGrid: costReceipt ? {
      cellsCount: costReceipt.cellsCount,
      summary: costReceipt.summary
    } : {
      status: 'UNQUALIFIED_COSTS',
      note: 'Cost grid not measured in this run'
    },
    sourceProvenance: {
      headCommit: postClosure.headCommit,
      sourceDigest: postClosure.sourceDigest,
      fileCount: postClosure.fileCount,
      injected,
      dirty: postClosure.dirty,
      codeTreeDigest: postClosure.sourceDigest,
      candidateTreeDirty: Boolean(postClosure.dirty),
      codeUnchanged,
      disposition: provenanceDisposition
    },
    rawReportStoredPrivately: Boolean(rawReportPath && fs.existsSync(rawReportPath))
  });
}

async function executeComparisonPipeline({
  fixture,
  resolvedTools,
  preClosure,
  seedCaptureRoot,
  componentStaging,
  controlRoot,
  comparisonScratch,
  costRoot,
  scales,
  terrariumId,
  traceMode,
  meter,
  unitMode,
  skipCostGrid,
  dependencies
}) {
  // Persist the pre-execution source manifest privately so the frozen candidate
  // identity (including uncommitted working-tree content) is bound to a real
  // pre-run artifact, not merely re-derived from a possibly-dirty HEAD.
  if (preClosure && preClosure.manifest) {
    writeSourceManifest(path.join(path.dirname(seedCaptureRoot), 'source-manifest.pre.json'), preClosure.manifest);
  }

  const epoch = fixture.db.prepare("SELECT value FROM _bw_meta WHERE key='epoch'").get()?.value;
  const dbContext = mintPilotDbContext({
    ledger: fixture.ledger,
    dbPath: fixture.dbPath,
    epoch,
    registry: fixture.cohort.registry
  });
  const fileContext = mintPilotFileContext({
    cohort: fixture.cohort,
    roots: fixture.roots,
    registry: fixture.cohort.registry,
    journalRoot: fixture.journalRoot,
    incarnations: fixture.cohort.cursor().rootIncarnations
  });

  const { seedRef, seedData } = captureTrustedSeed({
    db: fixture.db,
    dbContext,
    fileContext,
    source: { dbLedger: fixture.ledger, fileCohort: fixture.cohort },
    stagingRoot: seedCaptureRoot
  });

  const { seedTables, seedFiles } = bridgeSeedToControl({ seedData, seedRef });

  const cutResults = await runComponentCutsLifecycle({
    fixture,
    dbContext,
    fileContext,
    seedRef,
    componentStaging,
    controlRoot,
    seedTables,
    seedFiles,
    terrariumId,
    meter
  });

  const denyPaths = [
    fixture.dbPath,
    fixture.roots.N,
    fixture.roots.T,
    fixture.roots.R,
    fixture.journalRoot,
    componentStaging
  ];

  const controlReceipt = await runPilotControlComparison({
    cuts: [cutResults.c1View, cutResults.c2View],
    toolsDir: resolvedTools,
    outputRoot: comparisonScratch,
    denyPaths,
    traceMode,
    meter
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
    timestamp: new Date().toISOString(),
    cutResults,
    controlReceipt,
    costReceipt,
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
  scratchRoot,
  toolsDir,
  scales = DEFAULT_SCALES,
  cuts = 2,
  engines = ['restic', 'borg'],
  traceMode = 'classic',
  terrariumId = 'forest-1',
  unitMode = false,
  skipCostGrid = false,
  meter = null,
  dependencies = {}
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

  const resolvedTools = validatePreflightTools(toolsDir);
  const resolvedScratch = assertExclusiveOwnedRoot(scratchRoot);
  const activeMeter = meter || createPilotControlMeter();

  const preClosure = captureSourceClosure(dependencies);

  const fixture = createCoupledCostFixture({
    scratchRoot: path.join(resolvedScratch, 'source-fixture'),
    scale: scales[0] || 16,
    terrariumId
  });

  let pipeline;
  try {
    pipeline = await executeComparisonPipeline({
      fixture,
      resolvedTools,
      preClosure,
      seedCaptureRoot: path.join(resolvedScratch, 'seed-capture'),
      componentStaging: path.join(resolvedScratch, 'component-staging'),
      controlRoot: path.join(resolvedScratch, 'control'),
      comparisonScratch: path.join(resolvedScratch, 'comparison'),
      costRoot: path.join(resolvedScratch, 'costs'),
      scales,
      terrariumId,
      traceMode,
      meter: activeMeter,
      unitMode,
      skipCostGrid,
      dependencies
    });
  } finally {
    fixture.close();
  }

  return buildComparisonSanitizedReceipt({
    verifiedCut1: pipeline.cutResults.verifiedCut1,
    verifiedCut2: pipeline.cutResults.verifiedCut2,
    verifiedCut3: pipeline.cutResults.verifiedCut3,
    controlReceipt: pipeline.controlReceipt,
    costReceipt: pipeline.costReceipt,
    preClosure: pipeline.preClosure,
    postClosure: pipeline.postClosure,
    rawReportPath: pipeline.rawReportPath,
    unitMode,
    skipCostGrid,
    dependencies
  });
}

module.exports = {
  validatePreflightTools,
  captureGitHeadCommit,
  captureSourceClosure,
  runComponentCutsLifecycle,
  buildComparisonSanitizedReceipt,
  runPilotComponentComparison,
  runComponentComparison: runPilotComponentComparison
};
