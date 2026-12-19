'use strict';

// Decode one candidate at a time. Never re-encode an untouched span: it can
// include malformed UTF-8, line separators and an unterminated final record.
function correctRestorePaths(buffer, file, rewrites, correctLegacyJsonPaths) {
  const lines = /\.jsonl$/i.test(file);
  const corrections = [];
  const chunks = [];
  let untouched = 0;
  let start = 0;
  let line = 1;
  while (start < buffer.length) {
    const newline = lines ? buffer.indexOf(10, start) : -1;
    const end = newline < 0 ? buffer.length : newline;
    const raw = buffer.subarray(start, end);
    const text = raw.toString('utf8');
    if (text.trim() && Buffer.from(text).equals(raw) && (!lines || validRecord(text))) {
      const result = correctLegacyJsonPaths(text, rewrites);
      if (result.text !== text) {
        chunks.push(buffer.subarray(untouched, start), Buffer.from(result.text));
        untouched = end;
        for (const correction of result.corrections) {
          corrections.push({ ...correction, file, ...(lines ? { line } : {}) });
        }
      }
    }
    start = end + 1;
    line++;
  }
  if (!chunks.length) return { buffer, corrections };
  chunks.push(buffer.subarray(untouched));
  return { buffer: Buffer.concat(chunks), corrections };
}

function validRecord(text) {
  try { JSON.parse(text); return true; }
  catch { return false; }
}

module.exports = { correctRestorePaths };
