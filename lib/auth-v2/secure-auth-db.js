'use strict';

// Single hardened opener for the protected auth SQLite database (NOTES_DIR/auth/auth.db).
// Both the Better Auth adapter (lib/auth-v2/auth-v2-adapter.mjs) and the invitation service
// (lib/services/invitations.js) open the SAME file, so the symlink rejection, exact directory
// and file mode enforcement, and regular-file validation live here as one implementation.
//
// The caller injects `fs`, the `Database` constructor, a `logger`, and a `reject(message, cause)`
// function so each mount point can keep its own sanitized error taxonomy (the adapter throws
// AUTH_V2_INIT_FAILED; the invitation service throws AUTH_STORAGE_INSECURE) while the security
// checks and their messages stay identical.

const AUTH_DIR_MODE = 0o700;
const AUTH_DB_FILE_MODE = 0o600;
const AUTH_DB_BUSY_TIMEOUT_MS = 5000;

function safeStat(filePath, fsImpl) {
  try {
    return fsImpl.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function assertNotSymlink(filePath, label, fsImpl, reject) {
  const stat = safeStat(filePath, fsImpl);
  if (stat && stat.isSymbolicLink()) {
    reject(`${label} must not be a symbolic link: ${filePath}`);
  }
}

function requireExactMode(filePath, expectedMode, label, fsImpl, reject) {
  const stat = safeStat(filePath, fsImpl);
  if (!stat) {
    reject(`${label} is not present after permission set: ${filePath}`);
  }
  const actualMode = stat.mode & 0o777;
  if (actualMode !== expectedMode) {
    reject(`${label} mode is 0${actualMode.toString(8)} but required 0${expectedMode.toString(8)}: ${filePath}`);
  }
}

function ensureAuthDirectory(authDir, fsImpl, reject, logger) {
  assertNotSymlink(authDir, 'auth directory', fsImpl, reject);
  const stat = safeStat(authDir, fsImpl);
  if (!stat) {
    try {
      fsImpl.mkdirSync(authDir, { recursive: true, mode: AUTH_DIR_MODE });
    } catch (err) {
      reject(`Auth directory creation failed: ${authDir}`, err);
    }
    logger.info('[auth-storage] created auth directory:', authDir);
  } else if (!stat.isDirectory()) {
    reject(`Auth path exists but is not a directory: ${authDir}`);
  }

  // Always chmod to guarantee the exact mode regardless of umask or pre-existing mode.
  try {
    fsImpl.chmodSync(authDir, AUTH_DIR_MODE);
  } catch (err) {
    reject(`Auth directory chmod failed: ${authDir}`, err);
  }
  requireExactMode(authDir, AUTH_DIR_MODE, 'Auth directory', fsImpl, reject);
  assertNotSymlink(authDir, 'auth directory', fsImpl, reject);
}

function validateAuthDbFile(authDbFile, fsImpl, reject) {
  assertNotSymlink(authDbFile, 'auth database file', fsImpl, reject);
  const stat = safeStat(authDbFile, fsImpl);
  if (stat && !stat.isFile()) {
    reject(`Auth database path exists but is not a regular file: ${authDbFile}`);
  }
}

function verifyDatabaseOwnership(authDbFile, fsImpl, reject) {
  // Reject symlinks and non-regular files that may have appeared during open.
  assertNotSymlink(authDbFile, 'auth database file', fsImpl, reject);
  const stat = safeStat(authDbFile, fsImpl);
  if (!stat || !stat.isFile()) {
    reject(`Auth database is not a regular file after open: ${authDbFile}`);
  }
}

function setAuthDbPermissions(authDbFile, fsImpl, reject) {
  try {
    fsImpl.chmodSync(authDbFile, AUTH_DB_FILE_MODE);
  } catch (err) {
    reject(`Auth database chmod failed: ${authDbFile}`, err);
  }
  requireExactMode(authDbFile, AUTH_DB_FILE_MODE, 'Auth database file', fsImpl, reject);
}

// Ensures the hardened auth directory, validates the DB path, opens it via the injected Database
// constructor, then re-verifies the opened file is a regular non-symlink at exactly 0600.
function openSecureAuthDatabase({
  authDir,
  authDbFile,
  Database,
  fs,
  reject,
  logger,
  busyTimeoutMs = AUTH_DB_BUSY_TIMEOUT_MS
}) {
  ensureAuthDirectory(authDir, fs, reject, logger);
  validateAuthDbFile(authDbFile, fs, reject);
  const database = new Database(authDbFile);
  database.pragma('foreign_keys = ON');
  database.pragma(`busy_timeout = ${busyTimeoutMs}`);
  verifyDatabaseOwnership(authDbFile, fs, reject);
  setAuthDbPermissions(authDbFile, fs, reject);
  return database;
}

module.exports = {
  AUTH_DIR_MODE,
  AUTH_DB_FILE_MODE,
  AUTH_DB_BUSY_TIMEOUT_MS,
  openSecureAuthDatabase
};
