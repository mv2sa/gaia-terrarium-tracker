import { describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { initializeAppShell } from '../../public/app/core/app-shell-initialization.js';
import { fetchAuthRole, subscribeAuthState } from '../../public/app/features/auth/role.js';
import { experimentalFeatureEnabled, experimentalIdentityEligible, experimentalRecoveryAuthorityVerified } from '../../public/app/core/experimental-access.js';
import {
  initializeExperimentalFeatures,
  syncExperimentalIdentity
} from '../../public/app/features/experimental-features.js';

const response = payload => ({ ok: true, json: () => Promise.resolve(payload) });
const decision = (keeper_ai, blue_whale) => response({ features: { keeper_ai, blue_whale } });
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const persisted = type => window.dispatchEvent(new PageTransitionEvent(type, { persisted: true }));

function gateFixture(fetch) {
  document.body.innerHTML = `
    <section id="experimental-features-section"><input id="experimental-keeper-ai-enabled" type="checkbox"><input id="experimental-blue-whale-enabled" type="checkbox"></section>
    <section id="data-protection-section" hidden><div id="experimental-backup-regular-controls"></div></section>
    <section id="keeper-ai-settings-section" hidden></section><section id="keeper-review" hidden></section>`;
  appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
  appState.demoModeActive = false;
  const controller = new AbortController();
  const probe = vi.fn(async path => {
    const { enabled, authenticated, role, userId } = appState.auth;
    return response(path === '/api/auth/status' ? { enabled, authenticated, user: { role, id: userId } }
      : { provisioned: appState.demoModeActive });
  });
  const ctx = {
    state: appState,
    deps: { document, window, fetch: (path, options) => path === '/api/experimental-features' ? fetch(path, options) : probe(path, options) },
    actions: { syncExperimentalBackupAvailability: vi.fn() }
  };
  return { ctx, controller, probe };
}

describe('experimental feature lifecycle transitions', () => {
  it('does not hold shell readiness on the optional gate read', async () => {
    const gate = deferred();
    const gateSettled = vi.fn();
    const gateRead = gate.promise.then(gateSettled);
    const loadExperimentalFeatures = vi.fn(() => gateRead);
    const order = [];
    const shell = initializeAppShell({
      appContext: { state: { auth: { role: 'owner' } } },
      fetchAuthRole: async () => order.push('auth'),
      refreshDemoModeRibbon: async () => order.push('demo'),
      loadExperimentalFeatures,
      setupEventListeners: () => order.push('bind'),
      fetchTerrariums: async () => { order.push('terrariums'); return { needsSetup: false }; },
      loadStateFromUrl: () => order.push('url'),
      markAppShellReady: () => order.push('ready'),
      startNonessentialWork: () => order.push('nonessential')
    });
    await expect(shell).resolves.toBe('dashboard');
    expect(order.slice(0, 4)).toEqual(['auth', 'demo', 'bind', 'terrariums']);
    expect(order).toContain('ready');
    expect(loadExperimentalFeatures).toHaveBeenCalledTimes(1);
    expect(gateSettled).not.toHaveBeenCalled();
    gate.resolve(false);
    await gateRead;
  });

  it('aborts stale A/B reads and performs a fresh read on B/A identity return', async () => {
    const firstRead = deferred(), keeperRead = deferred(), ownerRead = deferred();
    const fetch = vi.fn()
      .mockReturnValueOnce(firstRead.promise)
      .mockReturnValueOnce(keeperRead.promise)
      .mockReturnValueOnce(ownerRead.promise);
    const { ctx, controller } = gateFixture(fetch);
    const first = initializeExperimentalFeatures(ctx, { signal: controller.signal });
    firstRead.resolve(decision(true, false));
    await first;
    const b = fetchAuthRole;
    const authFetch = vi.fn()
      .mockResolvedValueOnce(response({ enabled: true, authenticated: true, user: { id: 'keeper-b', role: 'keeper' } }))
      .mockResolvedValueOnce(response({ enabled: true, authenticated: true, user: { id: 'owner-a', role: 'owner' } }));
    vi.stubGlobal('fetch', authFetch);
    await b();
    expect(ctx.state.experimentalFeatures.features).toEqual({ keeper_ai: null, blue_whale: null });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await b();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
    ownerRead.resolve(decision(false, true));
    await vi.waitFor(() => expect(ctx.state.experimentalFeatures.features).toEqual({ keeper_ai: false, blue_whale: true }));
    keeperRead.resolve(decision(true, false));
    await keeperRead.promise;
    expect(ctx.state.experimentalFeatures.features).toEqual({ keeper_ai: false, blue_whale: true });
    controller.abort();
    vi.unstubAllGlobals();
  });

  it('closes immediately on demo entry and reads again only after real-session exit', async () => {
    const first = deferred(), second = deferred();
    const fetch = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { ctx, controller } = gateFixture(fetch);
    const initial = initializeExperimentalFeatures(ctx, { signal: controller.signal });
    first.resolve(decision(true, false));
    await initial;
    ctx.state.demoModeActive = true;
    await syncExperimentalIdentity(ctx);
    expect(ctx.state.experimentalFeatures.features).toEqual({ keeper_ai: null, blue_whale: null });
    expect(fetch).toHaveBeenCalledTimes(1);
    ctx.state.demoModeActive = false;
    const returned = syncExperimentalIdentity(ctx);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    second.resolve(decision(false, true));
    await returned;
    expect(ctx.state.experimentalFeatures.features).toEqual({ keeper_ai: false, blue_whale: true });
    controller.abort();
  });

  it('aborts the shell-owned gate request and rebinds one fresh lifecycle', async () => {
    const first = deferred(), second = deferred();
    const fetch = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const firstLife = new AbortController();
    const { ctx } = gateFixture(fetch);
    const initial = initializeExperimentalFeatures(ctx, { signal: firstLife.signal });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    firstLife.abort();
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(experimentalRecoveryAuthorityVerified(ctx)).toBe(false);
    first.resolve(decision(true, true));
    await initial;
    const secondLife = new AbortController();
    const rebound = initializeExperimentalFeatures(ctx, { signal: secondLife.signal });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    second.resolve(decision(false, false));
    await rebound;
    expect(ctx.state.experimentalFeatures.features).toEqual({ keeper_ai: false, blue_whale: false });
    secondLife.abort();
  });

  it('checks the returning account while a settings PUT is held and never replays it', async () => {
    const put = deferred();
    const fetch = vi.fn().mockResolvedValueOnce(decision(false, true)).mockReturnValueOnce(put.promise);
    const { ctx, controller, probe } = gateFixture(fetch);
    ctx.actions.invalidateEvidenceViews = vi.fn();
    await initializeExperimentalFeatures(ctx, { signal: controller.signal });
    document.getElementById('experimental-keeper-ai-enabled').click();
    const signal = fetch.mock.calls.at(-1)[1].signal;
    probe.mockResolvedValueOnce(response({ enabled: true, authenticated: true, user: { role: 'owner', id: 'another' } }));
    window.dispatchEvent(new Event('focus'));
    try {
      await vi.waitFor(() => expect(ctx.state.experimentalFeatures.scopeChanged).toBe(true));
      expect(ctx.actions.invalidateEvidenceViews).toHaveBeenCalledExactlyOnceWith({ accessLost: true });
      expect(signal.aborted).toBe(false);
    } finally {
      put.resolve(decision(true, true));
      await vi.waitFor(() => expect(ctx.state.experimentalFeatures.request).toBeNull());
      controller.abort();
    }
    expect(fetch.mock.calls.map(([, options]) => options.method || 'GET')).toEqual(['GET', 'PUT']);
  });

  it('does not let a stale PUT repaint the re-established real identity', async () => {
    const pending = deferred();
    const fetch = vi.fn().mockResolvedValueOnce(decision(false, true)).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(decision(false, false));
    const { ctx, controller } = gateFixture(fetch);
    await initializeExperimentalFeatures(ctx, { signal: controller.signal });
    document.getElementById('experimental-keeper-ai-enabled').click();
    expect(fetch.mock.calls[1][1].method).toBe('PUT');
    ctx.state.demoModeActive = true;
    await syncExperimentalIdentity(ctx);
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    ctx.state.demoModeActive = false;
    await syncExperimentalIdentity(ctx);
    expect(fetch).toHaveBeenCalledTimes(2);
    pending.resolve(decision(true, true));
    await vi.waitFor(() => expect(ctx.state.experimentalFeatures.features).toEqual({ keeper_ai: false, blue_whale: false }));
    expect(document.getElementById('keeper-review').hidden).toBe(true);
    expect(document.getElementById('data-protection-section').hidden).toBe(true);
    controller.abort();
  });

  it('publishes matching auth and Demo proof before the flags reply, without republishing auth or losing proof on refused flags', async () => {
    const fetch = vi.fn().mockResolvedValue(decision(true, true));
    const { ctx, controller, probe } = gateFixture(fetch);
    const publish = vi.fn();
    subscribeAuthState(publish, { signal: controller.signal });
    await initializeExperimentalFeatures(ctx, { signal: controller.signal });
    const auth = ctx.state.auth;
    const heldDemo = deferred(), heldFlags = deferred();
    const authorityAtFetch = vi.fn(() => experimentalRecoveryAuthorityVerified(ctx));
    const authorityAtBackupSync = vi.fn(() => experimentalRecoveryAuthorityVerified(ctx));
    ctx.actions.syncExperimentalBackupAvailability = authorityAtBackupSync;
    fetch.mockImplementationOnce(() => { authorityAtFetch(); return heldFlags.promise; });
    probe.mockImplementationOnce(async () => response({ enabled: true, authenticated: true, user: { role: 'owner', id: 'owner-a' } }))
      .mockReturnValueOnce(heldDemo.promise);
    window.dispatchEvent(new Event('focus'));
    expect(experimentalRecoveryAuthorityVerified(ctx)).toBe(false);
    expect(experimentalIdentityEligible(ctx)).toBe(true);
    expect(experimentalFeatureEnabled(ctx, 'keeper_ai')).toBe(false);
    expect(experimentalFeatureEnabled(ctx, 'blue_whale')).toBe(false);
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(4));
    expect(probe.mock.calls.map(([path]) => path)).toEqual(['/api/auth/status', '/api/demo/status', '/api/auth/status', '/api/demo/status']);
    expect(probe.mock.calls.every(([, options]) => options.cache === 'no-store')).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(experimentalRecoveryAuthorityVerified(ctx)).toBe(false);
    heldDemo.resolve(response({ provisioned: false }));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(authorityAtBackupSync.mock.results.map(result => result.value)).toEqual([false, true]);
    expect(authorityAtFetch).toHaveReturnedWith(true);
    expect(experimentalFeatureEnabled(ctx, 'keeper_ai')).toBe(false);
    heldFlags.resolve({ ok: false });
    await vi.waitFor(() => expect(ctx.state.experimentalFeatures.errors.keeper_ai).toEqual({
      message: 'Couldn’t verify the saved setting. Reload to check.', kind: 'error'
    }));
    expect(experimentalRecoveryAuthorityVerified(ctx)).toBe(true);
    expect(ctx.state.auth).toBe(auth);
    expect(publish).not.toHaveBeenCalled();
    controller.abort();
  });

  it.each(['network', 'malformed auth', 'malformed demo'])('stays closed on %s and does not synthesize an Owner or touch flags', async failure => {
    const fetch = vi.fn().mockResolvedValue(decision(true, true));
    const { ctx, controller, probe } = gateFixture(fetch);
    const publish = vi.fn();
    subscribeAuthState(publish, { signal: controller.signal });
    await initializeExperimentalFeatures(ctx, { signal: controller.signal });
    const auth = ctx.state.auth;
    const respond = probe.getMockImplementation();
    probe.mockImplementation(path => {
      if (failure === 'network') return Promise.reject(new Error('Offline'));
      if (path === (failure === 'malformed auth' ? '/api/auth/status' : '/api/demo/status')) return Promise.resolve(response({}));
      return respond(path);
    });
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(ctx.state.experimentalFeatures.errors.keeper_ai).toEqual({
      message: 'Couldn’t verify the account or Demo Mode. Reload to check.', kind: 'error'
    }));
    expect(ctx.state.auth).toBe(auth);
    expect(publish).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(experimentalFeatureEnabled(ctx, 'keeper_ai')).toBe(false);
    expect(experimentalFeatureEnabled(ctx, 'blue_whale')).toBe(false);
    expect(experimentalRecoveryAuthorityVerified(ctx)).toBe(false);
    controller.abort();
  });

  it.each(['lost session', 'different account', 'Demo in another tab'])('latches closed on verified %s without reading flags from the new scope', async transition => {
    const fetch = vi.fn().mockResolvedValue(decision(true, true));
    const { ctx, controller, probe } = gateFixture(fetch);
    ctx.actions.invalidateKeeperReview = vi.fn();
    await initializeExperimentalFeatures(ctx, { signal: controller.signal });
    const auth = ctx.state.auth;
    probe.mockImplementation(async path => {
      if (path === '/api/demo/status') return response({ provisioned: transition === 'Demo in another tab', expired: false, oversized: false });
      return response({ enabled: true, authenticated: transition !== 'lost session', user: {
        role: 'owner', id: transition === 'different account' ? 'owner-b' : 'owner-a'
      } });
    });
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(ctx.state.experimentalFeatures.scopeChanged).toBe(true));
    expect(ctx.state.auth).toBe(auth);
    expect(ctx.actions.invalidateKeeperReview).toHaveBeenCalledOnce();
    expect(ctx.state.experimentalFeatures.errors.keeper_ai.message).toContain('Reload this page');
    expect(ctx.state.experimentalFeatures.errors.keeper_ai.kind).toBe('blocked');
    expect(experimentalRecoveryAuthorityVerified(ctx)).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(document.getElementById('keeper-review').hidden).toBe(true);
    expect(document.getElementById('data-protection-section').hidden).toBe(true);
    const calls = probe.mock.calls.length;
    window.dispatchEvent(new Event('focus'));
    expect(probe).toHaveBeenCalledTimes(calls);
    controller.abort();
  });

  it.each(['off', 'unverified'])('cannot repaint a held cached GET after one live return (%s)', async outcome => {
    const stale = deferred(), returned = deferred();
    const decodeStale = vi.fn(async () => ({ features: { keeper_ai: true, blue_whale: true } }));
    const fetch = vi.fn().mockResolvedValueOnce(decision(true, true)).mockReturnValueOnce(stale.promise).mockReturnValueOnce(returned.promise);
    const { ctx, controller, probe } = gateFixture(fetch);
    await initializeExperimentalFeatures(ctx, { signal: controller.signal });
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(experimentalRecoveryAuthorityVerified(ctx)).toBe(true);
    persisted('pagehide');
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
    expect(experimentalRecoveryAuthorityVerified(ctx)).toBe(false);
    expect(experimentalIdentityEligible(ctx)).toBe(true);
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('pageshow'));
    expect(probe).toHaveBeenCalledTimes(4);
    expect(fetch).toHaveBeenCalledTimes(2);

    persisted('pageshow');
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    expect(probe).toHaveBeenCalledTimes(6);
    expect(experimentalFeatureEnabled(ctx, 'keeper_ai')).toBe(false);
    returned.resolve(outcome === 'off' ? decision(false, false) : { ok: false });
    await vi.waitFor(() => expect(ctx.state.experimentalFeatures.request).toBeNull());
    stale.resolve({ ok: true, json: decodeStale });
    await vi.waitFor(() => expect(decodeStale).toHaveBeenCalledOnce());
    expect(ctx.state.experimentalFeatures.features).toEqual(outcome === 'off'
      ? { keeper_ai: false, blue_whale: false } : { keeper_ai: null, blue_whale: null });
    expect(experimentalRecoveryAuthorityVerified(ctx)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
    controller.abort();
  });

  it.each(['before', 'after'])('does not cancel or replay a PUT that settles %s persisted return', async order => {
    const put = deferred(), returned = deferred();
    const fetch = vi.fn().mockResolvedValueOnce(decision(false, true)).mockReturnValueOnce(put.promise).mockReturnValueOnce(returned.promise);
    const { ctx, controller, probe } = gateFixture(fetch);
    await initializeExperimentalFeatures(ctx, { signal: controller.signal });
    document.getElementById('experimental-keeper-ai-enabled').click();
    expect(fetch.mock.calls[1][1]).toMatchObject({ method: 'PUT', body: JSON.stringify({ feature: 'keeper_ai', enabled: true }) });
    persisted('pagehide');
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(false);
    expect(experimentalFeatureEnabled(ctx, 'blue_whale')).toBe(false);
    expect(experimentalRecoveryAuthorityVerified(ctx)).toBe(false);
    const requestBeforeReturn = order === 'before' ? null : ctx.state.experimentalFeatures.request;
    if (order === 'before') put.resolve(decision(true, true));
    await vi.waitFor(() => expect(ctx.state.experimentalFeatures.request).toBe(requestBeforeReturn));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenCalledTimes(2);
    persisted('pageshow');
    window.dispatchEvent(new Event('focus'));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(probe.mock.calls[2][0]).toBe('/api/auth/status');
    expect(experimentalRecoveryAuthorityVerified(ctx)).toBe(false);
    if (order === 'after') put.resolve(decision(true, true));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    expect(probe).toHaveBeenCalledTimes(4);
    expect(experimentalFeatureEnabled(ctx, 'keeper_ai')).toBe(false);
    expect(experimentalFeatureEnabled(ctx, 'blue_whale')).toBe(false);
    expect(experimentalRecoveryAuthorityVerified(ctx)).toBe(true);
    returned.resolve(decision(true, false));
    await vi.waitFor(() => expect(ctx.state.experimentalFeatures.features).toEqual({ keeper_ai: true, blue_whale: false }));
    expect(fetch.mock.calls.map(([, options]) => options.method || 'GET')).toEqual(['GET', 'PUT', 'GET']);
    controller.abort();
  });
});
