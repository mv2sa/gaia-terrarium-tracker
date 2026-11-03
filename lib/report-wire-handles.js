'use strict';

const crypto = require('crypto');
const { assertProcFdPath } = require('./resident-care-anchor');
const { DEFAULT_DECODED_LIMIT } = require('./report-artifact-codec');

const BRANDED_WIRE_HANDLES = new WeakSet();

function reportError(code, message, status = 503, cause = undefined) {
  const fullCode = code.startsWith('REPORT_') ? code : `REPORT_${code}`;
  const msg = message ? `${fullCode}: ${message}` : fullCode;
  const err = new Error(msg);
  err.code = fullCode;
  err.status = status;
  if (cause !== undefined) {
    err.cause = cause;
  }
  return err;
}

function isBrandedWireHandle(obj) {
  return Boolean(obj && typeof obj === 'object' && BRANDED_WIRE_HANDLES.has(obj));
}

function resolveLimit(value, defaultValue, name) {
  if (value === undefined) return defaultValue;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw reportError('SAVE_FAILED', `${name} must be a positive safe integer.`);
  }
  return value;
}

function waitForDrainOrClose(res) {
  if (!res || res.destroyed || res.writableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    const onSettled = () => {
      res.removeListener('drain', onSettled);
      res.removeListener('close', onSettled);
      res.removeListener('finish', onSettled);
      res.removeListener('error', onSettled);
      resolve();
    };

    res.once('drain', onSettled);
    res.once('close', onSettled);
    res.once('finish', onSettled);
    res.once('error', onSettled);
  });
}

function endResponse(res) {
  if (res.destroyed || res.writableEnded) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const settled = error => {
      res.removeListener('finish', done);
      res.removeListener('close', done);
      res.removeListener('error', failed);
      if (error) reject(error);
      else resolve();
    };
    const done = () => settled();
    const failed = error => settled(error);
    res.once('finish', done);
    res.once('close', done);
    res.once('error', failed);
    try { res.end(error => settled(error)); }
    catch (error) { settled(error); }
  });
}

function validatePreparedWireManifest(manifest, expect, maxDecodedBytes, maxWireBytes) {
  if (!manifest || typeof manifest !== 'object') {
    throw reportError('SAVE_FAILED', 'Invalid manifest for prepared wire.');
  }

  const { wire, scopeId, reportId } = manifest;

  if (typeof scopeId !== 'string' || !scopeId.trim() ||
      scopeId === '.' || scopeId === '..' || /[\\/\0]/.test(scopeId)) {
    throw reportError('SAVE_FAILED', 'Invalid scopeId in manifest.');
  }
  if (expect?.scopeId !== undefined && scopeId !== expect.scopeId) {
    throw reportError('SAVE_FAILED', `Scope mismatch: expected ${expect.scopeId}, got ${scopeId}`);
  }

  if (reportId !== null && (typeof reportId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(reportId))) {
    throw reportError('SAVE_FAILED', 'Invalid reportId in manifest.');
  }
  if (expect?.reportId !== undefined && reportId !== expect.reportId) {
    throw reportError('SAVE_FAILED', `ReportId mismatch: expected ${expect.reportId}, got ${reportId}`);
  }

  const effectiveWireLimit = resolveLimit(
    maxWireBytes !== undefined ? maxWireBytes : maxDecodedBytes,
    DEFAULT_DECODED_LIMIT,
    'maxWireBytes'
  );

  if (!wire || typeof wire !== 'object') {
    throw reportError('SAVE_FAILED', 'Manifest missing wire specification.');
  }
  if (wire.name !== 'wire.json') {
    throw reportError('SAVE_FAILED', 'Wire artifact must be named wire.json.');
  }
  if (!Number.isSafeInteger(wire.size) || wire.size <= 0) {
    throw reportError('SAVE_FAILED', 'Invalid wire size in manifest.');
  }
  if (wire.size > effectiveWireLimit) {
    throw reportError('SAVE_TOO_LARGE', 'Wire size exceeds maximum limit.');
  }
  if (typeof wire.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(wire.sha256)) {
    throw reportError('SAVE_FAILED', 'Invalid wire sha256 checksum.');
  }
}

async function openAnchoredWireFile(fs, path, spoolDir, wireName) {
  const fsp = fs.promises;
  if (typeof spoolDir !== 'string' || !spoolDir.trim()) {
    throw reportError('SAVE_FAILED', 'Valid spoolDir is required.');
  }
  const resolvedSpool = path.resolve(spoolDir);
  if (resolvedSpool !== spoolDir) {
    throw reportError('SAVE_FAILED', 'spoolDir must be canonical.');
  }
  try {
    if (fs.realpathSync(resolvedSpool) !== resolvedSpool) {
      throw reportError('SAVE_FAILED', 'spoolDir must not be a symlink.');
    }
  } catch (err) {
    throw reportError('SAVE_FAILED', 'spoolDir cannot be resolved.', 503, err);
  }

  let spoolDirHandle;
  try {
    spoolDirHandle = await fsp.open(
      resolvedSpool,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
    );
  } catch (err) {
    throw reportError('SAVE_FAILED', 'Cannot open spool directory descriptor.', 503, err);
  }

  let spoolDirStat;
  try {
    spoolDirStat = await spoolDirHandle.stat();
    if (typeof spoolDirStat.isDirectory !== 'function' || !spoolDirStat.isDirectory() ||
        (spoolDirStat.mode & 0o077) !== 0) {
      throw reportError('SAVE_FAILED', 'Spool directory is unsafe.');
    }
    assertProcFdPath(fs, spoolDirHandle.fd, resolvedSpool, 'REPORT');
  } catch (err) {
    await spoolDirHandle.close();
    throw err;
  }

  const procWirePath = `/proc/self/fd/${spoolDirHandle.fd}/${wireName}`;
  let fileHandle;
  try {
    fileHandle = await fsp.open(
      procWirePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
  } catch (err) {
    await spoolDirHandle.close();
    throw reportError('SAVE_FAILED', 'Cannot open wire file.', 503, err);
  } finally {
    try { await spoolDirHandle.close(); } catch (_) {}
  }

  return { fileHandle, spoolDirStat, resolvedSpool };
}

async function verifyAnchoredWireFile(fs, path, fileHandle, spoolDirStat, resolvedSpool, wire) {
  const stat = await fileHandle.stat();
  if (typeof stat.isFile !== 'function' || !stat.isFile() ||
      (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      String(stat.dev) !== String(spoolDirStat.dev)) {
    throw reportError('SAVE_FAILED', 'Wire file is unsafe.');
  }
  if (stat.size !== wire.size) {
    throw reportError('SAVE_FAILED', 'Wire file size mismatch.');
  }
  assertProcFdPath(fs, fileHandle.fd, path.join(resolvedSpool, wire.name), 'REPORT');

  const boundDev = stat.dev;
  const boundIno = stat.ino;
  const boundSize = stat.size;
  const boundMtimeMs = stat.mtimeMs;

  const hasher = crypto.createHash('sha256');
  const chunkBuf = Buffer.alloc(64 * 1024);
  let bytesHashed = 0;
  while (bytesHashed < boundSize) {
    const toRead = Math.min(chunkBuf.length, boundSize - bytesHashed);
    const { bytesRead } = await fileHandle.read(chunkBuf, 0, toRead, bytesHashed);
    if (bytesRead <= 0) break;
    hasher.update(chunkBuf.subarray(0, bytesRead));
    bytesHashed += bytesRead;
  }

  if (bytesHashed !== boundSize) {
    throw reportError('SAVE_FAILED', 'Wire file truncated during verification.');
  }
  const computedSha = hasher.digest('hex');
  if (computedSha.toLowerCase() !== wire.sha256.toLowerCase()) {
    throw reportError('SAVE_FAILED', 'Wire file checksum mismatch.');
  }

  const checkStat = await fileHandle.stat();
  if (checkStat.size !== boundSize ||
      String(checkStat.dev) !== String(boundDev) ||
      String(checkStat.ino) !== String(boundIno) ||
      checkStat.mtimeMs !== boundMtimeMs) {
    throw reportError('SAVE_FAILED', 'Wire file modified during verification.');
  }

  return { boundDev, boundIno, boundSize, boundMtimeMs };
}

async function openPreparedWire({
  spoolDir,
  manifest,
  expect,
  onClose,
  fs,
  path = require('path'),
  maxDecodedBytes,
  maxWireBytes
}) {
  if (!fs || !fs.promises || typeof fs.promises.open !== 'function') {
    throw reportError('SAVE_FAILED', 'Injected async fs with promises.open is required.');
  }

  validatePreparedWireManifest(manifest, expect, maxDecodedBytes, maxWireBytes);
  const wire = manifest.wire;
  const { fileHandle, spoolDirStat, resolvedSpool } = await openAnchoredWireFile(fs, path, spoolDir, manifest.wire.name);

  let identity;
  try {
    identity = await verifyAnchoredWireFile(fs, path, fileHandle, spoolDirStat, resolvedSpool, manifest.wire);
  } catch (err) {
    await fileHandle.close();
    throw err;
  }
  const { boundDev, boundIno, boundSize, boundMtimeMs } = identity;

  let closePromise = null;
  const activeResponses = new Set();

  async function close() {
    if (closePromise) {
      return closePromise;
    }
    closePromise = (async () => {
      for (const res of activeResponses) {
        if (!res.destroyed && !res.writableEnded) res.destroy();
      }
      // Must confirmed OS closure before invoking onClose
      await fileHandle.close();
      if (typeof onClose === 'function') {
        try {
          await onClose();
        } catch (_) {}
      }
    })();
    return closePromise;
  }

  async function pipeResponse(res, status = 200) {
    if (!res || res.destroyed || res.writableEnded) {
      await close();
      return;
    }
    activeResponses.add(res);

    try {
      res.status(status);
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Length', String(boundSize));
    } catch (_) {
      activeResponses.delete(res);
      await close();
      try {
        if (!res.headersSent && !res.destroyed && typeof res.status === 'function') {
          res.status(500).json({ error: 'Failed to stream response.', code: 'REPORT_STREAM_FAILED' });
        }
      } catch (__) {}
      return;
    }

    let offset = 0;
    let streamError = null;
    let finalChunk = null;
    const streamHasher = crypto.createHash('sha256');

    try {
      while (offset < boundSize) {
        if (res.destroyed || res.writableEnded) {
          break;
        }
        const toRead = Math.min(64 * 1024, boundSize - offset);
        const tempBuf = Buffer.alloc(toRead);
        const { bytesRead } = await fileHandle.read(tempBuf, 0, toRead, offset);
        if (bytesRead <= 0) {
          throw reportError('STREAM_FAILED', 'Unexpected EOF streaming wire bytes.');
        }
        offset += bytesRead;
        // Allocate owned buffer chunk to prevent race / buffer reuse corruption
        const chunk = Buffer.from(tempBuf.subarray(0, bytesRead));
        streamHasher.update(chunk);

        if (offset === boundSize) {
          finalChunk = chunk;
        } else {
          const canContinue = res.write(chunk);
          if (!canContinue && !res.destroyed && !res.writableEnded) {
            await waitForDrainOrClose(res);
          }
        }
      }

      if (!res.destroyed && !res.writableEnded) {
        if (offset !== boundSize || streamHasher.digest('hex').toLowerCase() !== wire.sha256.toLowerCase()) {
          throw reportError('STREAM_FAILED', 'Streamed bytes or digest mismatch.');
        }
        const finalStat = await fileHandle.stat();
        if (finalStat.size !== boundSize || String(finalStat.ino) !== String(boundIno) ||
            String(finalStat.dev) !== String(boundDev) || finalStat.mtimeMs !== boundMtimeMs) {
          throw reportError('STREAM_FAILED', 'Wire file modified during streaming.');
        }
        // Withhold the final bytes until identity and digest validation succeeds.
        // A length-delimited HTTP body must not complete before this check.
        if (!res.write(finalChunk) && !res.destroyed && !res.writableEnded) {
          await waitForDrainOrClose(res);
        }
        const writtenStat = await fileHandle.stat();
        if (writtenStat.size !== boundSize || String(writtenStat.ino) !== String(boundIno) ||
            String(writtenStat.dev) !== String(boundDev) || writtenStat.mtimeMs !== boundMtimeMs) {
          throw reportError('STREAM_FAILED', 'Wire file modified while writing final bytes.');
        }
        await endResponse(res);
      }
    } catch (err) {
      streamError = err;
      try {
        if (!res.headersSent && !res.destroyed && typeof res.status === 'function') {
          res.status(500).json({ error: 'Failed to stream response.', code: 'REPORT_STREAM_FAILED' });
        } else if (typeof res.destroy === 'function') {
          res.destroy(err);
        }
      } catch (_) {}
    } finally {
      activeResponses.delete(res);
      await close();
      if (streamError) {
        throw streamError;
      }
    }
  }

  const wireHandle = {
    size: boundSize,
    sha256: wire.sha256,
    pipeResponse,
    close
  };

  BRANDED_WIRE_HANDLES.add(wireHandle);
  return Object.freeze(wireHandle);
}

module.exports = {
  isBrandedWireHandle,
  openPreparedWire,
  reportError,
  resolveLimit,
  waitForDrainOrClose
};
