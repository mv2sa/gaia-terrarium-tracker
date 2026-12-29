import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindTimelapseControls } from '../../public/app/features/core/timelapse-controls.js';
import { init as initRenderStatus, checkRenderStatus } from '../../public/app/features/core/render-status.js';
import { init as initPlayer } from '../../public/app/features/core/timelapse-player.js';
import { init as initUi, showToast } from '../../public/app/core/ui-primitives.js';

const fragment = readFileSync('public/html/11-tab-settings-sensors-sighting-timelapse.html', 'utf8');
const element = id => document.getElementById(id);
let controller;
let ctx;
let ports;
let status;

function expectActionLocalStatus(message) {
  const region = element('timelapse-render-status');
  expect(region.hidden).toBe(false);
  expect(region.textContent).toBe(message);
  expect(element('btn-generate-timelapse').nextElementSibling).toBe(region);
  expect(region.nextElementSibling).toBe(element('timelapse-storage-recovery'));
  expect(document.querySelectorAll('#timelapse-render-status')).toHaveLength(1);
  expect(region.getAttribute('role')).toBe('status');
}

beforeEach(() => {
  document.body.innerHTML = fragment;
  controller = new AbortController();
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  ctx = { state: { activeTerrarium: 'custom-pond', terrariumsRegistry: [{ id: 'custom-pond' }] } };
  ports = {
    apiPathForTerrarium: (url, id) => `${url}${url.includes('?') ? '&' : '?'}terrarium=${id}`,
    getActiveTerrarium: () => ({ has_camera: true }),
    getTerrariumName: () => 'Custom Pond',
    showToast: vi.fn(),
    showConfirmDialog: vi.fn(),
    checkRenderStatus,
    reloadTimelapsePlayer: vi.fn()
  };
  initPlayer(ctx);
  initRenderStatus(ctx, ports, { signal: controller.signal });
  bindTimelapseControls(ctx, ports, { signal: controller.signal });
  status = { status: 'idle', videoExists: true, videoUrl: '/saved-fixture.mp4' };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ videos: [] }) })));
});

afterEach(() => {
  controller.abort();
  vi.useRealTimers();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Timelapse errors in the actual Settings fragment', () => {
  it.each([
    [320, 40, 240, 1, 'ltr'],
    [390, 40, 310, 6, 'ltr'],
    [390, 40, 310, 18, 'rtl'],
    [1280, 215, 850, 1, 'ltr']
  ])('uses the content grid at %ipx (inset %i, width %i, %i notices, %s)', (width, left, size, count, direction) => {
    vi.useFakeTimers();
    const cache = element('timelapse-quality-cache');
    cache.hidden = false;
    const row = cache.querySelector('.timelapse-quality-cache-row');
    row.style.setProperty('--space-2', '8px');
    const reload = element('btn-reload-timelapse');
    element('timelapse-player-card').hidden = false;
    reload.focus();
    const hub = document.createElement('div');
    hub.id = hub.className = 'toast-container';
    hub.style.direction = direction;
    document.body.append(hub);
    initUi({ ...ctx, deps: { document, window } });
    ports.showToast.mockImplementation(showToast);
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('innerHeight', 844);
    let y = 687;
    const box = (node, top, height) => {
      node.getBoundingClientRect = () => new DOMRect(left, y + top, size, height);
    };
    box(cache, -21, 160);
    box(row, 0, 118);
    box(element('timelapse-ffmpeg-note'), -97, 36);
    box(reload, -217, 44);
    hub.getBoundingClientRect = () => new DOMRect(left, 779, size, 45);
    Object.defineProperties(hub, {
      clientHeight: { value: 45 }, scrollHeight: { value: count * 55 - 10 }
    });
    for (let i = 0; i < count; i++) {
      reload.click();
      Object.defineProperty(hub.lastElementChild, 'offsetHeight', { value: 45 });
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
    }
    expect(hub.querySelectorAll('[role=status]')).toHaveLength(count);
    expect(hub.lastElementChild.textContent).toBe('Timelapse player reloaded.');
    expect(hub.style.inlineSize).toBe(`${size}px`);
    expect(hub.style.insetInlineEnd).toBe(direction === 'rtl' ? `${left}px` : `calc(100% - ${left + size}px)`);
    expect(hub.style.bottom).toContain('679px');
    expect(hub.style.maxBlockSize).toBe('45px');
    expect(hub.hasAttribute('data-toast-docked')).toBe(true);
    expect(hub.scrollTop).toBe(hub.scrollHeight - 45);
    y -= 84;
    hub.scrollTop = 0;
    window.dispatchEvent(new Event('scroll'));
    expect(hub.style.bottom).toContain('595px');
    expect(hub.scrollTop).toBe(0);
    expect(document.activeElement).toBe(reload);
    cache.hidden = true;
    window.dispatchEvent(new Event('resize'));
    expect(hub.hasAttribute('data-toast-docked')).toBe(false);
    expect(hub.style.inlineSize).toBe('');
    expect(hub.style.insetInlineEnd).toBe('');
    vi.advanceTimersByTime(4300);
  });

  it.each(['initial', 'scrollbar'])('keeps a wrapped notice clear of the divider, note, warning and focus (%s)', cause => {
    vi.useFakeTimers();
    const cache = element('timelapse-quality-cache');
    cache.hidden = false;
    const row = cache.querySelector('.timelapse-quality-cache-row');
    row.style.setProperty('--space-2', '8px');
    const reload = element('btn-reload-timelapse');
    element('timelapse-player-card').hidden = false;
    reload.focus();
    const hub = document.createElement('div');
    hub.id = 'toast-container';
    hub.style.setProperty('--space-5', '20px');
    document.body.append(hub);
    initUi({ ...ctx, deps: { document, window } });
    vi.stubGlobal('innerHeight', 844);
    for (const [node, y, height] of [
      [row, 687, 118], [cache, 666, 139], [element('timelapse-ffmpeg-note'), 580, 46],
      [element('link-ffmpeg-list'), 520, 44], [element('timelapse-playback-status'), 458, 46],
      [reload, 398, 44], [hub, 724, 100]
    ]) node.getBoundingClientRect = () => new DOMRect(40, y, 240, height);
    const count = cause === 'scrollbar' ? 6 : 1;
    for (let i = 0; i < count; i++) showToast('Long message '.repeat(6));
    Object.defineProperty(hub.lastElementChild, 'offsetHeight', {
      get: () => cause === 'initial' || hub.style.maxBlockSize ? 100 : 45
    });
    Object.defineProperty(hub, 'clientHeight', { get: () => Math.min(100, parseFloat(hub.style.maxBlockSize) || 100) });
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
    expect(hub.hasAttribute('data-toast-docked')).toBe(false);
    expect(hub.style.bottom).toContain('390px');
    expect(document.activeElement).toBe(reload);
    vi.advanceTimersByTime(4300);
    expect(hub.style.inlineSize).toBe('');
  });

  it('clears the cache action on publication and reflow without moving focus or shortening the notice', () => {
    vi.useFakeTimers();
    const cache = element('timelapse-quality-cache');
    cache.hidden = false;
    const row = cache.querySelector('.timelapse-quality-cache-row');
    const reload = element('btn-reload-timelapse');
    element('timelapse-player-card').hidden = false;
    reload.focus();
    const hub = document.createElement('div');
    hub.id = 'toast-container';
    document.body.append(hub);
    initUi({ ...ctx, deps: { document, window } });
    ports.showToast.mockImplementation(showToast);
    let y = 690;
    row.style.setProperty('--space-2', '8px');
    row.getBoundingClientRect = () => new DOMRect(40, y, 310, 115);
    reload.getBoundingClientRect = () => new DOMRect(254, 470, 96, 44);
    hub.getBoundingClientRect = () => new DOMRect(146, 779, 224, 45);
    document.body.insertAdjacentHTML('beforeend', '<style>#toast-container { bottom: 20px; }</style>');
    const scroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    reload.click();
    const notice = hub.lastElementChild;
    Object.defineProperty(notice, 'offsetHeight', { value: 45 });
    Object.defineProperty(hub, 'clientHeight', { value: 45 });
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
    expect(notice.textContent).toBe('Timelapse player reloaded.');
    expect(element('btn-clear-timelapse-quality-cache').closest('[hidden]')).toBeNull();
    expect(hub.style.bottom).toContain('682px');
    y = 300;
    window.dispatchEvent(new Event('resize'));
    expect(hub.style.bottom).toBe('');
    y = 731;
    window.dispatchEvent(new Event('scroll'));
    expect(hub.style.bottom).toContain('723px');
    expect(document.activeElement).toBe(reload);
    expect(scroll).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3999);
    expect(notice.isConnected).toBe(true);
    vi.advanceTimersByTime(301);
    expect(notice.isConnected).toBe(false);
    expect(hub.style.bottom).toBe('');
  });

  it('keeps an undated latest failure through idle refresh and replaces it with the next source', async () => {
    const player = element('timelapse-player');
    const playback = element('timelapse-playback-status');
    const refresh = async () => {
      fetch.mockResolvedValueOnce({ ok: true, json: async () => status });
      await checkRenderStatus({ verifyRestore: true });
    };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
    await refresh();
    const original = player.src;
    player.dispatchEvent(new Event('error'));
    const failure = playback.firstChild;
    clock.mockReturnValue(200);
    await refresh();
    expect(player.src).toBe(original);
    expect(playback.firstChild).toBe(failure);
    status.videoUrl = '/another.mp4';
    await refresh();
    expect(player.src).not.toBe(original);
    expect(playback.textContent).toBe('');
    player.dispatchEvent(new Event('error'));
    expect(playback.textContent).toContain('Try Open or Download');
    expect(playback.firstChild).not.toBe(failure);
    expect(ports.showToast).not.toHaveBeenCalled();
  });

  it.each(['version', 'videoUrl'])('keeps a saved failure across matching reads and retires changed %s and late events', async field => {
    const player = element('timelapse-player');
    const local = element('timelapse-playback-status');
    const select = element('timelapse-video-select');
    const saved = { filename: 'older.mp4', videoUrl: '/older.mp4', version: '1', size: 123 };
    const refresh = async () => {
      fetch.mockResolvedValueOnce({ ok: true, json: async () => status })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ videos: [saved] }) });
      await checkRenderStatus({ verifyRestore: true });
    };
    await refresh();
    player.dispatchEvent(new Event('error'));
    const latest = local.firstChild;
    select.value = saved.filename;
    select.dispatchEvent(new Event('change'));
    expect(local.textContent).toBe('');
    player.dispatchEvent(new Event('error'));
    const failure = local.firstChild;
    expect(failure).not.toBe(latest);
    expect(local.textContent).toContain('Try Open or Download');
    const source = player.src;
    await refresh();
    expect(local.firstChild).toBe(failure);
    expect(player.src).toBe(source);
    expect(element('link-watch-timelapse').href).toBe(source);
    expect(element('link-download-timelapse').href).toBe(source);
    expect(element('btn-reload-timelapse').disabled).toBe(false);
    saved[field] = 'replacement';
    fetch.mockImplementation(() => new Promise(() => {}));
    await refresh();
    player.dispatchEvent(new Event('error'));
    expect(player.hasAttribute('src')).toBe(false);
    expect(local.textContent).toBe('');
    expect(ports.showToast).not.toHaveBeenCalled();
  });

  it('keeps one initially hidden live region immediately after Generate and before progress, player and downloads', () => {
    const region = element('timelapse-render-status');
    expect(region.hidden).toBe(true);
    expect(region.textContent).toBe('');
    expect(region.getAttribute('role')).toBe('status');
    expect(document.querySelectorAll('#timelapse-render-status')).toHaveLength(1);
    expect([...document.querySelector('.timelapse-actions-stack').children].map(node => node.id)).toEqual([
      'btn-generate-timelapse', 'timelapse-render-status', 'timelapse-storage-recovery', 'timelapse-progress-container',
      'timelapse-player-card', 'timelapse-playback-status', 'link-ffmpeg-list', 'timelapse-ffmpeg-note'
    ]);
    expect(document.querySelector('.timelapse-status-footer')).toBeNull();
  });

  it.each(['latest', 'saved'])('primes %s playback independently before loading and retrying', async source => {
    const player = element('timelapse-player');
    const playback = element('timelapse-playback-status');
    const loads = [];
    player.load.mockImplementation(() => {
      if (player.src) loads.push([playback?.role, playback?.hidden, playback?.textContent]);
    });
    fetch.mockResolvedValueOnce({ ok: true, json: async () => status });
    await checkRenderStatus();
    if (source === 'saved') {
      const select = element('timelapse-video-select');
      select.add(new Option('Older', 'older.mp4', true, true));
      select.dispatchEvent(new Event('change'));
    }
    expect(loads.at(-1)).toEqual(['status', false, '']);
    player.dispatchEvent(new Event('error'));
    expect(playback.textContent).toContain('Try Open or Download');
    playback.hidden = true;
    ports.reloadTimelapsePlayer.mockImplementation(() => player.load());
    element('btn-reload-timelapse').click();
    expect(loads.at(-1)).toEqual(['status', false, '']);
    player.dispatchEvent(new Event('error'));
    expect(playback.textContent).toContain('Try Open or Download');
    player.dispatchEvent(new Event('loadedmetadata'));
    expect(playback.textContent).toBe('');
  });

  it.each([401, 403, 404, 503, 'account'])('retires playback on lost authority or scope (%s)', async loss => {
    fetch.mockResolvedValueOnce({ ok: true, json: async () => status });
    await checkRenderStatus();
    const player = element('timelapse-player');
    player.dispatchEvent(new Event('error'));
    expect(element('timelapse-playback-status').textContent).toContain('Try Open or Download');
    const held = Promise.withResolvers();
    fetch.mockReturnValueOnce(held.promise);
    const refresh = checkRenderStatus();
    if (loss === 'account') ctx.state.auth = { userId: 'changed' };
    held.resolve(loss === 'account' ? { ok: true, json: async () => status }
      : { ok: false, status: loss, json: async () => ({ code: 'REGISTRY_UNAVAILABLE' }) });
    await refresh;
    expect(element('timelapse-player-card').hidden).toBe(true);
    expect(element('link-watch-timelapse').hasAttribute('href')).toBe(false);
    expect(element('link-download-timelapse').hasAttribute('href')).toBe(false);
    player.dispatchEvent(new Event('error'));
    expect(element('timelapse-playback-status').textContent).toBe('');
  });

  it.each(['rejection', 'network'])('shows %s at the action, preserves saved media and replaces stale errors on retry', async outcome => {
    fetch.mockResolvedValueOnce({ ok: true, json: async () => status });
    await checkRenderStatus();
    const player = element('timelapse-player');
    const priorUrl = player.src;
    const priorDownload = element('link-download-timelapse').href;
    if (outcome === 'network') fetch.mockRejectedValueOnce(new Error('Fixture connection failed'));
    else fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ message: 'Render queue full. Please try again.' }) });
    element('btn-generate-timelapse').click();
    const message = outcome === 'network' ? 'Error starting timelapse render.' : 'Render queue full. Please try again.';
    await vi.waitFor(() => expectActionLocalStatus(message));
    expect(element('timelapse-player-card').hidden).toBe(false);
    expect(player.src).toBe(priorUrl);
    expect(element('link-download-timelapse').href).toBe(priorDownload);
    expect(element('btn-generate-timelapse').disabled).toBe(false);
    expect(element('timelapse-mode').disabled).toBe(false);
    document.querySelector('.timelapse-speed-btn[data-speed="2"]').click();
    expect(player.playbackRate).toBe(2);

    let resolveRetry;
    fetch.mockImplementationOnce(() => new Promise(resolve => { resolveRetry = resolve; }));
    element('btn-generate-timelapse').click();
    expectActionLocalStatus('Contacting render server...');
    expect(element('timelapse-render-status').style.color).toBe('var(--text-secondary)');
    resolveRetry({ ok: false, json: async () => ({ message: 'Retry rejected by fixture.' }) });
    await vi.waitFor(() => expectActionLocalStatus('Retry rejected by fixture.'));
    expect(fetch.mock.calls.every(([url]) => new URL(url, 'http://localhost').searchParams.get('terrarium') === 'custom-pond')).toBe(true);
  });

  it('places an asynchronous render failure above the retained player and unlocks generation', async () => {
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'rendering', pct: 25 }) });
    await checkRenderStatus();
    expect(element('timelapse-progress-container').hidden).toBe(false);
    status = { ...status, status: 'error', error: 'Encoder failed. Please try again.' };
    fetch.mockResolvedValueOnce({ ok: true, json: async () => status });
    await checkRenderStatus();
    expectActionLocalStatus('Error: Encoder failed. Please try again.');
    expect(element('timelapse-progress-container').hidden).toBe(true);
    expect(element('timelapse-player-card').hidden).toBe(false);
    expect(element('timelapse-player').src).toContain('/saved-fixture.mp4');
    expect(element('btn-generate-timelapse').disabled).toBe(false);
    expect(element('timelapse-mode').disabled).toBe(false);
    expect(ctx.state.checkRenderInterval).toBeNull();
  });
});
