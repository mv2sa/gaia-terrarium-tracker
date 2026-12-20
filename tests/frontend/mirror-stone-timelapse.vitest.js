import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bindTimelapseControls } from '../../public/app/features/core/timelapse-controls.js';
import { init as initStatus, checkRenderStatus } from '../../public/app/features/core/render-status.js';
import { init as initPlayer } from '../../public/app/features/core/timelapse-player.js';
import { notifySettingsTabHidden } from '../../public/app/features/settings/state.js';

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

const cleanup = { status: 'error', storage: { target: 'scratch', stage: 'cleanup', reason: 'cleanup_pending' } };

it('keeps cancellation unavailable until status identifies an active job', async () => {
  for (const renderId of [undefined, '', null, '  ']) {
    fetch.mockResolvedValueOnce(response({ status: 'rendering', renderId }));
    await checkRenderStatus();
    expect(el('btn-cancel-timelapse').disabled).toBe(true);
    el('btn-cancel-timelapse').click();
  }
  expect(ports.showConfirmDialog).not.toHaveBeenCalled();
  expect(fetch.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
});

it.each(['cancel', 'edit'])('keeps a fast cleanup failure visible after %s without an intermediate poll', async action => {
  if (action === 'cancel') {
    fetch.mockResolvedValueOnce(response({ status: 'rendering', renderId: 'current' }));
    await checkRenderStatus();
    fetch.mockResolvedValueOnce(response({ message: 'Cancelling generation…' })).mockResolvedValueOnce(response(cleanup));
    el('btn-cancel-timelapse').click();
  } else {
    const held = Promise.withResolvers();
    fetch.mockReturnValueOnce(held.promise);
    const reading = checkRenderStatus();
    el('timelapse-downscale-hd').click();
    held.resolve(response(cleanup));
    await reading;
  }
  await vi.waitFor(() => expect(el('timelapse-render-status').textContent).toContain('cleanup needs attention'));
  expect(ports.checkRenderStatus).toHaveBeenCalledTimes(action === 'cancel' ? 1 : 0);
  el('timelapse-downscale-hd').click();
  expect(el('timelapse-storage-recovery').hidden).toBe(false);
  expect(el('timelapse-storage-recovery').textContent).toContain('will not resolve cleanup');
  const select = el('timelapse-video-select');
  select.add(new Option('Earlier', 'timelapse.mp4', false, true));
  select.dispatchEvent(new Event('change'));
  expect(el('timelapse-render-status').textContent).toContain('cleanup needs attention');
  fetch.mockResolvedValueOnce(response(cleanup));
  await checkRenderStatus();
  expect(el('timelapse-storage-recovery').hidden).toBe(false);
  fetch.mockResolvedValueOnce(response({ status: 'idle' }));
  await checkRenderStatus();
  expect(el('timelapse-storage-recovery').hidden).toBe(true);
});

for (const action of ['cancel', 'delete']) {
  it.each(['account', 'checking', 'hidden', 'workspace', 'after dispatch'])(`retires ${action} when the review loses its scope: %s`, async loss => {
    const confirmed = Promise.withResolvers();
    ports.showConfirmDialog.mockReturnValueOnce(confirmed.promise);
    if (action === 'cancel') {
      fetch.mockResolvedValueOnce(response({ status: 'rendering', renderId: 'current' }));
      await checkRenderStatus();
    } else {
      const select = el('timelapse-video-select');
      const opt = new Option('One', 'timelapse.mp4');
      opt.dataset.version = 'a'.repeat(64);
      select.add(opt); select.value = opt.value;
    }
    fetch.mockClear();
    el(`btn-${action}-timelapse`).click();
    expect(ports.showConfirmDialog).toHaveBeenCalledOnce();
    if (loss === 'account') ctx.state.auth = { userId: 'other' };
    if (loss === 'checking') ctx.state.experimentalFeatures = { recordCheckRequired: true };
    if (loss === 'hidden') notifySettingsTabHidden();
    if (loss === 'workspace') ctx.state.demoWorkspaceGeneration = 'other';
    const result = Promise.withResolvers();
    fetch.mockReturnValueOnce(result.promise);
    confirmed.resolve(true);
    await confirmed.promise;
    expect(fetch).toHaveBeenCalledTimes(loss === 'after dispatch' ? 1 : 0);
    ctx.state.auth = { userId: 'another' };
    result.resolve(response({ message: 'Previous account', deleted: true, filename: 'timelapse.mp4' }));
    await result.promise;
    await Promise.resolve();
    expect(ports.showToast).not.toHaveBeenCalled();
    expect(ports.checkRenderStatus).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(loss === 'after dispatch' ? 1 : 0);
  });
}

it.each([['startDate', 'start-date'], ['endTime', 'end-time'], ['dateOrder', 'start-date'], ['minuteOrder', 'start-time']])(
  'opens a closed range and directs a server %s error to one control', async (field, target) => {
    const control = el(`timelapse-${target}`), range = control.closest('details');
    range.open = false;
    fetch.mockResolvedValueOnce({ ...response({ code: 'TIMELAPSE_RANGE_INVALID', field }), ok: false });
    el('btn-generate-timelapse').click();
    await vi.waitFor(() => expect(document.activeElement).toBe(control));
    expect(range.open).toBe(true);
    expect(range.querySelectorAll('[aria-invalid="true"]')).toHaveLength(1);
    expect(ports.showToast).toHaveBeenCalledWith('Check the highlighted range fields.', 'error');
    control.dispatchEvent(new Event('change'));
    expect(range.querySelectorAll('.field-error')).toHaveLength(0);
  }
);

it.each(['date', 'time'])('marks only the start %s on initial blur and clears from either end', unit => {
  const first = el(`timelapse-start-${unit}`), last = el(`timelapse-end-${unit}`);
  const [early, late] = unit === 'date' ? ['2026-01-02', '2026-01-03'] : ['07:30', '08:30'];
  for (const fix of [first, last]) {
    first.value = late; last.value = early;
    last.dispatchEvent(new Event('blur'));
    expect(first.getAttribute('aria-invalid')).toBe('true');
    expect(last.hasAttribute('aria-invalid')).toBe(false);
    expect(first.closest('details').querySelectorAll('.field-error')).toHaveLength(1);
    el('btn-generate-timelapse').click();
    expect(document.activeElement).toBe(first);
    expect(ports.showToast).toHaveBeenCalledWith('Check the highlighted range fields.', 'error');
    fix.value = fix === first ? early : late;
    fix.dispatchEvent(new Event('input', { bubbles: true }));
    expect(first.hasAttribute('aria-invalid')).toBe(false);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('announces phase transitions without repeating frame counts on each poll', async () => {
  const poll = async (phase, action) => {
    fetch.mockResolvedValueOnce(response({ status: 'rendering', renderId: 'one', phase, action }));
    await checkRenderStatus();
  };
  await poll('encoding', 'Frame 2 of 10');
  const desc = el('timelapse-progress-desc'), live = el('timelapse-progress-phase');
  expect(desc.closest('[role=status], [aria-live]')).toBeNull();
  expect(live.getAttribute('role')).toBe('status');
  expect(live.closest('[aria-busy="true"], [hidden]')).toBeNull();
  const prior = live.firstChild;
  await poll('encoding', 'Frame 3 of 10');
  expect(desc.textContent).toBe('Frame 3 of 10');
  expect(live.firstChild).toBe(prior);
  expect(live.textContent).not.toContain('Frame');
  await poll('cancelling', 'Cancelling generation…');
  expect(live.textContent).toContain('Cancelling');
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
