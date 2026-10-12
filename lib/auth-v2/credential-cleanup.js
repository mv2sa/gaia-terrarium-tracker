'use strict';

const fs = require('fs');
const Database = require('better-sqlite3');
const { authStoragePaths } = require('../auth-bootstrap');
const { openSecureAuthDatabase } = require('./secure-auth-db');
const { REQUIRED_SCHEMA, validateBetterAuthSchema, validateInvitationOnlySchema } = require('./auth-schema');

const REQUIRED_TABLES = Object.keys(REQUIRED_SCHEMA);

function createLocalAuthCredentialCleanup({ notesDir, fsImpl = fs, DatabaseImpl = Database,
  logger = console } = {}) {
  const paths = authStoragePaths(notesDir);
  function databaseExists() {
    try { fsImpl.lstatSync(paths.authDbFile); return true; }
    catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
  }
  function openExisting() {
    if (!databaseExists()) return null;
    const reject = (message, cause) => { throw Object.assign(new Error(message, { cause }), { code: 'AUTH_CREDENTIAL_CLEANUP_UNAVAILABLE' }); };
    const database = openSecureAuthDatabase({ authDir: paths.authDir, authDbFile: paths.authDbFile,
      Database: DatabaseImpl, fs: fsImpl, reject, logger });
    const tables = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    const credentialTables = REQUIRED_TABLES.filter(table => tables.has(table));
    // Auth-v2-off installations may legitimately share auth.db with the invitation service. That
    // schema has no Better Auth credential tables, so there is nothing for this cleanup to do.
    if (credentialTables.length === 0) {
      validateInvitationOnlySchema(database, reject);
      database.close();
      return null;
    }
    if (credentialTables.length !== REQUIRED_TABLES.length) {
      database.close();
      reject('Auth database schema is unavailable for credential cleanup.');
    }
    validateBetterAuthSchema(database, reject);
    return database;
  }
  async function ready() {
    const database = openExisting();
    database?.close();
  }
  async function deleteSessionsAndPasskeysForLocalUser(localUserId) {
    if (typeof localUserId !== 'string' || !localUserId) throw new Error('A Local Auth user id is required.');
    const database = openExisting();
    if (!database) return;
    try {
      const bridgeId = `localauth:${localUserId}`;
      database.transaction(() => {
        database.prepare('DELETE FROM session WHERE userId = ?').run(bridgeId);
        database.prepare('DELETE FROM passkey WHERE userId = ?').run(bridgeId);
        const sessions = database.prepare('SELECT COUNT(*) count FROM session WHERE userId = ?').get(bridgeId).count;
        const passkeys = database.prepare('SELECT COUNT(*) count FROM passkey WHERE userId = ?').get(bridgeId).count;
        if (sessions !== 0 || passkeys !== 0) throw new Error('Auth credential cleanup could not be confirmed.');
      })();
    } finally { database.close(); }
  }
  return { ready, deleteSessionsAndPasskeysForLocalUser };
}

module.exports = { createLocalAuthCredentialCleanup };
