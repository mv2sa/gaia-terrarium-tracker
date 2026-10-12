'use strict';

const { Transform } = require('stream');
const { sightingTier } = require('./behavior-stats');

const LINE_FEED = 0x0a;
const MAX_CLASSIFY_BYTES = 1024 * 1024; // 1 MiB

const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isBlankBuffer(buf) {
  for (let i = 0; i < buf.length; i++) {
    const byte = buf[i];
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) {
      return false;
    }
  }
  return true;
}

// Shared helper extracting the candidate-only decision from sightingTier.
function isCandidateObservationValue(parsed) {
  try {
    return sightingTier(parsed) === 'candidate';
  } catch (_) {
    return false;
  }
}

// v1 keep/drop predicate: returns true if the decoded line should be kept under v1 rules.
function shouldKeepObservationLine(lineText) {
  if (!lineText.trim()) return false;
  try {
    return !isCandidateObservationValue(JSON.parse(lineText));
  } catch (_) {
    return true;
  }
}

// v2 line classifier: inspects raw bytes of one LF-delimited segment (without terminating LF)
// and returns { kind, drop }. Rejects non-byte inputs (null, undefined, string, etc.).
function classifyObservationLineV2(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    throw new TypeError('classifyObservationLineV2 requires a Buffer or Uint8Array.');
  }

  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);

  if (buf.length > MAX_CLASSIFY_BYTES) {
    return { kind: 'oversize', drop: false };
  }

  if (isBlankBuffer(buf)) {
    return { kind: 'blank', drop: false };
  }

  try {
    fatalUtf8Decoder.decode(buf);
  } catch (_) {
    return { kind: 'invalid_utf8', drop: false };
  }

  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (_) {
    return { kind: 'unparseable', drop: false };
  }

  if (isCandidateObservationValue(parsed)) {
    return { kind: 'candidate', drop: true };
  }

  return { kind: 'kept', drop: false };
}

// Returns a v1 Transform stream (unchanged behavior, tested against historical fixtures).
function createObservationLineFilterTransform() {
  let carry = Buffer.alloc(0);

  function emitLineIfKept(lineBuffer, push) {
    const lineText = lineBuffer.toString('utf8');
    if (shouldKeepObservationLine(lineText)) push(Buffer.from(`${lineText}\n`, 'utf8'));
  }

  return new Transform({
    transform(chunk, _encoding, callback) {
      const buffer = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let start = 0;
      for (;;) {
        const newlineIndex = buffer.indexOf(LINE_FEED, start);
        if (newlineIndex === -1) break;
        emitLineIfKept(buffer.subarray(start, newlineIndex), bytes => this.push(bytes));
        start = newlineIndex + 1;
      }
      carry = buffer.subarray(start);
      callback();
    },
    flush(callback) {
      emitLineIfKept(carry, bytes => this.push(bytes));
      carry = Buffer.alloc(0);
      callback();
    }
  });
}

// Returns a v2 Transform stream that preserves raw bytes of all kept lines and terminators,
// dropping only candidate rows and their own terminating LF. Bounded memory with pass-through
// streaming for lines exceeding MAX_CLASSIFY_BYTES.
function createObservationLineFilterTransformV2({ onStats } = {}) {
  let carry = Buffer.alloc(0);
  let inOversize = false;
  let droppedRows = 0;
  let oversizeCount = 0;
  let invalidUtf8Count = 0;
  let unparseableCount = 0;

  function recordClassification(result) {
    if (result.drop) {
      droppedRows += 1;
    } else if (result.kind === 'oversize') {
      oversizeCount += 1;
    } else if (result.kind === 'invalid_utf8') {
      invalidUtf8Count += 1;
    } else if (result.kind === 'unparseable') {
      unparseableCount += 1;
    }
  }

  return new Transform({
    transform(chunk, _encoding, callback) {
      let buffer = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      carry = Buffer.alloc(0);

      if (inOversize) {
        const newlineIndex = buffer.indexOf(LINE_FEED);
        if (newlineIndex === -1) {
          this.push(buffer);
          return callback();
        }
        this.push(buffer.subarray(0, newlineIndex + 1));
        buffer = buffer.subarray(newlineIndex + 1);
        inOversize = false;
      }

      let start = 0;
      for (;;) {
        const newlineIndex = buffer.indexOf(LINE_FEED, start);
        if (newlineIndex === -1) {
          const remaining = buffer.subarray(start);
          if (remaining.length > MAX_CLASSIFY_BYTES) {
            oversizeCount += 1;
            inOversize = true;
            this.push(remaining);
            carry = Buffer.alloc(0);
          } else {
            carry = remaining;
          }
          break;
        }

        const segment = buffer.subarray(start, newlineIndex);
        const result = classifyObservationLineV2(segment);
        recordClassification(result);
        if (!result.drop) {
          this.push(buffer.subarray(start, newlineIndex + 1));
        }
        start = newlineIndex + 1;
      }

      callback();
    },

    flush(callback) {
      if (inOversize) {
        inOversize = false;
      } else if (carry.length > 0) {
        const result = classifyObservationLineV2(carry);
        recordClassification(result);
        if (!result.drop) {
          this.push(carry);
        }
        carry = Buffer.alloc(0);
      }

      if (typeof onStats === 'function') {
        const stats = Object.freeze({
          dropped_rows: droppedRows,
          unclassified: Object.freeze({
            oversize: oversizeCount,
            invalid_utf8: invalidUtf8Count,
            unparseable: unparseableCount
          })
        });
        try {
          onStats(stats);
        } catch (err) {
          return callback(err);
        }
      }

      callback();
    }
  });
}

module.exports = {
  MAX_CLASSIFY_BYTES,
  isCandidateObservationValue,
  classifyObservationLineV2,
  createObservationLineFilterTransformV2,
  shouldKeepObservationLine,
  createObservationLineFilterTransform
};
