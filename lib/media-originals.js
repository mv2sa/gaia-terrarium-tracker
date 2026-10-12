'use strict';

const { Readable } = require('stream');

function mediaFailure(code) {
  return Object.assign(new Error('Media original unavailable.'), { code });
}

// Linux only: the sole trusted symlink traversal is the kernel's /proc/self/fd
// namespace. Each source component is opened NOFOLLOW relative to its pinned parent.
function createMediaOriginals({ fs, path }) {
  const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = fs.constants;
  const identityKeys = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'];

  function closeDirectories(directories) {
    let failure;
    for (const directory of directories.reverse()) {
      try { fs.closeSync(directory); }
      catch (error) { failure = error; }
    }
    if (failure) throw failure;
  }

  function open({ root, relativePath, expectedIdentity, lazy = false }) {
    if (typeof relativePath !== 'string' || !relativePath ||
        path.isAbsolute(relativePath) || /[\0\\]/.test(relativePath) ||
        relativePath.split('/').some(part => !part || part === '.' || part === '..')) {
      throw mediaFailure('MEDIA_INVALID_PATH');
    }
    const directories = [];
    let fd;
    let size;
    let identity;
    try {
      try {
        let parent = '/';
        const components = [...path.resolve(root).split('/').filter(Boolean), ...relativePath.split('/')];
        const filename = components.pop();
        for (const component of components) {
          const entry = path.join(parent, component);
          if (fs.lstatSync(entry).isSymbolicLink()) throw mediaFailure('MEDIA_INVALID_PATH');
          const directory = fs.openSync(entry, O_RDONLY | O_NOFOLLOW | O_DIRECTORY);
          directories.push(directory);
          parent = `/proc/self/fd/${directory}`;
        }
        fd = fs.openSync(path.join(parent, filename), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) throw mediaFailure('MEDIA_INVALID_PATH');
        identity = Object.freeze(Object.fromEntries(identityKeys.map(key => [key, stat[key]])));
        size = stat.size;
        if (expectedIdentity !== undefined &&
            identityKeys.some(key => identity[key] !== expectedIdentity?.[key])) {
          throw mediaFailure('MEDIA_CHANGED');
        }
      } finally {
        closeDirectories(directories);
      }
    } catch (error) {
      if (fd !== undefined) fs.closeSync(fd);
      throw error;
    }

    let source;
    let sourceClosed;
    let stream;
    let closed = false;
    let ownsFd = size !== 0;
    if (!ownsFd) fs.closeSync(fd);
    function close() {
      closed = true;
      if (ownsFd) {
        ownsFd = false;
        fs.closeSync(fd);
      }
      source?.destroy();
      stream?.destroy();
    }
    function streamRange({ start = 0, end = size - 1 } = {}) {
      if (closed) throw mediaFailure('MEDIA_CLOSED');
      if (stream) throw mediaFailure('MEDIA_STREAM_STARTED');
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
          end >= size || (end < start && !(size === 0 && start === 0 && end === -1))) {
        close();
        throw mediaFailure('MEDIA_INVALID_RANGE');
      }
      try {
        // No pathname lookup, even when stream creation is deferred for HTTP headers.
        source = size === 0 ? Readable.from([])
          : fs.createReadStream(null, { fd, autoClose: true, start, end });
        ownsFd = false;
      } catch (error) {
        close();
        throw error;
      }
      source.on('error', () => {});
      sourceClosed = new Promise(resolve => source.once('close', resolve));
      stream = Readable.from((async function* () {
        let received = 0;
        try {
          for await (const chunk of source) {
            received += chunk.length;
            yield chunk;
          }
          if (received !== end - start + 1) throw mediaFailure('MEDIA_SHORT_READ');
        } finally {
          source.destroy();
          await sourceClosed;
        }
      })(), { objectMode: false });
      stream.once('close', close);
      return stream;
    }
    if (!lazy) streamRange();
    // fd is informational only (already closed for empty files). The stream owns
    // it; callers must consume stream or call close(), never close fd themselves.
    return { fd, size, identity, get stream() { return stream || streamRange(); }, streamRange, close };
  }

  return { open };
}

module.exports = { createMediaOriginals };
