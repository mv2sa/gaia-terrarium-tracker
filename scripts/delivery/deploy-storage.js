'use strict';

const path = require('path');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../lib/atomic-write');
const { fail, hash } = require('./deploy-policy');

function createStorage(fs, uid) {
  function safe(file, directory = false, privateMode = false) {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile()) || (!directory && stat.nlink !== 1) ||
        fs.realpathSync(file) !== file || stat.uid !== uid || (stat.mode & 0o022) ||
        (privateMode && (stat.mode & 0o077))) fail('DEPLOY_PATH');
    return stat;
  }
  function root(directory, privateMode = false, owned = true) {
    if (!path.isAbsolute(directory) || path.resolve(directory) !== directory) fail('DEPLOY_PATH');
    if (owned) safe(directory, true, privateMode);
    else {
      const stat = fs.lstatSync(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(directory) !== directory || (stat.mode & 0o022)) fail('DEPLOY_PATH');
    }
    // A sticky system temporary ancestor is not an editable caller-owned directory.
    for (let ancestor = path.dirname(directory); ancestor !== path.dirname(ancestor); ancestor = path.dirname(ancestor)) {
      const stat = fs.lstatSync(ancestor);
      if (stat.isSymbolicLink() || !stat.isDirectory() || ((stat.mode & 0o022) && !(stat.uid === 0 && (stat.mode & 0o1000)))) fail('DEPLOY_PATH');
    }
    return directory;
  }
  function read(file, privateMode = false) {
    safe(file, false, privateMode);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o022)) fail('DEPLOY_PATH');
      return fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
  }
  function write(file, bytes) {
    if (fs.existsSync(file)) safe(file, false, true);
    writeFileAtomicDurable(fs, file, bytes, { mode: 0o600 });
  }
  function exclusive(file, bytes) {
    const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
    try {
      const buffer = Buffer.from(bytes);
      for (let offset = 0; offset < buffer.length;) {
        const written = fs.writeSync(fd, buffer, offset, buffer.length - offset, null);
        if (!Number.isInteger(written) || written <= 0) fail('DEPLOY_DURABILITY');
        offset += written;
      }
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fsyncDirectory(fs, path.dirname(file));
  }
  async function lock(state, fn, { privateMode = true, name = 'deployment.lock' } = {}) {
    root(state, privateMode);
    const directory = path.join(state, name);
    try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (_) { fail('DEPLOY_LOCKED'); }
    fsyncDirectory(fs, state);
    try { return await fn(); } finally { fs.rmdirSync(directory); fsyncDirectory(fs, state); }
  }
  function outside(state, roots) {
    root(state, true);
    for (const care of roots) {
      root(care, false, false);
      const relative = path.relative(care, state), reverse = path.relative(state, care);
      if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..') ||
          !reverse || (!reverse.startsWith(`..${path.sep}`) && reverse !== '..')) fail('DEPLOY_STATE_LOCATION');
    }
  }
  const json = file => JSON.parse(read(file, true).toString('utf8'));
  const save = (file, data) => write(file, `${JSON.stringify(data)}\n`);
  return { fs, safe, root, read, write, exclusive, lock, outside, json, save,
    fileHash: file => hash(read(file)) };
}

module.exports = { createStorage };
