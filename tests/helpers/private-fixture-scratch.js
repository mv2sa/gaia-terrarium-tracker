'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SOURCE_ROOT = fs.realpathSync(path.resolve(__dirname, '../..'));
const SYSTEM_TEMP = ['/var/tmp', '/tmp'];

function isFixtureScratchParent(parent) {
  try {
    if (!path.isAbsolute(parent) || fs.realpathSync(parent) !== parent) return false;
    for (let dir = parent; ; dir = path.dirname(dir)) {
      const stat = fs.lstatSync(dir);
      const mode = stat.mode & 0o7777;
      const systemTemp = SYSTEM_TEMP.includes(dir) && stat.uid === 0 && mode === 0o1777;
      if (!stat.isDirectory() || ![0, process.getuid()].includes(stat.uid) || ((mode & 0o022) && !systemTemp)) return false;
      if (dir === parent && (SYSTEM_TEMP.includes(dir) ? !systemTemp : stat.uid !== process.getuid() || mode !== 0o700)) return false;
      if (dir === path.dirname(dir)) break;
    }
    fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function createPrivateFixtureScratch(prefix, parent = os.tmpdir()) {
  if (!/^[a-zA-Z0-9_-]+-$/.test(prefix) || !isFixtureScratchParent(parent)) throw new Error('FIXTURE_SCRATCH_PARENT_UNSAFE');
  const root = fs.mkdtempSync(path.join(parent, prefix));
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || fs.realpathSync(root) !== root || stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o700) throw new Error('FIXTURE_SCRATCH_ROOT_UNSAFE');
  return root;
}

function createExternalFixtureScratch(prefix, explicitParent) {
  // The gate deletes the enclosing candidate directory, not just its checkout or lane TMPDIR.
  const container = path.dirname(SOURCE_ROOT);
  const snapshot = path.basename(SOURCE_ROOT) === 'checkout' && path.basename(container).startsWith('candidate-');
  const boundary = snapshot ? container : SOURCE_ROOT;
  const outside = dir => {
    const rel = path.relative(boundary, dir);
    return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  };
  const selected = explicitParent ?? os.tmpdir();
  if (isFixtureScratchParent(selected)) {
    const candidates = explicitParent !== undefined ? [selected] :
      (SYSTEM_TEMP.includes(selected) ? SYSTEM_TEMP : [selected, ...SYSTEM_TEMP]);
    const parent = candidates.find(dir => outside(dir) && isFixtureScratchParent(dir));
    if (parent) return createPrivateFixtureScratch(prefix, parent);
  }
  throw new Error('An existing external private fixture parent is required.');
}

module.exports = { createPrivateFixtureScratch, createExternalFixtureScratch, isFixtureScratchParent };
