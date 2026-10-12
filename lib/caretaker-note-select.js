'use strict';

const crypto = require('crypto');

function splitBufferLines(buf) {
  const lines = [];
  let start = 0;
  while (start < buf.length) {
    const newlineIndex = buf.indexOf(10, start);
    if (newlineIndex === -1) {
      lines.push(buf.subarray(start));
      break;
    }
    lines.push(buf.subarray(start, newlineIndex));
    start = newlineIndex + 1;
  }
  return lines;
}

function parseCaretakerLine(lineBytes, cryptoImpl) {
  const lineStr = lineBytes.toString('utf8');
  if (!lineStr.trim()) return null;

  let obs;
  try {
    obs = JSON.parse(lineStr);
  } catch (_) {
    return null;
  }

  if (obs && typeof obs === 'object' && !Array.isArray(obs) &&
      obs.type === 'caretaker_note' && typeof obs.note === 'string') {
    let isValidUtf8 = true;
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(lineBytes);
    } catch (_) {
      isValidUtf8 = false;
    }

    const line_sha256 = cryptoImpl.createHash('sha256').update(lineBytes).digest('hex');

    return {
      type: obs.type,
      timestamp: obs.timestamp,
      note: obs.note,
      line_sha256,
      rawLine: lineBytes,
      isValidUtf8
    };
  }

  return null;
}

function selectCaretakerNote(raw, cryptoImpl = crypto) {
  if (!raw || raw.length === 0) return null;
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');

  const lines = splitBufferLines(buf);
  for (let i = lines.length - 1; i >= 0; i--) {
    const candidate = parseCaretakerLine(lines[i], cryptoImpl);
    if (candidate) return candidate;
  }
  return null;
}

function selectCaretakerNoteFromCandidates(candidateLines, cryptoImpl = crypto) {
  if (!candidateLines || candidateLines.length === 0) return null;
  for (let i = candidateLines.length - 1; i >= 0; i--) {
    const candidate = parseCaretakerLine(candidateLines[i], cryptoImpl);
    if (candidate) return candidate;
  }
  return null;
}

module.exports = {
  selectCaretakerNote,
  selectCaretakerNoteFromCandidates,
  splitBufferLines
};
