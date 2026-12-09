'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { types } = require('util');

const ROOT = path.resolve(__dirname, '../..');
const PINS = Object.freeze({
  'package.json': { gitBlob: '86a6da7fda018f67faa958ac47a13b31edf2ff70', size: 9900, sha256: 'db1be4015cd2f6b24a16bb28b37672c66430e2f1f35255607f8dcb81eb2301cd' },
  'lib/source-ownership.js': { gitBlob: 'dfe492a515bd3ece9b8014e8b3c98b5fd8c59843', size: 49973, sha256: 'c1e65acd7ba83070054761afdd5c05f490a46eaad82fd8965519007bece61b43' },
  'lib/authorization.js': {
    gitBlob: '4c9ba37c87eb51735aada6755e91974290f1de7b',
    size: 22201,
    sha256: '6a2f9d9c66bf4494095933772d9c8e139b19434acd4328077fdf7fb371cab66a'
  },
  'lib/arcadia-contract.json': {
    gitBlob: 'a8ecf2956060b1e68fcc4d4bcb94ff7af8f23beb',
    size: 12665,
    sha256: '67f5a6ee7bf061cf8a9e7a32ee79a28a22e2bc204ba4e0e3fa57aad6dd52e907'
  }
});
const ENV = Object.freeze({
  PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', HOME: '/nonexistent'
});
const HISTORICAL = new Map();

function loadHistorical(relative) {
  if (HISTORICAL.has(relative)) return Buffer.from(HISTORICAL.get(relative));
  const pin = Object.hasOwn(PINS, relative) ? PINS[relative] : null;
  if (!pin) throw new Error(`Unpinned retained source path: ${relative}`);
  const bytes = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null',
    'cat-file', 'blob', pin.gitBlob], {
    cwd: ROOT, encoding: null, maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'], env: ENV
  });
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== pin.size || digest !== pin.sha256) {
    throw new Error(`Retained source pin mismatch for ${relative}`);
  }
  HISTORICAL.set(relative, Buffer.from(bytes));
  return bytes;
}

function installRetainedSourceView() {
  // Load and verify data before replacing the reader. A plain scoped wrapper lets
  // existing Jest mutation spies layer on this real historical positive control.
  let pinned = new Map(Object.keys(PINS).map(relative => [relative, loadHistorical(relative)]));
  const original = fs.readFileSync;
  function retainedRead(target, ...args) {
    if (!pinned || typeof target !== 'string') return original.call(this, target, ...args);
    const relative = path.relative(ROOT, path.resolve(target)).split(path.sep).join('/');
    const bytes = pinned.get(relative);
    if (!bytes) return original.call(this, target, ...args);
    const options = args[0];
    const encoding = typeof options === 'string' ? options : options?.encoding;
    return encoding ? bytes.toString(encoding) : Buffer.from(bytes);
  }
  fs.readFileSync = retainedRead;
  return () => {
    if (!pinned) return;
    // Jest teardown can reinstall a spy's saved reader after this scope closes.
    // Revoke the bytes on the function itself, not just its place on fs.
    pinned = null;
    if (fs.readFileSync === retainedRead) fs.readFileSync = original;
  };
}

function runWithRetainedSourceView(callback) {
  const restore = installRetainedSourceView();
  let value;
  try { value = callback(); }
  catch (error) { restore(); throw error; }
  if (types.isPromise(value)) return value.finally(restore);
  restore();
  return value;
}

module.exports = { runWithRetainedSourceView, installRetainedSourceView, loadHistorical };
