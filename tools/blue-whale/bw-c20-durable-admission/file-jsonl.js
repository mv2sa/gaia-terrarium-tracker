'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { classifyObservationLineV2 } = require('../../../lib/backup-export-line-filter');
const {
  OversizedTailError,
  TruncatedSourceError,
  InvalidPermissionsError,
  FilePublisherError
} = require('./file-errors');

const LINE_FEED = 0x0a;
const DEFAULT_MAX_TAIL_BYTES = 1048576; // 1 MiB
const MAX_APPEND_BYTES = 10485760; // 10 MiB cap per single routine append

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readExactBounded({
  fd,
  buffer,
  offset = 0,
  length,
  position,
  maxAllowedBytes = MAX_APPEND_BYTES
}) {
  if (typeof position !== 'number' || position < 0) {
    throw new TypeError(`Invalid position for readExactBounded: ${position}`);
  }
  if (typeof length !== 'number' || length < 0) {
    throw new TypeError(`Invalid length for readExactBounded: ${length}`);
  }
  if (length > maxAllowedBytes) {
    throw new FilePublisherError(
      'EXCEEDS_APPEND_CAP',
      `Append size ${length} exceeds maximum allowed single append cap (${maxAllowedBytes} bytes)`,
      { length, maxAllowedBytes }
    );
  }

  const st = fs.fstatSync(fd);
  if (!st.isFile()) {
    throw new InvalidPermissionsError('Descriptor is not a regular file');
  }
  if (position + length > st.size) {
    throw new TruncatedSourceError(
      `File shorter than requested read bound: size ${st.size} < requested offset ${position + length}`,
      { fileSize: st.size, requestedEnd: position + length }
    );
  }

  let totalRead = 0;
  while (totalRead < length) {
    const bytesRead = fs.readSync(
      fd,
      buffer,
      offset + totalRead,
      length - totalRead,
      position + totalRead
    );
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }

  if (totalRead < length) {
    throw new TruncatedSourceError(
      `Short read on descriptor: expected ${length} bytes, read ${totalRead}`,
      { expected: length, actual: totalRead }
    );
  }

  return totalRead;
}

function seedProjection({
  sourcePath,
  category,
  maxTailBytes = DEFAULT_MAX_TAIL_BYTES,
  sourceBuf = null
}) {
  const fullBuf = sourceBuf !== null ? sourceBuf : fs.readFileSync(sourcePath);

  if (category === 'care') {
    const range = {
      from: '0',
      to: String(fullBuf.length),
      completedLfOffset: String(fullBuf.length),
      supersedesEof: null
    };

    const state = {
      category: 'care',
      capturedRawSize: fullBuf.length,
      completedLfOffset: fullBuf.length,
      rawCarry: Buffer.alloc(0),
      lastEofFragmentHash: null
    };

    return {
      projectedBytes: Buffer.from(fullBuf),
      range,
      state,
      accounting: {
        readBytes: fullBuf.length,
        emittedBytes: fullBuf.length,
        droppedBytes: 0
      }
    };
  }

  const keptChunks = [];
  let start = 0;
  let lastCompletedOffset = 0;
  let droppedBytes = 0;

  while (start < fullBuf.length) {
    const nlIdx = fullBuf.indexOf(LINE_FEED, start);
    if (nlIdx === -1) {
      break;
    }
    const segment = fullBuf.subarray(start, nlIdx);
    const classification = classifyObservationLineV2(segment);
    if (!classification.drop) {
      keptChunks.push(fullBuf.subarray(start, nlIdx + 1));
    } else {
      droppedBytes += (nlIdx + 1 - start);
    }
    start = nlIdx + 1;
    lastCompletedOffset = start;
  }

  const tail = fullBuf.subarray(lastCompletedOffset);
  if (tail.length > maxTailBytes) {
    throw new OversizedTailError(
      `Unfinished tail exceeds research limit: ${tail.length} > ${maxTailBytes} bytes`,
      { tailLength: tail.length, maxTailBytes }
    );
  }

  let eofBytes = null;
  let eofHash = null;
  if (tail.length > 0) {
    const tailClass = classifyObservationLineV2(tail);
    if (!tailClass.drop) {
      eofBytes = Buffer.from(tail);
      eofHash = sha256(tail);
    } else {
      droppedBytes += tail.length;
    }
  }

  const completeBytes = Buffer.concat(keptChunks);
  const projectedBytes = eofBytes ? Buffer.concat([completeBytes, eofBytes]) : completeBytes;
  const completedLfOffset = fullBuf.length - tail.length;

  const range = {
    from: '0',
    to: String(fullBuf.length),
    completedLfOffset: String(completedLfOffset),
    supersedesEof: null
  };

  const state = {
    category: 'observations',
    capturedRawSize: fullBuf.length,
    completedLfOffset,
    rawCarry: Buffer.from(tail),
    lastEofFragmentHash: eofHash
  };

  return {
    projectedBytes,
    completeBytes,
    eofBytes: eofBytes || Buffer.alloc(0),
    range,
    state,
    accounting: {
      readBytes: fullBuf.length,
      emittedBytes: projectedBytes.length,
      droppedBytes
    }
  };
}

function appendProjection({
  sourceFd,
  sourcePath,
  fromOffset,
  currentSize,
  rawCarry = Buffer.alloc(0),
  category,
  lastEofFragmentHash = null,
  maxTailBytes = DEFAULT_MAX_TAIL_BYTES,
  maxAllowedBytes = MAX_APPEND_BYTES
}) {
  if (typeof fromOffset !== 'number' || fromOffset < 0) {
    throw new TypeError(`Invalid fromOffset: ${fromOffset}`);
  }
  if (typeof currentSize !== 'number' || currentSize < 0) {
    throw new TypeError(`Invalid currentSize: ${currentSize}`);
  }
  if (currentSize < fromOffset) {
    throw new TruncatedSourceError(
      `Source file truncated: currentSize (${currentSize}) < fromOffset (${fromOffset})`,
      { currentSize, fromOffset }
    );
  }

  const bytesToRead = currentSize - fromOffset;
  if (bytesToRead === 0) {
    const completedLfOffset = currentSize - (rawCarry ? rawCarry.length : 0);
    return {
      projectedBytes: Buffer.alloc(0),
      completeBytes: Buffer.alloc(0),
      eofBytes: Buffer.alloc(0),
      range: {
        from: String(fromOffset),
        to: String(currentSize),
        completedLfOffset: String(completedLfOffset),
        supersedesEof: null
      },
      nextState: {
        category,
        capturedRawSize: currentSize,
        completedLfOffset,
        rawCarry: rawCarry || Buffer.alloc(0),
        lastEofFragmentHash
      },
      accounting: {
        readBytes: 0,
        emittedBytes: 0,
        droppedBytes: 0
      }
    };
  }

  const newBytes = Buffer.alloc(bytesToRead);
  let closeFd = false;
  let fd = sourceFd;

  if (fd === undefined || fd === null) {
    if (!sourcePath) throw new Error('sourceFd or sourcePath required for appendProjection');
    fd = fs.openSync(sourcePath, 'r');
    closeFd = true;
  }

  try {
    readExactBounded({
      fd,
      buffer: newBytes,
      offset: 0,
      length: bytesToRead,
      position: fromOffset,
      maxAllowedBytes
    });
  } finally {
    if (closeFd && fd !== undefined) {
      fs.closeSync(fd);
    }
  }

  if (category === 'care') {
    const completedLfOffset = currentSize;
    return {
      projectedBytes: newBytes,
      range: {
        from: String(fromOffset),
        to: String(currentSize),
        completedLfOffset: String(completedLfOffset),
        supersedesEof: null
      },
      nextState: {
        category: 'care',
        capturedRawSize: currentSize,
        completedLfOffset,
        rawCarry: Buffer.alloc(0),
        lastEofFragmentHash: null
      },
      accounting: {
        readBytes: bytesToRead,
        emittedBytes: newBytes.length,
        droppedBytes: 0
      }
    };
  }

  const prevCarry = Buffer.isBuffer(rawCarry) ? rawCarry : Buffer.alloc(0);
  const combined = prevCarry.length > 0 ? Buffer.concat([prevCarry, newBytes]) : newBytes;

  const keptChunks = [];
  let start = 0;
  let lastCompletedRelative = 0;
  let droppedBytes = 0;

  while (start < combined.length) {
    const nlIdx = combined.indexOf(LINE_FEED, start);
    if (nlIdx === -1) {
      break;
    }
    const segment = combined.subarray(start, nlIdx);
    const classification = classifyObservationLineV2(segment);
    if (!classification.drop) {
      keptChunks.push(combined.subarray(start, nlIdx + 1));
    } else {
      droppedBytes += (nlIdx + 1 - start);
    }
    start = nlIdx + 1;
    lastCompletedRelative = start;
  }

  const newCarry = combined.subarray(lastCompletedRelative);
  if (newCarry.length > maxTailBytes) {
    throw new OversizedTailError(
      `Unfinished tail line exceeds research limit: ${newCarry.length} > ${maxTailBytes} bytes`,
      { tailLength: newCarry.length, maxTailBytes }
    );
  }

  let eofBytes = null;
  let newEofHash = null;
  const supersedesEof = lastEofFragmentHash || null;

  if (newCarry.length > 0) {
    const tailClass = classifyObservationLineV2(newCarry);
    if (!tailClass.drop) {
      eofBytes = Buffer.from(newCarry);
      newEofHash = sha256(newCarry);
    } else {
      droppedBytes += newCarry.length;
      newEofHash = null;
    }
  }

  const completeBytes = Buffer.concat(keptChunks);
  const projectedBytes = eofBytes ? Buffer.concat([completeBytes, eofBytes]) : completeBytes;
  const completedLfOffset = currentSize - newCarry.length;

  const range = {
    from: String(fromOffset),
    to: String(currentSize),
    completedLfOffset: String(completedLfOffset),
    supersedesEof: supersedesEof ? String(supersedesEof) : null
  };

  const nextState = {
    category: 'observations',
    capturedRawSize: currentSize,
    completedLfOffset,
    rawCarry: Buffer.from(newCarry),
    lastEofFragmentHash: newEofHash
  };

  return {
    projectedBytes,
    completeBytes,
    eofBytes: eofBytes || Buffer.alloc(0),
    range,
    nextState,
    accounting: {
      readBytes: bytesToRead,
      emittedBytes: projectedBytes.length,
      droppedBytes
    }
  };
}

module.exports = {
  LINE_FEED,
  DEFAULT_MAX_TAIL_BYTES,
  MAX_APPEND_BYTES,
  sha256,
  readExactBounded,
  seedProjection,
  appendProjection
};
