'use strict';

const fs = require('fs');
const path = require('path');
const {
  sha256Hex,
  computeCutSha256,
  validateObjectRef,
  validateCursorFields
} = require('./pilot-component-cut');

function assertNoSymlinkAncestors(targetPath) {
  let current = path.resolve(targetPath);
  while (true) {
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        const err = new Error(`Ancestor path must not be a symbolic link: ${current}`);
        err.code = 'INSECURE_STAGING_PATH';
        throw err;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function readAndParseBaseCutFile(metadataRoot, fsImpl = fs) {
  if (!metadataRoot || typeof metadataRoot !== 'string') {
    const err = new Error('metadataRoot path is required');
    err.code = 'UNQUALIFIED_BASE_LOADER';
    err.reason = 'MISSING_METADATA_ROOT';
    throw err;
  }

  const resolved = path.resolve(metadataRoot);
  assertNoSymlinkAncestors(resolved);

  let dirStat;
  try {
    dirStat = fsImpl.lstatSync(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') {
      const e = new Error(`Base metadata directory does not exist: ${resolved}`);
      e.code = 'BASE_CACHE_MISSING';
      throw e;
    }
    throw err;
  }

  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    const err = new Error('Base metadata root must be a directory, not a symlink');
    err.code = 'INSECURE_METADATA_PATH';
    throw err;
  }

  const baseFile = path.join(resolved, 'base-cut.json');
  if (!fsImpl.existsSync(baseFile)) {
    const err = new Error(`Verified base metadata cache missing: ${baseFile}`);
    err.code = 'BASE_CACHE_MISSING';
    throw err;
  }

  let baseRecord;
  try {
    const raw = fsImpl.readFileSync(baseFile, 'utf8');
    baseRecord = JSON.parse(raw);
  } catch (parseErr) {
    const err = new Error(`Corrupt base metadata cache: ${parseErr.message}`);
    err.code = 'CORRUPT_BASE_CACHE';
    throw err;
  }

  return { resolved, baseRecord };
}

function validateBaseCutRecordStructure(baseRecord, expectedSeedCommitment) {
  if (!baseRecord || typeof baseRecord !== 'object' || Object.keys(baseRecord).length === 0) {
    const err = new Error('Base cut cache record is empty or invalid');
    err.code = 'CORRUPT_BASE_CACHE';
    throw err;
  }

  if (!baseRecord.sha256 || !/^[0-9a-f]{64}$/.test(baseRecord.sha256) ||
      !baseRecord.verification_receipt_sha256 || !/^[0-9a-f]{64}$/.test(baseRecord.verification_receipt_sha256) ||
      !baseRecord.descriptor || !baseRecord.seed || !baseRecord.authority || !baseRecord.files) {
    const err = new Error('Base cut cache record missing mandatory cut lineage fields or SHA commitments');
    err.code = 'CORRUPT_BASE_CACHE';
    throw err;
  }

  validateObjectRef(baseRecord.seed);
  validateObjectRef(baseRecord.descriptor);

  if (expectedSeedCommitment && baseRecord.seed.sha256 !== expectedSeedCommitment) {
    const err = new Error(`Base seed commitment mismatch: expected ${expectedSeedCommitment}, found ${baseRecord.seed.sha256}`);
    err.code = 'SEED_COMMITMENT_MISMATCH';
    throw err;
  }

  validateCursorFields(baseRecord.authority.through, 'Base authority through');
  validateCursorFields(baseRecord.files.through, 'Base files through');
}

function verifyBaseCutFilesOnDisk(resolved, baseRecord, fsImpl = fs) {
  const descFullPath = path.join(resolved, baseRecord.descriptor.rel_path);
  if (!fsImpl.existsSync(descFullPath)) {
    const err = new Error(`Base descriptor file missing on disk: ${descFullPath}`);
    err.code = 'STAGED_OBJECT_MISSING';
    throw err;
  }
  const descBytes = fsImpl.readFileSync(descFullPath);
  if (descBytes.length !== baseRecord.descriptor.size) {
    const err = new Error(`Base descriptor size mismatch for ${descFullPath}`);
    err.code = 'OBJECT_SIZE_MISMATCH';
    throw err;
  }
  if (sha256Hex(descBytes) !== baseRecord.descriptor.sha256) {
    const err = new Error(`Base descriptor digest mismatch for ${descFullPath}`);
    err.code = 'OBJECT_DIGEST_MISMATCH';
    throw err;
  }

  const receiptFile = path.join(resolved, 'receipt.json');
  if (fsImpl.existsSync(receiptFile)) {
    const receiptBytes = fsImpl.readFileSync(receiptFile);
    const receiptSha = sha256Hex(receiptBytes);
    if (receiptSha !== baseRecord.verification_receipt_sha256) {
      const err = new Error('Base receipt proof hash does not match verification_receipt_sha256');
      err.code = 'CORRUPT_BASE_CACHE';
      throw err;
    }
  } else {
    const err = new Error('Base receipt metadata proof is missing on disk; base loader disabled');
    err.code = 'UNQUALIFIED_BASE_LOADER';
    err.reason = 'RECEIPT_PROOF_MISSING';
    throw err;
  }

  const candidateFields = {
    format: baseRecord.format, version: baseRecord.version, algorithm: baseRecord.algorithm,
    ordinal: baseRecord.ordinal, scope_sha256: baseRecord.scope_sha256, basis_sha256: baseRecord.basis_sha256,
    parent: baseRecord.parent || null, seed: baseRecord.seed, authority: baseRecord.authority,
    files: baseRecord.files, new_objects: baseRecord.new_objects, validation_scope: baseRecord.validation_scope
  };
  const recomputedSha = computeCutSha256(candidateFields);
  if (recomputedSha !== baseRecord.sha256) {
    const err = new Error(`Base cut SHA mismatch: expected ${recomputedSha}, found ${baseRecord.sha256}`);
    err.code = 'CANDIDATE_SHA_MISMATCH';
    throw err;
  }
}

module.exports = {
  readAndParseBaseCutFile,
  validateBaseCutRecordStructure,
  verifyBaseCutFilesOnDisk
};
