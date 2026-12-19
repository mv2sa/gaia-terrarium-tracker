'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = fs.realpathSync(path.resolve(__dirname, '../..'));
// Verified Git inputs at 44890e3, before the five Mirror Stone writer changes.
const PRE_MIRROR_STONE = Object.freeze({
  'lib/services/registry.js': ['909c485f6ec6fa47de7c14a873ecd51693eb53bc', 31364, '49f939148f7916c6059e21263e84d8d5f89c17195b88a5e1bc6b23faecf55a49'],
  'lib/registry-publication.js': ['d7509363fdab762a2b7d5349843249865ffcafde', 13413, '72065ee3b816b81f6ca28ad6ef445157731c4576b5bd960234f2c91a41335f67'],
  'lib/services/config.js': ['ec2d63c721a31e8563329972d3f9c2ca79b7f050', 2290, '9baad0be1b1b43d3f5cd8a96cda108c9ee485b98e8a269d722ef4c283e8487d6'],
  'lib/occupancy-persistence.js': ['0c30aa84ccad791322a2cb7f9d850ddd3312d32f', 9724, 'e33e9f1088c572a07ea8f6b7f4855e95df8984d4f4102e443cb0c076b80f93f2'],
  'lib/services/uploads.js': ['f247619fe484a5ecfe7443dece5f41f2332f0ce8', 6887, '41aee0060a72e37600c5af52f9382ae7086eb3c0d89c933dfb446ea2f24e13cd']
});
const PINS = Object.freeze({
  ...PRE_MIRROR_STONE,
  'lib/services/registry.js': ['7e0a556cc79fd8f1e89f96dff593b6b37b6e453a', 23021, '1d928e41d2d5888150f12aef324570760cb76c8f5d62535cc4b5be1beb42c28f'],
  'lib/registry-publication.js': ['1ed9ebf849fe0ab0c6db9b14f258693cd20ff402', 4970, '7ccf7dda59a054abdcbcc748d2349dbdeae292d4998111d4ff088608cac43d3b'],
  'lib/services/resident-lifecycle.js': ['f52625114b3ad656a8ce000cee4b46707a491c62', 35500, '6f68c4a0b3bd9889adb3c0194371e5421cd04c569dbcd6b9522b2dc6e05a4b4c'],
  'lib/restore-jobs.js': ['fd0499c7a7280357ff9858b986b4e4249d6ddfe8', 26455, 'bc9f43d6731bdff40bcb04a3ecf948cacb077794f05f15af4d6100e1ec7634c3'],
  'lib/atomic-write-stream.js': ['d890beba0f9c04c4812d53577df0a6aa90975d89', 19243, '8bfd78ff99e1b128e25018201f5c488373f106d043cc9e9785620a9a64e76212'],
  'lib/sensor-authority-dla/restore.js': ['8d239840efd93bf66c9cc3347381231a40008c30', 15197, '92f1ded79340805005152859643317791d63b00356ed5156532479aac5ef121c'],
  'lib/authorization.js': ['5b141cfab15c22c64b9883fb5ad82b8b10e67f5c', 22246, '913b96c388bdb166320c1c44d0a8779624166d9789124a712e9cd45f0b9452c5']
});
const ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', HOME: '/nonexistent' };
const cache = new Map();

function loadPinned(relative, [oid, size, digest]) {
  if (!cache.has(oid)) {
    const bytes = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'cat-file', 'blob', oid],
      { cwd: ROOT, env: ENV, encoding: null, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    const blob = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (bytes.length !== size || blob !== oid || crypto.createHash('sha256').update(bytes).digest('hex') !== digest) {
      throw new Error(`Babylon predecessor pin mismatch: ${relative}`);
    }
    cache.set(oid, Buffer.from(bytes));
  }
  return Buffer.from(cache.get(oid));
}

function installView(pins) {
  let pinned = new Map(Object.entries(pins).map(([relative, pin]) => [path.join(ROOT, relative), loadPinned(relative, pin)]));
  const descriptors = new Map();
  const original = { readFileSync: fs.readFileSync, openSync: fs.openSync, closeSync: fs.closeSync };
  function read(target, ...args) {
    if (pinned && typeof target === 'number' && descriptors.has(target)) {
      return fs.readFileSync(descriptors.get(target), ...args);
    }
    const bytes = pinned && typeof target === 'string' && pinned.get(path.resolve(target));
    if (!bytes) return original.readFileSync.call(this, target, ...args);
    const options = args[0];
    const encoding = typeof options === 'string' ? options : options?.encoding;
    return encoding ? bytes.toString(encoding) : Buffer.from(bytes);
  }
  function open(target, flags, ...args) {
    const fd = original.openSync.call(this, target, flags, ...args);
    if (pinned && typeof target === 'string' && flags === (fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW) &&
        pinned.has(path.resolve(target)) && fs.fstatSync(fd).isFile()) descriptors.set(fd, path.resolve(target));
    return fd;
  }
  function close(fd, ...args) {
    descriptors.delete(fd);
    return original.closeSync.call(this, fd, ...args);
  }
  fs.readFileSync = read;
  fs.openSync = open;
  fs.closeSync = close;
  return () => {
    pinned = null;
    descriptors.clear();
    if (fs.readFileSync === read) fs.readFileSync = original.readFileSync;
    if (fs.openSync === open) fs.openSync = original.openSync;
    if (fs.closeSync === close) fs.closeSync = original.closeSync;
  };
}

function installBabylonPredecessorView() { return installView(PINS); }
function installMirrorStonePredecessorView() { return installView(PRE_MIRROR_STONE); }

function usePreMirrorStoneWriters() {
  let restore;
  beforeEach(() => { restore = installMirrorStonePredecessorView(); });
  afterEach(() => { restore(); });
}

module.exports = { installBabylonPredecessorView, installMirrorStonePredecessorView, usePreMirrorStoneWriters };
