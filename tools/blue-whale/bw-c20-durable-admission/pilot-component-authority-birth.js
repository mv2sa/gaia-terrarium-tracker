'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseStrict } = require('./core-artifacts');
const { canonicalJson } = require('./db-projection');
const {
  checkRegularPrivateFile,
  checkDirectoryIdentity,
  retainAllocationHardlink
} = require('./pilot-source-allocation');

const PENDING = 'observation-birth-pending';
const INVENTORY = 'observation-birth-inventory-v1';
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function readMeta(db, key) {
  const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
  return row ? parseStrict(Buffer.from(row.value, 'utf8')) : null;
}

function putMeta(db, key, value) {
  db.prepare('INSERT INTO authority_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, canonicalJson(value));
}

function deleteMeta(db, key) {
  db.prepare('DELETE FROM authority_meta WHERE key=?').run(key);
}

function computeBirthCommitmentHash({
  terrariumId,
  relPath,
  enrollmentSha256,
  predecessorHead,
  fileCursorSequence,
  rawFirstAppendHash
}) {
  return hash(Buffer.from(canonicalJson({
    kind: 'observation_birth',
    terrariumId,
    relPath,
    enrollmentSha256: enrollmentSha256 || null,
    predecessorHead: predecessorHead || null,
    fileCursorSequence: String(fileCursorSequence || '0'),
    rawFirstAppendHash
  }), 'utf8'));
}

function initializeBirthCustody(inst) {
  const existing = inst.db.prepare('SELECT value FROM authority_meta WHERE key=?').get(INVENTORY);
  if (existing) {
    throw new Error('Observation birth inventory already initialized');
  }
  const inventory = { format: 'bw-c20-observation-birth-inventory', version: 1, births: [] };
  putMeta(inst.db, INVENTORY, inventory);
  return inventory;
}

function getTrustedInventory(inst) {
  const row = inst.db.prepare('SELECT value FROM authority_meta WHERE key=?').get(INVENTORY);
  if (!row) {
    throw new Error('Protected observation birth inventory is missing');
  }
  const inventory = parseStrict(Buffer.from(row.value, 'utf8'));
  if (!inventory || inventory.format !== 'bw-c20-observation-birth-inventory' || !Array.isArray(inventory.births)) {
    throw new Error('Corrupt observation birth inventory');
  }
  return inventory;
}

function validateCompletedBornAllocations(inst) {
  const row = inst.db.prepare('SELECT value FROM authority_meta WHERE key=?').get(INVENTORY);
  if (!row) {
    const enrollRow = inst.db.prepare('SELECT signed_enrollment_json FROM authority_enrollments LIMIT 1').get();
    if (enrollRow) {
      const payload = require('./core-artifacts').parseStrict(Buffer.from(enrollRow.signed_enrollment_json)).payload;
      const isBirth = Boolean(
        payload.contractVersion === 3 ||
        (Array.isArray(payload.enabledCohorts) && payload.enabledCohorts.includes('observation_birth'))
      );
      if (isBirth) {
        throw new Error('Protected observation birth inventory is missing in v3 authority');
      }
    }
    return { format: 'bw-c20-observation-birth-inventory', version: 1, births: [] };
  }
  const inventory = getTrustedInventory(inst);
  for (const birth of inventory.births) {
    const statSource = checkRegularPrivateFile(birth.sourcePath, 2);
    const statLink = checkRegularPrivateFile(birth.linkPath, 2);
    if (statSource.ino !== statLink.ino || statSource.dev !== statLink.dev ||
        String(statSource.ino) !== birth.ino || String(statSource.dev) !== birth.dev ||
        statSource.nlink !== 2n || statLink.nlink !== 2n) {
      throw new Error(`Born observation allocation pair changed or invalid for ${birth.relPath}`);
    }
    if (statSource.size < BigInt(birth.bornSize)) {
      throw new Error(`Born observation file truncated: expected >= ${birth.bornSize}, found ${statSource.size}`);
    }
  }
  return inventory;
}

function validateBirthCustody(inst, expectedDigest = null) {
  if (readMeta(inst.db, PENDING)) {
    const err = new Error('Protected observation birth operation is pending; positive capture remains blocked');
    err.code = 'PROTECTED_BIRTH_PENDING';
    throw err;
  }
  const inventory = validateCompletedBornAllocations(inst);
  if (expectedDigest && hash(Buffer.from(canonicalJson(inventory))) !== expectedDigest) {
    throw new Error('Observation birth inventory differs from signed head');
  }
  return inventory;
}

function beginBirthCustody(inst, proof) {
  validateBirthCustody(inst);
  if (!proof.absence) {
    throw new Error('Observation birth requires proof of absence before creation');
  }
  const pendingData = {
    format: 'bw-c20-observation-birth-pending',
    version: 1,
    operationId: proof.operationId,
    requestDigest: proof.requestDigest,
    relPath: proof.relPath,
    sourcePath: path.resolve(proof.sourcePath),
    linkPath: null,
    dev: null,
    ino: null,
    terrariumId: proof.terrariumId,
    enrollmentSha256: proof.enrollmentSha256 || null,
    predecessorHead: proof.predecessorHead || null,
    fileCursorSequence: proof.fileCursor?.sequence || '0',
    fileCursorDigest: proof.fileCursor?.digest || null,
    absence: true,
    plannedRawFirstAppendHash: proof.plannedRawFirstAppendHash
  };
  putMeta(inst.db, PENDING, pendingData);
}

function createBornEmptyFileAndAnchor(inst, proof) {
  const pending = readMeta(inst.db, PENDING);
  if (!pending || pending.operationId !== proof.operationId || pending.relPath !== proof.relPath ||
      pending.terrariumId !== proof.terrariumId || pending.sourcePath !== path.resolve(proof.sourcePath) ||
      pending.plannedRawFirstAppendHash !== proof.plannedRawFirstAppendHash) {
    throw new Error('Observation birth creation lacks matching protected pending operation');
  }

  const resolvedSource = pending.sourcePath;
  const obsDir = path.dirname(resolvedSource);
  const statDir = fs.lstatSync(obsDir);
  if (!statDir.isDirectory() || statDir.isSymbolicLink() || statDir.uid !== process.getuid() || (statDir.mode & 0o777) !== 0o700) {
    throw new Error(`Insecure observations directory: ${obsDir}`);
  }
  if (fs.existsSync(resolvedSource)) {
    throw new Error(`Observation birth file already exists: ${resolvedSource}`);
  }

  const fd = fs.openSync(
    resolvedSource,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0),
    0o600
  );
  let statSource;
  try {
    statSource = fs.fstatSync(fd, { bigint: true });
    if (statSource.size !== 0n || statSource.nlink !== 1n ||
        statSource.uid !== BigInt(process.getuid()) || (statSource.mode & 0o777n) !== 0o600n) {
      throw new Error(`Insecure newly created observation file: ${resolvedSource}`);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  const dirFd = fs.openSync(obsDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }

  if (typeof proof.fault === 'function') {
    proof.fault('after-create-before-link', { operationId: proof.operationId, relPath: pending.relPath });
    proof.fault('create', { operationId: proof.operationId, relPath: pending.relPath });
  }

  const allocationsDir = path.join(inst.authorityRoot, 'allocations');
  const statAllocDir = checkDirectoryIdentity(allocationsDir);
  const pathHash = crypto.createHash('sha256').update(pending.relPath).digest('hex');
  const linkPath = path.join(allocationsDir, `${pending.terrariumId}-obs-${pathHash}.allocation`);
  if (fs.existsSync(linkPath)) {
    throw new Error(`Allocation link already exists: ${linkPath}`);
  }

  const alloc = retainAllocationHardlink(resolvedSource, linkPath, statAllocDir.dev);

  // Immediately record pinned dev, ino, linkPath in PENDING record
  putMeta(inst.db, PENDING, {
    ...pending,
    linkPath,
    dev: String(alloc.dev),
    ino: String(alloc.ino)
  });

  if (typeof proof.fault === 'function') {
    proof.fault('after-link-before-append', { operationId: proof.operationId, relPath: pending.relPath });
    proof.fault('link', { operationId: proof.operationId, relPath: pending.relPath });
  }

  return {
    sourcePath: resolvedSource,
    linkPath,
    dev: String(alloc.dev),
    ino: String(alloc.ino)
  };
}

function completeBirthCustody(inst, proof) {
  const pending = readMeta(inst.db, PENDING);
  if (!pending || pending.operationId !== proof.operationId || pending.requestDigest !== proof.requestDigest) {
    throw new Error('Observation birth completion lacks protected operation ownership');
  }
  if (proof.relPath !== pending.relPath || proof.sourcePath !== pending.sourcePath ||
      String(proof.dev) !== pending.dev || String(proof.ino) !== pending.ino) {
    throw new Error('Observation birth completion identity mismatch');
  }

  // FD readback of flushed bytes directly from disk
  const fd = fs.openSync(pending.sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let rawBytes;
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (String(stat.dev) !== pending.dev || String(stat.ino) !== pending.ino ||
        stat.size !== BigInt(proof.bornSize) || stat.nlink !== 2n) {
      throw new Error('Born observation file verification mismatch on disk');
    }
    rawBytes = fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  const flushedHash = hash(rawBytes);
  if (flushedHash !== pending.plannedRawFirstAppendHash) {
    throw new Error('Observation birth append hash differs from protected plan');
  }

  const birthCommitmentHash = computeBirthCommitmentHash({
    terrariumId: pending.terrariumId,
    relPath: pending.relPath,
    enrollmentSha256: pending.enrollmentSha256,
    predecessorHead: pending.predecessorHead,
    fileCursorSequence: pending.fileCursorSequence,
    rawFirstAppendHash: flushedHash
  });

  const inventory = getTrustedInventory(inst);
  if (inventory.births.some(b => b.relPath === pending.relPath)) {
    throw new Error(`Observation birth already recorded in inventory: ${pending.relPath}`);
  }

  inventory.births.push({
    relPath: pending.relPath,
    sourcePath: pending.sourcePath,
    linkPath: pending.linkPath,
    dev: pending.dev,
    ino: pending.ino,
    bornSize: String(proof.bornSize),
    bornSha256: flushedHash,
    birthCommitmentHash,
    firstPublicationDigest: proof.publication.digest,
    firstPublicationSequence: proof.publication.sequence,
    transactionId: proof.operationId
  });

  putMeta(inst.db, INVENTORY, inventory);
  // PENDING is deliberately retained until finishBirthCustody verifies exact correspondence.
  return { birthCommitmentHash };
}

function finishBirthCustody(inst, proof, cohortState = {}) {
  const pending = readMeta(inst.db, PENDING);
  if (!pending || pending.operationId !== proof.operationId) {
    throw new Error('Finish birth custody: pending operation mismatch');
  }
  const inventory = getTrustedInventory(inst);
  const entry = inventory.births.find(b => b.relPath === proof.relPath);
  if (!entry || entry.firstPublicationDigest !== proof.publication.digest ||
      entry.firstPublicationSequence !== proof.publication.sequence) {
    throw new Error('Birth completion record differs from protected publication');
  }

  const enrollment = inst.db.prepare('SELECT journal_root FROM authority_enrollments WHERE terrarium_id=?').get(pending.terrariumId);
  if (!enrollment) throw new Error('Birth finish requires the protected enrollment');
  const { readPrivateFile } = require('./pilot-file-security');
  const { parsePilotPublicationsLogStrict, listPreparedIntents } = require('./pilot-file-journal');
  const publicationsDir = path.join(enrollment.journal_root, 'publications');
  const parsed = parsePilotPublicationsLogStrict(path.join(publicationsDir, 'publications.jsonl'));
  const pub = parsed.publicationsMap.get(entry.firstPublicationSequence);
  if (!pub || canonicalJson(pub) !== canonicalJson(proof.publication) || pub.transactionId !== pending.operationId ||
      pub.path !== pending.relPath || pub.requestDigest !== pending.requestDigest || !pub.birth ||
      pub.birthCommitment?.commitmentHash !== entry.birthCommitmentHash || pub.sourceRange.from !== '0' ||
      pub.sourceRange.to !== entry.bornSize) throw new Error('Durable publication differs from protected birth');
  const tip = parseStrict(readPrivateFile(path.join(publicationsDir, 'publication-tip.json')));
  const checkpoint = parseStrict(readPrivateFile(path.join(enrollment.journal_root, 'state', `N_${Buffer.from(pending.relPath).toString('hex')}.json`)));
  if (tip.sequence !== pub.sequence || tip.digest !== pub.digest || checkpoint.publicationSequence !== pub.sequence ||
      checkpoint.publicationDigest !== pub.digest || checkpoint.path !== pending.relPath || checkpoint.root !== 'N' ||
      String(checkpoint.capturedRawSize) !== entry.bornSize || checkpoint.sourceIdentity?.dev !== entry.dev ||
      checkpoint.sourceIdentity?.ino !== entry.ino) throw new Error('Birth tip or checkpoint does not match native completion');
  if (listPreparedIntents(path.join(enrollment.journal_root, 'intents')).some(entry => entry.intent.transactionId === pending.operationId)) {
    throw new Error('Source intent remains pending during birth completion');
  }
  const source = checkRegularPrivateFile(pending.sourcePath, 2);
  const retained = checkRegularPrivateFile(entry.linkPath, 2);
  if (source.dev !== retained.dev || source.ino !== retained.ino || String(source.dev) !== entry.dev ||
      String(source.ino) !== entry.ino || String(source.size) !== entry.bornSize ||
      require('./pilot-file-proof').verifyRawPrefix(pending.sourcePath, { ...checkpoint,
        rawCarry: Buffer.from(checkpoint.rawCarryHex || '', 'hex') }) !== true) {
    throw new Error('Birth raw prefix or allocation proof failed before pending clearance');
  }

  deleteMeta(inst.db, PENDING);
  validateBirthCustody(inst);
}

function readBornAllocation(inst, filePath) {
  const pending = readMeta(inst.db, PENDING);
  if (pending && path.resolve(filePath) === pending.sourcePath) {
    throw Object.assign(new Error('Pending birth allocation requires its exact native operation'), { code: 'PROTECTED_BIRTH_PENDING' });
  }
  const row = inst.db.prepare('SELECT value FROM authority_meta WHERE key=?').get(INVENTORY);
  if (!row) {
    const enrollRow = inst.db.prepare('SELECT signed_enrollment_json FROM authority_enrollments LIMIT 1').get();
    if (enrollRow) {
      const payload = require('./core-artifacts').parseStrict(Buffer.from(enrollRow.signed_enrollment_json)).payload;
      const isBirth = Boolean(
        payload.contractVersion === 3 ||
        (Array.isArray(payload.enabledCohorts) && payload.enabledCohorts.includes('observation_birth'))
      );
      if (isBirth) {
        throw new Error('Protected observation birth inventory is missing in v3 authority');
      }
    }
    return null;
  }
  const inventory = parseStrict(Buffer.from(row.value, 'utf8'));
  if (!inventory || !Array.isArray(inventory.births)) return null;
  const resolved = path.resolve(filePath);
  const match = inventory.births.find(b => path.resolve(b.sourcePath) === resolved);
  if (!match) return null;

  const statSource = checkRegularPrivateFile(match.sourcePath, 2);
  const statLink = checkRegularPrivateFile(match.linkPath, 2);
  if (statSource.ino !== statLink.ino || statSource.dev !== statLink.dev ||
      String(statSource.ino) !== match.ino || String(statSource.dev) !== match.dev) {
    throw new Error('Born observation allocation pair changed or mismatch');
  }
  return Object.freeze({
    authenticated: true,
    role: 'observation-born',
    filePath: match.sourcePath,
    linkPath: match.linkPath
  });
}

function getPendingBirth(inst) {
  return readMeta(inst.db, PENDING);
}

module.exports = {
  computeBirthCommitmentHash,
  initializeBirthCustody,
  getTrustedInventory,
  validateBirthCustody,
  validateCompletedBornAllocations,
  beginBirthCustody,
  createBornEmptyFileAndAnchor,
  completeBirthCustody,
  finishBirthCustody,
  readBornAllocation,
  getPendingBirth
};
