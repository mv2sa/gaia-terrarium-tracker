'use strict';

const fs = require('fs');
const path = require('path');
const { captureSeedFiles } = require('./pilot-component-seed-files');
const { validateEnrolledPilotCohort } = require('./pilot-file-cohort');
const { canonicalJson } = require('./db-projection');
const { sha256Hex } = require('./pilot-component-cut');
const { readPrivateFile, privateFile } = require('./pilot-file-security');

function readSealedSource(file, authority, enrollmentOrState, allocationRecord, category, preferencePreparation = null) {
  if (category === 'care_preference') {
    return require('./pilot-component-authority').readLengthPreferenceEvidence({
      authority, enrollmentOrState, filePath: file, preparationHandle: preferencePreparation
    });
  }
  if (category === 'care_weight_unit_preference') {
    return require('./pilot-component-authority').readWeightPreferenceEvidence({
      authority, enrollmentOrState, filePath: file, preparationHandle: preferencePreparation
    });
  }
  const before = fs.lstatSync(file);
  if (before.nlink === 2) {
    if ((allocationRecord?.version === 2 || allocationRecord?.version === 3) && preferencePreparation) {
      const allocations = require('./pilot-source-allocation');
      allocations.validateOrdinarySourceAllocationMembers({ allocationRecord });
      allocations.assertOrdinaryAllocationFile({ allocationRecord, filePath: file });
    } else if (allocationRecord?.version === 2 || allocationRecord?.version === 3) {
      require('./pilot-component-authority').assertAuthenticatedAllocationFile({ authority, enrollmentOrState, filePath: file });
    } else if (allocationRecord) require('./pilot-source-allocation').assertAuthenticatedAllocationFile({ allocationRecord, filePath: file });
    else require('./pilot-component-authority').assertAuthenticatedAllocationFile({ authority, enrollmentOrState, filePath: file });
  } else if (before.nlink !== 1) throw new Error('Unqualified sealed source link count');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 ||
        stat.size > 50 * 1024 * 1024 || stat.ino !== before.ino || stat.dev !== before.dev) {
      throw new Error('Unsafe or changed sealed source allocation');
    }
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd);
    if (bytes.length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw new Error('Source changed during sealed-state capture');
    }
    return bytes;
  } finally { fs.closeSync(fd); }
}

function captureSealedFileState({
  fileCohort, authority, enrollmentOrState, allocationRecord,
  careReadAdmission = null, sourceLedger = null, preferencePreparation = null
}) {
  const binding = validateEnrolledPilotCohort(fileCohort);
  const inventory = captureSeedFiles(binding, {
    careReadAdmission, sourceCohort: fileCohort, sourceLedger
  });
  let bytes = 0;
  const state = inventory.map(entry => {
    const sourcePath = path.join(binding.roots[entry.root], entry.path);
    const captured = readSealedSource(sourcePath, authority, enrollmentOrState, allocationRecord, entry.category, preferencePreparation);
    const raw = Buffer.isBuffer(captured) ? captured : captured.bytes;
    bytes += raw.length;
    if (bytes > 512 * 1024 * 1024 || inventory.length > 5000) throw new Error('Sealed file proof exceeds unchanged payload quota');
    const checkpointPath = path.join(binding.journalRoot, 'state', `${entry.root}_${Buffer.from(entry.path).toString('hex')}.json`);
    const checkpoint = ['care_preference', 'care_weight_unit_preference'].includes(entry.category)
      ? captured.checkpointSha256
      : ['observations', 'continuity'].includes(entry.category) && privateFile(checkpointPath, true)
        ? sha256Hex(readPrivateFile(checkpointPath)) : null;
    return Object.freeze({ root: entry.root, path: entry.path, category: entry.category,
      rawSize: raw.length, rawSha256: sha256Hex(raw), checkpointSha256: checkpoint });
  });
  return Object.freeze(state);
}

function assertSealedFileState({
  fileCohort, authority, enrollmentOrState, expected,
  careReadAdmission = null, sourceLedger = null
}) {
  const actual = Array.isArray(expected)
    ? captureSealedFileState({ fileCohort, authority, enrollmentOrState, careReadAdmission, sourceLedger })
    : null;
  if (actual && canonicalJson(actual) === canonicalJson(expected)) return true;
  if (careReadAdmission && actual) {
    const expectedByPath = new Map(expected.map(item => [`${item.root}/${item.path}`, item]));
    for (const current of actual) {
      const prior = expectedByPath.get(`${current.root}/${current.path}`);
      if (!prior) continue;
      if (current.category === 'care' && current.rawSize !== prior.rawSize) {
        throw Object.assign(new Error('Care source size differs from its latest sealed cut'), {
          code: 'CARE_AUTHORITY_REFUSED', reason: 'HISTORY_SOURCE_SIZE_MISMATCH'
        });
      }
      if (current.category === 'care' && current.rawSha256 !== prior.rawSha256) {
        throw Object.assign(new Error('Care source hash differs from its latest sealed cut'), {
          code: 'CARE_AUTHORITY_REFUSED', reason: 'HISTORY_SOURCE_HASH_MISMATCH'
        });
      }
      if (current.category === 'care' && current.checkpointSha256 !== prior.checkpointSha256) {
        throw Object.assign(new Error('Care checkpoint differs from its latest sealed cut'), {
          code: 'CARE_AUTHORITY_REFUSED', reason: 'HISTORY_CHECKPOINT_MISMATCH'
        });
      }
    }
    throw Object.assign(new Error('Care sealed file inventory differs from its latest handoff'), {
      code: 'CARE_AUTHORITY_REFUSED', reason: 'SEALED_FILE_STATE_MISMATCH'
    });
  }
  if (!actual || canonicalJson(actual) !== canonicalJson(expected)) {
    throw Object.assign(new Error('Raw source bytes or private checkpoint differ from signed component handoff'), {
      code: 'SOURCE_UNSEALED'
    });
  }
  return true;
}

function assertInitialObservationLineage({ fileCohort, initial, current, publications, birthInventory = null }) {
  if (!Array.isArray(initial) || !Array.isArray(current)) throw new Error('Signed original file-state lineage is missing');
  const currentByPath = new Map(current.filter(file => file.category === 'observations').map(file => [file.path, file]));
  const binding = validateEnrolledPilotCohort(fileCohort);
  for (const file of initial.filter(entry => entry.category === 'observations')) {
    const now = currentByPath.get(file.path);
    if (!now) throw new Error('Original observation allocation is absent from current handoff');
    const changes = publications.filter(pub => pub.root === file.root && pub.path === file.path);
    if (!changes.length) {
      if (now.rawSize !== file.rawSize || now.rawSha256 !== file.rawSha256) throw new Error('Unwitnessed observation change since trusted enrollment');
    } else {
      const first = changes[0];
      if (first.sourceRange.from !== String(file.rawSize)) throw new Error('Observation history does not start at the enrolled raw boundary');
      const fd = fs.openSync(path.join(binding.roots.N, file.path), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const bytes = Buffer.alloc(file.rawSize);
        let read = 0;
        while (read < bytes.length) {
          const count = fs.readSync(fd, bytes, read, bytes.length - read, read);
          if (!count) throw new Error('Original observation prefix is missing');
          read += count;
        }
        if (sha256Hex(bytes) !== file.rawSha256) throw new Error('Original observation raw prefix changed');
      } finally { fs.closeSync(fd); }
    }
    currentByPath.delete(file.path);
  }

  if (currentByPath.size && birthInventory && Array.isArray(birthInventory.births)) {
    for (const [relPath, now] of [...currentByPath.entries()]) {
      const born = birthInventory.births.find(b => b.relPath === relPath);
      if (!born) continue;
      const fullPath = path.join(binding.roots.N, relPath);
      const statSource = fs.lstatSync(fullPath, { bigint: true });
      if (String(statSource.dev) !== born.dev || String(statSource.ino) !== born.ino || statSource.nlink !== 2n) {
        throw new Error(`Born observation allocation identity changed: ${relPath}`);
      }
      const changes = publications.filter(pub => pub.root === 'N' && pub.path === relPath);
       if (!changes.length) throw new Error(`Born observation first publication is missing: ${relPath}`);
       {
         const first = changes[0];
         if (first.kind !== 'observation_append' || first.root !== 'N' || first.path !== born.relPath ||
             first.digest !== born.firstPublicationDigest || first.sequence !== born.firstPublicationSequence ||
             first.transactionId !== born.transactionId || first.sourceRange.to !== born.bornSize ||
             first.sourceRange.from !== '0' || first.sourceRange.supersedesEof !== null) {
          throw new Error(`Born observation history does not start at 0: ${relPath}`);
        }
         if (!first.birthCommitment || first.birthCommitment.presence !== true || first.birth !== true ||
             first.birthCommitment.commitmentHash !== born.birthCommitmentHash) {
          throw new Error(`Born observation first publication lacks strict birth commitment: ${relPath}`);
        }
      }
      const fd = fs.openSync(fullPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const expectedBytes = Number(born.bornSize);
        const bytes = Buffer.alloc(expectedBytes);
        let read = 0;
        while (read < bytes.length) {
          const count = fs.readSync(fd, bytes, read, bytes.length - read, read);
          if (!count) throw new Error(`Born observation prefix is missing for ${relPath}`);
          read += count;
        }
        if (sha256Hex(bytes) !== born.bornSha256) throw new Error(`Born observation raw prefix changed for ${relPath}`);
      } finally { fs.closeSync(fd); }
      currentByPath.delete(relPath);
    }
  }

  if (currentByPath.size) throw new Error('Unallocated observation files are outside this first component slice');
}

function readReservedCompletionSource(file, allocation) {
  const { checkRegularPrivateFile } = require('./pilot-source-allocation');
  const before = checkRegularPrivateFile(file, 2);
  const retained = checkRegularPrivateFile(allocation.linkPath, 2);
  if (before.dev !== retained.dev || before.ino !== retained.ino || String(before.dev) !== allocation.dev ||
      String(before.ino) !== allocation.ino || String(before.size) !== String(allocation.size)) throw new Error('Reserved completion allocation differs');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const pinned = fs.fstatSync(fd, { bigint: true });
    if (pinned.dev !== before.dev || pinned.ino !== before.ino) throw new Error('Reserved completion source changed before pin');
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd, { bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw new Error('Reserved source changed during readback');
    return bytes;
  } finally { fs.closeSync(fd); }
}

function getGuardedObservationPaths({ authority, enrollmentOrState } = {}, privateAccess) {
  const { assertAuthorityInstance, getPrivateAllocationRecord, validatePreferenceAllocation } = privateAccess;
  const allocations = require('./pilot-source-allocation');
  const inst = assertAuthorityInstance(authority);
  const allocation = getPrivateAllocationRecord(enrollmentOrState, inst.authorityId);
  if (allocation.version === 2) {
    if (typeof validatePreferenceAllocation !== 'function') {
      throw Object.assign(new Error('Private v2 preference resolver is required for guarded observations'), {
        code: 'PREFERENCE_RESOLVER_REQUIRED'
      });
    }
    validatePreferenceAllocation({ authority, enrollmentOrState, allocationRecord: allocation });
    allocations.validateOrdinarySourceAllocationMembers({ allocationRecord: allocation });
  } else allocations.validateSourceAllocationRecord({ allocationRecord: allocation });
  const inventory = require('./pilot-component-authority-birth').validateBirthCustody(inst);
  const paths = [...allocation.observations.map(file => file.relPath), ...inventory.births.map(file => file.relPath)];
  return Object.freeze([...new Set(paths)].sort());
}

function getCohortObservationPaths(cohort, protectedPaths = null) {
  const binding = validateEnrolledPilotCohort(cohort);
  if (protectedPaths) return protectedPaths;
  const directory = path.join(binding.roots.N, binding.terrariumId, 'observations');
  require('./pilot-file-security').privateDirectory(directory);
  return Object.freeze(fs.readdirSync(directory, { withFileTypes: true }).map(entry => {
    if (!entry.isFile() || !/^\d{4}-\d{2}-\d{2}-observations\.jsonl$/.test(entry.name)) {
      if (entry.name === '.locks' && entry.isDirectory()) return null;
      throw new Error('Unknown observation source entry before capture');
    }
    return `${binding.terrariumId}/observations/${entry.name}`;
  }).filter(Boolean).sort());
}

module.exports = {
  captureSealedFileState,
  assertSealedFileState,
  assertInitialObservationLineage,
  readReservedCompletionSource,
  getGuardedObservationPaths,
  getCohortObservationPaths
};
