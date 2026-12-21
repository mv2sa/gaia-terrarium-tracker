import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindTimelapseControls } from '../../public/app/features/core/timelapse-controls.js';
import { init as initRenderStatus, checkRenderStatus } from '../../public/app/features/core/render-status.js';
import { init as initPlayer } from '../../public/app/features/core/timelapse-player.js';
import { sanitizeTimelapseStorage } from '../../public/app/features/core/timelapse-storage-recovery.js';
import { bindFieldDrafts, hasUnsavedDrafts } from '../../public/app/core/field-drafts.js';

const fragment = readFileSync('public/html/11-tab-settings-sensors-sighting-timelapse.html', 'utf8');
const el = id => document.getElementById(id);
const GiB = 1024 ** 3;
const diagnostic = overrides => ({ target: 'scratch', stage: 'selection', reason: 'staging_limit', availableBytes: 3 * GiB,
  reserveBytes: GiB, requestedBytes: 5 * GiB, reservedBytes: 0, limitBytes: 4 * GiB, ...overrides });
let ctx, ports, controller, status, post, releaseDrafts;
const recovery = () => el('timelapse-storage-recovery');
function expectMinimalPanel() {
  expect([...recovery().children].map(node => node.tagName)).toEqual(['P', 'DL', 'DETAILS']);
  expect(recovery().lastElementChild.matches('details.timelapse-storage-details')).toBe(true);
  expect(recovery().querySelector('button, a, [data-storage-action], .timelapse-storage-note')).toBeNull();
  expect(recovery().textContent).not.toMatch(/Daily Best usually|Existing saved videos are unchanged|Saved videos remain available/);
}
const edit = (id, value) => {
  const field = el(id);
  field.focus();
  if (typeof value === 'boolean') field.checked = value;
  else field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
};
const options = ({ exceptMode = false } = {}) => Object.fromEntries([...document.querySelectorAll('#timelapse-controls-container input, #timelapse-controls-container select')]
  .filter(field => !exceptMode || field.id !== 'timelapse-mode').map(field => [field.id, [field.value, field.checked]]));
async function failure(storage = diagnostic()) {
  status = { status: 'error', error: '/private/raw-worker-error', storage, videoExists: true, videoUrl: '/synthetic-saved.mp4' };
  await checkRenderStatus();
}

beforeEach(() => {
  window.localStorage.clear();
  document.body.innerHTML = fragment;
  el('timelapse-mode').value = 'all';
  controller = new AbortController();
  ctx = { state: { activeTerrarium: 'custom-pond', terrariumsRegistry: [{ id: 'custom-pond' }] } };
  ports = {
    apiPathForTerrarium: (url, id) => `${url}${url.includes('?') ? '&' : '?'}terrarium=${id}`,
    getActiveTerrarium: () => ({ has_camera: true }), getTerrariumName: () => 'Custom pond',
    showToast: vi.fn(), showConfirmDialog: vi.fn(async () => true), checkRenderStatus: vi.fn(checkRenderStatus), reloadTimelapsePlayer: vi.fn()
  };
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  status = { status: 'idle', videoExists: true, videoUrl: '/synthetic-saved.mp4' };
  post = { ok: false, json: async () => ({ storage: diagnostic(), message: '/private/raw-error' }) };
  vi.stubGlobal('fetch', vi.fn(async (url, init) => init?.method === 'POST' ? post
    : { ok: true, json: async () => url.includes('/videos') ? { videos: [] } : status }));
  initPlayer(ctx);
  initRenderStatus(ctx, ports, { signal: controller.signal });
  bindTimelapseControls(ctx, ports, { signal: controller.signal });
});

afterEach(() => {
  controller.abort();
  releaseDrafts?.(); releaseDrafts = null;
  document.body.replaceChildren();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe('storage diagnostics and recovery in the actual timelapse fragment', () => {
  it('handles a refused POST locally without touching the saved video, drafts or preferences', async () => {
    releaseDrafts = bindFieldDrafts({ rendered: () => true });
    edit('timelapse-start-date', '2026-10-01');
    edit('timelapse-end-date', '2026-10-05');
    await checkRenderStatus();
    const saved = el('timelapse-player').src;
    const before = options();
    el('btn-generate-timelapse').click();
    await vi.waitFor(() => expect(recovery().hidden).toBe(false));
    expect(el('timelapse-render-status').textContent).toBe('This selection needs more temporary storage.');
    expect(el('btn-generate-timelapse').nextElementSibling).toBe(el('timelapse-render-status'));
    expect(recovery().previousElementSibling).toBe(el('timelapse-render-status'));
    expect(recovery().nextElementSibling).toBe(el('timelapse-progress-container'));
    expect(recovery().textContent).not.toContain('/private');
    expectMinimalPanel();
    expect(ports.showToast).toHaveBeenLastCalledWith('This selection needs more temporary storage.', 'error');
    expect(el('timelapse-player-card').hidden).toBe(false);
    expect(el('timelapse-player').src).toBe(saved);
    expect(options()).toEqual(before);
    expect(hasUnsavedDrafts()).toBe(true);
    expect(el('btn-generate-timelapse').disabled).toBe(false);
    expect(el('timelapse-mode').disabled).toBe(false);
    expect(ports.checkRenderStatus).not.toHaveBeenCalled();
  });

  it('handles an accepted start then asynchronous storage failure, and retires it on a successful retry', async () => {
    post = { ok: true, json: async () => ({ status: 'started' }) };
    status = { status: 'rendering', pct: 10 };
    el('btn-generate-timelapse').click();
    await vi.waitFor(() => expect(ctx.state.timelapseRendering).toBe(true));
    expect(recovery().hidden).toBe(true);
    await failure(diagnostic({ reason: 'reserve' }));
    expect(recovery().hidden).toBe(false);
    expectMinimalPanel();
    expect(el('timelapse-player-card').hidden).toBe(false);
    expect(el('timelapse-player').src).toContain('synthetic-saved.mp4');
    status = { status: 'idle', videoExists: true, videoUrl: '/synthetic-new.mp4' };
    el('btn-generate-timelapse').click();
    expect(recovery().hidden).toBe(true);
    await vi.waitFor(() => expect(el('timelapse-player').src).toContain('synthetic-new.mp4'));
    expect(recovery().hidden).toBe(true);
  });

  it('leaves mode changes to the existing selector, preserving options and drafts without an automatic request', async () => {
    releaseDrafts = bindFieldDrafts({ rendered: () => true });
    for (const [id, value] of Object.entries({ 'timelapse-output': 'dated', 'timelapse-start-date': '2026-10-01',
      'timelapse-end-date': '2026-10-05', 'timelapse-start-time': '08:00', 'timelapse-end-time': '20:00',
      'timelapse-blur-enabled': false, 'timelapse-dark-enabled': false, 'timelapse-condensation-enabled': true,
      'timelapse-dark-threshold': '64', 'timelapse-blur-threshold': '47', 'timelapse-condensation-threshold': '29',
      'timelapse-downscale-hd': true, 'timelapse-crossfade': false, 'timelapse-stabilize': false })) edit(id, value);
    el('btn-generate-timelapse').click();
    await vi.waitFor(() => expect(recovery().hidden).toBe(false));
    expectMinimalPanel();
    expect(el('timelapse-mode').value).toBe('all');
    const before = options({ exceptMode: true });
    const requestCount = fetch.mock.calls.length;
    edit('timelapse-mode', 'daily-best');
    expect(el('timelapse-mode').value).toBe('daily-best');
    expect(options({ exceptMode: true })).toEqual(before);
    expect(fetch).toHaveBeenCalledTimes(requestCount);
    expect(ports.showConfirmDialog).not.toHaveBeenCalled();
    expect(hasUnsavedDrafts()).toBe(true);
    expect(recovery().hidden).toBe(true);
    expect(el('timelapse-threshold-controls').hidden).toBe(true);
    expect(el('timelapse-auto-quality-note').hidden).toBe(false);
    expect(el('link-ffmpeg-list').href).toContain('mode=daily-best');
    expect(el('link-ffmpeg-list').href).toContain('blurEnabled=false');
    expect(document.activeElement).toBe(el('timelapse-mode'));
    await failure();
    expect(recovery().hidden).toBe(true); // old status cannot revive a diagnostic retired by an edit
    expect(options({ exceptMode: true })).toEqual(before);
  });

  it('keeps the existing range disclosure and fields usable without changing limits or making requests', async () => {
    el('timelapse-start-date').value = '2026-10-01';
    await failure();
    const before = options(), requests = fetch.mock.calls.length;
    document.querySelector('.timelapse-range > summary').click();
    expect(document.querySelector('.timelapse-range').open).toBe(true);
    el('timelapse-start-date').focus();
    expect(document.activeElement).toBe(el('timelapse-start-date'));
    expect(options()).toEqual(before);
    expect(fetch).toHaveBeenCalledTimes(requests);
    expect(ports.showConfirmDialog).not.toHaveBeenCalled();
    expect(recovery().hidden).toBe(false);
    edit('timelapse-start-date', '2026-10-02');
    expect(recovery().hidden).toBe(true);
    expect(el('link-ffmpeg-list').href).toContain('startDate=2026-10-02');
    expect(fetch).toHaveBeenCalledTimes(requests);
  });

  it.each([
    [{ stage: 'preflight', reason: 'reserve', availableBytes: GiB / 2, requestedBytes: null }, 'minimum free-space requirement'],
    [{ reason: 'reserve', availableBytes: GiB / 2 }, 'minimum free-space requirement'],
    [{ reason: 'staging_limit', availableBytes: GiB / 2 }, 'minimum free-space requirement'],
    [{ target: 'output', reason: 'reserve' }, 'free video storage'],
    [{ reason: 'enospc' }, 'free temporary storage'],
    [{ target: 'output', stage: 'encoding', reason: 'edquot' }, 'storage quota'],
    [{ reason: 'probe_unavailable', availableBytes: null, reserveBytes: null }, 'does not mean the disk is full'],
    [{ stage: 'cleanup', reason: 'cleanup_pending' }, 'resolve pending timelapse cleanup']
  ])('foregrounds operator recovery for %j, without suggesting sampling is a remedy', async (overrides, copy) => {
    await failure(diagnostic(overrides));
    expect(recovery().hidden).toBe(false);
    expect(recovery().textContent).toContain(copy);
    expectMinimalPanel();
    expect(recovery().textContent).not.toContain('Daily Best');
  });

  it.each(['all', 'daily-best'])('keeps the panel read-only and the selected mode unchanged in %s', async mode => {
    el('timelapse-mode').value = mode;
    await failure();
    expectMinimalPanel();
    expect(el('timelapse-mode').value).toBe(mode);
    expect(ports.showConfirmDialog).not.toHaveBeenCalled();
  });

  it('retires the diagnostic when a poll detects a browser-synchronized preference change', async () => {
    await failure();
    el('timelapse-stabilize').checked = !el('timelapse-stabilize').checked;
    await failure();
    expect(ports.showConfirmDialog).not.toHaveBeenCalled();
    expect(recovery().hidden).toBe(true);
    await failure();
    expect(recovery().hidden).toBe(true);
  });

  it('allowlists diagnostics and renders safe integers with units; unknown is never zero or HTML', async () => {
    const malicious = diagnostic({ availableBytes: '<img src=x onerror=alert(1)>', reserveBytes: -1,
      requestedBytes: Infinity, reservedBytes: Number.MAX_SAFE_INTEGER + 1, limitBytes: 0, path: '/private/photos', error: 'secret' });
    expect(sanitizeTimelapseStorage(malicious)).toEqual({ target: 'scratch', stage: 'selection', reason: 'staging_limit',
      availableBytes: null, reserveBytes: null, requestedBytes: null, reservedBytes: null, limitBytes: 0 });
    for (const raw of [null, {}, diagnostic({ target: '__proto__' }), diagnostic({ stage: '/private/path' }), diagnostic({ reason: '<script>' })]) {
      expect(sanitizeTimelapseStorage(raw)).toBeNull();
    }
    await failure(malicious);
    expect(recovery().querySelector('img, script')).toBeNull();
    expect(recovery().textContent).not.toMatch(/private|secret|Infinity|NaN|onerror/);
    expect([...recovery().querySelectorAll('dd')].map(node => node.textContent)).toEqual([
      'Unknown', 'Unknown', 'Temporary storage', 'Selecting photos', 'Unknown', 'Unknown', '0 B'
    ]);
  });

  it.each(['edit', 'abort', 'replacement'])('retires the diagnostic after %s', async action => {
    await failure();
    if (action === 'edit') edit('timelapse-output', 'dated');
    if (action === 'abort') controller.abort();
    if (action === 'replacement') bindTimelapseControls(ctx, ports, { signal: controller.signal });
    expect(el('timelapse-mode').value).toBe('all');
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    expect(recovery().hidden).toBe(true);
  });

  it('retires the diagnostic and resets the previous enclosure’s filters before the new status responds', async () => {
    await failure();
    expect(el('timelapse-mode').value).toBe('all');
    ctx.state.activeTerrarium = 'new-enclosure';
    let release;
    fetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = checkRenderStatus();
    expect(recovery().hidden).toBe(true);
    expect(el('timelapse-mode').value).toBe('daily-best');
    release({ ok: true, json: async () => ({ status: 'idle' }) });
    await pending;
    expect(el('timelapse-mode').value).toBe('daily-best');
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    expect(recovery().hidden).toBe(true);
  });

  it('retires the diagnostic after cancellation completes its status check', async () => {
    await failure();
    status = { status: 'rendering', renderId: 'new-attempt' };
    await checkRenderStatus();
    status = { status: 'idle', action: 'Generation cancelled.' };
    post = { ok: true, json: async () => ({ message: 'Cancelling generation…' }) };
    el('btn-cancel-timelapse').click();
    await vi.waitFor(() => expect(ports.checkRenderStatus).toHaveBeenCalledTimes(1));
    await ports.checkRenderStatus.mock.results[0].value;
    expect(el('timelapse-mode').value).toBe('all');
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(recovery().hidden).toBe(true);
  });

  it.each(['edit', 'enclosure', 'binding'])('prevents an older async poll from repainting after %s', async action => {
    let release;
    fetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = checkRenderStatus();
    if (action === 'edit') edit('timelapse-output', 'dated');
    if (action === 'enclosure') { ctx.state.activeTerrarium = 'another-pond'; await checkRenderStatus(); }
    if (action === 'binding') initRenderStatus(ctx, ports, { signal: controller.signal });
    const before = el('timelapse-render-status').textContent;
    release({ ok: true, json: async () => ({ status: 'error', storage: diagnostic(), error: 'stale' }) });
    await pending;
    expect(recovery().hidden).toBe(true);
    expect(el('timelapse-render-status').textContent).toBe(before);
  });

  it('prevents an older async poll from repainting after a new attempt completes its status check', async () => {
    let release;
    fetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = checkRenderStatus();
    post = { ok: true, json: async () => ({ status: 'started' }) };
    status = { status: 'idle' };
    el('btn-generate-timelapse').click();
    await vi.waitFor(() => expect(ports.checkRenderStatus).toHaveBeenCalledTimes(1));
    await ports.checkRenderStatus.mock.results[0].value;
    const before = el('timelapse-render-status').textContent;
    release({ ok: true, json: async () => ({ status: 'error', storage: diagnostic(), error: 'stale' }) });
    await pending;
    expect(recovery().hidden).toBe(true);
    expect(el('timelapse-render-status').textContent).toBe(before);
  });

  it('lets only the replacement binding handle a fresh attempt and ordinary control edits', async () => {
    await failure();
    bindTimelapseControls(ctx, ports, { signal: controller.signal });
    expect(recovery().hidden).toBe(true);
    el('btn-generate-timelapse').click();
    await vi.waitFor(() => expect(recovery().hidden).toBe(false));
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expectMinimalPanel();
    edit('timelapse-mode', 'daily-best');
    expect(el('timelapse-mode').value).toBe('daily-best');
    expect(ports.showConfirmDialog).not.toHaveBeenCalled();
    expect(recovery().hidden).toBe(true);
  });

  it('keeps the native storage disclosure open and focused across identical status polls', async () => {
    await failure();
    const details = recovery().lastElementChild;
    const summary = details.querySelector('summary');
    details.open = true;
    summary.focus();
    await failure();
    expectMinimalPanel();
    expect(recovery().lastElementChild).toBe(details);
    expect(details.open).toBe(true);
    expect(document.activeElement).toBe(summary);
  });

  it('keeps generic/legacy failures compatible and ignores storage on success', async () => {
    status = { status: 'idle', storage: diagnostic(), videoExists: true, videoUrl: '/synthetic-saved.mp4' };
    await checkRenderStatus();
    expect(recovery().hidden).toBe(true);
    status = { status: 'error', error: 'Legacy fixture error', storage: null };
    await checkRenderStatus();
    expect(el('timelapse-render-status').textContent).toBe('Error: Legacy fixture error');
    expect(recovery().hidden).toBe(true);
  });

  it('does not expose raw POST/status errors when a diagnostic is malformed, or retain diagnostics after a legacy failure', async () => {
    post = { ok: false, json: async () => ({ storage: diagnostic({ target: '/private/path' }), message: '/private/raw-error' }) };
    el('btn-generate-timelapse').click();
    await vi.waitFor(() => expect(el('timelapse-render-status').textContent).toContain('could not be assessed'));
    expect(el('timelapse-render-status').textContent).not.toContain('/private');
    expect(recovery().hidden).toBe(true);
    await failure();
    expect(recovery().hidden).toBe(false);
    status = { status: 'error', error: 'Legacy failure' };
    await checkRenderStatus();
    expect(recovery().hidden).toBe(true);
    expect(el('timelapse-render-status').textContent).toBe('Error: Legacy failure');
  });
});
