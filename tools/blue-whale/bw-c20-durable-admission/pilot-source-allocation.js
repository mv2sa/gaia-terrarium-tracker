'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { privateDirectory, assertStrictAncestors } = require('./pilot-file-security');
const { getSeedProvenance } = require('./pilot-component-seed');

function assertSafeAllocationPath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') {
    throw new TypeError('Path must be a non-empty string');
  }
  const resolved = path.resolve(targetPath);
  assertStrictAncestors(resolved);
  return resolved;
}

function assertDisjointPaths(pathA, pathB, labelA = 'pathA', labelB = 'pathB') {
  const normA = path.resolve(pathA);
  const normB = path.resolve(pathB);
  if (normA === normB || normA.startsWith(normB + path.sep) || normB.startsWith(normA + path.sep)) {
    const err = new Error(`Disjoint storage paths violation: ${labelA} (${normA}) overlaps with ${labelB} (${normB})`);
    err.code = 'DISJOINT_PATH_VIOLATION';
    throw err;
  }
}

function checkRegularPrivateFile(filePath, expectedNlink = 1) {
  const resolved = assertSafeAllocationPath(filePath);
  let stat;
  try {
    stat = fs.lstatSync(resolved, { bigint: true });
  } catch (err) {
    if (err.code === 'ENOENT') {
      const e = new Error(`Required file does not exist: ${resolved}`);
      e.code = 'ENOENT';
      throw e;
    }
    throw err;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    const err = new Error(`Path must be a regular file, not a symlink: ${resolved}`);
    err.code = 'INSECURE_STORAGE_PATH';
    throw err;
  }
  if (typeof process.getuid === 'function' && stat.uid !== BigInt(process.getuid())) {
    const err = new Error(`File owner mismatch: ${resolved}`);
    err.code = 'INSECURE_STORAGE_OWNER';
    throw err;
  }
  if ((stat.mode & 0o777n) !== 0o600n) {
    const err = new Error(`File mode must be 0600: ${resolved}`);
    err.code = 'INSECURE_STORAGE_MODE';
    throw err;
  }
  if (expectedNlink !== null && stat.nlink !== BigInt(expectedNlink)) {
    const err = new Error(`File nlink mismatch for ${resolved}: expected ${expectedNlink}, found ${stat.nlink}`);
    err.code = 'NLINK_MISMATCH';
    throw err;
  }
  return stat;
}

function checkDirectoryIdentity(dirPath) {
  const resolved = assertSafeAllocationPath(dirPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved, { bigint: true });
  } catch (err) {
    if (err.code === 'ENOENT') {
      const e = new Error(`Required directory does not exist: ${resolved}`);
      e.code = 'ENOENT';
      throw e;
    }
    throw err;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    const err = new Error(`Path must be a regular directory, not a symlink: ${resolved}`);
    err.code = 'INSECURE_STORAGE_PATH';
    throw err;
  }
  if (typeof process.getuid === 'function' && stat.uid !== BigInt(process.getuid())) {
    const err = new Error(`Directory owner mismatch: ${resolved}`);
    err.code = 'INSECURE_STORAGE_OWNER';
    throw err;
  }
  if ((stat.mode & 0o777n) !== 0o700n) {
    const err = new Error(`Directory mode must be 0700: ${resolved}`);
    err.code = 'INSECURE_STORAGE_MODE';
    throw err;
  }
  return stat;
}

function retainAllocationHardlink(sourcePath, linkPath, allocDirDev) {
  const statBefore = checkRegularPrivateFile(sourcePath, 1);

  if (statBefore.dev !== allocDirDev) {
    const err = new Error(
      `Cross-device fixture roots unsupported: file on dev ${statBefore.dev}, authority allocations on dev ${allocDirDev}`
    );
    err.code = 'CROSS_DEVICE_ALLOCATION_UNSUPPORTED';
    throw err;
  }

  if (fs.existsSync(linkPath)) {
    const err = new Error(`Allocation link already exists: ${linkPath}`);
    err.code = 'ALLOCATION_EXISTS';
    throw err;
  }

  try {
    fs.linkSync(sourcePath, linkPath);
  } catch (err) {
    if (err.code === 'EXDEV') {
      const e = new Error('Cross-device fixture roots unsupported: fs.linkSync failed with EXDEV');
      e.code = 'CROSS_DEVICE_ALLOCATION_UNSUPPORTED';
      throw e;
    }
    throw err;
  }

  const statSourceAfter = checkRegularPrivateFile(sourcePath, 2);
  const statLinkAfter = checkRegularPrivateFile(linkPath, 2);

  if (statSourceAfter.ino !== statLinkAfter.ino || statSourceAfter.dev !== statLinkAfter.dev ||
      statSourceAfter.ino !== statBefore.ino || statSourceAfter.dev !== statBefore.dev) {
    const err = new Error(`Allocation link inode mismatch for ${sourcePath}`);
    err.code = 'ALLOCATION_LINK_CORRUPT';
    throw err;
  }
  const directory = fs.openSync(path.dirname(linkPath), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }

  return {
    sourcePath,
    linkPath,
    dev: String(statSourceAfter.dev),
    ino: String(statSourceAfter.ino),
    expectedNlink: 2
  };
}

function createSourceAllocationRecord({
  authorityRoot,
  dbContext,
  fileContext,
  seedRef
}) {
  if (!authorityRoot || typeof authorityRoot !== 'string') {
    throw new TypeError('authorityRoot is required');
  }
  if (!dbContext || typeof dbContext !== 'object') {
    throw new TypeError('dbContext is required');
  }
  if (!fileContext || typeof fileContext !== 'object') {
    throw new TypeError('fileContext is required');
  }

  const terrariumId = dbContext.terrariumId;
  const canonicalDbPath = assertSafeAllocationPath(dbContext.dbPath);

  // Disjoint validation: authority root must not nest in source/journal roots or vice-versa
  assertDisjointPaths(authorityRoot, path.dirname(canonicalDbPath), 'authorityRoot', 'dbDirectory');
  assertDisjointPaths(authorityRoot, fileContext.journalRoot, 'authorityRoot', 'journalRoot');
  for (const [rName, rPath] of Object.entries(fileContext.roots)) {
    assertDisjointPaths(authorityRoot, rPath, 'authorityRoot', `root_${rName}`);
  }

  const allocationsDir = path.join(authorityRoot, 'allocations');
  privateDirectory(allocationsDir, true);
  const statAllocDir = checkDirectoryIdentity(allocationsDir);

  // 1. Retain DB allocation hardlink
  const dbLinkPath = path.join(allocationsDir, `${terrariumId}-db.allocation`);
  const dbAlloc = retainAllocationHardlink(canonicalDbPath, dbLinkPath, statAllocDir.dev);

  // 2. Retain Journal sentinel allocation hardlink
  const journalSentinelPath = path.join(fileContext.journalRoot, 'binding.json');
  const journalLinkPath = path.join(allocationsDir, `${terrariumId}-journal.allocation`);
  const journalSentinelAlloc = retainAllocationHardlink(journalSentinelPath, journalLinkPath, statAllocDir.dev);
  const statJournalDir = checkDirectoryIdentity(fileContext.journalRoot);

  // 3. Retain Roots N, T, R sentinel allocation hardlinks
  const rootAllocations = {};
  for (const rootKey of ['N', 'T', 'R']) {
    const rootPath = fileContext.roots[rootKey];
    const statRootDir = checkDirectoryIdentity(rootPath);
    const sentinelPath = path.join(rootPath, '.bw-research-incarnation');
    const sentinelLinkPath = path.join(allocationsDir, `${terrariumId}-root-${rootKey}.allocation`);
    const sentinelAlloc = retainAllocationHardlink(sentinelPath, sentinelLinkPath, statAllocDir.dev);

    rootAllocations[rootKey] = {
      path: rootPath,
      dev: String(statRootDir.dev),
      ino: String(statRootDir.ino),
      sentinel: sentinelAlloc
    };
  }

  // 4. Retain observation append files allocation hardlinks from seed projections
  const observationAllocations = [];
  const careAllocations = [];
  const seedProv = seedRef ? getSeedProvenance(seedRef) : null;
  if (seedProv && Array.isArray(seedProv.projections)) {
    for (const proj of seedProv.projections) {
      if (proj.category === 'observations' && proj.root === 'N') {
        const obsPath = path.join(fileContext.roots.N, proj.path);
        if (fs.existsSync(obsPath)) {
          const pathHash = crypto.createHash('sha256').update(proj.path).digest('hex');
          const obsLinkPath = path.join(allocationsDir, `${terrariumId}-obs-${pathHash}.allocation`);
          const obsAlloc = retainAllocationHardlink(obsPath, obsLinkPath, statAllocDir.dev);
          const statObs = fs.lstatSync(obsPath, { bigint: true });

          observationAllocations.push({
            ...obsAlloc,
            relPath: proj.path,
            initialSize: String(statObs.size)
          });
        }
      }
      // Each enrolled native care ledger is a source/retained pair exactly like an
      // append observation file. It is retained ONLY for a care-enabled enrollment
      // so v1-v6 allocation records keep their exact byte shape.
      if (proj.category === 'care' && proj.root === 'N' && fileContext.careEnabled === true) {
        const carePath = path.join(fileContext.roots.N, proj.path);
        if (fs.existsSync(carePath)) {
          const pathHash = crypto.createHash('sha256').update(proj.path).digest('hex');
          const careLinkPath = path.join(allocationsDir, `${terrariumId}-care-${pathHash}.allocation`);
          const careAlloc = retainAllocationHardlink(carePath, careLinkPath, statAllocDir.dev);
          // F3: the enrolled size comes from the signed seed projection, never a
          // live lstat; the authority enrollment then requires the live source to
          // be byte-identical to the seed under the real baseline lock.
          careAllocations.push({
            ...careAlloc,
            relPath: proj.path,
            initialSize: String(Buffer.from(proj.bytes, 'base64').length)
          });
        }
      }
    }
  }

  const record = {
    format: 'bw-c20-source-allocation-record',
    version: 1,
    terrariumId,
    epoch: dbContext.epoch,
    db: dbAlloc,
    journal: {
      path: fileContext.journalRoot,
      dev: String(statJournalDir.dev),
      ino: String(statJournalDir.ino),
      sentinel: journalSentinelAlloc
    },
    roots: rootAllocations,
    observations: observationAllocations,
    enrolledAtMs: Date.now()
  };
  if (fileContext.lengthEnabled === true) record.lengthEnabled = true;
  if (fileContext.careEnabled === true) record.care = careAllocations;
  if (fileContext.weightPreferenceEnabled === true) record.weightPreferenceEnabled = true;
  if (fileContext.lengthEnabled === true) {
    const requiredPaths = ['weights', 'lengths'].map(name => `${terrariumId}/care/resident-${name}.jsonl`);
    if (!requiredPaths.every(relative => careAllocations.some(item => item.relPath === relative && BigInt(item.initialSize) > 0n))) {
      throw Object.assign(new Error('V8 requires nonempty native weight and length allocations'), {
        code: 'SOURCE_CONTRACT_MISMATCH'
      });
    }
  }
  return record;
}

function validateAllocationPair(alloc, label) {
  const statLink = checkRegularPrivateFile(alloc.linkPath, null);
  const statSource = checkRegularPrivateFile(alloc.sourcePath, null);

  if (String(statSource.ino) !== alloc.ino || String(statSource.dev) !== alloc.dev) {
    const err = new Error(`${label} file replaced or cloned: expected inode ${alloc.ino}, found ${statSource.ino}`);
    err.code = 'ALLOCATION_VALIDATION_FAILED';
    err.reason = label.toLowerCase().includes('sentinel')
      ? 'CLONED_SENTINEL_DETECTED'
      : (label.toLowerCase().includes('observation') ? 'OBSERVATION_FILE_REPLACED' : 'CLONED_SOURCE_DETECTED');
    throw err;
  }

  if (String(statLink.ino) !== alloc.ino || String(statLink.dev) !== alloc.dev) {
    const err = new Error(`Retained ${label} allocation link inode mismatch: expected ${alloc.ino}, found ${statLink.ino}`);
    err.code = 'ALLOCATION_VALIDATION_FAILED';
    err.reason = 'LINK_INODE_MISMATCH';
    throw err;
  }

  if (statSource.ino !== statLink.ino || statSource.dev !== statLink.dev) {
    const err = new Error(`${label} source and retained link do not reference the same inode`);
    err.code = 'ALLOCATION_VALIDATION_FAILED';
    err.reason = 'INODE_MISMATCH';
    throw err;
  }

  if (statSource.nlink !== 2n || statLink.nlink !== 2n) {
    const err = new Error(
      `${label} allocation nlink mismatch: source has ${statSource.nlink}, link has ${statLink.nlink}; expected exact 2`
    );
    err.code = 'ALLOCATION_VALIDATION_FAILED';
    err.reason = 'NLINK_MISMATCH';
    throw err;
  }

  return { statSource, statLink };
}

function assertLegacyAllocationRecord(allocationRecord) {
  if (allocationRecord?.format !== 'bw-c20-source-allocation-record' || allocationRecord?.version !== 1) {
    throw Object.assign(new Error('Raw allocation admission requires schema v1; v2 requires private authenticated custody'), {
      code: 'INVALID_ALLOCATION_RECORD', reason: 'RAW_VERSION_UNSUPPORTED'
    });
  }
}

function validateSourceAllocationRecord({ allocationRecord }) {
  assertLegacyAllocationRecord(allocationRecord);
  return validateOrdinarySourceAllocationMembers({ allocationRecord });
}

// Physical ordinary-member proofs alone never authenticate preference custody.
function validateOrdinarySourceAllocationMembers({ allocationRecord }) {
  if (!allocationRecord || typeof allocationRecord !== 'object') {
    const err = new Error('Allocation record is required');
    err.code = 'INVALID_ALLOCATION_RECORD';
    throw err;
  }

  const { db, journal, roots, observations, terrariumId } = allocationRecord;
  if (!db || !journal || !roots) {
    const err = new Error('Incomplete allocation record');
    err.code = 'INVALID_ALLOCATION_RECORD';
    throw err;
  }

  // 1. Verify DB allocation pair (metadata-only, never opened via SQLite or raw reading)
  validateAllocationPair(db, 'Database');

  // 2. Verify Journal sentinel allocation pair and directory identity
  const statJournalDir = checkDirectoryIdentity(journal.path);
  if (String(statJournalDir.ino) !== journal.ino || String(statJournalDir.dev) !== journal.dev) {
    const err = new Error(`Journal directory replaced or cloned: expected inode ${journal.ino}, found ${statJournalDir.ino}`);
    err.code = 'ALLOCATION_VALIDATION_FAILED';
    err.reason = 'CLONED_DIRECTORY_DETECTED';
    throw err;
  }
  validateAllocationPair(journal.sentinel, 'Journal sentinel');

  // 3. Verify Roots N, T, R sentinel allocation pairs and directory identities
  for (const rootKey of ['N', 'T', 'R']) {
    const rootSpec = roots[rootKey];
    if (!rootSpec) {
      const err = new Error(`Missing root spec for ${rootKey}`);
      err.code = 'ALLOCATION_VALIDATION_FAILED';
      throw err;
    }
    const statRootDir = checkDirectoryIdentity(rootSpec.path);
    if (String(statRootDir.ino) !== rootSpec.ino || String(statRootDir.dev) !== rootSpec.dev) {
      const err = new Error(`Root ${rootKey} directory replaced or cloned: expected inode ${rootSpec.ino}, found ${statRootDir.ino}`);
      err.code = 'ALLOCATION_VALIDATION_FAILED';
      err.reason = 'CLONED_DIRECTORY_DETECTED';
      throw err;
    }
    validateAllocationPair(rootSpec.sentinel, `Root ${rootKey} sentinel`);
  }

  // 4. Verify observation append files allocation pairs
  if (Array.isArray(observations)) {
    for (const obs of observations) {
      const { statSource } = validateAllocationPair(obs, `Observation (${obs.relPath})`);
      if (statSource.size < BigInt(obs.initialSize)) {
        const err = new Error(`Observation append file truncated: expected >= ${obs.initialSize}, found ${statSource.size}`);
        err.code = 'ALLOCATION_VALIDATION_FAILED';
        err.reason = 'OBSERVATION_FILE_TRUNCATED';
        throw err;
      }
    }
  }

  // 5. Verify care append files allocation pairs (present only for care v7)
  if (allocationRecord.lengthEnabled === true && !Array.isArray(allocationRecord.care)) {
    throw Object.assign(new Error('V8 allocation is missing its native care ledger pairs'), {
      code: 'ALLOCATION_VALIDATION_FAILED', reason: 'CARE_ALLOCATION_MISSING'
    });
  }
  if (Array.isArray(allocationRecord.care)) {
    const seen = new Set();
    for (const care of allocationRecord.care) {
      if (!care.relPath || seen.has(care.relPath) ||
          !/^[a-zA-Z0-9_-]+\/care\/resident-(?:weights|lengths)\.jsonl$/.test(care.relPath)) {
        throw Object.assign(new Error('Invalid or duplicate native care allocation path'), {
          code: 'ALLOCATION_VALIDATION_FAILED', reason: 'CARE_PATH_INVALID'
        });
      }
      seen.add(care.relPath);
      const { statSource } = validateAllocationPair(care, `Care (${care.relPath})`);
      if (statSource.size < BigInt(care.initialSize)) {
        const err = new Error(`Care append file truncated: expected >= ${care.initialSize}, found ${statSource.size}`);
        err.code = 'ALLOCATION_VALIDATION_FAILED';
        err.reason = 'CARE_FILE_TRUNCATED';
        throw err;
      }
    }
    if (allocationRecord.lengthEnabled === true &&
        !['weights', 'lengths'].every(name => seen.has(`${terrariumId}/care/resident-${name}.jsonl`))) {
      throw Object.assign(new Error('V8 enrollment is missing a native care ledger allocation'), {
        code: 'ALLOCATION_VALIDATION_FAILED', reason: 'CARE_ALLOCATION_MISSING'
      });
    }
    if (allocationRecord.version === 3 && allocationRecord.weightPreferenceEnabled === true) {
      if (!seen.has(`${terrariumId}/care/resident-weights.jsonl`)) {
        throw Object.assign(new Error('V11 enrollment is missing a native weight ledger allocation'), {
          code: 'ALLOCATION_VALIDATION_FAILED', reason: 'CARE_ALLOCATION_MISSING'
        });
      }
      if (seen.has(`${terrariumId}/care/resident-lengths.jsonl`) || allocationRecord.lengthEnabled || allocationRecord.lengthPreferenceEnabled) {
        throw Object.assign(new Error('V11 allocation must not contain length allocations'), {
          code: 'ALLOCATION_VALIDATION_FAILED', reason: 'CARE_ALLOCATION_UNEXPECTED'
        });
      }
    }
  }

  return Object.freeze({
    terrariumId,
    dbPath: db.sourcePath,
    linkPath: db.linkPath,
    validatedAtMs: Date.now()
  });
}

function assertAuthenticatedAllocationFile({ allocationRecord, filePath }) {
  assertLegacyAllocationRecord(allocationRecord);
  return assertOrdinaryAllocationFile({ allocationRecord, filePath });
}

function assertOrdinaryAllocationFile({ allocationRecord, filePath }) {
  if (!allocationRecord || typeof allocationRecord !== 'object') {
    const err = new Error('Allocation record required for allocation file assertion');
    err.code = 'INVALID_ALLOCATION_RECORD';
    throw err;
  }
  if (!filePath || typeof filePath !== 'string') {
    throw new TypeError('filePath string required');
  }

  const resolved = path.resolve(filePath);

  // Search in db
  if (path.resolve(allocationRecord.db.sourcePath) === resolved) {
    validateAllocationPair(allocationRecord.db, 'Database');
    return Object.freeze({
      authenticated: true,
      role: 'db',
      filePath: resolved,
      linkPath: allocationRecord.db.linkPath
    });
  }

  // Search in journal sentinel
  if (path.resolve(allocationRecord.journal.sentinel.sourcePath) === resolved) {
    validateAllocationPair(allocationRecord.journal.sentinel, 'Journal sentinel');
    return Object.freeze({
      authenticated: true,
      role: 'journal_sentinel',
      filePath: resolved,
      linkPath: allocationRecord.journal.sentinel.linkPath
    });
  }

  // Search in roots sentinels
  for (const [rKey, rSpec] of Object.entries(allocationRecord.roots)) {
    if (path.resolve(rSpec.sentinel.sourcePath) === resolved) {
      validateAllocationPair(rSpec.sentinel, `Root ${rKey} sentinel`);
      return Object.freeze({
        authenticated: true,
        role: `root_${rKey}_sentinel`,
        filePath: resolved,
        linkPath: rSpec.sentinel.linkPath
      });
    }
  }

  // Search in observations
  if (Array.isArray(allocationRecord.observations)) {
    for (const obs of allocationRecord.observations) {
      if (path.resolve(obs.sourcePath) === resolved) {
        validateAllocationPair(obs, `Observation (${obs.relPath})`);
        return Object.freeze({
          authenticated: true,
          role: 'observation',
          filePath: resolved,
          linkPath: obs.linkPath
        });
      }
    }
  }

  // Search in care append files
  if (Array.isArray(allocationRecord.care)) {
    for (const care of allocationRecord.care) {
      if (path.resolve(care.sourcePath) === resolved) {
        validateAllocationPair(care, `Care (${care.relPath})`);
        return Object.freeze({
          authenticated: true,
          role: 'care',
          filePath: resolved,
          linkPath: care.linkPath
        });
      }
    }
  }

  // Search in weight preference genesis if v3
  if (allocationRecord.version === 3 && allocationRecord.weightPreferenceGenesis) {
    const genesisAlloc = allocationRecord.weightPreferenceGenesis.allocation;
    if (path.resolve(genesisAlloc.sourcePath) === resolved || path.resolve(genesisAlloc.retainedPath) === resolved) {
      validateAllocationPair(genesisAlloc, 'Weight preference genesis');
      return Object.freeze({
        authenticated: true,
        role: 'weight_preference',
        filePath: resolved,
        linkPath: genesisAlloc.retainedPath
      });
    }
  }

  const err = new Error(`File is not an enrolled authenticated allocation file: ${resolved}`);
  err.code = 'UNENROLLED_ALLOCATION_FILE';
  throw err;
}

module.exports = {
  createSourceAllocationRecord,
  validateSourceAllocationRecord,
  assertAuthenticatedAllocationFile,
  validateOrdinarySourceAllocationMembers,
  assertOrdinaryAllocationFile,
  checkRegularPrivateFile,
  checkDirectoryIdentity,
  assertDisjointPaths,
  retainAllocationHardlink
};
