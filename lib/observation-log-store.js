'use strict';

// Durable, byte-preserving observation-log primitives (issue #238 PR4B0).
//
// Every production writer of a `${date}-observations.jsonl` file goes through this store so that:
//   * mutations happen under the shared cross-process observation lock (lib/observation-lock.js),
//     the same lock the Python CV analyzer holds — so concurrent writers never lose or duplicate
//     care records;
//   * appends use one O_APPEND write + fsync (repairing a missing final newline first) and fsync the
//     parent directory when they create the file;
//   * rewrites/deletes go through a unique 0600 sibling temp + fsync + atomic rename + parent-dir
//     fsync, and UNTOUCHED lines (including blank and non-UTF-8/malformed lines) are carried through
//     verbatim at the byte level — only changed entries are re-serialized;
//   * a no-op transform leaves the file byte-for-byte unchanged.
//
// The store never runs CV/LLM/report work; callers must keep their `map`/`decide` callbacks to
// bounded, synchronous record shaping so the lock is held only briefly.

const fsDefault = require('fs');
const path = require('path');
const crypto = require('crypto');
const { withObservationLock } = require('./observation-lock');

const NEWLINE = 0x0a;
const NEWLINE_BUFFER = Buffer.from('\n');

// Sentinel returned by a rewrite `map` callback to drop the current entry's line entirely.
const REMOVE = Symbol('observation-log-store.REMOVE');

// Split a raw JSONL buffer into its line bodies plus whether it ended with a newline, at the byte
// level so non-UTF-8 bytes survive. Mirrors `content.split('\n')` semantics without decoding: the
// trailing newline is represented by `hadTrailingNewline` rather than a trailing empty element.
function splitJsonlBuffer(buf) {
  if (!buf || buf.length === 0) return { body: [], hadTrailingNewline: false };
  const body = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === NEWLINE) {
      body.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  const hadTrailingNewline = start === buf.length;
  if (!hadTrailingNewline) body.push(buf.subarray(start));
  return { body, hadTrailingNewline };
}

// Rejoin line bodies with '\n' separators, re-adding a single trailing newline when requested.
function joinJsonlBody(body, trailingNewline) {
  if (body.length === 0) return Buffer.alloc(0);
  const parts = [];
  body.forEach((line, index) => {
    if (index > 0) parts.push(NEWLINE_BUFFER);
    parts.push(line);
  });
  if (trailingNewline) parts.push(NEWLINE_BUFFER);
  return Buffer.concat(parts);
}

function isBlankLine(buf) {
  return buf.toString('utf8').trim() === '';
}

function parseLineEntry(buf) {
  if (isBlankLine(buf)) return null;
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (_) {
    return null;
  }
}

function createObservationLogStore(deps = {}) {
  const fs = deps.fs || fsDefault;
  const withLock = deps.withObservationLock || withObservationLock;
  // The lock must operate on the SAME filesystem as the store's IO, so a caller that injects a
  // non-real fs (tests, demo workspaces) gets a lock on that fs rather than the real disk.
  const lockOptions = { fsImpl: fs, ...deps.lockOptions };

  function observationFilePath(observationsDir, fileName) {
    return path.join(path.resolve(observationsDir), fileName);
  }

  // Best-effort parent-directory fsync so a create/rename/unlink is durable across a crash. A few
  // filesystems reject fsync on a directory fd (EINVAL/EISDIR/ENOTSUP/EPERM); those are the only
  // errors swallowed — a real IO failure still propagates.
  function fsyncDirectory(dir) {
    let fd;
    try {
      fd = fs.openSync(dir, 'r');
      fs.fsyncSync(fd);
    } catch (err) {
      if (!['EINVAL', 'EISDIR', 'ENOTSUP', 'EPERM', 'EACCES'].includes(err.code)) throw err;
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch (_) {}
      }
    }
  }

  // One strict stat decides BOTH whether the file already exists and whether the append needs a
  // separator. Existence is derived from the SAME stat as the tail read so a non-ENOENT stat error
  // (EIO/EACCES/…) can never be silently converted to "absent" (as fs.existsSync would), which would
  // skip the missing-newline repair and concatenate a new entry onto a partial line. Only a genuinely
  // absent file (ENOENT) reads as not-yet-existing; every other error fails closed by propagating.
  function observationTailState(obsFile) {
    let size;
    try {
      size = fs.statSync(obsFile).size;
    } catch (err) {
      if (err.code === 'ENOENT') return { existed: false, needsSeparator: false };
      throw err;
    }
    if (size === 0) return { existed: true, needsSeparator: false };
    let fd;
    try {
      fd = fs.openSync(obsFile, 'r');
      const one = Buffer.alloc(1);
      fs.readSync(fd, one, 0, 1, size - 1);
      return { existed: true, needsSeparator: one[0] !== NEWLINE };
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch (_) {}
      }
    }
  }

  // Write a whole buffer to a fd, failing closed on a short write so a partial line can never be
  // reported as a successful append/rewrite.
  function writeAll(fd, buffer) {
    const written = fs.writeSync(fd, buffer, 0, buffer.length, null);
    if (written !== buffer.length) {
      throw Object.assign(new Error(`Short observation-log write: ${written}/${buffer.length} bytes`), { code: 'OBSERVATION_SHORT_WRITE' });
    }
  }

  // Append `entries` in one O_APPEND write + fsync, repairing a missing final newline on the current
  // tail first, and fsync the parent directory when this call creates the file. Assumes the lock is
  // already held (used by appendObservationEntry / conditionalAppendObservationEntry).
  function appendLocked(observationsDir, fileName, entries) {
    const obsFile = observationFilePath(observationsDir, fileName);
    const dir = path.dirname(obsFile);
    fs.mkdirSync(dir, { recursive: true });
    const { existed, needsSeparator } = observationTailState(obsFile);
    const chunks = [];
    if (needsSeparator) chunks.push(NEWLINE_BUFFER);
    for (const entry of entries) chunks.push(Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8'));
    const payload = Buffer.concat(chunks);
    const fd = fs.openSync(obsFile, 'a', 0o600);
    try {
      writeAll(fd, payload);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (!existed) fsyncDirectory(dir);
    return { appended: entries.length };
  }

  async function appendObservationEntry(observationsDir, fileName, entry, options = {}) {
    return withLock(observationsDir, fileName, () => appendLocked(observationsDir, fileName, [entry]), { ...lockOptions, ...options });
  }

  // Re-read the current file under the lock, let `decide(entries, rawBuffer)` choose whether to
  // append, and (if so) append atomically in the same critical section — the race-free check-and-
  // append needed for dedup writers. `decide` returns `{ append: entry|entry[] , result? }` or a
  // falsy/`{ result }` value to skip. Returns `decide`'s `result` (or a default summary).
  async function conditionalAppendObservationEntry(observationsDir, fileName, decide, options = {}) {
    return withLock(observationsDir, fileName, () => {
      const obsFile = observationFilePath(observationsDir, fileName);
      const raw = fs.existsSync(obsFile) ? fs.readFileSync(obsFile) : Buffer.alloc(0);
      const entries = splitJsonlBuffer(raw).body.map(parseLineEntry).filter(entry => entry !== null);
      const decision = decide(entries, raw) || {};
      if (decision.append === undefined || decision.append === null) {
        return decision.result !== undefined ? decision.result : { appended: 0, skipped: true };
      }
      const toAppend = Array.isArray(decision.append) ? decision.append : [decision.append];
      appendLocked(observationsDir, fileName, toAppend);
      return decision.result !== undefined ? decision.result : { appended: toAppend.length };
    }, { ...lockOptions, ...options });
  }

  function durableReplace(obsFile, content) {
    const dir = path.dirname(obsFile);
    fs.mkdirSync(dir, { recursive: true });
    const temp = `${obsFile}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    let fd;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      writeAll(fd, content);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temp, obsFile);
    } catch (err) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch (_) {}
      }
      try { fs.unlinkSync(temp); } catch (_) {}
      throw err;
    }
    fsyncDirectory(dir);
  }

  // Byte-preserving rewrite: under the lock, map each parsed entry to a replacement object, `REMOVE`,
  // or `null`/`undefined` (keep verbatim). Blank/malformed lines are always kept verbatim. Optionally
  // append new entries and/or delete the file when only blank lines remain. A no-op leaves bytes
  // untouched. Returns `{ changed, deleted }`.
  async function rewriteObservationEntries(observationsDir, fileName, spec = {}, options = {}) {
    const { map, validate, appendEntries = [], deleteWhenEmpty = false } = spec;
    return withLock(observationsDir, fileName, () => {
      const obsFile = observationFilePath(observationsDir, fileName);
      const raw = fs.existsSync(obsFile) ? fs.readFileSync(obsFile) : Buffer.alloc(0);
      const { body, hadTrailingNewline } = splitJsonlBuffer(raw);
      const entries = body.map(parseLineEntry).filter(entry => entry !== null);
      if (validate) validate(entries);
      const nextBody = [];
      let changed = false;
      for (const line of body) {
        const entry = parseLineEntry(line);
        if (entry === null) { nextBody.push(line); continue; }
        const decision = map ? map(entry) : null;
        if (decision === REMOVE) { changed = true; continue; }
        if (decision !== null && decision !== undefined) {
          nextBody.push(Buffer.from(JSON.stringify(decision), 'utf8'));
          changed = true;
        } else {
          nextBody.push(line);
        }
      }
      let appended = false;
      for (const entry of appendEntries) {
        nextBody.push(Buffer.from(JSON.stringify(entry), 'utf8'));
        changed = true;
        appended = true;
      }
      if (!changed) return { changed: false, deleted: false };
      const dir = path.dirname(obsFile);
      if (deleteWhenEmpty && nextBody.every(isBlankLine)) {
        if (fs.existsSync(obsFile)) {
          fs.unlinkSync(obsFile);
          fsyncDirectory(dir);
        }
        return { changed: true, deleted: true };
      }
      durableReplace(obsFile, joinJsonlBody(nextBody, hadTrailingNewline || appended));
      return { changed: true, deleted: false };
    }, { ...lockOptions, ...options });
  }

  // Single locked upsert: under ONE lock hold, replace the first entry matching `match(entry)` with
  // `replacement(entry)`, or — when none match and `appendWhenMissing` is provided — append it. This
  // closes the update-or-append race where a concurrent writer could insert the target between a
  // separate rewrite and append (producing a duplicate). Untouched lines are preserved verbatim.
  async function upsertObservationEntry(observationsDir, fileName, spec = {}, options = {}) {
    const { match, replacement, appendWhenMissing = null, validate } = spec;
    return withLock(observationsDir, fileName, () => {
      const obsFile = observationFilePath(observationsDir, fileName);
      const raw = fs.existsSync(obsFile) ? fs.readFileSync(obsFile) : Buffer.alloc(0);
      const { body, hadTrailingNewline } = splitJsonlBuffer(raw);
      const entries = body.map(parseLineEntry).filter(entry => entry !== null);
      if (validate) validate(entries);
      const nextBody = [];
      let replaced = false;
      for (const line of body) {
        const entry = parseLineEntry(line);
        if (!replaced && entry !== null && match(entry)) {
          nextBody.push(Buffer.from(JSON.stringify(replacement(entry)), 'utf8'));
          replaced = true;
        } else {
          nextBody.push(line);
        }
      }
      let appended = false;
      if (!replaced && appendWhenMissing !== null && appendWhenMissing !== undefined) {
        nextBody.push(Buffer.from(JSON.stringify(appendWhenMissing), 'utf8'));
        appended = true;
      }
      if (!replaced && !appended) return { replaced: false, appended: false };
      durableReplace(obsFile, joinJsonlBody(nextBody, hadTrailingNewline || appended));
      return { replaced, appended };
    }, { ...lockOptions, ...options });
  }

  // Durably replace an entire observation file's bytes under the shared lock (used by backup restore,
  // which substitutes archived bytes wholesale). `revalidate(currentBuffer|null)` runs under the lock
  // before the write; returning false aborts the replace (e.g. a preview-hash conflict) and reports
  // `{ replaced: false, conflict: true }`. A missing target reads as `null`.
  async function replaceObservationFile(observationsDir, fileName, contentBuffer, options = {}) {
    const { revalidate } = options;
    return withLock(observationsDir, fileName, () => {
      const obsFile = observationFilePath(observationsDir, fileName);
      if (typeof revalidate === 'function') {
        const current = fs.existsSync(obsFile) ? fs.readFileSync(obsFile) : null;
        if (!revalidate(current)) return { replaced: false, conflict: true };
      }
      durableReplace(obsFile, Buffer.isBuffer(contentBuffer) ? contentBuffer : Buffer.from(contentBuffer));
      return { replaced: true, conflict: false };
    }, { ...lockOptions, ...options });
  }

  // Composite callers acquire every observation lock in lexical order, while their higher-level
  // transaction/occupancy lock is already held.  The callback must be bounded and synchronous.
  async function withObservationFilesLocked(observationsDir, fileNames, fn, options = {}) {
    const names = [...new Set(fileNames)].sort();
    const acquire = index => index === names.length
      ? fn()
      : withLock(observationsDir, names[index], () => acquire(index + 1), { ...lockOptions, ...options });
    return acquire(0);
  }

  return {
    REMOVE,
    appendObservationEntry,
    conditionalAppendObservationEntry,
    rewriteObservationEntries,
    upsertObservationEntry,
    replaceObservationFile,
    withObservationFilesLocked,
    durableReplace
  };
}

module.exports = {
  REMOVE,
  splitJsonlBuffer,
  joinJsonlBody,
  parseLineEntry,
  createObservationLogStore
};
