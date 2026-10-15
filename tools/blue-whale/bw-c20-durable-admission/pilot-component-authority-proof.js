'use strict';

const fs = require('fs');
const path = require('path');
const { canonicalJson } = require('./db-projection');
const { deepFreeze } = require('./pilot-component-authority-caps');
const { safeFdRead, readCurrentHead } = require('./pilot-component-authority-store');
  const allocations = require('./pilot-source-allocation');
const { validatePilotContext } = require('./pilot-context');
const { validateCandidateShape, computeCutSha256 } = require('./pilot-component-cut');
const { parseStrict } = require('./core-artifacts');
const { DOMAIN_ENROLLMENT, DOMAIN_HANDOFF, verifyFramedAttestation, computeAttestationSha256 } = require('./pilot-component-authority-crypto');

function corrupt(message) {
  const error = new Error(message);
  error.code = 'CORRUPT_RETAINED_CLOSURE';
  throw error;
}

function readCandidate(file) {
  require('./pilot-file-security').assertStrictAncestors(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 ||
        stat.nlink !== 1 || stat.size > 50 * 1024 * 1024) corrupt('Unsafe retained candidate allocation or quota');
    const bytes = fs.readFileSync(fd);
    if (bytes.length !== stat.size) corrupt('Retained candidate changed during readback');
    return parseStrict(bytes);
  } finally { fs.closeSync(fd); }
}

function authenticatePublicEnvelope(publicIdentity, domain, raw) {
  const envelope = parseStrict(Buffer.from(raw, 'utf8'));
  const payload = envelope.payload;
  if (!payload || payload.authorityId !== publicIdentity.authorityId || payload.keyId !== publicIdentity.keyId ||
      !verifyFramedAttestation({ publicKey: publicIdentity.publicKey, domain, payload, signatureHex: envelope.signature })) {
    corrupt('Signed authority identity or signature mismatch');
  }
  return envelope;
}

function validateAuthenticatedRows({ inst, headRow, enrollRow, allocationRecord }) {
  return validateAuthenticatedRowsWithPublicIdentity({
    publicIdentity: { authorityId: inst.authorityId, keyId: inst.keyId, publicKey: inst.publicKey },
    headRow, enrollRow, allocationRecord
  });
}

function validateAuthenticatedRowsWithPublicIdentity({ publicIdentity, headRow, enrollRow, allocationRecord }) {
  const enrollment = authenticatePublicEnvelope(publicIdentity, DOMAIN_ENROLLMENT, enrollRow.signed_enrollment_json).payload;
  const head = authenticatePublicEnvelope(publicIdentity, DOMAIN_HANDOFF, headRow.signed_head_json).payload;
  const v9Preference = enrollment.contractVersion === 9 || enrollment.contractVersion === 10 &&
    require('./pilot-care-continuity-contract').isCareContinuityEnrollment(enrollment);
  const v11WeightPreference = enrollment.contractVersion === 11 &&
    require('./pilot-weight-preference-contract').isWeightPreferenceEnrollment(enrollment);
  if (v9Preference !== Object.prototype.hasOwnProperty.call(head, 'lengthPreferenceTip') ||
      (v9Preference && (!head.lengthPreferenceTip || typeof head.lengthPreferenceTip !== 'object' || Array.isArray(head.lengthPreferenceTip)))) {
    corrupt('Handoff preference tip presence differs from the signed source contract');
  }
  if (v11WeightPreference !== Object.prototype.hasOwnProperty.call(head, 'weightUnitPreferenceTip') ||
      (v11WeightPreference && (!head.weightUnitPreferenceTip || typeof head.weightUnitPreferenceTip !== 'object' || Array.isArray(head.weightUnitPreferenceTip))) ||
      (v11WeightPreference && Object.hasOwn(head, 'lengthPreferenceTip'))) {
    corrupt('Handoff weight preference tip presence differs from the signed v11 source contract');
  }
  if (enrollment.format !== 'bw-c20-authority-enrollment' || enrollment.version !== 1 ||
      enrollment.terrariumId !== enrollRow.terrarium_id || enrollment.epoch !== enrollRow.epoch ||
      enrollment.dbPath !== enrollRow.db_path || enrollment.dbDev !== enrollRow.db_dev || enrollment.dbIno !== enrollRow.db_ino ||
      enrollment.journalRoot !== enrollRow.journal_root || canonicalJson(enrollment.roots) !== enrollRow.roots_json ||
      enrollment.seed?.sha256 !== enrollRow.seed_sha256 || enrollment.enrolledAtMs !== enrollRow.enrolled_at_ms ||
      computeAttestationSha256(DOMAIN_ENROLLMENT, enrollment) !== enrollRow.enrollment_sha256 ||
      computeAttestationSha256(DOMAIN_ENROLLMENT, allocationRecord) !== enrollment.allocationCommitmentSha256 ||
      head.format !== 'bw-c20-authority-handoff' || head.version !== 1 ||
      head.terrariumId !== enrollment.terrariumId || head.terrariumId !== headRow.terrarium_id ||
      head.ordinal !== headRow.ordinal || head.cutSha256 !== headRow.cut_sha256 ||
      head.seedSha256 !== enrollment.seed.sha256 || head.authorityThrough?.epoch !== enrollment.epoch ||
      head.authorityThrough?.schemaDigest !== enrollment.schemaDigest ||
      head.authorityThrough?.specDigest !== enrollment.specDigest ||
      computeAttestationSha256(DOMAIN_HANDOFF, head) !== headRow.head_sha256) {
    corrupt('Protected authority rows differ from their authenticated commitments');
  }
  return { enrollment, head };
}

function verifyCandidateAncestry({ authorityRoot, publicIdentity, headRow, readCandidateFile = readCandidate,
  readCutRow, readRetainedObject }) {
  if (typeof readCutRow !== 'function' || typeof readRetainedObject !== 'function') {
    throw new TypeError('Authenticated ancestry requires read-only cut and retained-object readers');
  }
  let currentCutSha = headRow.cut_sha256;
  let currentOrdinal = headRow.ordinal;
  const candidateChain = [];
  let objectCount = 0;
  let objectBytes = 0;

  while (currentCutSha) {
    const candidateRel = path.join('candidates', `cut-${currentOrdinal}-${currentCutSha}.json`);
    const candidateFull = path.join(authorityRoot, 'retained', candidateRel);

    if (!fs.existsSync(candidateFull)) {
      const err = new Error(`Retained candidate closure missing: ${candidateFull}`);
      err.code = 'CORRUPT_RETAINED_CLOSURE';
      throw err;
    }

    let candidate;
    try {
      candidate = readCandidateFile(candidateFull);
      validateCandidateShape(candidate);
      const { sha256: _s, ...wSha } = candidate;
      if (computeCutSha256(wSha) !== candidate.sha256 || candidate.sha256 !== currentCutSha) {
        throw new Error(`Candidate wire digest mismatch for cut ${currentCutSha}`);
      }
      if (candidate.ordinal !== currentOrdinal || candidateChain.length >= 5000) corrupt('Invalid candidate ordinal or ancestry quota');
      const cutRow = readCutRow(currentCutSha);
      if (!cutRow) corrupt('Missing committed ancestor attestation');
      const payload = authenticatePublicEnvelope(publicIdentity, DOMAIN_HANDOFF, cutRow.signed_handoff_json).payload;
      const descriptor = candidate.new_objects.find(object => object.role === 'descriptor');
      if (payload.cutSha256 !== candidate.sha256 || payload.ordinal !== candidate.ordinal ||
          payload.terrariumId !== headRow.terrarium_id || payload.seedSha256 !== candidate.seed.sha256 ||
          payload.descriptorSha256 !== descriptor.sha256 ||
          payload.parentCutSha256 !== (candidate.parent?.cut_sha256 || null) ||
          canonicalJson(payload.authorityThrough) !== canonicalJson(candidate.authority.through) ||
          canonicalJson(payload.filesThrough) !== canonicalJson(candidate.files.through) ||
          computeAttestationSha256(DOMAIN_HANDOFF, payload) !== cutRow.head_sha256) corrupt('Ancestor attestation differs from candidate');
    } catch (err) {
      const e = new Error(`Corrupt retained candidate closure: ${err.message}`);
      e.code = 'CORRUPT_RETAINED_CLOSURE';
      throw e;
    }

    for (const obj of candidate.new_objects) {
      objectCount += 1;
      objectBytes += obj.size;
      if (objectCount > 5000 || objectBytes > 512 * 1024 * 1024) corrupt('Retained ancestry exceeds unchanged artifact quota');
      const objDest = path.join(authorityRoot, 'retained', 'objects', obj.rel_path);
      readRetainedObject(objDest, obj.size, obj.sha256);
    }

    candidateChain.unshift(candidate);

    if (candidate.parent) {
      if (BigInt(currentOrdinal) <= 1n) corrupt('Root ordinal cannot have a predecessor');
      currentCutSha = candidate.parent.cut_sha256;
      currentOrdinal = String(BigInt(currentOrdinal) - 1n);
    } else {
      if (candidate.ordinal !== '1') corrupt('Ancestry does not terminate at genuine root ordinal one');
      currentCutSha = null;
    }
  }

  for (let index = 1; index < candidateChain.length; index += 1) {
    const parent = candidateChain[index - 1];
    const current = candidateChain[index];
    const parentDescriptor = parent.new_objects.find(object => object.role === 'descriptor');
    const receipt = require('./pilot-component-cut').sha256Hex(`receipt:${parent.sha256}:${parentDescriptor.sha256}:${parent.ordinal}`);
    if (canonicalJson(current.parent.descriptor) !== canonicalJson(parentDescriptor) ||
        current.parent.verification_receipt_sha256 !== receipt ||
        canonicalJson(current.seed) !== canonicalJson(parent.seed) ||
        current.scope_sha256 !== parent.scope_sha256 || current.basis_sha256 !== parent.basis_sha256 ||
        canonicalJson(current.authority.after) !== canonicalJson(parent.authority.through) ||
        canonicalJson(current.files.after) !== canonicalJson(parent.files.through)) corrupt('Authenticated ancestry linkage is inconsistent');
  }
  return candidateChain;
}

function verifyCandidateChain({ inst, headRow }) {
  return verifyCandidateAncestry({
    authorityRoot: inst.authorityRoot,
    publicIdentity: { authorityId: inst.authorityId, keyId: inst.keyId, publicKey: inst.publicKey },
    headRow,
    readCutRow: sha => inst.db.prepare('SELECT * FROM authority_cuts WHERE cut_sha256 = ?').get(sha),
    readRetainedObject: safeFdRead
  });
}

function buildAuthenticatedProof({ inst, statePriv, expectedTerrariumId }) {
  const enrollRow = statePriv.enrollRow;
  const signedEnroll = JSON.parse(enrollRow.signed_enrollment_json);

  const objectsRows = inst.db.prepare(
    'SELECT sha256, rel_path, size, role, stored_path FROM authority_objects'
  ).all();

  return deepFreeze({
    authorityId: inst.authorityId,
    terrariumId: expectedTerrariumId,
    trustedPin: { ...inst.trustedPin },
    currentHead: readCurrentHead(inst.db),
    signedEnrollment: signedEnroll,
    signedHead: parseStrict(Buffer.from(statePriv.headRow.signed_head_json, 'utf8')),
    candidateChain: statePriv.candidateChain,
    retainedObjects: objectsRows.map(r => ({
      sha256: r.sha256,
      relPath: r.rel_path,
      size: r.size,
      role: r.role
    })),
    allocationBinding: {
      dbPath: enrollRow.db_path,
      journalRoot: enrollRow.journal_root,
      roots: JSON.parse(enrollRow.roots_json)
    }
  });
}

function executeRebindEnrollment({
  inst,
  statePriv,
  sessionPriv,
  dbContext,
  fileContext,
  seedRef,
  source
}) {
  if (source) {
    if (source.dbLedger) validatePilotContext(dbContext, 'db', source.dbLedger);
    if (source.fileCohort) validatePilotContext(fileContext, 'file', source.fileCohort);
  }

  if (seedRef.sha256 !== statePriv.enrollRow.seed_sha256) {
    const err = new Error('Rebinding seed mismatch');
    err.code = 'SEED_COMMITMENT_MISMATCH';
    throw err;
  }

  const allocRecord = statePriv.allocationRecord;
  if (allocRecord.version === 2 || allocRecord.version === 3) allocations.validateOrdinarySourceAllocationMembers({ allocationRecord: allocRecord });
  else allocations.validateSourceAllocationRecord({ allocationRecord: allocRecord });

  const signedEnroll = JSON.parse(statePriv.enrollRow.signed_enrollment_json);

  return {
    publicFields: {
      format: 'bw-c20-authority-enrollment',
      version: 1,
      authorityId: inst.authorityId,
      terrariumId: dbContext.terrariumId,
      epoch: dbContext.epoch,
      enrollmentSha256: statePriv.enrollRow.enrollment_sha256,
      seedSha256: seedRef.sha256,
      dbPath: dbContext.dbPath,
      roots: { ...fileContext.roots },
      journalRoot: fileContext.journalRoot,
      enrolledAtMs: signedEnroll.payload.enrolledAtMs
    },
    privateData: {
      payload: signedEnroll.payload,
      signature: signedEnroll.signature,
      allocationRecord: allocRecord,
      dbContext,
      fileContext,
      seedRef
    }
  };
}

module.exports = {
  authenticatePublicEnvelope,
  validateAuthenticatedRowsWithPublicIdentity,
  readRetainedCandidateFile: readCandidate,
  verifyCandidateAncestry,
  validateAuthenticatedRows,
  verifyCandidateChain,
  buildAuthenticatedProof,
  executeRebindEnrollment
};
