'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { addAbortSignal } = require('stream');
const { withObservationLock } = require('./observation-lock');
const { isPathInside } = require('./auth-data-protection');
const { createObservationLineFilterTransformV2 } = require('./backup-export-line-filter');

const BACKUP_EXPORT_SOURCE_UNSAFE_CODE = 'BACKUP_EXPORT_SOURCE_UNSAFE';
const OBSERVATION_SOURCE_CHANGED_CODE = 'OBSERVATION_SOURCE_CHANGED';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const STAGED_FILE_MODE = 0o600;

function assertDescriptorInsideNotesDir(fd, notesDir, fsImpl = fs) {
  const resolvedNotesDir = fsImpl.realpathSync(notesDir);
  const resolvedSource = fsImpl.realpathSync(`/proc/self/fd/${fd}`);
  if (isPathInside(resolvedNotesDir, resolvedSource)) return;
  const err = new Error('Backup export source resolved outside NOTES_DIR.');
  err.code = BACKUP_EXPORT_SOURCE_UNSAFE_CODE;
  throw err;
}

function readRegularFileBuffer(filePath, notesDir, fsImpl = fs, onDescriptorStat = null) {
  const fd = fsImpl.openSync(filePath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
  try {
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile()) {
      const err = new Error(`Backup export source path "${filePath}" is no longer a regular file.`);
      err.code = BACKUP_EXPORT_SOURCE_UNSAFE_CODE;
      throw err;
    }
    assertDescriptorInsideNotesDir(fd, notesDir, fsImpl);
    // Default v1 behavior is byte-identical to the historical single readFileSync(fd).
    if (typeof onDescriptorStat !== 'function') {
      return fsImpl.readFileSync(fd);
    }
    // Bounded v2 behavior: the callback inspects the exact opened descriptor's fstat and either
    // accepts (returning the captured size S) or throws a quota error before any buffer is
    // allocated. The read then reads EXACTLY S bytes from the same descriptor via positional
    // readSync, so a source that appends after the stat can never grow the allocation or leak
    // appended tail bytes into the archive. A short read (the file truncated below S between the
    // stat and the read) fails closed.
    onDescriptorStat(stat);
    const size = stat.size;
    if (!(size >= 0)) {
      const err = new Error(`Backup export source path "${filePath}" reported an invalid captured size.`);
      err.code = BACKUP_EXPORT_SOURCE_UNSAFE_CODE;
      throw err;
    }
    if (size === 0) return Buffer.alloc(0);
    const buffer = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const bytesRead = fsImpl.readSync(fd, buffer, offset, size - offset, offset);
      if (bytesRead === 0) {
        const err = new Error('Backup export source shrank during bounded read.');
        err.code = OBSERVATION_SOURCE_CHANGED_CODE;
        throw err;
      }
      offset += bytesRead;
    }
    return buffer;
  } finally {
    fsImpl.closeSync(fd);
  }
}

function openRegularFileReadStream(filePath, notesDir, fsImpl = fs) {
  const fd = fsImpl.openSync(filePath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
  try {
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Backup export source path "${filePath}" is no longer a regular file.`);
    }
    assertDescriptorInsideNotesDir(fd, notesDir, fsImpl);
    return fsImpl.createReadStream(null, { fd, autoClose: true });
  } catch (err) {
    fsImpl.closeSync(fd);
    throw err;
  }
}

async function openAndVerifyObservationDescriptor(filePath, notesDir, { withLock = withObservationLock, fsImpl = fs } = {}) {
  const observationsDir = path.dirname(filePath);
  const fileName = path.basename(filePath);
  let fd = null;
  let initialSize = 0;

  await withLock(observationsDir, fileName, async () => {
    try {
      fd = fsImpl.openSync(filePath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
    } catch (err) {
      if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) {
        const unsafeErr = new Error(`Backup export observation source "${filePath}" is a symbolic link.`);
        unsafeErr.code = BACKUP_EXPORT_SOURCE_UNSAFE_CODE;
        throw unsafeErr;
      }
      throw err;
    }
    try {
      const stat = fsImpl.fstatSync(fd);
      if (!stat.isFile()) {
        const err = new Error(`Backup export observation source "${filePath}" is not a regular file.`);
        err.code = BACKUP_EXPORT_SOURCE_UNSAFE_CODE;
        throw err;
      }
      assertDescriptorInsideNotesDir(fd, notesDir, fsImpl);
      initialSize = stat.size;
    } catch (err) {
      fsImpl.closeSync(fd);
      fd = null;
      throw err;
    }
  });

  return { fd, initialSize };
}

function streamObservationToScratch({ rawStream, initialSize, scratchPath, fsImpl = fs, verifySourceEnd = null, onDescriptorStat = null, onOutputBytes = null }) {
  return new Promise((resolve, reject) => {
    let dest;
    try {
      dest = fsImpl.createWriteStream(scratchPath, { flags: 'wx', mode: STAGED_FILE_MODE });
    } catch (err) {
      rawStream.destroy();
      return reject(err);
    }

    const rawHash = crypto.createHash('sha256');
    let rawBytesRead = 0;
    const outHash = crypto.createHash('sha256');
    let outBytesWritten = 0;
    let capturedStats = null;

    const transform = createObservationLineFilterTransformV2({
      onStats: stats => { capturedStats = stats; }
    });

    let settled = false;
    let failureErr = null;
    let opened = false;

    dest.on('open', () => { opened = true; });

    function fail(err) {
      if (settled) return;
      settled = true;
      failureErr = err;
      rawStream.destroy();
      transform.destroy();
      dest.destroy();
    }

    rawStream.on('data', chunk => {
      rawBytesRead += chunk.length;
      rawHash.update(chunk);
    });
    rawStream.on('error', fail);
    transform.on('error', fail);
    dest.on('error', fail);

    dest.on('close', () => {
      if (!settled) {
        // End-of-read verification is UNCONDITIONAL whenever the caller supplies an exact-fd
        // verifier (every production v2 snapshot does): a truncation below the captured
        // initialSize must surface even when the read stream already delivered the earlier
        // bytes. The optional onDescriptorStat hook is observation/fault-injection only and can
        // never disable this guard. Standalone callers of this exported helper that pass no
        // verifier retain the byte-count fallback.
        let shrinkErr = null;
        if (typeof verifySourceEnd === 'function') {
          try {
            const finalStat = verifySourceEnd();
            if (typeof onDescriptorStat === 'function') onDescriptorStat(finalStat);
            // Unconditional end-of-read size guard: the source must still be at least the
            // captured initialSize. A truncation below S is surfaced even though [0,S) bytes
            // were already delivered to the transform.
            if (finalStat && finalStat.size < initialSize) {
              shrinkErr = Object.assign(new Error('Observation file shrank during export read.'), { code: OBSERVATION_SOURCE_CHANGED_CODE });
            }
          } catch (err) {
            shrinkErr = err;
          }
        }
        if (!shrinkErr && rawBytesRead < initialSize) {
          shrinkErr = Object.assign(new Error('Observation file shrank during export read.'), { code: OBSERVATION_SOURCE_CHANGED_CODE });
        }
        if (shrinkErr) {
          settled = true;
          failureErr = shrinkErr;
          // Tear down both halves of the pipeline before rejecting so a bounded read stream
          // that does not own its fd (autoClose:false) cannot later close the descriptor the
          // caller is about to release, and no partial scratch file survives.
          rawStream.destroy();
          transform.destroy();
          if (opened) {
            try { fsImpl.unlinkSync(scratchPath); } catch (_) {}
          }
          return reject(shrinkErr);
        }
        settled = true;
        const source_sha256 = rawHash.digest('hex');
        const sha256 = outHash.digest('hex');
        const empty = outBytesWritten === 0;
        if (empty && opened) {
          try { fsImpl.unlinkSync(scratchPath); } catch (_) {}
        }
        resolve({
          size: outBytesWritten,
          sha256: empty ? null : sha256,
          source_size: rawBytesRead,
          source_sha256,
          candidate_filter: capturedStats,
          scratchPath,
          empty
        });
        return;
      }
      if (opened) {
        try { fsImpl.unlinkSync(scratchPath); } catch (_) {}
      }
      reject(failureErr);
    });

    transform.on('data', chunk => {
      outBytesWritten += chunk.length;
      outHash.update(chunk);
      // Optional per-chunk bound on retained output. A throw is routed through fail() so the
      // partial scratch file is cleaned up and the error is surfaced exactly like any other
      // staging failure. v1/legacy callers omit it and see no change.
      if (typeof onOutputBytes === 'function') {
        try {
          onOutputBytes(outBytesWritten);
        } catch (assertErr) {
          fail(assertErr);
        }
      }
    });

    rawStream.pipe(transform).pipe(dest);
  });
}

async function snapshotObservationLogToFile({ filePath, notesDir, scratchPath, withLock = withObservationLock, fsImpl = fs, onDescriptorStat = null, onOutputBytes = null, signal }) {
  if (signal?.aborted) throw Object.assign(new Error('Backup export cancelled.'), { code: 'BACKUP_EXPORT_CANCELLED' });
  const { fd, initialSize } = await openAndVerifyObservationDescriptor(filePath, notesDir, { withLock, fsImpl });

  if (initialSize === 0) {
    fsImpl.closeSync(fd);
    return {
      size: 0,
      sha256: null,
      source_size: 0,
      source_sha256: EMPTY_SHA256,
      candidate_filter: { dropped_rows: 0, unclassified: { oversize: 0, invalid_utf8: 0, unparseable: 0 } },
      scratchPath,
      empty: true
    };
  }

  // The read stream never owns the descriptor (autoClose:false): the exact verified fd stays
  // open through the whole read so the end-of-read verification below can stat it once more and
  // catch a truncation that happened *after* the bounded [0,S) bytes were read. This guard is
  // unconditional on the production path; the optional onDescriptorStat hook is only an
  // observation/fault-injection seam and cannot switch it off. The descriptor is released
  // exactly once, in the finally below, on every path.
  let rawStream;
  try {
    rawStream = fsImpl.createReadStream(null, {
      fd,
      start: 0,
      end: initialSize - 1,
      autoClose: false
    });
  } catch (err) {
    fsImpl.closeSync(fd);
    throw err;
  }

  // Node's fs.ReadStream with autoClose:false does NOT close the descriptor at natural EOF, but
  // it DOES close it when the stream is destroyed (the error/fail path). Track that so the
  // descriptor is released exactly once on every path and a destroyed stream is never
  // double-closed.
  let fdReleasedByStream = false;
  const sourceClosed = new Promise(resolve => {
    rawStream.once('close', () => { fdReleasedByStream = true; resolve(); });
  });

  let primaryErr = null;
  try {
    if (signal) addAbortSignal(signal, rawStream);
    return await streamObservationToScratch({
      rawStream,
      initialSize,
      scratchPath,
      fsImpl,
      onOutputBytes,
      verifySourceEnd: () => fsImpl.fstatSync(fd),
      onDescriptorStat
    });
  } catch (err) {
    primaryErr = err;
    throw err;
  } finally {
    // Explicit destroy closes even an autoClose:false ReadStream asynchronously. Wait for that
    // close before allowing another operation to reuse its fd; a synchronous second close here
    // can otherwise close an unrelated file opened by the next snapshot.
    if (rawStream.destroyed && !fdReleasedByStream) await sourceClosed;
    if (!fdReleasedByStream) {
      rawStream.fd = null;
      try {
        fsImpl.closeSync(fd);
      } catch (closeErr) {
        if (primaryErr) {
          const combined = new AggregateError([primaryErr, closeErr], 'Observation snapshot failed and its descriptor close also failed.');
          combined.code = primaryErr.code || 'OBSERVATION_SNAPSHOT_FAILED';
          combined.cause = primaryErr;
          throw combined;
        }
        throw closeErr;
      }
    }
  }
}

module.exports = {
  BACKUP_EXPORT_SOURCE_UNSAFE_CODE,
  OBSERVATION_SOURCE_CHANGED_CODE,
  assertDescriptorInsideNotesDir,
  readRegularFileBuffer,
  openRegularFileReadStream,
  openAndVerifyObservationDescriptor,
  streamObservationToScratch,
  snapshotObservationLogToFile
};
