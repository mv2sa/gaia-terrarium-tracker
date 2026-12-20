import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bindTimelapseControls } from '../../public/app/features/core/timelapse-controls.js';
import { init as initStatus, checkRenderStatus } from '../../public/app/features/core/render-status.js';
import { init as initPlayer } from '../../public/app/features/core/timelapse-player.js';

const el = id => document.getElementById(id);
const response = data => ({ ok: true, json: async () => data });
let ctx, ports, lifetime;
beforeEach(() => {
  document.body.innerHTML = readFileSync('public/html/11-tab-settings-sensors-sighting-timelapse.html', 'utf8');
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async () => response({ videos: [] })));
  ctx = { state: { activeTerrarium: 'moss', terrariumsRegistry: [{ id: 'moss' }] } };
  lifetime = new AbortController();
  ports = { apiPathForTerrarium: (url, id) => `${url}?terrarium=${id}`, getActiveTerrarium: () => ({ has_camera: true }),
    getTerrariumName: () => 'Moss', showToast: vi.fn(), showConfirmDialog: vi.fn(async () => true),
    checkRenderStatus: vi.fn(checkRenderStatus), reloadTimelapsePlayer: vi.fn() };
  initPlayer(ctx);
  initStatus(ctx, ports, lifetime);
  bindTimelapseControls(ctx, ports, lifetime);
});
afterEach(() => {
  lifetime.abort();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it('keeps the pending job visible across input edits and waits for the actual cancellation outcome', async () => {
  const pending = Promise.withResolvers();
  fetch.mockImplementationOnce(() => pending.promise);
  const reading = checkRenderStatus();
  const downscale = el('timelapse-downscale-hd');
  downscale.click();
  pending.resolve(response({ status: 'rendering', renderId: 'first', downscaleHd: false }));
  await reading;
  expect(downscale.checked).toBe(true);
  expect(el('timelapse-progress-container').hidden).toBe(false);
  const cancel = el('btn-cancel-timelapse');
  expect(cancel.disabled).toBe(false);
  fetch.mockResolvedValueOnce(response({ message: 'Cancelling generation…' }))
    .mockResolvedValueOnce(response({ status: 'rendering', phase: 'cancelling', renderId: 'first', action: 'Cancelling generation…' }));
  cancel.click();
  await vi.waitFor(() => expect(el('timelapse-progress-desc').textContent).toContain('Cancelling'));
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ renderId: 'first' });
  expect(ports.showToast).not.toHaveBeenCalledWith('Timelapse generation cancelled.', 'info');
  expect(cancel.disabled).toBe(true);
  expect(el('btn-generate-timelapse').disabled).toBe(true);
  fetch.mockResolvedValueOnce(response({ status: 'error', storage: { target: 'scratch', stage: 'cleanup', reason: 'cleanup_pending' } }));
  await checkRenderStatus();
  expect(el('timelapse-render-status').textContent).toMatch(/cleanup needs attention/);
  expect(el('btn-generate-timelapse').disabled).toBe(false);
});

it('retires the previous enclosure’s render and cancel control while the next status is pending', async () => {
  fetch.mockResolvedValueOnce(response({ status: 'rendering', renderId: 'old' }));
  await checkRenderStatus();
  expect(ctx.state.timelapseRenderId).toBe('old');
  const pending = Promise.withResolvers();
  fetch.mockReturnValueOnce(pending.promise);
  ctx.state.activeTerrarium = 'other';
  ctx.state.terrariumsRegistry.push({ id: 'other' });
  const reading = checkRenderStatus();
  expect(ctx.state.timelapseRenderId).toBeUndefined();
  expect(ctx.state.timelapseRendering).toBe(false);
  expect(el('timelapse-progress-container').hidden).toBe(true);
  pending.resolve(response({ status: 'rendering', renderId: 'new' }));
  await reading;
  expect(ctx.state.timelapseRenderId).toBe('new');
  expect(el('timelapse-progress-container').hidden).toBe(false);
});

it('drops failed-attempt metadata and clears all links when the last video disappears', async () => {
  const video = { videoExists: true, videoUrl: '/saved.mp4', posterUrl: '/poster.jpg', videoDownscaleHd: true };
  fetch.mockResolvedValueOnce(response({ status: 'idle', ...video }));
  await checkRenderStatus();
  expect(el('timelapse-player-meta').textContent).toContain('1080p');
  expect(el('timelapse-player').poster).toContain('poster.jpg');
  fetch.mockResolvedValueOnce(response({ status: 'error', error: 'Failed', ...video }));
  await checkRenderStatus();
  expect(el('timelapse-player-meta').textContent).not.toMatch(/1080p|Original resolution/);
  expect(el('timelapse-player').hasAttribute('poster')).toBe(false);
  fetch.mockResolvedValueOnce(response({ status: 'idle', videoExists: false }));
  await checkRenderStatus();
  expect(el('timelapse-player').hasAttribute('src')).toBe(false);
  for (const name of ['watch', 'download']) expect(el(`link-${name}-timelapse`).hasAttribute('href')).toBe(false);
});
