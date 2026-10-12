'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { writeFileAndSync, fsyncDirectory } = require('./atomic-write');

const SETUP_TOKEN_FILE = 'setup-token.txt';
const AUTH_DIR = 'auth';
const AUTH_DB_FILE = 'auth.db';
const SETUP_TOKEN_BYTES = 32;

function authStoragePaths(notesDir) {
  if (typeof notesDir !== 'string' || !notesDir.trim()) {
    throw new Error('NOTES_DIR is required to resolve auth storage paths.');
  }
  const root = path.resolve(notesDir);
  const authDir = path.join(root, AUTH_DIR);
  return {
    notesDir: root,
    setupTokenFile: path.join(root, SETUP_TOKEN_FILE),
    authDir,
    authDbFile: path.join(authDir, AUTH_DB_FILE)
  };
}

function generateSetupToken(bytes = SETUP_TOKEN_BYTES) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function ensureDirectory(dir, mode) {
  fs.mkdirSync(dir, { recursive: true, mode });
}

function fileExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

function writeSetupTokenFile(filePath, token) {
  fs.writeFileSync(filePath, `${token}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
}

// Unlike writeSetupTokenFile (exclusive create; bootstrap never overwrites), rotation is an
// explicit, deliberate replacement of live token material — used only by the interim Local Auth
// recovery transaction (lib/auth-recovery.js) after a verified break-glass reset. Writes to a
// sibling temp file and renames into place so a reader never observes a partial token.
function rotateSetupTokenFile(filePath, token) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileAndSync(fs, tmp, `${token}\n`, 0o600);
    fs.renameSync(tmp, filePath);
    fsyncDirectory(fs, path.dirname(filePath));
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch (cleanupError) {
      if (!cleanupError || cleanupError.code !== 'ENOENT') {
        throw new AggregateError(
          [err, cleanupError],
          'Setup-token rotation and temporary-file cleanup both failed.',
          { cause: err }
        );
      }
    }
    throw err;
  }
}

function ensureAuthStorage(notesDir, options = {}) {
  const paths = authStoragePaths(notesDir);
  ensureDirectory(paths.notesDir, 0o700);
  ensureDirectory(paths.authDir, 0o700);

  if (fileExists(paths.setupTokenFile)) {
    return { ...paths, setupTokenCreated: false };
  }

  const token = options.token || generateSetupToken();
  writeSetupTokenFile(paths.setupTokenFile, token);
  return { ...paths, setupTokenCreated: true };
}

module.exports = {
  SETUP_TOKEN_FILE,
  AUTH_DIR,
  AUTH_DB_FILE,
  SETUP_TOKEN_BYTES,
  authStoragePaths,
  generateSetupToken,
  ensureAuthStorage,
  fileExists,
  writeSetupTokenFile,
  rotateSetupTokenFile
};
