import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { appState } from '../../public/app/app-state.js';
import { initializeAppShell } from '../../public/app/core/app-shell-initialization.js';
import { GAIA_COMPACT_INLINE_SVG } from '../../lib/generated/gaia-inline-mark.js';

function shellDeps(overrides = {}) {
  return {
    setupEventListeners: vi.fn(),
    appContext: { state: { auth: { role: 'owner' } } },
    fetchAuthRole: vi.fn().mockResolvedValue(undefined),
    refreshDemoModeRibbon: vi.fn().mockResolvedValue(undefined),
    autoEnterDemoSandboxForDemoRole: vi.fn().mockResolvedValue(undefined),
    fetchTerrariums: vi.fn().mockResolvedValue({ needsSetup: false }),
    openOnboarding: vi.fn(),
    loadStateFromUrl: vi.fn(),
    markAppShellReady: vi.fn(),
    startNonessentialWork: vi.fn(),
    ...overrides
  };
}

function resetRole() {
  appState.auth = { role: null };
}

describe('app loading splash handoff', () => {
  afterEach(() => {
    resetRole();
  });

  it('hands off after the normal shell has a switcher-ready state without awaiting nonessential work', async () => {
    const deps = shellDeps();

    await expect(initializeAppShell(deps)).resolves.toBe('dashboard');

    expect(deps.fetchAuthRole).toHaveBeenCalledTimes(1);
    expect(deps.fetchAuthRole).toHaveBeenCalledBefore(deps.setupEventListeners);
    expect(deps.setupEventListeners).toHaveBeenCalledWith(deps.appContext);
    expect(deps.refreshDemoModeRibbon).toHaveBeenCalledWith(deps.appContext.state.auth);
    expect(deps.loadStateFromUrl).toHaveBeenCalledTimes(1);
    expect(deps.markAppShellReady).toHaveBeenCalledTimes(1);
    expect(deps.startNonessentialWork).toHaveBeenCalledTimes(1);
  });

  it('hands off after mandatory onboarding opens without starting dashboard fetches', async () => {
    const deps = shellDeps({
      fetchTerrariums: vi.fn().mockResolvedValue({ needsSetup: true })
    });

    await expect(initializeAppShell(deps)).resolves.toBe('onboarding');

    expect(deps.openOnboarding).toHaveBeenCalledWith(true);
    expect(deps.markAppShellReady).toHaveBeenCalledTimes(1);
    expect(deps.loadStateFromUrl).not.toHaveBeenCalled();
    expect(deps.startNonessentialWork).not.toHaveBeenCalled();
  });

  it('leaves rejected initialization visible to the bootstrap fail-safe', async () => {
    const failure = new Error('registry unavailable');
    const deps = shellDeps({
      fetchTerrariums: vi.fn().mockRejectedValue(failure)
    });

    await expect(initializeAppShell(deps)).rejects.toBe(failure);
    expect(deps.markAppShellReady).not.toHaveBeenCalled();
  });

  it('calls the auto-enter hook after refreshing demo ribbon before loading the registry', async () => {
    const deps = shellDeps();

    await expect(initializeAppShell(deps)).resolves.toBe('dashboard');

    expect(deps.refreshDemoModeRibbon).toHaveBeenCalledTimes(1);
    expect(deps.refreshDemoModeRibbon).toHaveBeenCalledBefore(deps.autoEnterDemoSandboxForDemoRole);
    expect(deps.autoEnterDemoSandboxForDemoRole).toHaveBeenCalledTimes(1);
    expect(deps.autoEnterDemoSandboxForDemoRole).toHaveBeenCalledBefore(deps.fetchTerrariums);
  });

  it.each(['visible', 'cancelled', 'failed'])('exposes pending feedback only on a visible shell: %s', async outcome => {
    const { whenShellVisible } = await import('../../public/app/core/loading-splash.js');
    const splash = document.createElement('section');
    splash.id = 'app-loading-splash';
    document.body.prepend(splash);
    const publish = vi.fn();
    try {
      const cancel = whenShellVisible(publish);
      expect(publish).not.toHaveBeenCalled();
      if (outcome === 'cancelled') cancel();
      if (outcome === 'failed') splash.dataset.state = 'failed';
      await Promise.resolve();
      splash.hidden = true;
      await Promise.resolve();
      expect(publish).toHaveBeenCalledTimes(outcome === 'visible' ? 1 : 0);
    } finally { splash.remove(); }
  });

  it('emits only one terminal handoff event', async () => {
    vi.resetModules();
    const ready = vi.fn();
    const failed = vi.fn();
    window.addEventListener('terrarium-app-shell-ready', ready);
    window.addEventListener('terrarium-app-shell-failed', failed);
    const { markAppShellFailed, markAppShellReady } = await import('../../public/app/core/loading-splash.js');

    expect(markAppShellReady()).toBe(true);
    expect(markAppShellReady()).toBe(false);
    expect(markAppShellFailed(new Error('late failure'))).toBe(false);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    window.removeEventListener('terrarium-app-shell-ready', ready);
    window.removeEventListener('terrarium-app-shell-failed', failed);
  });

  it('emits one failure handoff when initialization rejects', async () => {
    vi.resetModules();
    const failed = vi.fn();
    window.addEventListener('terrarium-app-shell-failed', failed);
    const { markAppShellFailed, markAppShellReady } = await import('../../public/app/core/loading-splash.js');

    expect(markAppShellFailed(new Error('registry unavailable'))).toBe(true);
    expect(markAppShellReady()).toBe(false);
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({
      detail: { message: 'registry unavailable' }
    }));
    window.removeEventListener('terrarium-app-shell-failed', failed);
  });

  it('keeps the critical splash motion-free for reduced-motion users', () => {
    const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');

    expect(html).toContain('@media (prefers-reduced-motion:reduce)');
    expect(html).toContain('.app-loading-splash-growth:before{animation:none');
  });

  it('uses the generated compact Gaia identity without a first-paint image request', () => {
    const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
    expect(html).toContain(GAIA_COMPACT_INLINE_SVG);
    expect(html).toContain('aria-label="Gaia Terrarium Tracker is preparing your enclosure"');
    expect(html).toContain('<p id="app-loading-splash-eyebrow">Gaia Terrarium Tracker</p>');
    expect(html).toContain('#app-loading-splash-mark{height:160px;margin:0 auto 20px;width:160px}');
    expect(html).toContain('#app-loading-splash-card{flex-shrink:0;max-width:360px;width:100%}');
    expect(html).toContain('overflow-y:auto');
    // Weighted spacers provide the above-center bias; flex-start keeps the top reachable when
    // the nonshrinking card is taller than a short viewport and the overlay must scroll.
    expect(html).toContain('inset:0;justify-content:flex-start;overflow-y:auto');
    expect(html).not.toMatch(/id="app-loading-splash-mark"[^>]*>\s*<img/);
  });

  it('biases the card above true vertical center and drops that bias in the failed state', () => {
    const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');

    // Two flex spacers around the card, weighted so the lower one grows more than the upper one,
    // push the card up without any fixed vh/px offset that could clip it on short viewports.
    expect(html).toContain('#app-loading-splash:before,#app-loading-splash:after{content:"";flex:3 1 0%}');
    expect(html).toContain('#app-loading-splash:after{flex-grow:5}');
    // The failed state top-anchors instead (existing justify-content:flex-start contract), so the
    // spacers must not compete with that positioning.
    expect(html).toContain('#app-loading-splash[data-state="failed"]:before,#app-loading-splash[data-state="failed"]:after{content:none}');
  });

  it('keeps a normal successful handoff visible for at least 1.5s while failure stays immediate', () => {
    const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
    const scriptMatch = html.match(/<script id="app-loading-splash-failsafe">([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const script = scriptMatch[1];

    // The success path (`finish`) measures elapsed time since the splash appeared and defers
    // hiding until at least 1.5s have passed in total.
    expect(script).toContain('const shownAt = Date.now();');
    expect(script).toContain('const MIN_VISIBLE_MS = 1500;');
    expect(script).toMatch(/const remaining = MIN_VISIBLE_MS - \(Date\.now\(\) - shownAt\);/);
    expect(script).toMatch(/if \(remaining > 0\) \{ window\.setTimeout\(reveal, remaining\); \} else \{ reveal\(\); \}/);

    // The failure path (`fail`) must stay immediate: no reference to the minimum-visible timer.
    const failFn = script.match(/const fail = \(\) => \{[^}]*\};/);
    expect(failFn).not.toBeNull();
    expect(failFn[0]).not.toContain('MIN_VISIBLE_MS');
    expect(failFn[0]).not.toContain('setTimeout');
  });
});
