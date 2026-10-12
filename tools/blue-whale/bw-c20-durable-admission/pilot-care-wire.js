'use strict';

// Bounded care-append wire unit: the exact legacy conversion for a native
// care_append publication plus the strict care split assertion used by the
// care seed path. Care is raw byte identity; this module authenticates the
// predecessor locally (a publication alone can never mint a predecessor) and
// grants no native/cold integration claim.

const { sha256Hex, IntegrationContractError } = require('./contracts');
const { decodeBytes, decodeCareBytes } = require('./pilot-file-records');
const { isCareFilePath } = require('./pilot-care-policy');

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
  if (!prior) {
    throw new IntegrationContractError(
      'MISSING_CARE_PREDECESSOR',
      `MISSING_CARE_PREDECESSOR: care append requires an existing enrolled care file for ${key}`
    );
  }
  // Validate the complete predecessor state (bytes/complete/EOF/raw-size/last-LF)
  // BEFORE any candidate check or mutation, so a corrupt predecessor cannot be
  // advanced and no portable output is produced for it. The stored completed
  // prefix must be the exact byte prefix of the stored bytes and must end at the
  // actual last LF, the saved EOF must carry no LF, its declared hash must be the
  // exact real hash (null when empty), and the predecessor root/path must match
  // this key. This is structural state validation, never source authority.
  const priorComplete = prior.completeBytes;
  const priorBytes = prior.bytes;
  if (!Buffer.isBuffer(priorComplete) || !Buffer.isBuffer(priorBytes) ||
      typeof prior.rawSize !== 'string' || !/^(0|[1-9]\d*)$/.test(prior.rawSize) ||
      prior.rawSize !== String(priorBytes.length) ||
      priorComplete.length > priorBytes.length ||
      !priorBytes.subarray(0, priorComplete.length).equals(priorComplete) ||
      (priorComplete.length && priorComplete[priorComplete.length - 1] !== 10) ||
      prior.root !== 'N' || prior.path !== normalized) {
    throw new IntegrationContractError(
      'CARE_PREDECESSOR_STATE',
      'Care predecessor bytes/complete/EOF/raw-size/last-LF state is inconsistent'
    );
  }
  const priorEof = priorBytes.subarray(priorComplete.length);
  const lastLf = priorBytes.lastIndexOf(10);
  const expectedPrefixLength = lastLf >= 0 ? lastLf + 1 : 0;
  if (priorComplete.length !== expectedPrefixLength || priorEof.includes(10)) {
    throw new IntegrationContractError(
      'CARE_PREDECESSOR_STATE',
      'Care predecessor bytes/complete/EOF/raw-size/last-LF state is inconsistent'
    );
  }
  if (priorEof.length ? prior.eofHash !== sha256Hex(priorEof) : prior.eofHash !== null) {
    throw new IntegrationContractError('CARE_PREDECESSOR_EOF', 'Care predecessor EOF identity is inconsistent');
  }
  if (nativePub.root !== 'N' || !isCareFilePath(normalized)) {
    throw new IntegrationContractError(
      'INVALID_CARE_APPEND_PATH',
      'Care append is restricted to an exact N/<tid>/care/resident-weights.jsonl path'
    );
  }
  const range = nativePub.sourceRange;
  if (BigInt(range.to) <= BigInt(range.from)) {
    throw new IntegrationContractError('CARE_APPEND_REPLAY', 'Care append must advance the source with no replay or drop');
  }
  if (prior.rawSize !== range.from) {
    throw new IntegrationContractError(
      'RANGE_PREDECESSOR_MISMATCH',
      `Care range from (${range.from}) does not follow prior size (${prior.rawSize})`
    );
  }
  if ((range.supersedesEof || null) !== (prior.eofHash || null)) {
    throw new IntegrationContractError('EOF_MISMATCH', 'EOF_MISMATCH: care supersession differs from prior EOF identity');
  }
  const op = nativePub.projectedOperation;
  const completeBuf = decodeCareBytes(op.completeBytes);
  const eofBuf = decodeCareBytes(op.eofBytes);
  const prefix = priorComplete;
  const projected = Buffer.concat([completeBuf, eofBuf]);
  if (priorEof.length) {
    // The exact superseded EOF bytes must be carried as the projection prefix, so
    // a publication cannot replace the predecessor tail with arbitrary bytes even
    // when it declares the correct old EOF hash.
    if (!projected.subarray(0, priorEof.length).equals(priorEof)) {
      throw new IntegrationContractError('CARE_EOF_PROVENANCE', 'Care projection does not carry the exact superseded EOF prefix');
    }
  }
  if (BigInt(range.completedLfOffset) !== BigInt(prefix.length + completeBuf.length)) {
    throw new IntegrationContractError('CARE_LF_OFFSET', 'Care completed LF offset does not match the carried prefix');
  }
  const newComplete = Buffer.concat([prefix, completeBuf]);
  const newBytes = Buffer.concat([newComplete, eofBuf]);
  if (BigInt(range.to) !== BigInt(newBytes.length)) {
    throw new IntegrationContractError('CARE_RAW_SIZE', 'Care raw size does not match the reconstructed bytes');
  }

  const completeRelPath = `file-payloads/${sealSha256}/${nativePub.sequence}-complete.bin`;
  const payloads = [{ path: completeRelPath, size: completeBuf.length, sha256: sha256Hex(completeBuf), role: 'complete' }];
  const payloadBuffers = [{ path: completeRelPath, bytes: completeBuf, root: nativePub.root }];
  if (eofBuf.length > 0) {
    const eofRelPath = `file-payloads/${sealSha256}/${nativePub.sequence}-eof.bin`;
    payloads.push({ path: eofRelPath, size: eofBuf.length, sha256: sha256Hex(eofBuf), role: 'eof' });
    payloadBuffers.push({ path: eofRelPath, bytes: eofBuf, root: nativePub.root });
  }

  fileState.set(key, {
    root: 'N',
    path: normalized,
    version: afterVersion,
    completeBytes: newComplete,
    eofHash: eofBuf.length > 0 ? sha256Hex(eofBuf) : null,
    rawSize: range.to,
    bytes: newBytes,
    media: null
  });

  return { operation: 'append', category: 'care', payloads, payloadBuffers, range, media: null };
}

module.exports = { assertCareSplit, convertCareAppendNative, resolveCareSeed };
