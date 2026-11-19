'use strict';

const { createTimelapseStorageBudget } = require('./timelapse-storage-budget');

function frameStatIdentity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

function createTimelapseFrameStaging({ fs, path, stagingRoot, forbiddenRoots = [],
  maxStagingBytes = 4 * (1024 ** 3), reserveBytes = 1024 ** 3, reserveFraction = 0.1,
  getuid, currentUid }) {
  const flags = fs.constants;
  function isolationError() {
    return Object.assign(new Error('Timelapse scratch storage is unsafe or unavailable. Check the runtime scratch configuration.'), {
      code: 'TIMELAPSE_STAGING_ISOLATION'
    });
  }
  function inside(parent, child) {
    const relative = path.relative(parent, child);
    return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
  }
  function effectivePath(filename) {
    try { return fs.realpathSync(filename); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(filename);
      if (parent === filename) throw error;
      // Resolve existing ancestors even for not-yet-created protected stores.
      return path.join(effectivePath(parent), path.basename(filename));
    }
  }
  function validateScratch() {
    try {
      if (typeof stagingRoot !== 'string' || !path.isAbsolute(stagingRoot) || !Array.isArray(forbiddenRoots)) throw isolationError();
      const lexical = path.resolve(stagingRoot);
      const real = fs.realpathSync(lexical);
      if (!fs.statSync(real).isDirectory()) throw isolationError();
      const protectedPaths = forbiddenRoots.map(value => {
        if (typeof value !== 'string' || !path.isAbsolute(value)) throw isolationError();
        return [path.resolve(value), effectivePath(path.resolve(value))];
      }).flat();
      if (protectedPaths.some(store => inside(store, lexical) || inside(store, real))) throw isolationError();
      return { real, protectedPaths };
    } catch (_) { throw isolationError(); }
  }
  function createScratchDirectory() {
    const { real, protectedPaths } = validateScratch();
    // A random, exclusive direct child is never an ancestor of an existing
    // protected store. Reject configured future stores in our allocation namespace
    // too, before mkdir, rather than relying on a post-allocation cleanup.
    if (protectedPaths.some(store => inside(real, store) && path.relative(real, store).split(path.sep)[0].startsWith('timelapse-frames-'))) {
      throw isolationError();
    }
    return fs.mkdtempSync(path.join(real, 'timelapse-frames-'));
  }
  if (!Number.isSafeInteger(maxStagingBytes) || maxStagingBytes < 0 ||
      !Number.isSafeInteger(reserveBytes) || reserveBytes < 0 ||
      !Number.isFinite(reserveFraction) || reserveFraction < 0 || reserveFraction > 1) {
    throw new Error('Invalid timelapse staging budget.');
  }
  // One factory is shared by the runtime. Count all active reservations until
  // their directories are removed, including completed copies awaiting FFmpeg.
  let reserved = 0;
  const { checkScratchSpace: checkSpace, checkOutputStorage, allocationError } = createTimelapseStorageBudget({
    fs, path, stagingRoot, reserveBytes, reserveFraction, maxStagingBytes, getReserved: () => reserved
  });
  function budgetError(code, stage = 'selection', requestedBytes = null) {
    return allocationError(code === 'TIMELAPSE_STAGING_LIMIT' ? 'staging_limit' : 'cleanup_pending', stage, requestedBytes);
  }
  function probeRenderStorage(outputPath) {
    validateScratch();
    checkSpace(reserved, { stage: 'preflight' });
    if (outputPath !== undefined) checkOutputStorage(outputPath, { stage: 'preflight' });
  }
  function checkSelectedScratchBytes(bytes) {
    validateScratch();
    assertSelectionCapacity(bytes, bytes);
    checkSpace(reserved + bytes, { requestedBytes: bytes });
  }

  function callerUid() {
    if (typeof getuid === 'function') return getuid();
    if (typeof getuid === 'number') return getuid;
    if (typeof currentUid === 'number') return currentUid;
    return typeof process?.getuid === 'function' ? process.getuid() : undefined;
  }

  function verifyDirectoryStat(stat, expectedDev, expectedIno) {
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700) {
      throw isolationError();
    }
    if (expectedDev !== undefined && (stat.dev !== expectedDev || stat.ino !== expectedIno)) {
      throw isolationError();
    }
    const uid = callerUid();
    if (uid !== undefined && stat.uid !== uid) {
      throw isolationError();
    }
  }

  function assertSelectionCapacity(bytes, requestedBytes = null) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxStagingBytes - reserved) {
      throw budgetError('TIMELAPSE_STAGING_LIMIT', 'selection', requestedBytes);
    }
  }

  function selectedSize(frames) {
    let total = 0;
    for (const frame of frames) {
      const fd = openFrame(frame);
      let size;
      try { size = fs.fstatSync(fd).size; } finally { fs.closeSync(fd); }
      total += size;
      if (!Number.isSafeInteger(size) || size < 0) throw budgetError('TIMELAPSE_STAGING_LIMIT');
      assertSelectionCapacity(total);
    }
    return total;
  }
  function aborted(signal) {
    if (signal?.aborted) throw new Error('Timelapse staging aborted.');
  }
  // Linux descriptor-relative traversal: every source component is opened with
  // NOFOLLOW, and each parent is checked against the selection-time identity.
  function openFrame(frame) {
    const parts = frame.path.split('/').slice(1);
    if (!path.isAbsolute(frame.path) || parts.some(part => !part || part === '.' || part === '..')) {
      throw new Error('Invalid timelapse frame path.');
    }
    let fd = fs.openSync('/', flags.O_RDONLY | flags.O_DIRECTORY);
    try {
      let current = '';
      for (const [index, part] of parts.entries()) {
        const parent = current || '/';
        const stat = fs.fstatSync(fd);
        if (frame.parents[parent] !== `${stat.dev}:${stat.ino}`) throw new Error('Timelapse source directory changed.');
        current += '/' + part;
        const directory = index < parts.length - 1 ? flags.O_DIRECTORY : 0;
        const next = fs.openSync(`/proc/self/fd/${fd}/${part}`, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK | directory);
        fs.closeSync(fd);
        fd = next;
      }
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || frameStatIdentity(stat) !== frame.identity) throw new Error('Timelapse source frame changed.');
      return fd;
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }

  async function copyFrame(frame, destination, signal) {
    const source = openFrame(frame);
    let output;
    try {
      output = fs.openSync(destination, flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW, 0o600);
      const current = fs.fstatSync(source);
      if (frameStatIdentity(current) !== frame.identity) throw new Error('Timelapse source frame changed.');
      const size = current.size;
      const buffer = Buffer.alloc(64 * 1024);
      let offset = 0;
      while (offset < size) {
        aborted(signal);
        const count = fs.readSync(source, buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (!count) throw new Error('Timelapse source frame truncated.');
        let written = 0;
        while (written < count) {
          // Conservative: available space already excludes copied bytes, while
          // reserved still counts them. This deliberately over-reserves rather
          // than letting concurrent jobs spend the same free bytes. External
          // writers can race statfs; this is not a filesystem quota guarantee.
          checkSpace(reserved, { stage: 'copying' });
          const bytes = fs.writeSync(output, buffer, written, count - written);
          if (!bytes) throw new Error('Timelapse staging write failed.');
          written += bytes;
        }
        offset += count;
        // Bounded copy and an event-loop yield allow cancellation between chunks.
        await new Promise(resolve => setImmediate(resolve));
      }
      aborted(signal);
      if (frameStatIdentity(fs.fstatSync(source)) !== frame.identity) throw new Error('Timelapse source frame changed.');
      // Reject a file/ancestor replacement during the copy, not just changes to
      // the held inode. After this check only the private copy is ever encoded.
      fs.closeSync(openFrame(frame));
    } finally {
      if (output !== undefined) fs.closeSync(output);
      fs.closeSync(source);
    }
  }

  async function stageFrames(frames, { signal } = {}) {
    aborted(signal);
    validateScratch();
    frames = Array.from(frames);
    const size = selectedSize(frames);
    checkSpace(reserved + size, { requestedBytes: size });
    reserved += size;
    let directory;
    let originalDev;
    let originalIno;
    let released = false;
    const derivedLeases = [];

    const cleanup = () => {
      if (released) return;
      try {
        if (directory) fs.rmSync(directory, { recursive: true, force: true });
      } catch (_) {
        // Keep the reservation charged and expose a retry handle to the owner.
        throw Object.assign(budgetError('TIMELAPSE_STAGING_SPACE', 'cleanup'), { cleanup });
      }
      let releaseTotal = size;
      for (const child of derivedLeases) {
        if (!child.released) {
          child.released = true;
          releaseTotal += child.bytes;
        }
      }
      reserved -= releaseTotal;
      released = true;
    };

    function assertOriginalDirectory() {
      if (released) throw isolationError();
      let stat;
      try {
        stat = fs.lstatSync(directory);
      } catch (_) {
        throw isolationError();
      }
      verifyDirectoryStat(stat, originalDev, originalIno);
    }

    function reserveDerivedBytes(bytes) {
      assertOriginalDirectory();
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxStagingBytes - reserved) {
        throw budgetError('TIMELAPSE_STAGING_LIMIT', 'stabilizing', bytes);
      }
      checkSpace(reserved + bytes, { stage: 'stabilizing', requestedBytes: bytes });
      reserved += bytes;

      let derivedDir;
      let derivedDev;
      let derivedIno;
      let derivedReleased = false;

      const derivedCleanup = () => {
        if (derivedReleased) return;
        try {
          if (derivedDir) fs.rmSync(derivedDir, { recursive: true, force: true });
        } catch (_) {
          throw Object.assign(budgetError('TIMELAPSE_STAGING_SPACE', 'cleanup'), { cleanup: derivedCleanup });
        }
        derivedReleased = true;
        reserved -= bytes;
      };

      const childRecord = {
        bytes,
        get released() { return derivedReleased; },
        set released(val) { derivedReleased = val; }
      };
      derivedLeases.push(childRecord);

      try {
        derivedDir = fs.mkdtempSync(path.join(directory, 'derived-'));
        fs.chmodSync(derivedDir, 0o700);
        const dStat = fs.lstatSync(derivedDir);
        verifyDirectoryStat(dStat);
        derivedDev = dStat.dev;
        derivedIno = dStat.ino;
      } catch (error) {
        const failure = error.code === 'ENOSPC' || error.code === 'EDQUOT'
          ? allocationError(error.code.toLowerCase(), 'stabilizing', bytes) : error;
        try {
          derivedCleanup();
        } catch (cleanupError) {
          throw cleanupError;
        }
        derivedLeases.pop();
        throw failure;
      }

      function assertSpace(extraBytes = 0) {
        if (derivedReleased) throw isolationError();
        assertOriginalDirectory();
        let dStat;
        try { dStat = fs.lstatSync(derivedDir); } catch (_) { throw isolationError(); }
        verifyDirectoryStat(dStat, derivedDev, derivedIno);
        if (extraBytes !== 0) {
          if (!Number.isSafeInteger(extraBytes) || extraBytes < 0) {
            throw budgetError('TIMELAPSE_STAGING_LIMIT', 'stabilizing');
          }
        }
        checkSpace(reserved + extraBytes, { stage: 'stabilizing', requestedBytes: extraBytes || null });
      }

      return {
        directory: derivedDir,
        bytes,
        assertSpace,
        cleanup: derivedCleanup
      };
    }

    try {
      directory = createScratchDirectory();
      fs.chmodSync(directory, 0o700);
      const initialStat = fs.lstatSync(directory);
      verifyDirectoryStat(initialStat);
      originalDev = initialStat.dev;
      originalIno = initialStat.ino;
      const photos = [];
      for (const frame of frames) {
        const destination = path.join(directory, `${photos.length}.jpg`);
        await copyFrame(frame, destination, signal);
        photos.push(destination);
      }
      return { photos, cleanup, directory, reserveDerivedBytes };
    } catch (error) {
      const failure = error.code === 'ENOSPC' || error.code === 'EDQUOT'
        ? allocationError(error.code.toLowerCase(), 'copying', size) : error;
      cleanup();
      throw failure;
    }
  }
  return { stageFrames, createScratchDirectory, probeRenderStorage, checkOutputStorage, checkSelectedScratchBytes };
}

module.exports = { createTimelapseFrameStaging, frameStatIdentity };
