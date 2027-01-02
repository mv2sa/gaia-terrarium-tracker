import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import timelapse from '../../public/html/11-tab-settings-sensors-sighting-timelapse.html?raw';
import { bindTimelapseControls, setTimelapseControlsLocked } from '../../public/app/features/core/timelapse-controls.js';
import { init, checkRenderStatus } from '../../public/app/features/core/render-status.js';
import { bindTimelapseStabilizationPreference, formatTimelapseStabilization, syncTimelapseStabilizationPreference } from '../../public/app/features/core/timelapse-stabilization-controls.js';

let controller;
let ctx;
let ports;
const input = () => document.getElementById('timelapse-stabilize');
const status = () => document.getElementById('timelapse-render-status');
const key = id => `gaia:timelapse-stabilize:${id}`;
const response = data => ({ ok: true, json: async () => data });

function mount(id = 'fern-house', state = {}) {
  document.body.innerHTML = timelapse;
  ctx = { state: { activeTerrarium: id, terrariumsRegistry: [{ id }], ...state } };
  ports = {
    apiPathForTerrarium: (url, activeId) => `${url}?terrarium=${activeId}`,
    getActiveTerrarium: () => ({ id: ctx.state.activeTerrarium, has_camera: ctx.state.has_camera !== false }),
    getTerrariumName: () => 'Fern house',
    showToast: vi.fn(), showConfirmDialog: vi.fn(async () => true),
    checkRenderStatus: vi.fn(), reloadTimelapsePlayer: vi.fn()
  };
  controller = new AbortController();
  bindTimelapseControls(ctx, ports, { signal: controller.signal });
  init(ctx, ports, { signal: controller.signal });
}

function change(enabled) {
  input().checked = enabled;
  input().dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => response({ status: 'idle' })));
});
afterEach(() => {
  controller?.abort();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  localStorage.clear();
});

describe('stabilization preference and render contract', () => {
  it.each(['daily-best', 'all'])('keeps an accessible default-on switch outside filters in %s', mode => {
    mount();
    document.getElementById('timelapse-mode').value = mode;
    document.getElementById('timelapse-mode').dispatchEvent(new Event('change'));
    expect(input().checked).toBe(true);
    expect(input().getAttribute('role')).toBe('switch');
    expect(input().dataset.dirtyIgnore).toBe('true');
    expect(input().classList.contains('switch-input')).toBe(true);
    expect(input().closest('#timelapse-threshold-controls')).toBeNull();
    expect(input().nextElementSibling.classList.contains('switch-state')).toBe(true);
    expect(document.getElementById(input().getAttribute('aria-labelledby')).textContent).toBe('Stabilize timelapse');
    expect(input().getAttribute('aria-describedby').split(' ').map(id => document.getElementById(id).textContent))
      .toEqual(['Browser saves per enclosure.', 'Original framing on failure.']);
  });

  it('persists false across remounts without borrowing any default ID key', async () => {
    localStorage.setItem(key('default'), 'false');
    mount();
    expect(input().checked).toBe(true);
    change(false);
    expect(localStorage.getItem(key('fern-house'))).toBe('false');
    controller.abort();
    mount();
    expect(input().checked).toBe(false);
    change(true);
    expect(localStorage.getItem(key('fern-house'))).toBe('true');
  });

  it('restores independent choices on enclosure switches, even when status fails', async () => {
    mount();
    change(false);
    ctx.state.activeTerrarium = 'new-explicit-id';
    fetch.mockResolvedValueOnce({ ok: false });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await checkRenderStatus();
    expect(input().checked).toBe(true);
    change(false);
    expect(localStorage.getItem(key('new-explicit-id'))).toBe('false');
    ctx.state.activeTerrarium = 'third';
    await checkRenderStatus();
    expect(input().checked).toBe(true);
    ctx.state.activeTerrarium = 'fern-house';
    await checkRenderStatus();
    expect(input().checked).toBe(false);
  });

  it.each(['', 'null', '0', '{}', 'FALSE', 'garbage'])('defaults on for corrupt stored %j', value => {
    localStorage.setItem(key('fern-house'), value);
    mount();
    expect(input().checked).toBe(true);
  });

  it('retains a session choice with blocked storage without forcing default off', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    mount();
    expect(input().checked).toBe(true);
    change(false);
    await checkRenderStatus();
    expect(input().checked).toBe(false);
    const state = ctx.state;
    controller.abort();
    mount('fern-house', state);
    expect(input().checked).toBe(false);
    const timing = document.getElementById('timelapse-stabilize-timing');
    expect(timing.textContent).toContain('Only in this tab');
    expect(input().getAttribute('aria-describedby').split(' ')).toContain(timing.id);
    Storage.prototype.setItem.mockRestore();
    Storage.prototype.getItem.mockRestore();
    change(true);
    expect(timing.textContent).toBe('Browser saves per enclosure.');
    expect(localStorage.getItem(key('fern-house'))).toBe('true');
  });

  it('distinguishes render options from the enclosure preference by description', () => {
    mount();
    const switches = [...document.querySelectorAll('#timelapse-controls-container [role="switch"]')];
    expect(switches).toHaveLength(6);
    for (const field of switches) {
      const descriptions = field.getAttribute('aria-describedby')?.split(' ').map(id => document.getElementById(id).textContent).join(' ');
      expect(descriptions).toContain(field === input() ? 'Browser saves per enclosure' : 'On Generate');
    }
  });

  it('never stores missing active IDs under a real/default enclosure', () => {
    mount(undefined);
    ctx.state.activeTerrarium = undefined;
    // Re-mount with the absent ID instead of allowing a stale DOM event to choose a scope.
    controller.abort();
    mount('unused', { activeTerrarium: undefined });
    change(false);
    expect(localStorage.length).toBe(0);
  });

  it('synchronizes idle tabs and cached enclosure choices and cleans up aborted listeners', async () => {
    mount();
    window.dispatchEvent(new StorageEvent('storage', { key: key('fern-house'), newValue: 'false' }));
    expect(input().checked).toBe(false);
    window.dispatchEvent(new StorageEvent('storage', { key: key('other-house'), newValue: 'false' }));
    expect(input().checked).toBe(false);
    ctx.state.activeTerrarium = 'other-house';
    await checkRenderStatus();
    expect(input().checked).toBe(false);
    controller.abort();
    window.dispatchEvent(new StorageEvent('storage', { key: key('other-house'), newValue: 'true' }));
    expect(input().checked).toBe(false);
    change(true);
    expect(localStorage.getItem(key('other-house'))).toBeNull();
  });

  it('ignores unrelated storage events and freezes preference during an active render', () => {
    mount();
    window.dispatchEvent(new StorageEvent('storage', { key: null, newValue: 'false' }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated', newValue: 'false' }));
    window.dispatchEvent(new StorageEvent('storage', { key: key(''), newValue: 'false' }));
    expect(input().checked).toBe(true);
    setTimelapseControlsLocked(true, ctx.state);
    window.dispatchEvent(new StorageEvent('storage', { key: key('fern-house'), newValue: 'false' }));
    expect(input().checked).toBe(true);
  });

  it('defers a cross-tab Off choice only until unlock, then uses it for the next render and enclosure return', async () => {
    mount();
    setTimelapseControlsLocked(true, ctx.state);
    localStorage.setItem(key('fern-house'), 'false');
    window.dispatchEvent(new StorageEvent('storage', { key: key('fern-house'), newValue: 'false' }));
    expect(input().checked).toBe(true);
    setTimelapseControlsLocked(false, ctx.state);
    expect(input().checked).toBe(false);
    // An idle periodic poll must not undo the deferred stored preference.
    await checkRenderStatus();
    expect(input().checked).toBe(false);
    ctx.state.activeTerrarium = 'other-house';
    await checkRenderStatus();
    expect(input().checked).toBe(true);
    ctx.state.activeTerrarium = 'fern-house';
    await checkRenderStatus();
    expect(input().checked).toBe(false);
    document.getElementById('btn-generate-timelapse').click();
    const [, options] = fetch.mock.calls.find(([url]) => url.startsWith('/api/timelapse/render?'));
    expect(JSON.parse(options.body).stabilize).toBe(false);
  });

  it('defaults on for cleared or corrupt values arriving from another tab', () => {
    mount();
    change(false);
    window.dispatchEvent(new StorageEvent('storage', { key: key('fern-house'), newValue: null }));
    expect(input().checked).toBe(true);
    window.dispatchEvent(new StorageEvent('storage', { key: key('fern-house'), newValue: 'garbage' }));
    expect(input().checked).toBe(true);
  });

  it('is null-safe and makes replacement bindings without a signal the sole preference owner', () => {
    document.body.innerHTML = timelapse;
    expect(() => syncTimelapseStabilizationPreference()).not.toThrow();
    expect(() => bindTimelapseStabilizationPreference()).not.toThrow();
    const state = { activeTerrarium: 'custom' };
    bindTimelapseStabilizationPreference(state);
    const write = vi.spyOn(Storage.prototype, 'setItem');
    bindTimelapseStabilizationPreference(state);
    change(false);
    expect(write).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new StorageEvent('storage', { key: key('custom'), newValue: 'true' }));
    expect(input().checked).toBe(true);
  });

  it('refuses to save a stale old-enclosure checkbox event under the new active ID', () => {
    mount();
    ctx.state.activeTerrarium = 'new-house';
    change(false);
    expect(input().checked).toBe(true);
    expect(localStorage.length).toBe(0);
  });

  it.each([true, false, 'absent'])('posts stabilize=%s from the checkbox, not the last result', async enabled => {
    mount();
    if (enabled === 'absent') input().remove();
    else change(enabled);
    document.getElementById('btn-generate-timelapse').click();
    expect(document.getElementById('timelapse-controls-container').getAttribute('aria-busy')).toBe('true');
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe('/api/timelapse/render?terrarium=fern-house');
    expect(JSON.parse(options.body).stabilize).toBe(enabled !== false);
  });

  it('locks the native switch without replacing its frozen choice', async () => {
    mount();
    change(false);
    fetch.mockResolvedValue(response({ status: 'rendering', stabilization: { status: 'pending', enabled: true } }));
    await checkRenderStatus();
    expect(input().disabled).toBe(true);
    expect(input().getAttribute('aria-disabled')).toBe('true');
    expect(input().checked).toBe(false);
    change(true);
    expect(input().checked).toBe(false);
    expect(localStorage.getItem(key('fern-house'))).toBe('false');
    setTimelapseControlsLocked(false, ctx.state);
    expect(input().disabled).toBe(false);
  });

  it('discloses original-source manual lists without adding a stabilization download parameter', () => {
    mount();
    const link = document.getElementById('link-ffmpeg-list');
    expect(link.href).not.toContain('stabiliz');
    expect(document.getElementById(link.getAttribute('aria-describedby')).textContent).toBe('Only videos are stabilized. File lists use original photos.');
  });

  it('does not report a delayed render start as success after the user cancels', async () => {
    mount();
    let resolveStart;
    fetch.mockImplementationOnce(() => new Promise(resolve => { resolveStart = resolve; }));
    document.getElementById('btn-generate-timelapse').click();
    fetch.mockResolvedValueOnce(response({ status: 'rendering', renderId: 'started' }));
    await checkRenderStatus();
    document.getElementById('btn-cancel-timelapse').click();
    await vi.waitFor(() => expect(ports.showToast).toHaveBeenCalledWith('Cancellation requested. Checking progress…', 'info'));
    resolveStart(response({ status: 'started' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(ports.showToast).not.toHaveBeenCalledWith('Timelapse generation started!', 'info');
  });

  it.each(['enclosure switch', 'abort and rebind', 'abort and remount'])('releases Cancel after a pending cancellation and %s', async scope => {
    mount('fern-house', { timelapseRenderId: 'former' });
    const cancel = document.getElementById('btn-cancel-timelapse');
    let resolveCancel;
    fetch.mockImplementationOnce(() => new Promise(resolve => { resolveCancel = resolve; }));
    cancel.click();
    await vi.waitFor(() => expect(cancel.disabled).toBe(true));
    if (scope === 'enclosure switch') {
      ctx.state.activeTerrarium = 'other-house';
    } else if (scope === 'abort and rebind') {
      controller.abort();
      controller = new AbortController();
      ctx = { state: { activeTerrarium: 'other-house', terrariumsRegistry: [{ id: 'other-house' }] } };
      bindTimelapseControls(ctx, ports, { signal: controller.signal });
      init(ctx, ports, { signal: controller.signal });
    } else {
      controller.abort();
      mount('other-house');
    }
    expect(document.getElementById('btn-cancel-timelapse').disabled).toBe(true);
    resolveCancel(response({ status: 'idle', action: 'Generation cancelled.' }));
    await Promise.resolve();
    expect(ports.showToast).not.toHaveBeenCalled();
    fetch.mockResolvedValue(response({ status: 'rendering', renderId: 'successor', stabilization: { status: 'pending' } }));
    await checkRenderStatus();
    const nextCancel = document.getElementById('btn-cancel-timelapse');
    expect(nextCancel.disabled).toBe(false);
    nextCancel.click();
    await vi.waitFor(() => expect(fetch.mock.calls.filter(([url]) => url.startsWith('/api/timelapse/cancel?'))).toHaveLength(2));
    expect(fetch.mock.calls.filter(([url]) => url.startsWith('/api/timelapse/cancel?'))[1][0]).toContain('terrarium=other-house');
    expect(JSON.parse(fetch.mock.calls.filter(([url]) => url.startsWith('/api/timelapse/cancel?'))[1][1].body)).toEqual({ renderId: 'successor' });
    await vi.waitFor(() => expect(nextCancel.disabled).toBe(false));
  });

  it.each([true, false])('restores Generate after a successful start and failed status request (camera=%s)', async hasCamera => {
    mount();
    const generate = document.getElementById('btn-generate-timelapse');
    ports.checkRenderStatus.mockImplementation(checkRenderStatus);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetch.mockResolvedValueOnce(response({ status: 'started' }));
    fetch.mockImplementationOnce(async () => {
      ctx.state.has_camera = hasCamera;
      throw new Error('Status unavailable');
    });
    generate.click();
    expect(generate.textContent.trim()).toBe('Starting Render...');
    expect(generate.querySelector('.ph-film-slate')).not.toBeNull();
    await vi.waitFor(() => expect(status().textContent).toBe('Render status unavailable. Reopen Timelapse & Capture to retry.'));
    expect(generate.disabled).toBe(!hasCamera);
    expect(generate.textContent.trim()).toBe('Generate Timelapse Video');
    expect(generate.querySelector('.ph-film-slate')).not.toBeNull();
    expect(input().disabled).toBe(false);
  });

  it('does not let a pre-start idle poll unlock a new request', async () => {
    mount();
    let resolvePoll;
    fetch.mockImplementationOnce(() => new Promise(resolve => { resolvePoll = resolve; }));
    const poll = checkRenderStatus();
    fetch.mockImplementationOnce(() => new Promise(() => {}));
    document.getElementById('btn-generate-timelapse').click();
    resolvePoll(response({ status: 'idle', stabilization: { status: 'aligned' } }));
    await poll;
    expect(input().disabled).toBe(true);
    expect(status().textContent).toBe('Contacting render server...');
  });
});

describe('stabilization result reporting', () => {
  it.each([
    [{ status: 'off' }, 'Stabilization off'],
    [{ status: 'pending' }, 'Aligning frames…'],
    [{ status: 'aligned', alignedFrames: 29, retainedArea: 0.956 }, 'Stabilized · 29 frames aligned · 96% image retained'],
    [{ status: 'aligned', alignedFrames: -1, retainedArea: 1.1 }, 'Stabilized'],
    [{ status: 'aligned', alignedFrames: 0.5, retainedArea: '0.9' }, 'Stabilized'],
    [{ status: 'aligned', alignedFrames: Infinity, retainedArea: NaN }, 'Stabilized'],
    [{ status: 'aligned', retainedArea: -0.1 }, 'Stabilized'],
    [{ status: 'aligned', alignedFrames: 0, retainedArea: 0 }, 'Original framing kept · no framing shift detected'],
    [{ status: 'bypassed', reason: 'unsupported' }, 'Original framing used · alignment unavailable'],
    [{ status: 'bypassed', reason: 'unsupported_frames' }, 'Original framing used · alignment unavailable. These frames do not support alignment.'],
    [{ status: 'bypassed', reason: 'crop_budget' }, 'Original framing used · alignment unavailable'],
    [{ status: 'bypassed', reason: 'crop_budget_exceeded' }, 'Original framing used · alignment unavailable. Alignment would crop too much of the image.'],
    [{ status: 'bypassed', reason: 'runner_busy' }, 'Original framing used · alignment unavailable. The alignment worker is busy.'],
    [{ status: 'bypassed', reason: 'timed_out' }, 'Original framing used · alignment unavailable. Alignment took too long.'],
    [{ status: 'bypassed', reason: 'timeout' }, 'Original framing used · alignment unavailable'],
    [{ status: 'bypassed', reason: 'crossfit_insufficient_inliers' }, 'Original framing used · alignment unavailable'],
    [{ status: 'bypassed', reason: '<script>private data</script>' }, 'Original framing used · alignment unavailable'],
    [{ status: 'bypassed', reason: 'toString' }, 'Original framing used · alignment unavailable'],
    [{ status: 'bypassed', reason: 'unsupported'.repeat(10) }, 'Original framing used · alignment unavailable'],
    [{ status: 'bypassed', reason: {} }, 'Original framing used · alignment unavailable'],
    [{ status: 'future', enabled: true }, 'Stabilization result unavailable'],
    [undefined, ''], [null, ''], [true, ''], [[], '']
  ])('formats only truthful bounded results: %j', (result, expected) => {
    expect(formatTimelapseStabilization(result)).toBe(expected);
  });

  it('reports identity-only output as original framing, never stabilization or a physical camera guarantee', async () => {
    const result = { status: 'aligned', alignedFrames: 0, retainedArea: 1 };
    expect(formatTimelapseStabilization(result)).toBe('Original framing kept · no framing shift detected');
    expect(formatTimelapseStabilization(result)).not.toContain('Stabilized');
    mount();
    fetch.mockResolvedValue(response({ status: 'idle', stabilization: result }));
    await checkRenderStatus();
    expect(status().textContent).toBe('Original framing kept · no framing shift detected');
    expect(input().checked).toBe(true);
  });

  it('keeps the next-render choice during idle polls and clears stale result text', async () => {
    mount();
    // Exercise the footer fallback explicitly; the full player renders quality in Selection details.
    document.getElementById('timelapse-source-coverage').remove();
    change(false);
    const quality = { enabled: true, considered: 2, included: 2, excluded_legacy: 0, excluded_quality: 0, unavailable: 0 };
    const coverage = { clock: 'camera_filename_wall_time', available: { count: 2, unknownTimestampCount: 0 }, selected: { count: 2, unknownTimestampCount: 0 }, requested: {}, excludedRange: 0, encodedFrameCount: 2 };
    fetch.mockResolvedValue(response({ status: 'idle', videoExists: true, videoStats: { size: 1024, mtime: '2026-10-10' }, quality, coverage, stabilization: { status: 'aligned', alignedFrames: 2, retainedArea: 1, enabled: true } }));
    await checkRenderStatus();
    await checkRenderStatus();
    expect(input().checked).toBe(false);
    expect(status().textContent).toContain('Last generated:');
    expect(status().textContent.match(/Stabilized/g)).toHaveLength(1);
    expect(status().textContent.match(/Filtering/g)).toHaveLength(1);
    fetch.mockResolvedValue(response({ status: 'idle', stabilization: { status: 'bypassed' } }));
    await checkRenderStatus();
    expect(status().textContent).toBe('Original framing used · alignment unavailable');
    fetch.mockResolvedValue(response({ status: 'idle', stabilize: false }));
    await checkRenderStatus();
    expect(status().textContent).toBe('');
    expect(input().checked).toBe(false);
  });

  it.each(['error', 'cancelled', 'canceled'])('does not announce alignment success for %s', outcome => {
    mount();
    fetch.mockResolvedValue(response({ status: outcome, error: 'Render failed', stabilization: { status: 'aligned', alignedFrames: 9 } }));
    return checkRenderStatus().then(() => expect(status().textContent).not.toContain('Stabilized'));
  });

  it.each(['pending', 'aligned', 'bypassed', 'off'])('suppresses stale %s stabilization after the actual idle cancellation response', async resultStatus => {
    mount();
    fetch.mockResolvedValue(response({ status: 'idle', action: 'Generation cancelled.', stabilization: { status: resultStatus, alignedFrames: 9, retainedArea: 1 } }));
    await checkRenderStatus();
    expect(status().textContent).toBe('Generation cancelled. Any previous video is unchanged.');
    expect(ctx.state.timelapseRendering).toBe(false);
    expect(input().disabled).toBe(false);
  });

  it.each([
    ['rendering', 'pending', 'Aligning frames…'],
    ['idle', 'pending', ''],
    ['rendering', 'aligned', ''],
    ['rendering', 'bypassed', ''],
    ['rendering', 'off', 'Stabilization off']
  ])('reports only the current job state for %s/%s', async (jobStatus, resultStatus, expected) => {
    mount();
    fetch.mockResolvedValue(response({ status: jobStatus, stabilization: { status: resultStatus, alignedFrames: 9, retainedArea: 1 } }));
    await checkRenderStatus();
    expect(status().textContent).toBe(expected);
  });

  it('rejects an older rendering response after cancellation has settled', async () => {
    mount();
    let resolveOld;
    fetch.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    const oldPoll = checkRenderStatus();
    fetch.mockResolvedValue(response({ status: 'idle', action: 'Generation cancelled.' }));
    await checkRenderStatus();
    resolveOld(response({ status: 'rendering', stabilization: { status: 'aligned', alignedFrames: 9 } }));
    await oldPoll;
    expect(input().disabled).toBe(false);
    expect(ctx.state.timelapseRendering).toBe(false);
    expect(status().textContent).toBe('Generation cancelled. Any previous video is unchanged.');
  });

  it.each(['enclosure', 'binding', 'failure'])('rejects stale %s responses without repainting or unlocking a newer render', async kind => {
    mount();
    let resolveOld;
    fetch.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    const oldPoll = checkRenderStatus();
    if (kind === 'enclosure') ctx.state.activeTerrarium = 'new-house';
    if (kind === 'binding') { controller.abort(); mount('new-house'); }
    fetch.mockResolvedValue(response({ status: 'rendering', stabilization: { status: 'pending' } }));
    await checkRenderStatus();
    resolveOld(kind === 'failure' ? { ok: false } : response({ status: 'idle', stabilization: { status: 'aligned' } }));
    await oldPoll;
    expect(input().disabled).toBe(true);
    expect(status().textContent).toBe('Aligning frames…');
    expect(ctx.state.timelapseRendering).toBe(true);
  });
});
