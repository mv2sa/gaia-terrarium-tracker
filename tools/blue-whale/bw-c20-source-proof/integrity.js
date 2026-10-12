'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createJsonlError } = require('./jsonl');

function lstatOptional(file) {
  try { return fs.lstatSync(file); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function rejectLinks(file) {
  let cursor = path.resolve(file);
  for (;;) {
    const stat = lstatOptional(cursor);
    if (stat?.isSymbolicLink()) throw createJsonlError('UNSAFE_SYMLINK', 'Symlinked research path refused');
    if (stat && stat.uid !== 0 && stat.uid !== process.getuid()) {
      throw createJsonlError('UNSAFE_OWNER', 'Research path ancestry has an unrelated owner');
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

function ownedRoot(directory, { create = false, fresh = false } = {}) {
  const root = path.resolve(directory);
  rejectLinks(root);
  let stat = lstatOptional(root);
  if (!stat && create) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    stat = fs.lstatSync(root);
  }
  if (!stat?.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    throw createJsonlError('UNSAFE_ROOT', 'Research root must be caller-owned and mode 0700');
  }
  if (fresh && fs.readdirSync(root).length) throw createJsonlError('RESTORE_NOT_FRESH', 'Restoration requires an empty private root');
  return root;
}

function regularFile(file) {
  rejectLinks(file);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o022)) {
    throw createJsonlError('UNSAFE_FILE', 'Research input must be an owned regular single-link file');
  }
  return stat;
}

function applicationCategory(relativePath, declared) {
  const parts = relativePath.split('/');
  let category;
  if (parts.length === 2 && parts[0] === 'care' && parts[1].endsWith('.jsonl')) category = 'care';
  if (parts.length === 4 && parts[0] === 'N' && parts[2] === 'observations' && parts[3].endsWith('.jsonl')) category = 'observations';
  if (parts.length === 3 && parts[0] === 'R' && parts[2].endsWith('.json')) category = 'profile';
  if (relativePath === 'N/keeper-continuity/events.json') category = 'continuity';
  if (!category || (declared !== undefined && declared !== category)) {
    throw createJsonlError('INVALID_FILE_NAMESPACE', 'Application path and category are not an admitted projection');
  }
  return category;
}

function validateCut(cut, seed = false) {
  if (!cut || !Number.isSafeInteger(cut.ordinal) || cut.ordinal < 0 ||
      (seed ? cut.parentOrdinal !== null : !Number.isSafeInteger(cut.parentOrdinal) || cut.parentOrdinal < 0 || cut.ordinal !== cut.parentOrdinal + 1)) {
    throw createJsonlError('CHRONOLOGY_MISMATCH', 'Cut ordinals must form a contiguous safe-integer sequence');
  }
}

module.exports = { lstatOptional, rejectLinks, ownedRoot, regularFile, applicationCategory, validateCut };
