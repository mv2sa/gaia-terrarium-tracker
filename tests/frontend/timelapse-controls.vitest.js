import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindTimelapseControls,
  setTimelapseControlsLocked,
  isTimelapseControlsLocked,
  syncFilterControls
} from '../../public/app/features/core/timelapse-controls.js';
import { blockingReasons } from '../../public/app/core/unload-guard.js';
import { showToast } from '../../public/app/core/ui-primitives.js';
import { init as initRenderStatus } from '../../public/app/features/core/render-status.js';
import { init as initPlayer, updateTimelapsePlayer } from '../../public/app/features/core/timelapse-player.js';

describe('features/core/timelapse-controls', () => {
  let ctx;
  let ports;
  let abortController;

  function setupDOM() {
    document.body.innerHTML = `
      <div id="timelapse-controls-container">
        <select id="timelapse-mode">
          <option value="daily-best">Daily Best</option>
          <option value="all">All Photos</option>
        </select>
        <select id="timelapse-output">
          <option value="mp4" selected>MP4</option>
        </select>
        <input id="timelapse-downscale-hd" type="checkbox">
        <input id="timelapse-crossfade" type="checkbox">
        <a id="link-ffmpeg-list">FFmpeg list</a>

        <div id="timelapse-threshold-controls" hidden>
          <input id="timelapse-dark-enabled" type="checkbox" checked>
          <input id="timelapse-dark-threshold" type="range" value="35">
          <span id="timelapse-dark-value">35</span>

          <input id="timelapse-blur-enabled" type="checkbox" checked>
          <input id="timelapse-blur-threshold" type="range" value="35">
          <span id="timelapse-blur-value">35</span>

          <input id="timelapse-condensation-enabled" type="checkbox" checked>
          <input id="timelapse-condensation-threshold" type="range" value="25">
          <span id="timelapse-condensation-value">25</span>
        </div>
        <div id="timelapse-auto-quality-note">Auto quality active</div>

        <input id="timelapse-start-date" type="date">
        <input id="timelapse-end-date" type="date">
        <input id="timelapse-start-time" type="time">
        <input id="timelapse-end-time" type="time">

        <button id="btn-generate-timelapse">🎬 Generate Timelapse Video</button>
        <button id="btn-cancel-timelapse">⏹️ Cancel Generation</button>
        <button id="btn-reload-timelapse">🔄 Reload Player</button>
        <span id="timelapse-render-status" hidden></span>
        <span id="timelapse-playback-status" role="status"></span>

        <button class="timelapse-speed-btn" data-speed="1">1x</button>
        <button class="timelapse-speed-btn" data-speed="2">2x</button>
        <button class="timelapse-speed-btn" data-speed="0">0x</button>

        <video id="timelapse-player" src="/synthetic.mp4"></video>
      </div>
    `;
  }

  function setupPriorClip() {
    document.getElementById('timelapse-controls-container').insertAdjacentHTML('beforeend', `
      <div id="timelapse-player-card"><div class="timelapse-player-shell"></div>
        <strong id="timelapse-player-title"></strong><span id="timelapse-player-meta"></span>
        <div id="timelapse-source-coverage"></div>
        <select id="timelapse-video-select"><option value="">Latest timelapse</option><option value="timelapse_saved.mp4">Saved clip</option></select>
      </div><a id="link-watch-timelapse"></a><a id="link-download-timelapse"></a>`);
    document.querySelector('.timelapse-player-shell').append(document.getElementById('timelapse-player'));
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    initPlayer(ctx);
    const coverage = {
      clock: 'camera_filename_wall_time', requested: { startDate: '2026-10-01', endDate: '2026-10-05', startMinute: 480, endMinute: 1200 },
      available: { count: 20, firstTimestamp: '2026-09-30T08:00', lastTimestamp: '2026-10-06T20:00', unknownTimestampCount: 0 },
      selected: { count: 2, firstTimestamp: '2026-10-01T08:15', lastTimestamp: '2026-10-05T17:40', unknownTimestampCount: 0 },
      excludedRange: 10, encodedFrameCount: 60
    };
    updateTimelapsePlayer('/prior-fixture.mp4', { mtime: '2026-10-06T12:00:00Z', size: 1024 }, false, '/prior-poster.svg', coverage);
    document.getElementById('timelapse-video-select').value = 'timelapse_saved.mp4';
    document.querySelector('#timelapse-source-coverage details').open = true;
    const range = { 'timelapse-start-date': '2026-10-01', 'timelapse-end-date': '2026-10-05', 'timelapse-start-time': '08:00', 'timelapse-end-time': '20:00' };
    for (const [id, value] of Object.entries(range)) document.getElementById(id).value = value;
    const snapshot = () => ({
      hidden: document.getElementById('timelapse-player-card').hidden,
      src: document.getElementById('timelapse-player').getAttribute('src'),
      poster: document.getElementById('timelapse-player').getAttribute('poster'),
      coverage: document.getElementById('timelapse-source-coverage').innerHTML,
      savedChoice: document.getElementById('timelapse-video-select').value,
      range: Object.fromEntries(Object.keys(range).map(id => [id, document.getElementById(id).value]))
    });
    return { snapshot, coverage };
  }

  beforeEach(() => {
    setupDOM();
    abortController = new AbortController();
    ports = {
      apiPathForTerrarium: vi.fn((path, tId) => `${path}?terrarium=${tId || 'default'}`),
      getActiveTerrarium: vi.fn(() => ({ id: 'default', has_camera: true })),
      getTerrariumName: vi.fn(() => 'Main Tank'),
      showToast: vi.fn(),
      showConfirmDialog: vi.fn(async () => true),
      checkRenderStatus: vi.fn(),
      reloadTimelapsePlayer: vi.fn()
    };
    ctx = {
      state: { activeTerrarium: 'tank-1', timelapseRendering: false, timelapseControlsLocked: false },
      deps: ports
    };
    initPlayer(ctx);
  });

  afterEach(() => {
    abortController.abort();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('validates all required ports at bind time and throws TypeError when any is missing', () => {
    const required = [
      'apiPathForTerrarium',
      'getActiveTerrarium',
      'getTerrariumName',
      'showToast',
      'showConfirmDialog',
      'checkRenderStatus',
      'reloadTimelapsePlayer'
    ];
    for (const name of required) {
      const incomplete = { ...ports, [name]: undefined };
      expect(() => bindTimelapseControls(ctx, incomplete)).toThrow(
        new RegExp(`timelapse-controls: missing required port ${name}`)
      );
    }
  });

  it('returns immediately without binding if signal is already aborted', () => {
    const abortedSignal = AbortSignal.abort();
    bindTimelapseControls(ctx, ports, { signal: abortedSignal });
    const btn = document.getElementById('btn-generate-timelapse');
    btn.click();
    expect(ports.showToast).not.toHaveBeenCalled();
  });

  it('resets lock state and cleans up on signal abort', () => {
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    setTimelapseControlsLocked(true, ctx.state);
    expect(isTimelapseControlsLocked(ctx.state)).toBe(true);

    abortController.abort();
    expect(isTimelapseControlsLocked(ctx.state)).toBe(false);
  });

  it('maintains independent state between multiple caller state objects', () => {
    const stateA = { timelapseControlsLocked: false };
    const stateB = { timelapseControlsLocked: false };

    setTimelapseControlsLocked(true, stateA);
    expect(isTimelapseControlsLocked(stateA)).toBe(true);
    expect(isTimelapseControlsLocked(stateB)).toBe(false);

    setTimelapseControlsLocked(false, stateA);
    expect(isTimelapseControlsLocked(stateA)).toBe(false);
    expect(isTimelapseControlsLocked(stateB)).toBe(false);

    // Fallback to canonical appState when state argument is omitted
    setTimelapseControlsLocked(true);
    expect(isTimelapseControlsLocked()).toBe(true);
    setTimelapseControlsLocked(false);
    expect(isTimelapseControlsLocked()).toBe(false);
  });

  it('captures frozen services at bind time and ignores subsequent mutations to ports object', () => {
    const mutablePorts = { ...ports, showToast: vi.fn(), reloadTimelapsePlayer: vi.fn() };
    bindTimelapseControls(ctx, mutablePorts, { signal: abortController.signal });

    const originalReload = mutablePorts.reloadTimelapsePlayer;
    const originalToast = mutablePorts.showToast;

    // Mutate ports object after binding
    mutablePorts.reloadTimelapsePlayer = vi.fn();
    mutablePorts.showToast = vi.fn();

    const reloadBtn = document.getElementById('btn-reload-timelapse');
    reloadBtn.click();

    expect(originalReload).toHaveBeenCalled();
    expect(originalToast).toHaveBeenCalledWith('Timelapse player reloaded.', 'info');
    expect(mutablePorts.reloadTimelapsePlayer).not.toHaveBeenCalled();
    expect(mutablePorts.showToast).not.toHaveBeenCalled();
  });

  it('does not neutralize newer binding unload guard when older binding aborts', () => {
    const controller1 = new AbortController();
    const controller2 = new AbortController();
    const ctx1 = { state: { timelapseRendering: true } };
    const ctx2 = { state: { timelapseRendering: true } };

    bindTimelapseControls(ctx1, ports, { signal: controller1.signal });
    bindTimelapseControls(ctx2, ports, { signal: controller2.signal });
    setTimelapseControlsLocked(true, ctx2.state);

    expect(blockingReasons()).toContain('timelapse-render');

    // Abort older binding: must not neutralize newer binding 2
    controller1.abort();
    expect(blockingReasons()).toContain('timelapse-render');
    expect(document.getElementById('timelapse-output').disabled).toBe(true);
    expect(document.getElementById('timelapse-controls-container').getAttribute('aria-busy')).toBe('true');

    // Abort newer binding: now neutralized
    controller2.abort();
    expect(blockingReasons()).not.toContain('timelapse-render');
  });

  it('blocks render and warns if camera is not configured for active terrarium', async () => {
    ports.getActiveTerrarium.mockReturnValue({ has_camera: false, camera_prefix: '' });
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });

    const btn = document.getElementById('btn-generate-timelapse');
    btn.click();

    expect(ports.showToast).toHaveBeenCalledWith('Camera not configured for Main Tank yet.', 'error');
    expect(btn.disabled).toBe(true);
    expect(btn.innerHTML).toBe('<span class="icon ph ph-film-slate" aria-hidden="true"></span> Generate Timelapse Video');
  });

  it('allows render when camera is configured via camera_prefix even if has_camera is false', async () => {
    ports.getActiveTerrarium.mockReturnValue({ has_camera: false, camera_prefix: 'cam1_' });
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });

    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ status: 'started' })
    }));
    vi.stubGlobal('fetch', fetchMock);

    const btn = document.getElementById('btn-generate-timelapse');
    btn.click();

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  it('validates start and end dates', async () => {
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    document.getElementById('timelapse-start-date').value = '2026-10-05';
    document.getElementById('timelapse-end-date').value = '2026-10-01';

    const btn = document.getElementById('btn-generate-timelapse');
    btn.click();

    expect(document.querySelector('.field-error').textContent).toBe('Start date must be on or before the end date.');
    expect(ports.showToast).toHaveBeenCalledWith('Check the highlighted range fields.', 'error');
  });

  it('keeps the focused date clear of a non-overflowing alert stack until expiry', async () => {
    const ui = await import('../../public/app/core/ui-primitives.js');
    const hub = document.createElement('div');
    hub.id = 'toast-container';
    document.body.append(hub);
    ui.init(ctx);
    bindTimelapseControls(ctx, { ...ports, showToast: ui.showToast }, { signal: abortController.signal });
    const start = document.getElementById('timelapse-start-date');
    const end = document.getElementById('timelapse-end-date');
    start.value = '2026-10-05';
    end.value = '2026-10-01';
    const stack = new DOMRect(34, 365, 266, 375);
    hub.getBoundingClientRect = () => stack;
    for (const key of ['scrollHeight', 'clientHeight']) Object.defineProperty(hub, key, { value: stack.height });
    for (const field of [start, end]) field.style.setProperty('--space-2', '8px');
    start.getBoundingClientRect = () => new DOMRect(57, 430, 206, 44);
    end.getBoundingClientRect = () => new DOMRect(57, 556, 206, 44);
    const scroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      document.getElementById('btn-generate-timelapse').click();
      Object.defineProperty(hub.lastElementChild, 'offsetHeight', { value: 45 });
      expect(document.activeElement).toBe(start);
      for (const field of [start, end, start]) {
        field.focus();
        vi.advanceTimersToNextFrame();
        const space = stack.bottom - field.getBoundingClientRect().bottom - 8;
        expect(hub.style.maxBlockSize).toContain(`${space}px`);
        expect(hub.querySelectorAll('[role=alert]')).toHaveLength(1);
        expect(document.activeElement).toBe(field);
      }
      vi.advanceTimersByTime(4300);
      expect(hub.childElementCount).toBe(0);
      expect(hub.style.maxBlockSize).toBe('');
      expect(start.getAttribute('aria-invalid')).toBe('true');
      expect(document.activeElement).toBe(start);
      expect(scroll).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('validates start and end times', async () => {
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    document.getElementById('timelapse-start-time').value = '18:00';
    document.getElementById('timelapse-end-time').value = '09:00';

    const btn = document.getElementById('btn-generate-timelapse');
    btn.click();

    expect(document.querySelector('.field-error').textContent).toBe('Start time must be on or before the end time.');
    expect(ports.showToast).toHaveBeenCalledWith('Check the highlighted range fields.', 'error');
  });

  it('successfully triggers render, updates status and calls checkRenderStatus', async () => {
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    document.getElementById('timelapse-mode').value = 'all';
    document.getElementById('timelapse-start-date').value = '2026-10-01';
    document.getElementById('timelapse-end-date').value = '2026-10-05';
    document.getElementById('timelapse-start-time').value = '08:00';
    document.getElementById('timelapse-end-time').value = '20:00';

    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ status: 'started' })
    }));
    vi.stubGlobal('fetch', fetchMock);

    const btn = document.getElementById('btn-generate-timelapse');
    btn.click();

    const statusEl = document.getElementById('timelapse-render-status');
    expect(statusEl.hidden).toBe(false);
    expect(statusEl.textContent).toBe('Contacting render server...');

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, req] = fetchMock.mock.calls[0];
    expect(url).toContain('/api/timelapse/render?terrarium=tank-1');
    const body = JSON.parse(req.body);
    expect(body.mode).toBe('all');
    expect(body.stabilize).toBe(true);
    expect(body.startDate).toBe('2026-10-01');
    expect(body.endDate).toBe('2026-10-05');
    expect(body.startTime).toBe('08:00');
    expect(body.endTime).toBe('20:00');

    await vi.waitFor(() => {
      expect(ports.showToast).toHaveBeenCalledWith('Timelapse generation started!', 'info');
      expect(ports.checkRenderStatus).toHaveBeenCalled();
    });
  });

  it('handles render failure from server response with and without statusEl', async () => {
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    const fetchMock = vi.fn(async () => ({
      ok: false,
      json: async () => ({ message: 'Render queue full' })
    }));
    vi.stubGlobal('fetch', fetchMock);

    const btn = document.getElementById('btn-generate-timelapse');
    btn.click();

    await vi.waitFor(() => {
      expect(ports.showToast).toHaveBeenCalledWith('Render queue full', 'error');
    });
    const statusEl = document.getElementById('timelapse-render-status');
    expect(statusEl.textContent).toBe('Render queue full');
    expect(btn.disabled).toBe(false);
    expect(btn.innerHTML).toBe('<span class="icon ph ph-film-slate" aria-hidden="true"></span> Generate Timelapse Video');

    // Without status element in DOM
    statusEl.remove();
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ message: 'Second error' })
    });
    btn.click();
    await vi.waitFor(() => {
      expect(ports.showToast).toHaveBeenCalledWith('Second error', 'error');
    });
  });

  it('does not broaden or retry an explicit range after a structured 400', async () => {
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    document.getElementById('timelapse-start-date').value = '2026-10-01';
    document.getElementById('timelapse-end-date').value = '2026-10-05';
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ message: 'The requested range is invalid.' }) })));
    document.getElementById('btn-generate-timelapse').click();
    await vi.waitFor(() => expect(document.getElementById('timelapse-render-status').textContent).toBe('The requested range is invalid.'));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ startDate: '2026-10-01', endDate: '2026-10-05' });
    expect(ports.checkRenderStatus).not.toHaveBeenCalled();
    expect(document.getElementById('timelapse-start-date').value).toBe('2026-10-01');
    expect(document.getElementById('timelapse-end-date').value).toBe('2026-10-05');
    expect(document.getElementById('btn-generate-timelapse').disabled).toBe(false);
  });

  it.each([400, 409, 503, 'network'])('preserves the prior clip before and after a rejected start (%s)', async outcome => {
    const { snapshot } = setupPriorClip();
    const before = snapshot();
    expect(before.hidden).toBe(false);
    expect(before.coverage).toContain('2 of 20');
    expect(before.poster).toContain('/prior-poster.svg');
    let resolveRequest;
    let rejectRequest;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve, reject) => { resolveRequest = resolve; rejectRequest = reject; })));
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    document.getElementById('btn-generate-timelapse').click();
    expect(snapshot()).toEqual(before);
    expect(isTimelapseControlsLocked(ctx.state)).toBe(true);
    if (outcome === 'network') rejectRequest(new Error('Fixture connection failed'));
    else resolveRequest({ ok: false, status: outcome, json: async () => ({ message: 'Render start rejected.' }) });
    const expectedMessage = outcome === 'network' ? 'Error starting timelapse render.' : 'Render start rejected.';
    await vi.waitFor(() => expect(document.getElementById('timelapse-render-status').textContent).toBe(expectedMessage));
    expect(snapshot()).toEqual(before);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ startDate: '2026-10-01', endDate: '2026-10-05', startTime: '08:00', endTime: '20:00' });
    expect(ports.checkRenderStatus).not.toHaveBeenCalled();
    expect(document.getElementById('timelapse-render-status').hidden).toBe(false);
    expect(document.getElementById('btn-generate-timelapse').disabled).toBe(false);
    expect(isTimelapseControlsLocked(ctx.state)).toBe(false);
    expect(document.getElementById('timelapse-controls-container').hasAttribute('aria-busy')).toBe(false);
  });

  it('preserves the prior clip until an accepted start, then hides and resets before checking status', async () => {
    const { snapshot, coverage } = setupPriorClip();
    const before = snapshot();
    let resolveRequest;
    let whenChecked;
    vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { resolveRequest = resolve; })));
    ports.checkRenderStatus.mockImplementationOnce(() => { whenChecked = snapshot(); });
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    document.getElementById('btn-generate-timelapse').click();
    expect(snapshot()).toEqual(before);
    resolveRequest({ ok: true, json: async () => ({ status: 'started' }) });
    await vi.waitFor(() => expect(ports.checkRenderStatus).toHaveBeenCalledTimes(1));
    expect(whenChecked.hidden).toBe(true);
    expect(whenChecked.savedChoice).toBe('');
    expect(whenChecked.src).toBeNull();
    expect(whenChecked.poster).toBeNull();
    expect(whenChecked.coverage).not.toContain('2 of 20');
    expect(whenChecked.range).toEqual(before.range);
    expect(fetch).toHaveBeenCalledTimes(1);
    // The subsequent published status can still replace the old media and its coverage.
    updateTimelapsePlayer('/published-fixture.mp4', { mtime: '2026-10-07T12:00:00Z', size: 2048 }, false, '/published-poster.svg',
      { ...coverage, selected: { ...coverage.selected, count: 3 }, encodedFrameCount: 90 });
    expect(document.getElementById('timelapse-player-card').hidden).toBe(false);
    expect(document.getElementById('timelapse-player').src).toContain('/published-fixture.mp4');
    expect(document.getElementById('timelapse-player').poster).toContain('/published-poster.svg');
    expect([...document.querySelectorAll('.timelapse-coverage-metrics dd')].map(el => el.textContent)).toEqual(['3 of 20', '90']);
    expect(document.getElementById('timelapse-video-select').value).toBe('');
  });

  it('handles render network error catch path with and without statusEl', async () => {
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    const fetchMock = vi.fn(async () => { throw new Error('Network dropped'); });
    vi.stubGlobal('fetch', fetchMock);

    const btn = document.getElementById('btn-generate-timelapse');
    btn.click();

    await vi.waitFor(() => {
      expect(ports.showToast).toHaveBeenCalledWith('Error starting timelapse render', 'error');
    });
    const statusEl = document.getElementById('timelapse-render-status');
    expect(statusEl.textContent).toBe('Error starting timelapse render.');
    expect(btn.disabled).toBe(false);

    // Without status element
    statusEl.remove();
    btn.click();
    await vi.waitFor(() => {
      expect(ports.showToast).toHaveBeenCalledWith('Error starting timelapse render', 'error');
    });
  });

  it('updates slider display values on input', () => {
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });

    const dark = document.getElementById('timelapse-dark-threshold');
    dark.value = '42';
    dark.dispatchEvent(new Event('input'));
    expect(document.getElementById('timelapse-dark-value').textContent).toBe('42');

    const blur = document.getElementById('timelapse-blur-threshold');
    blur.value = '55';
    blur.dispatchEvent(new Event('input'));
    expect(document.getElementById('timelapse-blur-value').textContent).toBe('55');

    const fog = document.getElementById('timelapse-condensation-threshold');
    fog.value = '15';
    fog.dispatchEvent(new Event('input'));
    expect(document.getElementById('timelapse-condensation-value').textContent).toBe('15');
  });

  it('updates ffmpeg link on mode and crossfade changes', () => {
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    const link = document.getElementById('link-ffmpeg-list');
    expect(link.href).toContain('mode=daily-best');

    const mode = document.getElementById('timelapse-mode');
    mode.value = 'all';
    mode.dispatchEvent(new Event('change'));
    expect(link.href).toContain('mode=all');

    const xfade = document.getElementById('timelapse-crossfade');
    xfade.checked = true;
    xfade.dispatchEvent(new Event('change'));
    expect(link.href).toContain('crossfade=true');
  });

  it('uses the render selection for the originals list, including closed range and live filter edits', async () => {
    ports.apiPathForTerrarium.mockImplementation((url, id) => `${url}${url.includes('?') ? '&' : '?'}terrarium=${encodeURIComponent(id)}`);
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    const values = { 'timelapse-mode': 'all', 'timelapse-start-date': '2026-10-01', 'timelapse-end-date': '2026-10-05', 'timelapse-start-time': '08:00', 'timelapse-end-time': '20:00', 'timelapse-dark-threshold': '45', 'timelapse-blur-threshold': '60', 'timelapse-condensation-threshold': '10' };
    for (const [id, value] of Object.entries(values)) {
      const el = document.getElementById(id);
      el.value = value;
      el.dispatchEvent(new Event('input'));
    }
    const dark = document.getElementById('timelapse-dark-enabled');
    dark.checked = false;
    dark.dispatchEvent(new Event('change'));
    const link = document.getElementById('link-ffmpeg-list');
    const listSelection = Object.fromEntries(new URL(link.href).searchParams);
    expect(listSelection).toMatchObject({ mode: 'all', startDate: '2026-10-01', endDate: '2026-10-05', startTime: '08:00', endTime: '20:00', darkEnabled: 'false', blurEnabled: 'true', fogEnabled: 'true', darkThreshold: '45', blurThreshold: '60', condensationThreshold: '10', crossfade: 'false', terrarium: 'tank-1' });
    expect(listSelection).not.toHaveProperty('stabilize');
    expect(listSelection).not.toHaveProperty('output');
    expect(listSelection).not.toHaveProperty('downscaleHd');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ status: 'started' }) })));
    document.getElementById('btn-generate-timelapse').click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    const { terrarium, ...selection } = listSelection;
    expect(terrarium).toBe('tank-1');
    expect(Object.fromEntries(Object.keys(selection).map(key => [key, String(body[key])]))).toEqual(selection);
    // A new scope and programmatic poll edits still refresh at activation, before navigation.
    ctx.state.activeTerrarium = 'custom-tank';
    document.getElementById('timelapse-crossfade').checked = true;
    link.addEventListener('click', event => event.preventDefault(), { once: true });
    link.dispatchEvent(new MouseEvent('click', { cancelable: true }));
    expect(new URL(link.href).searchParams.get('terrarium')).toBe('custom-tank');
    expect(new URL(link.href).searchParams.get('crossfade')).toBe('true');
  });

  it('cancels generation when confirmed and handles cancellation errors', async () => {
    ctx.state.timelapseRenderId = 'current';
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    const cancelBtn = document.getElementById('btn-cancel-timelapse');

    // Case 1: user rejects confirm dialog
    ports.showConfirmDialog.mockResolvedValueOnce(false);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    cancelBtn.click();
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();

    // Case 2: server returns error
    ports.showConfirmDialog.mockResolvedValueOnce(true);
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ message: 'Cannot cancel active job' })
    });
    cancelBtn.click();
    await vi.waitFor(() => {
      expect(ports.showToast).toHaveBeenCalledWith('Cannot cancel active job', 'error');
    });

    // Case 3: network throw
    ports.showConfirmDialog.mockResolvedValueOnce(true);
    fetchMock.mockRejectedValueOnce(new Error('Network offline'));
    cancelBtn.click();
    await vi.waitFor(() => {
      expect(ports.showToast).toHaveBeenCalledWith('Error cancelling timelapse.', 'error');
    });
    expect(cancelBtn.disabled).toBe(false);

    // Case 4: success with checkRenderStatus called
    ports.showConfirmDialog.mockResolvedValueOnce(true);
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({})
    });
    cancelBtn.click();
    await vi.waitFor(() => {
      expect(ports.showToast).toHaveBeenCalledWith('Cancellation requested. Checking progress…', 'info');
      expect(ports.checkRenderStatus).toHaveBeenCalled();
    });
  });

  it('reloads timelapse player on reload button click', () => {
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    const reloadBtn = document.getElementById('btn-reload-timelapse');
    reloadBtn.click();
    expect(ports.reloadTimelapsePlayer).toHaveBeenCalled();
    expect(ports.showToast).toHaveBeenCalledWith('Timelapse player reloaded.', 'info');
  });

  it('adjusts playback rate when clicking speed buttons with valid speed, ignores invalid speed', () => {
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    const player = document.getElementById('timelapse-player');
    const [btn1, btn2, btn0] = document.querySelectorAll('.timelapse-speed-btn');

    btn2.click();
    expect(player.playbackRate).toBe(2);
    expect(btn2.classList.contains('active')).toBe(true);
    expect(btn1.classList.contains('active')).toBe(false);

    // Invalid / zero speed does not alter playbackRate
    btn0.click();
    expect(player.playbackRate).toBe(2);
  });

  it('reports video playback errors when not in teardown, handles statusEl absence', () => {
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    const player = document.getElementById('timelapse-player');

    // Without error code
    player.dispatchEvent(new Event('error'));
    expect(ports.showToast).not.toHaveBeenCalled();
    const statusEl = document.getElementById('timelapse-playback-status');
    expect(statusEl.textContent).toBe('Video playback failed in this browser. Try Open or Download for this video.');

    // With error code
    Object.defineProperty(player, 'error', { configurable: true, value: { code: 3 } });
    player.dispatchEvent(new Event('error'));
    expect(statusEl.textContent).toBe('Video playback failed in this browser (media error 3). Try Open or Download for this video.');
    expect(ports.showToast).not.toHaveBeenCalled();

    // Without status element
    statusEl.remove();
    player.dispatchEvent(new Event('error'));
    expect(ports.showToast).toHaveBeenCalledWith('Video playback failed in this browser (media error 3). Try Open or Download for this video.', 'error');
  });

  it('primes saved video status before load and preserves one owner across errors and retries', () => {
    setupPriorClip();
    ports.showToast = showToast;
    const options = { signal: abortController.signal };
    initRenderStatus(ctx, ports, options);
    bindTimelapseControls(ctx, ports, options);
    const player = document.getElementById('timelapse-player');
    const local = document.getElementById('timelapse-playback-status');
    local.setAttribute('role', 'status');
    local.textContent = 'Earlier result';
    const atLoad = [];
    player.load.mockImplementation(() => atLoad.push([local.hidden, local.textContent]));
    const choose = () => document.getElementById('timelapse-video-select').dispatchEvent(new Event('change'));
    choose();
    expect(document.getElementById('timelapse-player-title').textContent).toBe('Saved Timelapse');
    expect(atLoad).toEqual([[false, '']]);
    player.dispatchEvent(new Event('error'));
    const failure = local.firstChild;
    expect(local.textContent).toContain('Video playback failed');
    player.dispatchEvent(new Event('error'));
    expect(local.firstChild).toBe(failure);
    expect(document.querySelector('.toast')).toBeNull();
    document.getElementById('btn-reload-timelapse').click();
    expect(local.textContent).toBe('');
    player.dispatchEvent(new Event('error'));
    expect(local.firstChild).not.toBe(failure);
    expect(local.textContent).toContain('Try Open or Download');
    choose();
    expect(local.textContent).toBe('');
    player.dispatchEvent(new Event('error'));
    player.dispatchEvent(new Event('loadedmetadata'));
    expect(local.textContent).toBe('');
    const generation = document.getElementById('timelapse-render-status');
    generation.textContent = 'Another render';
    player.dispatchEvent(new Event('loadedmetadata'));
    expect(generation.textContent).toBe('Another render');
    expect(document.querySelector('.toast[role="alert"]')).toBeNull();
  });

  it.each(['current', 'retry', 'recovered', 'scope', 'aborted', 'source', 'replaced'])('holds early playback failure until first paint: %s', async outcome => {
    document.body.insertAdjacentHTML('afterbegin', '<section id="app-loading-splash"></section>');
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    const player = document.getElementById('timelapse-player');
    const status = document.getElementById('timelapse-playback-status');
    player.dispatchEvent(new Event('error'));
    expect(status.textContent).toBe('');
    expect(ports.showToast).not.toHaveBeenCalled();
    if (outcome === 'retry') document.getElementById('btn-reload-timelapse').click();
    if (outcome === 'recovered') player.dispatchEvent(new Event('loadedmetadata'));
    if (outcome === 'scope') ctx.state.activeTerrarium = 'other';
    if (outcome === 'source') player.src = '/other.mp4';
    if (outcome === 'replaced') player.replaceWith(player.cloneNode());
    if (outcome === 'aborted') abortController.abort();
    document.getElementById('app-loading-splash').hidden = true;
    await Promise.resolve();
    expect(status.textContent.includes('Video playback failed')).toBe(outcome === 'current');
    expect(ports.showToast.mock.calls.filter(([, type]) => type === 'error')).toHaveLength(0);
  });

  it('falls back to the toast while playback status has no live role or its original node is retired', async () => {
    ports.showToast = showToast;
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    const player = document.getElementById('timelapse-player');
    const local = document.getElementById('timelapse-playback-status');
    local.removeAttribute('role');
    player.dispatchEvent(new Event('error'));
    expect(document.querySelector('.toast').role).toBe('alert');
    expect(local.textContent).toBe('');
    player.dispatchEvent(new Event('error'));
    expect(document.querySelectorAll('.toast')).toHaveLength(1);
    local.setAttribute('role', 'status');
    player.dispatchEvent(new Event('error'));
    expect(local.textContent).toContain('Try Open or Download');
    expect(document.querySelector('.toast')).toBeNull();
    const response = Promise.withResolvers();
    vi.stubGlobal('fetch', vi.fn(() => response.promise));
    document.getElementById('btn-generate-timelapse').click();
    const render = document.getElementById('timelapse-render-status');
    render.setAttribute('role', 'status');
    const replacement = render.cloneNode(false);
    replacement.textContent = 'Later work';
    render.replaceWith(replacement);
    response.resolve({ ok: false, json: async () => ({ message: 'Queue unavailable' }) });
    await vi.waitFor(() => expect(document.querySelector('.toast:last-child').textContent).toBe('Queue unavailable'));
    expect(document.querySelector('.toast:last-child').role).toBe('alert');
    expect(replacement.textContent).toBe('Later work');
  });

  it('coordinates unload guard with timelapseRendering state', () => {
    bindTimelapseControls(ctx, ports, { signal: abortController.signal });
    ctx.state.timelapseRendering = false;
    expect(blockingReasons()).not.toContain('timelapse-render');

    ctx.state.timelapseRendering = true;
    expect(blockingReasons()).toContain('timelapse-render');

    abortController.abort();
    expect(blockingReasons()).not.toContain('timelapse-render');
  });

  it('is null-safe when optional DOM elements are missing', () => {
    document.body.innerHTML = '<div>No timelapse elements here</div>';
    expect(() => bindTimelapseControls(ctx, ports, { signal: abortController.signal })).not.toThrow();
    expect(() => setTimelapseControlsLocked(true, ctx.state)).not.toThrow();
    expect(() => syncFilterControls(ctx.state)).not.toThrow();
  });
});
