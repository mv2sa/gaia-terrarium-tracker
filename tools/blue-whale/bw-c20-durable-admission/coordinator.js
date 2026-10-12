'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomicDurable } = require('../../../lib/atomic-write');
const { captureStable, validateCaptureObjects } = require('./core-capture');
const { resolveClosure } = require('./core-closure');
const { createPublicationAuthority } = require('./publication');
const { assertSourceContextEligible } = require('./native-source-support');
const { FORMAT_SEAL, FORMAT_PUBLICATION, ZERO_DIGEST, canonicalJson, sha256Hex,
  validateSealWire, validatePublicationWire, validateCaptureManifest, IntegrationContractError } = require('./contracts');

const verifiedCandidates = new WeakMap();
const fail = (code, message) => { throw new IntegrationContractError(code, message); };
const signed = object => ({ ...object, sha256: sha256Hex(canonicalJson(object)) });

function prepareCandidate({ fixtureBinding, parentPublication = null, dbRecorder, filePublisher, sourceContext = null }) {
  if (sourceContext) {
    if (parentPublication) validatePublicationWire(parentPublication);
    assertSourceContextEligible({ sourceContext, dbRecorder, filePublisher,
      cutOrdinal: parentPublication ? BigInt(parentPublication.ordinal) + 1n : 1n });
  }
  if (!fixtureBinding?.fixtureId || !fixtureBinding.incarnations || !dbRecorder || !filePublisher) fail('CANDIDATE_REQUIRED', 'Explicit source binding and both publishers are required');
  if (parentPublication) validatePublicationWire(parentPublication);
  return { candidateId: crypto.randomUUID(), fixtureBinding, parentPublication, dbRecorder, filePublisher,
    ...(sourceContext ? { sourceContext } : {}) };
}

async function sealCandidate({ candidate, barrier, dbRecorder, filePublisher, freezeOracle,
  resolvedInventory, dependencyIndex, sealRoot, sourceContext = null }) {
  const nativeContext = sourceContext || candidate?.sourceContext;
  if (nativeContext) {
    if (candidate?.parentPublication) validatePublicationWire(candidate.parentPublication);
    assertSourceContextEligible({ sourceContext: nativeContext, candidate, dbRecorder, filePublisher,
      cutOrdinal: candidate?.parentPublication ? BigInt(candidate.parentPublication.ordinal) + 1n : 1n });
  }
  if (!path.isAbsolute(sealRoot || '')) fail('SEAL_ROOT_REQUIRED', 'Explicit private seal root is required');
  const token = await barrier.drain();
  let pinned = null;
  let completed = false;
  try {
    dbRecorder.assertEligible(); filePublisher.assertSealable();
    const authority = dbRecorder.cursor(), files = filePublisher.cursor();
    const closure = resolveClosure({ candidate, authorityCursor: authority, fileCursor: files, filePublisher, resolvedInventory, dependencyIndex });
    const epoch = candidate.fixtureBinding.epochSha256;
    if (!/^[0-9a-f]{64}$/.test(epoch || '')) fail('EPOCH_REQUIRED', 'Explicit reviewed source epoch is required');
    const seal = signed({ format: FORMAT_SEAL, version: 1, seal_id: `seal-${crypto.randomUUID()}`,
      parent_publication_sha256: candidate.parentPublication?.sha256 || ZERO_DIGEST,
      cutoff_utc: new Date().toISOString(), fixture_id: candidate.fixtureBinding.fixtureId,
      root_incarnations: { ...candidate.fixtureBinding.incarnations }, epoch_sha256: epoch,
      authority, files, registry_version: closure.registryVersion, dependency_index_sha256: closure.dependencyDigest,
      resolved_inventory: closure.inventory, dependency_index: dependencyIndex, missing_evidence: candidate.fixtureBinding.missingEvidence || [] });
    validateSealWire(seal);
    // freezeOracle pins a read transaction/version handles only; full reads occur after release.
    if (typeof freezeOracle !== 'function') fail('ORACLE_PIN_REQUIRED', 'Independent source snapshot pin is required');
    const oracleSnapshot = freezeOracle(seal);
    pinned = oracleSnapshot;
    fs.mkdirSync(sealRoot, { recursive: true, mode: 0o700 });
    const sealFilePath = path.join(sealRoot, `${seal.sha256}.json`);
    if (fs.existsSync(sealFilePath)) fail('SEAL_EXISTS', 'Seal identity cannot be overwritten');
    writeFileAtomicDurable(fs, sealFilePath, JSON.stringify(seal), { mode: 0o600 });
    completed = true;
    return { seal, oracleSnapshot, sealFilePath };
  } finally { if (!completed && pinned?.close) pinned.close(); barrier.reopen(token); }
}

function captureCandidate(options) { return captureStable(options); }

function makeCandidateRecord({ seal, capture, transportReadbacks, parentPublication = null, dbRecorder }) {
  validateSealWire(seal); validateCaptureManifest(capture.manifest);
  if (capture.manifest.seal_sha256 !== seal.sha256 || seal.parent_publication_sha256 !== (parentPublication?.sha256 || ZERO_DIGEST)) fail('CANDIDATE_BINDING_MISMATCH', 'Capture, seal or parent differs');
  const record = { format: FORMAT_PUBLICATION, version: 1, ordinal: String(parentPublication ? BigInt(parentPublication.ordinal) + 1n : 1n),
    publication_id: `pub-${seal.sha256}`, parent: parentPublication && { publication_id: parentPublication.publication_id, sha256: parentPublication.sha256 },
    seal_sha256: seal.sha256, authority: seal.authority, files: seal.files, descriptor_sha256: capture.manifest.sha256,
    closure_sha256: seal.dependency_index_sha256, coverage_sha256: sha256Hex(canonicalJson(dbRecorder.coverage())),
    engine_receipts: transportReadbacks.receipts, verification_scope: { new_payload_readback: 'candidate', required_metadata: 'candidate', unread_ancestor_payload: 'not-scrubbed' } };
  return signed(record);
}

function verifyCandidate({ seal, capture, transportReadbacks, parentPublication = null, dbRecorder,
  oracleVerification, requiredEngines = ['restic', 'borg'] }) {
  validateSealWire(seal); validateCaptureManifest(capture.manifest); validateCaptureObjects(capture);
  if (!Array.isArray(requiredEngines) || !requiredEngines.length || new Set(requiredEngines).size !== requiredEngines.length ||
      requiredEngines.some(engine => !['restic', 'borg'].includes(engine))) fail('ENGINE_SCOPE_REQUIRED', 'Explicit native engine scope is invalid');
  const receipts = transportReadbacks?.receipts;
  if (!Array.isArray(receipts) || receipts.length !== requiredEngines.length) fail('EMPTY_RECEIPTS_REJECTED', 'All required native engine receipts are mandatory');
  for (const engine of requiredEngines) {
    if (receipts.filter(receipt => receipt.engine === engine).length !== 1) fail('NATIVE_RECEIPT_REQUIRED', 'Simulated, duplicated or missing engine evidence cannot qualify');
  }
  const transport = require('./transport');
  const oracle = require('./oracle');
  const { getReconstructionOrigin } = require('./restoration-origin');
  if (typeof transport.isVerifiedTransportReadbacks !== 'function' || !transport.isVerifiedTransportReadbacks(transportReadbacks, capture)) fail('TRANSPORT_PROVENANCE_REQUIRED', 'Readback verification must come from native transport execution');
  if (typeof oracle.isVerifiedOracleResult !== 'function' || !oracle.isVerifiedOracleResult(oracleVerification, seal, capture, { requireOrigin: true })) fail('ORACLE_VERIFICATION_REQUIRED', 'Independent actual source comparisons for every required engine/cut are mandatory');
  if (Object.keys(oracleVerification).sort().join(',') !== [...requiredEngines].sort().join(',')) fail('ORACLE_ENGINE_SCOPE_MISMATCH', 'Oracle did not compare every declared engine');

  for (const engine of requiredEngines) {
    const val = oracleVerification[engine];
    const targetOracleResult = val?.oracleVerification || val;
    const prov = oracle.getVerifiedOracleProvenance(targetOracleResult);

    if (!prov || !prov.hasRegisteredOrigin || !prov.origin || !prov.childReconstruction) {
      fail('UNREGISTERED_RECONSTRUCTION_ORIGIN', `Engine ${engine} oracle verification lacks registered reconstruction origin`);
    }

    const registeredOrigin = getReconstructionOrigin(prov.childReconstruction);
    if (!registeredOrigin || !registeredOrigin.qualifying) {
      fail('INVALID_RECONSTRUCTION_ORIGIN', `Engine ${engine} child reconstruction origin is invalid or non-qualifying`);
    }

    if (val?.childReconstruction && val.childReconstruction !== prov.childReconstruction) {
      fail('CHILD_RECONSTRUCTION_MISMATCH', `Engine ${engine} provided childReconstruction does not match oracle registered child object`);
    }

    if (registeredOrigin.namespaceType !== 'bwrap' || registeredOrigin.simulated === true) {
      fail('UNISOLATED_RECONSTRUCTION', `Engine ${engine} reconstruction was not executed under bwrap`);
    }

    if (!Array.isArray(registeredOrigin.denyPaths) || registeredOrigin.denyPaths.length === 0) {
      fail('DENIAL_NOT_TESTED', `Engine ${engine} reconstruction did not test source denial`);
    }

    const receipt = receipts.find(r => r.engine === engine);
    if (!receipt || receipt.receipt_status !== 'VERIFIED_NATIVE' || receipt.simulated === true) {
      fail('SIMULATED_RECEIPT_REJECTED', `Engine ${engine} receipt is missing or not verified native`);
    }

    if (registeredOrigin.appNativeId !== receipt.app?.native_id) {
      fail('ARCHIVE_ID_MISMATCH', `Engine ${engine} reconstructed app ID (${registeredOrigin.appNativeId}) does not match transport receipt (${receipt.app?.native_id})`);
    }
    if (registeredOrigin.mediaNativeId !== receipt.media?.native_id) {
      fail('ARCHIVE_ID_MISMATCH', `Engine ${engine} reconstructed media ID (${registeredOrigin.mediaNativeId}) does not match transport receipt (${receipt.media?.native_id})`);
    }

    if (registeredOrigin.sealSha256 !== seal.sha256) {
      fail('SEAL_MISMATCH', `Engine ${engine} reconstruction seal does not match candidate seal`);
    }
    if (registeredOrigin.descriptorSha256 !== capture.manifest.sha256) {
      fail('CAPTURE_MISMATCH', `Engine ${engine} reconstruction descriptor does not match capture manifest`);
    }

    if (registeredOrigin.engine !== engine) {
      fail('ENGINE_MISMATCH', `Reconstruction registered for ${registeredOrigin.engine} cannot satisfy ${engine}`);
    }

    if (prov.childReconstruction.tablesReconstructed !== 41) {
      fail('INCOMPLETE_RECONSTRUCTION', `Engine ${engine} reconstructed ${prov.childReconstruction.tablesReconstructed}/41 tables`);
    }
  }
  const candidate = makeCandidateRecord({ seal, capture, transportReadbacks, parentPublication, dbRecorder });
  const { sha256: _hash, ...body } = candidate;
  body.verification_scope = { new_payload_readback: 'complete', required_metadata: 'complete', unread_ancestor_payload: 'not-scrubbed' };
  const record = signed(body);
  validatePublicationWire(record);
  const result = Object.freeze({ seal, capture, transportReadbacks, publicationRecord: record,
    descriptor_sha256: record.descriptor_sha256, closure_sha256: record.closure_sha256, coverage_sha256: record.coverage_sha256 });
  verifiedCandidates.set(result, canonicalJson(record));
  return result;
}

function publishCandidate({ publicationRoot, expectedParent = null, verifiedCandidate, ownerToken, fault }) {
  if (!verifiedCandidates.has(verifiedCandidate) || verifiedCandidates.get(verifiedCandidate) !== canonicalJson(verifiedCandidate.publicationRecord)) fail('UNVERIFIED_CANDIDATE_PUBLISH_BLOCKED', 'A self-shaped or modified candidate cannot publish');
  const authority = createPublicationAuthority({ publicationRoot });
  try { return authority.publishCandidateRecord({ candidateRecord: verifiedCandidate.publicationRecord, expectedParent, ownerToken, fault }); }
  finally { authority.close(); }
}

function resumePublishedState({ publicationRoot, localStatePath, fixtureBinding }) {
  if (!fixtureBinding?.incarnations) fail('FIXTURE_BINDING_REQUIRED', 'Resume requires complete source incarnation binding');
  const authority = createPublicationAuthority({ publicationRoot });
  try {
    const chain = authority.readPublicationChain();
    const latest = chain.at(-1) || null;
    if (latest) {
      if (latest.authority.incarnation !== fixtureBinding.incarnations.A) fail('INCARNATION_MISMATCH_ON_RESUME', 'Authority source changed');
      for (const root of ['N', 'T', 'R']) if (latest.files.rootIncarnations[root] !== fixtureBinding.incarnations[root]) fail('INCARNATION_MISMATCH_ON_RESUME', 'File source changed');
    }
    if (localStatePath && fs.existsSync(localStatePath)) {
      const state = JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
      if (!latest || BigInt(state.ordinal || state.cutOrdinal || '0') > BigInt(latest.ordinal) ||
          (state.publication_sha256 && state.publication_sha256 !== latest.sha256)) fail('CHECKPOINT_AHEAD_OF_COMMIT', 'Local checkpoint is ahead or conflicting');
    }
    return { latestPublication: latest, publicationChain: chain, pointer: authority.repairPointerIfStale() };
  } finally { authority.close(); }
}

function validateTrueCausalClosure(options) { return resolveClosure(options); }
module.exports = { prepareCandidate, sealCandidate, captureCandidate, makeCandidateRecord, verifyCandidate, publishCandidate, resumePublishedState, validateTrueCausalClosure };
