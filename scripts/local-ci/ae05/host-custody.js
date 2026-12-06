'use strict';

const fs = require('node:fs');
const { bootId } = require('../gate-receipt');
const { identity } = require('../delivery-supervision');
const { nativeHostView, sameHostView, validateHostView } = require('../ae03/host-binding');

function assertCoordinatorHost(expected, boot) {
  if (boot !== bootId() || !sameHostView(expected, nativeHostView())) throw new Error('AE05_HOST_CHANGED');
}

function assertDispatcherHost(dispatcher, expected, boot) {
  validateHostView(expected);
  if (!dispatcher || !Number.isSafeInteger(dispatcher.pid) || dispatcher.pid < 2 ||
      typeof dispatcher.start !== 'string' || !/^[1-9]\d*$/.test(dispatcher.start) ||
      dispatcher.boot !== boot || boot !== bootId()) throw new Error('AE05_DISPATCHER_HOST_CHANGED');
  const before = identity(dispatcher.pid);
  const base = `/proc/${dispatcher.pid}`;
  const proc = fs.statSync(base);
  const tmp = fs.lstatSync(`${base}/root/tmp`);
  const pid = fs.statSync(`${base}/ns/pid`);
  const mount = fs.statSync(`${base}/ns/mnt`);
  const after = identity(dispatcher.pid);
  const view = { uid: proc.uid, tmpDevice: tmp.dev, tmpInode: tmp.ino,
    pidDevice: pid.dev, pidInode: pid.ino, mountDevice: mount.dev, mountInode: mount.ino };
  if (!tmp.isDirectory() || tmp.isSymbolicLink() || before.start !== dispatcher.start || after.start !== dispatcher.start ||
      before.pid !== dispatcher.pid || after.pid !== dispatcher.pid || ['Z', 'X'].includes(after.state) ||
      !sameHostView(expected, view)) throw new Error('AE05_DISPATCHER_HOST_CHANGED');
}

module.exports = { assertCoordinatorHost, assertDispatcherHost };
