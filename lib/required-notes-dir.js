'use strict';

const path = require('path');
const fs = require('fs');

function resolveRequiredNotesDir(value, { pathImpl = path } = {}) {
  if (typeof value !== 'string' || !value.trim()) {
    const error = new Error('NOTES_DIR is required; set it to the installation notes root.');
    error.code = 'NOTES_DIR_REQUIRED';
    throw error;
  }
  return pathImpl.resolve(value.trim());
}

function resolveExistingNotesDir(value, { pathImpl = path, fsImpl = fs } = {}) {
  const raw = typeof value === 'string' ? value.trim() : value;
  const notesDir = resolveRequiredNotesDir(raw, { pathImpl });
  if (!pathImpl.isAbsolute(raw)) {
    const error = new Error('NOTES_DIR must be an absolute path to an existing installation notes root.');
    error.code = 'NOTES_DIR_INVALID';
    throw error;
  }
  let stat;
  try {
    stat = fsImpl.statSync(notesDir);
  } catch (cause) {
    const error = new Error('NOTES_DIR must identify an existing installation notes directory.');
    error.code = 'NOTES_DIR_INVALID';
    error.cause = cause;
    throw error;
  }
  if (!stat.isDirectory()) {
    const error = new Error('NOTES_DIR must identify an existing installation notes directory.');
    error.code = 'NOTES_DIR_INVALID';
    throw error;
  }
  return notesDir;
}

module.exports = { resolveRequiredNotesDir, resolveExistingNotesDir };
