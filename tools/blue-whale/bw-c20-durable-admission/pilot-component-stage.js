'use strict';

const fs = require('fs');
const path = require('path');
const {
  FORMAT_COMPONENT_CUT,
  ALGORITHM_COMPONENT_CUT,
  VALIDATION_SCOPE,
  sha256Hex,
  deepCloneAndFreeze,
  computeCutSha256,
  createObjectRef
} = require('./pilot-component-cut');
const { validatePilotContext, extractTerrariumId } = require('./pilot-context');
const { canonicalJson } = require('./db-projection');
const { ZERO_DIGEST } = require('./pilot-ledger');
const { SPEC } = require('../../../lib/sensor-authority-dla/source-spec');
const { captureTrustedSeed, isTrustedSeed, getSeedProvenance } = require('./pilot-component-seed');

const STAGED_SOURCE_SEEDS = new WeakMap();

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

function assertStagingDirectorySecure(stagingRoot) {
  if (!stagingRoot || typeof stagingRoot !== 'string') {
    throw new TypeError('stagingRoot path required');
  }
  const resolved = path.resolve(stagingRoot);
  assertNoSymlinkAncestors(resolved);

  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') {
      fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
      stat = fs.lstatSync(resolved);
    } else {
      throw err;
    }
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    const err = new Error('Staging root must be a regular directory, not a symbolic link');
    err.code = 'INSECURE_STAGING_PATH';
    throw err;
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    const err = new Error('Staging root directory owner must match caller UID');
    err.code = 'INSECURE_STAGING_OWNER';
    throw err;
  }
  if ((stat.mode & 0o777) !== 0o700) {
    const err = new Error('Staging root directory mode must be exact 0700; adopting foreign directory is forbidden');
    err.code = 'INSECURE_STAGING_MODE';
    throw err;
  }
  return fs.realpathSync(resolved);
}

function assertSourceDisjoint(stagingRoot, dbContext, fileContext) {
  const normStaging = path.resolve(stagingRoot);
  if (dbContext?.dbPath) {
    const dbDir = path.dirname(path.resolve(dbContext.dbPath));
    if (normStaging === dbDir || normStaging.startsWith(dbDir + path.sep)) {
      const err = new Error('Staging directory must be disjoint from source database directory');
      err.code = 'INSECURE_STAGING_PATH';
      throw err;
    }
  }
  if (fileContext?.roots) {
    for (const r of Object.values(fileContext.roots)) {
      const normRoot = path.resolve(r);
      if (normStaging === normRoot || normStaging.startsWith(normRoot + path.sep)) {
        const err = new Error('Staging directory must be disjoint from file cohort roots');
        err.code = 'INSECURE_STAGING_PATH';
        throw err;
      }
    }
  }
}

function writeStagedJsonFile(stagingRoot, relPath, obj, role) {
  const fullPath = path.join(stagingRoot, relPath);
  const dir = path.dirname(fullPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const jsonStr = canonicalJson(obj) + '\n';
  const buf = Buffer.from(jsonStr, 'utf8');

  // Exclusive creation prevents overwrite (wx)
  let fd;
  try {
    fd = fs.openSync(fullPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  } catch (err) {
    if (err.code === 'EEXIST') {
      const e = new Error(`Repeat cut into existing path rejected: ${fullPath}`);
      e.code = 'REPEAT_CUT_REJECTED';
      throw e;
    }
    throw err;
  }
  try {
    fs.writeSync(fd, buf, 0, buf.length, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  return createObjectRef({
    relPath,
    size: buf.length,
    sha256: sha256Hex(buf),
    role
  });
}

function validateAndStageDbFragment(dbRange, stagingRoot, ordinalStr) {
  if (dbRange.length === 0) return null;

  for (const tx of dbRange) {
    if (!Array.isArray(tx.changes)) {
      throw new Error(`Transaction ${tx.sequence} missing valid changes array`);
    }
    for (const change of tx.changes) {
      if (change.table.startsWith('sensor_migration_')) {
        throw new Error(`Forbidden historical migration table change in delta: ${change.table}`);
      }
      if (!SPEC.tables[change.table] || SPEC.tables[change.table].action !== 'include') {
        throw new Error(`Unclassified or non-included table change: ${change.table}`);
      }
    }
    if (Array.isArray(tx.droppedTouches)) {
      for (const dt of tx.droppedTouches) {
        if (!SPEC.tables[dt] || SPEC.tables[dt].action !== 'drop') {
          throw new Error(`Invalid dropped touch in delta: ${dt}`);
        }
      }
    }
  }

  const fragmentData = {
    format: 'bw-c20-pilot-authority-fragment',
    ordinal: ordinalStr,
    transactionCount: dbRange.length,
    transactions: dbRange
  };

  return writeStagedJsonFile(
    stagingRoot,
    `fragments/authority-fragment-${ordinalStr}.json`,
    fragmentData,
    'authority_fragment'
  );
}

function validateAndStageFileFragment(fileRange, stagingRoot, ordinalStr) {
  if (fileRange.length === 0) return null;

  for (const pub of fileRange) {
    if (!pub || typeof pub !== 'object') {
      throw new Error('Invalid publication record in file range');
    }
    if (!pub.sequence || !pub.digest) {
      throw new Error(`Publication missing required sequence or digest at sequence ${pub?.sequence}`);
    }
    if (pub.projectedOperation) {
      const op = pub.projectedOperation;
      if (op.kind === 'append-eof-patch') {
        if (typeof op.completeBytes !== 'string' || typeof op.eofBytes !== 'string') {
          const err = new Error(`Ambiguous or invalid EOFPatch in publication sequence ${pub.sequence}`);
          err.code = 'UNSUPPORTED_EOF_PATCH';
          throw err;
        }
      }
    }
  }

  const fragmentData = {
    format: 'bw-c20-pilot-file-fragment',
    ordinal: ordinalStr,
    publicationCount: fileRange.length,
    publications: fileRange
  };

  const relPath = `fragments/file-fragment-${ordinalStr}.json`;
  const fullPath = path.join(stagingRoot, relPath);
  const dir = path.dirname(fullPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  // Preserve original canonical wire JSON without altering object key ordering in postimage
  const jsonStr = JSON.stringify(fragmentData) + '\n';
  const buf = Buffer.from(jsonStr, 'utf8');

  const fd = fs.openSync(fullPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  try {
    fs.writeSync(fd, buf, 0, buf.length, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  return createObjectRef({
    relPath,
    size: buf.length,
    sha256: sha256Hex(buf),
    role: 'file_fragment'
  });
}

function determineParentCursors(parentVerifiedCut, dbContext, fileContext, currentDbCursor) {
  const parentDbThrough = parentVerifiedCut
    ? parentVerifiedCut.authority.through
    : {
      sequence: '0',
      seq: '0',
      digest: ZERO_DIGEST,
      epoch: dbContext.epoch,
      incarnation: dbContext.epoch,
      schemaDigest: currentDbCursor.schemaDigest,
      specDigest: currentDbCursor.specDigest
    };

  const parentFileThrough = parentVerifiedCut
    ? parentVerifiedCut.files.through
    : {
      sequence: '0',
      digest: ZERO_DIGEST,
      rootIncarnations: { ...fileContext.incarnations }
    };

  return { parentDbThrough, parentFileThrough };
}

function resolveSeedForCut({
  parentVerifiedCut,
  verifiedSeed,
  seedObject,
  db,
  dbContext,
  fileContext,
  source,
  canonicalStaging,
  accounting
}) {
  if (parentVerifiedCut) {
    const parentSeed = parentVerifiedCut.seed;
    if (verifiedSeed) {
      const vRef = verifiedSeed.seedRef || verifiedSeed;
      if (vRef.sha256 !== parentSeed.sha256) {
        const err = new Error('Verified seed does not match parent cut seed');
        err.code = 'SEED_COMMITMENT_MISMATCH';
        throw err;
      }
      if (!isTrustedSeed(vRef)) {
        throw Object.assign(new Error('Explicit parent seed requires genuine capture provenance'), { code: 'FORGED_SEED_CAPABILITY' });
      }
    }
    return { seedRef: parentSeed, isNewSeed: false };
  }

  // Root cut
  const explicitSeed = verifiedSeed || seedObject;
  if (explicitSeed) {
    if (isTrustedSeed(explicitSeed)) {
      const vRef = explicitSeed.seedRef || explicitSeed;
      const provenance = getSeedProvenance(vRef);
      const currentBinding = validatePilotContext(dbContext, 'db', source.dbLedger);
      if (dbContext.terrariumId !== fileContext.terrariumId || provenance.scope.terrariumId !== dbContext.terrariumId ||
          provenance.scope.epoch !== dbContext.epoch || provenance.dbCursor.schemaDigest !== currentBinding.schemaDigest ||
          provenance.dbCursor.specDigest !== currentBinding.specDigest ||
          canonicalJson(provenance.fileCursor.rootIncarnations) !== canonicalJson(fileContext.incarnations) ||
          provenance.dbPath !== dbContext.dbPath || canonicalJson(provenance.roots) !== canonicalJson(fileContext.roots)) {
        throw new Error('Seed belongs to another source/context pairing');
      }
      const bytes = fs.readFileSync(path.join(provenance.stagingRoot, vRef.rel_path));
      if (bytes.length !== vRef.size || sha256Hex(bytes) !== vRef.sha256) throw new Error('Captured seed changed before staging');
      const destination = path.join(canonicalStaging, vRef.rel_path);
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      fs.writeFileSync(destination, bytes, { mode: 0o600, flag: 'wx' });
      return { seedRef: vRef, isNewSeed: true };
    }
    const err = new Error('Caller ObjectRef alone is rejected; verified seed capability required');
    err.code = 'FORGED_SEED_CAPABILITY';
    throw err;
  }

  // Capture trusted seed explicitly covering all 41 tables
  const { seedRef } = captureTrustedSeed({
    db,
    dbContext,
    fileContext,
    source,
    stagingRoot: canonicalStaging,
    accounting
  });
  return { seedRef, isNewSeed: true };
}

function assembleCutCandidateRecord({
  ordinalStr,
  scopeSha,
  basisSha,
  parentVerifiedCut,
  seedRef,
  parentDbThrough,
  currentDbCursor,
  authorityFragmentRef,
  parentFileThrough,
  currentFileCursor,
  fileFragmentRef,
  newObjects
}) {
  const candidateWithoutSha = {
    format: FORMAT_COMPONENT_CUT,
    version: 1,
    algorithm: ALGORITHM_COMPONENT_CUT,
    ordinal: ordinalStr,
    scope_sha256: scopeSha,
    basis_sha256: basisSha,
    parent: parentVerifiedCut ? {
      cut_sha256: parentVerifiedCut.sha256,
      descriptor: parentVerifiedCut.descriptor,
      verification_receipt_sha256: parentVerifiedCut.verification_receipt_sha256
    } : null,
    seed: seedRef,
    authority: {
      after: parentDbThrough,
      through: currentDbCursor,
      fragment: authorityFragmentRef
    },
    files: {
      after: parentFileThrough,
      through: currentFileCursor,
      fragment: fileFragmentRef
    },
    new_objects: newObjects,
    validation_scope: VALIDATION_SCOPE
  };

  const sha256 = computeCutSha256(candidateWithoutSha);
  return deepCloneAndFreeze({
    ...candidateWithoutSha,
    sha256
  });
}

function deriveScopeAndBasis(dbContext, fileContext, seedRef, scope, basis) {
  const terrariumId = extractTerrariumId(fileContext?.registry || dbContext?.registry);
  const derivedScopeSha = sha256Hex(`scope-v1:${dbContext.epoch}:${terrariumId}:${canonicalJson(fileContext.incarnations)}`);
  const derivedBasisSha = sha256Hex(`basis-v1:${seedRef.sha256}:${dbContext.epoch}`);

  if (scope && scope !== derivedScopeSha) {
    const err = new Error('Provided scope does not match derived scope from validated bindings');
    err.code = 'INVALID_CANDIDATE_SCOPE';
    throw err;
  }
  if (basis && basis !== derivedBasisSha) {
    const err = new Error('Provided basis does not match derived basis from validated bindings');
    err.code = 'INVALID_CANDIDATE_BASIS';
    throw err;
  }

  return { scopeSha: derivedScopeSha, basisSha: derivedBasisSha };
}

function stageDescriptorFile({
  canonicalStaging,
  ordinalStr,
  isIdle,
  dbRangeCount,
  fileRangeCount,
  parentDbThrough,
  currentDbCursor,
  parentFileThrough,
  currentFileCursor,
  scopeSha,
  basisSha,
  seedRef,
  parentVerifiedCut,
  authorityFragmentRef,
  fileFragmentRef
}) {
  const descriptorData = {
    format: 'bw-c20-component-descriptor',
    version: 1,
    ordinal: ordinalStr,
    isIdle,
    authorityRangeCount: dbRangeCount,
    fileRangeCount: fileRangeCount,
    authorityAfter: parentDbThrough,
    authorityThrough: currentDbCursor,
    filesAfter: parentFileThrough,
    filesThrough: currentFileCursor,
    timestampMs: Date.now(),
    scope_sha256: scopeSha,
    basis_sha256: basisSha,
    seed_sha256: seedRef.sha256,
    parent_cut_sha256: parentVerifiedCut ? parentVerifiedCut.sha256 : null,
    parent_descriptor_sha256: parentVerifiedCut ? parentVerifiedCut.descriptor.sha256 : null,
    authorityFragment_sha256: authorityFragmentRef ? authorityFragmentRef.sha256 : null,
    fileFragment_sha256: fileFragmentRef ? fileFragmentRef.sha256 : null
  };

  return writeStagedJsonFile(
    canonicalStaging,
    `descriptors/descriptor-${ordinalStr}.json`,
    descriptorData,
    'descriptor'
  );
}

function stageComponentDelta({
  dbContext,
  fileContext,
  source,
  parentVerifiedCut = null,
  ownedStagingRoot,
  verifiedSeed = null,
  scope = null,
  basis = null,
  seedObject = null,
  accounting = null,
  session = null,
  authority = null,
  continuity = null,
  observationCadence = null,
  careReadAdmission = null,
  careReadScope = null
} = {}) {
  if (!source || !source.dbLedger || !source.fileCohort) {
    throw new TypeError('Source must contain dbLedger and fileCohort');
  }

  const dbBinding = validatePilotContext(dbContext, 'db', source.dbLedger);
  const fileBinding = validatePilotContext(fileContext, 'file', source.fileCohort);
  // Care publication/custody must be current before staging can create portable
  // output. A source-ahead, missing, rolled-back or pending care boundary refuses
  // before the staging directory is opened.
  if (fileBinding.careEnabled) {
    require('./pilot-component-authority').assertCareReadAdmission(careReadAdmission, source.fileCohort, 'stage', careReadScope);
    require('./pilot-component-authority').assertCareSettled(source.fileCohort);
    if (!parentVerifiedCut && (!verifiedSeed || !require('./pilot-component-seed').isTrustedSeed(verifiedSeed))) {
      throw Object.assign(new Error('Care root staging requires its genuine enrolled seed'), {
        code: 'CARE_READ_ADMISSION_REFUSED', reason: 'CARE_ROOT_SEED_REQUIRED'
      });
    }
  }
  require('./pilot-component-authority').assertAuthSourceReady(source.fileCohort);
  require('./pilot-component-authority').assertReservedWriterReady(source.fileCohort);
  if (fileBinding.birthEnabled) require('./pilot-file-observation-cadence').assertObservationCadence(observationCadence,
    fileBinding, require('./pilot-component-authority').getCohortObservationPaths(source.fileCohort));
  if (fileBinding.continuityEnabled) {
    require('./pilot-component-bootstrap-continuity').assertContinuityCadence(continuity, fileBinding.roots);
  }
  if (dbContext.terrariumId !== fileContext.terrariumId) throw new Error('Database and file terrarium scopes differ');

  const sourceBinding = Object.freeze({
    dbPath: path.resolve(dbBinding.dbPath),
    roots: Object.freeze({
      N: path.resolve(fileBinding.roots.N),
      T: path.resolve(fileBinding.roots.T),
      R: path.resolve(fileBinding.roots.R)
    }),
    journalRoot: path.resolve(fileBinding.journalRoot),
    journal: path.resolve(fileBinding.journalRoot),
    terrariumId: dbContext.terrariumId,
    tid: dbContext.terrariumId,
    epoch: dbContext.epoch,
    source,
    dbLedger: source.dbLedger,
    fileCohort: source.fileCohort
  });

  let effectiveSession = session;
  let effectiveAuthority = authority;
  let effectiveEnrollment = null;
  let isAuthenticatedContinuation = false;
  const authenticatedSource = require('./pilot-component-bootstrap').getAuthenticatedSourceBinding(source);
  if (authenticatedSource && !parentVerifiedCut) {
    throw new Error('Authenticated source continuation cannot omit its current parent');
  }

  if (parentVerifiedCut) {
    const { isVerifiedCut, getVerifiedCutProvenance } = require('./pilot-component-verify');
    if (!isVerifiedCut(parentVerifiedCut)) {
      const err = new Error('parentVerifiedCut is not an authoritative verified cut capability');
      err.code = 'FORGED_PARENT_PROVENANCE';
      throw err;
    }
    const parentProv = getVerifiedCutProvenance(parentVerifiedCut);
    const isColdParent = Boolean(parentProv && (parentProv.isColdBootstrap === true || parentProv.isAuthenticatedContinuation === true));

    if (isColdParent) {
      isAuthenticatedContinuation = true;
      const binding = require('./pilot-component-verify').getAuthenticatedCutBinding(parentVerifiedCut);
      effectiveSession = session || binding.session;
      effectiveAuthority = authority || binding.authority;
      effectiveEnrollment = binding.enrollment;

      if (!effectiveSession || !effectiveAuthority) {
        const err = new Error('Authenticated session and authority are required when staging from cold parent cut');
        err.code = 'MISSING_SESSION_FENCE';
        throw err;
      }
      const { assertCurrentComponentSession } = require('./pilot-component-authority');
      assertCurrentComponentSession({ authority: effectiveAuthority, session: effectiveSession, source });
      if (parentVerifiedCut.sha256 !== effectiveAuthority.readHead()?.cutSha256) {
        throw new Error('Authenticated continuation requires the current protected head');
      }
    } else if (authenticatedSource) {
      throw new Error('Authenticated source cannot use an unbound legacy parent');
    } else if (session && authority) {
      effectiveSession = session;
      effectiveAuthority = authority;
      const { assertCurrentComponentSession } = require('./pilot-component-authority');
      assertCurrentComponentSession({ authority, session, source });
    }
  } else if (session && authority) {
    effectiveSession = session;
    effectiveAuthority = authority;
    const { assertCurrentComponentSession } = require('./pilot-component-authority');
    assertCurrentComponentSession({ authority, session, source });
  }

  const authToCheck = effectiveAuthority || authority || (source?.fileCohort ? require('./pilot-component-bootstrap').getAuthenticatedBindingForCohort(source.fileCohort)?.authority : null);
  if (authToCheck) {
    require('./pilot-component-authority').validateBirthCustody(authToCheck);
    require('./pilot-component-authority').validateReservationCustody(authToCheck);
  }

  const canonicalStaging = assertStagingDirectorySecure(ownedStagingRoot);
  assertSourceDisjoint(canonicalStaging, dbContext, fileContext);

  const { seedRef, isNewSeed } = resolveSeedForCut({
    parentVerifiedCut,
    verifiedSeed,
    seedObject,
    db: dbBinding.db,
    dbContext,
    fileContext,
    source,
    canonicalStaging,
    accounting
  });

  let currentDbCursor;
  let parentDbThrough;
  let parentFileThrough;
  let dbRange;
  const currentFileCursor = source.fileCohort.cursor();
  if (fileBinding.careEnabled) {
    if (dbBinding.db.inTransaction) {
      throw Object.assign(new Error('Stage source snapshot requires an idle source database'), {
        code: 'SOURCE_TRANSACTION_ACTIVE'
      });
    }
    dbBinding.db.exec('BEGIN DEFERRED');
    try {
      currentDbCursor = source.dbLedger.cursor();
      ({ parentDbThrough, parentFileThrough } = determineParentCursors(
        parentVerifiedCut, dbContext, fileContext, currentDbCursor
      ));
      dbRange = source.dbLedger.readRange({ after: parentDbThrough, through: currentDbCursor });
    } finally {
      if (dbBinding.db.inTransaction) dbBinding.db.exec('ROLLBACK');
    }
  } else {
    currentDbCursor = source.dbLedger.cursor();
    ({ parentDbThrough, parentFileThrough } = determineParentCursors(
      parentVerifiedCut, dbContext, fileContext, currentDbCursor
    ));
    dbRange = source.dbLedger.readRange({ after: parentDbThrough, through: currentDbCursor });
  }
  const fileRange = source.fileCohort.readRange({ after: parentFileThrough, through: currentFileCursor });

  const ordinalBigInt = parentVerifiedCut ? BigInt(parentVerifiedCut.ordinal) + 1n : 1n;
  const ordinalStr = ordinalBigInt.toString(10);
  const newObjects = [];

  if (isNewSeed) {
    newObjects.push(seedRef);
  }

  const authorityFragmentRef = validateAndStageDbFragment(dbRange, canonicalStaging, ordinalStr);
  if (authorityFragmentRef) newObjects.push(authorityFragmentRef);

  const fileFragmentRef = validateAndStageFileFragment(fileRange, canonicalStaging, ordinalStr);
  if (fileFragmentRef) newObjects.push(fileFragmentRef);

  const isIdle = dbRange.length === 0 && fileRange.length === 0;
  const { scopeSha, basisSha } = deriveScopeAndBasis(dbContext, fileContext, seedRef, scope, basis);

  const descriptorRef = stageDescriptorFile({
    canonicalStaging,
    ordinalStr,
    isIdle,
    dbRangeCount: dbRange.length,
    fileRangeCount: fileRange.length,
    parentDbThrough,
    currentDbCursor,
    parentFileThrough,
    currentFileCursor,
    scopeSha,
    basisSha,
    seedRef,
    parentVerifiedCut,
    authorityFragmentRef,
    fileFragmentRef
  });
  newObjects.push(descriptorRef);

  if (accounting && typeof accounting === 'object') {
    accounting.stagedObjectsCount = newObjects.length;
    accounting.isIdle = isIdle;
  }

  const candidate = assembleCutCandidateRecord({
    ordinalStr,
    scopeSha,
    basisSha,
    parentVerifiedCut,
    seedRef,
    parentDbThrough,
    currentDbCursor,
    authorityFragmentRef,
    parentFileThrough,
    currentFileCursor,
    fileFragmentRef,
    newObjects
  });
  STAGED_SOURCE_SEEDS.set(candidate, Object.freeze({
    seedRef,
    session: effectiveSession,
    authority: effectiveAuthority,
    enrollment: effectiveEnrollment,
    source,
    sourceBinding,
    isAuthenticatedContinuation
  }));
  return candidate;
}

function hasCapturedStageOrigin(candidate) {
  return Boolean(candidate && STAGED_SOURCE_SEEDS.has(candidate));
}

function getStagedProvenance(candidate) {
  if (!candidate || !STAGED_SOURCE_SEEDS.has(candidate)) return null;
  return STAGED_SOURCE_SEEDS.get(candidate);
}

module.exports = {
  stageComponentDelta,
  assertStagingDirectorySecure,
  writeStagedJsonFile,
  hasCapturedStageOrigin,
  getStagedProvenance
};
