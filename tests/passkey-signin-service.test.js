'use strict';

const { createPasskeySigninService } = require('../lib/services/passkey-signin');

const CHALLENGE_COOKIE = '__Secure-better-auth.better-auth-passkey=abc123_signin; Path=/; HttpOnly; Secure; SameSite=None';
const ORIGIN = 'http://localhost:3000';
const RESPONSE = { id: 'cred-abc' };

function makeBridge(overrides = {}) {
  return {
    reserveSigninCeremony: jest.fn(() => 'ceremony-handle'),
    finalizeSigninCeremony: jest.fn(() => true),
    failSigninCeremony: jest.fn(() => true),
    consumeSigninCeremony: jest.fn(() => ({ challengeCookieName: '__Secure-better-auth.better-auth-passkey', challengeCookieValue: 'abc123_signin' })),
    ...overrides
  };
}

function makeService(overrides = {}) {
  const bridgeStore = overrides.bridgeStore || makeBridge();
  const authApi = overrides.authApi || {
    generateAuthenticationOptions: jest.fn(async () => ({ options: { challenge: 'y' }, setCookie: CHALLENGE_COOKIE })),
    pruneExpiredVerifications: jest.fn(async () => {}),
    verifyAuthentication: jest.fn(async () => ({
      session: { token: 'ba-session-token', userId: 'localauth:owner-1' },
      user: { id: 'localauth:owner-1' }
    })),
    revokeSession: jest.fn(async () => {})
  };
  const localAuthService = overrides.localAuthService || {
    startSessionForUser: jest.fn(() => ({ status: 200, token: 'local-token', body: { user: { id: 'owner-1' } } }))
  };
  const getLocalAuthService = overrides.getLocalAuthService || (() => localAuthService);
  const auditRecorder = Object.prototype.hasOwnProperty.call(overrides, 'auditRecorder') ? overrides.auditRecorder : jest.fn();
  const logger = overrides.logger || { error: jest.fn() };
  const service = createPasskeySigninService({
    authApi,
    bridgeStore,
    getLocalAuthService,
    auditRecorder,
    enabled: overrides.enabled !== undefined ? overrides.enabled : true,
    logger
  });
  return { service, bridgeStore, authApi, localAuthService, auditRecorder, logger };
}

describe('passkey sign-in service', () => {
  const expectedAuthFailedBody = { error: 'Authentication failed.', code: 'PASSKEY_AUTH_FAILED' };
  const expectedUnavailableBody = { error: 'Passkey sign-in is unavailable.', code: 'PASSKEY_SIGNIN_UNAVAILABLE' };
  const failureAudit = { event: 'local_auth_passkey_signin', outcome: 'failure', actorUserId: undefined };

  describe('generateOptions', () => {
    test('failed human-auth readiness returns 503 before reserving a ceremony', async () => {
      const bridgeStore = makeBridge();
      const { service } = makeService({ bridgeStore, localAuthService: { humanAuthAvailable: () => false } });
      expect(await service.generateOptions({ origin: ORIGIN })).toMatchObject({ status: 503, body: { code: 'AUTH_RECOVERY_REQUIRED' } });
      expect(bridgeStore.reserveSigninCeremony).not.toHaveBeenCalled();
      expect(await service.verify({ origin: ORIGIN, ceremonyHandle: 'h', response: RESPONSE })).toMatchObject({ status: 503 });
      expect(bridgeStore.consumeSigninCeremony).not.toHaveBeenCalled();
    });
    test('happy path: reserves a slot, generates, finalizes, returns the ceremony handle', async () => {
      const { service, bridgeStore, authApi } = makeService();
      const res = await service.generateOptions({ origin: ORIGIN });
      expect(res.status).toBe(200);
      expect(res.body.options).toEqual({ challenge: 'y' });
      expect(res.body.ceremonyHandle).toBe('ceremony-handle');
      expect(bridgeStore.reserveSigninCeremony).toHaveBeenCalledWith({ origin: ORIGIN });
      expect(authApi.pruneExpiredVerifications).toHaveBeenCalled();
      expect(authApi.generateAuthenticationOptions).toHaveBeenCalled();
      expect(bridgeStore.finalizeSigninCeremony).toHaveBeenCalledWith({
        handle: 'ceremony-handle',
        challengeCookieName: '__Secure-better-auth.better-auth-passkey',
        challengeCookieValue: 'abc123_signin'
      });
    });

    test('503 when the ceremony store is at capacity (reservation refused, no Better Auth row created)', async () => {
      const bridgeStore = makeBridge({ reserveSigninCeremony: jest.fn(() => null) });
      const { service, authApi, logger } = makeService({ bridgeStore });
      const res = await service.generateOptions({ origin: ORIGIN });
      expect(res.status).toBe(503);
      expect(res.body).toEqual(expectedUnavailableBody);
      expect(authApi.pruneExpiredVerifications).not.toHaveBeenCalled();
      expect(authApi.generateAuthenticationOptions).not.toHaveBeenCalled();
      expect(bridgeStore.failSigninCeremony).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith('[passkey] signin ceremony capacity exhausted');
    });

    test('503 when reserveSigninCeremony throws', async () => {
      const bridgeStore = makeBridge({ reserveSigninCeremony: jest.fn(() => { throw new Error('reserve error'); }) });
      const { service, authApi, logger } = makeService({ bridgeStore });
      const res = await service.generateOptions({ origin: ORIGIN });
      expect(res.status).toBe(503);
      expect(res.body).toEqual(expectedUnavailableBody);
      expect(authApi.generateAuthenticationOptions).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith('[passkey] reserve signin ceremony failed:', 'Error');
    });

    test('503 when disabled', async () => {
      const { service, authApi } = makeService({ enabled: false });
      const res = await service.generateOptions({ origin: ORIGIN });
      expect(res.status).toBe(503);
      expect(res.body).toEqual(expectedUnavailableBody);
      expect(authApi.generateAuthenticationOptions).not.toHaveBeenCalled();
    });

    test('503 when origin is missing', async () => {
      const { service, authApi } = makeService();
      const res = await service.generateOptions({});
      expect(res.status).toBe(503);
      expect(res.body).toEqual(expectedUnavailableBody);
      expect(authApi.generateAuthenticationOptions).not.toHaveBeenCalled();
    });

    test('503 when prune/generate throws (reservation released to cooldown)', async () => {
      const authApi = {
        pruneExpiredVerifications: jest.fn(async () => {}),
        generateAuthenticationOptions: jest.fn(async () => { throw new Error('api error'); })
      };
      const { service, bridgeStore, logger } = makeService({ authApi });
      const res = await service.generateOptions({ origin: ORIGIN });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('PASSKEY_OPTIONS_FAILED');
      expect(bridgeStore.failSigninCeremony).toHaveBeenCalledWith({ handle: 'ceremony-handle' });
      expect(logger.error).toHaveBeenCalledWith('[passkey] generate options failed:', 'Error');
    });

    test('503 when pruneExpiredVerifications throws (fail closed)', async () => {
      const authApi = {
        pruneExpiredVerifications: jest.fn(async () => { throw new Error('prune error'); }),
        generateAuthenticationOptions: jest.fn(async () => ({ options: {}, setCookie: CHALLENGE_COOKIE }))
      };
      const { service } = makeService({ authApi });
      const res = await service.generateOptions({ origin: ORIGIN });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('PASSKEY_OPTIONS_FAILED');
      expect(authApi.generateAuthenticationOptions).not.toHaveBeenCalled();
    });

    test('503 when challenge cookie is missing (reservation released to cooldown)', async () => {
      const authApi = {
        pruneExpiredVerifications: jest.fn(async () => {}),
        generateAuthenticationOptions: jest.fn(async () => ({ options: {}, setCookie: 'other_cookie=1' }))
      };
      const { service, bridgeStore, logger } = makeService({ authApi });
      const res = await service.generateOptions({ origin: ORIGIN });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('PASSKEY_CHALLENGE_MISSING');
      expect(bridgeStore.failSigninCeremony).toHaveBeenCalledWith({ handle: 'ceremony-handle' });
      expect(logger.error).toHaveBeenCalledWith('[passkey] missing challenge cookie from authentication options');
    });

    test('503 when finalizeSigninCeremony fails (reservation released to cooldown)', async () => {
      const bridgeStore = makeBridge({ finalizeSigninCeremony: jest.fn(() => false) });
      const { service, logger } = makeService({ bridgeStore });
      const res = await service.generateOptions({ origin: ORIGIN });
      expect(res.status).toBe(503);
      expect(res.body).toEqual(expectedUnavailableBody);
      expect(bridgeStore.failSigninCeremony).toHaveBeenCalledWith({ handle: 'ceremony-handle' });
      expect(logger.error).toHaveBeenCalledWith('[passkey] finalize signin ceremony failed');
    });
  });

  describe('verify', () => {
    test('happy path: revokes BA session first, validates binding, mints local session, audits success, passes exact origin', async () => {
      const callOrder = [];
      const authApi = {
        generateAuthenticationOptions: jest.fn(),
        verifyAuthentication: jest.fn(async (args) => {
          callOrder.push('verifyAuthentication');
          expect(args).toEqual({
            cookieHeader: '__Secure-better-auth.better-auth-passkey=abc123_signin',
            response: RESPONSE,
            expectedOrigin: ORIGIN
          });
          return {
            session: { token: 'ba-session-token', userId: 'localauth:owner-1' },
            user: { id: 'localauth:owner-1' }
          };
        }),
        revokeSession: jest.fn(async (token) => { callOrder.push(`revokeSession:${token}`); })
      };
      const localAuthService = {
        startSessionForUser: jest.fn((userId) => {
          callOrder.push(`startSession:${userId}`);
          return { status: 200, token: 'local-token', body: { user: { id: userId } } };
        })
      };

      const { service, bridgeStore, auditRecorder } = makeService({ authApi, localAuthService });
      const res = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: RESPONSE });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ authenticated: true });
      expect(res.sessionToken).toBe('local-token');
      expect(bridgeStore.consumeSigninCeremony).toHaveBeenCalledWith({ handle: 'ceremony-handle', origin: ORIGIN });
      expect(callOrder).toEqual(['verifyAuthentication', 'revokeSession:ba-session-token', 'startSession:owner-1']);
      expect(auditRecorder).toHaveBeenCalledWith({ event: 'local_auth_passkey_signin', outcome: 'success', actorUserId: 'owner-1' });
    });

    test('503 when disabled', async () => {
      const { service } = makeService({ enabled: false });
      const res = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: RESPONSE });
      expect(res.status).toBe(503);
    });

    test('401 (non-enumerating) when credential id is missing', async () => {
      const { service, bridgeStore, authApi, auditRecorder } = makeService();
      const res = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: {} });
      expect(res).toEqual({ status: 401, body: expectedAuthFailedBody });
      expect(bridgeStore.consumeSigninCeremony).not.toHaveBeenCalled();
      expect(authApi.verifyAuthentication).not.toHaveBeenCalled();
      expect(auditRecorder).toHaveBeenCalledWith(failureAudit);
    });

    test('401 when credential id exceeds the length bound', async () => {
      const { service, bridgeStore, auditRecorder } = makeService();
      const res = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: { id: 'x'.repeat(513) } });
      expect(res.status).toBe(401);
      expect(bridgeStore.consumeSigninCeremony).not.toHaveBeenCalled();
      expect(auditRecorder).toHaveBeenCalledWith(failureAudit);
    });

    test('401 when ceremony is invalid/expired/origin-mismatch', async () => {
      const bridgeStore = makeBridge({ consumeSigninCeremony: jest.fn(() => null) });
      const { service, authApi, auditRecorder } = makeService({ bridgeStore });
      const res = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: RESPONSE });
      expect(res.status).toBe(401);
      expect(res.body).toEqual(expectedAuthFailedBody);
      expect(authApi.verifyAuthentication).not.toHaveBeenCalled();
      expect(auditRecorder).toHaveBeenCalledWith(failureAudit);
    });

    test('401 when verifyAuthentication throws', async () => {
      const authApi = {
        verifyAuthentication: jest.fn(async () => { throw new Error('verify error'); }),
        revokeSession: jest.fn()
      };
      const { service, auditRecorder, logger } = makeService({ authApi });
      const res = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: RESPONSE });
      expect(res.status).toBe(401);
      expect(res.body).toEqual(expectedAuthFailedBody);
      expect(authApi.revokeSession).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith('[passkey] signin verify failed:', 'Error');
      expect(auditRecorder).toHaveBeenCalledWith(failureAudit);
    });

    test('401 (fail closed) when no revocable BA session token is returned', async () => {
      const authApi = {
        verifyAuthentication: jest.fn(async () => ({ session: { userId: 'localauth:owner-1' }, user: { id: 'localauth:owner-1' } })),
        revokeSession: jest.fn()
      };
      const { service, localAuthService, auditRecorder, logger } = makeService({ authApi });
      const res = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: RESPONSE });
      expect(res.status).toBe(401);
      expect(authApi.revokeSession).not.toHaveBeenCalled();
      expect(localAuthService.startSessionForUser).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith('[passkey] signin verify returned no revocable session token');
      expect(auditRecorder).toHaveBeenCalledWith(failureAudit);
    });

    test('401 when revokeSession throws (fail closed, no local session)', async () => {
      const authApi = {
        verifyAuthentication: jest.fn(async () => ({ session: { token: 'ba-session-token', userId: 'localauth:owner-1' }, user: { id: 'localauth:owner-1' } })),
        revokeSession: jest.fn(async () => { throw new Error('revoke error'); })
      };
      const { service, localAuthService, auditRecorder, logger } = makeService({ authApi });
      const res = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: RESPONSE });
      expect(res.status).toBe(401);
      expect(res.body).toEqual(expectedAuthFailedBody);
      expect(logger.error).toHaveBeenCalledWith('[passkey] signin BA session revoke failed:', 'Error');
      expect(localAuthService.startSessionForUser).not.toHaveBeenCalled();
      expect(auditRecorder).toHaveBeenCalledWith(failureAudit);
    });

    test('401 when the revoked session did not belong to the returned user (BA still revoked)', async () => {
      const authApi = {
        verifyAuthentication: jest.fn(async () => ({ session: { token: 'ba-session-token', userId: 'localauth:other' }, user: { id: 'localauth:owner-1' } })),
        revokeSession: jest.fn(async () => {})
      };
      const { service, localAuthService, auditRecorder } = makeService({ authApi });
      const res = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: RESPONSE });
      expect(res.status).toBe(401);
      expect(authApi.revokeSession).toHaveBeenCalledWith('ba-session-token');
      expect(localAuthService.startSessionForUser).not.toHaveBeenCalled();
      expect(auditRecorder).toHaveBeenCalledWith(failureAudit);
    });

    test('401 when baUserId is not a bridge user (missing prefix); BA session still revoked', async () => {
      const authApi = {
        verifyAuthentication: jest.fn(async () => ({ session: { token: 'ba-session-token', userId: 'other:owner-1' }, user: { id: 'other:owner-1' } })),
        revokeSession: jest.fn()
      };
      const { service, localAuthService, auditRecorder } = makeService({ authApi });
      const res = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: RESPONSE });
      expect(res.status).toBe(401);
      expect(authApi.revokeSession).toHaveBeenCalledWith('ba-session-token');
      expect(localAuthService.startSessionForUser).not.toHaveBeenCalled();
      expect(auditRecorder).toHaveBeenCalledWith(failureAudit);
    });

    test('401 when startSessionForUser returns non-200', async () => {
      const localAuthService = {
        startSessionForUser: jest.fn(() => ({ status: 401, body: { error: 'failed' } }))
      };
      const { service, auditRecorder } = makeService({ localAuthService });
      const res = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: RESPONSE });
      expect(res.status).toBe(401);
      expect(res.body).toEqual(expectedAuthFailedBody);
      expect(auditRecorder).toHaveBeenCalledWith({ event: 'local_auth_passkey_signin', outcome: 'failure', actorUserId: 'owner-1' });
    });

    test('401 when startSessionForUser throws (audited failure)', async () => {
      const localAuthService = {
        startSessionForUser: jest.fn(() => { throw new Error('mint error'); })
      };
      const { service, auditRecorder, logger } = makeService({ localAuthService });
      const res = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: RESPONSE });
      expect(res.status).toBe(401);
      expect(res.body).toEqual(expectedAuthFailedBody);
      expect(logger.error).toHaveBeenCalledWith('[passkey] signin local session mint failed:', 'Error');
      expect(auditRecorder).toHaveBeenCalledWith({ event: 'local_auth_passkey_signin', outcome: 'failure', actorUserId: 'owner-1' });
    });

    test('audit recorder throwing does not break verify', async () => {
      const auditRecorder = jest.fn(() => { throw new Error('audit error'); });
      const { service, logger } = makeService({ auditRecorder });
      const res = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: RESPONSE });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ authenticated: true });
      expect(logger.error).toHaveBeenCalledWith('[passkey] signin audit failed:', 'Error');
    });

    test('audit recorder omits actorUserId if it is invalid format', async () => {
      const authApi = {
        verifyAuthentication: jest.fn(async () => ({ session: { token: 'ba-session-token', userId: 'localauth:invalid@user' }, user: { id: 'localauth:invalid@user' } })),
        revokeSession: jest.fn()
      };
      const localAuthService = {
        startSessionForUser: jest.fn(() => ({ status: 200, token: 'local-token', body: { user: {} } }))
      };
      const { service, auditRecorder } = makeService({ authApi, localAuthService });
      await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: RESPONSE });
      expect(auditRecorder).toHaveBeenCalledWith({ event: 'local_auth_passkey_signin', outcome: 'success', actorUserId: undefined });
    });

    test('serializes concurrent verify calls so counter read/verify/update cannot race', async () => {
      let activeInVerify = 0;
      let maxConcurrent = 0;
      const gates = [];
      const authApi = {
        verifyAuthentication: jest.fn(() => {
          activeInVerify += 1;
          maxConcurrent = Math.max(maxConcurrent, activeInVerify);
          return new Promise(resolve => {
            gates.push(() => {
              activeInVerify -= 1;
              resolve({ session: { token: 'ba-session-token', userId: 'localauth:owner-1' }, user: { id: 'localauth:owner-1' } });
            });
          });
        }),
        revokeSession: jest.fn(async () => {})
      };
      const { service } = makeService({ authApi });

      const p1 = service.verify({ origin: ORIGIN, ceremonyHandle: 'h1', response: { id: 'cred-a' } });
      const p2 = service.verify({ origin: ORIGIN, ceremonyHandle: 'h2', response: { id: 'cred-b' } });

      // Only the first should be inside verifyAuthentication; the second is queued behind it.
      await Promise.resolve();
      await Promise.resolve();
      expect(activeInVerify).toBe(1);

      gates[0]();
      await new Promise(r => setImmediate(r));
      expect(gates.length).toBe(2);
      gates[1]();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(maxConcurrent).toBe(1);
    });

    test('tolerates missing arguments and default parameters', async () => {
      const defaultService = createPasskeySigninService();
      const res1 = await defaultService.generateOptions();
      expect(res1.status).toBe(503);
      const res2 = await defaultService.verify();
      expect(res2.status).toBe(503);

      const { service } = makeService({ auditRecorder: null });
      const res3 = await service.verify({ origin: ORIGIN, ceremonyHandle: 'ceremony-handle', response: RESPONSE });
      expect(res3.status).toBe(200);

      const { service: service2 } = makeService();
      const res4 = await service2.verify({ origin: ORIGIN, response: RESPONSE });
      expect(res4.status).toBe(401);

      const res5 = await service2.verify({ ceremonyHandle: 'ceremony-handle', response: RESPONSE });
      expect(res5.status).toBe(401);
    });
  });
});
