'use strict';

// App-owned legacy Local Auth migration staging for Amora 2.0 A2-06.
// This module reads the interim local-auth.json state, validates it, and stages a
// fingerprinted provenance record under NOTES_DIR/auth/. It deliberately does NOT migrate
// sessions or activate Auth v2. If Better Auth's public table schema/API does not support safe
// password-account import, staging stops at provenance and reports a migration-blocked code
// rather than inventing private table writes.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');
const { writeFileAndSync, fsyncDirectory } = require('../atomic-write');
const { authStoragePaths } = require('../auth-bootstrap');
const { authStatePath } = require('../local-auth');
const { isValidScryptEnvelope } = require('./auth-v2-legacy-bridge');

const LEGACY_IMPORT_STAGING_FILE = 'legacy-import-staging.json';
const LEGACY_MIGRATION_STATUS_BLOCKED = 'AUTH_V2_LEGACY_MIGRATION_BLOCKED';
const LEGACY_MIGRATION_STATUS_SOURCE_ABSENT = 'AUTH_V2_LEGACY_MIGRATION_SOURCE_ABSENT';
const LEGACY_MIGRATION_STATUS_STAGED = 'AUTH_V2_LEGACY_MIGRATION_STAGED';
const LEGACY_STAGING_TAMPERED_CODE = 'AUTH_V2_LEGACY_STAGING_TAMPERED';
const APP_VERSION = 'A2-06';
const STAGING_FORMAT = 'terrarium-tracker-auth-v2-legacy-staging';
const STAGING_VERSION = 1;

function resolveAuthStatePath(notesDir) {
  return authStatePath(notesDir);
}

function stagingPath(notesDir) {
  return path.join(authStoragePaths(notesDir).authDir, LEGACY_IMPORT_STAGING_FILE);
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function validateLocalAuthState(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_err) {
    throw Object.assign(new Error('local-auth.json is not valid JSON.'), { code: 'AUTH_V2_LEGACY_SOURCE_MALFORMED' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('local-auth.json root must be an object.'), { code: 'AUTH_V2_LEGACY_SOURCE_MALFORMED' });
  }
  if (!Array.isArray(parsed.users)) {
    throw Object.assign(new Error('local-auth.json must contain a users array.'), { code: 'AUTH_V2_LEGACY_SOURCE_MALFORMED' });
  }
  const seenIds = new Set();
  const seenUsernames = new Set();
  for (const user of parsed.users) {
    if (!user || typeof user !== 'object') {
      throw Object.assign(new Error('local-auth.json users array may only contain objects.'), { code: 'AUTH_V2_LEGACY_SOURCE_MALFORMED' });
    }
    if (!user.id || typeof user.id !== 'string') {
      throw Object.assign(new Error('Every legacy user must have a string id.'), { code: 'AUTH_V2_LEGACY_SOURCE_MALFORMED' });
    }
    if (!user.username || typeof user.username !== 'string') {
      throw Object.assign(new Error('Every legacy user must have a string username.'), { code: 'AUTH_V2_LEGACY_SOURCE_MALFORMED' });
    }
    if (seenIds.has(user.id)) {
      throw Object.assign(new Error(`Duplicate legacy user id: ${user.id}`), { code: 'AUTH_V2_LEGACY_SOURCE_CONFLICT' });
    }
    if (seenUsernames.has(user.username)) {
      throw Object.assign(new Error(`Duplicate legacy username: ${user.username}`), { code: 'AUTH_V2_LEGACY_SOURCE_CONFLICT' });
    }
    if (user.password != null && !isValidScryptEnvelope(user.password)) {
      throw Object.assign(
        new Error(`Legacy user ${user.id} has an invalid password envelope: algorithm must be 'scrypt' with non-empty salt/hash and a valid keylen.`),
        { code: 'AUTH_V2_LEGACY_SOURCE_MALFORMED' }
      );
    }
    seenIds.add(user.id);
    seenUsernames.add(user.username);
  }
  return parsed;
}

function buildLegacyUserStaging(user) {
  return {
    id: user.id,
    username: user.username,
    email: user.email || null,
    role: user.role || 'admin',
    createdAt: user.createdAt || null,
    // Preserve the exact versioned scrypt envelope so the bridge can verify it.
    legacyPassword: user.password || null,
    migrated: false
  };
}

function buildStagingPayload(sourcePath, fingerprint, state) {
  return {
    format: STAGING_FORMAT,
    version: STAGING_VERSION,
    appVersion: APP_VERSION,
    stagedAt: new Date().toISOString(),
    source: {
      path: sourcePath,
      fingerprint,
      userCount: state.users.length,
      sessionCount: Array.isArray(state.sessions) ? state.sessions.length : 0
    },
    users: state.users.map(buildLegacyUserStaging),
    sessions: [],
    migration: {
      status: LEGACY_MIGRATION_STATUS_BLOCKED,
      reason: 'Better Auth does not expose a supported public API for importing pre-hashed password accounts; migration is staged for a future safe bridge.'
    }
  };
}

function rejectStagingTamper(message) {
  throw Object.assign(new Error(message), { code: LEGACY_STAGING_TAMPERED_CODE });
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isStagingContentConsistent(existing, expected) {
  // stagedAt is volatile; every other meaningful field must match the reconstructed payload.
  const existingWithoutStagedAt = { ...existing };
  const expectedWithoutStagedAt = { ...expected };
  delete existingWithoutStagedAt.stagedAt;
  delete expectedWithoutStagedAt.stagedAt;
  return isDeepStrictEqual(existingWithoutStagedAt, expectedWithoutStagedAt);
}

function isValidStagingUser(user) {
  return (
    user !== null &&
    typeof user === 'object' &&
    !Array.isArray(user) &&
    isNonEmptyString(user.id) &&
    isNonEmptyString(user.username) &&
    (user.email === null || typeof user.email === 'string') &&
    (user.role === null || typeof user.role === 'string') &&
    (user.createdAt === null || typeof user.createdAt === 'string') &&
    (user.legacyPassword === null || isValidScryptEnvelope(user.legacyPassword)) &&
    user.migrated === false
  );
}

function validateStagingDocument(staging) {
  if (!staging || typeof staging !== 'object' || Array.isArray(staging)) {
    rejectStagingTamper('Staging document must be an object.');
  }
  if (staging.format !== STAGING_FORMAT) {
    rejectStagingTamper(`Staging format must be '${STAGING_FORMAT}'.`);
  }
  if (staging.version !== STAGING_VERSION) {
    rejectStagingTamper(`Staging version must be ${STAGING_VERSION}.`);
  }
  if (staging.appVersion !== APP_VERSION) {
    rejectStagingTamper(`Staging appVersion must be '${APP_VERSION}'.`);
  }
  if (typeof staging.stagedAt !== 'string' || !staging.stagedAt) {
    rejectStagingTamper('Staging stagedAt must be a non-empty string.');
  }

  const source = staging.source;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    rejectStagingTamper('Staging source must be an object.');
  }
  if (!isNonEmptyString(source.path)) {
    rejectStagingTamper('Staging source.path must be a non-empty string.');
  }
  if (!isNonEmptyString(source.fingerprint)) {
    rejectStagingTamper('Staging source.fingerprint must be a non-empty string.');
  }
  if (!Number.isInteger(source.userCount) || source.userCount < 0) {
    rejectStagingTamper('Staging source.userCount must be a non-negative integer.');
  }
  if (!Number.isInteger(source.sessionCount) || source.sessionCount < 0) {
    rejectStagingTamper('Staging source.sessionCount must be a non-negative integer.');
  }

  if (!Array.isArray(staging.users)) {
    rejectStagingTamper('Staging users must be an array.');
  }
  if (staging.users.length !== source.userCount) {
    rejectStagingTamper('Staging users length does not match source.userCount.');
  }
  for (const user of staging.users) {
    if (!isValidStagingUser(user)) {
      rejectStagingTamper(`Staging user ${user && isNonEmptyString(user.id) ? user.id : '<unknown>'} is malformed.`);
    }
  }

  if (!Array.isArray(staging.sessions) || staging.sessions.length !== 0) {
    rejectStagingTamper('Staging sessions must be an empty array.');
  }

  const migration = staging.migration;
  if (!migration || typeof migration !== 'object' || Array.isArray(migration)) {
    rejectStagingTamper('Staging migration must be an object.');
  }
  if (migration.status !== LEGACY_MIGRATION_STATUS_BLOCKED) {
    rejectStagingTamper(`Staging migration.status must be '${LEGACY_MIGRATION_STATUS_BLOCKED}'.`);
  }
  if (!isNonEmptyString(migration.reason)) {
    rejectStagingTamper('Staging migration.reason must be a non-empty string.');
  }

  return true;
}

function readStagingFile(stagingFile) {
  try {
    return JSON.parse(fs.readFileSync(stagingFile, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function writeStagingFile(stagingFile, payload, fsImpl) {
  const dir = path.dirname(stagingFile);
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${stagingFile}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileAndSync(fsImpl, tmp, JSON.stringify(payload, null, 2), 0o600);
    fsImpl.renameSync(tmp, stagingFile);
    fsyncDirectory(fsImpl, dir);
  } catch (err) {
    try {
      fsImpl.unlinkSync(tmp);
    } catch (cleanupError) {
      if (!cleanupError || cleanupError.code !== 'ENOENT') {
        throw new AggregateError(
          [err, cleanupError],
          'Legacy staging write and temporary-file cleanup both failed.',
          { cause: err }
        );
      }
    }
    throw err;
  }
}

function stageLegacyAuthMigration({
  notesDir,
  fs: fsImpl = fs,
  crypto: cryptoImpl = crypto,
  logger = console,
  now = new Date()
} = {}) {
  if (typeof notesDir !== 'string' || !notesDir.trim()) {
    throw Object.assign(new Error('NOTES_DIR is required to stage legacy auth migration.'), { code: 'AUTH_V2_LEGACY_MIGRATION_INVALID_INPUT' });
  }

  const sourceFile = resolveAuthStatePath(notesDir);
  let raw;
  try {
    raw = fsImpl.readFileSync(sourceFile);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { status: LEGACY_MIGRATION_STATUS_SOURCE_ABSENT, reason: 'No local-auth.json state exists.' };
    }
    throw err;
  }

  // Validate the entire source file before any write.
  const state = validateLocalAuthState(raw);
  const fingerprint = sha256Hex(raw);

  const stagingFile = stagingPath(notesDir);
  const existing = readStagingFile(stagingFile);
  if (existing && existing.source && existing.source.fingerprint === fingerprint) {
    validateStagingDocument(existing);
    const expected = buildStagingPayload(sourceFile, fingerprint, state);
    if (!isStagingContentConsistent(existing, expected)) {
      rejectStagingTamper('Staging document content does not match the reconstructed source provenance; possible tamper.');
    }
    return {
      status: LEGACY_MIGRATION_STATUS_BLOCKED,
      reason: 'Source fingerprint unchanged; staged legacy migration remains blocked.',
      fingerprint
    };
  }

  const payload = buildStagingPayload(sourceFile, fingerprint, state);
  payload.stagedAt = now.toISOString();
  writeStagingFile(stagingFile, payload, fsImpl);
  logger.info('[auth-v2] legacy auth migration staged:', payload.migration.status);

  return {
    status: LEGACY_MIGRATION_STATUS_STAGED,
    migrationStatus: LEGACY_MIGRATION_STATUS_BLOCKED,
    fingerprint,
    stagedAt: payload.stagedAt,
    userCount: payload.users.length
  };
}

module.exports = {
  LEGACY_IMPORT_STAGING_FILE,
  LEGACY_MIGRATION_STATUS_BLOCKED,
  LEGACY_MIGRATION_STATUS_SOURCE_ABSENT,
  LEGACY_MIGRATION_STATUS_STAGED,
  LEGACY_STAGING_TAMPERED_CODE,
  STAGING_FORMAT,
  STAGING_VERSION,
  stageLegacyAuthMigration,
  authStatePath: resolveAuthStatePath,
  stagingPath,
  validateLocalAuthState,
  buildStagingPayload,
  validateStagingDocument,
  isStagingContentConsistent
};
