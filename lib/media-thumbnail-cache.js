'use strict';

const { thumbnailDimensions, thumbnailError } = require('./media-thumbnail-source');

// Single writer, dedicated private root. Only /proc/self/fd kernel links are
// followed. Directory enumeration and eviction yield every 32 metadata entries;
// only the selected hit is ever read. No JPEG body is read for quota accounting.
function createThumbnailCache({ fs, path, crypto, cacheRoot, now, limits, profile }) {
  const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK, O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
  if (!path.isAbsolute(cacheRoot) || path.resolve(cacheRoot) !== cacheRoot || cacheRoot === '/') {
    throw new TypeError('A trusted absolute private thumbnail cache root is required.');
  }
  const owned = new RegExp(`^${profile}-[a-f0-9]{64}-[a-f0-9]{64}\\.jpg$`);
  const staging = /^\.thumbnail-[a-f0-9]{32}\.tmp$/;
  let inventory = new Map();
  let totalBytes = 0;
  let signature;
  let maintenance = inventory.keys();

  function check(signal) {
    if (signal.aborted) throw thumbnailError('rejected');
  }

  async function yieldBatch(signal) {
    await new Promise(resolve => setImmediate(resolve));
    check(signal);
  }

  async function withRoot(operation) {
    const directories = [];
    try {
      let parent = '/';
      for (const component of cacheRoot.slice(1).split('/')) {
        const entry = path.join(parent, component);
        try { fs.mkdirSync(entry, { mode: 0o700 }); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        const fd = fs.openSync(entry, O_RDONLY | O_NOFOLLOW | O_DIRECTORY);
        directories.push(fd);
        parent = `/proc/self/fd/${fd}`;
      }
      const rootFd = directories[directories.length - 1];
      if (fs.fstatSync(rootFd).mode & 0o077) throw thumbnailError('failed');
      return await operation(parent, rootFd);
    } catch (error) {
      signature = undefined;
      throw error;
    } finally {
      for (const fd of directories.reverse()) fs.closeSync(fd);
    }
  }

  function stamp(fd) {
    const stat = fs.fstatSync(fd);
    return [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs].join(':');
  }

  function privateFile(stat) {
    return stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600;
  }

  function validStat(stat) {
    return privateFile(stat) && stat.size > 0 && stat.size <= limits.outputBytes;
  }

  function expired(stat) {
    return stat.mtimeMs > now() || now() - stat.mtimeMs >= limits.ttlMs;
  }

  function remove(parent, name, expected) {
    const current = fs.lstatSync(path.join(parent, name));
    if (!privateFile(current) || current.dev !== expected.dev || current.ino !== expected.ino) {
      throw thumbnailError('failed');
    }
    fs.unlinkSync(path.join(parent, name));
    if (inventory.has(name)) totalBytes -= inventory.get(name).size;
    inventory.delete(name);
  }

  async function audit(parent, rootFd, signal) {
    if (signature === stamp(rootFd)) return;
    const entries = new Map();
    let bytes = 0;
    const directory = fs.opendirSync(parent, { bufferSize: 32 });
    try {
      let entry;
      let count = 0;
      while ((entry = directory.readSync()) !== null) {
        check(signal);
        const stat = fs.lstatSync(path.join(parent, entry.name));
        // Unknown names, symlinks, hard links and nonprivate files are foreign.
        // Never delete them or pretend the dedicated-root quota is trustworthy.
        if ((!owned.test(entry.name) && !staging.test(entry.name)) || !privateFile(stat)) {
          throw thumbnailError('failed');
        }
        if (staging.test(entry.name)) remove(parent, entry.name, stat);
        else {
          entries.set(entry.name, stat); // Includes empty, corrupt and oversized JPEGs.
          bytes += stat.size;
        }
        if (entries.size > limits.cacheEntries) throw thumbnailError('failed');
        if (++count % 32 === 0) await yieldBatch(signal);
      }
      inventory = entries;
      totalBytes = bytes;
      maintenance = inventory.keys();
      signature = stamp(rootFd);
    } finally { directory.closeSync(); }
  }

  function maintain(parent, keep) {
    // Rolling metadata recheck catches in-place changes without rescanning the
    // directory or allocating an unbounded list on every request.
    for (let i = 0; i < 32; i++) {
      const next = maintenance.next();
      if (next.done) { maintenance = inventory.keys(); break; }
      const name = next.value;
      const stat = fs.lstatSync(path.join(parent, name));
      if (!privateFile(stat)) throw thumbnailError('failed');
      totalBytes += stat.size - inventory.get(name).size;
      inventory.set(name, stat);
      if (name !== keep && (!validStat(stat) || expired(stat))) remove(parent, name, stat);
    }
  }

  function readFile(parent, name) {
    let fd;
    try {
      fd = fs.openSync(path.join(parent, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!validStat(stat)) throw thumbnailError('failed');
      if (expired(stat)) return null;
      const bytes = Buffer.alloc(stat.size);
      if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw thumbnailError('failed');
      const dimensions = thumbnailDimensions(bytes);
      if (!dimensions) throw thumbnailError('failed');
      return { bytes, ...dimensions };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  async function reserve(parent, name, bytes, signal) {
    // Recheck metadata before any allocation, including in-place size changes.
    let total = 0;
    let count = 0;
    for (const key of inventory.keys()) {
      const stat = fs.lstatSync(path.join(parent, key));
      if (!privateFile(stat)) throw thumbnailError('failed');
      inventory.set(key, stat);
      total += stat.size;
      if (++count % 32 === 0) await yieldBatch(signal);
    }
    totalBytes = total;
    await trim(parent, name, bytes, inventory.has(name) ? 0 : 1, signal);
  }

  async function trim(parent, name, bytes, extraEntry, signal) {
    let count = 0;
    for (const [key, stat] of inventory) {
      if (totalBytes + bytes <= limits.cacheBytes && inventory.size + extraEntry <= limits.cacheEntries) break;
      if (key !== name) {
        remove(parent, key, stat);
      }
      if (++count % 32 === 0) await yieldBatch(signal);
    }
    // Peak bytes include both the old destination and the complete staging file.
    // One temporary directory entry is allowed in addition to the final entry cap.
    if (totalBytes + bytes > limits.cacheBytes || inventory.size + extraEntry > limits.cacheEntries) {
      throw thumbnailError('failed');
    }
    check(signal);
  }

  function key(scopeKey, sourceKind, digest) {
    const scope = crypto.createHash('sha256').update(JSON.stringify([scopeKey, sourceKind])).digest('hex');
    return `${profile}-${scope}-${digest}.jpg`;
  }

  function get(name, signal) {
    return withRoot(async (parent, rootFd) => {
      await audit(parent, rootFd, signal);
      check(signal);
      maintain(parent, name);
      await trim(parent, name, 0, 0, signal);
      signature = stamp(rootFd);
      return readFile(parent, name);
    });
  }

  function put(name, bytes, signal, verify) {
    return withRoot(async (parent, rootFd) => {
      await audit(parent, rootFd, signal);
      await reserve(parent, name, bytes.length, signal);
      await verify(); // Scope/ownership/current-path validation after async maintenance.
      check(signal);
      const destination = path.join(parent, name);
      try {
        if (!validStat(fs.lstatSync(destination))) throw thumbnailError('failed');
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const temporary = path.join(parent, `.thumbnail-${crypto.randomBytes(16).toString('hex')}.tmp`);
      let fd;
      let created = false;
      try {
        fd = fs.openSync(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
        created = true;
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
        const stat = fs.fstatSync(fd);
        if (!validStat(stat)) throw thumbnailError('failed');
        fs.closeSync(fd);
        fd = undefined;
        fs.renameSync(temporary, destination);
        created = false;
        totalBytes += stat.size - (inventory.get(name)?.size || 0);
        inventory.set(name, stat);
        signature = stamp(rootFd);
        return path.join(cacheRoot, name);
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
        if (created) fs.unlinkSync(temporary);
      }
    });
  }

  return { key, get, put, publicPath: name => path.join(cacheRoot, name) };
}

module.exports = { createThumbnailCache };
