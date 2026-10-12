'use strict';

// Bounded care-append wire unit: the exact legacy conversion for a native
// care_append publication plus the strict care split assertion used by the
// care seed path. Care is raw byte identity; this module authenticates the
// predecessor locally (a publication alone can never mint a predecessor) and
// grants no native/cold integration claim.

const { sha256Hex, IntegrationContractError } = require('./contracts');
const { decodeBytes, decodeCareBytes } = require('./pilot-file-records');
const { isCareFilePath } = require('./pilot-care-policy');
const { createAppendWireCore } = require('./pilot-care-append-wire-core');

const convertCareAppendWire = createAppendWireCore({
  category: 'care',
  pathAllowed: isCareFilePath,
  decodeFragment: decodeCareBytes,
  errorPrefix: 'CARE',
  ledgerLabel: 'care',
  missingCode: 'MISSING_CARE_PREDECESSOR',
  pathCode: 'INVALID_CARE_APPEND_PATH',
  pathDescription: 'an exact N/<tid>/care/resident-weights.jsonl path',
  errorCodes: {
    PREDECESSOR_STATE: 'CARE_PREDECESSOR_STATE',
    PREDECESSOR_EOF: 'CARE_PREDECESSOR_EOF',
    APPEND_REPLAY: 'CARE_APPEND_REPLAY',
    RANGE_PREDECESSOR_MISMATCH: 'RANGE_PREDECESSOR_MISMATCH',
    EOF_MISMATCH: 'EOF_MISMATCH',
    EOF_PROVENANCE: 'CARE_EOF_PROVENANCE',
    LF_OFFSET: 'CARE_LF_OFFSET',
    RAW_SIZE: 'CARE_RAW_SIZE'
  }
});

// Strict care split: the completed fragment ends at an LF (when nonempty), the
// EOF fragment carries no LF, and the completed LF offset equals the completed
// byte length. Used for care seeds and reused by the core fold's care checks.
function assertCareSplit({ completeBytes, eofBytes, completedLfOffset }) {
  if (completeBytes.length && completeBytes[completeBytes.length - 1] !== 10) {
    throw new IntegrationContractError('CARE_COMPLETE_FRAGMENT', 'Care completed bytes do not end at an LF');
  }
  if (eofBytes.includes(10)) {
    throw new IntegrationContractError('CARE_EOF_FRAGMENT', 'Care EOF bytes contain an LF');
  }
  if (Number(completedLfOffset) !== completeBytes.length) {
    throw new IntegrationContractError('CARE_LF_OFFSET', 'Care completed LF offset differs from the completed byte length');
  }
}

// A care fragment is a Buffer or a canonical base64 string. The shared decoder
// accepts shape-canonical base64 that still hides unused padding bits, so a care
// fragment is re-encoded and compared exactly; whitespace is already rejected by
// the shared decoder and is therefore rejected here too.
function careFragment(value, field) {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string') {
    let decoded;
    try {
      decoded = decodeBytes(value);
    } catch (err) {
      throw new IntegrationContractError('CARE_SEED_FRAGMENT', `Care seed ${field} is not canonical base64`);
    }
    if (decoded.toString('base64') !== value) {
      throw new IntegrationContractError('CARE_SEED_FRAGMENT', `Care seed ${field} is not canonical base64`);
    }
    return decoded;
  }
  throw new IntegrationContractError('CARE_SEED_FRAGMENT', `Care seed ${field} must be bytes`);
}

// A supplied offset is either a canonical decimal string or an explicit
// nonnegative safe-integer Number. Number() coercion is never used to accept a
// non-canonical string such as "02".
function canonicalOffset(value, field) {
  if (typeof value === 'string') {
    if (!/^(0|[1-9]\d*)$/.test(value)) {
      throw new IntegrationContractError('CARE_SEED_OFFSET', `Care seed ${field} is not a canonical decimal offset`);
    }
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  throw new IntegrationContractError('CARE_SEED_OFFSET', `Care seed ${field} is not a nonnegative canonical offset`);
}

// Every explicit declaration of the same quantity must be canonical and agree;
// an omitted (null/undefined) quantity returns null so the caller can derive it,
// and a supplied one is never silently ignored.
function agreedOffset(values, field) {
  const present = values.filter(value => value !== undefined && value !== null);
  if (!present.length) return null;
  const canonical = present.map(value => canonicalOffset(value, field));
  if (!canonical.every(value => value === canonical[0])) {
    throw new IntegrationContractError('CARE_SEED_OFFSET', `Care seed ${field} declarations disagree`);
  }
  return canonical[0];
}

function firstPresent(values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

// Strict care seed resolution. It validates every explicit offset, range, raw
// size and EOF hash against the actual raw buffer and the completed-LF split,
// accepts the raw care projection (completeBytes/eofBytes/range/state), the
// retained seed projection (from/to/completedLfOffset/supersedesEof/eofHash) and
// the legacy seed-file shape (completeBuffer/eofBuffer/eofBytes/rawSize), and
// requires the payload layout to equal the raw bytes. It runs before any payload
// construction or fileState mutation. Legacy observation seed reading is
// untouched.
function resolveCareSeed(seedFile, bytes) {
  if (!Buffer.isBuffer(bytes)) {
    throw new IntegrationContractError('CARE_SEED_BYTES', 'Care seed requires the exact raw byte buffer');
  }
  const projection = seedFile.projection && typeof seedFile.projection === 'object' ? seedFile.projection : null;
  const range = projection && projection.range && typeof projection.range === 'object' ? projection.range : null;
  const state = projection && projection.state && typeof projection.state === 'object' ? projection.state : null;

  let completeBytes;
  let eofBytes;
  if (projection) {
    completeBytes = careFragment(projection.completeBytes, 'completeBytes');
    eofBytes = careFragment(projection.eofBytes, 'eofBytes');
  } else {
    const explicitComplete = firstPresent([seedFile.completeBuffer, seedFile.completeBytes]);
    const explicitEof = firstPresent([seedFile.eofBuffer, seedFile.eofBytes]);
    if (explicitComplete !== undefined || explicitEof !== undefined) {
      completeBytes = explicitComplete !== undefined ? careFragment(explicitComplete, 'completeBytes') : Buffer.alloc(0);
      eofBytes = explicitEof !== undefined ? careFragment(explicitEof, 'eofBytes') : Buffer.alloc(0);
    } else {
      // Legacy care ledger readability: a bare care seed splits canonically at
      // its last LF, the only split a strict care fragment can represent.
      const lastLf = bytes.lastIndexOf(10);
      completeBytes = lastLf >= 0 ? Buffer.from(bytes.subarray(0, lastLf + 1)) : Buffer.alloc(0);
      eofBytes = lastLf >= 0 ? Buffer.from(bytes.subarray(lastLf + 1)) : Buffer.from(bytes);
    }
  }

  const declaredLf = agreedOffset([
    projection ? projection.completedLfOffset : undefined,
    range ? range.completedLfOffset : undefined,
    state ? state.completedLfOffset : undefined,
    seedFile.completedLfOffset
  ], 'completedLfOffset');
  const declaredTo = agreedOffset([
    projection ? projection.to : undefined,
    range ? range.to : undefined,
    state ? state.capturedRawSize : undefined,
    seedFile.rawSize
  ], 'to');
  const declaredFrom = agreedOffset([
    projection ? projection.from : undefined,
    range ? range.from : undefined,
    seedFile.from
  ], 'from');

  const supersedes = [
    projection ? projection.supersedesEof : undefined,
    range ? range.supersedesEof : undefined,
    seedFile.supersedesEof
  ].filter(value => value !== undefined && value !== null);
  if (supersedes.some(value => value !== null)) {
    throw new IntegrationContractError('CARE_SEED_PREDECESSOR', 'Care seed cannot declare a superseded EOF');
  }
  if (declaredFrom !== null && declaredFrom !== '0') {
    throw new IntegrationContractError('CARE_SEED_PREDECESSOR', 'Care seed must start at offset 0');
  }

  const completedLfOffset = declaredLf === null ? completeBytes.length : declaredLf;
  assertCareSplit({ completeBytes, eofBytes, completedLfOffset });
  if (declaredLf !== null && declaredLf !== String(completeBytes.length)) {
    throw new IntegrationContractError('CARE_SEED_OFFSET', 'Care seed completed LF offset does not match the completed fragment');
  }

  if (!Buffer.concat([completeBytes, eofBytes]).equals(bytes)) {
    throw new IntegrationContractError('CARE_SEED_BYTES', 'Care seed bytes do not equal the retained complete+EOF split');
  }

  const realEofHash = eofBytes.length ? sha256Hex(eofBytes) : null;
  const declaredEofHashes = [
    projection ? projection.eofHash : undefined,
    state ? state.lastEofFragmentHash : undefined,
    seedFile.eofHash
  ].filter(value => value !== undefined);
  for (const declared of declaredEofHashes) {
    if (declared !== realEofHash) {
      throw new IntegrationContractError('CARE_SEED_EOF_HASH', 'Care seed EOF hash does not match the retained EOF fragment');
    }
  }

  const layoutSize = String(completeBytes.length + eofBytes.length);
  if (declaredTo !== null && declaredTo !== layoutSize) {
    throw new IntegrationContractError('CARE_SEED_RAW_SIZE', 'Care seed raw size does not match the retained complete+EOF bytes');
  }
  if (declaredTo !== null && declaredTo !== String(bytes.length)) {
    throw new IntegrationContractError('CARE_SEED_RAW_SIZE', 'Care seed raw size does not match the raw bytes');
  }
  if (projection && projection.projectedBytes !== undefined && projection.projectedBytes !== null) {
    const projected = careFragment(projection.projectedBytes, 'projectedBytes');
    if (!projected.equals(Buffer.concat([completeBytes, eofBytes]))) {
      throw new IntegrationContractError('CARE_SEED_BYTES', 'Care seed projected bytes differ from the retained split');
    }
  }

  return {
    completeBytes,
    eofBytes,
    completedLfOffset: String(completedLfOffset),
    eofHash: realEofHash,
    totalSize: String(bytes.length)
  };
}

function convertCareAppendNative(nativePub, fileState, sealSha256, key, normalized, prior, afterVersion) {
  require('./pilot-file-records').validatePublication(nativePub);
  const converted = convertCareAppendWire({
    nativePub, sealSha256, key, normalized, prior, afterVersion
  });
  fileState.set(key, converted.nextState);
  const { nextState, ...result } = converted;
  return result;
}

module.exports = { assertCareSplit, convertCareAppendNative, resolveCareSeed };
