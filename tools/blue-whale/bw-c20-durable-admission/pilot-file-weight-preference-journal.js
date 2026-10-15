'use strict';

// Cohort-owned journal seam for one native full-version weight preference replacement.
// The native setter is never duplicated here; this module records the actual bytes emitted by that setter.

const fs = require('fs');
const path = require('path');
const {
  buildPublicationRecord, appendPublicationRecord, syncDirectory,
  savePrivateJsonlState, sha256, canonicalJson
} = require('./pilot-file-journal');
const { privateDirectory, privateFile, readPrivateFile } = require('./pilot-file-security');
const {
  validateWeightPreferencePublication,
  WEIGHT_UNIT_PREFERENCE_OPERATION
} = require('./pilot-weight-preference-policy');

function createWeightPreferenceJournal({
  terrariumId, roots, incarnations, intentsDir, pubsDir, stateDir, publicationsMap,
  processedTransactions, seqState, costs, request, requestDigest
} = {}) {
  const relativePath = `${terrariumId}/care/resident-weight-preferences.json`;
  const sourcePath = path.join(roots.N, relativePath);
  const checkpointPath = path.join(stateDir, `N_${Buffer.from(relativePath).toString('hex')}.json`);
  let intentWritten = false;
  let published = false;
  let intentRecord = null;

  function writeIntent({ expectedCurrent = null, scopeKey = null, toVersion = null } = {}) {
    if (intentWritten) throw new Error('Weight preference file intent was already written');
    const intent = {
      transactionId: request.operationId,
      kind: 'care_weight_unit_preference_replace',
      workflow: 'weight_unit_preference',
      state: 'PREPARED',
      root: 'N',
      path: relativePath,
      requestDigest,
      expectedCurrent,
      scopeKey,
      toVersion
    };
    const bytes = Buffer.from(JSON.stringify(intent, null, 2) + '\n', 'utf8');
    privateDirectory(intentsDir);
    const target = path.join(intentsDir, `${request.operationId}.json`);
    if (privateFile(target, true) !== null) {
      throw Object.assign(new Error('Weight preference intent already exists'), {
        code: 'CARE_PREFERENCE_INTENT_EXISTS'
      });
    }
    let fd;
    try {
      fd = fs.openSync(target, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      throw Object.assign(new Error(`Weight preference intent exclusive create failed: ${error.message}`), {
        code: 'CARE_PREFERENCE_INTENT_CREATE_FAILED',
        cause: error
      });
    }
    let firstError = null;
    try {
      let written = 0;
      while (written < bytes.length) {
        const count = fs.writeSync(fd, bytes, written, bytes.length - written, null);
        if (!Number.isInteger(count) || count <= 0) throw new Error('Short write of weight preference intent');
        written += count;
      }
      fs.fsyncSync(fd);
    } catch (error) {
      firstError = error;
    }
    try {
      fs.closeSync(fd);
    } catch (error) {
      if (!firstError) firstError = error;
    }
    if (firstError) throw firstError;
    syncDirectory(intentsDir);
    const before = privateFile(target);
    const readback = readPrivateFile(target);
    const after = fs.lstatSync(target);
    if (!readback.equals(bytes) || before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs ||
        after.nlink !== 1) {
      throw Object.assign(new Error('Weight preference intent readback differs from owned bytes'), {
        code: 'CARE_PREFERENCE_INTENT_READBACK'
      });
    }
    intentRecord = Object.freeze({
      target,
      bytes: Buffer.from(bytes),
      dev: String(after.dev),
      ino: String(after.ino),
      size: after.size,
      ctimeMs: after.ctimeMs,
      mtimeMs: after.mtimeMs
    });
    intentWritten = true;
  }

  function publish({ postimageBytes, postimageHash, preimageBytes, preimageHash, fromVersion, toVersion } = {}) {
    if (!intentWritten || published) throw new Error('Weight preference publication is outside its one-shot intent');
    if (!Buffer.isBuffer(postimageBytes) || !postimageBytes.length || sha256(postimageBytes) !== postimageHash) {
      throw new Error('Weight preference publication requires the actual validated native bytes');
    }
    if (!Buffer.isBuffer(preimageBytes) || !preimageBytes.length || sha256(preimageBytes) !== preimageHash) {
      throw new Error('Weight preference publication requires its retained predecessor bytes');
    }
    const sequence = String(BigInt(seqState.lastSequence) + 1n);
    const operation = {
      kind: WEIGHT_UNIT_PREFERENCE_OPERATION,
      workflow: 'weight_unit_preference',
      fromVersion,
      toVersion,
      preimagePresent: true,
      preimageSize: String(preimageBytes.length),
      preimageHash,
      postimageSize: String(postimageBytes.length),
      postimageHash
    };
    const publication = buildPublicationRecord({
      sequence,
      parentDigest: seqState.lastDigest,
      transactionId: request.operationId,
      kind: 'care_weight_unit_preference_replace',
      version: 1,
      root: 'N',
      path: relativePath,
      sourceIncarnation: incarnations.N,
      sourceRange: null,
      projectedOperation: operation,
      requestDigest,
      projectedBytes: postimageBytes.toString('base64'),
      hash: postimageHash,
      postimage: null,
      tombstone: false
    });
    validateWeightPreferencePublication(publication);
    appendPublicationRecord(pubsDir, publication);
    seqState.lastSequence = sequence;
    seqState.lastDigest = publication.digest;
    publicationsMap.set(sequence, publication);
    processedTransactions.set(request.operationId, {
      transactionId: request.operationId,
      kind: publication.kind,
      path: relativePath,
      requestDigest,
      hash: requestDigest,
      sequence,
      digest: publication.digest
    });
    const state = {
      format: 'bw-c20-pilot-preference-checkpoint',
      version: 1,
      root: 'N',
      path: relativePath,
      category: 'care_weight_unit_preference',
      preferenceVersion: toVersion,
      rawSize: String(postimageBytes.length),
      rawSha256: postimageHash,
      publicationSequence: sequence,
      publicationDigest: publication.digest
    };
    savePrivateJsonlState(stateDir, 'N', relativePath, state);
    const checkpointBytes = require('./pilot-file-security').readPrivateFile(checkpointPath);
    const checkpoint = JSON.parse(checkpointBytes.toString('utf8'));
    if (checkpoint.publicationSequence !== sequence || checkpoint.publicationDigest !== publication.digest ||
        checkpoint.rawSha256 !== postimageHash || checkpoint.rawSize !== String(postimageBytes.length)) {
      throw new Error('Weight preference checkpoint readback differs from the published native postimage');
    }
    costs.journal.count += 1;
    costs.journal.bytes += Buffer.byteLength(canonicalJson(publication));
    costs.retainedBytes += postimageBytes.length;
    published = true;
    return Object.freeze({ publication, checkpointBytes: Buffer.from(checkpointBytes), checkpointPath });
  }

  function complete(assertOwner = () => {}) {
    if (!published) throw new Error('Cannot clear weight preference intent before publication readback');
    if (!intentRecord) throw new Error('Weight preference intent identity was not retained');
    assertOwner();
    const before = privateFile(intentRecord.target);
    if (String(before.dev) !== intentRecord.dev || String(before.ino) !== intentRecord.ino ||
        before.size !== intentRecord.size || before.ctimeMs !== intentRecord.ctimeMs || before.mtimeMs !== intentRecord.mtimeMs ||
        before.nlink !== 1 || !readPrivateFile(intentRecord.target).equals(intentRecord.bytes)) {
      throw Object.assign(new Error('Weight preference intent no longer matches the exact owned bytes'), {
        code: 'CARE_PREFERENCE_INTENT_OWNERSHIP_CHANGED'
      });
    }
    fs.unlinkSync(intentRecord.target);
    syncDirectory(intentsDir);
    if (privateFile(intentRecord.target, true) !== null) {
      throw Object.assign(new Error('Weight preference intent remains after exact-owned unlink'), {
        code: 'CARE_PREFERENCE_INTENT_UNLINK_READBACK'
      });
    }
  }

  return Object.freeze({
    relativePath,
    sourcePath,
    checkpointPath,
    writeIntent,
    publish,
    complete,
    operationIdAvailable: operationId => !processedTransactions.has(operationId),
    transactionFor: operationId => processedTransactions.get(operationId) || null
  });
}

module.exports = { createWeightPreferenceJournal };
