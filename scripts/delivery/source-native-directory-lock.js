'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { directoryIdentity } = require('./source-supervision-retirement-view');

const held = new Set();
const fail = () => { throw new Error('Source directory lock unavailable.'); };

// Lock the existing directory itself. flock(1) inherits our open file
// description at fd 3; our fd holds the lock after the child exits.
function withSourceDirectoryLock(directory, action, { expected, privateMode = false } = {}) {
  if (path.resolve(directory) !== directory || typeof action !== 'function') fail();
  const inodes = new Map();
  if (expected) inodes.set(directory, `${expected.device}:${expected.inode}`);
  const check = () => directoryIdentity(directory, inodes, privateMode);
  const { device, inode } = check(), key = `${device}:${inode}`;
  if (held.has(key)) fail();
  held.add(key);
  let fd;
  try {
    fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd);
    if (!opened.isDirectory() || opened.uid !== process.getuid() || opened.dev !== device || opened.ino !== inode) fail();
    execFileSync('/usr/bin/flock', ['--exclusive', '--timeout', '1', '3'],
      { stdio: ['ignore', 'ignore', 'ignore', fd], env: { LC_ALL: 'C' }, timeout: 2000 });
    check();
    const result = action();
    if (result && typeof result.then === 'function') { Promise.resolve(result).catch(() => {}); fail(); }
    check();
    return result;
  } finally {
    try { if (fd !== undefined) fs.closeSync(fd); } finally { held.delete(key); }
  }
}

module.exports = { withSourceDirectoryLock };
