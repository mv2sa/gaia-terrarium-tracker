import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { init, checkRenderStatus } from '../../public/app/features/core/render-status.js';
import { init as initPlayer } from '../../public/app/features/core/timelapse-player.js';

const coverage = {
  clock: 'camera_filename_wall_time',
  requested: { startDate: '2026-10-01', endDate: '2026-10-05', startMinute: 480, endMinute: 1200 },
  available: { count: 120, firstTimestamp: '2026-09-30T08:00:00', lastTimestamp: '2026-10-06T20:00:00', unknownTimestampCount: 0 },
  selected: { count: 5, firstTimestamp: '2026-10-01T08:15:00', lastTimestamp: '2026-10-05T17:40:00', unknownTimestampCount: 0 },
  excludedRange: 20, encodedFrameCount: 300
};
const quality = { enabled: true, considered: 100, included: 5, excluded_legacy: 2, excluded_quality: 3, unavailable: 4, excluded_sampling: 86, excluded_timestamp: 0 };
let controller;
let ctx;
let status;
const panel = () => document.getElementById('timelapse-source-coverage');

beforeEach(() => {
  vi.useFakeTimers();
  controller = new AbortController();
  document.body.innerHTML = `<button id="btn-generate-timelapse"></button><span id="timelapse-render-status"></span><div id="timelapse-progress-container" hidden></div>
    <div id="timelapse-player-card" hidden><div class="timelapse-player-shell"><video id="timelapse-player"></video></div><strong id="timelapse-player-title"></strong><span id="timelapse-player-meta"></span><div id="timelapse-source-coverage"></div></div>
    <select id="timelapse-video-select"><option value="">Latest timelapse</option></select><a id="link-watch-timelapse"></a><a id="link-download-timelapse"></a>
    <input type="checkbox" id="timelapse-crossfade" checked><a id="link-ffmpeg-list"></a>`;
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  ctx = { state: { activeTerrarium: 'custom-pond', terrariumsRegistry: [{ id: 'custom-pond' }] } };
  const ports = {
    apiPathForTerrarium: (url, id) => `${url}${url.includes('?') ? '&' : '?'}terrarium=${id}`,
    getActiveTerrarium: () => ({ has_camera: true }), getTerrariumName: () => 'Custom Pond',
    showToast: vi.fn(), showConfirmDialog: vi.fn()
  };
  initPlayer(ctx);
  init(ctx, ports, { signal: controller.signal });
  status = { status: 'idle', mode: 'daily-best', videoExists: true, videoUrl: '/latest.mp4', posterUrl: '/latest.jpg', videoStats: { mtime: '2026-10-06T12:00:00Z', size: 1024 }, coverage, quality };
  vi.stubGlobal('fetch', vi.fn(async url => ({ ok: true, json: async () => url.includes('/videos')
    ? { videos: [{ filename: 'timelapse_older.mp4', videoUrl: '/older.mp4', size: 1024 }] } : status })));
});

afterEach(() => {
  controller.abort();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['missing status', 'unknown state', 'missing existence', 'redirect', 'missing list', 'invalid entry', 'list redirect'])(
  'keeps restore verification pending on %s', async fault => {
    expect(await checkRenderStatus({ verifyRestore: true })).toBe(true);
    const select = document.getElementById('timelapse-video-select');
    expect(select.options).toHaveLength(2);
    const before = select.innerHTML;
    if (fault === 'missing status') status = {};
    if (fault === 'missing existence') delete status.videoExists;
    if (fault === 'unknown state') status.status = 'unknown';
    fetch.mockImplementation(async url => {
      const list = url.includes('/videos');
      return { ok: true, redirected: fault === (list ? 'list redirect' : 'redirect'),
        json: async () => list ? fault === 'missing list' ? {} : { videos: [{}] } : status };
    });
    expect(await checkRenderStatus({ verifyRestore: true })).toBe(false);
    expect(select.innerHTML).toBe(before);
  });

it('keeps poster availability independent of coverage and the two download destinations', async () => {
  const notice = () => document.querySelector('.timelapse-poster-unavailable');
  const video = document.getElementById('timelapse-player');
  const download = document.getElementById('link-download-timelapse');
  const list = document.getElementById('link-ffmpeg-list');
  expect(await checkRenderStatus({ verifyRestore: true })).toBe(true);
  expect(notice()).toBeNull();
  const originals = list.href;
  expect(originals).toContain('/api/timelapse-candidates/ffmpeg-list');
  status.posterUrl = null;
  expect(await checkRenderStatus({ verifyRestore: true })).toBe(true);
  expect(notice().textContent).toBe('No preview image for this video.');
  expect(panel().textContent).toContain('5 of 120');
  expect(download.href).toBe(video.src);
  const select = document.getElementById('timelapse-video-select');
  select.value = 'timelapse_older.mp4';
  expect(select.value).toBe('timelapse_older.mp4');
  select.dispatchEvent(new Event('change'));
  expect(document.querySelectorAll('.timelapse-poster-unavailable')).toHaveLength(1);
  expect(notice().textContent).toBe('No preview image for this video.');
  expect(panel().textContent).toContain('Source coverage unavailable');
  expect(video.src).toContain('/older.mp4');
  expect(download.href).toBe(video.src);
  expect(download.download).toBe(select.value);
  expect(list.href).toBe(originals);
});

it('renders published photo bounds, observed inventory, separate output count and honest accounting', async () => {
  await checkRenderStatus();
  expect([...panel().querySelectorAll('.timelapse-coverage-metrics dd')].map(el => el.textContent)).toEqual(['5 of 120', '300']);
  expect(panel().textContent).toContain('2026-10-01 08:15:00 → 2026-10-05 17:40:00');
  expect(panel().textContent).toContain('no timezone conversion');
  expect(panel().textContent).toContain('later arrivals need another render');
  expect(panel().textContent).toContain('photos observed during the inventory scan');
  const details = panel().querySelector('details');
  expect(details.open).toBe(false);
  expect(details.textContent).toContain('08:00–20:00 each day · inclusive');
  expect(details.textContent).toContain('Daily Best alternatives not selected86');
  expect(details.textContent).toContain('Quality exclusions3');
  expect(details.textContent).toContain('Unavailable photos4');
  expect(details.textContent).toContain('Historical exclusions2');
  expect(details.textContent).toContain('Outside requested range20');
  expect(details.textContent).toContain('Photos considered in requested range100');
  details.open = true;
  await checkRenderStatus();
  expect(panel().querySelector('details').open).toBe(true);
  expect(panel().textContent.match(/Source coverage/g)).toHaveLength(1);
});

it.each(['archive_budget', 'unavailable'])('keeps the known video coverage when archive availability is %s', async availabilityReason => {
  status.coverage = { ...coverage, available: null, excludedRange: null, availabilityReason,
    selected: { ...coverage.selected, firstTimestamp: '2026-10-01T08:15', lastTimestamp: '2026-10-05T17:40' } };
  await checkRenderStatus();
  expect([...panel().querySelectorAll('.timelapse-coverage-metrics dd')].map(el => el.textContent)).toEqual(['5', '300']);
  expect(panel().textContent).toContain('Archive availability unavailable.');
  expect(panel().textContent).toContain('2026-10-01 08:15 → 2026-10-05 17:40.');
  expect(panel().textContent).not.toContain('08:15:00');
  expect(panel().textContent).not.toContain('of 0');
  expect(panel().textContent).not.toContain('2026-09-30');
  expect(panel().textContent).not.toContain('Source coverage unavailable for this video');
  const details = panel().querySelector('details');
  expect(details.textContent).toContain('Available photo rangeUnavailable');
  expect(details.textContent).toContain('Outside requested rangeUnavailable');
  expect(details.textContent).toContain('08:00–20:00 each day · inclusive');
  expect(details.textContent).toContain('Photos considered in requested range100');
  expect(details.textContent).toContain('Daily Best alternatives not selected86');
  expect(details.textContent).toContain('Quality exclusions3');
  expect(details.textContent).toContain('Unavailable photos4');
});

it('resynchronizes the originals link after programmatic status changes, including its enclosure scope', async () => {
  status.crossfade = false;
  await checkRenderStatus();
  const url = new URL(document.getElementById('link-ffmpeg-list').href);
  expect(url.searchParams.get('crossfade')).toBe('false');
  expect(url.searchParams.get('terrarium')).toBe('custom-pond');
  ctx.state.activeTerrarium = 'new-custom-enclosure';
  status.crossfade = true;
  await checkRenderStatus();
  const newUrl = new URL(document.getElementById('link-ffmpeg-list').href);
  expect(newUrl.searchParams.get('crossfade')).toBe('true');
  expect(newUrl.searchParams.get('terrarium')).toBe('new-custom-enclosure');
});

it('clears latest provenance, poster and results when an older saved video is selected', async () => {
  status.stabilization = { status: 'aligned', alignedFrames: 4, retainedArea: 0.9 };
  await checkRenderStatus();
  await Promise.resolve();
  const select = document.getElementById('timelapse-video-select');
  select.value = 'timelapse_older.mp4';
  select.dispatchEvent(new Event('change'));
  expect(document.getElementById('timelapse-player').src).toContain('/older.mp4');
  expect(document.getElementById('timelapse-player').hasAttribute('poster')).toBe(false);
  expect(document.getElementById('timelapse-player-title').textContent).toBe('Saved Timelapse');
  expect(document.getElementById('timelapse-player-meta').textContent).not.toContain('Generated');
  expect(panel().textContent).toContain('Source coverage unavailable for this video');
  await checkRenderStatus();
  expect(panel().textContent).not.toContain('5 of 120');
  expect(document.getElementById('timelapse-render-status').textContent).not.toContain('Stabilized');
});

it.each(['error', 'cancelled', 'canceled', 'idle'])('does not attach attempted-job coverage to a retained video after %s', async result => {
  await checkRenderStatus();
  status = { ...status, status: result, action: 'Generation cancelled.', error: 'Encoder failed' };
  await checkRenderStatus();
  expect(panel().textContent).toContain('Source coverage unavailable');
  expect(panel().textContent).not.toContain('5 of 120');
  expect(document.getElementById('timelapse-render-status').textContent).not.toContain('Daily Best alternatives');
  expect(document.getElementById('timelapse-player-card').hidden).toBe(false);
});

it('does not invent coverage for an older video or present an active selection as published', async () => {
  status.coverage = null;
  await checkRenderStatus();
  expect(panel().textContent).toContain('encoded frame count are unknown');
  expect(document.getElementById('timelapse-render-status').textContent).not.toContain('selected');
  status = { ...status, status: 'rendering', coverage, quality };
  await checkRenderStatus();
  expect(document.getElementById('timelapse-player-card').hidden).toBe(true);
  expect(panel().textContent).not.toContain('5 of 120');
  expect(document.getElementById('timelapse-render-status').textContent).toContain('Current render');
});

it('clears published coverage immediately when changing enclosure and ignores its delayed old response', async () => {
  await checkRenderStatus();
  let resolveOld;
  fetch.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
  const oldRequest = checkRenderStatus();
  ctx.state.activeTerrarium = 'new-custom-enclosure';
  let resolveNew;
  fetch.mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
  const newRequest = checkRenderStatus();
  expect(document.getElementById('timelapse-player-card').hidden).toBe(true);
  expect(panel().textContent).not.toContain('5 of 120');
  expect(document.getElementById('timelapse-video-select').options).toHaveLength(1);
  resolveNew({ ok: true, json: async () => ({ status: 'idle', videoExists: false }) });
  await newRequest;
  resolveOld({ ok: true, json: async () => status });
  await oldRequest;
  expect(document.getElementById('timelapse-player-card').hidden).toBe(true);
  expect(panel().textContent).not.toContain('5 of 120');
  expect(fetch.mock.calls.some(([url]) => url.endsWith('terrarium=new-custom-enclosure'))).toBe(true);
});
