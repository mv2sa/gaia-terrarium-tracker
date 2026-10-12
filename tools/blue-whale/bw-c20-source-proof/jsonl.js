'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { classifyObservationLineV2 } = require('../../../lib/backup-export-line-filter');

const DEFAULT_MAX_FRAGMENT_BYTES = 65536; // 64 KiB
const DEFAULT_MAX_TAIL_BYTES = 1048576; // 1 MiB research tail cap
const LINE_FEED = 0x0a;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createJsonlError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function chunkBuffers(chunks, maxFragmentBytes, isEof = false) {
  const fragments = [];
  let currentAccumulator = [];
  let currentAccumulatedBytes = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (currentAccumulator.length > 0 && currentAccumulatedBytes + chunk.length > maxFragmentBytes) {
      const combined = Buffer.concat(currentAccumulator);
      fragments.push({
        hash: sha256(combined),
        bytes: combined,
        size: combined.length,
        isEof: false
      });
      currentAccumulator = [];
      currentAccumulatedBytes = 0;
    }

    if (chunk.length > maxFragmentBytes) {
      if (currentAccumulator.length > 0) {
        const combined = Buffer.concat(currentAccumulator);
        fragments.push({
          hash: sha256(combined),
          bytes: combined,
          size: combined.length,
          isEof: false
        });
        currentAccumulator = [];
        currentAccumulatedBytes = 0;
      }
      fragments.push({
        hash: sha256(chunk),
        bytes: chunk,
        size: chunk.length,
        isEof: isEof && (i === chunks.length - 1)
      });
    } else {
      currentAccumulator.push(chunk);
      currentAccumulatedBytes += chunk.length;
    }
  }

  if (currentAccumulator.length > 0) {
    const combined = Buffer.concat(currentAccumulator);
    fragments.push({
      hash: sha256(combined),
      bytes: combined,
      size: combined.length,
      isEof
    });
  }

  return fragments;
}

function seedJsonlState({
  sourceFile,
  category,
  context = {},
  incarnation = 'default',
  maxFragmentBytes = DEFAULT_MAX_FRAGMENT_BYTES,
  maxTailBytes = DEFAULT_MAX_TAIL_BYTES,
  filterContext = 'v2-candidate-only'
}) {
  if (category !== 'care' && category !== 'observations') {
    throw createJsonlError('INVALID_CATEGORY', `Unsupported category: ${category}`);
  }

  const resolvedSource = path.resolve(sourceFile);
  if (!fs.existsSync(resolvedSource)) {
    throw createJsonlError('SOURCE_MISSING', `Source file does not exist: ${resolvedSource}`);
  }

  const fd = fs.openSync(resolvedSource, 'r');
  let stat;
  let fullBuf;
  try {
    stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw createJsonlError('SOURCE_NOT_FILE', `Source is not a regular file: ${resolvedSource}`);
    }
    fullBuf = Buffer.alloc(stat.size);
    if (stat.size > 0) {
      fs.readSync(fd, fullBuf, 0, stat.size, 0);
    }
  } finally {
    fs.closeSync(fd);
  }

  const sourceIdentity = {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: Math.floor(stat.mtimeMs)
  };

  if (category === 'care') {
    const lines = [];
    let start = 0;
    while (start < fullBuf.length) {
      const nlIdx = fullBuf.indexOf(LINE_FEED, start);
      if (nlIdx === -1) {
        lines.push(fullBuf.subarray(start));
        break;
      }
      lines.push(fullBuf.subarray(start, nlIdx + 1));
      start = nlIdx + 1;
    }

    const fragments = lines.length > 0 ? chunkBuffers(lines, maxFragmentBytes, false) : [];
    const state = {
      version: 1,
      category: 'care',
      sourceFile: resolvedSource,
      incarnation,
      context: { ...context },
      filterContext,
      sourceIdentity,
      capturedSize: stat.size,
      completedLFOffset: stat.size,
      rawCarry: Buffer.alloc(0),
      lastEofFragmentHash: null,
      maxFragmentBytes,
      maxTailBytes
    };

    return {
      fragments,
      state,
      accounting: {
        readBytes: stat.size,
        emittedBytes: stat.size,
        droppedBytes: 0,
        fragmentCount: fragments.length
      }
    };
  }

  const keptLineChunks = [];
  let start = 0;
  let lastCompletedOffset = 0;
  let droppedBytes = 0;

  while (start < fullBuf.length) {
    const nlIdx = fullBuf.indexOf(LINE_FEED, start);
    if (nlIdx === -1) {
      break;
    }
    const lineBytes = fullBuf.subarray(start, nlIdx);
    const classification = classifyObservationLineV2(lineBytes);
    if (!classification.drop) {
      keptLineChunks.push(fullBuf.subarray(start, nlIdx + 1));
    } else {
      droppedBytes += (nlIdx + 1 - start);
    }
    start = nlIdx + 1;
    lastCompletedOffset = start;
  }

  const tailBytes = fullBuf.subarray(lastCompletedOffset);
  if (tailBytes.length > maxTailBytes) {
    throw createJsonlError(
      'NOT_EVALUATED',
      `Unfinished tail line exceeds research limit (${tailBytes.length} > ${maxTailBytes})`
    );
  }

  let eofFragment = null;
  if (tailBytes.length > 0) {
    const tailClass = classifyObservationLineV2(tailBytes);
    if (!tailClass.drop) {
      eofFragment = {
        hash: sha256(tailBytes),
        bytes: Buffer.from(tailBytes),
        size: tailBytes.length,
        isEof: true
      };
    } else {
      droppedBytes += tailBytes.length;
    }
  }

  const fragments = chunkBuffers(keptLineChunks, maxFragmentBytes, false);
  if (eofFragment) {
    fragments.push(eofFragment);
  }

  let emittedBytes = 0;
  for (const frag of fragments) {
    emittedBytes += frag.size;
  }

  const state = {
    version: 1,
    category: 'observations',
    sourceFile: resolvedSource,
    incarnation,
    context: { ...context },
    filterContext,
    sourceIdentity,
    capturedSize: stat.size,
    completedLFOffset: lastCompletedOffset,
    rawCarry: Buffer.from(tailBytes),
    lastEofFragmentHash: eofFragment ? eofFragment.hash : null,
    maxFragmentBytes,
    maxTailBytes
  };

  return {
    fragments,
    state,
    accounting: {
      readBytes: stat.size,
      emittedBytes,
      droppedBytes,
      fragmentCount: fragments.length
    }
  };
}

function captureJsonlDelta({
  sourceFile,
  state,
  context,
  incarnation,
  maxFragmentBytes = state?.maxFragmentBytes || DEFAULT_MAX_FRAGMENT_BYTES
}) {
  if (!state || typeof state !== 'object' || state.version !== 1) {
    throw createJsonlError('INVALID_STATE', 'Invalid JSONL capture state object');
  }

  if (incarnation !== undefined && incarnation !== state.incarnation) {
    throw createJsonlError('CONTEXT_MISMATCH', `Incarnation mismatch: expected ${state.incarnation}, got ${incarnation}`);
  }

  if (context !== undefined) {
    for (const [key, val] of Object.entries(context)) {
      if (state.context[key] !== undefined && state.context[key] !== val) {
        throw createJsonlError('CONTEXT_MISMATCH', `Context mismatch on key ${key}`);
      }
    }
  }

  const targetSource = path.resolve(sourceFile || state.sourceFile);
  if (!fs.existsSync(targetSource)) {
    throw createJsonlError('SOURCE_MISSING', `Source file missing: ${targetSource}`);
  }

  const fd = fs.openSync(targetSource, 'r');
  let stat;
  let newBytes;
  try {
    stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw createJsonlError('SOURCE_NOT_FILE', `Source is not a regular file: ${targetSource}`);
    }

    if (stat.ino !== state.sourceIdentity.ino || stat.dev !== state.sourceIdentity.dev) {
      throw createJsonlError('SOURCE_REPLACED', 'Source file was replaced (inode/device mismatch)');
    }

    if (stat.size < state.capturedSize) {
      throw createJsonlError('TRUNCATED_SOURCE', `Source file truncated: current ${stat.size} < captured ${state.capturedSize}`);
    }

    const bytesToRead = stat.size - state.capturedSize;
    if (bytesToRead === 0) {
      return {
        fragments: [],
        supersedesEOF: null,
        nextState: {
          ...state,
          sourceIdentity: {
            dev: stat.dev,
            ino: stat.ino,
            size: stat.size,
            mtimeMs: Math.floor(stat.mtimeMs)
          }
        },
        accounting: {
          readBytes: 0,
          emittedBytes: 0,
          droppedBytes: 0,
          fragmentCount: 0,
          replayed: true
        }
      };
    }

    newBytes = Buffer.alloc(bytesToRead);
    fs.readSync(fd, newBytes, 0, bytesToRead, state.capturedSize);
  } finally {
    fs.closeSync(fd);
  }

  const nextIdentity = {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: Math.floor(stat.mtimeMs)
  };

  if (state.category === 'care') {
    const lines = [];
    let start = 0;
    while (start < newBytes.length) {
      const nlIdx = newBytes.indexOf(LINE_FEED, start);
      if (nlIdx === -1) {
        lines.push(newBytes.subarray(start));
        break;
      }
      lines.push(newBytes.subarray(start, nlIdx + 1));
      start = nlIdx + 1;
    }

    const fragments = chunkBuffers(lines, maxFragmentBytes, false);
    const nextState = {
      ...state,
      sourceIdentity: nextIdentity,
      capturedSize: stat.size,
      completedLFOffset: stat.size
    };

    return {
      fragments,
      supersedesEOF: null,
      nextState,
      accounting: {
        readBytes: newBytes.length,
        emittedBytes: newBytes.length,
        droppedBytes: 0,
        fragmentCount: fragments.length
      }
    };
  }

  const supersedesEOF = state.lastEofFragmentHash || null;
  const prevCarry = state.rawCarry || Buffer.alloc(0);
  const combined = Buffer.concat([prevCarry, newBytes]);

  const keptLineChunks = [];
  let start = 0;
  let lastCompletedRelative = 0;
  let droppedBytes = 0;

  while (start < combined.length) {
    const nlIdx = combined.indexOf(LINE_FEED, start);
    if (nlIdx === -1) {
      break;
    }
    const lineBytes = combined.subarray(start, nlIdx);
    const classification = classifyObservationLineV2(lineBytes);
    if (!classification.drop) {
      keptLineChunks.push(combined.subarray(start, nlIdx + 1));
    } else {
      droppedBytes += (nlIdx + 1 - start);
    }
    start = nlIdx + 1;
    lastCompletedRelative = start;
  }

  const newTail = combined.subarray(lastCompletedRelative);
  if (newTail.length > (state.maxTailBytes || DEFAULT_MAX_TAIL_BYTES)) {
    throw createJsonlError(
      'NOT_EVALUATED',
      `Unfinished tail line exceeds research limit (${newTail.length} > ${state.maxTailBytes})`
    );
  }

  let eofFragment = null;
  if (newTail.length > 0) {
    const tailClass = classifyObservationLineV2(newTail);
    if (!tailClass.drop) {
      eofFragment = {
        hash: sha256(newTail),
        bytes: Buffer.from(newTail),
        size: newTail.length,
        isEof: true
      };
    } else {
      droppedBytes += newTail.length;
    }
  }

  const fragments = chunkBuffers(keptLineChunks, maxFragmentBytes, false);
  if (eofFragment) {
    fragments.push(eofFragment);
  }

  let emittedBytes = 0;
  for (const frag of fragments) {
    emittedBytes += frag.size;
  }

  const nextState = {
    ...state,
    sourceIdentity: nextIdentity,
    capturedSize: stat.size,
    completedLFOffset: state.completedLFOffset + lastCompletedRelative - prevCarry.length,
    rawCarry: Buffer.from(newTail),
    lastEofFragmentHash: eofFragment ? eofFragment.hash : null
  };

  return {
    fragments,
    supersedesEOF,
    nextState,
    accounting: {
      readBytes: newBytes.length,
      emittedBytes,
      droppedBytes,
      fragmentCount: fragments.length
    }
  };
}

module.exports = {
  DEFAULT_MAX_FRAGMENT_BYTES,
  DEFAULT_MAX_TAIL_BYTES,
  sha256,
  createJsonlError,
  chunkBuffers,
  seedJsonlState,
  captureJsonlDelta
};
