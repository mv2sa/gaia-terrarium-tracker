import { afterEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { currentRole, currentUserId, fetchAuthRole, subscribeAuthState } from '../../public/app/features/auth/role.js';

const disposers = [];
const response = data => ({ ok: true, json: async () => data });
const ownerStatus = role => ({ enabled: true, authenticated: true, user: { id: 'native-owner', role } });

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
  appState.auth = { role: null };
});

function listen(options) {
  const listener = vi.fn();
  const unsubscribe = subscribeAuthState(listener, options);
  disposers.push(unsubscribe);
  return { listener, unsubscribe };
}

async function fetchStatus(data) {
  vi.stubGlobal('fetch', vi.fn(async () => response(data)));
  await fetchAuthRole();
  expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/auth/status');
}

describe('canonical frontend auth metadata', () => {
  it.each(['owner', 'OWNER', ' Owner ', 'admin', 'ADMIN', '  aDmIn\t', '', ' \t ', null, undefined])(
    'publishes a usable legacy Owner role for %j without changing server authority', async role => {
      const { listener } = listen();
      await fetchStatus(ownerStatus(role));
      expect(currentRole()).toBe('owner');
      expect(currentUserId()).toBe('native-owner');
      expect(listener).toHaveBeenCalledExactlyOnceWith({ enabled: true, authenticated: true, role: 'owner', userId: 'native-owner' });
    }
  );

  it.each([[' Keeper ', 'keeper'], ['DEMO', 'demo']])('canonicalizes non-Owner role %j', async (role, canonical) => {
    await fetchStatus(ownerStatus(role));
    expect(currentRole()).toBe(canonical);
    expect(appState.auth.role).toBe(canonical);
  });

  it.each(['unknown', 'Owner extra', false, 0, [], ['owner'], { role: 'owner' }])(
    'does not promote a corrupt authenticated role %j through the legacy fallback', async role => {
      await fetchStatus(ownerStatus(role));
      expect(appState.auth.role).toBeNull();
      expect(currentRole()).toBeNull();
    }
  );

  it('retains the ordinary legacy display fallback when auth is unknown, disabled, or signed out', async () => {
    expect(currentRole()).toBe('owner');
    for (const data of [{}, { enabled: false, authenticated: false }, { enabled: true, authenticated: false, user: { id: 'stale-owner', role: 'owner' } }]) {
      await fetchStatus(data);
      expect(currentRole()).toBe('owner');
      expect(currentUserId()).toBeNull();
    }
  });

  it('publishes only frozen public role, account id and flags, including repeated session refreshes', async () => {
    const { listener } = listen();
    const status = { ...ownerStatus('admin'), session: { token: 'synthetic-private-session' },
      user: { ...ownerStatus('admin').user, username: 'synthetic-private-name', password: 'synthetic-private-value' } };
    await fetchStatus(status);
    await fetchStatus(status);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls[0][0]).toEqual(listener.mock.calls[1][0]);
    expect(listener.mock.calls[0][0]).not.toBe(listener.mock.calls[1][0]);
    expect(Object.keys(appState.auth).sort()).toEqual(['authenticated', 'enabled', 'role', 'userId']);
    expect(Object.isFrozen(appState.auth)).toBe(true);
    expect(JSON.stringify(listener.mock.calls)).not.toContain('synthetic-private');
  });

  it.each(['network', 'json', 'http'])('publishes loss of account metadata after a %s failure', async failure => {
    const { listener } = listen();
    await fetchStatus(ownerStatus('owner'));
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (failure === 'network') throw new Error('synthetic network failure');
      return { ok: failure !== 'http', json: async () => { throw new Error('synthetic JSON failure'); } };
    }));
    await fetchAuthRole();
    expect(listener).toHaveBeenLastCalledWith({ enabled: false, authenticated: false, role: 'owner', userId: null });
    expect(currentUserId()).toBeNull();
    expect(currentRole()).toBe('owner');
  });

  it('supports unsubscribe, abort and already-aborted subscriber scopes', async () => {
    const manual = listen();
    const controller = new AbortController();
    const scoped = listen({ signal: controller.signal });
    const stopped = new AbortController(); stopped.abort();
    const never = listen({ signal: stopped.signal });
    await fetchStatus(ownerStatus('owner'));
    manual.unsubscribe(); manual.unsubscribe();
    controller.abort();
    await fetchStatus(ownerStatus('keeper'));
    expect(manual.listener).toHaveBeenCalledTimes(1);
    expect(scoped.listener).toHaveBeenCalledTimes(1);
    expect(never.listener).not.toHaveBeenCalled();
  });

  it('ignores a stale Owner response after a newer session read has published loss', async () => {
    const { listener } = listen();
    let resolveOwner;
    vi.stubGlobal('fetch', vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { resolveOwner = resolve; }))
      .mockResolvedValueOnce(response({ enabled: true, authenticated: false })));
    const old = fetchAuthRole();
    await fetchAuthRole();
    resolveOwner(response(ownerStatus('owner')));
    await old;
    expect(listener).toHaveBeenCalledTimes(1);
    expect(appState.auth).toEqual({ enabled: true, authenticated: false, role: 'owner', userId: null });
  });
});
