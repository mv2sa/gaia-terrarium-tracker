import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindOverview, loadOverview } from '../../public/app/features/overview/index.js';
import {
  bindLiveCamera,
  pauseLiveMonitorMode,
  resumeLiveMonitorMode,
  scheduleMonitorFromGrid,
  startLiveMonitorMode,
  stopLiveCameraFeeds,
  syncLiveMonitorMode
} from '../../public/app/features/overview/live-camera.js';
import { stopOverviewLivePoll } from '../../public/app/features/overview/live-poll.js';
import { initializeExperimentalFeatures } from '../../public/app/features/experimental-features.js';
import { evidenceFixture, enclosure, response, stamp } from './evidence-fixture.js';

const page = items => ({ scope: 'installation', checked_at: stamp, timezone: 'UTC', items, next_cursor: null });

const okFrame = () => ({ ok: true, status: 200, blob: async () => new Blob(['frame'], { type: 'image/jpeg' }) });

function cameraItem(id) {
  const item = enclosure(id);
  item.terrarium.has_camera = true;
  item.terrarium.has_live_camera = true;
  return item;
}
function sensorOnlyItem(id) {
  const item = enclosure(id);
  item.terrarium.has_camera = false;
  item.terrarium.has_live_camera = false;
  return item;
}

// A monitor-mode fixture: a controllable /live endpoint (deferred so tests can prove the bounded
// ramp), the install setting, and an overview page of N cards.
function monitorFixture({ items = [cameraItem('cam-0'), cameraItem('cam-1'), cameraItem('cam-2')], enabled = true, max = 2, stagger = 0 } = {}) {
  stopLiveCameraFeeds();
  syncLiveMonitorMode(false);
  const ctx = evidenceFixture();
  const liveUrls = [];
  const pending = [];
  ctx.deps.fetch = vi.fn(async (url, init = {}) => {
    const target = String(url);
    if (target.startsWith('/api/live-monitor-mode')) return response({ enabled });
    if (target.startsWith('/api/overview')) return response(page(items));
    if (target.includes('/api/cameras/') && target.includes('/live')) {
      liveUrls.push(target);
      return new Promise((resolve, reject) => {
        const signal = init.signal;
        if (signal) signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        pending.push({ url: target, resolve });
      });
    }
    return response({});
  });
  ctx.deps.currentRole = vi.fn(() => 'owner');
  ctx.deps.liveMonitorMaxConcurrent = max;
  ctx.deps.liveMonitorStaggerMs = stagger;
  // Each started tile makes exactly one request during a test; no follow-up polling.
  ctx.deps.liveFrameIntervalMs = 60000;
  return {
    ctx,
    liveUrls,
    liveCalls: () => liveUrls.length,
    liveCallsFor: id => liveUrls.filter(url => url.includes(`/cameras/${id}/live`)).length,
    release: (r = okFrame()) => { const entry = pending.shift(); if (entry) entry.resolve(r); },
    releaseFor: (id, r = okFrame()) => {
      const index = pending.findIndex(entry => entry.url.includes(`/cameras/${id}/live`));
      if (index === -1) return false;
      const [entry] = pending.splice(index, 1);
      entry.resolve(r);
      return true;
    },
    releaseAll: (r = okFrame()) => { while (pending.length) pending.shift().resolve(r); }
  };
}

const $ = selector => document.querySelector(selector);
const cardFor = id => document.querySelector(`.overview-card[data-enclosure="${id}"]`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let originalCreate;
let originalRevoke;

beforeEach(() => {
  vi.stubGlobal('Image', class { async decode() {} });
  originalCreate = URL.createObjectURL;
  originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:frame');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  syncLiveMonitorMode(false);
  stopLiveCameraFeeds();
  stopOverviewLivePoll();
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
  document.body.classList.remove('modal-open');
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function boot(fixture) {
  bindOverview(fixture.ctx);
  await startLiveMonitorMode(fixture.ctx);
  await loadOverview(fixture.ctx);
}

describe('live monitor mode — autostart', () => {
  it.each(['focus', 'pageshow', 'visibilitychange'])('waits for fresh account and monitor decisions on %s', async event => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0')] });
    const ctx = fixture.ctx;
    const controller = new AbortController();
    ctx.state.auth = { enabled: true, authenticated: true, userId: 'one', role: 'owner' };
    const identity = response({ enabled: true, authenticated: true, user: { id: 'one', role: 'owner' } });
    const auth = vi.fn(async () => identity);
    const original = ctx.deps.fetch;
    const mode = vi.fn(async () => response({ enabled: true }));
    ctx.deps.window = window;
    ctx.deps.startLiveMonitorMode = () => startLiveMonitorMode(ctx);
    ctx.deps.fetch = (url, opts) => {
      if (url === '/api/auth/status') return auth();
      if (url === '/api/demo/status') return Promise.resolve(response({ provisioned: false }));
      if (url === '/api/experimental-features') return Promise.resolve(response({ features: { keeper_ai: false, blue_whale: false } }));
      return url === '/api/live-monitor-mode' ? mode() : original(url, opts);
    };
    await boot(fixture);
    // Native dispatch can run a microtask checkpoint between the camera and
    // account listeners. Exercise that ordering with both real callbacks.
    const listen = window.addEventListener.bind(window);
    vi.spyOn(window, 'addEventListener').mockImplementation((type, handler, options) => {
      listen(type, type === 'focus' ? e => queueMicrotask(() => handler(e)) : handler, options);
    });
    await initializeExperimentalFeatures(ctx, { signal: controller.signal });
    const account = Promise.withResolvers();
    const setting = Promise.withResolvers();
    try {
      await vi.waitFor(() => expect(fixture.liveCalls()).toBe(1));
      fixture.releaseAll();
      await vi.waitFor(() => expect($('#overview-monitor-text').textContent).toContain('1 live'));
      auth.mockReturnValue(account.promise);
      mode.mockClear().mockReturnValueOnce(setting.promise);
      window.dispatchEvent(new Event('blur'));
      if (event === 'visibilitychange') {
        // A native event can yield between the camera callback and the account
        // listener. Split the two return signals at a task boundary.
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        visibility.mockReturnValue('visible');
        window.dispatchEvent(new Event('focus'));
        await new Promise(setImmediate);
        document.dispatchEvent(new Event('visibilitychange'));
      } else window.dispatchEvent(new Event(event));
      await new Promise(setImmediate);
      expect([fixture.liveCalls(), mode.mock.calls.length]).toEqual([1, 0]);
      account.resolve(identity);
      await vi.waitFor(() => expect(mode).toHaveBeenCalledOnce());
      expect(fixture.liveCalls()).toBe(1);
      setting.resolve(response({ enabled: false }));
      await vi.waitFor(() => expect($('#overview-monitor-bar').hidden).toBe(true));
      expect(fixture.liveCalls()).toBe(1);
    } finally { controller.abort(); }
  });

  it.each([true, false])('shows pending and failed access with a separate retry (monitor: %s)', async enabled => {
    const f = monitorFixture({ enabled, items: [cameraItem('cam-0')] });
    const ctx = f.ctx;
    const lifecycle = new AbortController();
    const held = Promise.withResolvers();
    const account = response({ enabled: true, authenticated: true, user: { role: 'owner', id: 'first' } });
    const auth = vi.fn(async () => account);
    const fetch = ctx.deps.fetch;
    ctx.state.auth = { enabled: true, authenticated: true, userId: 'first', role: 'owner' };
    ctx.deps.window = window;
    ctx.deps.startLiveMonitorMode = () => startLiveMonitorMode(ctx);
    ctx.deps.fetch = async (url, opts) => {
      if (url === '/api/auth/status') return auth();
      if (url === '/api/demo/status') return response({ provisioned: false });
      if (url === '/api/experimental-features') return response({ features: { keeper_ai: false, blue_whale: false } });
      return fetch(url, opts);
    };
    try {
      await initializeExperimentalFeatures(ctx, { signal: lifecycle.signal });
      await boot(f);
      await vi.waitFor(() => expect(f.liveCalls()).toBe(Number(enabled)));
      window.dispatchEvent(new Event('blur'));
      auth.mockReturnValueOnce(held.promise);
      window.dispatchEvent(new Event('focus'));
      if (!enabled) $('[data-overview-live]').click();
      expect($('#overview-camera-check').hidden).toBe(false);
      expect($('#overview-camera-check-status').textContent).toContain('Checking');
      held.resolve(response({}, 503));
      await vi.waitFor(() => expect($('#btn-overview-camera-recheck').hidden).toBe(false));
      expect(f.liveCalls()).toBe(Number(enabled));
      $('#btn-overview-camera-recheck').click();
      await vi.waitFor(() => expect($('#overview-camera-check').hidden).toBe(true));
      expect(f.liveCalls()).toBe(enabled ? 2 : 0);
      if (!enabled) $('[data-overview-live]').click();
      await vi.waitFor(() => expect(f.liveCalls()).toBe(enabled ? 2 : 1));
    } finally { lifecycle.abort(); }
  });

  it('does not start another frame when the returning account check fails', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0')] });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(1));
    window.dispatchEvent(new Event('blur'));
    fixture.ctx.state.experimentalFeatures = { bound: true, recordCheckRequired: true, recordProbe: { result: Promise.resolve(false) } };
    window.dispatchEvent(new Event('focus'));
    await new Promise(resolve => setImmediate(resolve));
    scheduleMonitorFromGrid(fixture.ctx);
    expect(fixture.liveCalls()).toBe(1);
  });

  it('rechecks monitor mode even when a modal delays the next camera start', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0')] });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(1));
    window.dispatchEvent(new Event('blur'));
    document.body.classList.add('modal-open');
    fixture.ctx.deps.fetch.mockResolvedValueOnce(response({ enabled: false }));
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect($('#overview-monitor-bar').hidden).toBe(true));
    document.body.classList.remove('modal-open');
    await new Promise(setImmediate);
    expect(fixture.liveCalls()).toBe(1);
  });

  it('keeps a pending frame out of the live count and discards a late decode after stop', async () => {
    const pending = Promise.withResolvers();
    const decode = vi.fn(() => pending.promise);
    vi.stubGlobal('Image', class { decode = decode; });
    const fixture = monitorFixture({ items: [cameraItem('cam-0')] });
    await boot(fixture);
    fixture.releaseAll();
    await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
    expect($('#overview-monitor-text').textContent).not.toContain('1 live');
    expect($('[data-overview-live-badge]').hidden).toBe(true);
    stopLiveCameraFeeds();
    pending.resolve();
    await vi.waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:frame'));
    expect($('[data-overview-live-badge]').hidden).toBe(true);
    expect($('#overview-monitor-text').textContent).not.toContain('1 live');
  });

  it('rejects undecodable frames and stops at the existing retry limit', async () => {
    vi.stubGlobal('Image', class { async decode() { throw new Error('Truncated frame'); } });
    const fixture = monitorFixture({ items: [cameraItem('cam-0')] });
    fixture.ctx.deps.liveFrameIntervalMs = 80;
    await boot(fixture);
    for (const attempt of [1, 2, 3]) {
      await vi.waitFor(() => expect(fixture.liveCalls()).toBe(attempt));
      fixture.release();
      await vi.waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledTimes(attempt));
      expect($('[data-overview-live-badge]').hidden).toBe(true);
    }
    expect($('[data-overview-live-status]').textContent).toContain('unexpected response');
    expect($('#overview-monitor-text').textContent).not.toContain('1 live');
    expect($('[data-overview-live-troubleshoot]').hidden).toBe(false);
  });

  it('does not start any live view when the setting is off (no autoplay default preserved)', async () => {
    const fixture = monitorFixture({ enabled: false });
    await boot(fixture);

    await sleep(30);
    expect(fixture.liveCalls()).toBe(0);
    expect(cardFor('cam-0').querySelector('[data-overview-live-badge]').hidden).toBe(true);
    expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Play live view');
    expect($('#overview-monitor-bar').hidden).toBe(true);
  });

  it('auto-starts every eligible camera tile without a click and shows the monitor indicator', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1'), cameraItem('cam-2')], max: 3 });
    await boot(fixture);

    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(3));
    expect(fixture.liveUrls.every(url => url.includes('/api/cameras/'))).toBe(true);
    fixture.releaseAll();
    await vi.waitFor(() => expect(cardFor('cam-2').querySelector('[data-overview-live-badge]').hidden).toBe(false));
    for (const id of ['cam-0', 'cam-1', 'cam-2']) {
      expect(cardFor(id).querySelector('[data-overview-live-badge]').textContent).toBe('LIVE');
      expect(cardFor(id).querySelector('[data-overview-live]').textContent).toBe('Stop');
    }
    expect($('#overview-monitor-bar').hidden).toBe(false);
    expect($('#overview-monitor-text').textContent).toContain('Live monitor mode');
  });

  it('starts both configured real cameras and skips the sensor-only tile regardless of ID prefix', async () => {
    const fixture = monitorFixture({
      items: [cameraItem('cam-0'), sensorOnlyItem('sensor-only'), cameraItem('demo-arcadia')],
      max: 3
    });
    await boot(fixture);

    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(2));
    expect(fixture.liveUrls.map(url => new URL(url, location.origin).pathname).sort()).toEqual([
      '/api/cameras/cam-0/live', '/api/cameras/demo-arcadia/live'
    ]);
    fixture.releaseAll();
    expect(cardFor('sensor-only').querySelector('[data-overview-live]')).toBeNull();
    await vi.waitFor(() => expect(cardFor('demo-arcadia').querySelector('[data-overview-live-badge]').hidden).toBe(false));
  });

  it('never auto-starts in Demo Mode even when the setting is on', async () => {
    const fixture = monitorFixture({ enabled: true });
    fixture.ctx.state.demoModeActive = true;
    bindOverview(fixture.ctx);
    const enabled = await startLiveMonitorMode(fixture.ctx);
    await loadOverview(fixture.ctx);

    expect(enabled).toBe(false);
    await sleep(30);
    expect(fixture.liveCalls()).toBe(0);
    expect($('#overview-monitor-bar').hidden).toBe(true);
  });
});

describe('live monitor mode — banner gating and wording', () => {
  it('shows the banner only while the persisted setting is on, not for an unsaved toggle', async () => {
    const fixture = monitorFixture({ items: [sensorOnlyItem('sensor-only')], enabled: false });
    bindOverview(fixture.ctx);
    await startLiveMonitorMode(fixture.ctx);
    await loadOverview(fixture.ctx);

    // The persisted read said off, so the banner stays hidden even though the grid rendered.
    expect($('#overview-monitor-bar').hidden).toBe(true);

    // A saved change propagates the persisted value; the banner follows it.
    syncLiveMonitorMode(true);
    expect($('#overview-monitor-bar').hidden).toBe(false);
    syncLiveMonitorMode(false);
    expect($('#overview-monitor-bar').hidden).toBe(true);
  });

  it('states plainly when on with no live-capable cameras and hides the Pause control', async () => {
    const fixture = monitorFixture({ items: [sensorOnlyItem('sensor-only')], enabled: true });
    await boot(fixture);

    await sleep(20);
    expect(fixture.liveCalls()).toBe(0);
    expect($('#overview-monitor-bar').hidden).toBe(false);
    const text = $('#overview-monitor-text').textContent;
    expect(text).toContain('no enclosure has a live camera');
    expect(text).not.toContain('no live cameras');
    expect($('#btn-overview-monitor-toggle').hidden).toBe(true);
  });

  it('shows the Pause control when the setting is on and a live-capable camera is present', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0')], enabled: true, max: 1 });
    await boot(fixture);

    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(1));
    expect($('#overview-monitor-bar').hidden).toBe(false);
    expect($('#btn-overview-monitor-toggle').hidden).toBe(false);
    expect($('#overview-monitor-text').textContent).toContain('Live monitor mode');
  });
});

describe('live monitor mode — bounded concurrency and staggering', () => {
  it('caps simultaneous starts and ramps the rest as each first frame settles', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1'), cameraItem('cam-2'), cameraItem('cam-3'), cameraItem('cam-4'), cameraItem('cam-5')], max: 2 });
    await boot(fixture);

    // Only the concurrency cap starts at once; the rest wait for the first frame to settle.
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(2));
    await sleep(20);
    expect(fixture.liveCalls()).toBe(2);

    let guard = 0;
    while (fixture.liveCalls() < 6 && guard < 20) {
      guard += 1;
      const before = fixture.liveCalls();
      fixture.release();
      await vi.waitFor(() => expect(fixture.liveCalls()).toBeGreaterThan(before), { timeout: 1000 });
    }
    expect(fixture.liveCalls()).toBe(6);
  });

  it('staggers starts by the configured delay', async () => {
    vi.useFakeTimers();
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1'), cameraItem('cam-2')], max: 3, stagger: 500 });
    bindOverview(fixture.ctx);
    await startLiveMonitorMode(fixture.ctx);
    await loadOverview(fixture.ctx);

    // First start happens immediately; the next two wait out the 500ms stagger.
    expect(fixture.liveCalls()).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(fixture.liveCalls()).toBe(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(fixture.liveCalls()).toBe(3);
    vi.useRealTimers();
  });
});

describe('live monitor mode — honest states, teardown, and pause', () => {
  it('keeps focus on the named camera region when monitor Stop disappears without a saved photo', async () => {
    const item = cameraItem('live-only');
    item.camera.media = null;
    const fixture = monitorFixture({ items: [item], max: 1 });
    await boot(fixture);
    fixture.releaseAll();
    const card = cardFor('live-only'), stop = card.querySelector('[data-overview-live]');
    await vi.waitFor(() => expect(card.querySelector('[data-overview-live-badge]').hidden).toBe(false));
    stop.focus(); stop.click();
    expect(stop.hidden).toBe(true);
    expect(document.activeElement).toBe(card.querySelector('[data-overview-camera]'));
    expect(document.activeElement.getAttribute('aria-label')).toBe('Enclosure live-only camera');
  });

  it('falls one unreachable tile back to its snapshot while the rest of the wall keeps running, and does not retry it on a re-render', async () => {
    // cam-1 is unconfigured; the others succeed.
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1'), cameraItem('cam-2')], max: 3 });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(3));

    // Resolve cam-0 and cam-2 as frames; cam-1 as a fatal configuration error.
    const byUrl = url => url.includes('/api/cameras/cam-1/live');
    const resolvers = [...fixture.liveUrls];
    for (const url of resolvers) {
      if (byUrl(url)) fixture.release({ ok: false, status: 404, json: async () => ({ code: 'CAMERA_NOT_CONFIGURED', status: 'unavailable' }) });
      else fixture.release();
      await sleep(0);
    }

    await vi.waitFor(() => expect(cardFor('cam-1').querySelector('[data-overview-live-status]').textContent).toMatch(/not set up/i));
    expect(cardFor('cam-1').querySelector('[data-overview-live-badge]').hidden).toBe(true);
    expect(cardFor('cam-1').querySelector('[data-overview-snapshot-frame]').hidden).toBe(false);
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live-badge]').hidden).toBe(false));
    expect(cardFor('cam-2').querySelector('[data-overview-live-badge]').hidden).toBe(false);

    const settled = fixture.liveCalls();
    await loadOverview(fixture.ctx);
    await sleep(30);
    expect(fixture.liveCalls()).toBe(settled);
  });

  it('tears the wall down when the tab becomes hidden', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1')], max: 2 });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(2));
    fixture.releaseAll();
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));

    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Play live view'));
    expect(cardFor('cam-1').querySelector('[data-overview-live]').textContent).toBe('Play live view');
    const settled = fixture.liveCalls();
    await sleep(40);
    expect(fixture.liveCalls()).toBe(settled);
  });

  it('pauses from the Overview indicator and resumes the wall', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1')], max: 2 });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(2));
    fixture.releaseAll();
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    $('#btn-overview-monitor-toggle').click();
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Play live view'));
    expect($('#overview-monitor-text').textContent).toContain('paused');
    expect($('#btn-overview-monitor-toggle').textContent).toBe('Resume');
    expect($('#btn-overview-monitor-toggle').getAttribute('aria-pressed')).toBe('true');

    const paused = fixture.liveCalls();
    $('#btn-overview-monitor-toggle').click();
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(paused + 2));
    expect($('#btn-overview-monitor-toggle').textContent).toBe('Pause');
  });

  it('keeps a hand-stopped monitor tile stopped across a re-render and a same-setting activation, until resumed', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1')], max: 2 });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(2));
    fixture.releaseAll();
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    // Hand-stop cam-0: the monitor bookkeeping must remember it.
    const stop = cardFor('cam-0').querySelector('[data-overview-live]');
    stop.focus(); stop.click();
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Play live view'));
    expect(stop.hidden).toBe(true);
    expect(document.activeElement).toBe(cardFor('cam-0').querySelector('[data-overview-snapshot-frame] button'));

    // A grid re-render must not restart the hand-stopped tile.
    await loadOverview(fixture.ctx);
    await sleep(20);
    expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Play live view');
    expect(cardFor('cam-0').querySelector('[data-overview-live]').hidden).toBe(true);
    expect(fixture.liveCallsFor('cam-0')).toBe(1);

    // A fresh Overview activation with the same setting must not restart it either (contract:
    // a hand-stopped tile stays stopped until monitor mode is toggled or resumed).
    await startLiveMonitorMode(fixture.ctx);
    await sleep(20);
    expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Play live view');
    expect(fixture.liveCallsFor('cam-0')).toBe(1);

    // Resuming clears the hand-stop and starts it again.
    resumeLiveMonitorMode();
    await vi.waitFor(() => expect(fixture.liveCallsFor('cam-0')).toBe(2));
    expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Stop');
  });

  it('disabling the setting stops only the auto-started tiles and leaves a manually opened tile running', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1'), cameraItem('cam-2')], max: 2 });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(2)); // cam-0, cam-1 pending; cam-2 queued

    // Open cam-2 by hand while both auto-started slots are still held: a non-monitor session.
    cardFor('cam-2').querySelector('[data-overview-live]').click();
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(3));
    fixture.releaseFor('cam-2');
    await vi.waitFor(() => expect(cardFor('cam-2').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    // Free an auto-started slot; the pump skips cam-2 because it is already a live session.
    fixture.releaseFor('cam-0');
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live-badge]').hidden).toBe(false));
    expect(fixture.liveCallsFor('cam-2')).toBe(1);

    syncLiveMonitorMode(false);
    expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Play live view');
    expect(cardFor('cam-1').querySelector('[data-overview-live]').textContent).toBe('Play live view');
    // The manually opened tile survives.
    expect(cardFor('cam-2').querySelector('[data-overview-live]').textContent).toBe('Stop');
    expect(cardFor('cam-2').querySelector('[data-overview-live-badge]').hidden).toBe(false);
    expect($('#overview-monitor-bar').hidden).toBe(true);
  });

  it('re-enabling the setting restarts the wall after it was disabled', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1')], max: 2 });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(2));
    fixture.releaseAll();
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    syncLiveMonitorMode(false);
    expect($('#overview-monitor-bar').hidden).toBe(true);

    syncLiveMonitorMode(true);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(4));
    expect($('#overview-monitor-bar').hidden).toBe(false);
    expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Stop');
  });

  it('releases the ramp slot and starts the next tile when a stalled first frame times out', async () => {
    vi.useFakeTimers();
    try {
      const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1')], max: 1 });
      fixture.ctx.deps.liveFrameTimeoutMs = 30;
      await boot(fixture);

      // Only cam-0 starts (cap 1); its frame never resolves, so cam-1 must wait.
      expect(fixture.liveCalls()).toBe(1);
      expect(fixture.liveCallsFor('cam-0')).toBe(1);
      expect(fixture.liveCallsFor('cam-1')).toBe(0);
      await vi.advanceTimersByTimeAsync(29);
      expect(fixture.liveCalls()).toBe(1);
      expect(fixture.liveCallsFor('cam-1')).toBe(0);

      // The frame timeout aborts cam-0 and frees the slot, so cam-1 starts.
      await vi.advanceTimersByTimeAsync(1);
      expect(fixture.liveCalls()).toBe(2);
      expect(fixture.liveCallsFor('cam-1')).toBe(1);
      expect(cardFor('cam-0').querySelector('[data-overview-live-status]').textContent).toMatch(/did not respond/i);
    } finally {
      try {
        syncLiveMonitorMode(false);
        stopLiveCameraFeeds();
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('does not start a queued tile when the tab is hidden or the setting is off', async () => {
    const fixture = monitorFixture({ enabled: false });
    await boot(fixture);
    expect(fixture.liveCalls()).toBe(0);

    // Demo scope: enabling must not schedule.
    fixture.ctx.state.demoModeActive = true;
    syncLiveMonitorMode(true);
    expect(fixture.liveCalls()).toBe(0);

    // Hidden tab: the same guard holds.
    fixture.ctx.state.demoModeActive = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    scheduleMonitorFromGrid(fixture.ctx);
    expect(fixture.liveCalls()).toBe(0);

    // Visible again: the wall starts.
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    scheduleMonitorFromGrid(fixture.ctx);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBeGreaterThan(0));
  });
});

describe('live monitor mode — setting reads and wiring guards', () => {
  it('tolerates a missing context and shares one in-flight setting read', async () => {
    expect(await startLiveMonitorMode(null)).toBe(false);

    const fixture = monitorFixture({ enabled: true });
    // A second activation before the first read settles reuses the in-flight read.
    const first = startLiveMonitorMode(fixture.ctx);
    const second = startLiveMonitorMode(fixture.ctx);
    await Promise.all([first, second]);
    expect(fixture.ctx.deps.fetch.mock.calls.filter(([url]) => String(url) === '/api/live-monitor-mode')).toHaveLength(1);
  });

  it('treats an unreadable or failing setting read as disabled', async () => {
    const fixture = monitorFixture({ enabled: true });
    bindOverview(fixture.ctx);

    fixture.ctx.deps.fetch = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    expect(await startLiveMonitorMode(fixture.ctx)).toBe(false);
    expect($('#overview-monitor-bar').hidden).toBe(true);

    fixture.ctx.deps.fetch = vi.fn(async () => { throw new Error('down'); });
    expect(await startLiveMonitorMode(fixture.ctx)).toBe(false);

    // An OK response whose JSON body cannot be read is also treated as disabled.
    fixture.ctx.deps.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } }));
    expect(await startLiveMonitorMode(fixture.ctx)).toBe(false);
  });

  it('does not start the next tile while a stagger timer is still pending', async () => {
    vi.useFakeTimers();
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1')], max: 1, stagger: 500 });
    bindOverview(fixture.ctx);
    await startLiveMonitorMode(fixture.ctx);
    await loadOverview(fixture.ctx);
    expect(fixture.liveCalls()).toBe(1);

    // cam-0 settles before the stagger window elapses: the pump must still wait for the timer.
    fixture.releaseFor('cam-0');
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.liveCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(fixture.liveCalls()).toBe(2);
    vi.useRealTimers();
  });

  it('binds the live wiring once per root and ignores a toggle without an enclosure id', () => {
    const fixture = monitorFixture({ enabled: true });
    const root = document.getElementById('tab-overview');
    bindLiveCamera(fixture.ctx, root);
    bindLiveCamera(fixture.ctx, root);
    expect(root.dataset.liveCameraBound).toBe('true');

    const orphan = document.createElement('button');
    orphan.setAttribute('data-overview-live', '');
    root.appendChild(orphan);
    orphan.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(fixture.liveCalls()).toBe(0);
  });

  it('resumes the wall after a modal closes', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1')], max: 2 });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(2));
    fixture.releaseAll();
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    document.body.classList.add('modal-open');
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Play live view'));
    document.body.classList.remove('modal-open');
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(4));
    expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Stop');
  });

  it('opens camera settings from a tile shortcut and tears that tile down', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1')], max: 2 });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(2));
    fixture.releaseAll();
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    const settings = cardFor('cam-0').querySelector('[data-overview-live-settings]');
    expect(settings).not.toBeNull();
    settings.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(fixture.ctx.deps.switchActiveTerrarium).toHaveBeenCalledWith('cam-0'));
    expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Play live view');
  });

  it('ignores a settings shortcut without an id, a wired switch, or an accepted switch', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1')], max: 2 });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(2));
    fixture.releaseAll();
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    // No data-terrarium: nothing happens.
    const cam1Settings = cardFor('cam-1').querySelector('[data-overview-live-settings]');
    cam1Settings.removeAttribute('data-terrarium');
    cam1Settings.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(fixture.ctx.deps.switchActiveTerrarium).not.toHaveBeenCalled();

    // switchActiveTerrarium not wired: the tile still tears down but navigation stops.
    cam1Settings.setAttribute('data-terrarium', 'cam-1');
    fixture.ctx.deps.switchActiveTerrarium = undefined;
    cam1Settings.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(cardFor('cam-1').querySelector('[data-overview-live]').textContent).toBe('Play live view');

    // switchActiveTerrarium declines: navigation stops.
    fixture.ctx.deps.switchActiveTerrarium = vi.fn(async () => false);
    cardFor('cam-0').querySelector('[data-overview-live-settings]')
      .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(fixture.ctx.deps.switchActiveTerrarium).toHaveBeenCalledWith('cam-0'));
    expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Play live view');
    expect(fixture.ctx.deps.switchTab).not.toHaveBeenCalled();
  });

  it('frees a pending monitor slot without restarting when the tab hides', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1')], max: 1 });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(1)); // cam-0 pending, cam-1 queued

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));

    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live]').textContent).toBe('Play live view'));
    const settled = fixture.liveCalls();
    await sleep(30);
    expect(fixture.liveCalls()).toBe(settled);
  });
});

describe('live monitor mode — fixable-failure affordance survives re-sync (IR-08)', () => {
  it('keeps a failed tile’s honest status and usable Camera settings after a later tile settles and the bar updates', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1')], max: 2 });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(2));

    // cam-0 fails fatally with a fixable configuration fault; cam-1 stays pending.
    fixture.releaseFor('cam-0', { ok: false, status: 404, json: async () => ({ code: 'CAMERA_NOT_CONFIGURED', status: 'unavailable' }) });
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live-status]').textContent).toMatch(/not set up/i));

    const status = cardFor('cam-0').querySelector('[data-overview-live-status]');
    const settings = cardFor('cam-0').querySelector('[data-overview-live-settings]');
    const bar = cardFor('cam-0').querySelector('[data-overview-live-bar]');
    expect(status.hidden).toBe(false);
    expect(settings.hidden).toBe(false);
    expect(bar.hidden).toBe(false);

    // A later monitor tile settles: this runs the monitor bar re-sync that used to clobber cam-0.
    fixture.releaseFor('cam-1');
    await vi.waitFor(() => expect(cardFor('cam-1').querySelector('[data-overview-live-badge]').hidden).toBe(false));
    expect(status.textContent).toMatch(/not set up/i);
    expect(status.hidden).toBe(false);
    expect(settings.hidden).toBe(false);
    expect(bar.hidden).toBe(false);

    // Pause re-syncs the bar again; the fallback affordance must still survive.
    pauseLiveMonitorMode();
    expect(status.textContent).toMatch(/not set up/i);
    expect(status.hidden).toBe(false);
    expect(settings.hidden).toBe(false);
    expect(bar.hidden).toBe(false);

    // The shortcut stays usable: it opens the Owner camera settings for this enclosure.
    settings.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(fixture.ctx.deps.switchActiveTerrarium).toHaveBeenCalledWith('cam-0'));
    expect(fixture.ctx.deps.switchTab).toHaveBeenCalledWith('tab-settings');
  });
});

describe('live monitor mode — IR-08 gating', () => {
  it('keeps the monitor banner hidden until the Overview has finished loading', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0')], enabled: true, max: 1 });
    const base = fixture.ctx.deps.fetch;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    fixture.ctx.deps.fetch = vi.fn(async (url, init = {}) => {
      if (String(url).startsWith('/api/overview')) await gate;
      return base(url, init);
    });
    bindOverview(fixture.ctx);
    await startLiveMonitorMode(fixture.ctx);

    const loading = loadOverview(fixture.ctx);
    // The persisted setting is already on, but the grid is still loading: no banner yet.
    expect($('#overview-monitor-bar').hidden).toBe(true);

    release();
    await loading;
    expect($('#overview-monitor-bar').hidden).toBe(false);
  });

  it('hides the per-tile Play live view control while monitor mode is on and keeps Stop on live tiles', async () => {
    const fixture = monitorFixture({ items: [cameraItem('cam-0'), cameraItem('cam-1')], max: 2 });
    await boot(fixture);
    await vi.waitFor(() => expect(fixture.liveCalls()).toBe(2));
    fixture.releaseAll();
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    // A live auto-started tile keeps its Stop control.
    const toggle = cardFor('cam-0').querySelector('[data-overview-live]');
    expect(toggle.textContent).toBe('Stop');
    expect(toggle.hidden).toBe(false);

    // Pausing stops the wall; the auto-start owns the tile, so no Play live view control surfaces.
    pauseLiveMonitorMode();
    await vi.waitFor(() => expect(cardFor('cam-0').querySelector('[data-overview-live]').hidden).toBe(true));
    expect(cardFor('cam-1').querySelector('[data-overview-live]').hidden).toBe(true);
    expect(cardFor('cam-0').querySelector('[data-overview-live-bar]').hidden).toBe(true);

    // Turning monitor mode off returns the manual snapshot + Play live view behaviour.
    syncLiveMonitorMode(false);
    const restored = cardFor('cam-0').querySelector('[data-overview-live]');
    expect(restored.hidden).toBe(false);
    expect(restored.textContent).toBe('Play live view');
    expect(cardFor('cam-0').querySelector('[data-overview-live-bar]').hidden).toBe(true);
  });

  it('keeps the manual Play live view control visible when monitor mode is off', async () => {
    const fixture = monitorFixture({ enabled: false });
    await boot(fixture);

    const toggle = cardFor('cam-0').querySelector('[data-overview-live]');
    expect(toggle.hidden).toBe(false);
    expect(toggle.textContent).toBe('Play live view');
    expect(cardFor('cam-0').querySelector('[data-overview-live-bar]').hidden).toBe(true);
  });
});

describe('live monitor mode — direct API', () => {
  it('pause and resume helpers are no-ops without the setting enabled', () => {
    const fixture = monitorFixture({ enabled: false });
    bindOverview(fixture.ctx);
    pauseLiveMonitorMode();
    resumeLiveMonitorMode();
    expect(fixture.liveCalls()).toBe(0);
  });
});
