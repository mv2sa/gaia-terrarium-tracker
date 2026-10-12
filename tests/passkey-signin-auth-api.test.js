'use strict';

const { createPasskeyAuthApi } = require('../lib/auth-v2/passkey-auth-api');

function fakeAuth(overrides = {}) {
  return {
    $context: Promise.resolve({}),
    revokePasskeySession: overrides.revokePasskeySession || jest.fn(async () => {}),
    deleteSessionsAndPasskeysForLocalUser: overrides.deleteCredentials || jest.fn(async () => {}),
    pruneExpiredPasskeyVerifications: overrides.prune || jest.fn(() => {}),
    api: {
      generatePasskeyAuthenticationOptions: overrides.generate || jest.fn(async () => ({
        response: { challenge: 'c_signin' },
        headers: new Map([['set-cookie', '__Secure-better-auth.better-auth-passkey=v_signin; Path=/']])
      })),
      verifyPasskeyAuthentication: overrides.verify || jest.fn(async () => ({
        response: {
          session: { token: 'ba-token' },
          user: { id: 'localauth:owner-1' }
        }
      }))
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

describe('passkey sign-in auth api seam', () => {
  test('generateAuthenticationOptions returns options + first challenge cookie, passing trusted origin', async () => {
    const { api, auth } = makeApi();
    const res = await api.generateAuthenticationOptions();
    expect(res.options).toEqual({ challenge: 'c_signin' });
    expect(res.setCookie).toBe('__Secure-better-auth.better-auth-passkey=v_signin; Path=/');
    expect(auth.api.generatePasskeyAuthenticationOptions).toHaveBeenCalledWith({
      headers: { origin: 'https://ex.com' },
      returnHeaders: true
    });
  });

  test('generateAuthenticationOptions tolerates a bare response (no .response envelope)', async () => {
    const auth = fakeAuth({ generate: jest.fn(async () => ({ challenge: 'bare_signin' })) });
    const { api } = makeApi({ auth });
    const res = await api.generateAuthenticationOptions();
    expect(res.options).toEqual({ challenge: 'bare_signin' });
    expect(res.setCookie).toBeNull();
  });

  test('verifyAuthentication relays cookieHeader + response + trusted origin + ceremony origin and returns session + user', async () => {
    const { api, auth } = makeApi();
    const res = await api.verifyAuthentication({ cookieHeader: 'pk=v_signin', response: { id: 'x' }, expectedOrigin: 'https://ex.com' });
    expect(res.session).toEqual({ token: 'ba-token' });
    expect(res.user).toEqual({ id: 'localauth:owner-1' });
    expect(auth.api.verifyPasskeyAuthentication).toHaveBeenCalledWith({
      body: { response: { id: 'x' } },
      headers: { origin: 'https://ex.com', cookie: 'pk=v_signin', 'x-tt-ceremony-origin': 'https://ex.com' },
      returnHeaders: true
    });
  });

  test('verifyAuthentication tolerates a bare response (no .response envelope)', async () => {
    const auth = fakeAuth({
      verify: jest.fn(async () => ({
        session: { token: 'bare-ba-token' },
        user: { id: 'localauth:owner-2' }
      }))
    });
    const { api } = makeApi({ auth });
    const res = await api.verifyAuthentication({ cookieHeader: 'pk=v_signin', response: { id: 'x' }, expectedOrigin: 'https://ex.com' });
    expect(res.session).toEqual({ token: 'bare-ba-token' });
    expect(res.user).toEqual({ id: 'localauth:owner-2' });
  });

  test('revokeSession calls auth.revokePasskeySession', async () => {
    const { api, auth } = makeApi();
    await api.revokeSession('ba-token');
    expect(auth.revokePasskeySession).toHaveBeenCalledWith('ba-token');
  });

  test('deleteSessionsAndPasskeysForLocalUser delegates after adapter readiness', async () => {
    const { api, auth } = makeApi();
    await api.deleteSessionsAndPasskeysForLocalUser('owner-1');
    expect(auth.deleteSessionsAndPasskeysForLocalUser).toHaveBeenCalledWith('owner-1');
  });

  test('ready initializes and validates the adapter before authority mutation', async () => {
    const { api, importImpl } = makeApi();
    await api.ready();
    expect(importImpl).toHaveBeenCalledTimes(1);
  });

  test('pruneExpiredVerifications calls auth.pruneExpiredPasskeyVerifications', async () => {
    const { api, auth } = makeApi();
    await api.pruneExpiredVerifications();
    expect(auth.pruneExpiredPasskeyVerifications).toHaveBeenCalled();
  });

  test('adapter init failure is sanitized, cached, and rethrown on sign-in calls', async () => {
    const importImpl = jest.fn(async () => { throw Object.assign(new Error('secret /path'), { code: 'EACCES' }); });
    const logger = { error: jest.fn() };
    const { api } = makeApi({ importImpl, logger });
    await expect(api.generateAuthenticationOptions()).rejects.toThrow('PASSKEY_AUTH_UNAVAILABLE');
    await expect(api.verifyAuthentication({ cookieHeader: 'pk=v', response: {} })).rejects.toThrow('PASSKEY_AUTH_UNAVAILABLE');
    await expect(api.revokeSession('token')).rejects.toThrow('PASSKEY_AUTH_UNAVAILABLE');
    await expect(api.pruneExpiredVerifications()).rejects.toThrow('PASSKEY_AUTH_UNAVAILABLE');
  });

  test('tolerates verifyAuthentication called with no arguments', async () => {
    const { api, auth } = makeApi();
    await api.verifyAuthentication();
    expect(auth.api.verifyPasskeyAuthentication).toHaveBeenCalledWith({
      body: { response: undefined },
      headers: { origin: 'https://ex.com', cookie: undefined, 'x-tt-ceremony-origin': undefined },
      returnHeaders: true
    });
  });
});
