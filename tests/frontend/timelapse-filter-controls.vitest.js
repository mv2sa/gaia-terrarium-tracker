import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import timelapse from '../../public/html/11-tab-settings-sensors-sighting-timelapse.html?raw';
import { appState } from '../../public/app/app-state.js';
import {
  bindTimelapseControls,
  setTimelapseControlsLocked,
  isTimelapseControlsLocked
} from '../../public/app/features/core/timelapse-controls.js';
import {
  init as initRenderStatus,
  checkRenderStatus
} from '../../public/app/features/core/render-status.js';

const FILTERS = [
  ['timelapse-dark-enabled', 'timelapse-dark-threshold'],
  ['timelapse-blur-enabled', 'timelapse-blur-threshold'],
  ['timelapse-condensation-enabled', 'timelapse-condensation-threshold']
];

let abortController = null;

function timelapseMarkup() {
  return `<input id="date-select" value="2026-09-19"><div id="lightbox"></div><button id="close-lightbox"></button><div id="toast-container"></div>${timelapse}`;
}

function mountTimelapse(mode = 'all', { ports: portOverrides = {}, state: stateOverrides = {} } = {}) {
  document.body.innerHTML = timelapseMarkup();
  document.getElementById('timelapse-mode').value = mode;
  const deps = {
    apiPathForTerrarium: (url, id) => `${url}?terrarium=${id}`,
    getActiveTerrarium: () => ({ has_camera: true }),
    getTerrariumName: () => 'Custom',
    showToast: vi.fn(),
    showConfirmDialog: vi.fn(async () => true),
    checkRenderStatus: vi.fn(),
    reloadTimelapsePlayer: vi.fn(),
    ...portOverrides
  };
  const ctx = {
    state: {
      selectedDate: '2026-09-19',
      activeTerrarium: 'custom',
      activeSettingsSubPage: 'timelapse-capture',
      ...stateOverrides
    },
    deps,
    actions: {}
  };
  bindTimelapseControls(ctx, deps, { signal: abortController.signal });
  return { ctx, deps };
}

function setMode(mode) {
  const select = document.getElementById('timelapse-mode');
  select.value = mode;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(() => {
  abortController = new AbortController();
  appState.activeTerrarium = 'custom';
  window.history.pushState({}, '', '/?terrarium=custom');
});

afterEach(() => {
  abortController?.abort();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('does not report a media abort as a playback failure', () => {
  // The player starts fetching its media on load, so a refresh aborts that in-flight fetch and the
  // element fires `error` with MEDIA_ERR_ABORTED while the old page is still on screen. Reporting
  // that produced a "playback failed" toast at the start of every refresh.
  const { deps } = mountTimelapse('all');
  const player = document.getElementById('timelapse-player');
  player.src = '/synthetic.mp4';
  Object.defineProperty(player, 'error', { configurable: true, value: { code: 1 } });
  player.dispatchEvent(new Event('error'));
  expect(deps.showToast).not.toHaveBeenCalled();

  // A genuine playback failure is still reported.
  Object.defineProperty(player, 'error', { configurable: true, value: { code: 4 } });
  player.dispatchEvent(new Event('error'));
  expect(document.getElementById('timelapse-playback-status').textContent).toContain('Video playback failed');
  expect(deps.showToast).not.toHaveBeenCalled();
});

it('stays silent while the page is being torn down, and recovers after a back/forward restore', () => {
  const { deps } = mountTimelapse('all');
  const player = document.getElementById('timelapse-player');
  player.src = '/synthetic.mp4';
  Object.defineProperty(player, 'error', { configurable: true, value: { code: 2 } });
  window.dispatchEvent(new Event('pagehide'));
  player.dispatchEvent(new Event('error'));
  expect(deps.showToast).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('pageshow'));
  player.dispatchEvent(new Event('error'));
  expect(document.getElementById('timelapse-playback-status').textContent).toContain('Video playback failed');
  expect(deps.showToast).not.toHaveBeenCalled();
});

it('shows the filter block, hides the note, and enables every filter by default in All Photos', () => {
  mountTimelapse('all');
  expect(document.getElementById('timelapse-threshold-controls').hidden).toBe(false);
  expect(document.getElementById('timelapse-auto-quality-note').hidden).toBe(true);
  for (const [toggleId, sliderId] of FILTERS) {
    expect(document.getElementById(toggleId).checked).toBe(true);
    expect(document.getElementById(toggleId).getAttribute('role')).toBe('switch');
    expect(document.getElementById(sliderId).disabled).toBe(false);
    expect(document.getElementById(sliderId).getAttribute('aria-disabled')).toBeNull();
  }
});

it('disables only the slider whose own switch is off and re-enables it when switched back on', () => {
  mountTimelapse('all');
  const blurSwitch = document.getElementById('timelapse-blur-enabled');
  blurSwitch.checked = false;
  blurSwitch.dispatchEvent(new Event('change', { bubbles: true }));
  expect(document.getElementById('timelapse-blur-threshold').disabled).toBe(true);
  expect(document.getElementById('timelapse-blur-threshold').getAttribute('aria-disabled')).toBe('true');
  expect(document.getElementById('timelapse-dark-threshold').disabled).toBe(false);
  expect(document.getElementById('timelapse-condensation-threshold').disabled).toBe(false);

  blurSwitch.checked = true;
  blurSwitch.dispatchEvent(new Event('change', { bubbles: true }));
  expect(document.getElementById('timelapse-blur-threshold').disabled).toBe(false);
  expect(document.getElementById('timelapse-blur-threshold').getAttribute('aria-disabled')).toBeNull();
});

it('hides the filter block and shows the automatic-selection note in Daily Best', () => {
  mountTimelapse('all');
  setMode('daily-best');
  expect(document.getElementById('timelapse-threshold-controls').hidden).toBe(true);
  expect(document.getElementById('timelapse-auto-quality-note').hidden).toBe(false);
});

it('restores the filter block when switching back to All Photos', () => {
  mountTimelapse('daily-best');
  expect(document.getElementById('timelapse-threshold-controls').hidden).toBe(true);
  setMode('all');
  expect(document.getElementById('timelapse-threshold-controls').hidden).toBe(false);
  expect(document.getElementById('timelapse-auto-quality-note').hidden).toBe(true);
});

it('sends explicit dark/blur/fog enable flags plus slider values in the render body', async () => {
  mountTimelapse('all');
  document.getElementById('timelapse-blur-enabled').checked = false;
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
  vi.stubGlobal('fetch', fetchMock);

  document.getElementById('btn-generate-timelapse').click();
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());

  const [, options] = fetchMock.mock.calls[0];
  const body = JSON.parse(options.body);
  expect(body.mode).toBe('all');
  expect(body.darkEnabled).toBe(true);
  expect(body.blurEnabled).toBe(false);
  expect(body.fogEnabled).toBe(true);
  expect(body.blurThreshold).toBe(35);
  expect(body.darkThreshold).toBe(35);
  expect(body.condensationThreshold).toBe(25);
  expect(body).not.toHaveProperty('skipBlurry');
});

it('applies render-status enable flags to the switches and re-syncs the sliders', async () => {
  document.body.innerHTML = timelapseMarkup();
  document.getElementById('timelapse-mode').value = 'all';
  const ctx = {
    state: { terrariumsRegistry: [{ id: 'custom' }], activeTerrarium: 'custom' },
    deps: {
      apiPathForTerrarium: (url, id) => `${url}?terrarium=${id}`,
      getActiveTerrarium: () => ({ has_camera: true }),
      getTerrariumName: () => 'Custom',
      showToast: vi.fn(),
      showConfirmDialog: vi.fn()
    },
    actions: {}
  };
  initRenderStatus(ctx, ctx.deps, { signal: abortController.signal });
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ status: 'idle', mode: 'all', darkEnabled: false, blurEnabled: true, fogEnabled: false })
  })));

  await checkRenderStatus();

  expect(document.getElementById('timelapse-dark-enabled').checked).toBe(false);
  expect(document.getElementById('timelapse-blur-enabled').checked).toBe(true);
  expect(document.getElementById('timelapse-condensation-enabled').checked).toBe(false);
  expect(document.getElementById('timelapse-dark-threshold').disabled).toBe(true);
  expect(document.getElementById('timelapse-condensation-threshold').disabled).toBe(true);
  expect(document.getElementById('timelapse-blur-threshold').disabled).toBe(false);
});

it('leaves switch values untouched when render-status mode is daily-best', async () => {
  document.body.innerHTML = timelapseMarkup();
  document.getElementById('timelapse-mode').value = 'all';
  document.getElementById('timelapse-blur-enabled').checked = false;
  document.getElementById('timelapse-dark-enabled').checked = true;
  document.getElementById('timelapse-condensation-enabled').checked = true;

  const ctx = {
    state: { terrariumsRegistry: [{ id: 'custom' }], activeTerrarium: 'custom' },
    deps: {
      apiPathForTerrarium: (url, id) => `${url}?terrarium=${id}`,
      getActiveTerrarium: () => ({ has_camera: true }),
      getTerrariumName: () => 'Custom',
      showToast: vi.fn(),
      showConfirmDialog: vi.fn()
    },
    actions: {}
  };
  initRenderStatus(ctx, ctx.deps, { signal: abortController.signal });
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ status: 'idle', mode: 'daily-best', darkEnabled: true, blurEnabled: true, fogEnabled: true })
  })));

  await checkRenderStatus();

  expect(document.getElementById('timelapse-blur-enabled').checked).toBe(false);
  expect(document.getElementById('timelapse-dark-enabled').checked).toBe(true);
  expect(document.getElementById('timelapse-condensation-enabled').checked).toBe(true);
});

it('sends all three filter switches off in the render body when unchecked by user', async () => {
  mountTimelapse('all');
  document.getElementById('timelapse-dark-enabled').checked = false;
  document.getElementById('timelapse-blur-enabled').checked = false;
  document.getElementById('timelapse-condensation-enabled').checked = false;
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
  vi.stubGlobal('fetch', fetchMock);

  document.getElementById('btn-generate-timelapse').click();
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());

  const [, options] = fetchMock.mock.calls[0];
  const body = JSON.parse(options.body);
  expect(body.mode).toBe('all');
  expect(body.darkEnabled).toBe(false);
  expect(body.blurEnabled).toBe(false);
  expect(body.fogEnabled).toBe(false);
});

it('locks all render inputs and marks panel busy when setTimelapseControlsLocked(true) is called', () => {
  const { ctx } = mountTimelapse('all');
  setTimelapseControlsLocked(true, ctx.state);

  expect(isTimelapseControlsLocked(ctx.state)).toBe(true);
  const panel = document.getElementById('timelapse-controls-container');
  expect(panel.getAttribute('aria-busy')).toBe('true');

  const inputs = [
    'timelapse-mode',
    'timelapse-output',
    'timelapse-downscale-hd',
    'timelapse-crossfade',
    'timelapse-stabilize',
    'timelapse-dark-enabled',
    'timelapse-blur-enabled',
    'timelapse-condensation-enabled',
    'timelapse-dark-threshold',
    'timelapse-blur-threshold',
    'timelapse-condensation-threshold',
    'timelapse-start-date',
    'timelapse-end-date',
    'timelapse-start-time',
    'timelapse-end-time'
  ];
  for (const id of inputs) {
    const el = document.getElementById(id);
    expect(el.disabled).toBe(true);
    expect(el.getAttribute('aria-disabled')).toBe('true');
  }

  // Toggling while locked preserves disabled sliders
  setTimelapseControlsLocked(false, ctx.state);
  expect(isTimelapseControlsLocked(ctx.state)).toBe(false);
  expect(panel.hasAttribute('aria-busy')).toBe(false);
  expect(document.getElementById('timelapse-mode').disabled).toBe(false);
  expect(document.getElementById('timelapse-dark-threshold').disabled).toBe(false);
});

it('cancels timelapse generation via confirm dialog when cancel button is clicked', async () => {
  const confirmMock = vi.fn(async () => true);
  const { deps } = mountTimelapse('all', { ports: { showConfirmDialog: confirmMock }, state: { timelapseRenderId: 'current-job' } });
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ message: 'Timelapse generation cancelled.' }) }));
  vi.stubGlobal('fetch', fetchMock);

  const cancelBtn = document.getElementById('btn-cancel-timelapse');
  expect(cancelBtn).toBeTruthy();
  cancelBtn.click();

  await vi.waitFor(() => expect(confirmMock).toHaveBeenCalled());
  expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
    title: 'Cancel generation?',
    variant: 'danger'
  }));

  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toContain('/api/timelapse/cancel');
  expect(options.method).toBe('POST');
  expect(JSON.parse(options.body)).toEqual({ renderId: 'current-job' });
  await vi.waitFor(() => {
    expect(deps.showToast).toHaveBeenCalledWith('Timelapse generation cancelled.', 'info');
  });
});

it('uses showConfirmDialog instead of window.confirm for timelapse video deletion', async () => {
  document.body.innerHTML = timelapseMarkup();
  const select = document.getElementById('timelapse-video-select');
  const opt = document.createElement('option');
  opt.value = 'timelapse_2026-09-19.mp4';
  opt.textContent = '2026-09-19';
  select.appendChild(opt);
  select.value = 'timelapse_2026-09-19.mp4';

  const confirmMock = vi.fn(async () => true);
  const windowConfirmMock = vi.fn(() => true);
  window.confirm = windowConfirmMock;

  const deps = {
    showConfirmDialog: confirmMock,
    apiPathForTerrarium: (url, id) => `${url}?terrarium=${id}`,
    showToast: vi.fn(),
    checkRenderStatus: vi.fn(),
    getActiveTerrarium: () => ({ has_camera: true }),
    getTerrariumName: () => 'Custom'
  };
  const ctx = {
    state: { activeTerrarium: 'custom', terrariumsRegistry: [{ id: 'custom' }] },
    deps,
    actions: {}
  };
  initRenderStatus(ctx, deps, { signal: abortController.signal });

  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
  vi.stubGlobal('fetch', fetchMock);

  document.getElementById('btn-delete-timelapse').click();

  await vi.waitFor(() => expect(confirmMock).toHaveBeenCalled());
  expect(windowConfirmMock).not.toHaveBeenCalled();
  expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
    title: 'Delete video?',
    variant: 'danger'
  }));
});
