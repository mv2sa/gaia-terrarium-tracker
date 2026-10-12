'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  emptyState,
  normalizeState,
  hashSecret,
  createLocalAuthService,
  pruneResetTokens,
  addResetToken
} = require('../lib/local-auth');

function trackTempDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function tempDir(prefix = 'local-auth-reset-') {
  return trackTempDir(path.join(os.tmpdir(), prefix + crypto.randomBytes(4).toString('hex')));
}

describe('Local Auth Password Reset', () => {
  let root;
  let setupTokenFile;
  let stateFile;
  let mockResetEmailHook;

  beforeEach(() => {
    root = tempDir();
    setupTokenFile = path.join(root, 'setup-token');
    stateFile = path.join(root, 'local-auth.json');
    fs.writeFileSync(setupTokenFile, 'initial-setup-token');
    mockResetEmailHook = {
      request: jest.fn()
    };
  });

  afterEach(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (_) {}
  });

  describe('pure helpers', () => {
    it('should prune expired reset tokens', () => {
      const now = new Date('2026-07-18T12:00:00.000Z');
      const state = {
        resetTokens: [
          { userId: 'u1', tokenHash: 'h1', expiresAt: '2026-07-18T11:59:59.000Z' }, // expired
          { userId: 'u2', tokenHash: 'h2', expiresAt: '2026-07-18T12:00:01.000Z' }  // not expired
        ]
      };
      const pruned = pruneResetTokens(state, now);
      expect(pruned.resetTokens).toEqual([
        { userId: 'u2', tokenHash: 'h2', expiresAt: '2026-07-18T12:00:01.000Z' }
      ]);
    });

    it('should add reset token', () => {
      const state = emptyState();
      const expiresAt = new Date('2026-07-18T12:30:00.000Z');
      const updated = addResetToken(state, 'u1', 'hash123', expiresAt);
      expect(updated.resetTokens).toEqual([
        { userId: 'u1', tokenHash: 'hash123', expiresAt: expiresAt.toISOString() }
      ]);
    });

  });

  describe('requestPasswordReset', () => {
    it('returns identical success response for non-existent user (non-enumerating)', () => {
      const service = createLocalAuthService({
        notesDir: root,
        setupTokenFile,
        stateFile,
        resetEmailHook: mockResetEmailHook
      });

      const res = service.requestPasswordReset({ identifier: 'nonexistent@example.com' });
      expect(res).toEqual({ status: 200, body: { requested: true } });
      expect(mockResetEmailHook.request).not.toHaveBeenCalled();
    });

    it('returns identical success response when user exists but has no recovery email', () => {
      const service = createLocalAuthService({
        notesDir: root,
        setupTokenFile,
        stateFile,
        resetEmailHook: mockResetEmailHook
      });

      // Setup a user with no email
      service.setup({
        setupToken: 'initial-setup-token',
        email: 'owner@example.com',
        username: 'owner',
        password: 'long-enough-password',
        confirmPassword: 'long-enough-password'
      });

      // Modify user in state to remove email
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      delete state.users[0].email;
      fs.writeFileSync(stateFile, JSON.stringify(state));

      const res = service.requestPasswordReset({ identifier: 'owner' });
      expect(res).toEqual({ status: 200, body: { requested: true } });
      expect(mockResetEmailHook.request).not.toHaveBeenCalled();
    });

    it('returns identical success response when user exists but resetEmailHook is missing', () => {
      const service = createLocalAuthService({
        notesDir: root,
        setupTokenFile,
        stateFile,
        resetEmailHook: null
      });

      service.setup({
        setupToken: 'initial-setup-token',
        email: 'owner@example.com',
        username: 'owner',
        password: 'long-enough-password',
        confirmPassword: 'long-enough-password'
      });

      const res = service.requestPasswordReset({ identifier: 'owner@example.com' });
      expect(res).toEqual({ status: 200, body: { requested: true } });
    });

    it('mints a token, stores its hash, and calls the hook when user exists with recovery email and hook is present', () => {
      const service = createLocalAuthService({
        notesDir: root,
        setupTokenFile,
        stateFile,
        resetEmailHook: mockResetEmailHook
      });

      service.setup({
        setupToken: 'initial-setup-token',
        email: 'owner@example.com',
        username: 'owner',
        password: 'long-enough-password',
        confirmPassword: 'long-enough-password'
      });

      const res = service.requestPasswordReset({ identifier: 'owner@example.com' });
      expect(res).toEqual({ status: 200, body: { requested: true } });
      expect(mockResetEmailHook.request).toHaveBeenCalledTimes(1);

      const callArg = mockResetEmailHook.request.mock.calls[0][0];
      expect(callArg.email).toBe('owner@example.com');
      expect(callArg.token).toBeDefined();
      expect(callArg.token.length).toBeGreaterThanOrEqual(32);

      // Verify token is stored hashed in state
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      expect(state.resetTokens).toHaveLength(1);
      expect(state.resetTokens[0].userId).toBe(state.users[0].id);
      expect(state.resetTokens[0].tokenHash).toBe(hashSecret(callArg.token));
      expect(new Date(state.resetTokens[0].expiresAt).getTime()).toBeGreaterThan(Date.now());
    });

    it('handles hook throwing gracefully without failing the request', () => {
      mockResetEmailHook.request.mockImplementation(() => {
        throw new Error('SMTP failed');
      });

      const service = createLocalAuthService({
        notesDir: root,
        setupTokenFile,
        stateFile,
        resetEmailHook: mockResetEmailHook
      });

      service.setup({
        setupToken: 'initial-setup-token',
        email: 'owner@example.com',
        username: 'owner',
        password: 'long-enough-password',
        confirmPassword: 'long-enough-password'
      });

      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      const res = service.requestPasswordReset({ identifier: 'owner@example.com' });
      expect(res).toEqual({ status: 200, body: { requested: true } });
      expect(consoleErrorSpy).toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });

    it('logs a sanitized UNKNOWN_ERROR when the hook throws a value with no code or name', () => {
      mockResetEmailHook.request.mockImplementation(() => { throw null; });
      const service = createLocalAuthService({ notesDir: root, setupTokenFile, stateFile, resetEmailHook: mockResetEmailHook });
      service.setup({ setupToken: 'initial-setup-token', email: 'owner@example.com', username: 'owner', password: 'long-enough-password', confirmPassword: 'long-enough-password' });
      const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const res = service.requestPasswordReset({ identifier: 'owner@example.com' }, { ip: '3.3.3.3' });
      expect(res).toEqual({ status: 200, body: { requested: true } });
      expect(spy).toHaveBeenCalledWith('[reset-request] resetEmailHook.request failed:', 'UNKNOWN_ERROR');
      spy.mockRestore();
    });

    it('short-circuits on the per-identifier limiter (distinct IPs) and still returns the generic response', () => {
      const service = createLocalAuthService({ notesDir: root, setupTokenFile, stateFile, resetEmailHook: mockResetEmailHook });
      service.setup({ setupToken: 'initial-setup-token', email: 'owner@example.com', username: 'owner', password: 'long-enough-password', confirmPassword: 'long-enough-password' });
      // Distinct IPs so the per-IP limiter never trips; the per-identifier limiter (max 5) trips on the 6th.
      for (let i = 0; i < 5; i++) {
        expect(service.requestPasswordReset({ identifier: 'owner@example.com' }, { ip: '10.0.0.' + i })).toEqual({ status: 200, body: { requested: true } });
      }
      const sends = mockResetEmailHook.request.mock.calls.length;
      const limited = service.requestPasswordReset({ identifier: 'owner@example.com' }, { ip: '10.0.0.99' });
      expect(limited).toEqual({ status: 200, body: { requested: true } });
      // The identifier-limited request did not send another email.
      expect(mockResetEmailHook.request.mock.calls.length).toBe(sends);
    });

    it('honors and caps a configured reset-token TTL', () => {
      const prev = process.env.PASSWORD_RESET_TTL_MINUTES;
      try {
        const service = createLocalAuthService({ notesDir: root, setupTokenFile, stateFile, resetEmailHook: mockResetEmailHook });
        service.setup({ setupToken: 'initial-setup-token', email: 'owner@example.com', username: 'owner', password: 'long-enough-password', confirmPassword: 'long-enough-password' });

        process.env.PASSWORD_RESET_TTL_MINUTES = '10';
        service.requestPasswordReset({ identifier: 'owner@example.com' }, { ip: '1.1.1.1' });
        let state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        let ttlMs = new Date(state.resetTokens.at(-1).expiresAt).getTime() - Date.now();
        expect(ttlMs).toBeLessThanOrEqual(10 * 60 * 1000 + 5000);
        expect(ttlMs).toBeGreaterThan(8 * 60 * 1000);

        // Values above the 60-minute cap are clamped.
        process.env.PASSWORD_RESET_TTL_MINUTES = '600';
        service.requestPasswordReset({ identifier: 'owner@example.com' }, { ip: '2.2.2.2' });
        state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        ttlMs = new Date(state.resetTokens.at(-1).expiresAt).getTime() - Date.now();
        expect(ttlMs).toBeLessThanOrEqual(60 * 60 * 1000 + 5000);
        expect(ttlMs).toBeGreaterThan(58 * 60 * 1000);
      } finally {
        if (prev === undefined) delete process.env.PASSWORD_RESET_TTL_MINUTES;
        else process.env.PASSWORD_RESET_TTL_MINUTES = prev;
      }
    });

    it('rate limits reset requests but still returns identical success response', () => {
      const service = createLocalAuthService({
        notesDir: root,
        setupTokenFile,
        stateFile,
        resetEmailHook: mockResetEmailHook
      });

      service.setup({
        setupToken: 'initial-setup-token',
        email: 'owner@example.com',
        username: 'owner',
        password: 'long-enough-password',
        confirmPassword: 'long-enough-password'
      });

      // Trigger rate limit (maxAttempts is 5 for identifier)
      for (let i = 0; i < 5; i++) {
        service.requestPasswordReset({ identifier: 'owner@example.com' });
      }
      mockResetEmailHook.request.mockClear();

      const res = service.requestPasswordReset({ identifier: 'owner@example.com' });
      expect(res).toEqual({ status: 200, body: { requested: true } });
      expect(mockResetEmailHook.request).not.toHaveBeenCalled();
    });
  });

  describe('completePasswordReset', () => {
    it('returns generic error if token is missing or not a string', () => {
      const service = createLocalAuthService({
        notesDir: root,
        setupTokenFile,
        stateFile,
        resetEmailHook: mockResetEmailHook
      });

      expect(service.completePasswordReset({})).toEqual({
        status: 400,
        body: { error: 'Invalid or expired reset link.', code: 'INVALID_RESET' }
      });

      expect(service.completePasswordReset({ token: 123 })).toEqual({
        status: 400,
        body: { error: 'Invalid or expired reset link.', code: 'INVALID_RESET' }
      });
    });

    it('returns generic error if token is not found or expired', () => {
      const service = createLocalAuthService({
        notesDir: root,
        setupTokenFile,
        stateFile,
        resetEmailHook: mockResetEmailHook
      });

      expect(service.completePasswordReset({ token: 'nonexistent-token' })).toEqual({
        status: 400,
        body: { error: 'Invalid or expired reset link.', code: 'INVALID_RESET' }
      });
    });

    it('returns generic error if token is valid but user no longer exists', () => {
      const service = createLocalAuthService({
        notesDir: root,
        setupTokenFile,
        stateFile,
        resetEmailHook: mockResetEmailHook
      });

      service.setup({
        setupToken: 'initial-setup-token',
        email: 'owner@example.com',
        username: 'owner',
        password: 'long-enough-password',
        confirmPassword: 'long-enough-password'
      });

      service.requestPasswordReset({ identifier: 'owner@example.com' });
      const callArg = mockResetEmailHook.request.mock.calls[0][0];
      const token = callArg.token;

      // Delete user from state
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      state.users = [];
      fs.writeFileSync(stateFile, JSON.stringify(state));

      expect(service.completePasswordReset({ token })).toEqual({
        status: 400,
        body: { error: 'Invalid or expired reset link.', code: 'INVALID_RESET' }
      });
    });

    it('returns error if passwords do not match', () => {
      const service = createLocalAuthService({
        notesDir: root,
        setupTokenFile,
        stateFile,
        resetEmailHook: mockResetEmailHook
      });

      service.setup({
        setupToken: 'initial-setup-token',
        email: 'owner@example.com',
        username: 'owner',
        password: 'long-enough-password',
        confirmPassword: 'long-enough-password'
      });

      service.requestPasswordReset({ identifier: 'owner@example.com' });
      const callArg = mockResetEmailHook.request.mock.calls[0][0];
      const token = callArg.token;

      const res = service.completePasswordReset({
        token,
        password: 'new-password-123',
        confirmPassword: 'different-password'
      });

      expect(res).toEqual({
        status: 400,
        body: { error: 'Password confirmation does not match.', code: 'PASSWORD_CONFIRMATION_MISMATCH' }
      });
    });

    it('returns error if password is too weak', () => {
      const service = createLocalAuthService({
        notesDir: root,
        setupTokenFile,
        stateFile,
        resetEmailHook: mockResetEmailHook
      });

      service.setup({
        setupToken: 'initial-setup-token',
        email: 'owner@example.com',
        username: 'owner',
        password: 'long-enough-password',
        confirmPassword: 'long-enough-password'
      });

      service.requestPasswordReset({ identifier: 'owner@example.com' });
      const callArg = mockResetEmailHook.request.mock.calls[0][0];
      const token = callArg.token;

      const res = service.completePasswordReset({
        token,
        password: 'short',
        confirmPassword: 'short'
      });

      expect(res).toEqual({
        status: 400,
        body: { error: 'Password must be at least 12 characters.', code: 'WEAK_PASSWORD' }
      });
    });

    it('successfully resets password, revokes all sessions, and consumes the token', () => {
      const service = createLocalAuthService({
        notesDir: root,
        setupTokenFile,
        stateFile,
        resetEmailHook: mockResetEmailHook
      });

      service.setup({
        setupToken: 'initial-setup-token',
        email: 'owner@example.com',
        username: 'owner',
        password: 'long-enough-password',
        confirmPassword: 'long-enough-password'
      });

      // Create a session for the user
      const loginRes = service.login({
        email: 'owner@example.com',
        password: 'long-enough-password'
      });
      expect(loginRes.status).toBe(200);

      // Verify session exists
      let state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      expect(state.sessions).toHaveLength(2); // setup session + login session

      service.requestPasswordReset({ identifier: 'owner@example.com' });
      const callArg = mockResetEmailHook.request.mock.calls[0][0];
      const token = callArg.token;

      const res = service.completePasswordReset({
        token,
        password: 'new-password-123',
        confirmPassword: 'new-password-123'
      });

      expect(res).toEqual({ status: 200, body: { success: true } });

      // Verify password changed, sessions revoked, and token consumed
      state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      expect(state.sessions).toHaveLength(0);
      expect(state.resetTokens).toHaveLength(0);

      // Verify login with old password fails
      const loginOld = service.login({
        email: 'owner@example.com',
        password: 'long-enough-password'
      });
      expect(loginOld.status).toBe(401);

      // Verify login with new password succeeds
      const loginNew = service.login({
        email: 'owner@example.com',
        password: 'new-password-123'
      });
      expect(loginNew.status).toBe(200);
    });
  });

  // Locks in the deliberate scope decision: password reset is available to invited keeper/demo
  // accounts, NOT restricted to owners. (Contrast recover(), which is owner-only.) These tests
  // pin the current ALLOW behavior so it cannot silently regress into an owner-only reset.
  describe('keeper/demo reset scope (reset is not owner-restricted)', () => {
    function seedOwnerAndInvited(service, role, email, id, invitationId) {
      service.setup({
        setupToken: 'initial-setup-token',
        email: 'owner@example.com',
        username: 'owner',
        password: 'long-enough-password',
        confirmPassword: 'long-enough-password'
      });
      return service.activateInvitedAccount({ invitationId, id, email, role, password: 'invited-password-123' });
    }

    it('lets an invited keeper request a reset email, just like an owner', () => {
      const service = createLocalAuthService({ notesDir: root, setupTokenFile, stateFile, resetEmailHook: mockResetEmailHook });
      seedOwnerAndInvited(service, 'keeper', 'keeper@example.com', 'keeper-1', 'inv-keeper-1');

      const res = service.requestPasswordReset({ identifier: 'keeper@example.com' }, { ip: '9.9.9.1' });
      expect(res).toEqual({ status: 200, body: { requested: true } });
      expect(mockResetEmailHook.request).toHaveBeenCalledTimes(1);
      expect(mockResetEmailHook.request.mock.calls[0][0].email).toBe('keeper@example.com');
    });

    it('lets an invited keeper complete a reset: password changes and its sessions are revoked', () => {
      const service = createLocalAuthService({ notesDir: root, setupTokenFile, stateFile, resetEmailHook: mockResetEmailHook });
      seedOwnerAndInvited(service, 'keeper', 'keeper@example.com', 'keeper-1', 'inv-keeper-1');
      expect(service.login({ email: 'keeper@example.com', password: 'invited-password-123' }).status).toBe(200);

      service.requestPasswordReset({ identifier: 'keeper@example.com' }, { ip: '9.9.9.2' });
      const token = mockResetEmailHook.request.mock.calls.at(-1)[0].token;

      const res = service.completePasswordReset({ token, password: 'keeper-new-password-1', confirmPassword: 'keeper-new-password-1' });
      expect(res).toEqual({ status: 200, body: { success: true } });

      expect(service.login({ email: 'keeper@example.com', password: 'invited-password-123' }).status).toBe(401);
      expect(service.login({ email: 'keeper@example.com', password: 'keeper-new-password-1' }).status).toBe(200);
    });

    it('applies the same reset scope to an invited demo account', () => {
      const service = createLocalAuthService({ notesDir: root, setupTokenFile, stateFile, resetEmailHook: mockResetEmailHook });
      seedOwnerAndInvited(service, 'demo', 'demo@example.com', 'demo-1', 'inv-demo-1');

      const res = service.requestPasswordReset({ identifier: 'demo@example.com' }, { ip: '9.9.9.3' });
      expect(res).toEqual({ status: 200, body: { requested: true } });
      expect(mockResetEmailHook.request).toHaveBeenCalledTimes(1);
      expect(mockResetEmailHook.request.mock.calls[0][0].email).toBe('demo@example.com');
    });
  });
});
