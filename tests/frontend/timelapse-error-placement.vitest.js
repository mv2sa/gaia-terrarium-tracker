import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindTimelapseControls } from '../../public/app/features/core/timelapse-controls.js';
import { init as initRenderStatus, checkRenderStatus } from '../../public/app/features/core/render-status.js';
import { init as initPlayer } from '../../public/app/features/core/timelapse-player.js';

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
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Timelapse errors in the actual Settings fragment', () => {
  it('keeps one initially hidden live region immediately after Generate and before progress, player and downloads', () => {
    const region = element('timelapse-render-status');
    expect(region.hidden).toBe(true);
    expect(region.textContent).toBe('');
    expect(region.getAttribute('role')).toBe('status');
    expect(document.querySelectorAll('#timelapse-render-status')).toHaveLength(1);
    expect([...document.querySelector('.timelapse-actions-stack').children].map(node => node.id)).toEqual([
      'btn-generate-timelapse', 'timelapse-render-status', 'timelapse-storage-recovery', 'timelapse-progress-container',
      'timelapse-player-card', 'link-ffmpeg-list', 'timelapse-ffmpeg-note'
    ]);
    expect(document.querySelector('.timelapse-status-footer')).toBeNull();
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
