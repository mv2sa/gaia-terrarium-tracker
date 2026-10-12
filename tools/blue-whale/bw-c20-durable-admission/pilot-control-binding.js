'use strict';

// Private, non-forgeable provenance for control views built from an actual
// verified component cut.
//
// Creation-time booleans are not enough: a genuine view's mutable
// `componentCutBinding` can be swapped for another genuine cap (C1 -> C2/C3)
// while the booleans captured at creation still read true. This module therefore
// stores an IMMUTABLE wire/content snapshot at creation time (capability identity
// and sha, seal/manifest canonical bytes, original source DB/FILE cursors with
// schema/spec/incarnations, the derived FILE cursor, seed, epoch and registry)
// and revalidates the CURRENT view object against it. A same-object cap swap, a
// caller-replacement cap, or an in-place seal/manifest/cursor/seed/epoch/registry
// mutation is refused rather than silently downgraded to a nonqualifying
// diagnostic. JSON clones, spread copies and borrowed caps never register here.
const fs = require('fs');
const path = require('path');
const { canonicalJson, sha256Hex, IntegrationContractError } = require('./contracts');

function safeIsVerifiedCut(cut) {
  try {
    const { isVerifiedCut } = require('./pilot-component-verify');
    return typeof isVerifiedCut === 'function' ? isVerifiedCut(cut) : false;
  } catch (_) {
    return false;
  }
}

function normalizeDbCursor(cursor) {
  return {
    sequence: String(cursor.sequence ?? cursor.seq ?? '0'),
    digest: String(cursor.digest),
    incarnation: String(cursor.incarnation ?? cursor.epoch),
    schemaDigest: String(cursor.schemaDigest ?? cursor.schema_digest),
    specDigest: String(cursor.specDigest ?? cursor.spec_digest)
  };
}

function normalizeFileCursor(cursor) {
  return {
    sequence: String(cursor.sequence),
    digest: String(cursor.digest),
    rootIncarnations: { ...(cursor.rootIncarnations || {}) }
  };
}

function normalizeDbOrNull(cursor) {
  return cursor && typeof cursor === 'object' ? normalizeDbCursor(cursor) : null;
}

function normalizeFileOrNull(cursor) {
  return cursor && typeof cursor === 'object' ? normalizeFileCursor(cursor) : null;
}

function canonicalOrNull(value) {
  return value === null || value === undefined ? null : canonicalJson(value);
}

// A view CLAIMS a component capability when it presents an actual verified-cut
// capability or a claimed component cut sha/seed reference. A capability-free
// legacy diagnostic presents none of these and stays explicitly NONQUALIFYING.
function viewClaimsComponent(view) {
  const binding = view?.componentCutBinding;
  return Boolean(
    (binding && (binding.verifiedCut || binding.componentCutSha256 || binding.seedRef)) ||
    view?.verifiedCut
  );
}

const CONTROL_VIEW_ORIGINS = new WeakMap();

function registerControlViewOrigin(view, {
  componentCutBinding,
  controlFileCursor,
  sourceAuthorityCursor,
  sourceFileCursor,
  seal,
  manifest = null
}) {
  const cap = componentCutBinding?.verifiedCut;
  if (!cap || !safeIsVerifiedCut(cap)) return;

  const capThrough = cap.authority?.through ? normalizeDbCursor(cap.authority.through) : null;
  const capFileThrough = cap.files?.through ? normalizeFileCursor(cap.files.through) : null;
  const sealAuthority = normalizeDbCursor(seal.authority);
  const authorityBound = Boolean(capThrough && canonicalJson(sealAuthority) === canonicalJson(capThrough));
  // The ORIGINAL source file cursor (with root incarnations) must match the
  // capability's files.through exactly. This is deliberately separate from the
  // derived legacy file chain (controlFileCursor), which advances with the
  // control's own publication rows and would otherwise be a circular check.
  const originalFileCursor = normalizeFileCursor(sourceFileCursor || cap.files?.through);
  const fileBound = Boolean(capFileThrough && canonicalJson(originalFileCursor) === canonicalJson(capFileThrough));
  const declaredCutSha = componentCutBinding.componentCutSha256 || cap.sha256;
  const cutShaBound = cap.sha256 === declaredCutSha;
  const epochSha256 = componentCutBinding.epochSha256 || cap.epochSha256 || null;
  // The declared epoch must be exactly hash(capability incarnation): a caller
  // cannot pair a genuine cap with an arbitrary epoch value.
  const capIncarnation = cap.authority?.through?.incarnation ?? cap.authority?.through?.epoch ?? null;
  const expectedEpochSha256 = capIncarnation === null || capIncarnation === undefined
    ? null
    : sha256Hex(String(capIncarnation));
  const epochBound = typeof epochSha256 === 'string' && /^[0-9a-f]{64}$/.test(epochSha256) &&
    expectedEpochSha256 !== null && epochSha256 === expectedEpochSha256;
  const capSeedSha = cap.seed?.sha256 || null;
  const bindingSeedSha = componentCutBinding.seedRef?.sha256 || null;
  const seedBound = Boolean(capSeedSha && bindingSeedSha && capSeedSha === bindingSeedSha);

  CONTROL_VIEW_ORIGINS.set(view, Object.freeze({
    cutSha: cap.sha256,
    declaredComponentCutSha256: declaredCutSha,
    sealCanonical: canonicalJson(seal),
    manifestCanonical: manifest ? canonicalJson(manifest) : null,
    capAuthorityThroughCanonical: canonicalOrNull(capThrough),
    capFileThroughCanonical: canonicalOrNull(capFileThrough),
    originalSourceAuthorityCursorCanonical: canonicalOrNull(normalizeDbOrNull(sourceAuthorityCursor)),
    originalSourceFileCursorCanonical: canonicalJson(originalFileCursor),
    derivedControlFileCursorCanonical: canonicalJson(normalizeFileCursor(controlFileCursor)),
    capSeedSha,
    bindingSeedSha,
    seedSha: capSeedSha,
    epochSha256,
    registryVersion: componentCutBinding.registryVersion ?? null,
    authorityBound,
    fileBound,
    cutShaBound,
    epochBound,
    seedBound,
    genuineSourceBound: authorityBound && fileBound && cutShaBound && epochBound && seedBound
  }));
}

// Revalidate the CURRENT view object against its immutable creation snapshots and
// its currently attached capability. Returns { status: 'NO_ORIGIN' } for a
// capability-free legacy view (nonqualifying allowed) or { status: 'VALID',
// origin }. Throws for a view that WAS created with a genuine cap but no longer
// matches it, and for a view that CLAIMS a component capability it never
// genuinely registered. Both cases are refused before archive/oracle effects.
function revalidateControlViewOrigin(view) {
  const origin = CONTROL_VIEW_ORIGINS.get(view);
  if (!origin) {
    if (viewClaimsComponent(view)) {
      throw new IntegrationContractError(
        'INVALID_CLAIMED_COMPONENT_BINDING',
        'INVALID_CLAIMED_COMPONENT_BINDING: Control view claims a component capability without a registered genuine creation binding'
      );
    }
    return { status: 'NO_ORIGIN', origin: null };
  }

  const binding = view.componentCutBinding;
  const currentCap = binding?.verifiedCut || view.verifiedCut || null;
  const currentCapSha = currentCap?.sha256 || null;
  const currentDeclaredSha = binding?.componentCutSha256 ?? view.componentCutSha256 ?? null;
  const currentSealCanonical = canonicalJson(view.seal);
  const currentManifestCanonical = view.manifest ? canonicalJson(view.manifest) : null;
  const currentSealAuthorityCanonical = canonicalOrNull(normalizeDbOrNull(view.seal?.authority));
  const currentSourceFileCanonical = canonicalOrNull(normalizeFileOrNull(view.sourceFileCursor));
  const currentSourceDbCanonical = canonicalOrNull(normalizeDbOrNull(view.sourceDbCursor ?? view.dbCursor));
  const currentDerivedFileCanonical = canonicalOrNull(normalizeFileOrNull(view.controlFileCursor));
  const currentCapSeedSha = currentCap?.seed?.sha256 || null;
  const currentBindingSeedSha = binding?.seedRef?.sha256 || null;
  const currentEpoch = binding?.epochSha256 ?? view.seal?.epoch_sha256 ?? null;
  const currentRegistry = binding?.registryVersion ?? view.seal?.registry_version ?? null;

  const mismatches = [];
  if (!currentCap || !safeIsVerifiedCut(currentCap) || currentCapSha !== origin.cutSha) mismatches.push('capIdentity');
  if (currentDeclaredSha !== origin.declaredComponentCutSha256) mismatches.push('declaredComponentCutSha256');
  if (currentSealCanonical !== origin.sealCanonical) mismatches.push('seal');
  if (origin.manifestCanonical !== null && currentManifestCanonical !== origin.manifestCanonical) mismatches.push('manifest');
  if (origin.capAuthorityThroughCanonical !== null && currentSealAuthorityCanonical !== origin.capAuthorityThroughCanonical) mismatches.push('authorityThrough');
  if (origin.originalSourceAuthorityCursorCanonical !== null && currentSourceDbCanonical !== origin.originalSourceAuthorityCursorCanonical) mismatches.push('sourceDbCursor');
  if (currentSourceFileCanonical !== origin.originalSourceFileCursorCanonical) mismatches.push('fileThrough');
  if (currentDerivedFileCanonical !== origin.derivedControlFileCursorCanonical) mismatches.push('derivedFileCursor');
  if (currentCapSeedSha !== origin.capSeedSha) mismatches.push('capSeed');
  if (currentBindingSeedSha !== origin.bindingSeedSha) mismatches.push('bindingSeed');
  if (currentEpoch !== origin.epochSha256) mismatches.push('epoch');
  if (currentRegistry !== origin.registryVersion) mismatches.push('registry');

  if (mismatches.length) {
    throw new IntegrationContractError(
      'CONTROL_VIEW_ORIGIN_TAMPERED',
      `CONTROL_VIEW_ORIGIN_TAMPERED: Control view no longer matches its immutable creation binding: ${mismatches.join(',')}`
    );
  }
  if (!origin.genuineSourceBound) {
    throw new IntegrationContractError(
      'CONTROL_VIEW_NOT_GENUINELY_BOUND',
      'CONTROL_VIEW_NOT_GENUINELY_BOUND: Control view carries a verified cap that did not genuinely bind to its source'
    );
  }
  return { status: 'VALID', origin };
}

// Assessment used by the runner: capability-free legacy views are returned as
// NONQUALIFYING; a claimed component that is not genuinely source-bound is
// refused here (throws) instead of being downgraded.
function safeGetBoundProof(view) {
  try {
    const { getBoundControlViewProof } = require('./pilot-comparison-bridge');
    return typeof getBoundControlViewProof === 'function' ? getBoundControlViewProof(view) : null;
  } catch (_) {
    return null;
  }
}

function safeGetOracleOrigin(snapshot) {
  try {
    const { getSourceOracleOrigin } = require('./oracle');
    return typeof getSourceOracleOrigin === 'function' ? getSourceOracleOrigin(snapshot) : null;
  } catch (_) {
    return null;
  }
}

function canonicalPath(p) {
  if (!p) return null;
  try {
    return fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
  } catch (_) {
    return path.resolve(p);
  }
}

// The frozen oracle attached to a genuine view must have been pinned against the
// SAME enrolled source the bridge validated (dbPath, roots N/T/R, journalRoot)
// and the view's own seal. A missing, replaced or rebound oracle is refused here,
// before any archive/transport effect.
function assertOracleBoundToEnrolledSource(view, enrolledSource) {
  const oracleOrigin = view.oracleSnapshot ? safeGetOracleOrigin(view.oracleSnapshot) : null;
  if (!oracleOrigin) {
    throw new IntegrationContractError(
      'ORACLE_BINDING_MISSING',
      'ORACLE_BINDING_MISSING: Control view has no registered frozen source oracle bound to its enrolled source'
    );
  }
  const enrolled = enrolledSource || null;
  const rootsMatch = Boolean(
    oracleOrigin.roots && enrolled?.roots &&
    ['N', 'T', 'R'].every(r => canonicalPath(oracleOrigin.roots[r]) === canonicalPath(enrolled.roots[r]))
  );
  const sourceMatches = Boolean(
    enrolled &&
    canonicalPath(oracleOrigin.dbPath) === canonicalPath(enrolled.dbPath) &&
    rootsMatch &&
    canonicalPath(oracleOrigin.journalRoot) === canonicalPath(enrolled.journalRoot)
  );
  const sealMatches = oracleOrigin.sealCanonical === null || oracleOrigin.sealCanonical === canonicalJson(view.seal);
  if (!sourceMatches || !sealMatches) {
    throw new IntegrationContractError(
      'ORACLE_SOURCE_MISMATCH',
      'ORACLE_SOURCE_MISMATCH: Control view oracle source/seal does not match the bridge enrolled source'
    );
  }
}

function assessControlViewBinding(view) {
  const origin = CONTROL_VIEW_ORIGINS.get(view) || null;
  const claimsComponent = viewClaimsComponent(view);
  if (!origin && !claimsComponent) {
    return { claimsComponent: false, genuine: false, origin: null, reason: 'CAPABILITY_FREE_LEGACY_DIAGNOSTIC' };
  }
  const result = revalidateControlViewOrigin(view);
  if (result.status !== 'VALID') {
    return { claimsComponent: true, genuine: false, origin: result.origin, reason: 'NOT_VALID' };
  }
  // Require the bridge-private bound-view proof: the view's currently attached cap
  // must be the exact cap the bridge bound, together with the enrolled source.
  const proof = safeGetBoundProof(view);
  const currentCap = view.componentCutBinding?.verifiedCut || view.verifiedCut || null;
  if (!proof || !proof.verifiedCut || proof.verifiedCut !== currentCap ||
      proof.verifiedCut.sha256 !== origin.cutSha || !proof.enrolledSource) {
    throw new IntegrationContractError(
      'INVALID_CLAIMED_COMPONENT_BINDING',
      'INVALID_CLAIMED_COMPONENT_BINDING: Control view lacks a matching bridge-private bound-view proof'
    );
  }
  assertOracleBoundToEnrolledSource(view, proof.enrolledSource);
  return { claimsComponent: true, genuine: true, origin, reason: null };
}

function freezeClone(value) {
  if (value === null || value === undefined) return value;
  return require('./pilot-component-cut').deepCloneAndFreeze(value);
}

// Capture an immutable EXECUTION binding for a validated view, immediately after
// assessControlViewBinding. It keeps the ACTUAL oracle snapshot object identity
// (the WeakMap identity is never cloned), deep-frozen clones of the seal/manifest
// plus a local capture, the frozen source cursors, the component binding identity
// and the registered bridge proof. Every later transport/extraction/oracle/repeat/
// receipt step must use ONLY these locals, never the live view fields.
function captureControlViewExecution(view, assessment) {
  const a = assessment || assessControlViewBinding(view);
  const binding = view.componentCutBinding || view.componentBinding || null;
  const oracleSnapshot = view.oracleSnapshot || null;
  const manifest = freezeClone(view.manifest);
  return Object.freeze({
    genuine: a.genuine,
    claimsComponent: a.claimsComponent,
    origin: a.origin,
    oracleSnapshot,
    proof: a.genuine ? safeGetBoundProof(view) : null,
    seal: freezeClone(view.seal),
    manifest,
    capture: Object.freeze({ manifest, appViewDir: view.appViewDir || null, mediaViewDir: view.mediaViewDir || null }),
    appViewDir: view.appViewDir || null,
    mediaViewDir: view.mediaViewDir || null,
    componentCutBinding: binding,
    componentCutSha256: binding?.componentCutSha256 || view.componentCutSha256 || null,
    verifiedCut: view.verifiedCut || binding?.verifiedCut || null,
    publicationRecord: view.publicationRecord || null,
    sealCanonical: canonicalJson(view.seal),
    manifestCanonical: canonicalJson(view.manifest),
    captureCanonical: canonicalJson(view.capture || null),
    sourceFileCursorCanonical: canonicalOrNull(normalizeFileOrNull(view.sourceFileCursor)),
    sourceDbCursorCanonical: canonicalOrNull(normalizeDbOrNull(view.sourceDbCursor ?? view.dbCursor)),
    controlFileCursorCanonical: canonicalOrNull(normalizeFileOrNull(view.controlFileCursor))
  });
}

// Refuse at a critical use if the live view diverged from its captured execution
// binding: current oracle identity differs, wire metadata (seal/manifest/capture)
// diverges, the component binding or source cursors changed, or the captured
// oracle no longer matches its registered proof's enrolled source.
function assertControlViewUnchanged(view, exec) {
  if (!view || !exec) {
    throw new IntegrationContractError(
      'CONTROL_EXECUTION_BINDING_REQUIRED',
      'CONTROL_EXECUTION_BINDING_REQUIRED: captured execution binding required'
    );
  }
  if (exec.oracleSnapshot && view.oracleSnapshot !== exec.oracleSnapshot) {
    throw new IntegrationContractError(
      'ORACLE_BINDING_REPLACED',
      'ORACLE_BINDING_REPLACED: control view oracle changed after validation'
    );
  }
  const wire = [
    ['seal', canonicalJson(view.seal), exec.sealCanonical],
    ['manifest', canonicalJson(view.manifest), exec.manifestCanonical],
    ['capture', canonicalJson(view.capture || null), exec.captureCanonical]
  ];
  for (const [name, current, expected] of wire) {
    if (current !== expected) {
      throw new IntegrationContractError(
        'CONTROL_VIEW_ORIGIN_TAMPERED',
        `CONTROL_VIEW_ORIGIN_TAMPERED: ${name} changed after validation`
      );
    }
  }
  if ((view.componentCutBinding || view.componentBinding || null) !== exec.componentCutBinding ||
      canonicalOrNull(normalizeFileOrNull(view.sourceFileCursor)) !== exec.sourceFileCursorCanonical ||
      canonicalOrNull(normalizeDbOrNull(view.sourceDbCursor ?? view.dbCursor)) !== exec.sourceDbCursorCanonical ||
      canonicalOrNull(normalizeFileOrNull(view.controlFileCursor)) !== exec.controlFileCursorCanonical) {
    throw new IntegrationContractError(
      'CONTROL_VIEW_ORIGIN_TAMPERED',
      'CONTROL_VIEW_ORIGIN_TAMPERED: control view wire metadata or cursors changed after validation'
    );
  }
  if (exec.genuine) {
    const proof = safeGetBoundProof(view);
    if (!proof || proof.verifiedCut !== exec.proof.verifiedCut ||
        proof.enrolledSource !== exec.proof.enrolledSource) {
      throw new IntegrationContractError(
        'CONTROL_VIEW_ORIGIN_TAMPERED',
        'CONTROL_VIEW_ORIGIN_TAMPERED: bound-view proof changed after validation'
      );
    }
    assertOracleBoundToEnrolledSource({ oracleSnapshot: exec.oracleSnapshot, seal: exec.seal }, exec.proof.enrolledSource);
  }
}

module.exports = {
  registerControlViewOrigin,
  assessControlViewBinding,
  captureControlViewExecution,
  assertControlViewUnchanged
};
