'use strict';

const { measurementError } = require('./resident-measurement-core');

const LEDGER_READ_LIMIT = 50 * 1024 * 1024;
const LEDGER_APPEND_LIMIT = 45 * 1024 * 1024;
const PREFERENCE_LIMIT = 1024 * 1024;

function assertLinuxAndConstants(fs, prefix) {
  if (process.platform !== 'linux') {
    throw measurementError(prefix, 'PATH_UNSAFE', 503);
  }
  const c = fs?.constants || {};
  if (!Number.isInteger(c.O_DIRECTORY) || c.O_DIRECTORY <= 0 ||
      !Number.isInteger(c.O_NOFOLLOW) || c.O_NOFOLLOW <= 0 ||
      !Number.isInteger(c.O_NONBLOCK) || c.O_NONBLOCK <= 0) {
    throw measurementError(prefix, 'PATH_UNSAFE', 503);
  }
}

function validateSegment(seg, prefix) {
  if (typeof seg !== 'string' || !seg.trim() ||
      seg.includes('\0') || seg.includes('/') || seg.includes('\\') ||
      seg === '.' || seg === '..') {
    throw measurementError(prefix, 'PATH_UNSAFE', 503);
  }
}

function assertProcFdPath(fs, fd, expectedPath, prefix) {
  let link;
  try {
    link = fs.readlinkSync(`/proc/self/fd/${fd}`);
  } catch (_) {
    throw measurementError(prefix, 'PATH_UNSAFE', 503);
  }
  if (link !== expectedPath) {
    throw measurementError(prefix, 'PATH_UNSAFE', 503);
  }
}

function withAnchoredDirs(fs, path, root, segments, create, fn, prefix) {
  assertLinuxAndConstants(fs, prefix);
  if (typeof root !== 'string' || !root.trim()) {
    throw measurementError(prefix, 'PATH_UNSAFE', 503);
  }
  const resolvedRoot = path.resolve(root);
  if (root !== resolvedRoot) {
    throw measurementError(prefix, 'PATH_UNSAFE', 503);
  }

  let rootFd;
  try {
    if (fs.realpathSync(resolvedRoot) !== resolvedRoot) {
      throw measurementError(prefix, 'PATH_UNSAFE', 503);
    }
    rootFd = fs.openSync(resolvedRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  } catch (err) {
    if (err && err.code === 'ENOENT') throw err;
    if (err && err.code === `${prefix}_PATH_UNSAFE`) throw err;
    throw measurementError(prefix, 'PATH_UNSAFE', 503);
  }

  const fdStack = [{ fd: rootFd, expected: resolvedRoot }];
  let isCommitted = false;
  let opError = null;

  try {
    const rootStat = fs.fstatSync(rootFd);
    if (typeof rootStat.isDirectory !== 'function' || !rootStat.isDirectory()) {
      throw measurementError(prefix, 'PATH_UNSAFE', 503);
    }
    assertProcFdPath(fs, rootFd, resolvedRoot, prefix);
    const rootDev = rootStat.dev;

    for (const seg of segments) {
      validateSegment(seg, prefix);
      const parent = fdStack[fdStack.length - 1];
      const expectedPath = path.join(parent.expected, seg);
      const procPath = `/proc/self/fd/${parent.fd}/${seg}`;

      let segFd;
      try {
        segFd = fs.openSync(procPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          if (!create) {
            for (const item of fdStack) {
              assertProcFdPath(fs, item.fd, item.expected, prefix);
            }
            return fn(null);
          }
          try {
            fs.mkdirSync(procPath, 0o700);
          } catch (mkErr) {
            if (!mkErr || mkErr.code !== 'EEXIST') {
              throw measurementError(prefix, 'PATH_UNSAFE', 503);
            }
          }
          fs.fsyncSync(parent.fd);
          try {
            segFd = fs.openSync(procPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
          } catch (_) {
            throw measurementError(prefix, 'PATH_UNSAFE', 503);
          }
        } else {
          throw measurementError(prefix, 'PATH_UNSAFE', 503);
        }
      }

      fdStack.push({ fd: segFd, expected: expectedPath });

      const segStat = fs.fstatSync(segFd);
      if (typeof segStat.isDirectory !== 'function' || !segStat.isDirectory() || segStat.dev !== rootDev) {
        throw measurementError(prefix, 'PATH_UNSAFE', 503);
      }
      assertProcFdPath(fs, segFd, expectedPath, prefix);
    }

    const leafDir = fdStack[fdStack.length - 1];
    const ctx = {
      dirFd: leafDir.fd,
      dirWant: leafDir.expected,
      recheck() {
        for (const item of fdStack) {
          assertProcFdPath(fs, item.fd, item.expected, prefix);
        }
      },
      markCommitted() {
        isCommitted = true;
      }
    };

    return fn(ctx);
  } catch (err) {
    opError = err;
    throw err;
  } finally {
    let firstCloseError = null;
    while (fdStack.length > 0) {
      const item = fdStack.pop();
      try {
        fs.closeSync(item.fd);
      } catch (cErr) {
        if (!firstCloseError) firstCloseError = cErr;
      }
    }
    if (!opError && !isCommitted && firstCloseError) {
      throw firstCloseError;
    }
  }
}

function readCareFileAnchored(fs, path, root, segments, leafName, limit, prefix) {
  validateSegment(leafName, prefix);
  return withAnchoredDirs(fs, path, root, segments, false, ctx => {
    if (!ctx) return null;
    const expectedLeaf = path.join(ctx.dirWant, leafName);
    const procLeaf = `/proc/self/fd/${ctx.dirFd}/${leafName}`;

    let leafFd;
    try {
      leafFd = fs.openSync(procLeaf, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        ctx.recheck();
        return null;
      }
      if (err && (err.code === 'ELOOP' || err.code === 'EISDIR' || err.code === 'ENXIO')) {
        throw measurementError(prefix, 'PATH_UNSAFE', 503);
      }
      throw err;
    }

    let opError = null;
    try {
      const stat = fs.fstatSync(leafFd);
      if (typeof stat.isFile !== 'function' || !stat.isFile() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size) || stat.size < 0) {
        throw measurementError(prefix, 'PATH_UNSAFE', 503);
      }
      assertProcFdPath(fs, leafFd, expectedLeaf, prefix);
      if (stat.size > limit) {
        throw measurementError(prefix, 'READ_LIMIT', 503);
      }

      ctx.recheck();

      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(leafFd, bytes, offset, Math.min(64 * 1024, bytes.length - offset), offset);
        if (!count) throw measurementError(prefix, 'LEDGER_CHANGED', 503);
        offset += count;
      }

      const probe = Buffer.alloc(1);
      if (fs.readSync(leafFd, probe, 0, 1, offset) || fs.fstatSync(leafFd).size !== stat.size) {
        throw measurementError(prefix, 'LEDGER_CHANGED', 503);
      }

      ctx.recheck();
      return bytes;
    } catch (err) {
      opError = err;
      throw err;
    } finally {
      try {
        fs.closeSync(leafFd);
      } catch (cErr) {
        if (!opError) throw cErr;
      }
    }
  }, prefix);
}

function appendCareFileAnchored(fs, path, root, segments, leafName, bytes, event, prefix) {
  validateSegment(leafName, prefix);
  const separator = bytes.length && bytes[bytes.length - 1] !== 10 ? '\n' : '';
  const content = `${separator}${JSON.stringify(event)}\n`;
  if (bytes.length + Buffer.byteLength(content) > LEDGER_APPEND_LIMIT) {
    throw measurementError(prefix, 'LEDGER_CAPACITY', 413);
  }

  return withAnchoredDirs(fs, path, root, segments, true, ctx => {
    const expectedLeaf = path.join(ctx.dirWant, leafName);
    const procLeaf = `/proc/self/fd/${ctx.dirFd}/${leafName}`;

    let leafFd;
    let created = false;
    let initialStat = null;

    if (bytes.length === 0) {
      try {
        leafFd = fs.openSync(
          procLeaf,
          fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY |
          fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
          0o600
        );
        created = true;
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          try {
            leafFd = fs.openSync(
              procLeaf,
              fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
            );
          } catch (_) {
            throw measurementError(prefix, 'PATH_UNSAFE', 503);
          }
        } else {
          throw measurementError(prefix, 'PATH_UNSAFE', 503);
        }
      }
    } else {
      try {
        leafFd = fs.openSync(
          procLeaf,
          fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
        );
      } catch (err) {
        if (err && err.code === 'ENOENT') throw measurementError(prefix, 'LEDGER_CHANGED', 409);
        throw measurementError(prefix, 'PATH_UNSAFE', 503);
      }
    }

    let written = false;

    try {
      initialStat = fs.fstatSync(leafFd);
      if (typeof initialStat.isFile !== 'function' || !initialStat.isFile() || initialStat.nlink !== 1) {
        throw measurementError(prefix, 'PATH_UNSAFE', 503);
      }
      if (initialStat.size !== bytes.length) {
        throw measurementError(prefix, 'LEDGER_CHANGED', 409);
      }
      assertProcFdPath(fs, leafFd, expectedLeaf, prefix);

      ctx.recheck();

      const buf = Buffer.from(content, 'utf8');
      let offset = 0;
      while (offset < buf.length) {
        const remaining = buf.length - offset;
        const count = fs.writeSync(leafFd, buf, offset, remaining);
        if (!Number.isSafeInteger(count) || count <= 0 || count > remaining) {
          const err = new Error('EIO: writeSync returned no progress');
          err.code = 'EIO';
          throw err;
        }
        offset += count;
      }
      written = true;

      fs.fsyncSync(leafFd);
      ctx.markCommitted();
    } catch (opErr) {
      if (created && !written) {
        try {
          const stFd = fs.fstatSync(leafFd);
          if (stFd && stFd.dev === initialStat?.dev && stFd.ino === initialStat?.ino && stFd.size === 0) {
            const stNamed = fs.lstatSync(procLeaf);
            if (
              stNamed &&
              typeof stNamed.isFile === 'function' &&
              stNamed.isFile() &&
              !stNamed.isSymbolicLink() &&
              stNamed.nlink === 1 &&
              stNamed.dev === initialStat.dev &&
              stNamed.ino === initialStat.ino &&
              stNamed.size === 0
            ) {
              fs.unlinkSync(procLeaf);
              fs.fsyncSync(ctx.dirFd);
            }
          }
        } catch (_) {}
      }
      throw opErr;
    } finally {
      try {
        fs.closeSync(leafFd);
      } catch (_) {}
    }

    fs.fsyncSync(ctx.dirFd);
  }, prefix);
}

function writePreferenceAnchored(fs, path, root, segments, leafName, value, writePreference, prefix) {
  validateSegment(leafName, prefix);
  const content = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(content) > PREFERENCE_LIMIT) {
    throw measurementError(prefix, 'PREFERENCE_CAPACITY', 413);
  }

  return withAnchoredDirs(fs, path, root, segments, true, ctx => {
    const procLeaf = `/proc/self/fd/${ctx.dirFd}/${leafName}`;

    try {
      const stat = fs.lstatSync(procLeaf);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
        throw measurementError(prefix, 'PATH_UNSAFE', 503);
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }

    ctx.recheck();
    try {
      writePreference(procLeaf, content);
      ctx.markCommitted();
    } catch (prefErr) {
      if (prefErr && prefErr.replacementVisible) {
        ctx.markCommitted();
      }
      throw prefErr;
    }
  }, prefix);
}

module.exports = {
  assertLinuxAndConstants,
  validateSegment,
  assertProcFdPath,
  withAnchoredDirs,
  readCareFileAnchored,
  appendCareFileAnchored,
  writePreferenceAnchored,
  LEDGER_READ_LIMIT,
  LEDGER_APPEND_LIMIT,
  PREFERENCE_LIMIT
};
