'use strict';

const fs = require('fs');
const childProcess = require('child_process');
const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');

const SYNC_MUTATIONS = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'mkdtempSync', 'chmodSync', 'fchmodSync',
  'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync', 'symlinkSync', 'linkSync', 'copyFileSync', 'cpSync',
  'truncateSync', 'ftruncateSync', 'writeSync', 'writevSync', 'fsyncSync', 'fdatasyncSync', 'utimesSync',
  'futimesSync', 'lutimesSync', 'lchmodSync', 'chownSync', 'fchownSync', 'lchownSync', 'createWriteStream'];
const ASYNC_MUTATIONS = ['writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'chmod', 'fchmod', 'rename', 'unlink', 'rm', 'rmdir',
  'symlink', 'link', 'copyFile', 'cp', 'truncate', 'ftruncate', 'write', 'writev', 'utimes', 'futimes', 'lutimes',
  'lchmod', 'chown', 'fchown', 'lchown', 'fsync', 'fdatasync'];
const PROMISE_MUTATIONS = ['writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'chmod', 'rename', 'unlink', 'rm', 'rmdir',
  'symlink', 'link', 'copyFile', 'cp', 'truncate', 'utimes', 'lutimes', 'chown', 'lchown', 'lchmod'];

function installReadOnlyNativeGuards() {
  const attempts = { mutations: [], sockets: [], supervision: [] };
  const deny = (category, name) => (..._args) => {
    attempts[category].push(name);
    throw new Error(`Native read-only ${category} denied.`);
  };
  const writeFlags = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT
    | fs.constants.O_TRUNC | fs.constants.O_APPEND;
  const writable = flags => typeof flags === 'string' ? /[wa+]/.test(flags)
    : Number.isInteger(flags) && Boolean(flags & writeFlags);

  for (const name of SYNC_MUTATIONS) if (typeof fs[name] === 'function') fs[name] = deny('mutations', name);
  for (const name of ASYNC_MUTATIONS) if (typeof fs[name] === 'function') fs[name] = deny('mutations', name);
  for (const name of PROMISE_MUTATIONS) if (typeof fs.promises[name] === 'function') {
    fs.promises[name] = deny('mutations', `promises.${name}`);
  }
  for (const name of ['openSync', 'open']) {
    const original = fs[name];
    fs[name] = function guardedOpen(file, flags, ...rest) {
      if (writable(flags)) return deny('mutations', name)(file, flags);
      return original.call(this, file, flags, ...rest);
    };
  }
  const originalPromiseOpen = fs.promises.open;
  fs.promises.open = async function guardedPromiseOpen(file, flags, ...rest) {
    if (writable(flags)) return deny('mutations', 'promises.open')(file, flags);
    return originalPromiseOpen.call(this, file, flags, ...rest);
  };

  for (const name of ['fork', 'spawn']) childProcess[name] = deny('supervision', name);
  for (const name of ['createServer', 'connect', 'createConnection']) net[name] = deny('sockets', `net.${name}`);
  net.Socket.prototype.connect = deny('sockets', 'net.Socket.connect');
  tls.connect = deny('sockets', 'tls.connect');
  for (const module of [http, https]) for (const name of ['request', 'get']) {
    module[name] = deny('sockets', `${module === http ? 'http' : 'https'}.${name}`);
  }
  return attempts;
}

module.exports = { installReadOnlyNativeGuards };
