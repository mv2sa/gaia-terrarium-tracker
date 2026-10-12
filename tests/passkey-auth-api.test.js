'use strict';

const { createPasskeyAuthApi, firstSetCookie } = require('../lib/auth-v2/passkey-auth-api');

function fakeAuth(overrides = {}) {
  return {
    $context: Promise.resolve({}),
    ensurePasskeyBridgeUser: overrides.ensurePasskeyBridgeUser || jest.fn(() => 'localauth:owner-1'),
    api: {
      generatePasskeyRegistrationOptions: overrides.generate || jest.fn(async () => ({
        response: { challenge: 'c' },
        headers: new Map([['set-cookie', '__Secure-better-auth.better-auth-passkey=v; Path=/']])
      })),
      verifyPasskeyRegistration: overrides.verify || jest.fn(async () => ({ response: { ok: true } }))
    }
  };
}

function makeApi(overrides = {}) {
  const auth = overrides.auth || fakeAuth();
  const importImpl = overrides.importImpl || jest.fn(async () => ({ createAuthV2Adapter: () => auth }));
  const logger = overrides.logger || { error: jest.fn() };
  const api = createPasskeyAuthApi({
    env: {}, authStoragePaths: () => ({}), notesDir: '/notes',
    bridgeStore: {}, trustedOrigin: 'https://ex.com', importImpl, logger
  });
  return { api, auth, importImpl, logger };
}

describe('firstSetCookie', () => {
  test('reads from a Headers-like object', () => {
    expect(firstSetCookie(new Map([['set-cookie', 'a=b']]))).toBe('a=b');
  });
  test('reads the first entry from an array on a plain map', () => {
    expect(firstSetCookie({ 'set-cookie': ['a=b', 'c=d'] })).toBe('a=b');
  });
  test('reads a string from a plain map', () => {
    expect(firstSetCookie({ 'set-cookie': 'a=b' })).toBe('a=b');
  });
  test('returns null when absent', () => {
    expect(firstSetCookie(null)).toBeNull();
    expect(firstSetCookie(new Map())).toBeNull();
    expect(firstSetCookie({})).toBeNull();
  });
});

describe('passkey auth api seam', () => {
  test('ensureBridgeUser initializes the adapter once and delegates', async () => {
    const { api, auth, importImpl } = makeApi();
    expect(await api.ensureBridgeUser({ ownerId: 'owner-1', ownerName: 'n' })).toBe('localauth:owner-1');
    // Second call reuses the cached adapter (no second import).
    await api.ensureBridgeUser({ ownerId: 'owner-1' });
    expect(importImpl).toHaveBeenCalledTimes(1);
    expect(auth.ensurePasskeyBridgeUser).toHaveBeenCalledWith({ ownerId: 'owner-1', ownerName: 'n' });
  });

  test('generateRegistrationOptions returns options + first challenge cookie, passing trusted origin', async () => {
    const { api, auth } = makeApi();
    const res = await api.generateRegistrationOptions({ context: 'tok' });
    expect(res.options).toEqual({ challenge: 'c' });
    expect(res.setCookie).toBe('__Secure-better-auth.better-auth-passkey=v; Path=/');
    expect(auth.api.generatePasskeyRegistrationOptions).toHaveBeenCalledWith({
      query: { context: 'tok' },
      headers: { origin: 'https://ex.com' },
      returnHeaders: true
    });
  });

  test('generateRegistrationOptions tolerates a bare response (no .response envelope)', async () => {
    const auth = fakeAuth({ generate: jest.fn(async () => ({ challenge: 'bare' })) });
    const { api } = makeApi({ auth });
    const res = await api.generateRegistrationOptions({ context: 'tok' });
    expect(res.options).toEqual({ challenge: 'bare' });
    expect(res.setCookie).toBeNull();
  });

  test('verifyRegistration relays only the challenge cookie + attestation + trusted origin', async () => {
    const { api, auth } = makeApi();
    await api.verifyRegistration({ cookieHeader: 'pk=v', attestation: { id: 'x' } });
    expect(auth.api.verifyPasskeyRegistration).toHaveBeenCalledWith({
      body: { id: 'x' },
      headers: { origin: 'https://ex.com', cookie: 'pk=v' },
      returnHeaders: true
    });
  });

  test('adapter init failure is sanitized, cached, and rethrown on subsequent calls', async () => {
    const importImpl = jest.fn(async () => { throw Object.assign(new Error('secret /path'), { code: 'EACCES' }); });
    const logger = { error: jest.fn() };
    const { api } = makeApi({ importImpl, logger });
    await expect(api.ensureBridgeUser({ ownerId: 'o' })).rejects.toThrow('PASSKEY_AUTH_UNAVAILABLE');
    // Cached error: no re-import, sanitized log (no path).
    await expect(api.generateRegistrationOptions({ context: 't' })).rejects.toThrow('PASSKEY_AUTH_UNAVAILABLE');
    expect(importImpl).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith('[passkey] auth adapter init failed:', 'EACCES');
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('/path');
  });

  test('logs UNKNOWN_ERROR when the init failure has no code/name', async () => {
    const importImpl = jest.fn(async () => { throw { weird: true }; });
    const logger = { error: jest.fn() };
    const { api } = makeApi({ importImpl, logger });
    await expect(api.ensureBridgeUser({ ownerId: 'o' })).rejects.toThrow('PASSKEY_AUTH_UNAVAILABLE');
    expect(logger.error).toHaveBeenCalledWith('[passkey] auth adapter init failed:', 'UNKNOWN_ERROR');
  });

  test('logs the error name when the init failure has a name but no code', async () => {
    const importImpl = jest.fn(async () => { throw new Error('boom'); });
    const logger = { error: jest.fn() };
    const { api } = makeApi({ importImpl, logger });
    await expect(api.ensureBridgeUser({ ownerId: 'o' })).rejects.toThrow('PASSKEY_AUTH_UNAVAILABLE');
    expect(logger.error).toHaveBeenCalledWith('[passkey] auth adapter init failed:', 'Error');
  });

  test('logs UNKNOWN_ERROR when a falsy value is thrown during init', async () => {
    const importImpl = jest.fn(async () => { throw null; });
    const logger = { error: jest.fn() };
    const { api } = makeApi({ importImpl, logger });
    await expect(api.ensureBridgeUser({ ownerId: 'o' })).rejects.toThrow('PASSKEY_AUTH_UNAVAILABLE');
    expect(logger.error).toHaveBeenCalledWith('[passkey] auth adapter init failed:', 'UNKNOWN_ERROR');
  });

  test('constructs with no deps object', () => {
    expect(typeof createPasskeyAuthApi().ensureBridgeUser).toBe('function');
  });

  test('concurrent initialization shares a single in-flight import', async () => {
    let resolveImport;
    const importImpl = jest.fn(() => new Promise(r => { resolveImport = r; }));
    const { api } = makeApi({ importImpl });
    const p1 = api.ensureBridgeUser({ ownerId: 'o' });
    const p2 = api.generateRegistrationOptions({ context: 't' });
    resolveImport({ createAuthV2Adapter: () => fakeAuth() });
    await Promise.all([p1, p2]);
    expect(importImpl).toHaveBeenCalledTimes(1);
  });

  test('defaults logger to console when not injected', async () => {
    const auth = fakeAuth();
    const api = createPasskeyAuthApi({ env: {}, authStoragePaths: () => ({}), notesDir: '/n', bridgeStore: {}, trustedOrigin: 'https://ex.com', importImpl: async () => ({ createAuthV2Adapter: () => auth }) });
    expect(await api.ensureBridgeUser({ ownerId: 'o' })).toBe('localauth:owner-1');
  });

  test('is null-safe when generation yields no result at all', async () => {
    const auth = fakeAuth({ generate: jest.fn(async () => null) });
    const { api } = makeApi({ auth });
    expect(await api.generateRegistrationOptions({ context: 't' })).toEqual({ options: null, setCookie: null });
  });

  test('tolerates calls made with no argument object', async () => {
    const { api, auth } = makeApi();
    await api.ensureBridgeUser();
    await api.generateRegistrationOptions();
    await api.verifyRegistration();
    expect(auth.ensurePasskeyBridgeUser).toHaveBeenCalledWith({ ownerId: undefined, ownerName: undefined });
    expect(auth.api.generatePasskeyRegistrationOptions).toHaveBeenCalledWith({ query: { context: undefined }, headers: { origin: 'https://ex.com' }, returnHeaders: true });
    expect(auth.api.verifyPasskeyRegistration).toHaveBeenCalledWith({ body: undefined, headers: { origin: 'https://ex.com', cookie: undefined }, returnHeaders: true });
  });
});
