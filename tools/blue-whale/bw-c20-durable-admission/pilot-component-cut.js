'use strict';

const crypto = require('crypto');
const path = require('path');
const { canonicalJson } = require('./db-projection');

const FORMAT_COMPONENT_CUT = 'bw-c20-component-cut-candidate';
const ALGORITHM_COMPONENT_CUT = 'framed-sha256-lineage-candidate-v1';
const ALLOWED_ROLES = Object.freeze([
  'descriptor',
  'seed_descriptor',
  'authority_fragment',
  'file_fragment',
  'retained_profile',
  'retained_obs'
]);

const VALIDATION_SCOPE = Object.freeze({
  commitment_meaning: 'lineage-only',
  ancestor_payload_scrub: 'not-performed',
  predecessor_checks: 'legacy-control'
});

function sha256Hex(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function deepCloneAndFreeze(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    const arr = obj.map(deepCloneAndFreeze);
    return Object.freeze(arr);
  }
  const clone = {};
  for (const key of Object.keys(obj)) {
    clone[key] = deepCloneAndFreeze(obj[key]);
  }
  return Object.freeze(clone);
}

function computeFramedCutSha256(canonicalPayloadStr) {
  const payloadBuf = Buffer.from(canonicalPayloadStr, 'utf8');
  const domainBuf = Buffer.from(ALGORITHM_COMPONENT_CUT, 'utf8');
  const domainLen = Buffer.alloc(8);
  domainLen.writeBigUInt64BE(BigInt(domainBuf.length));
  const payloadLen = Buffer.alloc(8);
  payloadLen.writeBigUInt64BE(BigInt(payloadBuf.length));

  return crypto.createHash('sha256')
    .update(domainLen)
    .update(domainBuf)
    .update(payloadLen)
    .update(payloadBuf)
    .digest('hex');
}

function computeCutSha256(candidateWithoutSha) {
  if (!candidateWithoutSha || typeof candidateWithoutSha !== 'object') {
    throw new TypeError('Candidate object required to compute cut SHA256');
  }
  return computeFramedCutSha256(canonicalJson(candidateWithoutSha));
}

function createObjectRef({ relPath, size, sha256, role } = {}) {
  if (typeof relPath !== 'string' || !relPath || path.isAbsolute(relPath) || relPath.includes('..') || relPath.includes('\\')) {
    const err = new Error(`Invalid relPath in ObjectRef: '${relPath}'`);
    err.code = 'INVALID_OBJECT_REF';
    throw err;
  }
  if (!Number.isSafeInteger(size) || size < 0) {
    const err = new Error(`Invalid size in ObjectRef: ${size}`);
    err.code = 'INVALID_OBJECT_REF';
    throw err;
  }
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
    const err = new Error(`Invalid sha256 hex in ObjectRef: '${sha256}'`);
    err.code = 'INVALID_OBJECT_REF';
    throw err;
  }
  if (typeof role !== 'string' || !ALLOWED_ROLES.includes(role)) {
    const err = new Error(`Invalid role '${role}' in ObjectRef; must be in allowlist [${ALLOWED_ROLES.join(', ')}]`);
    err.code = 'INVALID_OBJECT_REF';
    throw err;
  }

  return Object.freeze({
    rel_path: path.posix.normalize(relPath),
    size,
    sha256,
    role
  });
}

function validateObjectRef(ref) {
  if (!ref || typeof ref !== 'object') {
    const err = new Error('ObjectRef must be an object');
    err.code = 'INVALID_OBJECT_REF';
    throw err;
  }
  createObjectRef({
    relPath: ref.rel_path,
    size: ref.size,
    sha256: ref.sha256,
    role: ref.role
  });
  return true;
}

function validateCursorFields(cursor, label) {
  if (!cursor || typeof cursor !== 'object') {
    const err = new Error(`${label} cursor must be an object`);
    err.code = 'INVALID_CURSOR';
    throw err;
  }
  if (typeof cursor.sequence !== 'string' || !/^(0|[1-9]\d*)$/.test(cursor.sequence)) {
    const err = new Error(`${label} cursor sequence must be a decimal string, found ${typeof cursor.sequence === 'number' ? 'number' : cursor.sequence}`);
    err.code = 'INVALID_CURSOR_SEQUENCE';
    throw err;
  }
  if (typeof cursor.digest !== 'string' || !/^[0-9a-f]{64}$/.test(cursor.digest)) {
    const err = new Error(`${label} cursor digest must be a 64-hex string`);
    err.code = 'INVALID_CURSOR_DIGEST';
    throw err;
  }
}

function validateCandidateHeader(candidate) {
  if (candidate.format !== FORMAT_COMPONENT_CUT) {
    const err = new Error(`Candidate format mismatch: expected '${FORMAT_COMPONENT_CUT}', got '${candidate.format}'`);
    err.code = 'INVALID_CANDIDATE_FORMAT';
    throw err;
  }
  if (candidate.version !== 1) {
    const err = new Error(`Candidate version mismatch: expected 1, got ${candidate.version}`);
    err.code = 'INVALID_CANDIDATE_VERSION';
    throw err;
  }
  if (candidate.algorithm !== ALGORITHM_COMPONENT_CUT) {
    const err = new Error(`Candidate algorithm mismatch: expected '${ALGORITHM_COMPONENT_CUT}', got '${candidate.algorithm}'`);
    err.code = 'INVALID_CANDIDATE_ALGORITHM';
    throw err;
  }
  if (typeof candidate.ordinal !== 'string' || !/^(0|[1-9]\d*)$/.test(candidate.ordinal)) {
    const err = new Error(`Candidate ordinal must be a non-negative decimal string, got '${candidate.ordinal}'`);
    err.code = 'INVALID_CANDIDATE_ORDINAL';
    throw err;
  }
  if (typeof candidate.scope_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(candidate.scope_sha256)) {
    const err = new Error('Candidate scope_sha256 must be a 64-hex string');
    err.code = 'INVALID_CANDIDATE_SCOPE';
    throw err;
  }
  if (typeof candidate.basis_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(candidate.basis_sha256)) {
    const err = new Error('Candidate basis_sha256 must be a 64-hex string');
    err.code = 'INVALID_CANDIDATE_BASIS';
    throw err;
  }
}

function validateCandidateParentAndSeed(candidate) {
  validateObjectRef(candidate.seed);
  if (candidate.seed.role !== 'seed_descriptor') {
    const err = new Error("Candidate seed role must be 'seed_descriptor'");
    err.code = 'INVALID_CANDIDATE_SEED';
    throw err;
  }

  if (candidate.parent !== null) {
    if (typeof candidate.parent !== 'object') {
      const err = new Error('Candidate parent must be object or null');
      err.code = 'INVALID_CANDIDATE_PARENT';
      throw err;
    }
    if (typeof candidate.parent.cut_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(candidate.parent.cut_sha256)) {
      const err = new Error('Candidate parent.cut_sha256 must be a 64-hex string');
      err.code = 'INVALID_CANDIDATE_PARENT';
      throw err;
    }
    validateObjectRef(candidate.parent.descriptor);
    if (typeof candidate.parent.verification_receipt_sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(candidate.parent.verification_receipt_sha256)) {
      const err = new Error('Candidate parent.verification_receipt_sha256 must be a 64-hex string');
      err.code = 'INVALID_CANDIDATE_PARENT';
      throw err;
    }
  }
}

function validateCandidateCursorsAndFragments(candidate) {
  if (!candidate.authority || typeof candidate.authority !== 'object') {
    const err = new Error('Candidate authority section missing');
    err.code = 'INVALID_CANDIDATE_AUTHORITY';
    throw err;
  }
  validateCursorFields(candidate.authority.after, 'Authority after');
  validateCursorFields(candidate.authority.through, 'Authority through');

  if (candidate.authority.fragment !== null) {
    validateObjectRef(candidate.authority.fragment);
    if (candidate.authority.fragment.role !== 'authority_fragment') {
      const err = new Error("Authority fragment role must be 'authority_fragment'");
      err.code = 'INVALID_FRAGMENT_ROLE';
      throw err;
    }
  }

  if (!candidate.files || typeof candidate.files !== 'object') {
    const err = new Error('Candidate files section missing');
    err.code = 'INVALID_CANDIDATE_FILES';
    throw err;
  }
  validateCursorFields(candidate.files.after, 'Files after');
  validateCursorFields(candidate.files.through, 'Files through');

  if (candidate.files.fragment !== null) {
    validateObjectRef(candidate.files.fragment);
    if (candidate.files.fragment.role !== 'file_fragment') {
      const err = new Error("Files fragment role must be 'file_fragment'");
      err.code = 'INVALID_FRAGMENT_ROLE';
      throw err;
    }
  }
}

function validateCandidateNewObjects(candidate) {
  if (!Array.isArray(candidate.new_objects) || candidate.new_objects.length === 0) {
    const err = new Error('Candidate new_objects must be a non-empty array of ObjectRef');
    err.code = 'INVALID_CANDIDATE_NEW_OBJECTS';
    throw err;
  }

  const seenPaths = new Set();
  let descriptorCount = 0;
  for (const obj of candidate.new_objects) {
    validateObjectRef(obj);
    if (seenPaths.has(obj.rel_path)) {
      const err = new Error(`Duplicate object rel_path declared in new_objects: ${obj.rel_path}`);
      err.code = 'DUPLICATE_STAGED_OBJECT';
      throw err;
    }
    seenPaths.add(obj.rel_path);
    if (obj.role === 'descriptor') descriptorCount += 1;
  }

  if (descriptorCount !== 1) {
    const err = new Error(`Candidate new_objects must contain exactly one descriptor object, found ${descriptorCount}`);
    err.code = 'INVALID_DESCRIPTOR_COUNT';
    throw err;
  }
}

function validateCandidateShape(candidate) {
  if (!candidate || typeof candidate !== 'object') {
    const err = new Error('Candidate must be an object');
    err.code = 'INVALID_CANDIDATE';
    throw err;
  }

  validateCandidateHeader(candidate);
  validateCandidateParentAndSeed(candidate);
  validateCandidateCursorsAndFragments(candidate);
  validateCandidateNewObjects(candidate);

  const vs = candidate.validation_scope;
  if (!vs || vs.commitment_meaning !== 'lineage-only' ||
      vs.ancestor_payload_scrub !== 'not-performed' ||
      vs.predecessor_checks !== 'legacy-control') {
    const err = new Error('Candidate validation_scope is invalid or altered');
    err.code = 'INVALID_VALIDATION_SCOPE';
    throw err;
  }

  const { sha256, ...withoutSha } = candidate;
  const expectedSha = computeCutSha256(withoutSha);
  if (sha256 !== expectedSha) {
    const err = new Error(`Candidate cut SHA mismatch: expected ${expectedSha}, got ${sha256}`);
    err.code = 'CANDIDATE_SHA_MISMATCH';
    throw err;
  }

  return true;
}

module.exports = {
  FORMAT_COMPONENT_CUT,
  ALGORITHM_COMPONENT_CUT,
  ALLOWED_ROLES,
  VALIDATION_SCOPE,
  sha256Hex,
  deepCloneAndFreeze,
  computeFramedCutSha256,
  computeCutSha256,
  createObjectRef,
  validateObjectRef,
  validateCursorFields,
  validateCandidateShape
};
