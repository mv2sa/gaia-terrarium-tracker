'use strict';

const fs = require('fs');
const path = require('path');
const {
  FORMAT_COMPONENT_CUT,
  VALIDATION_SCOPE,
  sha256Hex,
  deepCloneAndFreeze,
  computeCutSha256,
  validateCandidateShape,
  validateObjectRef
} = require('./pilot-component-cut');
const { canonicalJson } = require('./db-projection');
const { validatePublication } = require('./pilot-file-records');
const { assertNoSymlinkAncestors } = require('./file-path-security');
const { SPEC } = require('../../../lib/sensor-authority-dla/source-spec');
const { decodeCell } = require('../../../lib/sensor-authority-dla/codec');
const { validateTrustedSeedDescriptor } = require('./pilot-component-seed');
const {
  readAndParseBaseCutFile,
  validateBaseCutRecordStructure,
  verifyBaseCutFilesOnDisk
} = require('./pilot-component-base-cache');

const VERIFIED_CUTS = new WeakMap();

function assertSafeDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') {
    throw new TypeError('Valid directory path required');
  }
  const resolved = path.resolve(dirPath);
  assertNoSymlinkAncestors(resolved);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') {
      const e = new Error(`Directory does not exist: ${resolved}`);
      e.code = 'ENOENT';
      throw e;
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    const err = new Error(`Path must be a regular directory, not a symlink: ${resolved}`);
    err.code = 'INSECURE_STAGING_PATH';
    throw err;
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    const err = new Error('Directory owner must match caller UID');
    err.code = 'INSECURE_STAGING_OWNER';
    throw err;
  }
  if ((stat.mode & 0o777) !== 0o700) {
    const err = new Error('Directory mode must be exact 0700');
    err.code = 'INSECURE_STAGING_MODE';
    throw err;
  }
  return fs.realpathSync(resolved);
}

function readSafeObjectBytes(stagingRoot, objRef) {
  const fullPath = path.join(stagingRoot, objRef.rel_path);
  assertNoSymlinkAncestors(fullPath);

  let fd;
  try {
    fd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (err) {
    if (err.code === 'ENOENT') {
      const e = new Error(`Staged object file missing: ${fullPath}`);
      e.code = 'STAGED_OBJECT_MISSING';
      throw e;
    }
    throw err;
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      const err = new Error(`Staged object must be a regular file: ${fullPath}`);
      err.code = 'INSECURE_STAGED_OBJECT';
      throw err;
    }
    if (stat.nlink !== 1) {
      const err = new Error(`Staged object must not be hardlinked: ${fullPath}`);
      err.code = 'INSECURE_STAGED_OBJECT';
      throw err;
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      const err = new Error(`Staged object owner mismatch: ${fullPath}`);
      err.code = 'INSECURE_STAGED_OWNER';
      throw err;
    }
    if ((stat.mode & 0o777) !== 0o600) {
      const err = new Error(`Staged object mode must be 0600: ${fullPath}`);
      err.code = 'INSECURE_STAGED_MODE';
      throw err;
    }
    if (stat.size !== objRef.size) {
      const err = new Error(`Object size mismatch for ${objRef.rel_path}: declared ${objRef.size}, actual ${stat.size}`);
      err.code = 'OBJECT_SIZE_MISMATCH';
      throw err;
    }

    const buf = Buffer.alloc(stat.size);
    let bytesRead = 0;
    while (bytesRead < stat.size) {
      const n = fs.readSync(fd, buf, bytesRead, stat.size - bytesRead, bytesRead);
      if (n === 0) break;
      bytesRead += n;
    }
    if (bytesRead !== objRef.size) {
      const err = new Error(`Incomplete read for ${objRef.rel_path}`);
      err.code = 'OBJECT_SIZE_MISMATCH';
      throw err;
    }

    const actualSha = sha256Hex(buf);
    if (actualSha !== objRef.sha256) {
      const err = new Error(`Object digest mismatch for ${objRef.rel_path}: declared ${objRef.sha256}, actual ${actualSha}`);
      err.code = 'OBJECT_DIGEST_MISMATCH';
      throw err;
    }
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function validateDescriptorContent(bytes, candidate) {
  let desc;
  try {
    desc = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    const e = new Error(`Descriptor JSON parse failure: ${err.message}`);
    e.code = 'DESCRIPTOR_CONTENT_MISMATCH';
    throw e;
  }

  if (desc.format !== 'bw-c20-component-descriptor' || desc.version !== 1 || desc.ordinal !== candidate.ordinal) {
    const err = new Error('Descriptor header mismatch against candidate');
    err.code = 'DESCRIPTOR_CONTENT_MISMATCH';
    throw err;
  }
  if (desc.scope_sha256 !== candidate.scope_sha256 || desc.basis_sha256 !== candidate.basis_sha256 ||
      desc.seed_sha256 !== candidate.seed.sha256 ||
      canonicalJson(desc.authorityThrough) !== canonicalJson(candidate.authority.through) ||
      canonicalJson(desc.authorityAfter) !== canonicalJson(candidate.authority.after) ||
      canonicalJson(desc.filesThrough) !== canonicalJson(candidate.files.through) ||
      canonicalJson(desc.filesAfter) !== canonicalJson(candidate.files.after)) {
    const err = new Error('Descriptor content mismatch against candidate');
    err.code = 'DESCRIPTOR_CONTENT_MISMATCH';
    throw err;
  }
  const isCandidateIdle = candidate.authority.fragment === null && candidate.files.fragment === null;
  if (Boolean(desc.isIdle) !== isCandidateIdle) {
    const err = new Error('Descriptor isIdle state mismatch against candidate fragments');
    err.code = 'DESCRIPTOR_CONTENT_MISMATCH';
    throw err;
  }
}

function validateTransactionChanges(changes, sequence) {
  if (!Array.isArray(changes)) {
    const err = new Error(`Transaction ${sequence} missing valid changes array`);
    err.code = 'TX_CHANGES_INVALID';
    throw err;
  }
  const seenIdentities = new Set();
  for (const change of changes) {
    if (change.table.startsWith('sensor_migration_')) {
      const err = new Error(`Forbidden historical migration table delta mutation: ${change.table}`);
      err.code = 'HISTORICAL_TABLE_MUTATION_BLOCKED';
      throw err;
    }
    const tableSpec = SPEC.tables[change.table];
    if (!tableSpec || tableSpec.action !== 'include') {
      const err = new Error(`Invalid table in transaction changes: ${change.table}`);
      err.code = 'UNCLASSIFIED_TABLE_CHANGE';
      throw err;
    }
    const idKey = `${change.table}:${canonicalJson(change.key)}`;
    if (seenIdentities.has(idKey)) {
      const err = new Error(`Duplicate identity mutation in single transaction: ${idKey}`);
      err.code = 'DUPLICATE_IDENTITY_MUTATION';
      throw err;
    }
    seenIdentities.add(idKey);
    for (const pkCol of tableSpec.pk) {
      const val = change.key[pkCol];
      const colSpec = tableSpec.columns[pkCol];
      if (colSpec?.source_type === 'INTEGER') {
        if (typeof val !== 'string' || !/^-?(0|[1-9]\d*)$/.test(val) || val === '-0') {
          const err = new Error(`Invalid int64 PK string for ${change.table}.${pkCol}: ${val}`);
          err.code = 'INVALID_INT64_PK';
          throw err;
        }
        const b = BigInt(val);
        if (b < -(1n << 63n) || b >= (1n << 63n)) {
          const err = new Error(`int64 out of range for ${change.table}.${pkCol}`);
          err.code = 'INVALID_INT64_PK';
          throw err;
        }
      }
    }
    if (change.cells !== null) {
      if (!Array.isArray(change.cells)) {
        const err = new Error(`Cells must be array or null in ${change.table}`);
        err.code = 'INVALID_CELLS_SHAPE';
        throw err;
      }
      for (const cell of change.cells) {
        decodeCell(cell);
      }
    }
  }
}

function validateAuthorityTransaction(tx, prevDigest, candidate) {
  validateTransactionChanges(tx.changes, tx.sequence);
  if (Array.isArray(tx.droppedTouches)) {
    for (const dt of tx.droppedTouches) {
      if (!SPEC.tables[dt] || SPEC.tables[dt].action !== 'drop') {
        const err = new Error(`Invalid dropped table touch: ${dt}`);
        err.code = 'INVALID_DROPPED_TOUCH';
        throw err;
      }
    }
  }

  const { digest: txStoredDigest, ...txWire } = tx;
  const recomputedDigest = sha256Hex(canonicalJson(txWire));
  if (recomputedDigest !== txStoredDigest || tx.digest !== txStoredDigest) {
    const err = new Error(`Transaction digest mismatch at sequence ${tx.sequence}`);
    err.code = 'TX_DIGEST_MISMATCH';
    throw err;
  }
  if (tx.parentDigest !== prevDigest) {
    const err = new Error(`Authority transaction chain broken at sequence ${tx.sequence}`);
    err.code = 'DIGEST_CHAIN_BROKEN';
    throw err;
  }
  if (tx.epoch !== candidate.authority.through.epoch || tx.specDigest !== candidate.authority.through.specDigest) {
    const err = new Error(`Authority transaction context mismatch at sequence ${tx.sequence}`);
    err.code = 'TX_CONTEXT_MISMATCH';
    throw err;
  }
}

function validateAuthorityFragmentContent(bytes, candidate) {
  let frag;
  try {
    frag = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    const e = new Error(`Authority fragment JSON parse failure: ${err.message}`);
    e.code = 'AUTHORITY_FRAGMENT_CORRUPT';
    throw e;
  }
  if (frag.format !== 'bw-c20-pilot-authority-fragment' || frag.ordinal !== candidate.ordinal) {
    const err = new Error('Authority fragment header mismatch');
    err.code = 'AUTHORITY_FRAGMENT_MISMATCH';
    throw err;
  }
  if (!Array.isArray(frag.transactions) || frag.transactionCount !== frag.transactions.length) {
    const err = new Error('Authority fragment transactionCount mismatch');
    err.code = 'AUTHORITY_FRAGMENT_MISMATCH';
    throw err;
  }
  let prevDigest = candidate.authority.after.digest;
  for (const tx of frag.transactions) {
    validateAuthorityTransaction(tx, prevDigest, candidate);
    prevDigest = tx.digest;
  }
  if (frag.transactions.length > 0) {
    const lastTx = frag.transactions[frag.transactions.length - 1];
    if (lastTx.digest !== candidate.authority.through.digest || lastTx.sequence !== candidate.authority.through.sequence) {
      const err = new Error('Authority fragment through cursor mismatch');
      err.code = 'AUTHORITY_FRAGMENT_THROUGH_MISMATCH';
      throw err;
    }
  }
}

function validateFileFragmentContent(bytes, candidate, { weightPreferenceEnabled = false } = {}) {
  let frag;
  try {
    frag = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    const e = new Error(`File fragment JSON parse failure: ${err.message}`);
    e.code = 'FILE_FRAGMENT_CORRUPT';
    throw e;
  }
  if (frag.format !== 'bw-c20-pilot-file-fragment' || frag.ordinal !== candidate.ordinal) {
    const err = new Error('File fragment header mismatch');
    err.code = 'FILE_FRAGMENT_MISMATCH';
    throw err;
  }
  if (!Array.isArray(frag.publications) || frag.publicationCount !== frag.publications.length) {
    const err = new Error('File fragment publicationCount mismatch');
    err.code = 'FILE_FRAGMENT_MISMATCH';
    throw err;
  }
  let prevDigest = candidate.files.after.digest;
  for (const pub of frag.publications) {
    validatePublication(pub, { allowLengthAppend: true, allowLengthPreference: true, allowWeightPreference: weightPreferenceEnabled });
    const { digest: pubStoredDigest, ...pubWire } = pub;
    const recomputed = sha256Hex(canonicalJson(pubWire));
    if (recomputed !== pubStoredDigest || pub.digest !== pubStoredDigest) {
      const err = new Error(`Publication digest mismatch at sequence ${pub.sequence}`);
      err.code = 'PUB_DIGEST_MISMATCH';
      throw err;
    }
    if (pub.parentDigest !== prevDigest) {
      const err = new Error(`File publication chain broken at sequence ${pub.sequence}`);
      err.code = 'DIGEST_CHAIN_BROKEN';
      throw err;
    }
    prevDigest = pub.digest;
  }
  if (frag.publications.length > 0) {
    const lastPub = frag.publications[frag.publications.length - 1];
    if (lastPub.digest !== candidate.files.through.digest || lastPub.sequence !== candidate.files.through.sequence) {
      const err = new Error('File fragment through cursor mismatch');
      err.code = 'FILE_FRAGMENT_THROUGH_MISMATCH';
      throw err;
    }
  }
}

function assertExactStagingInventory(stagingRoot, newObjects) {
  const declaredPaths = new Set(newObjects.map(o => path.posix.normalize(o.rel_path)));

  function scan(currentDir, relBase) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(currentDir, ent.name);
      const rel = path.posix.normalize(relBase ? `${relBase}/${ent.name}` : ent.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        const err = new Error(`Symlink forbidden in staging inventory: ${rel}`);
        err.code = 'INSECURE_STAGING_PATH';
        throw err;
      }
      if (ent.isDirectory()) {
        scan(full, rel);
      } else if (ent.isFile()) {
        if (!declaredPaths.has(rel)) {
          const err = new Error(`Unmanifested staged object found on disk: ${rel}`);
          err.code = 'UNMANIFESTED_STAGED_OBJECT';
          throw err;
        }
      }
    }
  }

  scan(stagingRoot, '');
}

function verifyParentCutLinkage(candidate, parentVerifiedCut) {
  if (candidate.parent !== null) {
    if (!parentVerifiedCut) {
      const err = new Error('Candidate declares a parent cut but no parentVerifiedCut was provided');
      err.code = 'PARENT_VERIFICATION_REQUIRED';
      throw err;
    }
    if (!VERIFIED_CUTS.has(parentVerifiedCut)) {
      const err = new Error('parentVerifiedCut is not an authoritative verified cut capability');
      err.code = 'FORGED_PARENT_PROVENANCE';
      throw err;
    }
    if (candidate.parent.cut_sha256 !== parentVerifiedCut.sha256) {
      const err = new Error(`Candidate parent cut_sha256 '${candidate.parent.cut_sha256}' does not match parent SHA '${parentVerifiedCut.sha256}'`);
      err.code = 'PARENT_LINK_MISMATCH';
      throw err;
    }
    if (candidate.parent.descriptor.sha256 !== parentVerifiedCut.descriptor.sha256 ||
        candidate.parent.descriptor.rel_path !== parentVerifiedCut.descriptor.rel_path ||
        candidate.parent.descriptor.size !== parentVerifiedCut.descriptor.size) {
      const err = new Error('Candidate parent descriptor mismatch');
      err.code = 'PARENT_DESCRIPTOR_MISMATCH';
      throw err;
    }
    if (candidate.parent.verification_receipt_sha256 !== parentVerifiedCut.verification_receipt_sha256) {
      const err = new Error('Candidate parent verification receipt mismatch');
      err.code = 'PARENT_RECEIPT_MISMATCH';
      throw err;
    }
    if (canonicalJson(candidate.authority.after) !== canonicalJson(parentVerifiedCut.authority.through)) {
      const err = new Error('Candidate authority.after does not match parent authority.through');
      err.code = 'PARENT_CURSOR_MISMATCH';
      throw err;
    }
    if (canonicalJson(candidate.files.after) !== canonicalJson(parentVerifiedCut.files.through)) {
      const err = new Error('Candidate files.after does not match parent files.through');
      err.code = 'PARENT_CURSOR_MISMATCH';
      throw err;
    }
    if (canonicalJson(candidate.seed) !== canonicalJson(parentVerifiedCut.seed)) {
      const err = new Error('Seed instability: candidate seed differs from parent cut seed');
      err.code = 'SEED_COMMITMENT_MISMATCH';
      throw err;
    }
    if (candidate.scope_sha256 !== parentVerifiedCut.scope_sha256) {
      const err = new Error('Scope instability: candidate scope differs from parent cut scope');
      err.code = 'SCOPE_INSTABILITY';
      throw err;
    }
    if (candidate.basis_sha256 !== parentVerifiedCut.basis_sha256) {
      const err = new Error('Basis instability: candidate basis differs from parent cut basis');
      err.code = 'BASIS_INSTABILITY';
      throw err;
    }
    const expectedOrdinal = String(BigInt(parentVerifiedCut.ordinal) + 1n);
    if (candidate.ordinal !== expectedOrdinal) {
      const err = new Error(`Candidate ordinal '${candidate.ordinal}' is not successor of parent ordinal '${parentVerifiedCut.ordinal}'`);
      err.code = 'ORDINAL_SEQUENCE_GAP';
      throw err;
    }
  } else {
    if (candidate.ordinal !== '1') {
      const err = new Error(`Root candidate without parent must have ordinal '1', found '${candidate.ordinal}'`);
      err.code = 'ORDINAL_SEQUENCE_GAP';
      throw err;
    }
  }
}

function verifyComponentDelta({
  candidate,
  parentVerifiedCut = null,
  independentNewObjectReadback = null,
  stagingRoot = null,
  weightPreferenceEnabled = false,
  fsImpl = fs
} = {}) {
  if (independentNewObjectReadback !== null || (fsImpl && fsImpl !== fs)) {
    const err = new Error('Qualifying new object readback requires registered reader on real fs; caller cached buffers or custom fsImpl rejected');
    err.code = 'UNSUPPORTED_VERIFICATION_READER';
    throw err;
  }

  if (!stagingRoot || typeof stagingRoot !== 'string') {
    const err = new Error('Real stagingRoot path is required to verify objects');
    err.code = 'MISSING_VERIFICATION_READER';
    throw err;
  }

  const canonicalStaging = assertSafeDirectory(stagingRoot);

  verifyParentCutLinkage(candidate, parentVerifiedCut);
  validateCandidateShape(candidate);

  const { sha256, ...withoutSha } = candidate;
  const recomputedSha = computeCutSha256(withoutSha);
  if (recomputedSha !== candidate.sha256) {
    const err = new Error(`Candidate SHA verification failed: expected ${recomputedSha}, found ${candidate.sha256}`);
    err.code = 'CANDIDATE_SHA_MISMATCH';
    throw err;
  }

  // Exact disk scan: no unexpected unmanifested files allowed
  assertExactStagingInventory(canonicalStaging, candidate.new_objects);

  // Independently read, hash, parse, and validate EVERY new object on disk via fd
  for (const objRef of candidate.new_objects) {
    validateObjectRef(objRef);
    const bytes = readSafeObjectBytes(canonicalStaging, objRef);

    if (objRef.role === 'descriptor') {
      validateDescriptorContent(bytes, candidate);
    } else if (objRef.role === 'authority_fragment') {
      validateAuthorityFragmentContent(bytes, candidate);
    } else if (objRef.role === 'file_fragment') {
      validateFileFragmentContent(bytes, candidate, { weightPreferenceEnabled });
    } else if (objRef.role === 'seed_descriptor') {
      const seedData = JSON.parse(bytes.toString('utf8'));
      validateTrustedSeedDescriptor(seedData);
    }
  }

  const descriptorObj = candidate.new_objects.find(o => o.role === 'descriptor');
  if (!require('./pilot-component-stage').hasCapturedStageOrigin(candidate)) {
    throw new Error('Component candidate lacks context-bound source capture provenance');
  }
  const receiptSha = sha256Hex(`receipt:${candidate.sha256}:${descriptorObj.sha256}:${candidate.ordinal}`);

  const verifiedCut = deepCloneAndFreeze({
    format: candidate.format,
    version: candidate.version,
    ordinal: candidate.ordinal,
    sha256: candidate.sha256,
    descriptor: descriptorObj,
    verification_receipt_sha256: receiptSha,
    authority: { ...candidate.authority },
    files: { ...candidate.files },
    seed: candidate.seed,
    scope_sha256: candidate.scope_sha256,
    basis_sha256: candidate.basis_sha256,
    validationScope: { ...candidate.validation_scope },
    verifiedAtMs: Date.now(),
    disposition: 'COMPONENT_RESEARCH_COUPLED'
  });

  const stagedProv = require('./pilot-component-stage').getStagedProvenance(candidate);

  VERIFIED_CUTS.set(verifiedCut, Object.freeze({
    candidate: deepCloneAndFreeze(candidate),
    parentVerifiedCut,
    session: stagedProv?.session || null,
    authority: stagedProv?.authority || null,
    enrollment: stagedProv?.enrollment || null,
    source: stagedProv?.source || null,
    sourceBinding: stagedProv?.sourceBinding || null,
    isColdBootstrap: false,
    isAuthenticatedContinuation: Boolean(stagedProv?.isAuthenticatedContinuation),
    verifiedAtMs: verifiedCut.verifiedAtMs
  }));

  return verifiedCut;
}

function loadVerifiedComponentBase({
  metadataRoot,
  expectedSeedCommitment = null,
  expectedSeedCap = null,
  frozenRunContext = null,
  frozenRunBinding = null,
  trustedBase = null,
  bootstrapToken = null,
  authenticatedCut = null,
  fsImpl = fs
} = {}) {
  const effectiveBinding = frozenRunContext || frozenRunBinding;
  if (!effectiveBinding || typeof effectiveBinding !== 'object') {
    const err = new Error('Mandatory trusted frozen run context is required for base loader');
    err.code = 'UNQUALIFIED_BASE_LOADER';
    err.reason = 'MISSING_RUN_CONTEXT';
    throw err;
  }

  const { resolved, baseRecord } = readAndParseBaseCutFile(metadataRoot, fsImpl);
  const effectiveSeedCommitment = expectedSeedCommitment || expectedSeedCap;
  validateBaseCutRecordStructure(baseRecord, effectiveSeedCommitment);
  verifyBaseCutFilesOnDisk(resolved, baseRecord, fsImpl);

  let effectiveTrustedBase = trustedBase;
  if (bootstrapToken && authenticatedCut) {
    if (VERIFIED_CUTS.has(authenticatedCut) && authenticatedCut.sha256 === baseRecord.sha256) {
      effectiveTrustedBase = authenticatedCut;
    }
  } else if (bootstrapToken) {
    const { base } = importVerifiedCutsFromBootstrap(bootstrapToken);
    if (base && base.sha256 === baseRecord.sha256) {
      effectiveTrustedBase = base;
    }
  }

  // Owner-writable JSON and a self-hashed receipt cannot establish prior verification.
  // Cross-process hydration remains unsupported until an independent trusted bootstrap exists.
  if (!effectiveTrustedBase || !VERIFIED_CUTS.has(effectiveTrustedBase) || effectiveTrustedBase.sha256 !== baseRecord.sha256 ||
      effectiveTrustedBase.verification_receipt_sha256 !== baseRecord.verification_receipt_sha256 ||
      canonicalJson(effectiveTrustedBase.seed) !== canonicalJson(baseRecord.seed) ||
      canonicalJson(effectiveTrustedBase.authority) !== canonicalJson(baseRecord.authority) ||
      canonicalJson(effectiveTrustedBase.files) !== canonicalJson(baseRecord.files)) {
    const err = new Error('Base hydration requires actual prior verified capability; fresh bootstrap is unqualified');
    err.code = 'UNQUALIFIED_BASE_LOADER';
    throw err;
  }
  const originalProvenance = VERIFIED_CUTS.get(effectiveTrustedBase);
  if (originalProvenance.isColdBootstrap || originalProvenance.isAuthenticatedContinuation) {
    require('./pilot-component-authority').assertCurrentComponentSession({
      authority: originalProvenance.authority,
      session: originalProvenance.session,
      source: originalProvenance.source
    });
    return effectiveTrustedBase;
  }

  const verifiedBase = deepCloneAndFreeze({
    format: baseRecord.format || FORMAT_COMPONENT_CUT,
    version: 1, ordinal: baseRecord.ordinal || '0', sha256: baseRecord.sha256,
    descriptor: baseRecord.descriptor, verification_receipt_sha256: baseRecord.verification_receipt_sha256,
    authority: { ...baseRecord.authority }, files: { ...baseRecord.files }, seed: baseRecord.seed,
    scope_sha256: baseRecord.scope_sha256, basis_sha256: baseRecord.basis_sha256,
    validationScope: { ...VALIDATION_SCOPE }, isBase: true, verifiedAtMs: Date.now(),
    disposition: 'COMPONENT_RESEARCH_COUPLED'
  });

  VERIFIED_CUTS.set(verifiedBase, deepCloneAndFreeze({
    baseRecord,
    frozenRunContext: effectiveBinding,
    verifiedAtMs: verifiedBase.verifiedAtMs
  }));

  return verifiedBase;
}

function importVerifiedCutsFromBootstrap(bootstrapToken) {
  const { getValidatedBootstrapAdmission } = require('./pilot-component-bootstrap');
  const admission = getValidatedBootstrapAdmission(bootstrapToken);

  let parentVerified = null;
  let latestVerifiedCut = null;
  const verifiedChain = [];

  for (let i = 0; i < admission.candidateChain.length; i++) {
    const cand = admission.candidateChain[i];
    const descriptorObj = cand.new_objects.find(o => o.role === 'descriptor');
    const receiptSha = sha256Hex(`receipt:${cand.sha256}:${descriptorObj.sha256}:${cand.ordinal}`);

    const verified = deepCloneAndFreeze({
      format: cand.format,
      version: cand.version,
      ordinal: cand.ordinal,
      sha256: cand.sha256,
      descriptor: descriptorObj,
      verification_receipt_sha256: receiptSha,
      authority: { ...cand.authority },
      files: { ...cand.files },
      seed: cand.seed,
      scope_sha256: cand.scope_sha256,
      basis_sha256: cand.basis_sha256,
      validationScope: { ...cand.validation_scope },
      verifiedAtMs: Date.now(),
      disposition: 'COMPONENT_RESEARCH_COUPLED'
    });

    VERIFIED_CUTS.set(verified, Object.freeze({
      candidate: cand,
      parentVerifiedCut: parentVerified,
      session: admission.session,
      authority: admission.authority,
      enrollment: admission.enrollment,
      source: admission.source,
      sourceBinding: admission.sourceBinding,
      isColdBootstrap: true,
      isAuthenticatedContinuation: true,
      verifiedAtMs: verified.verifiedAtMs
    }));

    parentVerified = verified;
    latestVerifiedCut = verified;
    verifiedChain.push(verified);
  }

  return { base: latestVerifiedCut, verifiedChain };
}

function isVerifiedCut(cut) {
  return typeof cut === 'object' && cut !== null && VERIFIED_CUTS.has(cut);
}

function getVerifiedCutProvenance(cut) {
  if (!cut || !VERIFIED_CUTS.has(cut)) return null;
  const prov = VERIFIED_CUTS.get(cut);
  const { sourceBinding, source, ...rest } = prov;
  return deepCloneAndFreeze({ ...rest, sourceBinding, source });
}

function getVerifiedCutSourceBinding(verifiedCut) {
  if (!isVerifiedCut(verifiedCut)) return null;
  const prov = VERIFIED_CUTS.get(verifiedCut);
  return prov?.sourceBinding || null;
}

function getAuthenticatedCutBinding(cut) {
  const proof = cut && VERIFIED_CUTS.get(cut);
  if (!proof || (!proof.isColdBootstrap && !proof.isAuthenticatedContinuation)) return null;
  require('./pilot-component-authority').assertCurrentComponentSession({
    authority: proof.authority, session: proof.session, source: proof.source
  });
  return Object.freeze({ authority: proof.authority, session: proof.session,
    enrollment: proof.enrollment, source: proof.source, sourceBinding: proof.sourceBinding });
}

module.exports = {
  verifyComponentDelta,
  loadVerifiedComponentBase,
  importVerifiedCutsFromBootstrap,
  isVerifiedCut,
  getVerifiedCutProvenance,
  getVerifiedCutSourceBinding,
  getAuthenticatedCutBinding
};
