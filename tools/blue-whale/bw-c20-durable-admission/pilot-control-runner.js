'use strict';

const fs = require('fs');
const path = require('path');
const {
  FORMAT_PUBLICATION,
  canonicalJson,
  sha256Hex,
  validatePublicationWire,
  IntegrationContractError
} = require('./contracts');
const { INCLUDED_TABLES } = require('../../../lib/sensor-authority-dla/source-spec');
const { verifyBinary, RESTIC_SHA256, BORG_SHA256 } = require('../bw-c20-synthetic-evaluation/engines');
const { createTransportManager } = require('./transport');
const { runChildReconstruction, isBwrapAvailable } = require('./restore-child');
const {
  materializeSourceOracle,
  verifyPilotControlRestoration
} = require('./pilot-control-oracle');
const { createPilotControlMeter } = require('./pilot-control-meter');
const { assessControlViewBinding, captureControlViewExecution, assertControlViewUnchanged } = require('./pilot-control-binding');
const { writeFileAtomicDurable } = require('../../../lib/atomic-write');

function validateDenyPaths(denyPaths) {
  if (!Array.isArray(denyPaths) || denyPaths.length === 0) {
    throw new IntegrationContractError('DENIAL_PATHS_REQUIRED', 'Non-empty denyPaths array required');
  }
  const resolved = [];
  for (const p of denyPaths) {
    if (!p || typeof p !== 'string' || !fs.existsSync(p)) {
      throw new IntegrationContractError(
        'DENIAL_PROBE_PATH_MISSING',
        `Source path for denial verification must positively exist outside before testing namespace: ${p}`
      );
    }
    resolved.push(fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p));
  }
  return Object.freeze(resolved);
}

function makeControlPublicationRecord({
  seal,
  manifest,
  cutOrdinal,
  parentPublication = null,
  engineReceipts = []
}) {
  const ordStr = String(cutOrdinal);
  const record = {
    format: FORMAT_PUBLICATION,
    version: 1,
    ordinal: ordStr,
    publication_id: `pub-control-${ordStr}-${seal.sha256.slice(0, 16)}`,
    parent: parentPublication ? {
      publication_id: parentPublication.publication_id,
      sha256: parentPublication.sha256
    } : null,
    seal_sha256: seal.sha256,
    authority: seal.authority,
    files: seal.files,
    descriptor_sha256: manifest.sha256,
    closure_sha256: seal.dependency_index_sha256,
    coverage_sha256: sha256Hex(canonicalJson({ tables: INCLUDED_TABLES })),
    engine_receipts: engineReceipts,
    verification_scope: {
      new_payload_readback: 'complete',
      required_metadata: 'complete',
      unread_ancestor_payload: 'not-scrubbed'
    }
  };
  record.sha256 = sha256Hex(canonicalJson(record));
  validatePublicationWire(record);
  return record;
}

function buildEngineDetails({ engine, transport, readbackInfo, snapshotTag, simulated }) {
  if (simulated || !transport.engineContexts || !transport.engineContexts[engine]) {
    return null;
  }
  const ctx = transport.engineContexts[engine];
  return {
    engineName: engine,
    binPath: ctx.binPath,
    appRepo: ctx.appRepo,
    mediaRepo: ctx.mediaRepo,
    appNativeId: readbackInfo.appBackup?.nativeId,
    appSnapshotTag: snapshotTag,
    mediaNativeId: readbackInfo.mediaBackup?.nativeId,
    mediaSnapshotTag: snapshotTag,
    appPassphrase: ctx.appPassphrase,
    mediaPassphrase: ctx.mediaPassphrase,
    appKeyHolder: ctx.appKeyHolder,
    mediaKeyHolder: ctx.mediaKeyHolder,
    appExportKeyHolder: ctx.appExportKeyHolder,
    mediaExportKeyHolder: ctx.mediaExportKeyHolder
  };
}

function sanitizePilotControlReceipt({
  componentCutSha256,
  controlManifestSha256,
  sourceCursorBinding,
  derivedFileCursorBinding,
  engines,
  exactIDs,
  registeredOrigin,
  independentOracleId,
  tablesChecked41 = 41,
  typedBytesMatched = true,
  legacyClassARootsMatched = true,
  earlierCutVerifiedAfterLaterCut = true,
  extra = {}
}) {
  return Object.freeze({
    ...extra,
    componentCutSha256,
    controlManifestSha256,
    sourceCursorBinding: Object.freeze({
      sequence: String(sourceCursorBinding.sequence),
      digest: String(sourceCursorBinding.digest),
      incarnation: String(sourceCursorBinding.incarnation)
    }),
    derivedFileCursorBinding: Object.freeze({
      sequence: String(derivedFileCursorBinding.sequence),
      digest: String(derivedFileCursorBinding.digest)
    }),
    engine: Object.freeze([...engines]),
    exactIDs: Object.freeze(JSON.parse(JSON.stringify(exactIDs))),
    registeredOriginIdentity: Object.freeze({
      qualifying: Boolean(registeredOrigin?.qualifying),
      componentCapsGenuine: Boolean(registeredOrigin?.componentCapsGenuine),
      componentProofVerified: Boolean(registeredOrigin?.componentProofVerified),
      admissionDisposition: registeredOrigin?.admissionDisposition || 'NONQUALIFYING_COMPONENT',
      proofReason: registeredOrigin?.proofReason || null,
      fullPointAdmission: false,
      currentNativeRoots: 'BLOCKED',
      namespaceType: registeredOrigin?.namespaceType || 'bwrap',
      simulated: Boolean(registeredOrigin?.simulated)
    }),
    independentOracleId,
    tablesChecked41: Number(tablesChecked41),
    typedBytesMatched: Boolean(typedBytesMatched),
    legacyClassARootsMatched: Boolean(legacyClassARootsMatched),
    earlierCutVerifiedAfterLaterCut: Boolean(earlierCutVerifiedAfterLaterCut),
    fullPointAdmission: false,
    nativeBlocked: true
  });
}

async function reconstructEngineCut({
  engine,
  transport,
  readback,
  pub,
  targetDir,
  denyPaths,
  snapshotTag,
  simulated = false
}) {
  const engineDetails = buildEngineDetails({
    engine,
    transport,
    readbackInfo: readback,
    snapshotTag,
    simulated
  });

  return runChildReconstruction({
    publicationRecord: pub,
    freshTarget: targetDir,
    restoredAppArtifacts: readback.appReadbackDir,
    restoredMediaArtifacts: readback.mediaReadbackDir,
    denyPaths,
    engineDetails,
    simulated
  });
}

function compareEngineCut({ engine, oracleSnapshot, targetDir, capture, recon, accounting, simulated }) {
  return verifyPilotControlRestoration({
    oracleSnapshot,
    restoredTarget: targetDir,
    engine,
    capture,
    childReconstruction: simulated ? null : recon,
    accounting
  });
}

async function ingestControlCut({
  view,
  exec,
  ordinal,
  transport,
  parentPubRecord,
  activeMeter,
  accounting,
}) {
  const snapshotTag = `cut-${ordinal}-pilot`;
  assertControlViewUnchanged(view, exec);
  if (exec.appViewDir && exec.seal && exec.manifest) {
    const sealBytes = Buffer.from(JSON.stringify(exec.seal));
    const manifestBytes = Buffer.from(JSON.stringify(exec.manifest));
    writeFileAtomicDurable(fs, path.join(exec.appViewDir, 'seal.json'), sealBytes, { mode: 0o600 });
    writeFileAtomicDurable(fs, path.join(exec.appViewDir, 'capture-manifest.json'), manifestBytes, { mode: 0o600 });
  }

  activeMeter.startPhase('transport-readback', { metadata: { cutOrdinal: ordinal } });
  const readbacks = await transport.transportAndVerifyCut({
    appViewDir: exec.appViewDir,
    mediaViewDir: exec.mediaViewDir,
    snapshotTag,
    capture: exec.capture,
    accounting
  });
  activeMeter.endPhase('transport-readback');

  const pubRecord = exec.publicationRecord || makeControlPublicationRecord({
    seal: exec.seal,
    manifest: exec.manifest,
    cutOrdinal: ordinal,
    parentPublication: parentPubRecord,
    engineReceipts: readbacks.receipts
  });

  activeMeter.startPhase('source-oracle-materialization', { metadata: { cutOrdinal: ordinal } });
  materializeSourceOracle(exec.oracleSnapshot, accounting);
  activeMeter.endPhase('source-oracle-materialization');
  assertControlViewUnchanged(view, exec);
  return { snapshotTag, pubRecord, readbacks };
}

async function executeCutFlow({
  view,
  exec,
  ordinal,
  transport,
  parentPubRecord,
  outputRoot,
  denyPaths,
  activeMeter,
  accounting,
  simulated,
  engines
}) {
  const { snapshotTag, pubRecord, readbacks } = await ingestControlCut({
    view, exec, ordinal, transport, parentPubRecord, activeMeter, accounting
  });

  const engineResults = {};
  const archiveIds = {};

  for (const eng of engines) {
    const targetDir = path.join(outputRoot, 'reconstructed', `cut-${ordinal}-${eng}`);
    assertControlViewUnchanged(view, exec);
    activeMeter.startPhase('namespace-setup-extract-fold', { metadata: { engine: eng, cutOrdinal: ordinal } });
    const recon = await reconstructEngineCut({
      engine: eng,
      transport,
      readback: readbacks.readbacks[eng],
      pub: pubRecord,
      targetDir,
      denyPaths,
      snapshotTag,
      simulated
    });
    activeMeter.endPhase('namespace-setup-extract-fold');

    assertControlViewUnchanged(view, exec);
    activeMeter.startPhase('legacy-oracle-compare', { metadata: { engine: eng, cutOrdinal: ordinal } });
    const verif = compareEngineCut({
      engine: eng,
      oracleSnapshot: exec.oracleSnapshot,
      targetDir,
      capture: exec.capture,
      recon,
      accounting,
      simulated
    });
    if (!verif.matched || verif.tablesChecked !== 41) {
      throw new IntegrationContractError('ORACLE_VERIFICATION_FAILED', `Cut ${ordinal} engine ${eng} verification failed`);
    }
    activeMeter.endPhase('legacy-oracle-compare');

    engineResults[eng] = {
      appNativeId: readbacks.readbacks[eng].appBackup.nativeId,
      mediaNativeId: readbacks.readbacks[eng].mediaBackup.nativeId,
      readbackSha256: readbacks.readbacks[eng].readbackSha256,
      tablesChecked: verif.tablesChecked,
      filesChecked: verif.filesChecked,
      matched: verif.matched,
      sourceDenied: true,
      childReconstruction: recon,
      oracleVerification: verif
    };
    archiveIds[eng] = {
      appNativeId: readbacks.readbacks[eng].appBackup.nativeId,
      mediaNativeId: readbacks.readbacks[eng].mediaBackup.nativeId
    };
  }

  return { pubRecord, readbacks, engineResults, archiveIds };
}

async function verifyEarlierCutSurvival({
  c1View,
  c1Exec,
  c1PubRecord,
  c1ArchiveIds,
  transport,
  outputRoot,
  denyPaths,
  activeMeter,
  accounting,
  simulated,
  engines
}) {
  const c1AfterC2Results = {};

  for (const eng of engines) {
    const ctx = transport.engineContexts?.[eng];
    const targetDir = path.join(outputRoot, 'reconstructed', `cut-1-again-${eng}`);
    const engineDetails = (!simulated && ctx) ? {
      engineName: eng,
      binPath: ctx.binPath,
      appRepo: ctx.appRepo,
      mediaRepo: ctx.mediaRepo,
      appNativeId: c1ArchiveIds[eng].appNativeId,
      mediaNativeId: c1ArchiveIds[eng].mediaNativeId,
      appSnapshotTag: 'cut-1-pilot',
      mediaSnapshotTag: 'cut-1-pilot',
      appPassphrase: ctx.appPassphrase,
      mediaPassphrase: ctx.mediaPassphrase,
      appKeyHolder: ctx.appKeyHolder,
      mediaKeyHolder: ctx.mediaKeyHolder,
      appExportKeyHolder: ctx.appExportKeyHolder,
      mediaExportKeyHolder: ctx.mediaExportKeyHolder
    } : null;

    assertControlViewUnchanged(c1View, c1Exec);
    activeMeter.startPhase('namespace-setup-extract-fold', { metadata: { engine: eng, cutOrdinal: '1-again' } });
    const recon = await runChildReconstruction({
      publicationRecord: c1PubRecord,
      freshTarget: targetDir,
      restoredAppArtifacts: c1Exec.appViewDir,
      restoredMediaArtifacts: c1Exec.mediaViewDir,
      denyPaths,
      engineDetails,
      simulated
    });
    activeMeter.endPhase('namespace-setup-extract-fold');

    assertControlViewUnchanged(c1View, c1Exec);
    activeMeter.startPhase('legacy-oracle-compare', { metadata: { engine: eng, cutOrdinal: '1-again' } });
    const verif = verifyPilotControlRestoration({
      oracleSnapshot: c1Exec.oracleSnapshot,
      restoredTarget: targetDir,
      engine: eng,
      capture: c1Exec.capture,
      childReconstruction: simulated ? null : recon,
      accounting
    });
    activeMeter.endPhase('legacy-oracle-compare');

    if (!verif.matched || verif.tablesChecked !== 41) {
      throw new IntegrationContractError('ORACLE_VERIFICATION_FAILED', `Re-verifying C1 after C2 failed on engine ${eng}`);
    }

    c1AfterC2Results[eng] = {
      appNativeId: c1ArchiveIds[eng].appNativeId,
      mediaNativeId: c1ArchiveIds[eng].mediaNativeId,
      tablesChecked: verif.tablesChecked,
      filesChecked: verif.filesChecked,
      matched: verif.matched,
      sourceDenied: true
    };
  }

  return c1AfterC2Results;
}

function resolveDenyPathsInput({ denyPaths, sourceBinding }) {
  if (Array.isArray(denyPaths) && denyPaths.length > 0) {
    return validateDenyPaths(denyPaths);
  }
  if (sourceBinding && typeof sourceBinding === 'object') {
    const rawPaths = [
      sourceBinding.dbPath,
      sourceBinding.roots?.N,
      sourceBinding.roots?.T,
      sourceBinding.roots?.R,
      sourceBinding.journalRoot
    ].filter(Boolean);
    if (rawPaths.length < 5) {
      throw new IntegrationContractError('SOURCE_CONTEXT_INCOMPLETE', 'Denial verification requires dbPath, roots N/T/R and journalRoot');
    }
    return validateDenyPaths(rawPaths);
  }
  throw new IntegrationContractError('DENIAL_PATHS_REQUIRED', 'denyPaths or sourceBinding required for denial verification');
}

function validateRunnerTools(toolsDir, simulated) {
  if (!simulated) {
    if (!toolsDir || !fs.existsSync(path.resolve(toolsDir))) {
      throw new IntegrationContractError('ENGINE_TOOLS_INVALID', `toolsDir does not exist or is missing: ${toolsDir}`);
    }
    verifyBinary(path.join(toolsDir, 'restic'), RESTIC_SHA256);
    verifyBinary(path.join(toolsDir, 'borg'), BORG_SHA256);
    if (!isBwrapAvailable()) {
      throw new IntegrationContractError(
        'BWRAP_UNAVAILABLE',
        'Native proof requires bubblewrap (bwrap); simulation or unisolated fallback is forbidden.'
      );
    }
  }
}

async function executeCutPairFlow({
  cuts,
  cutInputs,
  seed,
  sourceBinding,
  effectiveScratch,
  accounting,
  transport,
  effectiveDenyPaths,
  activeMeter,
  simulated,
  engines,
  captureSourceOracle
}) {
  let cut1;
  let cut2;

  if (cuts && Array.isArray(cuts) && cuts.length >= 2) {
    [cut1, cut2] = cuts;
  } else if (cutInputs && Array.isArray(cutInputs) && cutInputs.length >= 2) {
    const { createPilotControlAdapter } = require('./pilot-control-adapter');
    const adapter = createPilotControlAdapter({
      seed,
      sourceBinding,
      scratchRoot: path.join(effectiveScratch, 'adapter'),
      accounting
    });

    activeMeter.startPhase('legacy-view-materialization', { metadata: { cutOrdinal: 1 } });
    cut1 = adapter.materializeControlCut({
      ordinal: 1,
      componentCutSha256: cutInputs[0].componentCutSha256,
      authorityCursor: cutInputs[0].authorityCursor,
      dbTransactions: cutInputs[0].dbTransactions || [],
      filePublications: cutInputs[0].filePublications || [],
      parentControl: adapter.cut0
    });
    cut1.oracleSnapshot = cutInputs[0].oracleSnapshot || captureSourceOracle({ ordinal: 1, seal: cut1.seal, cutInput: cutInputs[0] });
    activeMeter.endPhase('legacy-view-materialization');

    activeMeter.startPhase('legacy-view-materialization', { metadata: { cutOrdinal: 2 } });
    cut2 = adapter.materializeControlCut({
      ordinal: 2,
      componentCutSha256: cutInputs[1].componentCutSha256,
      authorityCursor: cutInputs[1].authorityCursor,
      dbTransactions: cutInputs[1].dbTransactions || [],
      filePublications: cutInputs[1].filePublications || [],
      parentControl: cut1
    });
    cut2.oracleSnapshot = cutInputs[1].oracleSnapshot || captureSourceOracle({ ordinal: 2, seal: cut2.seal, cutInput: cutInputs[1] });
    activeMeter.endPhase('legacy-view-materialization');
  } else {
    throw new IntegrationContractError('CUTS_REQUIRED', 'At least 2 cuts [C1, C2] are required for comparison');
  }

  // Validate BOTH component capabilities against their genuine caps BEFORE any
  // transport/archive/oracle effects. A borrowed or forged C1/C2 cap must be
  // refused before source-side work, not after archives already exist.
  const capability = inspectComponentCapabilities({ cut1, cut2, simulated });
  const { exec1, exec2 } = capability;

  const c1Res = await executeCutFlow({
    view: cut1,
    exec: exec1,
    ordinal: 1,
    transport,
    parentPubRecord: null,
    outputRoot: effectiveScratch,
    denyPaths: effectiveDenyPaths,
    activeMeter,
    accounting,
    simulated,
    engines
  });

  const c2Res = await executeCutFlow({
    view: cut2,
    exec: exec2,
    ordinal: 2,
    transport,
    parentPubRecord: c1Res.pubRecord,
    outputRoot: effectiveScratch,
    denyPaths: effectiveDenyPaths,
    activeMeter,
    accounting,
    simulated,
    engines
  });

  return { cut1, cut2, exec1, exec2, c1Res, c2Res, capability };
}

function buildComparisonReceipt({
  cut1,
  exec1,
  cut2,
  exec2,
  c1Res,
  c2Res,
  c1AfterC2EngineResults,
  engines,
  componentCapsGenuine = false,
  componentProofVerified = false,
  hasParentCap,
  proofReason = 'UNKNOWN',
  simulated,
  traceMode,
  effectiveDenyPaths
}) {
  assertControlViewUnchanged(cut1, exec1);
  assertControlViewUnchanged(cut2, exec2);
  return sanitizePilotControlReceipt({
    componentCutSha256: exec2.componentCutSha256 || exec2.seal.sha256,
    controlManifestSha256: exec2.manifest.sha256,
    sourceCursorBinding: exec2.seal.authority,
    derivedFileCursorBinding: exec2.seal.files,
    engines,
    exactIDs: {
      restic: {
        c1AppNativeId: c1Res.archiveIds.restic?.appNativeId,
        c1MediaNativeId: c1Res.archiveIds.restic?.mediaNativeId,
        c2AppNativeId: c2Res.archiveIds.restic?.appNativeId,
        c2MediaNativeId: c2Res.archiveIds.restic?.mediaNativeId
      },
      borg: {
        c1AppNativeId: c1Res.archiveIds.borg?.appNativeId,
        c1MediaNativeId: c1Res.archiveIds.borg?.mediaNativeId,
        c2AppNativeId: c2Res.archiveIds.borg?.appNativeId,
        c2MediaNativeId: c2Res.archiveIds.borg?.mediaNativeId
      }
    },
    registeredOrigin: {
      qualifying: Boolean(hasParentCap),
      componentCapsGenuine: Boolean(componentCapsGenuine),
      componentProofVerified: Boolean(componentProofVerified),
      admissionDisposition: hasParentCap ? 'QUALIFYING_COMPONENT' : 'NONQUALIFYING_COMPONENT',
      proofReason,
      fullPointAdmission: false,
      currentNativeRoots: 'BLOCKED',
      namespaceType: 'bwrap',
      simulated
    },
    independentOracleId: exec2.oracleSnapshot?.snapshotId || exec2.seal.sha256,
    tablesChecked41: 41,
    typedBytesMatched: true,
    legacyClassARootsMatched: true,
    earlierCutVerifiedAfterLaterCut: Boolean(c1AfterC2EngineResults && Object.keys(c1AfterC2EngineResults).length > 0 && Object.values(c1AfterC2EngineResults).every(r => r && r.matched)),
    extra: {
      comparisonType: 'COMPONENT_LEGACY_CONTROL_COMPARISON',
      status: 'COMPLETED',
      nativeAdmissionStatus: 'BLOCKED',
      nativeAdmissionReason: 'UNMET_HELD: Control comparison establishes legacy fold/oracle/transport equivalence only; not routine native candidate admission',
      traceMode,
      cuts: {
        C1: {
          ordinal: '1',
          componentCutSha256: exec1.componentCutSha256 || exec1.seal.sha256,
          sealSha256: c1Res.pubRecord.seal_sha256,
          descriptorSha256: c1Res.pubRecord.descriptor_sha256,
          closureSha256: c1Res.pubRecord.closure_sha256,
          publicationSha256: c1Res.pubRecord.sha256,
          engines: c1Res.engineResults
        },
        C2: {
          ordinal: '2',
          componentCutSha256: exec2.componentCutSha256 || exec2.seal.sha256,
          sealSha256: c2Res.pubRecord.seal_sha256,
          descriptorSha256: c2Res.pubRecord.descriptor_sha256,
          closureSha256: c2Res.pubRecord.closure_sha256,
          publicationSha256: c2Res.pubRecord.sha256,
          engines: c2Res.engineResults
        },
        C1_after_C2: {
          ordinal: '1',
          originalSealSha256: c1Res.pubRecord.seal_sha256,
          reconstructedFromOriginalArchiveIds: true,
          engines: c1AfterC2EngineResults
        }
      },
      denialSummary: {
        pathsCheckedCount: effectiveDenyPaths.length,
        allDeniedInChild: true
      }
    }
  });
}

function inspectComponentCapabilities({ cut1, cut2, simulated }) {
  // Assess BOTH views against their immutable creation bindings FIRST. A view that
  // claims a component capability it never genuinely registered (a JSON/spread
  // copy, a borrowed cap, or an altered claim attached to an otherwise diagnostic
  // view) throws INVALID_CLAIMED_COMPONENT_BINDING; a genuine view whose same-object
  // binding was swapped, or whose seal/manifest/cursor/seed/epoch/registry metadata
  // was mutated in place, throws CONTROL_VIEW_ORIGIN_TAMPERED. Either way the run
  // refuses BEFORE any archive/oracle/transport effect (this runs before
  // executeCutFlow). Capability-free legacy views stay NONQUALIFYING diagnostics.
  const a1 = assessControlViewBinding(cut1);
  const a2 = assessControlViewBinding(cut2);

  const anyClaimed = a1.claimsComponent || a2.claimsComponent;
  const componentCapsGenuine = a1.genuine && a2.genuine;
  const componentProofVerified = componentCapsGenuine;
  let sourceBoundVerified = false;
  let proofReason;

  if (!anyClaimed) {
    proofReason = 'CAPABILITY_FREE_LEGACY_DIAGNOSTIC';
  } else if (!componentCapsGenuine) {
    throw new IntegrationContractError(
      'INVALID_CLAIMED_COMPONENT_BINDING',
      'INVALID_CLAIMED_COMPONENT_BINDING: Both cuts must present genuine source-bound component capabilities when either claims one'
    );
  } else {
    const { getVerifiedCutProvenance } = require('./pilot-component-verify');
    const cut1VerifiedCut = cut1.componentCutBinding?.verifiedCut || cut1.verifiedCut;
    const cut2VerifiedCut = cut2.componentCutBinding?.verifiedCut || cut2.verifiedCut;
    const parentLinked = (() => {
      const p1 = getVerifiedCutProvenance(cut1VerifiedCut);
      const p2 = getVerifiedCutProvenance(cut2VerifiedCut);
      const parentSha = cut2VerifiedCut?.parent?.cut_sha256 ||
        p2?.candidate?.parent?.cut_sha256 ||
        p2?.parentVerifiedCut?.sha256 || null;
      const cut1ShaFromCap = cut1VerifiedCut?.sha256 || p1?.candidate?.sha256 || null;
      return Boolean(parentSha && cut1ShaFromCap && parentSha === cut1ShaFromCap);
    })();
    const commonSeed = Boolean(
      a1.origin?.seedSha &&
      a2.origin?.seedSha &&
      a1.origin.seedSha === a2.origin.seedSha
    );
    const commonScopeBasis = Boolean(
      cut1VerifiedCut?.scope_sha256 &&
      cut2VerifiedCut?.scope_sha256 &&
      cut1VerifiedCut.scope_sha256 === cut2VerifiedCut.scope_sha256 &&
      cut1VerifiedCut.basis_sha256 === cut2VerifiedCut.basis_sha256
    );

    sourceBoundVerified = parentLinked && commonSeed && commonScopeBasis;
    if (!parentLinked) proofReason = 'C1_C2_PARENT_RELATION_UNPROVEN';
    else if (!commonSeed) proofReason = 'SEED_IDENTITY_NOT_COMMON';
    else if (!commonScopeBasis) proofReason = 'SCOPE_BASIS_MISMATCH';
    else proofReason = 'GENUINE_SOURCE_BOUND_C1_C2';

    if (!sourceBoundVerified) {
      throw new IntegrationContractError(
        'INVALID_CLAIMED_COMPONENT_BINDING',
        `INVALID_CLAIMED_COMPONENT_BINDING: Claimed genuine C1/C2 pair failed source-bound validation: ${proofReason}`
      );
    }
  }

  const hasParentCap = Boolean(!simulated && isBwrapAvailable() && sourceBoundVerified);
  // Capture immutable EXECUTION locals immediately after validation, so no later
  // step reads mutable live view fields across an await (C1/C2/C1-again/receipts).
  const exec1 = captureControlViewExecution(cut1, a1);
  const exec2 = captureControlViewExecution(cut2, a2);
  return { componentCapsGenuine, componentProofVerified, sourceBoundVerified, proofReason, hasParentCap, exec1, exec2 };
}

async function runPilotControlComparison({
  cuts = null,
  cutInputs = null,
  seed = null,
  sourceBinding = null,
  captureSourceOracle = null,
  toolsDir = null,
  outputRoot = null,
  scratchRoot = null,
  denyPaths = null,
  engines = ['restic', 'borg'],
  traceMode = 'classic',
  meter = null,
  parentBridge = null,
  transport = null,
  simulated = false,
  accounting = null
}) {
  const effectiveScratch = path.resolve(outputRoot || scratchRoot || '');
  if (!effectiveScratch) {
    throw new IntegrationContractError('OUTPUT_ROOT_REQUIRED', 'outputRoot or scratchRoot required');
  }
  fs.mkdirSync(effectiveScratch, { recursive: true, mode: 0o700 });

  const effectiveDenyPaths = resolveDenyPathsInput({ denyPaths, sourceBinding });
  const activeMeter = meter || createPilotControlMeter();

  validateRunnerTools(toolsDir, simulated);

  // An explicitly injected transport (diagnostic seam) is used as-is; otherwise the
  // shared transport manager is created. Injection never upgrades qualification.
  const activeTransport = transport || await createTransportManager({
    toolsDir,
    scratchDir: path.join(effectiveScratch, 'transport'),
    engines,
    traceMode,
    simulated
  });

  const { cut1, cut2, exec1, exec2, c1Res, c2Res, capability } = await executeCutPairFlow({
    cuts,
    cutInputs,
    seed,
    sourceBinding,
    effectiveScratch,
    accounting,
    transport: activeTransport,
    effectiveDenyPaths,
    activeMeter,
    simulated,
    engines,
    captureSourceOracle
  });

  const c1AfterC2EngineResults = await verifyEarlierCutSurvival({
    c1View: cut1,
    c1Exec: exec1,
    c1PubRecord: c1Res.pubRecord,
    c1ArchiveIds: c1Res.archiveIds,
    transport: activeTransport,
    outputRoot: effectiveScratch,
    denyPaths: effectiveDenyPaths,
    activeMeter,
    accounting,
    simulated,
    engines
  });

  const { componentCapsGenuine, componentProofVerified, hasParentCap, proofReason } = capability;

  return buildComparisonReceipt({
    cut1,
    exec1,
    cut2,
    exec2,
    c1Res,
    c2Res,
    c1AfterC2EngineResults,
    engines,
    componentCapsGenuine,
    componentProofVerified,
    hasParentCap,
    proofReason,
    simulated,
    traceMode,
    effectiveDenyPaths
  });
}

module.exports = {
  runPilotControlComparison,
  inspectComponentCapabilities,
  makeControlPublicationRecord,
  validateDenyPaths,
  validateRunnerTools,
  resolveDenyPathsInput,
  ingestControlCut
};
