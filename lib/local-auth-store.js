'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { writeFileAndSync, fsyncDirectory } = require('./atomic-write');
const { authStoragePaths } = require('./auth-bootstrap');
const { normalizeRole, ROLES, humanAuthEligible } = require('./authorization');
const { RECOVERY_EVENT, RECOVERY_OUTCOMES, parsePersistedAuditEvent } = require('./auth-audit');
const { migrateV2ToV3, validateState } = require('./owner-authority-schema');

const LOCAL_AUTH_STATE_FILE = 'local-auth.json';
const SESSION_COOKIE = 'tt_session';
const SESSION_DAYS = 30;
const SESSION_TTL_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;
const PASSWORD_SALT_BYTES = 16;
const SESSION_TOKEN_BYTES = 32;
const SCRYPT_KEYLEN = 32;
const MAX_OUTBOX_ENTRIES = 1000;
const LOCAL_AUTH_STATE_VERSION = 3;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STRICT_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validateContinuityOutboxEntry(entry) {
  const keys = ['version', 'event_id', 'timestamp', 'transition', 'actor_label', 'subject_label'];
  if (!exactKeys(entry, keys) || entry.version !== 1 || !UUID_V4.test(entry.event_id) ||
      !STRICT_INSTANT.test(entry.timestamp) || new Date(entry.timestamp).toISOString() !== entry.timestamp ||
      !['owner_promoted', 'owner_demoted', 'owner_access_removed', 'self_owner_demoted', 'self_owner_access_removed'].includes(entry.transition) || !validatePersistedContinuityLabel(entry.actor_label) ||
      !validatePersistedContinuityLabel(entry.subject_label)) throw new Error('Invalid Local Auth continuity outbox entry.');
  return entry;
}

function validateAuditOutboxEntry(entry) {
  if (!exactKeys(entry, ['version', 'record']) || entry.version !== 1) throw new Error('Invalid Local Auth audit outbox entry.');
  const record = parsePersistedAuditEvent(entry.record);
  return { version: 1, record };
}

function authStatePath(notesDir) {
  return path.join(authStoragePaths(notesDir).authDir, LOCAL_AUTH_STATE_FILE);
}

function emptyState() {
  return { version: LOCAL_AUTH_STATE_VERSION, authorityRevision: 0, users: [], sessions: [], resetTokens: [], auditOutbox: [], continuityOutbox: [], operations: [] };
}

function normalizeState(state, { strict = false } = {}) {
  if (state == null && !strict) return emptyState();
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('Invalid Local Auth state.');
  const legacy = state.version == null;
  if (!legacy && state.version !== LOCAL_AUTH_STATE_VERSION && state.version !== 2) throw new Error('Unsupported Local Auth state version.');
  if (state.version === 2) state = migrateV2ToV3(state);
  if (!legacy) {
    for (const key of ['authorityRevision', 'users', 'sessions', 'resetTokens', 'auditOutbox', 'continuityOutbox', 'operations']) {
      if (!Object.hasOwn(state, key)) throw new Error(`Local Auth v3 is missing ${key}.`);
    }
  }
  const revision = state.authorityRevision == null ? 0 : state.authorityRevision;
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid Local Auth authority revision.');
  for (const key of ['users', 'sessions', 'resetTokens']) {
    if (strict && !Array.isArray(state[key]) && !(legacy && ['sessions', 'resetTokens'].includes(key) && state[key] === undefined)) {
      throw new Error(`Invalid Local Auth ${key}.`);
    }
  }
  for (const key of ['auditOutbox', 'continuityOutbox']) {
    if (state[key] != null && !Array.isArray(state[key])) throw new Error('Invalid Local Auth outbox.');
    if (state[key]?.length > MAX_OUTBOX_ENTRIES) throw new Error('Local Auth outbox exceeds its limit.');
  }
  const users = Array.isArray(state.users) ? state.users.map(user => {
    if (!user || typeof user !== 'object' || Array.isArray(user)) throw new Error('Invalid Local Auth user.');
    for (const field of ['disabled', 'removed', 'revocation_pending']) {
      if (user[field] !== undefined && typeof user[field] !== 'boolean') {
        throw new Error(`Invalid Local Auth user ${field}.`);
      }
    }
    const displayLabel = validateDisplayLabel(user.displayLabel);
    const role = user.role === undefined || user.role === null || user.role === '' || user.role === 'admin' ? ROLES.OWNER : user.role;
    if (!['owner', 'keeper', 'demo'].includes(role)) throw new Error('Invalid Local Auth user role.');
    return { ...user, role, disabled: user.disabled === undefined ? false : user.disabled,
      removed: user.removed === undefined ? false : user.removed,
      revocation_pending: user.revocation_pending === undefined ? false : user.revocation_pending,
      ...(displayLabel == null ? {} : { displayLabel }) };
  }) : [];
  const result = {
    ...state,
    version: LOCAL_AUTH_STATE_VERSION,
    authorityRevision: revision,
    users,
    sessions: Array.isArray(state.sessions) ? state.sessions : [],
    resetTokens: Array.isArray(state.resetTokens) ? state.resetTokens : [],
    auditOutbox: (state.auditOutbox || []).map(validateAuditOutboxEntry),
    continuityOutbox: (state.continuityOutbox || []).map(validateContinuityOutboxEntry),
    operations: Array.isArray(state.operations) ? state.operations : []
  };
  if (strict) validateState(result);
  return result;
}

function loadState(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const migrated = raw?.version === 2;
    const state = normalizeState(raw, { strict: true });
    // Migration is part of startup durability: never let a valid v2 file remain
    // pending after it has been accepted by the strict validator.
    if (migrated) saveState(filePath, state);
    return state;
  } catch (err) {
    if (err && err.code === 'ENOENT') return emptyState();
    throw err;
  }
}

function saveState(filePath, state) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileAndSync(fs, tmp, JSON.stringify(normalizeState(state, { strict: true }), null, 2), 0o600);
  fs.renameSync(tmp, filePath);
  fsyncDirectory(fs, path.dirname(filePath));
}

function normalizeUsername(value) {
  const username = String(value || '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._@-]{2,119}$/.test(username) ? username : null;
}

function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

function validatePassword(password) {
  return typeof password === 'string' && password.length >= 12;
}

function validateDisplayLabel(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error('Invalid display label.');
  const label = value.trim();
  if (Buffer.byteLength(label, 'utf8') > 120) throw new Error('Invalid display label.');
  return label || null;
}

function validatePersistedContinuityLabel(value) {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || /[\u0000-\u001f\u007f\u0080-\u009f]/u.test(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return Buffer.byteLength(value, 'utf8') <= 120;
}

function hashSecret(secret) {
  return crypto.createHash('sha256').update(String(secret || ''), 'utf8').digest('hex');
}

function createPasswordRecord(password, options = {}) {
  if (!validatePassword(password)) {
    throw new Error('Password must be at least 12 characters.');
  }
  const salt = options.salt || crypto.randomBytes(PASSWORD_SALT_BYTES).toString('base64url');
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('base64url');
  return { algorithm: 'scrypt', salt, hash, keylen: SCRYPT_KEYLEN };
}

function timingSafeEqualText(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function verifyPassword(password, record) {
  if (!record || record.algorithm !== 'scrypt' || !record.salt || !record.hash) return false;
  const keylen = Number(record.keylen) || SCRYPT_KEYLEN;
  const candidate = crypto.scryptSync(String(password || ''), record.salt, keylen).toString('base64url');
  return timingSafeEqualText(candidate, record.hash);
}

function createUser(state, input, now = new Date()) {
  const username = normalizeUsername(input?.username || input?.email);
  const email = input?.email == null || input.email === '' ? null : normalizeEmail(input.email);
  if (!username) throw new Error('Username must be 3-120 characters and contain only letters, numbers, dot, underscore, @, or hyphen.');
  if (input?.email && !email) throw new Error('A valid email address is required.');
  if (!validatePassword(input?.password)) throw new Error('Password must be at least 12 characters.');
  const next = normalizeState(state);
  if (next.users.some(user => user.username === username || (user.email && normalizeEmail(user.email) === username))) {
    throw new Error('User already exists.');
  }
  if (email && next.users.some(user => user.username === email || (user.email && normalizeEmail(user.email) === email))) {
    throw new Error('Email is already in use.');
  }
  const user = {
    id: crypto.randomUUID(),
    username,
    role: next.users.length === 0 ? ROLES.OWNER : ROLES.KEEPER,
    createdAt: now.toISOString(),
    password: createPasswordRecord(input.password),
    ...(email ? { email } : {})
  };
  next.users.push(user);
  return { state: next, user };
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    // Boundary compatibility: unversioned callers historically saw admin;
    // persisted v3 users are always canonicalized before reaching this path.
    role: user.role || 'admin',
    ...(user.displayLabel == null ? {} : { display_label: user.displayLabel }),
    ...(user.email ? { email: user.email } : {})
  };
}

// Shared identifier-resolution logic for login() and recover(): treats `input.email` as an email
// first, falling back to `input.username` (or, if no username was given, the raw `input.email`
// value) as a username. Both callers pass the same `{ email: <identifier> }` shape so a single
// text field resolves consistently regardless of which flow is asking.
function findUserByIdentifier(state, input) {
  const email = normalizeEmail(input?.email);
  const username = normalizeUsername(input?.username || (!email ? input?.email : ''));
  if (email) {
    return state.users.find(candidate => normalizeEmail(candidate.email) === email || candidate.username === email) || null;
  }
  if (username) {
    return state.users.find(candidate => candidate.username === username) || null;
  }
  return null;
}

// Normalized rate-limit bucket key for an identifier attempt, shared by login() and recover() so
// both flows throttle the same normalized identity consistently rather than reimplementing their
// own normalization.
function identifierLimitKey(input) {
  const email = normalizeEmail(input?.email);
  const username = normalizeUsername(input?.username || (!email ? input?.email : ''));
  return email || username || input?.email || input?.username || 'invalid';
}

function checkRecoveryRateLimits(input, { recoveryGlobalLimiter, recoveryIdentifierLimiter, auditEvent }) {
  const limitKey = identifierLimitKey({ email: input?.identifier });
  const globalLimit = recoveryGlobalLimiter.check('recovery');
  if (!globalLimit.allowed) {
    if (globalLimit.firstLimited) {
      auditEvent({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.RATE_LIMITED });
    }
    return { errorResult: { status: 429, body: { error: 'Too many recovery attempts. Try again later.', code: 'AUTH_RATE_LIMITED' } } };
  }
  const identifierLimit = recoveryIdentifierLimiter.check(limitKey);
  if (!identifierLimit.allowed) {
    if (identifierLimit.firstLimited) {
      auditEvent({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.RATE_LIMITED });
    }
    return { errorResult: { status: 429, body: { error: 'Too many recovery attempts. Try again later.', code: 'AUTH_RATE_LIMITED' } } };
  }
  return { limitKey };
}

function validateRecoveryCredentials(input, {
  setupTokenFile,
  read,
  fs,
  auditEvent,
  rethrowWithAudit
}) {
  const tokenAttempt = String(input?.setupToken || '').trim();
  let expectedToken;
  try {
    expectedToken = fs.readFileSync(setupTokenFile, 'utf8').trim();
  } catch (err) {
    return {
      errorResult: rethrowWithAudit(err, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.TRANSACTION_FAILED
      })
    };
  }
  const state = read();
  const user = findUserByIdentifier(state, { email: input?.identifier });
  const tokenValid = !!tokenAttempt && timingSafeEqualText(tokenAttempt, expectedToken);
  // The setup-token break-glass reset is Owner-only: even with the host-held setup token it may
  // reset ONLY a canonical Owner, never an invited Keeper/Demo (those recover via email reset or
  // an Owner re-invite). A non-Owner match is collapsed into the SAME byte-identical response as a
  // bad token / unknown account, so it can neither be reset this way nor used to probe which
  // identifiers are non-Owner accounts. A missing/blank legacy role is still treated as Owner
  // (A2-07), so single-owner and legacy installs are unaffected.
  const ownerMatch = humanAuthEligible(user) && normalizeRole(user.role) === ROLES.OWNER;
  // Token-wrong, account-not-found, and non-Owner-account deliberately produce the byte-identical
  // response so probing identifiers with a stolen-but-invalid token cannot distinguish real
  // accounts from fake ones (non-enumerating, matching setup()/login()'s existing convention).
  if (!tokenValid || !ownerMatch) {
    auditEvent({ event: RECOVERY_EVENT, outcome: RECOVERY_OUTCOMES.INVALID_CREDENTIALS });
    return { errorResult: { status: 401, body: { error: 'Invalid recovery token or account.', code: 'INVALID_RECOVERY_REQUEST' } } };
  }
  if (input?.password !== input?.confirmPassword) {
    auditEvent({ event: RECOVERY_EVENT, actorUserId: user.id, outcome: RECOVERY_OUTCOMES.INVALID_PASSWORD });
    return { errorResult: { status: 400, body: { error: 'Password confirmation does not match.', code: 'PASSWORD_CONFIRMATION_MISMATCH' } } };
  }
  if (!validatePassword(input?.password)) {
    auditEvent({ event: RECOVERY_EVENT, actorUserId: user.id, outcome: RECOVERY_OUTCOMES.INVALID_PASSWORD });
    return { errorResult: { status: 400, body: { error: 'Password must be at least 12 characters.', code: 'WEAK_PASSWORD' } } };
  }
  return { user };
}

// Pure state transform: replaces one user's password record. No-op (returns state with an
// unchanged users array in effect) if userId does not match any user, which makes re-applying the
// same recovery marker after a crash safe to repeat.
function setUserPassword(state, userId, passwordRecord) {
  const next = normalizeState(state);
  return { ...next, users: next.users.map(user => (user.id === userId ? { ...user, password: passwordRecord } : user)) };
}

// Pure state transform: removes every session belonging to userId. Filtering is naturally
// idempotent — re-applying it against a state that already has no sessions for that user is a
// no-op — which is required for safe replay during recovery-transaction resume.
function revokeUserSessions(state, userId) {
  const next = normalizeState(state);
  return { ...next, sessions: next.sessions.filter(session => session.userId !== userId) };
}

// True only when a user record is explicitly disabled. A missing/false flag means enabled, so
// every legacy account (written before this field existed) is enabled by default.
function isUserDisabled(user) {
  return !!user && user.disabled === true;
}

// Pure state transform: sets one user's `disabled` flag. No-op if userId matches no user, and
// idempotent — re-applying the same value produces identical state — so it is safe to repeat.
function setUserDisabled(state, userId, disabled) {
  const next = normalizeState(state);
  return { ...next, users: next.users.map(user => (user.id === userId ? { ...user, disabled: !!disabled } : user)) };
}

function createSession(state, userId, now = new Date()) {
  const next = normalizeState(state);
  const token = crypto.randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
  const session = {
    id: crypto.randomUUID(),
    userId,
    tokenHash: hashSecret(token),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString()
  };
  next.sessions.push(session);
  return { state: next, session, token };
}

function pruneExpiredSessions(state, now = new Date()) {
  const next = normalizeState(state);
  next.sessions = next.sessions.filter(session => new Date(session.expiresAt).getTime() > now.getTime());
  return next;
}

function findSessionUser(state, token, now = new Date()) {
  if (!token) return null;
  const tokenHash = hashSecret(token);
  const next = pruneExpiredSessions(state, now);
  const session = next.sessions.find(candidate => timingSafeEqualText(candidate.tokenHash, tokenHash));
  if (!session) return null;
  const user = next.users.find(candidate => candidate.id === session.userId);
  return humanAuthEligible(user) ? { session, user } : null;
}

function destroySession(state, token) {
  const tokenHash = hashSecret(token);
  const next = normalizeState(state);
  next.sessions = next.sessions.filter(session => !timingSafeEqualText(session.tokenHash, tokenHash));
  return next;
}

function pruneResetTokens(state, now = new Date()) {
  const next = normalizeState(state);
  next.resetTokens = next.resetTokens.filter(token => new Date(token.expiresAt).getTime() > now.getTime());
  return next;
}

function addResetToken(state, userId, tokenHash, expiresAt) {
  const next = normalizeState(state);
  next.resetTokens.push({ userId, tokenHash, expiresAt: expiresAt.toISOString() });
  return next;
}

function parseCookies(header) {
  return String(header || '').split(';').reduce((cookies, part) => {
    const index = part.indexOf('=');
    if (index < 0) return cookies;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name) cookies[name] = decodeURIComponent(value);
    return cookies;
  }, {});
}

function sessionCookie(token, options = {}) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`;
}

function createRateLimiter({ maxAttempts, windowMs, maxKeys = 5000 }) {
  const buckets = new Map();
  // Bound memory: an unauthenticated caller must not be able to grow this map without limit by
  // sending unique keys (e.g. rotating identifiers/IPs). Before inserting a NEW key at capacity,
  // drop expired buckets and, if still over the cap, evict the oldest-first.
  function prune(now) {
    for (const [k, b] of buckets) {
      if (now - b.firstAt >= windowMs) buckets.delete(k);
    }
    if (buckets.size >= maxKeys) {
      const ordered = [...buckets.entries()].sort((a, b) => a[1].firstAt - b[1].firstAt);
      const removeCount = buckets.size - maxKeys + 1;
      for (let i = 0; i < removeCount; i++) buckets.delete(ordered[i][0]);
    }
  }
  return {
    check(key, now = Date.now()) {
      const id = String(key || 'unknown');
      const bucket = buckets.get(id);
      if (!bucket || now - bucket.firstAt >= windowMs) {
        if (buckets.size >= maxKeys) prune(now);
        buckets.set(id, { count: 1, firstAt: now });
        return { allowed: true, retryAfterMs: 0, firstLimited: false };
      }
      bucket.count += 1;
      if (bucket.count <= maxAttempts) return { allowed: true, retryAfterMs: 0, firstLimited: false };
      return {
        allowed: false,
        retryAfterMs: Math.max(0, windowMs - (now - bucket.firstAt)),
        firstLimited: bucket.count === maxAttempts + 1
      };
    },
    reset(key) {
      buckets.delete(String(key || 'unknown'));
    }
  };
}

module.exports = {
  LOCAL_AUTH_STATE_FILE,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  MAX_OUTBOX_ENTRIES,
  authStatePath,
  emptyState,
  normalizeState,
  loadState,
  saveState,
  normalizeUsername,
  normalizeEmail,
  validatePassword,
  validateDisplayLabel,
  hashSecret,
  timingSafeEqualText,
  createPasswordRecord,
  verifyPassword,
  createUser,
  publicUser,
  findUserByIdentifier,
  identifierLimitKey,
  checkRecoveryRateLimits,
  validateRecoveryCredentials,
  setUserPassword,
  revokeUserSessions,
  isUserDisabled,
  setUserDisabled,
  createSession,
  pruneExpiredSessions,
  findSessionUser,
  destroySession,
  pruneResetTokens,
  addResetToken,
  parseCookies,
  sessionCookie,
  clearSessionCookie,
  createRateLimiter
};
