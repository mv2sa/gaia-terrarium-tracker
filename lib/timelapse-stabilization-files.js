'use strict';

const crypto = require('crypto');
const { crc32 } = require('zlib');
const {
  MAX_PIXELS,
  createIsolationError,
  frameStatIdentity
} = require('./timelapse-stabilization-protocol');

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_IHDR_LENGTH = 13;
const PNG_CHUNK_TYPE = /^[A-Za-z]{4}$/;

// Streaming PNG chunk parser. It consumes the bytes already read for hashing (never buffering the
// whole frame) and enforces the structural contract: signature, IHDR first and once with 8-bit RGB
// or RGBA, at least one IDAT, IEND with zero length at EOF, valid per-chunk length and CRC, and no
// trailing or truncated bytes. Image contents are never decoded.
function createPngStreamValidator({ expectedWidth, expectedHeight, expectedSize }) {
  const header = Buffer.alloc(8);
  let headerOffset = 0;
  let state = 'signature';
  let signatureOffset = 0;
  let position = 0;
  let chunkIndex = 0;
  let chunkLength = 0;
  let chunkType = '';
  let chunkCrc = 0;
  let dataRemaining = 0;
  let dataOffset = 0;
  let crcOffset = 0;
  let storedCrc = 0;
  let ihdrData = null;
  let idatCount = 0;

  function fail(message) {
    throw createIsolationError(message);
  }

  function beginChunk() {
    chunkLength = header.readUInt32BE(0);
    chunkType = header.toString('ascii', 4, 8);
    if (!PNG_CHUNK_TYPE.test(chunkType)) fail('PNG chunk type is invalid.');
    if (chunkIndex === 0 && chunkType !== 'IHDR') fail('PNG missing IHDR chunk.');
    if (chunkType === 'IHDR') {
      if (chunkIndex !== 0) fail('PNG has a duplicate IHDR chunk.');
      if (chunkLength !== PNG_IHDR_LENGTH) fail('Invalid PNG IHDR chunk length.');
      ihdrData = Buffer.alloc(PNG_IHDR_LENGTH);
    }

    // A single chunk can never outrun the declared file, and the running total is thereby bounded.
    if (chunkLength > expectedSize - position - 4) fail('PNG is truncated.');

    chunkCrc = crc32(header.subarray(4, 8));
    dataOffset = 0;
    crcOffset = 0;
    storedCrc = 0;
    if (chunkLength === 0) {
      state = 'crc';
    } else {
      state = 'data';
      dataRemaining = chunkLength;
    }
  }

  function endChunk() {
    if ((chunkCrc >>> 0) !== (storedCrc >>> 0)) fail('PNG chunk CRC mismatch.');

    if (chunkType === 'IHDR') {
      const width = ihdrData.readUInt32BE(0);
      const height = ihdrData.readUInt32BE(4);
      if (ihdrData[8] !== 8) fail('PNG bit depth must be 8.');
      if (ihdrData[9] !== 2 && ihdrData[9] !== 6) fail('PNG color type must be RGB or RGBA.');
      if (ihdrData[10] !== 0 || ihdrData[11] !== 0 || ihdrData[12] !== 0) {
        fail('PNG header encoding options invalid.');
      }
      if (Number.isSafeInteger(expectedWidth) && width !== expectedWidth) fail('PNG width mismatch.');
      if (Number.isSafeInteger(expectedHeight) && height !== expectedHeight) fail('PNG height mismatch.');
    } else if (chunkType === 'IDAT') {
      idatCount += 1;
    } else if (chunkType === 'IEND') {
      if (chunkLength !== 0) fail('PNG IEND chunk length must be zero.');
      state = 'ended';
    }

    chunkIndex += 1;
  }

  function update(buffer) {
    let offset = 0;
    while (offset < buffer.length) {
      if (state === 'ended') fail('PNG has trailing data after IEND.');

      if (state === 'signature') {
        const take = Math.min(8 - signatureOffset, buffer.length - offset);
        for (let i = 0; i < take; i++) {
          if (buffer[offset + i] !== PNG_SIGNATURE[signatureOffset + i]) fail('File is not a valid PNG.');
        }
        signatureOffset += take;
        position += take;
        offset += take;
        if (signatureOffset === 8) {
          state = 'header';
          headerOffset = 0;
        }
        continue;
      }

      if (state === 'header') {
        const take = Math.min(8 - headerOffset, buffer.length - offset);
        buffer.copy(header, headerOffset, offset, offset + take);
        headerOffset += take;
        position += take;
        offset += take;
        if (headerOffset === 8) {
          headerOffset = 0;
          beginChunk();
        }
        continue;
      }

      if (state === 'data') {
        const take = Math.min(dataRemaining, buffer.length - offset);
        const slice = buffer.subarray(offset, offset + take);
        if (chunkType === 'IHDR') slice.copy(ihdrData, dataOffset);
        chunkCrc = crc32(slice, chunkCrc);
        dataOffset += take;
        dataRemaining -= take;
        position += take;
        offset += take;
        if (dataRemaining === 0) state = 'crc';
        continue;
      }

      // state === 'crc'
      const take = Math.min(4 - crcOffset, buffer.length - offset);
      for (let i = 0; i < take; i++) {
        storedCrc = ((storedCrc << 8) | buffer[offset + i]) >>> 0;
      }
      crcOffset += take;
      position += take;
      offset += take;
      if (crcOffset === 4) {
        endChunk();
        if (state !== 'ended') {
          state = 'header';
          headerOffset = 0;
        }
      }
    }
  }

  function end() {
    if (state !== 'ended') fail('PNG is truncated.');
    if (idatCount === 0) fail('PNG has no IDAT chunk.');
  }

  return { update, end };
}

function validateStagedLeaseShape(stagedLease, path) {
  if (!stagedLease || typeof stagedLease !== 'object') {
    throw createIsolationError('Invalid staged lease.');
  }
  const { directory, photos } = stagedLease;
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || !directory) {
    throw createIsolationError('Invalid staged lease directory.');
  }
  if (!Array.isArray(photos)) {
    throw createIsolationError('Invalid staged lease photos.');
  }
  return { directory, photos };
}

function closePinnedFds(fds, fs) {
  for (const fd of fds) {
    try { fs.closeSync(fd); } catch (_) {}
  }
}

// Error codes from /proc/self/fd/<dirFd>/<rel> that reflect the target entry itself rather than
// missing /proc support; falling back to the lexical path on these would defeat directory pinning.
const PROC_FD_TARGET_ERROR_CODES = new Set([
  'ENOENT', 'ELOOP', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR', 'EMFILE', 'ENFILE', 'ENAMETOOLONG'
]);

function verifyDirectoryLstatIdentity(directory, expectedIdentity, fs, errorMessage) {
  let dirLstat;
  try {
    dirLstat = fs.lstatSync(directory);
  } catch (_) {
    throw createIsolationError(errorMessage);
  }
  if (dirLstat.isSymbolicLink() || dirLstat.dev !== expectedIdentity.dev || dirLstat.ino !== expectedIdentity.ino) {
    throw createIsolationError(errorMessage);
  }
}

function openVerifiedDirectory(directory, { fs, currentUid, expectedIdentity = null, messages }) {
  let dirFd;
  try {
    dirFd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  } catch (_) {
    throw createIsolationError(messages.open);
  }

  try {
    const dirStat = fs.fstatSync(dirFd);
    if (!dirStat.isDirectory()) throw createIsolationError(messages.notDir);
    let dirLstat;
    try {
      dirLstat = fs.lstatSync(directory);
    } catch (_) {
      throw createIsolationError(messages.lstat);
    }
    if (dirLstat.isSymbolicLink() || dirLstat.dev !== dirStat.dev || dirLstat.ino !== dirStat.ino) {
      throw createIsolationError(messages.symlink);
    }
    if ((dirStat.mode & 0o777) !== 0o700) throw createIsolationError(messages.mode);
    if (typeof currentUid === 'number' && Number.isSafeInteger(currentUid) && dirStat.uid !== currentUid) {
      throw createIsolationError(messages.owner);
    }
    if (expectedIdentity && (dirStat.dev !== expectedIdentity.dev || dirStat.ino !== expectedIdentity.ino)) {
      throw createIsolationError(messages.symlink);
    }
    return { dirFd, dirIdentity: { dev: dirStat.dev, ino: dirStat.ino } };
  } catch (err) {
    try { fs.closeSync(dirFd); } catch (_) {}
    throw err;
  }
}

function isProcFdDirAvailable(dirFd, fs) {
  try {
    fs.lstatSync(`/proc/self/fd/${dirFd}`);
    return true;
  } catch (_) {
    return false;
  }
}

function openFileInPinnedDirectory({ dirFd, directory, dirIdentity, relativeName, fullPath, fs, missingMessage, symlinkMessage }) {
  try {
    return fs.openSync(`/proc/self/fd/${dirFd}/${relativeName}`, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (procErr) {
    if (procErr && PROC_FD_TARGET_ERROR_CODES.has(procErr.code)) {
      const procUnavailable = (procErr.code === 'ENOENT' || procErr.code === 'ENOTDIR') && !isProcFdDirAvailable(dirFd, fs);
      if (!procUnavailable) {
        throw createIsolationError(missingMessage);
      }
    }
    verifyDirectoryLstatIdentity(directory, dirIdentity, fs, symlinkMessage);
    try {
      return fs.openSync(fullPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (_) {
      throw createIsolationError(missingMessage);
    }
  }
}

// Opens and validates the staged lease root as the pinned anchor for every relative photo open.
// On any failure the opened descriptor is released before the isolation error escapes.
function openVerifiedLeaseDirectory(directory, { fs, currentUid }) {
  return openVerifiedDirectory(directory, {
    fs,
    currentUid,
    messages: {
      open: 'Cannot open staged lease directory.',
      notDir: 'Staged lease root is not a directory.',
      lstat: 'Cannot stat staged lease directory.',
      symlink: 'Staged lease directory symlink detected.',
      mode: 'Staged lease directory mode must be 0700.',
      owner: 'Staged lease directory owner mismatch.'
    }
  });
}

// Hashes exactly statBefore.size bytes from the held descriptor, yielding periodically so large
// frames never block the event loop.
async function readPinnedPhotoHash({ fd, size, fs, buf }) {
  const hasher = crypto.createHash('sha256');
  let offset = 0;

  while (offset < size) {
    const count = fs.readSync(fd, buf, 0, Math.min(buf.length, size - offset), offset);
    if (count <= 0) throw createIsolationError('Photo read truncated.');
    hasher.update(buf.subarray(0, count));
    offset += count;
    if (offset % (256 * 1024) === 0) {
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  return hasher.digest('hex');
}

// Verifies one staged photo through the pinned directory fd: validates path/ownership/mode,
// hashes all bytes from the opened descriptor, proves the descriptor did not change underneath
// the read, and closes the photo fd immediately so large jobs stay within O(1) open descriptors.
async function verifyStagedPhoto({ dirFd, dirIdentity, directory, photo, index, fs, path, currentUid, buf }) {
  if (typeof photo !== 'string' || !path.isAbsolute(photo)) {
    throw createIsolationError('Invalid photo path in staged lease.');
  }
  const rel = path.relative(directory, photo);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes('/../')) {
    throw createIsolationError('Photo path is not inside staged directory.');
  }
  if (path.basename(rel) !== rel) {
    throw createIsolationError('Photo path is not inside staged directory.');
  }

  let photoLstat;
  try {
    photoLstat = fs.lstatSync(photo);
  } catch (_) {
    throw createIsolationError('Failed to open source photo.');
  }
  if (photoLstat.isSymbolicLink()) {
    throw createIsolationError('Source photo is a symlink.');
  }

  const fd = openFileInPinnedDirectory({
    dirFd,
    directory,
    dirIdentity,
    relativeName: rel,
    fullPath: photo,
    fs,
    missingMessage: 'Failed to open source photo.',
    symlinkMessage: 'Staged lease directory symlink detected.'
  });

  try {
    const statBefore = fs.fstatSync(fd);
    if (!statBefore.isFile()) throw createIsolationError('Photo is not a regular file.');
    if (statBefore.nlink !== 1) throw createIsolationError('Photo link count must be 1.');
    if ((statBefore.mode & 0o777) !== 0o600) throw createIsolationError('Photo mode must be 0600.');
    if (typeof currentUid === 'number' && Number.isSafeInteger(currentUid) && statBefore.uid !== currentUid) {
      throw createIsolationError('Photo owner mismatch.');
    }
    if (photoLstat.dev !== statBefore.dev || photoLstat.ino !== statBefore.ino) {
      throw createIsolationError('Source photo identity mismatch.');
    }
    if (statBefore.size <= 0) {
      throw createIsolationError('Source photo is empty.');
    }

    const sha256 = await readPinnedPhotoHash({ fd, size: statBefore.size, fs, buf });

    const statAfter = fs.fstatSync(fd);
    if (
      statAfter.dev !== statBefore.dev ||
      statAfter.ino !== statBefore.ino ||
      statAfter.size !== statBefore.size ||
      statAfter.mtimeMs !== statBefore.mtimeMs ||
      statAfter.ctimeMs !== statBefore.ctimeMs
    ) {
      throw createIsolationError('Photo stat changed during read.');
    }

    return {
      index,
      path: photo,
      relativeName: rel,
      size: statBefore.size,
      sha256,
      identity: frameStatIdentity(statBefore),
      stat: statBefore
    };
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
  }
}

async function verifyAndPinStagedSource(stagedLease, { fs, path, currentUid }) {
  const { directory, photos } = validateStagedLeaseShape(stagedLease, path);
  const { dirFd, dirIdentity } = openVerifiedLeaseDirectory(directory, { fs, currentUid });
  const pinnedFds = [dirFd];

  try {
    const verifiedFrames = [];
    const buf = Buffer.alloc(64 * 1024);

    for (const [index, photo] of photos.entries()) {
      verifiedFrames.push(await verifyStagedPhoto({
        dirFd, dirIdentity, directory, photo, index, fs, path, currentUid, buf
      }));
    }

    return { dirFd, dirIdentity, pinnedFds, verifiedFrames };
  } catch (err) {
    closePinnedFds(pinnedFds, fs);
    throw err;
  }
}

function validateOutputFile({
  outFd,
  expectedSize,
  expectedWidth,
  expectedHeight,
  admittedWidth,
  admittedHeight,
  grantBytesLeft,
  fs,
  currentUid
}) {
  const statBefore = fs.fstatSync(outFd);
  if (!statBefore.isFile() || statBefore.nlink !== 1 || (statBefore.mode & 0o777) !== 0o600) {
    throw createIsolationError('Output frame permissions or link count unsafe.');
  }
  if (typeof currentUid === 'number' && Number.isSafeInteger(currentUid) && statBefore.uid !== currentUid) {
    throw createIsolationError('Output frame owner mismatch.');
  }
  if (statBefore.size !== expectedSize) {
    throw createIsolationError('Output frame size mismatch.');
  }
  if (statBefore.size < 33) {
    throw createIsolationError('Output frame too small for PNG.');
  }

  if (expectedWidth % 2 !== 0 || expectedHeight % 2 !== 0) {
    throw createIsolationError('Output frame dimensions must be even.');
  }
  if (expectedWidth < 4 || expectedHeight < 4) {
    throw createIsolationError('Output frame dimensions too small.');
  }
  if (expectedWidth > admittedWidth || expectedHeight > admittedHeight) {
    throw createIsolationError('Output frame dimensions exceed admitted source.');
  }
  if (expectedWidth * expectedHeight > MAX_PIXELS) {
    throw createIsolationError('Output frame dimensions exceed max pixel cap.');
  }

  const maxFrameCap = 4 * admittedWidth * admittedHeight + 65536;
  if (expectedSize > maxFrameCap) {
    throw createIsolationError('Output frame size exceeds byte cap.');
  }
  if (expectedSize > grantBytesLeft) {
    throw createIsolationError('Output frame exceeds derived grant.');
  }

  // Read only the first chunk for the PNG signature/IHDR header checks.
  const buf = Buffer.alloc(64 * 1024);
  const toRead = Math.min(buf.length, statBefore.size);
  const count = fs.readSync(outFd, buf, 0, toRead, 0);
  if (count <= 0) {
    throw createIsolationError('Output frame read truncated.');
  }

  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) throw createIsolationError('Output file is not a valid PNG.');
  }
  if (buf.readUInt32BE(8) !== 13) throw createIsolationError('Invalid PNG IHDR chunk length.');
  if (buf.toString('ascii', 12, 16) !== 'IHDR') throw createIsolationError('PNG missing IHDR chunk.');

  const headerW = buf.readUInt32BE(16);
  const headerH = buf.readUInt32BE(20);
  if (headerW !== expectedWidth || headerH !== expectedHeight) {
    throw createIsolationError('Output frame header dimensions mismatch.');
  }
  if (buf[24] !== 8) throw createIsolationError('PNG bit depth must be 8.');
  if (buf[25] !== 2 && buf[25] !== 6) throw createIsolationError('PNG color type must be RGB or RGBA.');
  if (buf[26] !== 0 || buf[27] !== 0 || buf[28] !== 0) {
    throw createIsolationError('PNG header encoding options invalid.');
  }
  const expectedCrc = buf.readUInt32BE(29);
  const actualCrc = crc32(buf.subarray(12, 29));
  if (actualCrc !== expectedCrc) throw createIsolationError('PNG IHDR CRC mismatch.');

  return { width: expectedWidth, height: expectedHeight, size: statBefore.size, statBefore };
}

async function hashAndVerifyOutput({ outFd, expectedHash, statBefore, fs, png }) {
  const buf = Buffer.alloc(64 * 1024);
  let offset = 0;
  const hasher = crypto.createHash('sha256');
  const pngValidator = png
    ? createPngStreamValidator({
      expectedWidth: png.expectedWidth,
      expectedHeight: png.expectedHeight,
      expectedSize: Number.isSafeInteger(png.expectedSize) ? png.expectedSize : statBefore.size
    })
    : null;

  while (offset < statBefore.size) {
    const toRead = Math.min(buf.length, statBefore.size - offset);
    const count = fs.readSync(outFd, buf, 0, toRead, offset);
    if (count <= 0) {
      throw createIsolationError('Output frame read truncated.');
    }

    const chunk = buf.subarray(0, count);
    hasher.update(chunk);
    if (pngValidator) pngValidator.update(chunk);
    offset += count;
    if (offset % (256 * 1024) === 0) {
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  // Structure is proven from the same bytes that were hashed, before the digest is trusted.
  if (pngValidator) pngValidator.end();

  if (hasher.digest('hex') !== expectedHash) {
    throw createIsolationError('Output frame hash mismatch.');
  }

  const statAfter = fs.fstatSync(outFd);
  if (
    statAfter.dev !== statBefore.dev ||
    statAfter.ino !== statBefore.ino ||
    statAfter.size !== statBefore.size ||
    statAfter.mtimeMs !== statBefore.mtimeMs ||
    statAfter.ctimeMs !== statBefore.ctimeMs
  ) {
    throw createIsolationError('Output frame stat changed during read.');
  }

  return { size: statBefore.size, sha256: expectedHash };
}

async function validateAndHashPngOutput({
  outFd,
  expectedSize,
  expectedHash,
  expectedWidth,
  expectedHeight,
  admittedWidth,
  admittedHeight,
  grantBytesLeft,
  fs,
  currentUid
}) {
  const pre = validateOutputFile({
    outFd, expectedSize, expectedWidth, expectedHeight, admittedWidth, admittedHeight, grantBytesLeft, fs, currentUid
  });
  const post = await hashAndVerifyOutput({
    outFd,
    expectedHash,
    statBefore: pre.statBefore,
    fs,
    png: { expectedWidth, expectedHeight, expectedSize }
  });
  return { width: pre.width, height: pre.height, size: post.size, sha256: post.sha256 };
}

function createEncodingPhotosVerifier(
  encodingPhotos,
  expectedDirectory,
  frameMetadata,
  { fs, path, currentUid, isPng = false, expectedDirIdentity = null }
) {
  return async function verifyEncodingPhotos() {
    const { dirFd, dirIdentity } = openVerifiedDirectory(expectedDirectory, {
      fs,
      currentUid,
      expectedIdentity: expectedDirIdentity,
      messages: {
        open: 'Encoding root directory missing or inaccessible.',
        notDir: 'Encoding root directory permissions unsafe.',
        lstat: 'Encoding root directory missing or inaccessible.',
        symlink: 'Encoding root directory identity changed.',
        mode: 'Encoding root directory permissions unsafe.',
        owner: 'Encoding root directory owner mismatch.'
      }
    });

    try {
      const buf = Buffer.alloc(64 * 1024);
      for (const [index, photo] of encodingPhotos.entries()) {
        const expected = frameMetadata[index];
        const rel = path.relative(expectedDirectory, photo);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes('/../') || path.basename(rel) !== rel) {
          throw createIsolationError('Encoding photo outside root directory.');
        }

        const fd = openFileInPinnedDirectory({
          dirFd,
          directory: expectedDirectory,
          dirIdentity,
          relativeName: rel,
          fullPath: photo,
          fs,
          missingMessage: 'Encoding photo missing or inaccessible.',
          symlinkMessage: 'Encoding root directory identity changed.'
        });
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
            throw createIsolationError('Encoding photo permissions or link count unsafe.');
          }
          if (typeof currentUid === 'number' && Number.isSafeInteger(currentUid) && stat.uid !== currentUid) {
            throw createIsolationError('Encoding photo owner mismatch.');
          }
          if (stat.size !== expected.size) {
            throw createIsolationError('Encoding photo size mismatch.');
          }
          if (stat.size <= 0) {
            throw createIsolationError('Encoding photo is empty.');
          }
          if (isPng && stat.size < 33) {
            throw createIsolationError('Encoding photo too small for PNG.');
          }

          // Re-verify the full PNG structure from the same bytes that are hashed, not just the header.
          const pngValidator = isPng
            ? createPngStreamValidator({
              expectedWidth: expected.width,
              expectedHeight: expected.height,
              expectedSize: stat.size
            })
            : null;

          const hasher = crypto.createHash('sha256');
          let offset = 0;
          while (offset < stat.size) {
            const count = fs.readSync(fd, buf, 0, Math.min(buf.length, stat.size - offset), offset);
            if (count <= 0) throw createIsolationError('Encoding photo truncated.');

            const chunk = buf.subarray(0, count);
            hasher.update(chunk);
            if (pngValidator) pngValidator.update(chunk);
            offset += count;
            if (offset % (256 * 1024) === 0) {
              await new Promise(resolve => setImmediate(resolve));
            }
          }
          if (pngValidator) pngValidator.end();
          if (hasher.digest('hex') !== expected.sha256) {
            throw createIsolationError('Encoding photo hash mismatch.');
          }
        } finally {
          try { fs.closeSync(fd); } catch (_) {}
        }
      }
      verifyDirectoryLstatIdentity(expectedDirectory, dirIdentity, fs, 'Encoding root directory identity changed.');
    } finally {
      try { fs.closeSync(dirFd); } catch (_) {}
    }
  };
}

module.exports = {
  openVerifiedDirectory,
  openFileInPinnedDirectory,
  verifyDirectoryLstatIdentity,
  verifyAndPinStagedSource,
  closePinnedFds,
  validateOutputFile,
  hashAndVerifyOutput,
  validateAndHashPngOutput,
  createEncodingPhotosVerifier
};
