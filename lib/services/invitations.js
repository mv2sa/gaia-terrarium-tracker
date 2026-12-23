'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { authStoragePaths } = require('../auth-bootstrap');
const { openSecureAuthDatabase } = require('../auth-v2/secure-auth-db');
const { createAuthRuntimeOwnership } = require('../auth-v2/runtime-ownership');

const INVITATION_TTL_MS = 24 * 60 * 60 * 1000;
const TOKEN_BYTES = 32;
const DOMAIN = Buffer.from('terrarium-tracker/auth-v2/invitation-token/v1\0');
const INVALID = Object.freeze({ error: 'Invalid invitation.' });

const EXPECTED_COLUMNS = {
  tt_auth_migration: ['applied_at_ms', 'id'],
  tt_auth_invitations: [
    'accepted_at_ms', 'created_at_ms', 'delivery_status', 'expires_at_ms', 'id', 'issued_by_user_id',
    'lifecycle_status', 'recipient_email', 'revoked_at_ms', 'role', 'superseded_at_ms', 'token_hash'
  ],
  tt_invited_accounts: [
    'activated_at_ms', 'activation_started_at_ms', 'created_at_ms', 'email', 'id', 'invitation_id',
    'local_auth_user_id', 'role', 'status'
  ],
  tt_audit_outbox: ['created_at_ms', 'event_data', 'id']
};

function tokenHash(token, cryptoImpl = crypto) {
  return cryptoImpl.createHash('sha256').update(DOMAIN).update(token).digest();
}
function validToken(token) { return typeof token === 'string' && /^v1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/.test(token); }
function email(value) { return typeof value === 'string' && value.length >= 3 && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value); }
function rejectSchema() { throw Object.assign(new Error('Invalid auth schema.'), { code: 'AUTH_SCHEMA_INVALID' }); }

// Canonical body of tt_invited_accounts (whitespace normalized, table name stripped, but CASE
// PRESERVED). The activation lifecycle depends on CHECK/UNIQUE/NOT NULL/FK clauses that PRAGMA
// table_info cannot observe, so the stored CREATE body is asserted verbatim: a weakened or
// TAUTOLOGICAL check such as `role IN ('keeper','demo') OR 1=1`, a dropped UNIQUE, or a missing
// invitation FK all change the body and are rejected. Case is NOT folded, so a literal altered to
// e.g. `'ACTIVATED'` (which SQLite compares case-sensitively and would silently disable the
// activated-row invariant) is also rejected.
const INVITED_ACCOUNTS_CANONICAL_BODY = "( id TEXT PRIMARY KEY, invitation_id TEXT NOT NULL UNIQUE REFERENCES tt_auth_invitations(id), email TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('keeper','demo')), status TEXT NOT NULL CHECK(status IN ('pending_verification','activating','activated')), created_at_ms INTEGER NOT NULL, activation_started_at_ms INTEGER, activated_at_ms INTEGER, local_auth_user_id TEXT UNIQUE, CHECK(status <> 'activated' OR (activated_at_ms IS NOT NULL AND local_auth_user_id IS NOT NULL)) )";

function invitedAccountsCanonicalBody(db) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tt_invited_accounts'").get()?.sql || '';
  // Strip `CREATE TABLE <name> ` (name may be requoted after an ALTER ... RENAME) leaving the body,
  // normalizing only whitespace — never case, so quoted string literals stay comparison-significant.
  return sql.replace(/\s+/g, ' ').trim().replace(/^create table (?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z0-9_]+) ?/i, '');
}

// True only when the SQLite invited-account row, its owning invitation, and the loggable Local Auth
// binding all agree on the immutable identity {id, invitationId, email, role} and the row's
// local_auth_user_id points at that same account id. Asserted before creating the account, after
// the bridge, and during reconciliation so a mismatched or partial row can never be finalized.
function exactInvitedBinding(invitation, account, binding) {
  return Boolean(
    invitation && account && binding &&
    account.local_auth_user_id === account.id &&
    binding.id === account.id &&
    binding.invitationId === account.invitation_id &&
    binding.email === account.email &&
    binding.role === account.role &&
    account.email === invitation.recipient_email &&
    account.role === invitation.role
  );
}

function validateSchemaShape(db) {
  for (const [table, expected] of Object.entries(EXPECTED_COLUMNS)) {
    const actual = db.prepare(`PRAGMA table_info('${table}')`).all().map(column => column.name).sort();
    let match = actual.length === expected.length;
    if (match) {
      for (let i = 0; i < expected.length; i++) {
        if (expected[i] !== actual[i]) {
          match = false;
          break;
        }
      }
    }
    if (!match) {
      rejectSchema();
    }
  }
  if (invitedAccountsCanonicalBody(db) !== INVITED_ACCOUNTS_CANONICAL_BODY) {
    rejectSchema();
  }
}

function migrate(db, now) {
  db.exec('CREATE TABLE IF NOT EXISTS tt_auth_migration (id TEXT PRIMARY KEY, applied_at_ms INTEGER NOT NULL)');
  migrateInvitationObjects(db, now);
  migrateAuditOutbox(db, now);
  migrateInvitedAccountActivation(db, now);
}

function migrateInvitationObjects(db, now) {
  if (db.prepare('SELECT 1 FROM tt_auth_migration WHERE id=?').get('invitation_objects_v1')) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS tt_auth_invitations (
      id TEXT PRIMARY KEY, token_hash BLOB NOT NULL UNIQUE CHECK(length(token_hash)=32),
      recipient_email TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('keeper','demo')),
      issued_by_user_id TEXT NOT NULL, lifecycle_status TEXT NOT NULL CHECK(lifecycle_status IN ('pending_delivery','active','delivery_failed','superseded','revoked','accepted')),
      delivery_status TEXT NOT NULL CHECK(delivery_status IN ('pending','queued','sent','failed')),
      created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL,
      accepted_at_ms INTEGER, revoked_at_ms INTEGER, superseded_at_ms INTEGER
    );
    CREATE TABLE IF NOT EXISTS tt_invited_accounts (
      id TEXT PRIMARY KEY, invitation_id TEXT NOT NULL UNIQUE REFERENCES tt_auth_invitations(id),
      email TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('keeper','demo')),
      status TEXT NOT NULL CHECK(status='pending_verification'), created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tt_auth_invitations_email_state ON tt_auth_invitations(recipient_email,lifecycle_status);
    CREATE INDEX IF NOT EXISTS tt_auth_invitations_expiry_state ON tt_auth_invitations(expires_at_ms,lifecycle_status);
    CREATE INDEX IF NOT EXISTS tt_auth_invitations_issuer_created ON tt_auth_invitations(issued_by_user_id,created_at_ms);`);
    db.prepare('INSERT INTO tt_auth_migration(id, applied_at_ms) VALUES (?,?)').run('invitation_objects_v1', now());
    db.exec('COMMIT');
  } catch (err) {
    /* istanbul ignore next -- rollback cleanup failure requires a corrupted SQLite connection during an already-failed migration. */
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw err;
  }
}

// Idempotent, independent of invitation_objects_v1 so that pre-existing A2-08 databases
// (which already have the invitation_objects_v1 marker but no outbox) still converge.
function migrateAuditOutbox(db, now) {
  if (db.prepare('SELECT 1 FROM tt_auth_migration WHERE id=?').get('audit_outbox_v1')) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS tt_audit_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_data TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    );`);
    db.prepare('INSERT INTO tt_auth_migration(id, applied_at_ms) VALUES (?,?)').run('audit_outbox_v1', now());
    db.exec('COMMIT');
  } catch (err) {
    /* istanbul ignore next -- rollback cleanup failure requires a corrupted SQLite connection during an already-failed migration. */
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw err;
  }
}

function migrateInvitedAccountActivation(db, now) {
  if (db.prepare('SELECT 1 FROM tt_auth_migration WHERE id=?').get('invited_account_activation_v1')) return;
  const tableExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tt_invited_accounts'").get();
  if (!tableExists) {
    rejectSchema();
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE tt_invited_accounts_new (
      id TEXT PRIMARY KEY,
      invitation_id TEXT NOT NULL UNIQUE REFERENCES tt_auth_invitations(id),
      email TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK(role IN ('keeper','demo')),
      status TEXT NOT NULL CHECK(status IN ('pending_verification','activating','activated')),
      created_at_ms INTEGER NOT NULL,
      activation_started_at_ms INTEGER,
      activated_at_ms INTEGER,
      local_auth_user_id TEXT UNIQUE,
      CHECK(status <> 'activated' OR (activated_at_ms IS NOT NULL AND local_auth_user_id IS NOT NULL))
    );`);

    db.exec(`INSERT INTO tt_invited_accounts_new (id, invitation_id, email, role, status, created_at_ms, activation_started_at_ms, activated_at_ms, local_auth_user_id)
      SELECT id, invitation_id, email, role, status, created_at_ms, NULL, NULL, NULL FROM tt_invited_accounts`);

    const sourceCount = db.prepare('SELECT COUNT(*) AS count FROM tt_invited_accounts').get().count;
    const destCount = db.prepare('SELECT COUNT(*) AS count FROM tt_invited_accounts_new').get().count;
    if (sourceCount !== destCount) {
      throw new Error('Migration row count mismatch.');
    }

    const violations = db.prepare('SELECT COUNT(*) AS count FROM tt_invited_accounts_new WHERE status = \'activated\' AND (activated_at_ms IS NULL OR local_auth_user_id IS NULL)').get().count;
    if (violations > 0) {
      throw new Error('Invariant violation: activated status without activated_at_ms or local_auth_user_id.');
    }

    db.exec('DROP TABLE tt_invited_accounts');
    db.exec('ALTER TABLE tt_invited_accounts_new RENAME TO tt_invited_accounts');

    db.prepare('INSERT INTO tt_auth_migration(id, applied_at_ms) VALUES (?,?)').run('invited_account_activation_v1', now());
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw err;
  }
}

function schema(db, now) {
  migrate(db, now);
  validateSchemaShape(db);
}

function createInvitationService(deps = {}) {
  const now = deps.now || (() => Date.now());
  const random = deps.randomBytes || crypto.randomBytes;
  const cryptoImpl = deps.crypto || crypto;
  const enabled = deps.authV2Enabled === true;
  const localAuthEnabled = deps.localAuthEnabled || (() => true);
  const hook = deps.deliveryHook;
  const fsImpl = deps.fs || fs;
  const logger = deps.logger || console;
  const recordAuditEvent = deps.recordAuditEvent || (deps.notesDir ? require('../auth-audit').createAuthAuditRecorder(deps.notesDir) : null);
  let db = deps.db;
  const ownership = createAuthRuntimeOwnership({ runtimeLifecycle: deps.runtimeLifecycle, label: 'invitations-db',
    closeResource: () => db?.close() });

  const activateLocalInvitedAccount = deps.activateLocalInvitedAccount;
  const findLocalInvitedAccountBinding = deps.findLocalInvitedAccountBinding;
  // Legacy acceptance can record a pending invitation even with password activation off.
  // Delivery and the Owner receipt must distinguish that from a sign-in ready account.
  const activationAvailable = typeof activateLocalInvitedAccount === 'function' && typeof findLocalInvitedAccountBinding === 'function';
  const localIdentifierExists = deps.localIdentifierExists;
  const localInvitationEligible = deps.localInvitationEligible || (() => true);
  const activationRateLimiter = deps.activationRateLimiter;

  function unavailable(code = 'INVITATIONS_UNAVAILABLE') { return { status: 503, body: { error: 'Invitation service unavailable.', code } }; }
  function rejectStorage(message, cause) { throw Object.assign(new Error(message), { code: 'AUTH_STORAGE_INSECURE', cause }); }

  function open() {
    ownership.assertOpen();
    if (!enabled) return null;
    if (!db) {
      const Database = deps.Database || require('better-sqlite3');
      let authDir; let authDbFile;
      if (deps.dbPath) { authDbFile = deps.dbPath; authDir = path.dirname(deps.dbPath); }
      else if (deps.notesDir) { const paths = authStoragePaths(deps.notesDir); authDir = paths.authDir; authDbFile = paths.authDbFile; }
      else throw Object.assign(new Error('Auth database path is required.'), { code: 'AUTH_DB_REQUIRED' });
      db = openSecureAuthDatabase({ authDir, authDbFile, Database, fs: fsImpl, reject: rejectStorage, logger });
    }
    schema(db, now);
    return db;
  }

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      /* istanbul ignore next -- rollback cleanup failure requires a corrupted SQLite connection during an already-failed transaction. */
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw err;
    }
  }

  // Enqueue a sanitized audit event in the SAME transaction as its lifecycle change. A stable
  // eventId makes draining idempotent: re-appending the same eventId collapses on compaction.
  function enqueueAudit(database, event, createdAtMs) {
    database.prepare('INSERT INTO tt_audit_outbox (event_data, created_at_ms) VALUES (?, ?)').run(
      JSON.stringify({ ...event, eventId: cryptoImpl.randomUUID() }),
      createdAtMs
    );
  }

  function drainOutbox(database) {
    if (!recordAuditEvent) return;
    let rows;
    try {
      rows = database.prepare('SELECT id, event_data, created_at_ms FROM tt_audit_outbox ORDER BY id ASC').all();
    } catch (err) {
      logger.error('Failed to read audit outbox:', err && (err.code || err.name) ? (err.code || err.name) : 'UNKNOWN_ERROR');
      return;
    }
    for (const row of rows) {
      try {
        const event = JSON.parse(row.event_data);
        // Preserve the lifecycle occurrence time, not the drain time.
        recordAuditEvent({ ...event, now: new Date(row.created_at_ms) });
        database.prepare('DELETE FROM tt_audit_outbox WHERE id = ?').run(row.id);
      } catch (err) {
        logger.error(`Failed to drain audit event ${row.id}:`, err && (err.code || err.name) ? (err.code || err.name) : 'UNKNOWN_ERROR');
      }
    }
  }

  function issue({ actorId, actorRole, email: recipient, role } = {}) {
    reconcileActivations();
    if (!['owner', 'admin'].includes(actorRole) || typeof actorId !== 'string' || !actorId || !email(recipient) || !['keeper', 'demo'].includes(String(role).toLowerCase())) return { status: 400, body: INVALID };
    if (!enabled || (!hook || (typeof hook !== 'function' && typeof hook.request !== 'function')) || localAuthEnabled() === false) return unavailable('INVITATION_DELIVERY_UNAVAILABLE');
    // An activation email would send the recipient to a password form they cannot use. Keep
    // the independent, legacy pending-verification contract available to non-activation hooks.
    if (hook.requiresActivation === true && !activationAvailable) {
      return { status: 503, body: { code: 'INVITATION_ACTIVATION_UNAVAILABLE',
        error: 'Account activation is unavailable. No invitation was created or sent. Issue a new invitation when activation is enabled.' } };
    }
    const database = open(); const created = Number(now()); const id = cryptoImpl.randomUUID(); const normalizedEmail = recipient.toLowerCase(); const normalizedRole = String(role).toLowerCase();
    if (database.prepare('SELECT 1 FROM tt_invited_accounts WHERE email=?').get(normalizedEmail)) return { status: 409, body: { error: 'An account already exists for this email.', code: 'INVITATION_ALREADY_ACCEPTED' } };
    if (localIdentifierExists && localIdentifierExists(normalizedEmail)) return { status: 409, body: { error: 'An account already exists for this email.', code: 'INVITATION_ALREADY_ACCEPTED' } };
    const token = `v1.${id}.${random(TOKEN_BYTES).toString('base64url')}`; const expires = created + INVITATION_TTL_MS;

    tx(() => {
      database.prepare(`INSERT INTO tt_auth_invitations (id,token_hash,recipient_email,role,issued_by_user_id,lifecycle_status,delivery_status,created_at_ms,expires_at_ms) VALUES (?,?,?,?,?,'pending_delivery','pending',?,?)`).run(id, tokenHash(token, cryptoImpl), normalizedEmail, normalizedRole, actorId, created, expires);
      enqueueAudit(database, {
        event: 'invitation_issue',
        actorUserId: actorId,
        outcome: 'success',
        invitationId: id,
        role: normalizedRole
      }, created);
    });

    drainOutbox(database);

    const event = Object.freeze({ type: 'auth.invitation.issued.v1', eventId: cryptoImpl.randomUUID(), occurredAt: new Date(created).toISOString(), invitationId: id, recipientEmail: normalizedEmail, role: normalizedRole, expiresAt: new Date(expires).toISOString(), activationAvailable, token });

    let delivery;
    try { delivery = hook.request ? hook.request(event) : hook(event); delivery = delivery && typeof delivery === 'object' ? delivery.status : delivery; } catch (_) { delivery = 'failed'; }
    if (delivery !== 'queued' && delivery !== 'sent') {
      tx(() => {
        database.prepare("UPDATE tt_auth_invitations SET lifecycle_status='delivery_failed',delivery_status='failed' WHERE id=?").run(id);
        enqueueAudit(database, {
          event: 'invitation_delivery_failure',
          actorUserId: actorId,
          outcome: 'failure',
          invitationId: id,
          role: normalizedRole
        }, Number(now()));
      });
      drainOutbox(database);
      return unavailable('INVITATION_DELIVERY_FAILED');
    }

    tx(() => {
      database.prepare("UPDATE tt_auth_invitations SET lifecycle_status='active',delivery_status=? WHERE id=? AND lifecycle_status='pending_delivery'").run(delivery, id);

      const supersededRows = database.prepare("SELECT id, role FROM tt_auth_invitations WHERE recipient_email=? AND id<>? AND lifecycle_status='active'").all(normalizedEmail, id);
      for (const row of supersededRows) {
        enqueueAudit(database, {
          event: 'invitation_supersede',
          actorUserId: actorId,
          outcome: 'success',
          invitationId: row.id,
          role: row.role
        }, created);
      }

      database.prepare("UPDATE tt_auth_invitations SET lifecycle_status='superseded',superseded_at_ms=? WHERE recipient_email=? AND id<>? AND lifecycle_status='active'").run(created, normalizedEmail, id);

      enqueueAudit(database, {
        event: 'invitation_activation',
        actorUserId: actorId,
        outcome: 'success',
        invitationId: id,
        role: normalizedRole
      }, created);
    });

    drainOutbox(database);

    return { status: 201, body: { id, email: normalizedEmail, role: normalizedRole, expiresAt: event.expiresAt, status: delivery, activationAvailable } };
  }

  function list() {
    reconcileActivations();
    if (!enabled) return [];
    return open().prepare('SELECT id,recipient_email AS email,role,issued_by_user_id AS issuedByUserId,lifecycle_status AS lifecycleStatus,delivery_status AS deliveryStatus,created_at_ms AS createdAt,expires_at_ms AS expiresAt,accepted_at_ms AS acceptedAt FROM tt_auth_invitations ORDER BY created_at_ms DESC').all();
  }

  function revoke(id, actorRole, actorId = null) {
    reconcileActivations();
    if (!['owner', 'admin'].includes(actorRole)) return { status: 403, body: { error: 'Forbidden.' } };
    if (!enabled) return unavailable();
    const database = open();
    const result = tx(() => {
      const invitation = database.prepare('SELECT recipient_email, role FROM tt_auth_invitations WHERE id=?').get(id);
      const updateResult = database.prepare("UPDATE tt_auth_invitations SET lifecycle_status='revoked',revoked_at_ms=? WHERE id=? AND lifecycle_status='active'").run(Number(now()), id);
      if (updateResult.changes && invitation) {
        enqueueAudit(database, {
          event: 'invitation_revoke',
          actorUserId: actorId,
          outcome: 'success',
          invitationId: id,
          role: invitation.role
        }, Number(now()));
      }
      return { status: updateResult.changes ? 200 : 404, body: { revoked: !!updateResult.changes } };
    });

    drainOutbox(database);

    return result;
  }

  function validatePassword(password) {
    return typeof password === 'string' && password.length >= 12;
  }

  function reconcileActivations() {
    if (!enabled) return;
    const database = open();
    let rows;
    try {
      rows = database.prepare("SELECT * FROM tt_invited_accounts WHERE status = 'activating'").all();
    } catch (err) {
      const errCode = (err && (err.code || err.name)) || 'UNKNOWN_ERROR';
      logger.error('reconcileActivations failed to read activating accounts:', errCode);
      return;
    }

    for (const row of rows) {
      try {
        if (typeof findLocalInvitedAccountBinding !== 'function') continue;
        if (!localInvitationEligible(row.email)) continue;
        const binding = findLocalInvitedAccountBinding(row.invitation_id);
        tx(() => {
          const invitation = database.prepare('SELECT * FROM tt_auth_invitations WHERE id=?').get(row.invitation_id);
          const account = database.prepare('SELECT * FROM tt_invited_accounts WHERE invitation_id=?').get(row.invitation_id);
          // Finalize ONLY a row still 'activating' whose loggable account already exists and matches
          // the immutable binding exactly. Never create a user here (no password is retained), and
          // never re-touch a row another writer already finalized (the guarded UPDATE + changes===1
          // makes the acceptance audit fire at most once for the winning transition).
          if (!account || account.status !== 'activating' || !exactInvitedBinding(invitation, account, binding)) return;
          const alreadyAccepted = invitation.lifecycle_status === 'accepted';
          const timestamp = Number(now());
          database.prepare("UPDATE tt_invited_accounts SET status='activated', activated_at_ms=COALESCE(activated_at_ms,?), activation_started_at_ms=COALESCE(activation_started_at_ms,?) WHERE invitation_id=? AND status='activating'").run(timestamp, timestamp, row.invitation_id);
          database.prepare("UPDATE tt_auth_invitations SET lifecycle_status='accepted', accepted_at_ms=COALESCE(accepted_at_ms,?) WHERE id=?").run(timestamp, row.invitation_id);
          // A legacy accept() already audited this invitation; only a fresh activation audits here.
          if (!alreadyAccepted) {
            enqueueAudit(database, { event: 'invitation_accept', actorUserId: null, outcome: 'success', invitationId: row.invitation_id, role: account.role }, timestamp);
          }
        });
      } catch (err) {
        const errCode = (err && (err.code || err.name)) || 'UNKNOWN_ERROR';
        logger.error('reconcileActivations failed for row ' + row.id + ':', errCode);
      }
    }
    drainOutbox(database);
  }

  function activate(payload = {}, options = {}) {
    reconcileActivations();
    void options;
    const token = payload?.token;
    const password = payload?.password;
    const confirmPassword = payload?.confirmPassword;

    if (localAuthEnabled() === false || !enabled) return unavailable('LOCAL_AUTH_DISABLED');
    // Service readiness is checked BEFORE any token/account lookup: an unwired bridge returns the
    // SAME response for every request, so it can neither reveal token validity (a valid token would
    // otherwise reach a distinct path) nor create a reservation it could never finalize into a real
    // loggable account.
    if (!activationAvailable) {
      return unavailable('INVITATION_ACTIVATION_UNAVAILABLE');
    }
    // Password shape + confirmation next, independent of token/account existence, with distinct
    // codes so the set-password UX can tell a weak password from a mismatch without leaking state.
    if (typeof password !== 'string' || typeof confirmPassword !== 'string' || password !== confirmPassword) {
      return { status: 400, body: { error: 'Password confirmation does not match.', code: 'PASSWORD_CONFIRMATION_MISMATCH' } };
    }
    if (!validatePassword(password)) {
      return { status: 400, body: { error: 'Password must be at least 12 characters.', code: 'WEAK_PASSWORD' } };
    }
    if (!validToken(token)) return { status: 400, body: INVALID };
    const invitationId = token.slice(3, 39);
    // Per-invitation throttle keyed on the NON-SECRET invitation id embedded in the token. It bounds
    // repeated activation attempts against ONE invitation independently of client IP — so it stays
    // meaningful even before a trusted-proxy-aware req.ip makes the route's per-IP limiter reliable.
    if (activationRateLimiter && !activationRateLimiter.check(invitationId).allowed) {
      return { status: 429, body: { error: 'Too many activation attempts. Try again later.', code: 'AUTH_RATE_LIMITED' } };
    }

    const database = open();
    const candidate = tokenHash(token, cryptoImpl);
    const row = database.prepare('SELECT * FROM tt_auth_invitations WHERE id=?').get(invitationId);
    const stored = row ? row.token_hash : Buffer.alloc(32);
    if (!(stored.length === candidate.length && cryptoImpl.timingSafeEqual(stored, candidate))) return { status: 400, body: INVALID };
    if (!row || !localInvitationEligible(row.recipient_email)) return { status: 400, body: INVALID };

    // Phase 1 (reservation, BEGIN IMMEDIATE): decide from invitation lifecycle + any existing
    // invited-account row, then reserve a fresh/continuing 'activating' row bound to a deterministic
    // local_auth_user_id. Crash-recovery of an already-bridged row is handled by reconcileActivations
    // (run above), so a consumed/finalized token here is simply a replay.
    const reservation = tx(() => {
      const invitation = database.prepare('SELECT * FROM tt_auth_invitations WHERE id=?').get(invitationId);
      const account = database.prepare('SELECT * FROM tt_invited_accounts WHERE invitation_id=?').get(invitationId);
      const timestamp = Number(now());

      // A consumed token (its account is already fully activated) replays as a generic invalid
      // invitation, indistinguishable from an unknown token.
      if (account && account.status === 'activated') return { invalid: true };

      // The token may only mint an account while its invitation is still a LIVE grant — never after
      // revocation/supersession/expiry. 'active' = a fresh invitation. 'accepted' with an existing
      // (non-activated) account row = a legacy accept() continuation OR a retry of an activation whose
      // bridge failed; both must remain resumable while the token is unexpired so a transient bridge
      // failure never permanently strands the invitation.
      const liveGrant = invitation && timestamp < invitation.expires_at_ms && (
        invitation.lifecycle_status === 'active' ||
        (invitation.lifecycle_status === 'accepted' && !!account)
      );
      if (!liveGrant) return { invalid: true };
      // Any pre-existing account row must already match its invitation's immutable identity.
      if (account && (account.email !== invitation.recipient_email || account.role !== invitation.role)) return { invalid: true };

      const accountId = account ? account.id : cryptoImpl.randomUUID();
      if (account) {
        database.prepare("UPDATE tt_invited_accounts SET status='activating', activation_started_at_ms=COALESCE(activation_started_at_ms,?), local_auth_user_id=? WHERE invitation_id=?").run(timestamp, accountId, invitationId);
      } else {
        database.prepare("INSERT INTO tt_invited_accounts (id, invitation_id, email, role, status, created_at_ms, activation_started_at_ms, local_auth_user_id) VALUES (?, ?, ?, ?, 'activating', ?, ?, ?)").run(accountId, invitationId, invitation.recipient_email, invitation.role, timestamp, timestamp, accountId);
      }
      // A legacy accept() already audited 'invitation_accept' for this invitation; finalization must
      // not audit it a second time. A fresh activation (invitation still 'active') audits once.
      return { accountId, email: invitation.recipient_email, role: invitation.role, alreadyAccepted: invitation.lifecycle_status === 'accepted' };
    });

    if (reservation.invalid) return { status: 400, body: INVALID };

    // Phase 2 (cross-store bridge). Any bridge rejection (namespace collision, binding conflict, or
    // storage error) fails closed as a GENERIC invalid invitation: the raw error is only logged as a
    // sanitized code, never returned, so it can neither leak internals nor become an existence oracle.
    try {
      activateLocalInvitedAccount({ invitationId, id: reservation.accountId, email: reservation.email, role: reservation.role, password });
    } catch (err) {
      const errCode = (err && (err.code || err.name)) || 'UNKNOWN_ERROR';
      logger.error('activateLocalInvitedAccount failed:', errCode);
      return { status: 400, body: INVALID };
    }

    // Phase 3 (finalize, BEGIN IMMEDIATE). Re-read and require an EXACT readable binding — the
    // loggable account must provably exist and match — before committing 'activated'/'accepted'. The
    // single acceptance audit fires only for a fresh activation (never re-auditing a legacy accept()).
    // A failed or throwing readback fails closed as generic INVALID (the reconciler will finalize
    // later if the account does in fact exist), never as an escaping exception or a distinct status.
    let binding;
    try {
      binding = findLocalInvitedAccountBinding(invitationId);
    } catch (_err) {
      logger.error('findLocalInvitedAccountBinding failed during activation readback');
      return { status: 400, body: INVALID };
    }
    const finalResult = tx(() => {
      const invitation = database.prepare('SELECT * FROM tt_auth_invitations WHERE id=?').get(invitationId);
      const account = database.prepare('SELECT * FROM tt_invited_accounts WHERE invitation_id=?').get(invitationId);
      if (!exactInvitedBinding(invitation, account, binding)) return { invalid: true };
      const finalTimestamp = Number(now());
      database.prepare("UPDATE tt_invited_accounts SET status='activated', activated_at_ms=COALESCE(activated_at_ms,?), activation_started_at_ms=COALESCE(activation_started_at_ms,?) WHERE invitation_id=? AND status='activating'").run(finalTimestamp, finalTimestamp, invitationId);
      database.prepare("UPDATE tt_auth_invitations SET lifecycle_status='accepted', accepted_at_ms=COALESCE(accepted_at_ms,?) WHERE id=?").run(finalTimestamp, invitationId);
      if (!reservation.alreadyAccepted) {
        enqueueAudit(database, { event: 'invitation_accept', actorUserId: null, outcome: 'success', invitationId, role: account.role }, finalTimestamp);
      }
      return { activated: true };
    });

    drainOutbox(database);
    if (finalResult.invalid) return { status: 400, body: INVALID };
    return { status: 201, body: { activated: true } };
  }

  function accept(payload = {}) {
    const token = payload.token;
    if (localAuthEnabled() === false || !enabled) return unavailable('LOCAL_AUTH_DISABLED');
    if (!validToken(token)) return { status: 400, body: INVALID };
    const database = open();
    const candidate = tokenHash(token, cryptoImpl);
    const row = database.prepare('SELECT * FROM tt_auth_invitations WHERE id=?').get(token.slice(3, 39));
    const stored = row ? row.token_hash : Buffer.alloc(32);
    const matched = stored.length === candidate.length && cryptoImpl.timingSafeEqual(stored, candidate);
    if (!matched) return { status: 400, body: INVALID };
    if (!localInvitationEligible(row.recipient_email)) return { status: 400, body: INVALID };

    const result = tx(() => {
      const current = database.prepare('SELECT * FROM tt_auth_invitations WHERE id=?').get(row.id);
      const timestamp = Number(now());
      /* istanbul ignore next -- the immutable invitation row is read immediately before this transaction; disappearance requires external DB tampering between statements. */
      if (!current || current.lifecycle_status !== 'active' || timestamp >= current.expires_at_ms) return { status: 400, body: INVALID };
      const accountId = cryptoImpl.randomUUID();
      const changed = database.prepare("UPDATE tt_auth_invitations SET lifecycle_status='accepted',accepted_at_ms=? WHERE id=? AND lifecycle_status='active' AND expires_at_ms>?").run(timestamp, row.id, timestamp).changes;
      /* istanbul ignore next -- the same transaction owns the invitation lifecycle; zero changes requires an external SQLite writer bypassing this service. */
      if (changed !== 1) return { status: 400, body: INVALID };
      database.prepare('INSERT INTO tt_invited_accounts (id,invitation_id,email,role,status,created_at_ms) VALUES (?,?,?,?,?,?)').run(accountId, row.id, current.recipient_email, current.role, 'pending_verification', timestamp);

      enqueueAudit(database, {
        event: 'invitation_accept',
        actorUserId: null,
        outcome: 'success',
        invitationId: row.id,
        role: current.role
      }, timestamp);

      return { status: 201, body: { account: { id: accountId, email: row.recipient_email, role: row.role, status: 'pending_verification' } } };
    });

    drainOutbox(database);

    return result;
  }

  return { issue, list, revoke, accept, activate, reconcileActivations, open, tokenHash, validToken, close: ownership.close };
}

module.exports = { createInvitationService, INVITATION_TTL_MS, tokenHash, validToken };
