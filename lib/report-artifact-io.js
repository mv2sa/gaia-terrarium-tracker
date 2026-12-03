'use strict';

const crypto = require('crypto');
const {
  assertLinuxAndConstants,
  validateSegment,
  assertProcFdPath
} = require('./resident-care-anchor');
const {
  ARTIFACT_HEADER_V1,
  DEFAULT_ENCODED_LIMIT,
  DEFAULT_DECODED_LIMIT
} = require('./report-artifact-codec');
const {
  isBrandedWireHandle,
  openPreparedWire,
  reportError,
  resolveLimit
} = require('./report-wire-handles');

const { weeklyRevision } = require('./weekly-report-periods');
const { beginWeeklyStage, commitWeeklyFile } = require('./weekly-report-archive');

const ANCHOR_PREFIX = 'REPORT';

function sameIdentity(left, right) {
  if (left === null) return right === null;
  if (!right) return false;
  return String(left.dev) === String(right.dev) && String(left.ino) === String(right.ino);
}

function inspectDestination(fs, path, dirFd, name) {
  const target = `/proc/self/fd/${dirFd}/${name}`;
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw reportError('PATH_UNSAFE', 'Destination file is unsafe.', 503);
    }
    return stat;
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function withAnchoredDirsAsync(fs, path, root, segments, create, fn, prefix = ANCHOR_PREFIX) {
  assertLinuxAndConstants(fs, prefix);
  if (!fs || !fs.promises || typeof fs.promises.open !== 'function' || typeof fs.promises.mkdir !== 'function') {
    throw reportError('PATH_UNSAFE', 'Required async filesystem collaborators missing.', 503);
  }
  const fsp = fs.promises;

  if (typeof root !== 'string' || !root.trim()) {
    throw reportError('PATH_UNSAFE', 'Root directory path invalid.', 503);
  }
  const resolvedRoot = path.resolve(root);
  if (root !== resolvedRoot) {
    throw reportError('PATH_UNSAFE', 'Root path must be resolved.', 503);
  }

  let rootFd;
  let rootHandle = null;
  try {
    if (fs.realpathSync(resolvedRoot) !== resolvedRoot) {
      throw reportError('PATH_UNSAFE', 'Root path is not canonical.', 503);
    }
    rootHandle = await fsp.open(resolvedRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    rootFd = rootHandle.fd;
  } catch (err) {
    if (err && err.code === 'ENOENT') throw err;
    if (err && (err.code === `${prefix}_PATH_UNSAFE` || err.code === 'REPORT_PATH_UNSAFE')) throw err;
    throw reportError('PATH_UNSAFE', 'Cannot open root directory.', 503, err);
  }

  const fdStack = [{ fd: rootFd, handle: rootHandle, expected: resolvedRoot }];
  let isCommitted = false;
  let opError = null;

  try {
    const rootStat = await rootHandle.stat();
    if (typeof rootStat.isDirectory !== 'function' || !rootStat.isDirectory()) {
      throw reportError('PATH_UNSAFE', 'Root is not a directory.', 503);
    }
    assertProcFdPath(fs, rootFd, resolvedRoot, prefix);
    const rootDev = rootStat.dev;

    for (const seg of segments) {
      validateSegment(seg, prefix);
      const parent = fdStack[fdStack.length - 1];
      const expectedPath = path.join(parent.expected, seg);
      const procPath = `/proc/self/fd/${parent.fd}/${seg}`;

      let segFd;
      let segHandle = null;
      try {
        segHandle = await fsp.open(procPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
        segFd = segHandle.fd;
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          if (!create) {
            for (const item of fdStack) {
              assertProcFdPath(fs, item.fd, item.expected, prefix);
            }
            return await fn(null);
          }
          try {
            await fsp.mkdir(procPath, 0o700);
          } catch (mkErr) {
            if (!mkErr || mkErr.code !== 'EEXIST') {
              throw reportError('PATH_UNSAFE', 'Failed to create segment directory.', 503, mkErr);
            }
          }
          await parent.handle.sync();
          try {
            segHandle = await fsp.open(procPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
            segFd = segHandle.fd;
          } catch (_) {
            throw reportError('PATH_UNSAFE', 'Failed to open created segment directory.', 503);
          }
        } else {
          throw reportError('PATH_UNSAFE', 'Failed to access segment directory.', 503, err);
        }
      }

      fdStack.push({ fd: segFd, handle: segHandle, expected: expectedPath });

      const segStat = await segHandle.stat();
      if (typeof segStat.isDirectory !== 'function' || !segStat.isDirectory() || String(segStat.dev) !== String(rootDev)) {
        throw reportError('PATH_UNSAFE', 'Segment is not a directory or cross-device.', 503);
      }
      assertProcFdPath(fs, segFd, expectedPath, prefix);
    }

    const leafDir = fdStack[fdStack.length - 1];
    const ctx = {
      dirFd: leafDir.fd,
      dirHandle: leafDir.handle,
      dirWant: leafDir.expected,
      recheck() {
        for (const item of fdStack) {
          assertProcFdPath(fs, item.fd, item.expected, prefix);
        }
      },
      async syncDir() {
        await leafDir.handle.sync();
      },
      markCommitted() {
        isCommitted = true;
      }
    };

    return await fn(ctx);
  } catch (err) {
    opError = err;
    throw err;
  } finally {
    let firstCloseError = null;
    while (fdStack.length > 0) {
      const item = fdStack.pop();
      try {
        await item.handle.close();
      } catch (cErr) {
        if (!firstCloseError) firstCloseError = cErr;
      }
    }
    if (!opError && !isCommitted && firstCloseError) {
      throw firstCloseError;
    }
  }
}

function validatePreparedArtifactManifest(manifest, expect, segments, maxEncodedBytes, maxDecodedBytes) {
  if (!manifest || typeof manifest !== 'object') {
    throw reportError('SAVE_FAILED', 'Invalid manifest for prepared report publication.');
  }

  const { artifact, wire, reportId, scopeId, savedAt } = manifest;

  if (typeof scopeId !== 'string' || !scopeId.trim() ||
      scopeId === '.' || scopeId === '..' || /[\\/\0]/.test(scopeId)) {
    throw reportError('SAVE_FAILED', 'Invalid scopeId in manifest.');
  }
  if (expect?.scopeId !== undefined && scopeId !== expect.scopeId) {
    throw reportError('SAVE_FAILED', `Scope mismatch: expected ${expect.scopeId}, got ${scopeId}`);
  }

  // Canonical reportId validation (support accepted legacy POST missing reportId=null)
  if (reportId !== null && (typeof reportId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(reportId))) {
    throw reportError('SAVE_FAILED', 'Invalid reportId in manifest.');
  }
  if (expect?.reportId !== undefined && reportId !== expect.reportId) {
    throw reportError('SAVE_FAILED', `ReportId mismatch: expected ${expect.reportId}, got ${reportId}`);
  }

  // Exact segments validation [scopeId, '.keeper-reports']
  if (!Array.isArray(segments) || segments.length !== 2 ||
      segments[0] !== scopeId || segments[1] !== '.keeper-reports') {
    throw reportError('SAVE_FAILED', 'Invalid segments: expected [scopeId, \'.keeper-reports\'].');
  }

  if (typeof savedAt !== 'string' || !Number.isFinite(Date.parse(savedAt))) {
    throw reportError('SAVE_FAILED', 'Invalid savedAt in manifest.');
  }

  if (manifest.codec !== undefined && typeof manifest.codec !== 'string') {
    throw reportError('SAVE_FAILED', 'Invalid codec in manifest.');
  }
  if (manifest.version !== undefined && typeof manifest.version !== 'string' && typeof manifest.version !== 'number') {
    throw reportError('SAVE_FAILED', 'Invalid version in manifest.');
  }

  const effectiveEncodedLimit = resolveLimit(maxEncodedBytes, DEFAULT_ENCODED_LIMIT, 'maxEncodedBytes');
  const effectiveDecodedLimit = resolveLimit(maxDecodedBytes, DEFAULT_DECODED_LIMIT, 'maxDecodedBytes');

  if (!artifact || typeof artifact !== 'object') {
    throw reportError('SAVE_FAILED', 'Invalid artifact in manifest.');
  }
  if (artifact.name !== 'artifact.bin') {
    throw reportError('SAVE_FAILED', 'Artifact name must be artifact.bin.');
  }
  if (!Number.isSafeInteger(artifact.size) || artifact.size <= 0) {
    throw reportError('SAVE_FAILED', 'Invalid artifact size in manifest.');
  }
  if (artifact.size > effectiveEncodedLimit) {
    throw reportError('SAVE_TOO_LARGE', 'Report compressed artifact exceeds maximum encoded limit.');
  }
  if (typeof artifact.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(artifact.sha256)) {
    throw reportError('SAVE_FAILED', 'Invalid artifact sha256 checksum.');
  }

  if (wire !== undefined) {
    if (!wire || typeof wire !== 'object') {
      throw reportError('SAVE_FAILED', 'Invalid wire in manifest.');
    }
    if (wire.name !== 'wire.json') {
      throw reportError('SAVE_FAILED', 'Wire name must be wire.json.');
    }
    if (!Number.isSafeInteger(wire.size) || wire.size <= 0) {
      throw reportError('SAVE_FAILED', 'Invalid wire size in manifest.');
    }
    if (wire.size > effectiveDecodedLimit) {
      throw reportError('SAVE_TOO_LARGE', 'Wire size exceeds maximum decoded limit.');
    }
    if (typeof wire.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(wire.sha256)) {
      throw reportError('SAVE_FAILED', 'Invalid wire sha256 checksum.');
    }
  }

  return { effectiveEncodedLimit, effectiveDecodedLimit };
}

async function openAnchoredSpoolArtifact(fs, path, spoolDir, artifact) {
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
    assertProcFdPath(fs, spoolDirHandle.fd, resolvedSpool, ANCHOR_PREFIX);
  } catch (err) {
    await spoolDirHandle.close();
    throw err;
  }

  const procArtifactPath = `/proc/self/fd/${spoolDirHandle.fd}/${artifact.name}`;
  let spoolHandle;
  try {
    spoolHandle = await fsp.open(
      procArtifactPath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
  } catch (err) {
    await spoolDirHandle.close();
    throw reportError('SAVE_FAILED', 'Cannot open spool artifact file.', 503, err);
  } finally {
    try { await spoolDirHandle.close(); } catch (_) {}
  }

  try {
    const spoolStat = await spoolHandle.stat();
    if (typeof spoolStat.isFile !== 'function' || !spoolStat.isFile() ||
        (typeof spoolStat.isSymbolicLink === 'function' && spoolStat.isSymbolicLink()) ||
        spoolStat.nlink !== 1 ||
        (spoolStat.mode & 0o077) !== 0 ||
        String(spoolStat.dev) !== String(spoolDirStat.dev)) {
      throw reportError('SAVE_FAILED', 'Spool artifact file is unsafe.');
    }
    if (spoolStat.size !== artifact.size) {
      throw reportError('SAVE_FAILED', 'Spool artifact file size mismatch.');
    }
    const headerLen = ARTIFACT_HEADER_V1.length;
    if (spoolStat.size < headerLen) {
      throw reportError('SAVE_FAILED', 'Spool artifact smaller than header.');
    }
    const headerBuf = Buffer.alloc(headerLen);
    const { bytesRead: headerBytesRead } = await spoolHandle.read(headerBuf, 0, headerLen, 0);
    if (headerBytesRead !== headerLen || !headerBuf.equals(ARTIFACT_HEADER_V1)) {
      throw reportError('SAVE_FAILED', 'Spool artifact does not start with ARTIFACT_HEADER_V1.');
    }
    assertProcFdPath(fs, spoolHandle.fd, path.join(resolvedSpool, artifact.name), ANCHOR_PREFIX);
  } catch (err) {
    await spoolHandle.close();
    throw err;
  }

  return spoolHandle;
}

async function streamCopyArtifactChunks(spoolHandle, tempHandle, expectedSize, expectedSha) {
  const hasher = crypto.createHash('sha256');
  let bytesCopied = 0;
  const buffer = Buffer.alloc(64 * 1024);
  while (bytesCopied < expectedSize) {
    const toRead = Math.min(buffer.length, expectedSize - bytesCopied);
    const { bytesRead } = await spoolHandle.read(buffer, 0, toRead, bytesCopied);
    if (bytesRead <= 0) break;
    const chunk = buffer.subarray(0, bytesRead);
    hasher.update(chunk);

    let written = 0;
    while (written < chunk.length) {
      const { bytesWritten } = await tempHandle.write(chunk, written, chunk.length - written, bytesCopied + written);
      if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0) {
        throw reportError('SAVE_FAILED', 'Write failed during prepared report publication.');
      }
      written += bytesWritten;
    }
    bytesCopied += bytesRead;
    await new Promise((resolve) => setImmediate(resolve));
  }

  if (bytesCopied !== expectedSize) {
    throw reportError('SAVE_FAILED', 'Spool artifact truncated during copy.');
  }
  const calculatedSha = hasher.digest('hex');
  if (calculatedSha.toLowerCase() !== expectedSha.toLowerCase()) {
    throw reportError('SAVE_FAILED', 'Spool artifact checksum mismatch.');
  }
}

async function publishPreparedArtifactAsync({
  fs,
  path,
  notesDir,
  segments,
  spoolDir,
  manifest,
  expect,
  beforeCommit,
  weekly = false,
  processId = process.pid,
  nowMs = Date.now,
  randomBytes = crypto.randomBytes,
  maxEncodedBytes,
  maxDecodedBytes
}) {
  if (!fs || !fs.promises || typeof fs.promises.open !== 'function') {
    throw reportError('SAVE_FAILED', 'Injected async fs with promises.open is required.');
  }
  const fsp = fs.promises;

  validatePreparedArtifactManifest(manifest, expect, segments, maxEncodedBytes, maxDecodedBytes);
  const revision = weekly ? weeklyRevision(manifest.reportId) : null;
  if (revision && (revision.saved_at !== manifest.savedAt || revision.kind !== expect.scopeKind)) {
    throw reportError('SAVE_FAILED', 'Weekly report identity mismatch.');
  }
  const destinationName = revision ? `${revision.id}.json` : 'latest.json';
  const spoolHandle = await openAnchoredSpoolArtifact(fs, path, spoolDir, manifest.artifact);

  // Only now enter withAnchoredDirsAsync to prepare and publish to destination
  const publication = withAnchoredDirsAsync(fs, path, notesDir, segments, true, async (context) => {
    fs.fchmodSync(context.dirFd, 0o700);
    const dirStat = fs.fstatSync(context.dirFd);
    if (!dirStat.isDirectory() || (dirStat.mode & 0o077) !== 0) {
      await spoolHandle.close();
      throw reportError('PATH_UNSAFE', 'Target directory unsafe.');
    }

    const original = inspectDestination(fs, path, context.dirFd, destinationName);
    const temporaryName = revision ? beginWeeklyStage(fs, context) : `.latest.${processId}.${nowMs()}.${randomBytes(16).toString('hex')}.tmp`;
    const temporaryPath = `/proc/self/fd/${context.dirFd}/${temporaryName}`;
    const destinationPath = `/proc/self/fd/${context.dirFd}/${destinationName}`;

    let tempHandle = null;
    let tempClosed = false;
    let spoolClosed = false;
    let createdIdentity = null;
    let replacementVisible = false;

    try {
      tempHandle = await fsp.open(
        temporaryPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY |
        fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
        0o600
      );

      const tempStat = await tempHandle.stat();
      createdIdentity = { dev: tempStat.dev, ino: tempStat.ino };
      if (!tempStat.isFile() || tempStat.nlink !== 1 || (tempStat.mode & 0o077) !== 0) {
        throw reportError('PATH_UNSAFE', 'Temporary file unsafe.');
      }
      assertProcFdPath(fs, tempHandle.fd, path.join(context.dirWant, temporaryName), ANCHOR_PREFIX);

      await streamCopyArtifactChunks(spoolHandle, tempHandle, manifest.artifact.size, manifest.artifact.sha256);

      await tempHandle.sync();
      await tempHandle.close();
      tempClosed = true;

      await spoolHandle.close();
      spoolClosed = true;

      const commit = () => {
        if (typeof beforeCommit === 'function') {
          const ret = beforeCommit();
          if (ret && typeof ret.then === 'function') throw reportError('SAVE_FAILED', 'beforeCommit must be synchronous.');
        }
        context.recheck();
        const current = inspectDestination(fs, path, context.dirFd, destinationName);
        if (revision && current) throw reportError('WEEKLY_EXISTS', 'Weekly report already published.');
        if (!sameIdentity(original, current)) {
          throw reportError('DESTINATION_CHANGED', 'Report destination changed concurrently.');
        }
        fs.renameSync(temporaryPath, destinationPath);
        replacementVisible = true;
      };
      if (revision) await commitWeeklyFile(fs, context, commit);
      else commit();

      // Post-rename async directory fsync
      await context.syncDir();
      context.markCommitted();

      return {
        scope: { id: manifest.scopeId },
        report_id: manifest.reportId,
        status: 'saved',
        saved_at: manifest.savedAt
      };
    } catch (error) {
      if (replacementVisible) {
        if (error && error.code === 'REPORT_SAVE_UNCERTAIN') throw error;
        throw reportError('SAVE_UNCERTAIN', 'Outcome uncertain after rename.', 503, error);
      }
      throw error;
    } finally {
      if (!spoolClosed && spoolHandle) {
        try { await spoolHandle.close(); } catch (_) {}
      }
      if (!tempClosed && tempHandle) {
        try { await tempHandle.close(); } catch (_) {}
      }
      if (createdIdentity && !replacementVisible) {
        try {
          const named = fs.lstatSync(temporaryPath);
          const sameIno = String(named.dev) === String(createdIdentity.dev) && String(named.ino) === String(createdIdentity.ino);
          if (sameIno && named.isFile() && !named.isSymbolicLink() && named.nlink === 1) {
            fs.unlinkSync(temporaryPath);
          }
        } catch (_) {}
      }
    }
  });
  return publication.finally(async () => {
    // Directory acquisition can fail before the callback owns cleanup.
    if (spoolHandle.fd !== -1) await spoolHandle.close();
  });
}

module.exports = {
  reportError,
  sameIdentity,
  inspectDestination,
  withAnchoredDirsAsync,
  publishPreparedArtifactAsync,
  openPreparedWire,
  isBrandedWireHandle
};
