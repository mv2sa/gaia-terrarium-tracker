import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { init, checkRenderStatus } from '../../public/app/features/core/render-status.js';
import * as timelapsePlayer from '../../public/app/features/core/timelapse-player.js';

let ctx;
let abortController;
const quality = { enabled: true, considered: 20, excluded_legacy: 2, excluded_quality: 3, unavailable: 4, included: 11 };

beforeEach(() => {
  vi.useFakeTimers();
  abortController = new AbortController();
  document.body.innerHTML = '<button id="btn-generate-timelapse"></button><input id="timelapse-downscale-hd" type="checkbox"><input id="timelapse-dark-enabled" type="checkbox" checked><input id="timelapse-blur-enabled" type="checkbox" checked><input id="timelapse-condensation-enabled" type="checkbox" checked><span id="timelapse-render-status"></span><div id="timelapse-progress-container" hidden><span id="timelapse-progress-pct"></span><span id="timelapse-progress-desc"></span><div id="timelapse-progress-fill"></div><span id="timelapse-progress-elapsed"></span></div><select id="timelapse-video-select"></select><button id="btn-delete-timelapse"></button>';
  ctx = {
    state: { terrariumsRegistry: [{ id: 'custom' }], activeTerrarium: 'custom' },
    deps: {
      apiPathForTerrarium: (url, id) => `${url}?terrarium=${id}`,
      getActiveTerrarium: vi.fn(() => ({ has_camera: true })),
      getTerrariumName: () => 'Custom',
      showToast: vi.fn(),
      showConfirmDialog: vi.fn()
    },
    actions: {
      setTimelapsePlayerVisible: vi.fn(),
      updateTimelapsePlayer: vi.fn()
    }
  };
  init(ctx, ctx.deps, { signal: abortController.signal });
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({
      status: 'rendering',
      phase: 'preparing',
      quality,
      pct: 45,
      action: 'Evaluating photo quality (9 of 20 frames)…',
      elapsedMs: 12000
    })
  })));
});

afterEach(() => {
  abortController?.abort();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('reports preparation, encoding and truthful omitted-unavailable counts', async () => {
  await checkRenderStatus();
  expect(document.getElementById('timelapse-progress-container').hidden).toBe(false);
  expect(document.getElementById('timelapse-progress-pct').textContent).toBe('45%');
  expect(document.getElementById('timelapse-progress-fill').style.width).toBe('45%');
  expect(document.getElementById('timelapse-progress-desc').textContent).toContain('Evaluating photo quality');
  expect(document.getElementById('timelapse-progress-elapsed').textContent).toBe('12s elapsed');
  expect(document.getElementById('timelapse-render-status').textContent).toContain('4 omitted because unavailable');
  expect(document.getElementById('timelapse-dark-enabled').checked).toBe(true);
  expect(document.getElementById('timelapse-blur-enabled').checked).toBe(true);
  expect(document.getElementById('timelapse-condensation-enabled').checked).toBe(true);
  fetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      status: 'rendering',
      phase: 'encoding',
      quality,
      pct: 85,
      action: 'Encoding video with FFmpeg…',
      elapsedMs: 25000
    })
  });
  await checkRenderStatus();
  expect(document.getElementById('timelapse-progress-pct').textContent).toBe('85%');
  expect(document.getElementById('timelapse-progress-desc').textContent).toContain('Encoding video with FFmpeg');
  expect(document.getElementById('timelapse-render-status').textContent).not.toContain('Encoding video with FFmpeg');
  expect(document.getElementById('timelapse-render-status').textContent).toContain('4 omitted because unavailable');
  expect(fetch.mock.calls.every(([url]) => url.endsWith('terrarium=custom'))).toBe(true);
});

it('releases the render unload block and poll when the status cannot be confirmed', async () => {
  // Regression: the catch path left appState.timelapseRendering true and the 2s poll running, so
  // every refresh was blocked with no unsaved work while a request stayed permanently in flight.
  await checkRenderStatus();
  expect(ctx.state.timelapseRendering).toBe(true);
  expect(ctx.state.checkRenderInterval).toBeTruthy();

  fetch.mockResolvedValue({ ok: false, json: async () => ({}) });
  await checkRenderStatus();
  expect(ctx.state.timelapseRendering).toBe(false);
  expect(ctx.state.checkRenderInterval).toBeNull();
  expect(document.getElementById('timelapse-render-status').textContent).toBe('Render status unavailable. Reopen Timelapse & Capture to retry.');
});

it('releases the render unload block when the active terrarium has no camera', async () => {
  await checkRenderStatus();
  expect(ctx.state.timelapseRendering).toBe(true);
  ctx.deps.getActiveTerrarium.mockReturnValue({ has_camera: false, camera_prefix: '' });
  await checkRenderStatus();
  expect(ctx.state.timelapseRendering).toBe(false);
  expect(ctx.state.checkRenderInterval).toBeNull();
});

it('does not accumulate counts across idle refreshes or invent a video URL', async () => {
  const updatePlayerSpy = vi.spyOn(timelapsePlayer, 'updateTimelapsePlayer');
  fetch.mockResolvedValue({ ok: true, json: async () => ({ status: 'idle', quality, videoExists: false }) });
  await checkRenderStatus();
  await checkRenderStatus();
  expect(document.getElementById('timelapse-progress-container').hidden).toBe(true);
  expect(document.getElementById('timelapse-render-status').textContent.match(/omitted because unavailable/g)).toHaveLength(1);
  expect(updatePlayerSpy).not.toHaveBeenCalled();
});

it('fails initialization when confirmation or toast port is missing', () => {
  expect(() => init(ctx, { ...ctx.deps, showConfirmDialog: undefined })).toThrow(/render-status: missing required port showConfirmDialog/);
  expect(() => init(ctx, { ...ctx.deps, showToast: undefined })).toThrow(/render-status: missing required port showToast/);
});
