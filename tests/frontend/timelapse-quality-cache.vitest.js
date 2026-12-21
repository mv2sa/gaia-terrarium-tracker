import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import markup from '../../public/html/11-tab-settings-sensors-sighting-timelapse.html?raw';
import { showConfirmDialog } from '../../public/components.js';
import { bindTimelapseControls, setTimelapseControlsLocked } from '../../public/app/features/core/timelapse-controls.js';
import { init as initRenderStatus, checkRenderStatus } from '../../public/app/features/core/render-status.js';

const CAMERA = { id: 'preview-fern', name: 'Fern & Moss', has_camera: true };
const OTHER = { id: 'preview-maple', name: 'Maple', has_camera: true };
const button = () => document.getElementById('btn-clear-timelapse-quality-cache');
const result = () => document.getElementById('timelapse-quality-cache-status');
const response = (status = 200, body = { clearedCount: 2 }) => ({ status, json: async () => body });
const deferred = () => {
  let resolve;
  const promise = new Promise(complete => { resolve = complete; });
  return { promise, resolve };
};

let ctx;
let ports;
let controller;
let fetchMock;

function bind(signal = controller.signal) {
  bindTimelapseControls(ctx, ports, { signal });
}

beforeEach(() => {
  document.body.innerHTML = markup;
  ctx = { state: { activeTerrarium: CAMERA.id, defaultTerrarium: CAMERA.id, evidenceEpoch: 0, terrariumsRegistry: [CAMERA, OTHER] } };
  ports = {
    apiPathForTerrarium: vi.fn((path, id) => `${path}${path.includes('?') ? '&' : '?'}terrarium=${id}`),
    getActiveTerrarium: vi.fn(() => CAMERA),
    getTerrariumName: vi.fn(() => 'Fallback name'),
    showToast: vi.fn(),
    showConfirmDialog: vi.fn(async () => true),
    checkRenderStatus: vi.fn(),
    reloadTimelapsePlayer: vi.fn()
  };
  controller = new AbortController();
  fetchMock = vi.fn(async () => response());
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  controller.abort();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it.each(['changed', 'checking'])('keeps the quality cache when the account is %s during confirmation', async state => {
  bind();
  button().click();
  expect(ports.showConfirmDialog).toHaveBeenCalledOnce();
  if (state === 'checking') ctx.state.experimentalFeatures = { recordCheckRequired: true };
  else ctx.state.auth = { userId: 'new-account' };
  await vi.waitFor(() => expect(button().getAttribute('aria-disabled')).toBe('false'));
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each(['daily-best', 'all'])('keeps clear secondary and available in %s without changing selection or playback', async mode => {
  const el = id => document.getElementById(id);
  el('timelapse-mode').value = mode;
  el('timelapse-start-date').value = '2026-10-01';
  el('timelapse-crossfade').checked = false;
  el('timelapse-video-select').add(new Option('Saved', 'saved.mp4', false, true));
  el('timelapse-player-card').hidden = false;
  el('timelapse-source-coverage').textContent = 'Current coverage';
  el('timelapse-render-status').textContent = 'Prior render notice';
  const storage = el('timelapse-storage-recovery');
  ctx.state.timelapseRenderRevision = 12;
  bind();
  storage.hidden = false;
  storage.textContent = 'Prior storage diagnostic';
  const controls = el('timelapse-controls-container');
  const snapshot = () => ({
    markup: controls.innerHTML,
    values: [...controls.querySelectorAll('input, select')].map(field => [field.value, field.checked]),
    revision: ctx.state.timelapseRenderRevision
  });
  const before = snapshot();

  expect(el('timelapse-quality-cache').hidden).toBe(false);
  expect(button().classList.contains('secondary')).toBe(true);
  expect([...el('timelapse-settings-section').querySelectorAll('button.primary')].map(item => item.id)).toEqual(['btn-generate-timelapse']);
  expect(result().getAttribute('role')).toBe('status');
  button().click();

  await vi.waitFor(() => expect(result().textContent).toBe('Cleared 2 saved photo quality checks.'));
  expect(ports.showConfirmDialog).toHaveBeenCalledWith({
    title: 'Clear quality cache for Fern & Moss?', confirmLabel: 'Clear quality cache',
    cancelLabel: 'Cancel', variant: 'danger', icon: 'database'
  });
  expect(ports.apiPathForTerrarium).toHaveBeenCalledWith('/api/timelapse/quality-cache', CAMERA.id);
  expect(fetchMock.mock.calls).toEqual([[`/api/timelapse/quality-cache?terrarium=${CAMERA.id}`, { method: 'DELETE' }]]);
  expect(snapshot()).toEqual(before);
  expect(ports.checkRenderStatus).not.toHaveBeenCalled();
  expect(ports.reloadTimelapsePlayer).not.toHaveBeenCalled();
  expect(ports.showToast).not.toHaveBeenCalled();
});

it('renders enclosure names as literal title text in the shared dialog without body copy', async () => {
  ctx.state.terrariumsRegistry = [{ ...CAMERA, name: '<em>Moss</em> & Fern' }];
  ports.showConfirmDialog.mockImplementation(showConfirmDialog);
  bind();
  button().focus();
  button().click();
  const title = document.getElementById('system-dialog-title');
  const confirm = document.getElementById('system-dialog-confirm');
  try {
    await vi.waitFor(() => expect(document.activeElement).toBe(confirm));
    expect(title.textContent).toBe('Clear quality cache for <em>Moss</em> & Fern?');
    expect(title.children).toHaveLength(0);
    expect(document.getElementById('system-dialog-message').textContent).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    document.getElementById('system-dialog-cancel').click();
  }
  await vi.waitFor(() => expect(button().getAttribute('aria-disabled')).toBe('false'));
  expect(document.activeElement).toBe(button());
  expect(fetchMock).not.toHaveBeenCalled();
});

it('guards duplicate activation while asking and while sending; Cancel sends nothing', async () => {
  const confirmation = deferred();
  const request = deferred();
  ports.showConfirmDialog.mockReturnValueOnce(confirmation.promise);
  fetchMock.mockReturnValueOnce(request.promise);
  bind();

  button().click();
  button().click();
  expect(button().getAttribute('aria-disabled')).toBe('true');
  expect(ports.showConfirmDialog).toHaveBeenCalledTimes(1);
  confirmation.resolve(false);
  await vi.waitFor(() => expect(button().getAttribute('aria-disabled')).toBe('false'));
  expect(fetchMock).not.toHaveBeenCalled();
  expect(result().textContent).toBe('');

  button().click();
  await vi.waitFor(() => expect(result().textContent).toBe('Clearing saved photo quality checks…'));
  button().click();
  expect(ports.showConfirmDialog).toHaveBeenCalledTimes(2);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  request.resolve(response(200, { clearedCount: 0 }));
  await vi.waitFor(() => expect(result().textContent).toBe('The quality cache was already empty.'));
  expect(button().getAttribute('aria-disabled')).toBe('false');
});

it('disables during a render and refuses confirmation overtaken by a render', async () => {
  const confirmation = deferred();
  ports.showConfirmDialog.mockReturnValueOnce(confirmation.promise);
  bind();
  setTimelapseControlsLocked(true, ctx.state);
  expect(button().getAttribute('aria-disabled')).toBe('true');
  button().click();
  expect(ports.showConfirmDialog).not.toHaveBeenCalled();

  setTimelapseControlsLocked(false, ctx.state);
  button().click();
  setTimelapseControlsLocked(true, ctx.state);
  confirmation.resolve(true);
  await confirmation.promise;
  expect(fetchMock).not.toHaveBeenCalled();
  expect(button().getAttribute('aria-disabled')).toBe('true');
  setTimelapseControlsLocked(false, ctx.state);
  expect(button().getAttribute('aria-disabled')).toBe('false');
});

it.each([
  ['missing enclosure', { activeTerrarium: null }],
  ['unknown enclosure', { activeTerrarium: 'unknown' }],
  ['enclosure without a camera', { terrariumsRegistry: [{ ...CAMERA, has_camera: false }] }],
  ['demo mode', { demoModeActive: true }],
  ['demo role', { auth: { role: 'demo' } }],
  ['demo entry', { terrariumsRegistry: [{ ...CAMERA, demo: true }] }]
])('offers no clear action for %s and never uses the default', (_name, overrides) => {
  Object.assign(ctx.state, overrides);
  bind();
  expect(document.getElementById('timelapse-quality-cache').hidden).toBe(true);
  button().click();
  expect(ports.showConfirmDialog).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('supports saved camera frames when the live camera is disabled but a source prefix exists', () => {
  ctx.state.terrariumsRegistry = [{ ...CAMERA, has_camera: false, camera_prefix: 'camera_' }];
  bind();
  expect(document.getElementById('timelapse-quality-cache').hidden).toBe(false);
  expect(button().getAttribute('aria-disabled')).toBe('false');
});

it.each([
  [409, { error: '/private/location' }, 'Photo quality is in use. Wait for the current timelapse or file-list request to finish, then try again.'],
  [503, { error: '/private/location' }, 'The quality cache is temporarily unavailable. Try again later.'],
  [500, { error: '/private/location' }, 'The quality cache could not be cleared. Try again.'],
  [200, { clearedCount: -1 }, 'The quality cache could not be cleared. Try again.'],
  [200, { clearedCount: 1 }, 'Cleared 1 saved photo quality check.']
])('maps HTTP %s to local allowlisted feedback', async (status, body, message) => {
  fetchMock.mockResolvedValueOnce(response(status, body));
  bind();
  button().click();
  await vi.waitFor(() => expect(result().textContent).toBe(message));
  expect(button().getAttribute('aria-disabled')).toBe('false');
});

it('reports a safe local message on a network or parsing error', async () => {
  fetchMock.mockRejectedValueOnce(new Error('/private/network-location'));
  fetchMock.mockResolvedValueOnce({ status: 200, json: async () => { throw new Error('/private/parsing-location'); } });
  bind();
  for (const attempt of [1, 2]) {
    button().click();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(attempt));
    await vi.waitFor(() => expect(result().textContent).toBe('The quality cache could not be cleared. Try again.'));
    expect(button().getAttribute('aria-disabled')).toBe('false');
  }
});

it.each(['scope round trip', 'rebind'])('suppresses an earlier confirmation after a %s', async reason => {
  const confirmation = deferred();
  ports.showConfirmDialog.mockReturnValueOnce(confirmation.promise);
  bind();
  button().click();
  if (reason === 'rebind') {
    bind();
  } else {
    ctx.state.activeTerrarium = OTHER.id;
    ctx.state.evidenceEpoch++;
    ctx.state.activeTerrarium = CAMERA.id;
    ctx.state.evidenceEpoch++;
  }
  confirmation.resolve(true);
  await confirmation.promise;
  expect(fetchMock).not.toHaveBeenCalled();
  expect(result().textContent).toBe('');
  expect(button().getAttribute('aria-disabled')).toBe('false');
});

it('clears local progress at enclosure change and ignores the earlier response while the new scope succeeds', async () => {
  const first = deferred();
  fetchMock.mockReturnValueOnce(first.promise);
  bind();
  button().click();
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  ctx.state.activeTerrarium = OTHER.id;
  ctx.state.evidenceEpoch++;
  initRenderStatus(ctx, ports, { signal: controller.signal });
  fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'idle' }) });
  await checkRenderStatus();
  expect(result().textContent).toBe('');
  expect(button().getAttribute('aria-disabled')).toBe('false');

  button().click();
  await vi.waitFor(() => expect(result().textContent).toBe('Cleared 2 saved photo quality checks.'));
  expect(fetchMock).toHaveBeenLastCalledWith(`/api/timelapse/quality-cache?terrarium=${OTHER.id}`, { method: 'DELETE' });
  first.resolve(response(409));
  await first.promise;
  await Promise.resolve();
  expect(result().textContent).toBe('Cleared 2 saved photo quality checks.');
});

it('does not repaint after the binding aborts while a clear is in flight', async () => {
  const first = deferred();
  fetchMock.mockReturnValueOnce(first.promise);
  bind();
  button().click();
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  controller.abort();
  first.resolve(response(409));
  await first.promise;
  await Promise.resolve();
  expect(document.getElementById('timelapse-quality-cache').hidden).toBe(true);
  expect(result().textContent).toBe('');
});

it('keeps the same enclosure disabled across rebind until its earlier request settles without repainting', async () => {
  const first = deferred();
  fetchMock.mockReturnValueOnce(first.promise);
  bind();
  button().click();
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  bind();
  expect(result().textContent).toBe('');
  expect(button().getAttribute('aria-disabled')).toBe('true');
  button().click();
  expect(ports.showConfirmDialog).toHaveBeenCalledTimes(1);
  first.resolve(response(503));
  await vi.waitFor(() => expect(button().getAttribute('aria-disabled')).toBe('false'));
  expect(result().textContent).toBe('');
});
