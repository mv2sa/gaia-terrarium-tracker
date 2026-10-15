'use strict';

// Fresh public-key-only proof reader for the post-process C1/C2 comparison.
// It authenticates history without creating an authority instance or capability.

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { canonicalJson } = require('./db-projection');
const { parseStrict } = require('./core-artifacts');
const { checkDirectoryIdentity, checkRegularPrivateFile } = require('./pilot-source-allocation');
const { assertStrictAncestors } = require('./pilot-file-security');
const { validateAuthoritySchema } = require('./pilot-component-authority-schema');
const { readCurrentHead } = require('./pilot-component-authority-store');
const {
  loadPublicKey, sha256Hex, verifyFramedAttestation, computeAttestationSha256
} = require('./pilot-component-authority-crypto');
const preferenceRecords = require('./pilot-care-preference-records');
const { scopeKey } = preferenceRecords;
const {
  validateAuthenticatedRowsWithPublicIdentity, verifyCandidateAncestry, readRetainedCandidateFile
} = require('./pilot-component-authority-proof');

const AUTHENTICATED_COMPARISON_PROOFS = new WeakMap();

function refuse(code, message) {
  throw Object.assign(new Error(`${code}: ${message}`), { code });
}

function freezePlain(value) {
  if (!value || typeof value !== 'object' || Buffer.isBuffer(value)) return value;
  for (const child of Object.values(value)) freezePlain(child);
  return Object.freeze(value);
}

function assertExactRetainedObjectTree(root, expectedPaths) {
  const base = path.join(root, 'retained', 'objects'), actual = [];
  const walk = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name), stat = fs.lstatSync(file, { bigint: true });
      if (stat.isSymbolicLink() || stat.uid !== BigInt(process.getuid())) {
        refuse('COMPARISON_PROOF_RETAINED_TREE_UNSAFE', 'retained object tree has an unsafe entry');
      }
      if (entry.isDirectory()) {
        if ((stat.mode & 0o777n) !== 0o700n) refuse('COMPARISON_PROOF_RETAINED_TREE_UNSAFE', 'retained object directory mode differs');
        walk(file);
      } else if (entry.isFile() && (stat.mode & 0o777n) === 0o600n && stat.nlink === 1n) actual.push(file);
      else refuse('COMPARISON_PROOF_RETAINED_TREE_UNSAFE', 'retained object file allocation differs');
    }
  };
  walk(base);
  if (canonicalJson(actual.sort()) !== canonicalJson([...expectedPaths].sort())) {
    refuse('COMPARISON_PROOF_RETAINED_TREE_MISMATCH', 'retained object files differ from authenticated ancestry');
  }
}

function readWeightPreferenceTip({ db, publicIdentity, enrollment, head, allocationRecord }) {
  if (!require('./pilot-weight-preference-contract').isWeightPreferenceEnrollment(enrollment)) {
    refuse('COMPARISON_PROOF_CONTRACT_MISMATCH', 'signed enrollment is not the exact v11 weight-only care tuple');
  }
  const allocation = preferenceRecords.validateAllocationV3(allocationRecord, {
    authorityId: publicIdentity.authorityId,
    terrariumId: enrollment.terrariumId,
    epoch: enrollment.epoch,
    seedSha256: enrollment.seed.sha256
  });
  const weightScope = allocation.weightPreferenceGenesis.scopeKey;
  if (weightScope !== preferenceRecords.weightScopeKey({
    authorityId: publicIdentity.authorityId, terrariumId: enrollment.terrariumId
  })) refuse('COMPARISON_PROOF_WEIGHT_SCOPE_MISMATCH', 'weight preference allocation scope differs');
  const currentRow = db.prepare('SELECT value FROM authority_meta WHERE key=?')
    .get(`care-weight-preference-current-v1:${weightScope}`);
  if (!currentRow) refuse('COMPARISON_PROOF_PROTECTED_TIPS_MISSING', 'v11 weight preference CURRENT tip is absent');
  const current = parseStrict(Buffer.from(currentRow.value, 'utf8'));
  if (canonicalJson(current) !== currentRow.value) {
    refuse('COMPARISON_PROOF_PROTECTED_TIPS_INVALID', 'v11 weight preference CURRENT tip is not canonical');
  }
  preferenceRecords.validateWeightCurrent(current, weightScope);
  if (canonicalJson(head.weightUnitPreferenceTip) !== canonicalJson(current)) {
    refuse('COMPARISON_PROOF_PROTECTED_TIPS_MISMATCH', 'signed head differs from current protected v11 weight tip');
  }
  const catalogueRow = db.prepare('SELECT value FROM authority_meta WHERE key=?')
    .get(`care-weight-preference-version-v1:${weightScope}:${current.preferenceVersion}`);
  if (!catalogueRow) refuse('COMPARISON_PROOF_WEIGHT_CATALOGUE_MISSING', 'signed current weight catalogue entry is absent');
  const envelope = parseStrict(Buffer.from(catalogueRow.value, 'utf8'));
  if (canonicalJson(envelope) !== catalogueRow.value) {
    refuse('COMPARISON_PROOF_WEIGHT_CATALOGUE_INVALID', 'weight catalogue envelope is not canonical');
  }
  const checked = preferenceRecords.validateWeightEnvelope(envelope, (payload, signatureHex) =>
    verifyFramedAttestation({ publicKey: publicIdentity.publicKey, domain: preferenceRecords.WEIGHT_DOMAIN,
      payload, signatureHex }));
  const payload = checked.payload;
  if (computeAttestationSha256(preferenceRecords.WEIGHT_DOMAIN, payload) !== current.recordDigest ||
      payload.preferenceVersion !== current.preferenceVersion || payload.scopeKey !== weightScope ||
      payload.terrariumId !== enrollment.terrariumId || payload.authorityId !== publicIdentity.authorityId ||
      payload.keyId !== publicIdentity.keyId || payload.epoch !== enrollment.epoch ||
      payload.enrollmentSha256 !== computeAttestationSha256(require('./pilot-component-authority-crypto').DOMAIN_ENROLLMENT, enrollment) ||
      payload.allocationCommitmentSha256 !== enrollment.allocationCommitmentSha256 ||
      payload.history.manifestDigest !== current.manifestDigest) {
    refuse('COMPARISON_PROOF_WEIGHT_TIP_MISMATCH', 'signed v11 weight catalogue differs from protected CURRENT tip');
  }
  return current;
}

function readPinnedComponentComparisonProof({ authorityRoot, trustedPin, expectedTerrariumId,
  expectedHeadSha256, expectedCuts } = {}) {
  if (!authorityRoot || typeof authorityRoot !== 'string' || !trustedPin ||
      trustedPin.format !== 'bw-c20-authority-pin-v1' || typeof expectedTerrariumId !== 'string') {
    refuse('COMPARISON_PROOF_INPUT_INVALID', 'pinned authority inputs are required');
  }
  if (!Array.isArray(expectedCuts) || ![1, 2].includes(expectedCuts.length) ||
      expectedCuts.some((cut, index) => cut?.ordinal !== String(index + 1) ||
        !/^[0-9a-f]{64}$/.test(cut.cutSha256 || '') || !/^[0-9a-f]{64}$/.test(cut.headSha256 || ''))) {
    refuse('COMPARISON_PROOF_EXPECTED_CUTS_INVALID', 'expected C1 or exact C1/C2 identities are required');
  }
  const root = path.resolve(authorityRoot);
  if (trustedPin.authorityRoot !== root) refuse('COMPARISON_PROOF_PIN_ROOT_MISMATCH', 'root differs from the independent pin');
  assertStrictAncestors(root);
  checkDirectoryIdentity(root);
  const dbPath = path.join(root, 'authority.db');
  checkRegularPrivateFile(dbPath, 1);
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('query_only = ON');
    validateAuthoritySchema(db);
    if (db.pragma('integrity_check', { simple: true }) !== 'ok') {
      refuse('COMPARISON_PROOF_DATABASE_INVALID', 'authority database integrity check failed');
    }
    const meta = Object.fromEntries(db.prepare('SELECT key,value FROM authority_meta').all().map(row => [row.key, row.value]));
    const publicKeyPem = meta.public_key_pem;
    if (meta.authority_id !== trustedPin.authorityId || meta.key_id !== trustedPin.keyId ||
        meta.public_key_sha256 !== trustedPin.publicKeySha256 || publicKeyPem !== trustedPin.publicKeyPem ||
        sha256Hex(publicKeyPem) !== trustedPin.publicKeySha256) {
      refuse('COMPARISON_PROOF_PIN_MISMATCH', 'database public identity differs from the independent pin');
    }
    const publicKey = loadPublicKey(publicKeyPem);
    if (sha256Hex(publicKey.export({ type: 'spki', format: 'der' })) !== trustedPin.keyId) {
      refuse('COMPARISON_PROOF_KEY_ID_MISMATCH', 'SPKI key identifier differs from the independent pin');
    }
    const publicIdentity = Object.freeze({ authorityId: trustedPin.authorityId, keyId: trustedPin.keyId, publicKey });
    const headRow = db.prepare('SELECT * FROM authority_head WHERE id=1').get();
    const enrollRow = db.prepare('SELECT * FROM authority_enrollments WHERE terrarium_id=?').get(expectedTerrariumId);
    if (!headRow || !enrollRow) refuse('COMPARISON_PROOF_ROWS_MISSING', 'signed head or enrollment is absent');
    const allocationRecord = parseStrict(Buffer.from(enrollRow.allocation_record_json, 'utf8'));
    const authenticated = validateAuthenticatedRowsWithPublicIdentity({
      publicIdentity, headRow, enrollRow, allocationRecord
    });
    const { enrollment, head } = authenticated;
    require('./pilot-component-authority-contract').assertSourceContractBindings(enrollment);
    const isV10 = require('./pilot-care-continuity-contract').isCareContinuityEnrollment(enrollment);
    const isV11 = enrollment.contractVersion === 11 &&
      require('./pilot-weight-preference-contract').isWeightPreferenceEnrollment(enrollment);
    if (!isV10 && !isV11) refuse('COMPARISON_PROOF_CONTRACT_MISMATCH', 'signed enrollment is not the exact v10 or v11 comparison tuple');
    const currentHead = readCurrentHead(db);
    const expectedOrdinal = expectedCuts?.at(-1)?.ordinal;
    if (!currentHead || currentHead.terrariumId !== expectedTerrariumId || currentHead.ordinal !== expectedOrdinal ||
        currentHead.headSha256 !== headRow.head_sha256 || currentHead.cutSha256 !== headRow.cut_sha256 ||
        expectedHeadSha256 && currentHead.headSha256 !== expectedHeadSha256) {
      refuse('COMPARISON_PROOF_HEAD_MISMATCH', 'current authenticated head differs from the expected C2');
    }
    let protectedTips;
    if (isV11) {
      const weightPreferenceTip = readWeightPreferenceTip({ db, publicIdentity, enrollment, head, allocationRecord });
      protectedTips = { weightPreferenceTip };
    } else {
      const preferenceScope = scopeKey({ authorityId: publicIdentity.authorityId, terrariumId: expectedTerrariumId });
      const preferenceRow = db.prepare('SELECT value FROM authority_meta WHERE key=?')
        .get(`care-preference-current-v1:${preferenceScope}`);
      const continuityRow = db.prepare('SELECT value FROM authority_meta WHERE key=?').get('continuity-current-v1');
      if (!preferenceRow || !continuityRow) refuse('COMPARISON_PROOF_PROTECTED_TIPS_MISSING', 'v10 preference or continuity tip is absent');
      const preferenceTip = parseStrict(Buffer.from(preferenceRow.value, 'utf8'));
      const continuityCustody = parseStrict(Buffer.from(continuityRow.value, 'utf8'));
      if (canonicalJson(head.lengthPreferenceTip) !== canonicalJson(preferenceTip) ||
          head.continuityCustodyDigest !== sha256Hex(canonicalJson(continuityCustody))) {
        refuse('COMPARISON_PROOF_PROTECTED_TIPS_MISMATCH', 'signed P2 head differs from current protected v10 tips');
      }
      protectedTips = { preferenceTip, continuityCustody };
    }
    const candidateChain = verifyCandidateAncestry({
      authorityRoot: root, publicIdentity, headRow,
      readCandidateFile: readRetainedCandidateFile,
      readCutRow: sha => db.prepare('SELECT * FROM authority_cuts WHERE cut_sha256=?').get(sha),
      readRetainedObject: (file, size, sha) => require('./pilot-component-authority-store').safeFdRead(file, size, sha)
    });
    if (!Array.isArray(expectedCuts) || ![1, 2].includes(expectedCuts.length) || candidateChain.length !== expectedCuts.length) {
      refuse('COMPARISON_PROOF_EXPECTED_CUTS_INVALID', 'one signed C1 or exact P1 C1/P2 C2 identities are required');
    }
    for (let index = 0; index < expectedCuts.length; index += 1) {
      const expected = expectedCuts[index], candidate = candidateChain[index];
      if (expected.ordinal !== String(index + 1) || candidate?.ordinal !== expected.ordinal ||
          candidate.sha256 !== expected.cutSha256) {
        refuse('COMPARISON_PROOF_CUT_ANCESTRY_MISMATCH', `signed candidate ordinal ${index + 1} differs`);
      }
      const cutRow = db.prepare('SELECT * FROM authority_cuts WHERE cut_sha256=?').get(expected.cutSha256);
      if (!cutRow || cutRow.ordinal !== expected.ordinal || cutRow.head_sha256 !== expected.headSha256 ||
          candidate.sha256 !== cutRow.cut_sha256) {
        refuse('COMPARISON_PROOF_HANDOFF_MISMATCH', `signed C${index + 1} handoff differs from retained expectation`);
      }
    }
    if (expectedCuts.length === 2 && candidateChain[1].parent?.cut_sha256 !== candidateChain[0].sha256 ||
        head.cutSha256 !== expectedCuts.at(-1).cutSha256 || headRow.head_sha256 !== expectedCuts.at(-1).headSha256) {
      refuse('COMPARISON_PROOF_PARENT_RELATION_MISMATCH', 'signed handoff ancestry differs from the expected cuts');
    }
    const retainedObjects = db.prepare('SELECT sha256,rel_path,size,role,stored_path FROM authority_objects ORDER BY sha256').all();
    const expectedObjects = new Map();
    for (const candidate of candidateChain) for (const object of candidate.new_objects) {
      const expected = { sha256: object.sha256, rel_path: object.rel_path, size: object.size, role: object.role,
        stored_path: path.join(root, 'retained', 'objects', object.rel_path) };
      const previous = expectedObjects.get(object.sha256);
      if (previous && canonicalJson(previous) !== canonicalJson(expected)) {
        refuse('COMPARISON_PROOF_RETAINED_OBJECT_CONFLICT', 'ancestry refers to one object hash with conflicting metadata');
      }
      expectedObjects.set(object.sha256, expected);
    }
    if (canonicalJson(retainedObjects) !== canonicalJson([...expectedObjects.values()].sort((left, right) =>
      left.sha256.localeCompare(right.sha256)))) {
      refuse('COMPARISON_PROOF_RETAINED_INVENTORY_MISMATCH', 'database retained-object inventory differs from signed ancestry');
    }
    for (const object of retainedObjects) {
      if (object.stored_path !== path.join(root, 'retained', 'objects', object.rel_path)) {
        refuse('COMPARISON_PROOF_RETAINED_PATH_MISMATCH', 'retained-object registry path differs from its pinned root');
      }
    }
    assertExactRetainedObjectTree(root, retainedObjects.map(object => object.stored_path));
    const proof = freezePlain({ authorityId: publicIdentity.authorityId, terrariumId: expectedTerrariumId,
      currentHead, enrollment, signedEnrollment: parseStrict(Buffer.from(enrollRow.signed_enrollment_json, 'utf8')),
      signedHead: parseStrict(Buffer.from(headRow.signed_head_json, 'utf8')), candidateChain,
      retainedObjects, allocationRecord, protectedTips });
    AUTHENTICATED_COMPARISON_PROOFS.set(proof, Object.freeze({
      family: isV11 ? 'weight-preference-v11' : 'care-continuity-v10',
      authorityId: publicIdentity.authorityId,
      terrariumId: expectedTerrariumId,
      currentHeadSha256: currentHead.headSha256,
      currentCutSha256: currentHead.cutSha256,
      ordinal: currentHead.ordinal,
      expectedCuts: Object.freeze(expectedCuts.map(cut => Object.freeze({
        ordinal: cut.ordinal, cutSha256: cut.cutSha256, headSha256: cut.headSha256
      })))
    }));
    return proof;
  } finally { db.close(); }
}

function assertAuthenticatedWeightPreferenceComparisonProof(proof) {
  const authenticated = proof && typeof proof === 'object' ? AUTHENTICATED_COMPARISON_PROOFS.get(proof) : null;
  if (!authenticated || authenticated.family !== 'weight-preference-v11' ||
      proof.enrollment?.contractVersion !== 11 ||
      proof.currentHead?.headSha256 !== authenticated.currentHeadSha256 ||
      proof.currentHead?.cutSha256 !== authenticated.currentCutSha256 ||
      proof.currentHead?.ordinal !== authenticated.ordinal) {
    refuse('COMPARISON_PROOF_V11_BRAND_REQUIRED', 'fresh authenticated v11 public-key proof is required');
  }
  return true;
}

function getAuthenticatedWeightPreferenceCandidate(proof, expectedCut) {
  assertAuthenticatedWeightPreferenceComparisonProof(proof);
  const authenticated = AUTHENTICATED_COMPARISON_PROOFS.get(proof);
  if (!expectedCut || authenticated.expectedCuts.every(cut =>
    cut.ordinal !== expectedCut.ordinal || cut.cutSha256 !== expectedCut.cutSha256 || cut.headSha256 !== expectedCut.headSha256)) {
    refuse('COMPARISON_PROOF_EXPECTED_CUT_MISMATCH', 'control cut is not one of the reader-authenticated expected cuts');
  }
  const candidate = proof.candidateChain.find(item => item.ordinal === expectedCut.ordinal);
  if (!candidate || candidate.sha256 !== expectedCut.cutSha256) {
    refuse('COMPARISON_PROOF_CANDIDATE_MISMATCH', 'authenticated candidate differs from the selected control cut');
  }
  return candidate;
}

module.exports = {
  readPinnedComponentComparisonProof,
  assertAuthenticatedWeightPreferenceComparisonProof,
  getAuthenticatedWeightPreferenceCandidate
};
