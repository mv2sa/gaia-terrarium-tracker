'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { BlockedStateError } = require('./file-errors');

function hash(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function statSource(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) throw new BlockedStateError('Observation source is not a regular file');
    return st;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function readExact(file, from, length, costs, bucket = 'sourceReads') {
  const bytes = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  let count = 0;
  try {
    while (count < length) {
      const n = fs.readSync(fd, bytes, count, length - count, from + count);
      if (n === 0) throw new BlockedStateError('Short observation proof read');
      count += n;
    }
  } finally {
    fs.closeSync(fd);
    if (costs) {
      costs[bucket] ||= { count: 0, bytes: 0 };
      costs[bucket].count += 1;
      costs[bucket].bytes += count;
    }
  }
  return bytes;
}

function seedRawProof(file, bytes) {
  const st = statSource(file);
  return {
    sourceIdentity: st ? { dev: String(st.dev), ino: String(st.ino) } : null,
    lastByte: bytes.length ? bytes[bytes.length - 1] : null,
    rawSegments: bytes.length ? [{ from: 0, to: bytes.length, hash: hash(bytes) }] : []
  };
}

function assertControlledBoundary(file, state, costs) {
  const st = statSource(file);
  const actualSize = st?.size || 0;
  if (actualSize !== state.capturedRawSize) throw new BlockedStateError('Unrecorded observation size change');
  if (state.sourceIdentity && (!st || String(st.dev) !== state.sourceIdentity.dev || String(st.ino) !== state.sourceIdentity.ino)) {
    throw new BlockedStateError('Observation source incarnation changed');
  }
  const length = Math.max(state.rawCarry.length, actualSize ? 1 : 0);
  const tail = length ? readExact(file, actualSize - length, length, costs) : Buffer.alloc(0);
  if (state.rawCarry.length && !tail.equals(state.rawCarry)) throw new BlockedStateError('Observation carry changed');
  if (actualSize && tail[tail.length - 1] !== state.lastByte) throw new BlockedStateError('Observation boundary byte changed');
  return { needsSeparator: actualSize > 0 && state.lastByte !== 0x0a };
}

// Recovery is deliberately a separately metered full-prefix check. Routine controlled
// appends validate the enrolled writer boundary; they do not claim unread bitrot detection.
function verifyRawPrefix(file, state, costs) {
  if (!state || !Array.isArray(state.rawSegments) || !Number.isSafeInteger(state.capturedRawSize)) return false;
  const st = statSource(file);
  if ((st?.size || 0) < state.capturedRawSize) return false;
  if (state.sourceIdentity && (!st || String(st.dev) !== state.sourceIdentity.dev || String(st.ino) !== state.sourceIdentity.ino)) return false;
  let expected = 0;
  for (const segment of state.rawSegments) {
    if (segment.from !== expected || !Number.isSafeInteger(segment.to) || segment.to <= expected ||
        segment.to > state.capturedRawSize || !/^[0-9a-f]{64}$/.test(segment.hash)) return false;
    const h = crypto.createHash('sha256');
    for (let offset = segment.from; offset < segment.to; offset += 64 * 1024) {
      const bytes = readExact(file, offset, Math.min(64 * 1024, segment.to - offset), costs, 'recoverySourceReads');
      h.update(bytes);
      if (costs) { costs.hash.count += 1; costs.hash.bytes += bytes.length; }
    }
    if (h.digest('hex') !== segment.hash) return false;
    expected = segment.to;
  }
  return expected === state.capturedRawSize;
}

function nextRawProof(file, state, from, to, rawHash, lastByte) {
  const st = statSource(file);
  return {
    sourceIdentity: { dev: String(st.dev), ino: String(st.ino) },
    lastByte,
    rawSegments: [...state.rawSegments, { from, to, hash: rawHash }]
  };
}

function encodePrivateState(state) {
  const encoded = { ...state, rawCarryHex: state.rawCarry.toString('hex') };
  delete encoded.rawCarry;
  return encoded;
}

function decodePrivateState(encoded) {
  if (!encoded || !/^(?:[0-9a-f]{2})*$/.test(encoded.rawCarryHex || '') || !Array.isArray(encoded.rawSegments)) {
    throw new BlockedStateError('Invalid private observation recovery proof');
  }
  return { ...encoded, rawCarry: Buffer.from(encoded.rawCarryHex, 'hex') };
}

module.exports = { statSource, readExact, seedRawProof, assertControlledBoundary, verifyRawPrefix,
  nextRawProof, encodePrivateState, decodePrivateState };
