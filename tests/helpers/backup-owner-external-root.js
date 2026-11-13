'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SOURCE_ROOT = fs.realpathSync(path.resolve(__dirname, '../..'));
const ROOT_PREFIXES = new Set(['ex04-browser-', 'smoke-c07-owner-']);

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!!relative && relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function rootError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function trustedParent(candidate) {
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate) || path.resolve(candidate) !== candidate ||
      isWithin(SOURCE_ROOT, candidate)) return false;
  let stat;
  try {
    stat = fs.lstatSync(candidate);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(candidate) !== candidate) return false;
    const mode = stat.mode & 0o7777;
    const rootSticky = stat.uid === 0 && (mode & 0o1777) === 0o1777;
    const privateUserDirectory = stat.uid === process.getuid() && (mode & 0o077) === 0;
    if (!rootSticky && !privateUserDirectory) return false;
    fs.accessSync(candidate, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function trustedParents() {
  if (typeof process.getuid !== 'function') throw rootError('C07_EXTERNAL_ROOT_UNSUPPORTED_PLATFORM');
  let systemTemporary = null;
  try { systemTemporary = os.tmpdir(); } catch { /* Try the standard Linux temporary roots below. */ }
  return [...new Set([systemTemporary, '/tmp', '/var/tmp'].filter(Boolean))].filter(trustedParent);
}

function validateBackupOwnerExternalRoot(value, prefix) {
  if (!ROOT_PREFIXES.has(prefix)) throw rootError('C07_EXTERNAL_ROOT_PREFIX_INVALID');
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value ||
      !path.basename(value).startsWith(prefix)) throw rootError('C07_EXTERNAL_ROOT_INVALID');
  let stat;
  try { stat = fs.lstatSync(value); }
  catch { throw rootError('C07_EXTERNAL_ROOT_INVALID'); }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o777) !== 0o700 || fs.realpathSync(value) !== value ||
      isWithin(SOURCE_ROOT, value) || isWithin(value, SOURCE_ROOT) ||
      !trustedParents().includes(path.dirname(value))) {
    throw rootError('C07_EXTERNAL_ROOT_INVALID');
  }
  return value;
}

function createBackupOwnerExternalRoot(prefix) {
  if (!ROOT_PREFIXES.has(prefix)) throw rootError('C07_EXTERNAL_ROOT_PREFIX_INVALID');
  for (const parent of trustedParents()) {
    if (isWithin(SOURCE_ROOT, parent)) continue;
    let root;
    try { root = fs.mkdtempSync(path.join(parent, prefix)); }
    catch { continue; }
    try {
      fs.chmodSync(root, 0o700);
      return validateBackupOwnerExternalRoot(root, prefix);
    } catch {
      // Do not remove a path whose identity or ownership could not be verified.
      throw rootError('C07_EXTERNAL_ROOT_INVALID');
    }
  }
  throw rootError('C07_EXTERNAL_ROOT_UNAVAILABLE');
}

module.exports = { createBackupOwnerExternalRoot, validateBackupOwnerExternalRoot };
