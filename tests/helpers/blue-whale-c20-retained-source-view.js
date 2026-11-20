'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { types } = require('util');

const ROOT = path.resolve(__dirname, '../..');
const REVIEWED_COMMIT = 'b455b2adeb52d40c19c7d5516b193e2144fd1775';
const PINS = Object.freeze({
  'package.json': { size: 9900, sha256: 'db1be4015cd2f6b24a16bb28b37672c66430e2f1f35255607f8dcb81eb2301cd' },
  'lib/source-ownership.js': { size: 49973, sha256: 'c1e65acd7ba83070054761afdd5c05f490a46eaad82fd8965519007bece61b43' },
  'lib/authorization.js': {
    gitBlob: '4c9ba37c87eb51735aada6755e91974290f1de7b',
    size: 22201,
    sha256: '6a2f9d9c66bf4494095933772d9c8e139b19434acd4328077fdf7fb371cab66a'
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
    ...(pin.gitBlob ? ['cat-file', 'blob', pin.gitBlob] : ['show', `${REVIEWED_COMMIT}:${relative}`])], {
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
