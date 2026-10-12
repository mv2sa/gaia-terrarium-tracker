'use strict';

const { Readable } = require('stream');

function archiveFailure(status, code) {
  return Object.assign(new Error('Historical archive unavailable.'), { status, code });
}

const RULES = [
  ['observations', 'observation', /^\d{4}-\d{2}-\d{2}-observations\.jsonl$/],
  // Legacy daily originals omit the cadence suffix; never widen to arbitrary JSON.
  ['observations', 'report', /^(?:\d{4}-\d{2}-\d{2}(?:-(?:daily|weekly))?|\d{4}-\d{2}-monthly|\d{4}-Q[1-4]-quarterly|\d{4}-yearly)-report\.json$/],
  ['diagnostics', 'diagnostic', /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/]
];

// Linux-only descriptor-relative traversal. /proc/self/fd is the kernel descriptor
// namespace, not a source-data symlink. Every source component is opened NOFOLLOW;
// renaming/replacing a parent cannot redirect later lookups into another tree.
function createHistoricalArchiveFiles({ fs, path }) {
  const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = fs.constants;

  function withDirectory(absolute, visit) {
    const descriptors = [];
    try {
      let current = '/';
      for (const component of path.resolve(absolute).split('/').filter(Boolean)) {
        const fd = fs.openSync(path.join(current, component), O_RDONLY | O_NOFOLLOW | O_DIRECTORY);
        descriptors.push(fd);
        current = `/proc/self/fd/${fd}`;
      }
      return visit(current);
    } finally {
      for (const fd of descriptors.reverse()) fs.closeSync(fd);
    }
  }

  function withArchiveDirectory(root, directory, visit) {
    return withDirectory(root, parent => {
      let fd;
      try { fd = fs.openSync(`${parent}/${directory}`, O_RDONLY | O_NOFOLLOW | O_DIRECTORY); }
      catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      try { return visit(`/proc/self/fd/${fd}`); }
      finally { fs.closeSync(fd); }
    });
  }

  function openFile(filename) {
    const fd = fs.openSync(filename, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw archiveFailure(503, 'ARCHIVE_UNAVAILABLE');
      return { fd, size: stat.size };
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }

  function scan(root, visit) {
    for (const directory of ['observations', 'diagnostics']) {
      withArchiveDirectory(root, directory, base => {
        const dir = fs.opendirSync(base);
        try {
          let entry;
          while ((entry = dir.readSync()) !== null) {
            if (!entry.isFile()) continue;
            const rule = RULES.find(([location, , pattern]) => location === directory && pattern.test(entry.name));
            if (rule) visit({ directory, filename: entry.name, kind: rule[1], file: `${base}/${entry.name}` });
          }
        } finally { dir.closeSync(); }
      });
    }
  }

  function streamFile(file) {
    const { fd, size } = openFile(file);
    // An initially empty file has no range to read. Close the verified descriptor
    // rather than passing end=-1 (or accidentally reading later appended bytes).
    if (size === 0) {
      fs.closeSync(fd);
      return { size, stream: Readable.from([]) };
    }
    let source;
    try {
      // Initial byte-range snapshot, not an atomic snapshot of in-place edits.
      // Ownership of the verified fd passes to the stream; no second path lookup.
      source = fs.createReadStream(null, { fd, autoClose: true, start: 0, end: size - 1 });
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
    // Cancellation can precede the generator's first read. Keep late cleanup
    // errors handled even then; the async iterator propagates them while reading
    // and waits for the auto-closing ReadStream's descriptor cleanup on completion.
    source.on('error', () => {});
    const sourceClosed = new Promise(resolve => source.once('close', resolve));
    const stream = Readable.from((async function* () {
      let received = 0;
      try {
        for await (const chunk of source) {
          received += chunk.length;
          yield chunk;
        }
        if (received !== size) throw archiveFailure(503, 'ARCHIVE_SHORT_READ');
      } finally {
        source.destroy();
        await sourceClosed;
      }
    })(), { objectMode: false });
    // Also covers cancellation before the async generator's first read.
    stream.once('close', () => source.destroy());
    return { size, stream };
  }

  return { scan, openFile, streamFile };
}

module.exports = { createHistoricalArchiveFiles, archiveFailure };
