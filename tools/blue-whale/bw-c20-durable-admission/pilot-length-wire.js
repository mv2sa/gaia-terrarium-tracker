'use strict';

// Pure, typed portable conversion only. This does not claim native length
// publication, source authority, admission, or cold-bootstrap qualification.

const { sha256Hex } = require('./contracts');
const { createAppendWireCore } = require('./pilot-care-append-wire-core');
const {
  LENGTH_APPEND_KIND,
  LENGTH_APPEND_OPERATION,
  LENGTH_APPEND_VERSION,
  LENGTH_WORKFLOWS,
  isLengthFilePath,
  validateLengthAppendIdentity,
  validateLengthAppendPublication
} = require('./pilot-length-policy');

const convertLengthAppendWire = createAppendWireCore({
  // The existing raw-ledger fold has one byte-identical care category for both
  // ledgers; native publication typing remains distinct in LENGTH_APPEND_KIND.
  category: 'care',
  pathAllowed: isLengthFilePath,
  decodeFragment: value => Buffer.from(value, 'base64'),
  errorPrefix: 'LENGTH',
  ledgerLabel: 'length',
  missingCode: 'MISSING_LENGTH_PREDECESSOR',
  pathCode: 'INVALID_LENGTH_APPEND_PATH',
  pathDescription: 'an exact N/<tid>/care/resident-lengths.jsonl path',
  errorCodes: {
    PREDECESSOR_STATE: 'LENGTH_PREDECESSOR_STATE',
    PREDECESSOR_EOF: 'LENGTH_PREDECESSOR_EOF',
    APPEND_REPLAY: 'LENGTH_APPEND_REPLAY',
    RANGE_PREDECESSOR_MISMATCH: 'LENGTH_RANGE_PREDECESSOR_MISMATCH',
    EOF_MISMATCH: 'LENGTH_EOF_MISMATCH',
    EOF_PROVENANCE: 'LENGTH_EOF_PROVENANCE',
    LF_OFFSET: 'LENGTH_LF_OFFSET',
    RAW_SIZE: 'LENGTH_RAW_SIZE'
  }
});

function convertLengthAppendNative(nativePub, fileState, sealSha256, key, normalized, prior, afterVersion) {
  validateLengthAppendPublication(nativePub);
  validateLengthAppendIdentity(nativePub, key, normalized, prior);
  const converted = convertLengthAppendWire({ nativePub, sealSha256, key, normalized, prior, afterVersion });
  fileState.set(key, converted.nextState);
  const { nextState, ...result } = converted;
  return result;
}

module.exports = {
  LENGTH_APPEND_KIND,
  LENGTH_APPEND_OPERATION,
  LENGTH_APPEND_VERSION,
  LENGTH_WORKFLOWS,
  isLengthFilePath,
  validateLengthAppendIdentity,
  validateLengthAppendPublication,
  convertLengthAppendNative
};
