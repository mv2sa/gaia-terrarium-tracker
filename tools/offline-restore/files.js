'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { visit } = require('jsonc-parser');
const { isAuthProtectedPath, isMisplacedSecretPath } = require('../../lib/auth-data-protection');

const MiB = 1024 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fingerprint = data => digest(JSON.stringify(data));
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const same = (actual, expected) => check(isDeepStrictEqual(actual, expected));
const record = obj => obj !== null && typeof obj === 'object' && !Array.isArray(obj);
const keys = (obj, names) => check(record(obj) && isDeepStrictEqual(Object.keys(obj).sort(), names.slice().sort()));
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id);

function check(ok) {
  if (!ok) throw new Error('Unverified recovery input');
}

// Also use JSON.parse for its exact grammar; decoded property names must be unique.
function parse(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const stack = [];
  let containers = 0;
  let nodes = 0;
  const enter = () => {
    check(stack.length < 64 && ++containers <= 250000 && ++nodes <= 1000000);
    stack.push(new Set());
  };
  visit(text, {
    onObjectBegin: enter, onArrayBegin: enter,
    onObjectEnd: () => stack.pop(), onArrayEnd: () => stack.pop(),
    onObjectProperty(key) {
      const seen = stack.at(-1);
      check(!seen.has(key));
      seen.add(key);
    },
    onLiteralValue(value, offset, length) {
      check(++nodes <= 1000000);
      if (typeof value === 'number') {
        check(Number.isFinite(value) && text.slice(offset, offset + length) === JSON.stringify(value));
      }
    },
    onError: () => check(false)
  }, { disallowComments: true });
  return JSON.parse(text);
}

function stat(file) {
  return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function identity(s) {
  check(s.birthtimeNs > 0n && !(s.mode & 0o7022n) && s.uid === BigInt(process.getuid()));
  // Linux can renumber the same disk after a rescue reboot. Custody checks
  // st_dev within each invocation; the saved plan binds the original volume
  // through its installation record and individual inode + birth identities.
  const base = { inode: String(s.ino), birth: String(s.birthtimeNs),
    mode: Number(s.mode & 0o7777n), uid: Number(s.uid), gid: Number(s.gid) };
  if (s.isDirectory()) return base;
  check(s.isFile() && s.nlink === 1n && s.size <= BigInt(Number.MAX_SAFE_INTEGER));
  return { ...base, size: Number(s.size), changed: String(s.ctimeNs), modified: String(s.mtimeNs) };
}

function directory(file, mode = 0o700) {
  const s = stat(file);
  check(s.isDirectory() && fs.realpathSync.native(file) === file);
  const info = identity(s);
  check(info.mode === mode);
  return info;
}

function names(dir, limit = 50000) {
  const result = [];
  const handle = fs.opendirSync(dir);
  try {
    let entry;
    while ((entry = handle.readSync())) {
      check(result.length < limit && !/[\u0000-\u001f\ufffd]/u.test(entry.name));
      result.push(entry.name);
    }
    return result.sort();
  } finally { handle.closeSync(); }
}

function read(file, max, collect = true) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = identity(fs.fstatSync(fd, { bigint: true }));
    check(before.size <= max && fs.realpathSync.native(file) === file);
    const hash = createHash('sha256');
    const bytes = Buffer.alloc(collect ? before.size : 65536);
    for (let offset = 0; offset < before.size;) {
      const start = collect ? offset : 0;
      const count = fs.readSync(fd, bytes, start, Math.min(65536, before.size - offset), offset);
      check(count > 0);
      hash.update(bytes.subarray(start, start + count));
      offset += count;
    }
    same(identity(stat(file)), before);
    return { info: { ...before, sha256: hash.digest('hex') }, bytes: collect ? bytes : null };
  } finally { fs.closeSync(fd); }
}

function fileAt(roots, key) {
  const [root, ...parts] = key.split('/');
  check(Object.hasOwn(roots, root) && parts.every(name => name && name !== '.' && name !== '..'));
  return path.join(roots[root], ...parts);
}

// Capture the actual trees, including non-archive files and all pending intents.
// Do not enter other auth stores or read any camera credential payload.
function inventory(roots) {
  const files = new Map();
  const device = stat(roots.notes).dev;
  let remaining = 64 * 1024 * MiB;
  let pathBytes = 0;
  function walk(key, depth) {
    pathBytes += Buffer.byteLength(key);
    check(depth < 32 && files.size < 50000 && pathBytes <= 8 * MiB);
    const file = fileAt(roots, key);
    const s = stat(file);
    check(s.dev === device);
    const info = identity(s);
    const auth = key === 'notes/auth' || key.startsWith('notes/auth/');
    const privatePath = auth || !key.startsWith('notes/') ||
      key.includes('.restore-repair-journals') || key.startsWith('notes/terrariums.json.camera-');
    if (privatePath) check(info.mode === (s.isDirectory() ? 0o700 : 0o600));
    files.set(key, info);
    if (auth) {
      if (key === 'notes/auth' || key === 'notes/auth/camera-credentials') check(s.isDirectory());
      else {
        check(s.isFile() && info.size > 0 && info.size <= 8192 &&
          /^notes\/auth\/camera-credentials\/(?:[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.json|\.[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.json\.disconnecting)$/.test(key));
      }
    }
    if (s.isDirectory()) {
      for (const name of names(file)) {
        if (key === 'notes/auth' && name !== 'camera-credentials') continue;
        walk(`${key}/${name}`, depth + 1);
      }
      same(identity(stat(file)), info);
    } else if (!auth && !rootSecret(key, file, roots.notes)) {
      remaining -= info.size;
      check(remaining >= 0);
      const { info: verified } = read(file, info.size, false);
      same(verified, { ...info, sha256: verified.sha256 });
      files.set(key, verified);
    }
  }
  for (const root of Object.keys(roots)) walk(root, 0);
  return files;
}

function rootSecret(key, file, notes) {
  return key.startsWith('notes/') && (isAuthProtectedPath(notes, file) || isMisplacedSecretPath(file, notes));
}

module.exports = { check, same, keys, record, validHash, validId, parse, digest, fingerprint, stat,
  identity, directory, names, read, inventory, fileAt, MiB };
