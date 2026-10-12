'use strict';

const { createPasskeyRegistrationService, parseChallengeCookie, sanitizedErrorLabel } = require('../lib/services/passkey-registration');

const CHALLENGE_COOKIE = '__Secure-better-auth.better-auth-passkey=abc123; Path=/; HttpOnly; Secure; SameSite=None';

function makeBridge(overrides = {}) {
  return {
    mintContext: jest.fn(() => 'ctx-token'),
    recordCeremony: jest.fn(() => 'ceremony-handle'),
    consumeCeremony: jest.fn(() => ({ challengeCookieName: '__Secure-better-auth.better-auth-passkey', challengeCookieValue: 'abc123' })),
    ...overrides
  };
}

function makeService(overrides = {}) {
  const bridgeStore = overrides.bridgeStore || makeBridge();
  const authApi = overrides.authApi || {
    generateRegistrationOptions: jest.fn(async () => ({ options: { challenge: 'x' }, setCookie: CHALLENGE_COOKIE })),
    verifyRegistration: jest.fn(async () => ({ ok: true }))
  };
  const ensureBridgeUser = overrides.ensureBridgeUser || jest.fn(async () => 'ba-user-1');
  const logger = overrides.logger || { error: jest.fn() };
  const service = createPasskeyRegistrationService({
    authApi,
    bridgeStore,
    ensureBridgeUser,
    enabled: overrides.enabled !== undefined ? overrides.enabled : true,
    logger
  });
  return { service, bridgeStore, authApi, ensureBridgeUser, logger };
}

describe('parseChallengeCookie', () => {
  test('extracts the effective name and value from a Set-Cookie string', () => {
    expect(parseChallengeCookie(CHALLENGE_COOKIE)).toEqual({ name: '__Secure-better-auth.better-auth-passkey', value: 'abc123' });
  });
  test('accepts an unprefixed passkey cookie (http/localhost)', () => {
    expect(parseChallengeCookie('better-auth.better-auth-passkey=v9; Path=/')).toEqual({ name: 'better-auth.better-auth-passkey', value: 'v9' });
  });
  test.each([undefined, null, '', 42])('returns null for non-string/empty input (%p)', v => {
    expect(parseChallengeCookie(v)).toBeNull();
  });
  test('returns null when there is no name=value pair', () => {
    expect(parseChallengeCookie('novalue; Path=/')).toBeNull();
    expect(parseChallengeCookie('=leadingEq; Path=/')).toBeNull();
  });
  test('returns null when the value is empty', () => {
    expect(parseChallengeCookie('better-auth-passkey=; Path=/')).toBeNull();
  });
  test('returns null when the cookie name is not a passkey cookie', () => {
    expect(parseChallengeCookie('tt_session=abc; Path=/')).toBeNull();
  });
});

describe('sanitizedErrorLabel', () => {
  test('prefers code, then name, then UNKNOWN_ERROR', () => {
    expect(sanitizedErrorLabel(Object.assign(new Error('x'), { code: 'EIO' }))).toBe('EIO');
    expect(sanitizedErrorLabel(new Error('x'))).toBe('Error');
    expect(sanitizedErrorLabel({})).toBe('UNKNOWN_ERROR');
    expect(sanitizedErrorLabel(null)).toBe('UNKNOWN_ERROR');
  });
});

describe('passkey registration service', () => {
  describe('generateOptions', () => {
    test('happy path: provisions the bridge user, mints a context, records the ceremony, returns options + an opaque handle (no Set-Cookie)', async () => {
      const { service, bridgeStore, authApi, ensureBridgeUser } = makeService();
      const res = await service.generateOptions({ ownerId: 'owner-1', ownerName: 'admin@example.com' });
      expect(res.status).toBe(200);
      expect(res.body.options).toEqual({ challenge: 'x' });
      expect(res.body.ceremonyHandle).toBe('ceremony-handle');
      expect(res.setCookie).toBeUndefined(); // the HttpOnly challenge cookie is retained server-side
      expect(ensureBridgeUser).toHaveBeenCalledWith({ ownerId: 'owner-1', ownerName: 'admin@example.com' });
      expect(bridgeStore.mintContext).toHaveBeenCalledWith({ ownerId: 'owner-1', baUserId: 'ba-user-1', ownerName: 'admin@example.com' });
      expect(authApi.generateRegistrationOptions).toHaveBeenCalledWith({ context: 'ctx-token' });
      expect(bridgeStore.recordCeremony).toHaveBeenCalledWith({ ownerId: 'owner-1', challengeCookieName: '__Secure-better-auth.better-auth-passkey', challengeCookieValue: 'abc123' });
    });

    test('503 when registration is disabled', async () => {
      const { service, ensureBridgeUser } = makeService({ enabled: false });
      const res = await service.generateOptions({ ownerId: 'owner-1' });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('PASSKEY_REGISTRATION_UNAVAILABLE');
      expect(ensureBridgeUser).not.toHaveBeenCalled();
    });

    test('400 when there is no owner identity', async () => {
      const { service } = makeService();
      const res = await service.generateOptions({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('PASSKEY_OWNER_REQUIRED');
    });

    test('503 and sanitized log when bridge-user provisioning throws (coded error)', async () => {
      const ensureBridgeUser = jest.fn(async () => { throw Object.assign(new Error('boom'), { code: 'EIO' }); });
      const { service, logger, bridgeStore } = makeService({ ensureBridgeUser });
      const res = await service.generateOptions({ ownerId: 'owner-1' });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('PASSKEY_BRIDGE_USER_FAILED');
      expect(logger.error).toHaveBeenCalledWith('[passkey] bridge user provisioning failed:', 'EIO');
      expect(bridgeStore.mintContext).not.toHaveBeenCalled();
    });

    test('503 with UNKNOWN_ERROR when the provisioning failure has no code/name', async () => {
      const ensureBridgeUser = jest.fn(async () => { throw { weird: true }; });
      const { service, logger } = makeService({ ensureBridgeUser });
      const res = await service.generateOptions({ ownerId: 'owner-1' });
      expect(res.status).toBe(503);
      expect(logger.error).toHaveBeenCalledWith('[passkey] bridge user provisioning failed:', 'UNKNOWN_ERROR');
    });

    test('503 when Better Auth option generation throws', async () => {
      const authApi = {
        generateRegistrationOptions: jest.fn(async () => { throw new Error('nope'); }),
        verifyRegistration: jest.fn()
      };
      const { service, logger } = makeService({ authApi });
      const res = await service.generateOptions({ ownerId: 'owner-1' });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('PASSKEY_OPTIONS_FAILED');
      expect(logger.error).toHaveBeenCalledWith('[passkey] generate options failed:', 'Error');
    });

    test('503 when no challenge cookie is returned, and the ceremony is not recorded', async () => {
      const authApi = {
        generateRegistrationOptions: jest.fn(async () => ({ options: {}, setCookie: 'tt_session=x; Path=/' })),
        verifyRegistration: jest.fn()
      };
      const { service, bridgeStore, logger } = makeService({ authApi });
      const res = await service.generateOptions({ ownerId: 'owner-1' });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('PASSKEY_CHALLENGE_MISSING');
      expect(bridgeStore.recordCeremony).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith('[passkey] missing challenge cookie from registration options');
    });

    test('503 when Better Auth returns no result object at all', async () => {
      const authApi = {
        generateRegistrationOptions: jest.fn(async () => undefined),
        verifyRegistration: jest.fn()
      };
      const { service } = makeService({ authApi });
      const res = await service.generateOptions({ ownerId: 'owner-1' });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('PASSKEY_CHALLENGE_MISSING');
    });

    test('generateOptions with no argument object is handled (disabled short-circuit)', async () => {
      const { service } = makeService({ enabled: false });
      expect((await service.generateOptions()).status).toBe(503);
    });
  });

  describe('verify', () => {
    test('happy path: consumes the ceremony handle and reconstructs the challenge cookie server-side', async () => {
      const { service, bridgeStore, authApi } = makeService();
      const res = await service.verify({ ownerId: 'owner-1', ceremonyHandle: 'ceremony-handle', attestation: { id: 'cred' } });
      expect(res.status).toBe(201);
      expect(res.body).toEqual({ registered: true });
      expect(bridgeStore.consumeCeremony).toHaveBeenCalledWith({ ownerId: 'owner-1', handle: 'ceremony-handle' });
      expect(authApi.verifyRegistration).toHaveBeenCalledWith({
        cookieHeader: '__Secure-better-auth.better-auth-passkey=abc123',
        attestation: { id: 'cred' }
      });
    });

    test('503 when disabled', async () => {
      const { service } = makeService({ enabled: false });
      const res = await service.verify({ ownerId: 'owner-1', ceremonyHandle: 'h' });
      expect(res.status).toBe(503);
    });

    test('verify with no argument object is handled (disabled short-circuit)', async () => {
      const { service } = makeService({ enabled: false });
      expect((await service.verify()).status).toBe(503);
    });

    test('400 when there is no owner identity', async () => {
      const { service } = makeService();
      const res = await service.verify({ ceremonyHandle: 'h' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('PASSKEY_OWNER_REQUIRED');
    });

    test('403 when the ceremony handle is missing', async () => {
      const { service, bridgeStore } = makeService();
      const res = await service.verify({ ownerId: 'owner-1' });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PASSKEY_CEREMONY_INVALID');
      expect(bridgeStore.consumeCeremony).not.toHaveBeenCalled();
    });

    test('403 when the ceremony is invalid/expired or owned by another account', async () => {
      const bridgeStore = makeBridge({ consumeCeremony: jest.fn(() => null) });
      const { service, authApi } = makeService({ bridgeStore });
      const res = await service.verify({ ownerId: 'owner-1', ceremonyHandle: 'h', attestation: {} });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PASSKEY_CEREMONY_INVALID');
      expect(authApi.verifyRegistration).not.toHaveBeenCalled();
    });

    test('400 with sanitized log when Better Auth verification throws', async () => {
      const authApi = {
        generateRegistrationOptions: jest.fn(),
        verifyRegistration: jest.fn(async () => { throw Object.assign(new Error('bad'), { code: 'INVALID' }); })
      };
      const { service, logger } = makeService({ authApi });
      const res = await service.verify({ ownerId: 'owner-1', ceremonyHandle: 'h', attestation: {} });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('PASSKEY_VERIFICATION_FAILED');
      expect(logger.error).toHaveBeenCalledWith('[passkey] verify registration failed:', 'INVALID');
    });
  });

  test('defaults enabled to false and logger to console when not injected', async () => {
    const service = createPasskeyRegistrationService({
      authApi: {}, bridgeStore: makeBridge(), ensureBridgeUser: jest.fn()
    });
    const res = await service.generateOptions({ ownerId: 'owner-1' });
    expect(res.status).toBe(503);
  });

  test('constructed with no deps object is inert (disabled)', async () => {
    const service = createPasskeyRegistrationService();
    expect((await service.generateOptions({ ownerId: 'o' })).status).toBe(503);
    expect((await service.verify({ ownerId: 'o', ceremonyHandle: 'h' })).status).toBe(503);
  });
});
