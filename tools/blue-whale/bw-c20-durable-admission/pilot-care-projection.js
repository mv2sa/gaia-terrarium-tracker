'use strict';

const { createHash } = require('crypto');

// Care is raw byte identity. These values describe a projection, not source
// authority: provenance, allocation and publication custody belong to the caller.
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function invalid(message) {
  throw Object.assign(new Error(message), { code: 'CARE_PROJECTION_INVALID' });
}

function requireBytes(value) {
  if (!Buffer.isBuffer(value)) invalid('Care projection requires byte buffers');
}

function validateCareProjection({ state, eofBytes } = {}) {
  requireBytes(eofBytes);
  if (!state || state.category !== 'care' ||
      !Number.isSafeInteger(state.capturedRawSize) || state.capturedRawSize < 0 ||
      !Number.isSafeInteger(state.completedLfOffset) || state.completedLfOffset < 0 ||
      state.completedLfOffset > state.capturedRawSize ||
      eofBytes.length !== state.capturedRawSize - state.completedLfOffset ||
      eofBytes.includes(10) ||
      state.lastEofFragmentHash !== (eofBytes.length ? hash(eofBytes) : null)) {
    invalid('Care boundary and retained EOF bytes disagree');
  }
  return true;
}

function splitBytes(bytes) {
  const boundary = bytes.lastIndexOf(10) + 1;
  return {
    completeBytes: Buffer.from(bytes.subarray(0, boundary)),
    eofBytes: Buffer.from(bytes.subarray(boundary))
  };
}

function projection(bytes, from, priorCompleted, supersedesEof, finalSize, stateKey) {
  const { completeBytes, eofBytes } = splitBytes(bytes);
  const completedLfOffset = priorCompleted + completeBytes.length;
  const state = {
    category: 'care', capturedRawSize: finalSize, completedLfOffset,
    lastEofFragmentHash: eofBytes.length ? hash(eofBytes) : null
  };
  validateCareProjection({ state, eofBytes });
  return {
    projectedBytes: Buffer.from(bytes), completeBytes, eofBytes,
    range: { from: String(from), to: String(finalSize),
      completedLfOffset: String(completedLfOffset), supersedesEof },
    [stateKey]: state,
    accounting: { readBytes: 0, emittedBytes: bytes.length, droppedBytes: 0 }
  };
}

function seedCareProjection({ sourceBuf } = {}) {
  requireBytes(sourceBuf);
  return projection(sourceBuf, 0, 0, null, sourceBuf.length, 'state');
}

function appendCareProjection({ priorState, priorEofBytes, appendedBytes } = {}) {
  validateCareProjection({ state: priorState, eofBytes: priorEofBytes });
  requireBytes(appendedBytes);
  if (!appendedBytes.length) {
    throw Object.assign(new Error('Empty care append has no publication range'), { code: 'CARE_PROJECTION_EMPTY_APPEND' });
  }
  const finalSize = priorState.capturedRawSize + appendedBytes.length;
  if (!Number.isSafeInteger(finalSize)) invalid('Care append exceeds exact offset representation');
  // The consumer replaces its previous EOF by this operation's projected bytes.
  // Including that EOF here once preserves partial lines and a native separator.
  const bytes = Buffer.concat([priorEofBytes, appendedBytes]);
  return projection(bytes, priorState.capturedRawSize, priorState.completedLfOffset,
    priorState.lastEofFragmentHash, finalSize, 'nextState');
}

module.exports = { seedCareProjection, appendCareProjection, validateCareProjection };
