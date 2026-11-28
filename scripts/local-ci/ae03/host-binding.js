'use strict';

const fs = require('node:fs');

function validateHostView(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'mountDevice,mountInode,pidDevice,pidInode,tmpDevice,tmpInode,uid' ||
      !['uid', 'tmpDevice', 'pidDevice', 'mountDevice'].every(key =>
        Number.isSafeInteger(value[key]) && value[key] >= 0) ||
      !['tmpInode', 'pidInode', 'mountInode'].every(key =>
        Number.isSafeInteger(value[key]) && value[key] > 0)) throw new Error('AE03_HOST_INVALID');
  return value;
}

function nativeHostView() {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') throw new Error('AE03_HOST_UNAVAILABLE');
  const tmp = fs.lstatSync('/tmp');
  if (!tmp.isDirectory() || tmp.isSymbolicLink()) throw new Error('AE03_HOST_UNAVAILABLE');
  const pid = fs.statSync('/proc/self/ns/pid');
  const mount = fs.statSync('/proc/self/ns/mnt');
  return validateHostView({ uid: process.getuid(), tmpDevice: tmp.dev, tmpInode: tmp.ino,
    pidDevice: pid.dev, pidInode: pid.ino, mountDevice: mount.dev, mountInode: mount.ino });
}

function sameHostView(expected, actual) {
  validateHostView(expected); validateHostView(actual);
  return Object.keys(expected).every(key => expected[key] === actual[key]);
}

module.exports = { validateHostView, nativeHostView, sameHostView };
