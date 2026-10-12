'use strict';

const crypto = require('crypto');
const fs = require('fs');
const { generateSetupToken, rotateSetupTokenFile } = require('./auth-bootstrap');
const { normalizeRole, ROLES, isActiveOwner, isActiveKeeper, humanAuthEligible } = require('./authorization');
const {
  RECOVERY_MARKER_CLEANUP_FAILED,
  recoveryTransactionPath,
  runRecoveryTransaction,
  resumeRecoveryTransaction
} = require('./auth-recovery');
const { RECOVERY_EVENT, RECOVERY_OUTCOMES, createAuthAuditRecorder, sanitizeAuditEvent } = require('./auth-audit');
const { userRecoveryEmail } = require('./smtp-config');
const { createOwnerAuthorityCoordinator } = require('./owner-authority');
const { createAuthRuntimeOwnership } = require('./auth-v2/runtime-ownership');
const {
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
} = require('./local-auth-store');

function createLocalAuthService({
  notesDir,
  setupTokenFile,
  secureCookies = false,
  stateFile = null,
  recordAuditEvent = null,
  resetEmailHook = null,
  reauthGrantStore = null,
  ownerAuthority = null,
  ownerAuthorityDependencies = null,
  runtimeLifecycle,
  publishContinuity = async () => {},
  reserveContinuity = async () => {},
  cancelContinuity = async () => {},
  reconcileContinuity = async () => {},
  crashInjector = () => {}
}) {
  const filePath = stateFile || authStatePath(notesDir);
  if (!ownerAuthority && ownerAuthorityDependencies) ownerAuthority = createOwnerAuthorityCoordinator({
    ...ownerAuthorityDependencies,
    runtimeLifecycle,
    repository: ownerAuthorityDependencies.repository || { load: () => loadState(filePath), save: state => saveState(filePath, state) }
  });
  const markerPath = recoveryTransactionPath(notesDir);
  const auditEvent = recordAuditEvent || createAuthAuditRecorder(notesDir);
  const loginLimiter = createRateLimiter({ maxAttempts: 8, windowMs: 15 * 60 * 1000 });
  const loginIpLimiter = createRateLimiter({ maxAttempts: 10, windowMs: 15 * 60 * 1000 });
  const setupLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 60 * 60 * 1000 });
  // Recovery uses two independent buckets so each is observable on its own: a system-wide cap
  // (spread across every identifier attempted) and a stricter per-identifier cap, matching
  // setupLimiter's existing "strict" precedent for this pre-auth surface.
  const recoveryGlobalLimiter = createRateLimiter({ maxAttempts: 10, windowMs: 60 * 60 * 1000 });
  const recoveryIdentifierLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 60 * 60 * 1000 });
  const resetIpLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 15 * 60 * 1000 });
  const resetIdentifierLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 60 * 60 * 1000 });
  let recoveryCleanupPending = false;
  let humanAuthReady = true;

  function read() { return loadState(filePath); }
  function write(state) {
    const next = normalizeState(state);
    saveState(filePath, next);
    return next;
  }
  function authorityWrite(state) {
    const next = normalizeState(state);
    next.authorityRevision += 1;
    saveState(filePath, next);
    return next;
  }
  function configured() { return read().users.length > 0; }

  function recordAuditAfterError(primaryError, fields) {
    try {
      auditEvent(fields);
    } catch (auditError) {
      throw new AggregateError(
        [primaryError, auditError],
        'Auth recovery and its audit record both failed.',
        { cause: primaryError }
      );
    }
  }

  function rethrowWithAudit(primaryError, fields) {
    recordAuditAfterError(primaryError, fields);
    throw primaryError;
  }

  // Recovery-transaction phase callbacks (see lib/auth-recovery.js). Both are idempotent: setting
  // the same password record / filtering out the same userId's sessions twice, or rewriting the
  // token file with the same value twice, produces identical results either way.
  function applyAuthStatePhase(marker) {
    const state = read();
    if (!state.users.some(user => user.id === marker.userId)) {
      const error = new Error('The pending auth-recovery target user no longer exists.');
      error.code = 'RECOVERY_TARGET_USER_MISSING';
      throw error;
    }
    authorityWrite(revokeUserSessions(setUserPassword(state, marker.userId, marker.passwordRecord), marker.userId));
  }
  function rotateTokenPhase(marker) {
    rotateSetupTokenFile(setupTokenFile, marker.newToken);
  }

  function resumePendingRecovery() {
    try {
      const resumed = resumeRecoveryTransaction({
        markerPath,
        applyAuthState: applyAuthStatePhase,
        rotateToken: rotateTokenPhase
      });
      recoveryCleanupPending = false;
      return resumed;
    } catch (err) {
      if (err && err.code === RECOVERY_MARKER_CLEANUP_FAILED) {
        recordAuditAfterError(err, {
          event: RECOVERY_EVENT,
          outcome: RECOVERY_OUTCOMES.CLEANUP_PENDING
        });
        recoveryCleanupPending = true;
        return false;
      }
      return rethrowWithAudit(err, {
        event: RECOVERY_EVENT,
        outcome: RECOVERY_OUTCOMES.TRANSACTION_FAILED
      });
    }
  }

  // Deterministically finish any recovery transaction a previous process started but did not
  // complete, before this service is used for anything else.
  resumePendingRecovery();

  function setup(input) {
    const tokenAttempt = String(input?.setupToken || '').trim();
    const limit = setupLimiter.check('setup-token');
    if (!limit.allowed) return { status: 429, body: { error: 'Too many setup attempts. Try again later.', code: 'AUTH_RATE_LIMITED' } };
    const expected = fs.readFileSync(setupTokenFile, 'utf8').trim();
    if (!tokenAttempt || !timingSafeEqualText(tokenAttempt, expected)) {
      return { status: 401, body: { error: 'Invalid setup token.', code: 'INVALID_SETUP_TOKEN' } };
    }
    const state = read();
    if (state.users.length > 0) {
      return { status: 409, body: { error: 'Local Auth is already configured.', code: 'AUTH_ALREADY_CONFIGURED' } };
    }
    const email = normalizeEmail(input?.email);
    if (!email) return { status: 400, body: { error: 'A valid email address is required.', code: 'INVALID_EMAIL' } };
    if (input?.password !== input?.confirmPassword) {
      return { status: 400, body: { error: 'Password confirmation does not match.', code: 'PASSWORD_CONFIRMATION_MISMATCH' } };
    }
    const created = createUser(state, { ...input, email, username: input?.username || email });
    const withSession = createSession(created.state, created.user.id);
    authorityWrite(withSession.state);
    setupLimiter.reset('setup-token');
    return { status: 200, token: withSession.token, body: { user: publicUser(created.user), configured: true } };
  }

  function login(input, options = {}) {
    // Per-IP limiting only engages when the caller supplies a real client IP. Until the route layer
    // threads req.ip, there is no IP to bucket on, and collapsing every login onto one shared
    // sentinel key would let a handful of failures lock out all accounts server-wide.
    const ipKey = options.ip;
    if (ipKey) {
      const ipLimit = loginIpLimiter.check(ipKey);
      if (!ipLimit.allowed) return { status: 429, body: { error: 'Too many login attempts. Try again later.', code: 'AUTH_RATE_LIMITED' } };
    }
    const limitKey = identifierLimitKey(input);
    const limit = loginLimiter.check(limitKey);
    if (!limit.allowed) return { status: 429, body: { error: 'Too many login attempts. Try again later.', code: 'AUTH_RATE_LIMITED' } };
    const state = read();
    const user = findUserByIdentifier(state, input);
    if (!user || !humanAuthEligible(user) || !verifyPassword(input?.password, user.password) || isUserDisabled(user)) {
      return { status: 401, body: { error: 'Invalid email or password.', code: 'INVALID_CREDENTIALS' } };
    }
    const withSession = createSession(state, user.id);
    write(withSession.state);
    loginLimiter.reset(limitKey);
    if (ipKey) loginIpLimiter.reset(ipKey);
    return { status: 200, token: withSession.token, body: { user: publicUser(user), configured: true } };
  }

  // Interim Local Auth break-glass reset (Amora 2.0 A2-04). Authenticated by the current
  // host-held setup token plus an owner identifier — never by the caller's old password, which
  // may be exactly what has been forgotten. On success: sets a new password, revokes every active
  // session for that owner, and atomically rotates the setup token so the just-used token can
  // never be replayed. Deliberately does not return a session token or set a cookie — the caller
  // must sign in again with the new password via the normal /login flow.
  function recover(input) {
    // Self-heal a transaction a *previous* call to this function left stranded by a non-crash
    // failure in phase C (e.g. a caught disk error, not a process crash): the construction-time
    // resumeRecoveryTransaction() call above only ever runs once per process lifetime, so without
    // this, a stale marker — and the still-valid old setup token it implies — could otherwise
    // persist for the rest of a long-running server process instead of just until the next call.
    // Idempotent and independent of this request's own credentials: it only ever finishes a
    // transaction a fully-validated earlier request already decided on and durably recorded.
    resumePendingRecovery();
    if (recoveryCleanupPending) {
      return {
        status: 503,
        body: {
          error: 'A previous recovery succeeded, but secure cleanup is still pending. Restart the server before trying recovery again.',
          code: 'RECOVERY_CLEANUP_PENDING'
        }
      };
    }
    const rateLimit = checkRecoveryRateLimits(input, {
      recoveryGlobalLimiter,
      recoveryIdentifierLimiter,
      auditEvent
    });
    if (rateLimit.errorResult) return rateLimit.errorResult;
    const { limitKey } = rateLimit;

    const credentials = validateRecoveryCredentials(input, {
      setupTokenFile,
      read,
      fs,
      auditEvent,
      rethrowWithAudit
    });
    if (credentials.errorResult) return credentials.errorResult;
    const { user } = credentials;

    const marker = {
      userId: user.id,
      passwordRecord: createPasswordRecord(input.password),
      newToken: generateSetupToken(),
      startedAt: new Date().toISOString()
    };
    try {
      runRecoveryTransaction(marker, { markerPath, applyAuthState: applyAuthStatePhase, rotateToken: rotateTokenPhase });
    } catch (err) {
      if (err && err.code === RECOVERY_MARKER_CLEANUP_FAILED) {
        recordAuditAfterError(err, {
          event: RECOVERY_EVENT,
          actorUserId: user.id,
          outcome: RECOVERY_OUTCOMES.CLEANUP_PENDING
        });
        recoveryIdentifierLimiter.reset(limitKey);
        recoveryGlobalLimiter.reset('recovery');
        recoveryCleanupPending = true;
        return { status: 200, body: { success: true, cleanupPending: true } };
      }
      // A thrown-but-not-crashed failure mid-transaction still changed (or is mid-changing) this
      // owner's credentials, so it must leave a durable, sanitized trace even though the request
      // itself did not succeed. Never swallow either failure: rethrow the transaction error when
      // audit succeeds, or an AggregateError containing both failures when audit also fails.
      return rethrowWithAudit(err, {
        event: RECOVERY_EVENT,
        actorUserId: user.id,
        outcome: RECOVERY_OUTCOMES.TRANSACTION_FAILED
      });
    }
    recoveryIdentifierLimiter.reset(limitKey);
    recoveryGlobalLimiter.reset('recovery');
    auditEvent({ event: RECOVERY_EVENT, actorUserId: user.id, outcome: RECOVERY_OUTCOMES.SUCCESS });
    return { status: 200, body: { success: true } };
  }

  function sessionFromRequest(req) {
    if (!humanAuthReady) return null;
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const match = findSessionUser(read(), token);
    return match && humanAuthEligible(match.user) ? { ...match, token } : null;
  }

  function verifyCurrentPassword(input) {
    const state = read();
    const session = state.sessions.find(s => s.id === input?.sessionId);
    const user = session && state.users.find(u => u.id === session.userId);
    const live = session && new Date(session.expiresAt).getTime() > Date.now();
    return !!user && live && isActiveOwner(user) && verifyPassword(input?.password, user.password)
      ? { user, session, authorityRevision: state.authorityRevision } : null;
  }
  function isLiveActiveOwnerSession(input) {
    const state = read();
    const session = state.sessions.find(item => item.id === input?.sessionId && item.userId === input?.ownerId &&
      new Date(item.expiresAt).getTime() > Date.now());
    const owner = state.users.find(user => user.id === input?.ownerId);
    return Boolean(session && isActiveOwner(owner));
  }

  let localAuthorityQueue = Promise.resolve();
  const authorityOwnership = createAuthRuntimeOwnership({ runtimeLifecycle, label: 'local-auth-authority',
    closeResource: async () => {
      await ownerAuthority?.close?.();
      if (!humanAuthReady || recoveryCleanupPending || read().continuityOutbox.length) {
        throw new Error('Local Auth recovery remains incomplete');
      }
    } });
  function enqueueAuthority(work) {
    return authorityOwnership.run(() => {
      if (ownerAuthority?.enqueue) return ownerAuthority.enqueue(work);
      const result = localAuthorityQueue.then(work);
      localAuthorityQueue = result.then(() => undefined, () => undefined);
      return result;
    });
  }
  function sameContinuityEvent(left, right) {
    return left && right && left.event_id === right.event_id && left.timestamp === right.timestamp &&
      left.transition === right.transition && left.actor_label === right.actor_label &&
      left.subject_label === right.subject_label;
  }
  async function drainContinuityOutbox() {
    let state = read();
    for (const event of [...state.continuityOutbox]) {
      await publishContinuity(event);
      crashInjector('after_continuity_publication');
      state = read();
      const matching = state.continuityOutbox.find(item => item.event_id === event.event_id);
      if (!matching) continue;
      if (!sameContinuityEvent(matching, event)) {
        const error = new Error(`Keeper continuity conflict: event_id "${event.event_id}" already exists with different content.`);
        error.code = 'KEEPER_CONTINUITY_CONFLICT'; error.event_id = event.event_id; throw error;
      }
      saveState(filePath, { ...state, continuityOutbox: state.continuityOutbox.filter(item => item !== matching) });
      state = read();
    }
    return state.continuityOutbox.length;
  }
  function continuityOwners() {
    const state = read(); const events = [...state.continuityOutbox];
    for (const operation of state.operations) if (operation.continuity_event) events.push(operation.continuity_event);
    return [...new Map(events.map(event => [event.event_id, event])).values()];
  }
  function promoteKeeper(input) {
    const run = async () => {
      let state = read();
      const actor = state.users.find(u => u.id === input?.actorUserId);
      const target = state.users.find(u => u.id === input?.targetUserId);
      const actorLabel = validateDisplayLabel(input?.actorLabel);
      const subjectLabel = validateDisplayLabel(input?.subjectLabel);
      const actorSession = state.sessions.find(session => session.id === input?.sessionId && session.userId === actor?.id &&
        new Date(session.expiresAt).getTime() > Date.now());
      const denied = () => ({ status: 403, body: { error: 'Promotion could not be completed.', code: 'PROMOTION_DENIED' } });
      if (!actorSession || !isActiveOwner(actor) || !target || target.id === actor?.id || !isActiveKeeper(target) || !actorLabel || !subjectLabel) return denied();
      if (state.authorityRevision !== input.authorityRevision || !reauthGrantStore ||
          !reauthGrantStore.consume(input.grant, { actorUserId: actor.id, sessionId: actorSession.id, targetId: target.id,
            action: 'promote_owner', finalRole: 'owner', authorityRevision: state.authorityRevision })) return denied();
      if (state.auditOutbox.length >= MAX_OUTBOX_ENTRIES || state.continuityOutbox.length >= MAX_OUTBOX_ENTRIES) {
        return { status: 503, body: { error: 'Promotion is temporarily unavailable.', code: 'OWNER_CONTINUITY_OUTBOX_FULL' } };
      }
      const timestamp = new Date().toISOString();
      const event = { version: 1, event_id: crypto.randomUUID(), timestamp,
        transition: 'owner_promoted', actor_label: actorLabel, subject_label: subjectLabel };
      await reserveContinuity(event);
      crashInjector('after_continuity_reservation');
      state = read();
      const liveActor = state.users.find(user => user.id === input.actorUserId);
      const liveTarget = state.users.find(user => user.id === input.targetUserId);
      const liveSession = state.sessions.find(session => session.id === input.sessionId && session.userId === liveActor?.id &&
        new Date(session.expiresAt).getTime() > Date.now());
      if (state.authorityRevision !== input.authorityRevision || !liveSession || !isActiveOwner(liveActor) ||
          !isActiveKeeper(liveTarget) || state.auditOutbox.length >= MAX_OUTBOX_ENTRIES ||
          state.continuityOutbox.length >= MAX_OUTBOX_ENTRIES) {
        await cancelContinuity(event); return denied();
      }
      const next = normalizeState(state);
      next.users = next.users.map(user => {
        if (user.id === actor.id) return { ...user, displayLabel: actorLabel };
        if (user.id === target.id) return { ...user, role: ROLES.OWNER, displayLabel: subjectLabel };
        return user;
      });
      const operationId = crypto.randomUUID();
      next.auditOutbox.push({ version: 1, record: sanitizeAuditEvent({ event: 'owner_authority_change',
        eventId: operationId, actorUserId: actor.id, targetUserId: target.id, outcome: 'success',
        fromRole: ROLES.KEEPER, toRole: ROLES.OWNER, authorityRevision: state.authorityRevision + 1,
        now: timestamp }) });
      next.continuityOutbox.push(event);
      let saved;
      try { saved = authorityWrite(next); }
      catch (error) { await cancelContinuity(event); throw error; }
      return Promise.resolve(publishContinuity(event)).then(() => {
        crashInjector('after_continuity_publication');
        const current = read();
        const matching = current.continuityOutbox.find(item => item.event_id === event.event_id);
        if (matching && !sameContinuityEvent(matching, event)) {
          const error = new Error(`Keeper continuity conflict: event_id "${event.event_id}" already exists with different content.`);
          error.code = 'KEEPER_CONTINUITY_CONFLICT'; error.event_id = event.event_id; throw error;
        }
        saveState(filePath, { ...current, continuityOutbox: current.continuityOutbox.filter(item => item.event_id !== event.event_id) });
        return { status: 200, body: { user: publicUser(saved.users.find(user => user.id === target.id)), authority_revision: saved.authorityRevision } };
      });
    };
    return enqueueAuthority(run);
  }

  function logout(req) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) write(destroySession(read(), token));
    return { status: 200, body: { success: true } };
  }

  function setSessionCookie(res, token) {
    res.setHeader('Set-Cookie', sessionCookie(token, { secure: secureCookies }));
  }

  function startSessionForUser(userId) {
    if (!humanAuthReady) return { status: 503, body: { error: 'Local Auth is temporarily unavailable.', code: 'AUTH_RECOVERY_REQUIRED' } };
    const state = read();
    const user = state.users.find(u => u.id === userId);
    if (!humanAuthEligible(user)) return { status: 401, body: { error: 'Authentication failed.', code: 'INVALID_CREDENTIALS' } };
    // Only a canonical Owner may be signed in this way. Use the centralized role normalization so a
    // demoted/non-owner account — or a corrupt (e.g. `false`/`0`) role — fails closed, while a
    // genuinely missing/blank legacy role is still treated as Owner (A2-07 semantics).
    if (normalizeRole(user.role) !== ROLES.OWNER) {
      return { status: 401, body: { error: 'Authentication failed.', code: 'INVALID_CREDENTIALS' } };
    }
    const withSession = createSession(state, user.id);
    write(withSession.state);
    return { status: 200, token: withSession.token, body: { user: publicUser(user), configured: true } };
  }

  function requestPasswordReset(input, options = {}) {
    const genericResponse = { status: 200, body: { requested: true } };

    // Trusted-proxy-aware per-IP limiter FIRST (the route supplies req.ip), short-circuiting so a
    // single flooding client can never grow the identifier bucket; then the per-identifier limiter.
    // Both buckets are bounded. Whenever limited, return the identical generic response so nothing
    // (existence, timing shape, or limit state) is disclosed.
    if (!resetIpLimiter.check(options.ip || 'noip').allowed) return genericResponse;
    const limitKey = identifierLimitKey({ email: input?.identifier });
    if (!resetIdentifierLimiter.check(limitKey).allowed) return genericResponse;

    let state = read();
    state = pruneResetTokens(state);

    const user = findUserByIdentifier(state, { email: input?.identifier });
    const recoveryEmail = humanAuthEligible(user) ? userRecoveryEmail(user) : null;

    if (user && recoveryEmail && resetEmailHook) {
      const token = crypto.randomBytes(32).toString('base64url');
      const tokenHash = hashSecret(token);
      const rawTtl = parseInt(process.env.PASSWORD_RESET_TTL_MINUTES, 10);
      const ttlMinutes = Number.isFinite(rawTtl) && rawTtl > 0 ? Math.min(rawTtl, 60) : 30;
      const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);

      state = addResetToken(state, user.id, tokenHash, expiresAt);
      write(state);

      // Best-effort delivery. Never let a hook failure change the response, and never log the raw
      // error (it could carry the token, recipient, or provider detail) — only a sanitized label.
      try {
        resetEmailHook.request({ email: recoveryEmail, token });
      } catch (err) {
        console.error('[reset-request] resetEmailHook.request failed:', (err && (err.code || err.name)) || 'UNKNOWN_ERROR');
      }
    } else {
      // No deliverable target: still persist the pruned state so expired tokens are cleaned up.
      write(state);
    }

    return genericResponse;
  }

  function completePasswordReset(input) {
    const token = input?.token;
    const password = input?.password;
    const confirmPassword = input?.confirmPassword;

    if (!token || typeof token !== 'string') {
      return { status: 400, body: { error: 'Invalid or expired reset link.', code: 'INVALID_RESET' } };
    }

    let state = read();
    state = pruneResetTokens(state);

    const tokenHash = hashSecret(token);
    const match = state.resetTokens.find(t => timingSafeEqualText(t.tokenHash, tokenHash));

    if (!match) {
      return { status: 400, body: { error: 'Invalid or expired reset link.', code: 'INVALID_RESET' } };
    }

    const user = state.users.find(u => u.id === match.userId);
    if (!humanAuthEligible(user)) {
      return { status: 400, body: { error: 'Invalid or expired reset link.', code: 'INVALID_RESET' } };
    }

    if (password !== confirmPassword) {
      return { status: 400, body: { error: 'Password confirmation does not match.', code: 'PASSWORD_CONFIRMATION_MISMATCH' } };
    }

    if (!validatePassword(password)) {
      return { status: 400, body: { error: 'Password must be at least 12 characters.', code: 'WEAK_PASSWORD' } };
    }

    let nextState = setUserPassword(state, user.id, createPasswordRecord(password));
    nextState = revokeUserSessions(nextState, user.id);
    // Remove all reset tokens for this user (including the consumed one)
    nextState.resetTokens = nextState.resetTokens.filter(t => t.userId !== user.id);
    authorityWrite(nextState);

    return { status: 200, body: { success: true } };
  }

  function activateInvitedAccount(input) {
    const invitationId = input?.invitationId;
    const id = input?.id;
    const emailInput = input?.email;
    const role = input?.role;
    const password = input?.password;

    if (!['keeper', 'demo'].includes(role)) {
      throw new Error('Invalid role.');
    }
    const email = normalizeEmail(emailInput);
    if (!email) {
      throw new Error('A valid email address is required.');
    }
    if (!validatePassword(password)) {
      throw new Error('Password must be at least 12 characters.');
    }

    const state = read();

    // Fail closed: an invited (keeper/demo) account may only be created ALONGSIDE an existing
    // canonical Owner. Without this, a lost or restored local-auth.json could let an invited
    // non-Owner become the first user and permanently block Owner setup (configured() and setup()
    // key off users.length). No invited account should ever exist without an Owner above it.
    if (!state.users.some(user => normalizeRole(user.role) === ROLES.OWNER)) {
      throw new Error('An owner account must exist before activating an invited account.');
    }

    // Check if exact {invitationId, id} binding exists
    const existingBinding = state.users.find(u => u.invitationId === invitationId && u.id === id);
    if (existingBinding) {
      if (!humanAuthEligible(existingBinding)) throw new Error('Invited account is unavailable.');
      if (existingBinding.email !== email || existingBinding.role !== role) {
        throw new Error('Email or role mismatch for existing binding.');
      }
      // Return it WITHOUT changing password (idempotent)
      return {
        ...publicUser(existingBinding),
        invitationId: existingBinding.invitationId
      };
    }

    // Reject collision across FULL login namespace:
    // - invited email == existing user.email OR user.username
    // - duplicate user id or invitation id
    const emailCollision = state.users.some(u => normalizeEmail(u.email) === email || u.username === email);
    if (emailCollision) {
      throw new Error('Email is already in use.');
    }
    const idCollision = state.users.some(u => u.id === id);
    if (idCollision) {
      throw new Error('User ID is already in use.');
    }
    const invitationCollision = state.users.some(u => u.invitationId === invitationId);
    if (invitationCollision) {
      throw new Error('Invitation ID is already in use.');
    }

    // Atomically persist
    const user = {
      id,
      invitationId,
      username: email,
      email,
      role,
      createdAt: new Date().toISOString(),
      password: createPasswordRecord(password)
    };

    const nextState = normalizeState(state);
    nextState.users.push(user);
    authorityWrite(nextState);

    return {
      ...publicUser(user),
      invitationId: user.invitationId
    };
  }

  function findInvitedAccountBinding(invitationId) {
    const state = read();
    const user = state.users.find(u => u.invitationId === invitationId);
    if (!humanAuthEligible(user)) return null;
    return {
      ...publicUser(user),
      invitationId: user.invitationId
    };
  }

  function identifierExists(emailInput) {
    const email = normalizeEmail(emailInput);
    const username = normalizeUsername(emailInput);
    const state = read();
    // Namespace collisions include disabled, removed, and pending tombstones. Eligibility controls
    // authentication, not identifier reuse; a new invitation must never shadow an existing identity.
    return state.users.some(u => (() => {
      const uEmail = normalizeEmail(u.email);
      return (email && uEmail === email) || (email && u.username === email) || u.username === emailInput || (username && u.username === username);
    })());
  }
  function invitationIdentityEligible(emailInput) {
    const email = normalizeEmail(emailInput); const username = normalizeUsername(emailInput); const state = read();
    const user = state.users.find(item => (email && (normalizeEmail(item.email) === email || item.username === email)) ||
      (username && item.username === username));
    return !user || humanAuthEligible(user);
  }

  // Owner-only account disable/enable primitive. An Owner actor may disable a non-Owner
  // (keeper/demo) account: future logins are refused (login() rejects disabled accounts with the
  // SAME generic 401 as a bad password, so disabled accounts stay non-enumerating) AND every active
  // session that account holds is revoked so any current access is cut immediately. Passing
  // disabled:false re-enables (clears the flag) without touching sessions. Owner accounts can never
  // be disabled — a missing/blank legacy role normalizes to Owner (A2-07) — which prevents locking
  // out the owner tier. Idempotent: re-disabling an already-disabled account harmlessly re-revokes.
  // Returns a structured {status, body} result rather than throwing, matching login()/recover().
  function setAccountDisabled(input) {
    return enqueueAuthority(() => {
    const disabled = input?.disabled !== false; const state = read();
    if (!disabled) {
      return { status: 403, body: { error: 'Account access cannot be restored through this action.', code: 'ACCOUNT_REENABLE_DENIED' } };
    }
    const actor = state.users.find(u => u.id === input?.actorUserId);
    const actorSession = state.sessions.find(session => session.id === input?.sessionId &&
      session.userId === actor?.id && new Date(session.expiresAt).getTime() > Date.now());
    if (!actorSession || !isActiveOwner(actor)) {
      return { status: 403, body: { error: 'Only an owner can change account status.', code: 'FORBIDDEN' } };
    }
    const target = state.users.find(u => u.id === input?.targetUserId);
    if (!target) {
      return { status: 404, body: { error: 'Account not found.', code: 'ACCOUNT_NOT_FOUND' } };
    }
    if (disabled && normalizeRole(target.role) === ROLES.OWNER) {
      return { status: 400, body: { error: 'Owner accounts cannot be disabled.', code: 'CANNOT_DISABLE_OWNER' } };
    }
    let next = setUserDisabled(state, target.id, disabled);
    next = revokeUserSessions(next, target.id);
    authorityWrite(next);
    return { status: 200, body: { user: publicUser(target), disabled } };
    });
  }

  function reenableKeeper(input) {
    return enqueueAuthority(() => {
      const state = read();
      const actor = state.users.find(user => user.id === input?.actorUserId);
      const target = state.users.find(user => user.id === input?.targetUserId);
      const session = state.sessions.find(item => item.id === input?.sessionId && item.userId === actor?.id &&
        new Date(item.expiresAt).getTime() > Date.now());
      const denied = () => ({ status: 403, body: { error: 'Account access could not be restored.', code: 'ACCOUNT_REENABLE_DENIED' } });
      if (!session || !isActiveOwner(actor) || !target || normalizeRole(target.role) !== ROLES.KEEPER ||
          target.revocation_pending === true || target.disabled !== true ||
          state.authorityRevision !== input.authorityRevision || !reauthGrantStore?.consume(input.grant, {
            actorUserId: actor.id, sessionId: session.id, targetId: target.id, action: 'reenable_keeper',
            finalRole: 'keeper', authorityRevision: state.authorityRevision })) return denied();
      const next = normalizeState(state);
      next.users = next.users.map(user => user.id === target.id ? { ...user, removed: false, disabled: false } : user);
      const saved = authorityWrite(next);
      return { status: 200, body: { user: publicUser(saved.users.find(user => user.id === target.id)),
        disabled: false, authority_revision: saved.authorityRevision } };
    });
  }

  // Owner-facing account roster for the management UI. Returns every account as its public shape
  // plus the `disabled` flag so an Owner can see and toggle keeper/demo access. Owner-only exposure
  // is enforced by the route layer; this pure listing performs no authorization itself.
  function listAccounts() {
    const state = read();
    return state.users.map(user => ({ ...publicUser(user), display_label: user.displayLabel || null,
      disabled: isUserDisabled(user), removed: user.removed === true,
      revocation_pending: user.revocation_pending === true }));
  }

  function requestOwnerAuthority(input) {
    if (!ownerAuthority || typeof ownerAuthority.request !== 'function') return { status: 503, body: { error: 'Owner authority is unavailable.', code: 'OWNER_AUTHORITY_UNAVAILABLE' } };
    return authorityOwnership.run(() => ownerAuthority.request(input));
  }
  return { filePath, configured, setup, login, recover, logout, sessionFromRequest, setSessionCookie, startSessionForUser, requestPasswordReset, completePasswordReset, activateInvitedAccount, findInvitedAccountBinding, identifierExists, invitationIdentityEligible, setAccountDisabled, reenableKeeper, listAccounts, verifyCurrentPassword, isLiveActiveOwnerSession, promoteKeeper, requestOwnerAuthority, enqueueAuthority,
    close: authorityOwnership.close,
    retryOwnerAuthority: input => authorityOwnership.run(() => ownerAuthority?.retry(input)), statusOwnerAuthority: input => authorityOwnership.run(() => ownerAuthority?.status(input)),
    replayOwnerAuthority: id => authorityOwnership.run(() => ownerAuthority?.replay(id)), recoverOwnerAuthority: () => authorityOwnership.run(() => ownerAuthority?.recover()),
    ready: async () => { try { return await authorityOwnership.run(async () => { await reconcileContinuity(continuityOwners()); const result = ownerAuthority?.ready ? await ownerAuthority.ready() : ownerAuthority?.recover ? await ownerAuthority.recover() : []; await drainContinuityOutbox(); humanAuthReady = true; return result; }); }
      catch (_error) { humanAuthReady = false; return []; } }, humanAuthAvailable: () => humanAuthReady,
    getAuthorityRevision: () => read().authorityRevision };
}

module.exports = {
  LOCAL_AUTH_STATE_FILE,
  SESSION_COOKIE,
  SESSION_TTL_MS,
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
  createRateLimiter,
  createLocalAuthService
};
