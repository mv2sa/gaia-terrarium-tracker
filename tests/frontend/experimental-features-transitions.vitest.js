import { describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { initializeAppShell } from '../../public/app/core/app-shell-initialization.js';
import { fetchAuthRole } from '../../public/app/features/auth/role.js';
import {
  initializeExperimentalFeatures,
  syncExperimentalIdentity
} from '../../public/app/features/experimental-features.js';

const response = payload => ({ ok: true, json: () => Promise.resolve(payload) });
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

function gateFixture(fetch) {
  document.body.innerHTML = `
    <section id="experimental-features-section"><input id="experimental-features-enabled" type="checkbox"><p id="experimental-features-status"></p><button id="experimental-features-retry" hidden>Retry</button></section>
    <section id="data-protection-section" hidden><div id="experimental-backup-regular-controls"></div></section>
    <section id="keeper-ai-settings-section" hidden></section><section id="keeper-review" hidden></section>`;
  appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
  appState.demoModeActive = false;
  const controller = new AbortController();
  const ctx = {
    state: appState,
    deps: { document, window, fetch, experimentalWorkStatus: () => ({ active: false }) },
    actions: { syncExperimentalBackupAvailability: vi.fn() }
  };
  return { ctx, controller };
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
    firstRead.resolve(response({ enabled: true }));
    await first;
    const b = fetchAuthRole;
    const authFetch = vi.fn()
      .mockResolvedValueOnce(response({ enabled: true, authenticated: true, user: { id: 'keeper-b', role: 'keeper' } }))
      .mockResolvedValueOnce(response({ enabled: true, authenticated: true, user: { id: 'owner-a', role: 'owner' } }));
    vi.stubGlobal('fetch', authFetch);
    await b();
    expect(ctx.state.experimentalFeatures.status).toBe('unknown');
    await b();
    expect(fetch).toHaveBeenCalledTimes(3);
    keeperRead.resolve(response({ enabled: false }));
    ownerRead.resolve(response({ enabled: true }));
    await vi.waitFor(() => expect(ctx.state.experimentalFeatures.status).toBe('on'));
    controller.abort();
  });

  it('closes immediately on demo entry and reads again only after real-session exit', async () => {
    const first = deferred(), second = deferred();
    const fetch = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { ctx, controller } = gateFixture(fetch);
    const initial = initializeExperimentalFeatures(ctx, { signal: controller.signal });
    first.resolve(response({ enabled: true }));
    await initial;
    ctx.state.demoModeActive = true;
    await syncExperimentalIdentity(ctx);
    expect(ctx.state.experimentalFeatures.status).toBe('off');
    expect(fetch).toHaveBeenCalledTimes(1);
    ctx.state.demoModeActive = false;
    const returned = syncExperimentalIdentity(ctx);
    expect(fetch).toHaveBeenCalledTimes(2);
    second.resolve(response({ enabled: false }));
    await returned;
    expect(ctx.state.experimentalFeatures.status).toBe('off');
    controller.abort();
  });

  it('aborts the shell-owned gate request and rebinds one fresh lifecycle', async () => {
    const first = deferred(), second = deferred();
    const fetch = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const firstLife = new AbortController();
    const { ctx } = gateFixture(fetch);
    const initial = initializeExperimentalFeatures(ctx, { signal: firstLife.signal });
    firstLife.abort();
    expect(ctx.state.experimentalFeatures.request.signal.aborted).toBe(true);
    first.resolve(response({ enabled: true }));
    await initial;
    const secondLife = new AbortController();
    const rebound = initializeExperimentalFeatures(ctx, { signal: secondLife.signal });
    expect(fetch).toHaveBeenCalledTimes(2);
    second.resolve(response({ enabled: false }));
    await rebound;
    expect(ctx.state.experimentalFeatures.status).toBe('off');
    secondLife.abort();
  });
});
