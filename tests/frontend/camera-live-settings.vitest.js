import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { showToast } from '../../public/app/core/ui-primitives.js';
import { showConfirmDialog } from '../../public/components.js';
import { bindIdleReturn, hasUnsavedDrafts } from '../../public/app/core/idle-return.js';
import { blockingReasons, installUnloadGuard, registerUnloadGuard } from '../../public/app/core/unload-guard.js';
import {
  anySettingsFormDirty,
  confirmDiscardSettingsChanges,
  dirtySettingsLabels,
  getCleanSettingsSnapshot,
  init as initSettingsState,
  isSettingsFormDirty,
  resetSettingsDirtyTrackers,
  settingsBlockDetails
} from '../../public/app/features/settings/state.js';
import {
  init,
  loadCameraLiveConfig,
  resetCameraLiveConfig,
  setupCameraLiveControls
} from '../../public/app/features/settings/camera-live.js';

const fragment = readFileSync('public/html/09-tab-settings-shell-setup-dashboard.html', 'utf8');
const SECTION_HTML = new DOMParser().parseFromString(fragment, 'text/html')
  .getElementById('live-camera-section').outerHTML;

const FINGERPRINT = '0123456789abcdef'.repeat(4);
const CONFIGURED = {
  configured: true,
  host: '192.168.1.50',
  port: 443,
  channel: 0,
  pinnedFingerprint: FINGERPRINT,
  username: 'keeper',
  hasPassword: true,
  snapshotQuality: '720p'
};
const UNCONFIGURED = {
  configured: false,
  host: '',
  port: 443,
  channel: 0,
  pinnedFingerprint: '',
  username: '',
  hasPassword: false,
  snapshotQuality: '720p'
};
function jsonResponse(body, { ok = true, status = 200, revision = 'initial' } = {}) {
  const headers = new Headers({ 'X-Camera-Revision': revision });
  return { ok, status, headers, json: () => Promise.resolve(body) };
}

let ctx;
let stopIdleReturn;
let uninstallUnloadGuard;

function boot({ role = 'owner', state = {}, fetchImpl } = {}) {
  document.body.innerHTML = SECTION_HTML;
  ctx = {
    state: { activeTerrarium: 'custom-enclosure', ...state },
    deps: {
      document,
      currentRole: vi.fn(() => role),
      fetch: fetchImpl || vi.fn(async () => jsonResponse(UNCONFIGURED)),
      showToast: vi.fn(),
      showConfirmDialog: vi.fn(async () => true),
      getTerrariumName: () => 'Custom enclosure'
    }
  };
  initSettingsState(ctx);
  init(ctx);
  setupCameraLiveControls();
  return ctx;
}

const $ = id => document.getElementById(id);
const putCalls = mock => mock.mock.calls.filter(([, options]) => options?.method === 'PUT');
const postCalls = mock => mock.mock.calls.filter(([, options]) => options?.method === 'POST');
const deleteCalls = mock => mock.mock.calls.filter(([, options]) => options?.method === 'DELETE');
const bodyOf = call => JSON.parse(call[1].body);

beforeEach(() => {
  document.body.innerHTML = '';
  if (typeof localStorage !== 'undefined') localStorage.clear();
  if (typeof sessionStorage !== 'undefined') sessionStorage.clear();
});

afterEach(() => {
  stopIdleReturn?.();
  stopIdleReturn = null;
  uninstallUnloadGuard?.();
  uninstallUnloadGuard = null;
  registerUnloadGuard('settings-unsaved', () => false);
  registerUnloadGuard('unsaved-field-draft', () => false);
  vi.unstubAllGlobals();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('live camera settings card — load and role gating', () => {
  it('keeps a single live owner for a rejected test, a retry and a successful save', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(CONFIGURED))
      .mockResolvedValueOnce(jsonResponse({ code: 'CAMERA_LOCKED' }, { ok: false, status: 502 }))
      .mockResolvedValueOnce(jsonResponse({ ok: true })).mockResolvedValueOnce(jsonResponse(CONFIGURED));
    boot({ fetchImpl });
    ctx.deps.showToast = showToast;
    await loadCameraLiveConfig();
    const status = $('live-camera-status');
    for (const [action, tone, outcome] of [
      ['test', 'error', 'locked'], ['test', 'success', 'Connection verified'], ['save', 'success', 'Live camera settings saved']
    ]) {
      $(`btn-live-camera-${action}`).click();
      await vi.waitFor(() => expect(status.textContent).toContain(outcome));
      expect(status.closest('[hidden]')).toBeNull();
      expect(status.role).toBe('status');
      const toast = document.querySelector(`.toast.${tone}`);
      expect(toast.matches('[aria-hidden="true"]:not([role])')).toBe(true);
      toast.remove();
    }
    expect(postCalls(fetchImpl)).toHaveLength(2);
    expect(putCalls(fetchImpl)).toHaveLength(1);
  });

  it('recovers an interrupted page only for its enclosure and rejects an unfenced snapshot', async () => {
    sessionStorage.setItem('camera.pending.custom-enclosure', 'uncertain');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(CONFIGURED))
      .mockResolvedValueOnce(jsonResponse(CONFIGURED, { revision: 'uncertain' }))
      .mockResolvedValueOnce(jsonResponse(CONFIGURED, { revision: 'newer' }))
      .mockResolvedValueOnce(jsonResponse(CONFIGURED, { revision: 'newer' }));
    boot({ state: { activeTerrarium: 'another' }, fetchImpl: fetchMock });
    await expect(loadCameraLiveConfig()).resolves.toBe(true);
    expect(fetchMock.mock.calls[0]).toEqual(['/api/cameras/another/config']);
    ctx.state.activeTerrarium = 'custom-enclosure';
    await expect(loadCameraLiveConfig()).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    $('btn-live-camera-retry').click();
    await vi.waitFor(() => expect($('live-camera-error-detail').textContent).toContain('recovery is incomplete'));
    expect($('live-camera-form').hidden).toBe(true);
    $('btn-live-camera-retry').click();
    await vi.waitFor(() => expect($('live-camera-form').hidden).toBe(false));
    for (const [, options] of fetchMock.mock.calls.slice(1)) {
      expect(options.headers['X-Camera-Recover']).toBe('uncertain');
    }
    await loadCameraLiveConfig();
    expect(fetchMock.mock.calls[3]).toEqual(['/api/cameras/custom-enclosure/config']);
  });

  it('locks a stale quality-only save until Retry shows the removed configuration', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(CONFIGURED))
      .mockResolvedValueOnce(jsonResponse({ code: 'CAMERA_CONFIG_CONFLICT' }, { ok: false, status: 409 }))
      .mockResolvedValueOnce(jsonResponse(UNCONFIGURED, { revision: 'recovered' }));
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();
    $('live-camera-quality').value = '1080p';
    const save = () => $('live-camera-form').dispatchEvent(new Event('submit', { cancelable: true }));
    save();
    await vi.waitFor(() => expect($('live-camera-error-detail').textContent).toContain('changed'));
    expect(bodyOf(putCalls(fetchMock)[0])).not.toHaveProperty('password');
    expect($('live-camera-form').hidden).toBe(true);
    save();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    $('btn-live-camera-retry').click();
    await vi.waitFor(() => expect($('live-camera-form').hidden).toBe(false));
    expect($('live-camera-host').value).toBe('');
    expect(putCalls(fetchMock)).toHaveLength(1);
  });

  it('uses the latest revision for removal and requires a fenced reload after conflict', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(CONFIGURED))
      .mockResolvedValueOnce(jsonResponse(CONFIGURED, { revision: 'saved' }))
      .mockResolvedValueOnce(jsonResponse({}, { ok: false, status: 409 }))
      .mockResolvedValueOnce({ ok: true, json: async () => CONFIGURED })
      .mockResolvedValueOnce(jsonResponse(CONFIGURED, { revision: 'recovered' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, deleted: true }));
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();
    $('live-camera-form').dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(ctx.deps.showToast).toHaveBeenCalled());
    expect(putCalls(fetchMock)[0][1].headers['X-Camera-Revision']).toBe('initial');
    $('btn-live-camera-remove').click();
    await vi.waitFor(() => expect($('live-camera-error-detail').textContent).toContain('changed'));
    expect(deleteCalls(fetchMock)[0][1].headers['X-Camera-Revision']).toBe('saved');
    await expect(loadCameraLiveConfig()).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    $('btn-live-camera-retry').click();
    await vi.waitFor(() => expect($('live-camera-error-detail').textContent).toContain('Missing camera revision'));
    expect($('live-camera-form').hidden).toBe(true);
    $('btn-live-camera-retry').click();
    await vi.waitFor(() => expect($('live-camera-form').hidden).toBe(false));
    $('btn-live-camera-remove').click();
    await vi.waitFor(() => expect(deleteCalls(fetchMock)).toHaveLength(2));
    expect(deleteCalls(fetchMock)[1][1].headers['X-Camera-Revision']).toBe('recovered');
  });

  it.each(['PUT', 'DELETE'])('requires a fresh config after losing the %s response', async method => {
    const recheck = Promise.withResolvers();
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(CONFIGURED));
    if (method === 'PUT') fetchMock.mockRejectedValueOnce(new Error('Connection dropped'));
    else fetchMock.mockResolvedValueOnce({ ok: true, json: async () => { throw new Error('Truncated'); } });
    fetchMock.mockRejectedValueOnce(new Error('Still offline')).mockReturnValueOnce(recheck.promise);
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();
    const submit = () => $('live-camera-form').dispatchEvent(new Event('submit', { cancelable: true }));
    if (method === 'PUT') submit();
    else $('btn-live-camera-remove').click();
    await new Promise(resolve => setImmediate(resolve));
    expect($('live-camera-error-detail').textContent).toContain('outcome is unknown');
    expect($('live-camera-form').hidden).toBe(true);
    submit();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(loadCameraLiveConfig()).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    $('btn-live-camera-retry').click();
    await vi.waitFor(() => expect($('live-camera-error-detail').textContent).toContain('Still offline'));
    submit();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    $('btn-live-camera-retry').click();
    submit();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const [, options] of fetchMock.mock.calls.slice(2)) {
      expect(options.headers['X-Camera-Recover']).toBe('initial');
    }
    recheck.resolve(jsonResponse({ ...CONFIGURED, host: 'actual.invalid' }, { revision: 'fresh' }));
    await vi.waitFor(() => expect($('live-camera-host').value).toBe('actual.invalid'));
    expect($('live-camera-form').hidden).toBe(false);
    expect($('btn-live-camera-save').disabled).toBe(false);
    expect(ctx.deps.showToast).not.toHaveBeenCalled();
  });

  it('recovers a stalled removal before its response and isolates a later save from the late reply', async () => {
    const body = Promise.withResolvers();
    const later = Promise.withResolvers();
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(CONFIGURED))
      .mockResolvedValueOnce({ ok: true, json: () => body.promise })
      .mockResolvedValueOnce(jsonResponse(CONFIGURED, { revision: 'fresh' }))
      .mockReturnValueOnce(later.promise);
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();
    $('btn-live-camera-remove').click();
    await vi.waitFor(() => expect(deleteCalls(fetchMock)).toHaveLength(1));
    vi.useFakeTimers();
    try {
      const reload = loadCameraLiveConfig();
      await vi.advanceTimersByTimeAsync(30000);
      expect($('live-camera-error').hidden).toBe(false);
      expect($('live-camera-error-detail').textContent).toContain('outcome is unknown');
      await expect(reload).resolves.toBe(false);
      $('btn-live-camera-retry').click();
      $('live-camera-form').dispatchEvent(new Event('submit', { cancelable: true }));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[2][1].headers['X-Camera-Recover']).toBe('initial');
      expect($('live-camera-form').hidden).toBe(false);
      $('live-camera-form').dispatchEvent(new Event('submit', { cancelable: true }));
      expect(putCalls(fetchMock)[0][1].headers['X-Camera-Revision']).toBe('fresh');
      body.resolve({ deleted: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(sessionStorage.getItem('camera.pending.custom-enclosure')).toBe('fresh');
      expect($('live-camera-host').value).toBe(CONFIGURED.host);
      later.resolve(jsonResponse(CONFIGURED, { revision: 'saved' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(sessionStorage.getItem('camera.pending.custom-enclosure')).toBeNull();
      expect(deleteCalls(fetchMock)).toHaveLength(1);
    } finally {
      body.resolve({ deleted: true });
      vi.useRealTimers();
    }
  });

  it('keeps an untouched camera clean during a same-enclosure reload and after a failed GET', async () => {
    const reload = Promise.withResolvers();
    boot({ fetchImpl: vi.fn().mockResolvedValueOnce(jsonResponse(CONFIGURED)).mockReturnValueOnce(reload.promise) });
    await loadCameraLiveConfig();
    const loading = loadCameraLiveConfig();
    expect(isSettingsFormDirty('liveCamera')).toBe(false);
    reload.reject(new Error('Offline'));
    await expect(loading).resolves.toBe(false);
    expect(isSettingsFormDirty('liveCamera')).toBe(false);
  });

  it.each(['PUT', 'DELETE'])('waits for an outstanding %s before re-reading the same enclosure', async method => {
    const write = Promise.withResolvers();
    const latest = method === 'PUT' ? { ...CONFIGURED, host: 'updated.invalid' } : UNCONFIGURED;
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(CONFIGURED))
      .mockReturnValueOnce(write.promise).mockResolvedValueOnce(jsonResponse(latest));
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();
    if (method === 'PUT') {
      $('live-camera-host').value = latest.host;
      $('live-camera-form').dispatchEvent(new Event('submit', { cancelable: true }));
    } else $('btn-live-camera-remove').click();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][1].method).toBe(method);
    resetCameraLiveConfig();
    const loading = loadCameraLiveConfig();
    await new Promise(resolve => setImmediate(resolve));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect($('live-camera-form').hidden).toBe(true);
    write.resolve(jsonResponse(latest));
    await expect(loading).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect($('live-camera-host').value).toBe(latest.host);
    expect($('btn-live-camera-save').disabled).toBe(false);
    expect(ctx.deps.showToast).not.toHaveBeenCalled();
  });

  it('loads the Owner config into the form and reveals the section', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(CONFIGURED));
    boot({ fetchImpl: fetchMock });

    const loaded = await loadCameraLiveConfig();

    expect(loaded).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('/api/cameras/custom-enclosure/config');
    expect($('live-camera-section').hidden).toBe(false);
    expect($('live-camera-form').hidden).toBe(false);
    expect($('live-camera-host').value).toBe('192.168.1.50');
    expect($('live-camera-port').value).toBe('443');
    // The Channel field is hidden from the form (a standalone camera is always channel 0).
    expect(document.getElementById('live-camera-channel')).toBeNull();
    expect($('live-camera-username').value).toBe('keeper');
    expect($('live-camera-quality').value).toBe('720p');
  });

  it('renders an unconfigured enclosure as an empty form with no Remove action', async () => {
    boot({ fetchImpl: vi.fn(async () => jsonResponse(UNCONFIGURED)) });

    await loadCameraLiveConfig();

    expect($('live-camera-host').value).toBe('');
    expect($('live-camera-port').value).toBe('443');
    expect($('btn-live-camera-remove').hidden).toBe(true);
    expect($('live-camera-username-field').hidden).toBe(false);
    expect($('live-camera-password-field').hidden).toBe(false);
    expect($('live-camera-credentials-saved').hidden).toBe(true);
  });

  it.each(['keeper', 'demo', 'unknown-role'])('never fetches or reveals the card for non-Owner role %s', async role => {
    const fetchMock = vi.fn();
    boot({ role, fetchImpl: fetchMock });

    const loaded = await loadCameraLiveConfig();

    expect(loaded).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect($('live-camera-section').hidden).toBe(true);
  });

  it('treats a missing role as Owner (Local Auth disabled) and the legacy admin alias as Owner', async () => {
    boot({ role: undefined, fetchImpl: vi.fn(async () => jsonResponse(UNCONFIGURED)) });
    expect(await loadCameraLiveConfig()).toBe(true);

    boot({ role: 'admin', fetchImpl: vi.fn(async () => jsonResponse(UNCONFIGURED)) });
    expect(await loadCameraLiveConfig()).toBe(true);
    expect($('live-camera-section').hidden).toBe(false);
  });

  it('shows the Demo explanation without fetching or revealing live controls', async () => {
    const fetchMock = vi.fn();
    boot({ state: { demoModeActive: true }, fetchImpl: fetchMock });

    const loaded = await loadCameraLiveConfig();

    expect(loaded).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect($('live-camera-section').hidden).toBe(false);
    expect($('live-camera-demo-unavailable').hidden).toBe(false);
    expect($('live-camera-live-controls').hidden).toBe(true);
  });

  it('loads a registered demo-prefixed enclosure in the real workspace', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(UNCONFIGURED));
    boot({ state: { activeTerrarium: 'demo-arcadia' }, fetchImpl: fetchMock });

    expect(await loadCameraLiveConfig()).toBe(true);

    expect(fetchMock).toHaveBeenCalledWith('/api/cameras/demo-arcadia/config');
    expect($('live-camera-live-controls').hidden).toBe(false);
    expect($('live-camera-demo-unavailable').hidden).toBe(true);
  });

  it('shows an inline error with a retry action when the config cannot load', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: 'Camera settings are unavailable.' }, { ok: false, status: 503 }));
    boot({ fetchImpl: fetchMock });

    await loadCameraLiveConfig();

    expect($('live-camera-error').hidden).toBe(false);
    expect($('live-camera-error-detail').textContent).toContain('unavailable');
    expect($('live-camera-form').hidden).toBe(true);
    fetchMock.mockResolvedValueOnce(jsonResponse(UNCONFIGURED));
    $('btn-live-camera-retry').click();
    await vi.waitFor(() => expect($('live-camera-form').hidden).toBe(false));
  });

  it('discards a late response after the enclosure changes', async () => {
    let resolve;
    const fetchMock = vi.fn(() => new Promise(done => { resolve = done; }));
    boot({ fetchImpl: fetchMock });
    const pending = loadCameraLiveConfig();
    ctx.state.activeTerrarium = 'another-enclosure';
    resolve(jsonResponse(CONFIGURED));
    await pending;
    expect($('live-camera-form').hidden).toBe(true);
  });

  it('replaces the clean semantic baseline for each enclosure and unchanged padded values stay clean', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ ...CONFIGURED, host: '  camera-one.invalid  ' }))
      .mockResolvedValueOnce(jsonResponse({ ...CONFIGURED, host: ' camera-two.invalid ', username: 'second keeper' }));
    boot({ state: { activeTerrarium: 'first-enclosure' }, fetchImpl: fetchMock });

    await loadCameraLiveConfig();
    expect(isSettingsFormDirty('liveCamera')).toBe(false);
    expect(getCleanSettingsSnapshot('liveCamera')).toMatchObject({
      host: 'camera-one.invalid', port: 443, username: 'keeper', password: '', quality: '720p'
    });
    $('live-camera-host').focus();
    $('live-camera-host').blur();
    expect(isSettingsFormDirty('liveCamera')).toBe(false);

    ctx.state.activeTerrarium = 'second-enclosure';
    resetCameraLiveConfig();
    resetSettingsDirtyTrackers(['liveCamera']);
    await loadCameraLiveConfig();
    expect($('live-camera-host').value).toBe(' camera-two.invalid ');
    $('live-camera-host').focus();
    $('live-camera-host').blur();
    expect(isSettingsFormDirty('liveCamera')).toBe(false);
    expect(getCleanSettingsSnapshot('liveCamera')).toMatchObject({ host: 'camera-two.invalid', username: 'second keeper' });
  });

  it('reset hides the card again', async () => {
    boot({ fetchImpl: vi.fn(async () => jsonResponse(CONFIGURED)) });
    await loadCameraLiveConfig();
    expect($('live-camera-section').hidden).toBe(false);
    resetCameraLiveConfig();
    expect($('live-camera-section').hidden).toBe(true);
    expect($('live-camera-form').hidden).toBe(true);
  });
});

describe('live camera settings card — write-only password', () => {
  it('guards camera edits through Settings and native unload without recording a password value', async () => {
    boot({ fetchImpl: vi.fn(async () => jsonResponse(CONFIGURED)) });
    await loadCameraLiveConfig();
    stopIdleReturn = bindIdleReturn(ctx, { reload: vi.fn() });
    registerUnloadGuard('settings-unsaved', anySettingsFormDirty, settingsBlockDetails);
    uninstallUnloadGuard = installUnloadGuard(window);

    $('btn-live-camera-credentials-change').click();
    $('live-camera-password').value = '  private-camera-password  ';
    expect(isSettingsFormDirty('liveCamera')).toBe(true);
    expect(anySettingsFormDirty()).toBe(true);
    expect(dirtySettingsLabels()).toContain('Live camera');
    expect(hasUnsavedDrafts()).toBe(false);
    expect(blockingReasons()).toContain('settings-unsaved');

    ctx.deps.showConfirmDialog = vi.fn(async () => false);
    expect(await confirmDiscardSettingsChanges({ dirtyKeys: ['liveCamera'] })).toBe(false);
    expect(isSettingsFormDirty('liveCamera')).toBe(true);

    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    const diagnostic = sessionStorage.getItem('gaia:last-unload-block');
    expect(diagnostic).toContain('liveCamera');
    expect(diagnostic).not.toContain('private-camera-password');

    ctx.deps.showConfirmDialog = vi.fn(async () => true);
    expect(await confirmDiscardSettingsChanges({ dirtyKeys: ['liveCamera'] })).toBe(true);
    expect(isSettingsFormDirty('liveCamera')).toBe(false);
  });

  it('shows the saved username and a masked password, and never renders the stored secret', async () => {
    boot({ fetchImpl: vi.fn(async () => jsonResponse(CONFIGURED)) });
    await loadCameraLiveConfig();

    expect($('live-camera-username-field').hidden).toBe(true);
    expect($('live-camera-password-field').hidden).toBe(true);
    expect($('live-camera-credentials-saved').hidden).toBe(false);
    expect($('live-camera-credentials-saved-status').textContent).toContain('Password saved');
    expect($('live-camera-saved-username').textContent).toBe('keeper');
    expect($('live-camera-password').value).toBe('');
  });

  it('clears the password input after a successful save and never persists it', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') return jsonResponse({ ...CONFIGURED, hasPassword: true });
      return jsonResponse(UNCONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('live-camera-host').value = '192.168.1.50';
    $('live-camera-username').value = 'keeper';
    $('live-camera-password').value = 'super-secret';
    $('live-camera-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(putCalls(fetchMock)).toHaveLength(1));
    expect(bodyOf(putCalls(fetchMock)[0]).password).toBe('super-secret');

    await vi.waitFor(() => expect($('live-camera-credentials-saved').hidden).toBe(false));
    expect($('live-camera-password').value).toBe('');
    expect(document.getElementById('live-camera-section').innerHTML).not.toContain('super-secret');
    expect(localStorage.length).toBe(0);
  });

  it('reveals the username and password together for an explicit credential change', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(CONFIGURED));
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    // Locked while stored: the username is not an editable plain field.
    expect($('live-camera-username-field').hidden).toBe(true);
    expect($('live-camera-credentials-saved').hidden).toBe(false);

    $('btn-live-camera-credentials-change').click();

    expect($('live-camera-username-field').hidden).toBe(false);
    expect($('live-camera-password-field').hidden).toBe(false);
    expect($('live-camera-username').value).toBe('keeper');
    expect($('live-camera-password').value).toBe('');
    expect($('btn-live-camera-password-clear').hidden).toBe(false);
  });

  it('lets Clear abandon an in-progress credential edit without deleting the stored secret', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(CONFIGURED));
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('btn-live-camera-credentials-change').click();
    $('live-camera-username').value = 'typed-but-abandoned';
    $('live-camera-password').value = 'typed-secret';
    $('btn-live-camera-password-clear').click();

    expect($('live-camera-credentials-saved').hidden).toBe(false);
    expect($('live-camera-saved-username').textContent).toBe('keeper');
    expect($('live-camera-username-field').hidden).toBe(true);
    expect($('live-camera-password-field').hidden).toBe(true);
    expect($('live-camera-password').value).toBe('');
    // No request: Clear never deletes the stored secret (only the confirmed Remove does).
    expect(putCalls(fetchMock)).toHaveLength(0);
    expect(deleteCalls(fetchMock)).toHaveLength(0);
  });

  it('omits the password and preserves the host-scoped pin when only credentials change', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(CONFIGURED));
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('btn-live-camera-credentials-change').click();
    $('live-camera-username').value = 'renamed-keeper';
    $('live-camera-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(putCalls(fetchMock)).toHaveLength(1));

    const body = bodyOf(putCalls(fetchMock)[0]);
    expect(body.password).toBeUndefined();
    expect(body.pinnedFingerprint).toBe(FINGERPRINT);
    expect(body.username).toBe('renamed-keeper');
  });

  it('prompts Test connection after a first save with no approved certificate and never claims live view is ready', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') return jsonResponse({ ...CONFIGURED, pinnedFingerprint: '' });
      return jsonResponse(UNCONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('live-camera-host').value = '192.168.1.50';
    $('live-camera-username').value = 'keeper';
    $('live-camera-password').value = 'secret';
    $('live-camera-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(putCalls(fetchMock)).toHaveLength(1));
    await vi.waitFor(() => expect($('live-camera-status').textContent).toContain('Test connection'));

    expect($('live-camera-status').textContent).toContain('pin');
    expect($('live-camera-status').textContent).not.toContain('ready');
    expect($('live-camera-status').textContent).not.toContain('Live camera settings saved');
    expect(ctx.deps.showToast).toHaveBeenCalledWith(expect.stringContaining('Test connection'), 'success');
    // The save stored no pin, so no claimed-ready state is presented and there is no manual
    // approval panel to show.
    expect(document.getElementById('live-camera-pin-panel')).toBeNull();
  });

  it('confirms a normal save without a Test prompt when a pin is already approved', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') return jsonResponse(CONFIGURED);
      return jsonResponse(CONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('btn-live-camera-credentials-change').click();
    $('live-camera-username').value = 'renamed-keeper';
    $('live-camera-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect($('live-camera-status').textContent).toContain('Live camera settings saved'));
    expect($('live-camera-status').textContent).not.toContain('Test connection');
    expect(ctx.deps.showToast).toHaveBeenCalledWith('Live camera settings saved.', 'success');
  });

  it('clears only the saved camera snapshot and disables editable fields until a save resolves', async () => {
    let resolvePut;
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') return new Promise(resolve => { resolvePut = resolve; });
      return jsonResponse(CONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();
    $('live-camera-host').value = '192.168.1.99';
    expect(isSettingsFormDirty('liveCamera')).toBe(true);

    $('live-camera-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(resolvePut).toBeTypeOf('function'));
    expect($('live-camera-host').disabled).toBe(true);
    expect($('live-camera-quality').disabled).toBe(true);

    resolvePut(jsonResponse({ ...CONFIGURED, host: '192.168.1.99' }));
    await vi.waitFor(() => expect($('live-camera-status').textContent).toContain('saved'));
    expect($('live-camera-host').disabled).toBe(false);
    expect(isSettingsFormDirty('liveCamera')).toBe(false);
  });

  it('fences a gateway failure even when tab storage is unavailable', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(CONFIGURED))
      .mockResolvedValueOnce(jsonResponse({ error: 'save unavailable' }, { ok: false, status: 503 }))
      .mockResolvedValueOnce(jsonResponse(CONFIGURED, { revision: 'fresh' }));
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage blocked'); });
    $('live-camera-form').dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect($('live-camera-error-detail').textContent).toContain('outcome is unknown'));
    await expect(loadCameraLiveConfig()).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    $('btn-live-camera-retry').click();
    await vi.waitFor(() => expect($('live-camera-form').hidden).toBe(false));
    expect(fetchMock.mock.calls[2][1].headers['X-Camera-Recover']).toBe('initial');
    expect(putCalls(fetchMock)).toHaveLength(1);
  });

  it('keeps a rejected camera save dirty and editable for retry', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') return jsonResponse({ error: 'save unavailable' }, { ok: false, status: 400 });
      return jsonResponse(CONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();
    $('live-camera-host').value = '192.168.1.99';
    $('live-camera-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect($('live-camera-status').textContent).toContain('unavailable'));
    expect(isSettingsFormDirty('liveCamera')).toBe(true);
    expect($('live-camera-host').disabled).toBe(false);
  });

  it('drops the pin when the camera address changes so TOFU can run again', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(CONFIGURED));
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('live-camera-host').value = '192.168.1.99';
    $('live-camera-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(putCalls(fetchMock)).toHaveLength(1));

    expect(bodyOf(putCalls(fetchMock)[0]).pinnedFingerprint).toBe('');
  });

  it('marks required fields invalid and does not save when empty', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(UNCONFIGURED));
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('live-camera-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    expect(putCalls(fetchMock)).toHaveLength(0);
    expect($('live-camera-host').getAttribute('aria-invalid')).toBe('true');
    expect($('live-camera-username').getAttribute('aria-invalid')).toBe('true');
    expect($('live-camera-password').getAttribute('aria-invalid')).toBe('true');
    expect(ctx.deps.showToast).toHaveBeenCalledWith(expect.stringContaining('required'), 'error');
  });
});

describe('live camera settings card — hidden Channel contract', () => {
  it('does not render a Channel input and still sends channel 0 on save', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') return jsonResponse({ ...CONFIGURED, pinnedFingerprint: '' });
      return jsonResponse(UNCONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    expect(document.getElementById('live-camera-channel')).toBeNull();

    $('live-camera-host').value = '192.168.1.50';
    $('live-camera-username').value = 'keeper';
    $('live-camera-password').value = 'secret';
    $('live-camera-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(putCalls(fetchMock)).toHaveLength(1));
    expect(bodyOf(putCalls(fetchMock)[0]).channel).toBe(0);
  });

  it('sends channel 0 on a Test connection probe', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'POST') return jsonResponse({ ok: true, fingerprint: FINGERPRINT });
      return jsonResponse(CONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('btn-live-camera-test').click();
    await vi.waitFor(() => expect(postCalls(fetchMock)).toHaveLength(1));
    expect(bodyOf(postCalls(fetchMock)[0]).channel).toBe(0);
  });
});

describe('live camera settings card — Test connection and TOFU approval', () => {
  it.each(['role', 'demo'])('stops discovery after loss of access: %s', async stage => {
    const pending = Promise.withResolvers();
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ ...CONFIGURED, pinnedFingerprint: '' }))
      .mockReturnValueOnce(pending.promise);
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();
    $('btn-live-camera-test').click();
    if (stage === 'role') ctx.deps.currentRole.mockReturnValue('keeper');
    else ctx.state.demoModeActive = true;
    pending.resolve(jsonResponse({ requiresPinApproval: true, fingerprint: FINGERPRINT }));
    await new Promise(resolve => setImmediate(resolve));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(ctx.deps.showToast).not.toHaveBeenCalled();
    resetCameraLiveConfig();
  });

  it.each(['probe', 'pin', 'verify', 'reload', 'reject', 'reapprove'])(
    'stops obsolete %s work without changing the replacement editor', async stage => {
      const pending = Promise.withResolvers();
      const discovery = { requiresPinApproval: true, fingerprint: FINGERPRINT };
      const first = stage === 'reapprove' ? CONFIGURED : { ...CONFIGURED, pinnedFingerprint: '' };
      const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(first));
      if (stage === 'pin' || stage === 'verify') fetchMock.mockResolvedValueOnce(jsonResponse(discovery));
      if (stage === 'verify') fetchMock.mockResolvedValueOnce(jsonResponse(CONFIGURED));
      if (stage === 'reject') fetchMock.mockReturnValueOnce(pending.promise);
      else fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: () => pending.promise });
      boot({ fetchImpl: fetchMock });
      await loadCameraLiveConfig();
      $(`btn-live-camera-${stage === 'reapprove' ? 'reapprove' : 'test'}`).click();
      const count = stage === 'verify' ? 4 : stage === 'pin' ? 3 : 2;
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(count));
      for (const [url] of fetchMock.mock.calls) expect(url).toMatch(/^\/api\/cameras\/custom-enclosure\//);
      resetCameraLiveConfig();
      if (stage !== 'reload') ctx.state.activeTerrarium = 'replacement';
      fetchMock.mockResolvedValueOnce(jsonResponse({ ...CONFIGURED, host: 'replacement.invalid' }));
      await loadCameraLiveConfig();
      const test = $('btn-live-camera-test');
      expect(test.disabled).toBe(false);
      const active = Promise.withResolvers();
      fetchMock.mockReturnValueOnce(active.promise);
      test.click();
      expect(test.disabled).toBe(true);
      if (stage === 'reject') pending.reject(new Error('Obsolete'));
      else if (stage === 'pin' || stage === 'reapprove') pending.resolve(CONFIGURED);
      else pending.resolve(stage === 'verify' ? { ok: true, fingerprint: FINGERPRINT } : discovery);
      await new Promise(resolve => setImmediate(resolve));
      expect(fetchMock).toHaveBeenCalledTimes(count + 2);
      expect(test.disabled).toBe(true);
      expect($('live-camera-host').value).toBe('replacement.invalid');
      expect($('live-camera-status').textContent).toContain('Testing');
      expect(ctx.deps.showToast).not.toHaveBeenCalled();
      active.resolve(jsonResponse({ ok: true }));
      await vi.waitFor(() => expect(test.disabled).toBe(false));
    });

  it('pins the certificate in the background on a first-time Test connection and verifies', async () => {
    let pinned = false;
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') { pinned = true; return jsonResponse(CONFIGURED); }
      if (options.method === 'POST') {
        return pinned
          ? jsonResponse({ ok: true, fingerprint: FINGERPRINT })
          : jsonResponse({ requiresPinApproval: true, fingerprint: FINGERPRINT });
      }
      return jsonResponse({ ...CONFIGURED, pinnedFingerprint: '' });
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('btn-live-camera-test').click();
    await vi.waitFor(() => expect($('live-camera-status').textContent).toContain('Connected. Camera certificate pinned.'));

    expect(bodyOf(putCalls(fetchMock)[0]).pinnedFingerprint).toBe(FINGERPRINT);
    expect(postCalls(fetchMock)).toHaveLength(2);
    expect(ctx.deps.showToast).toHaveBeenCalledWith('Camera certificate pinned. Connection verified.', 'success');
    // No manual approval panel exists any more.
    expect(document.getElementById('live-camera-pin-panel')).toBeNull();
  });

  it('refuses to report a pin when the server drops it for a changed address', async () => {
    // The server drops a pin whose host/port differ from the stored destination; persistPinnedFingerprint
    // must read that dropped pin back and refuse to claim success rather than continuing to verify.
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') return jsonResponse({ ...CONFIGURED, pinnedFingerprint: '' });
      if (options.method === 'POST') return jsonResponse({ requiresPinApproval: true, fingerprint: FINGERPRINT });
      return jsonResponse({ ...CONFIGURED, pinnedFingerprint: '' });
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('btn-live-camera-test').click();
    await vi.waitFor(() => expect($('live-camera-status').textContent).toContain('address changed'));

    // The dropped pin never falls through to a pinned/verified claim, and no second probe runs.
    expect($('live-camera-status').textContent).not.toMatch(/pinned|verified/i);
    expect(postCalls(fetchMock)).toHaveLength(1);
    expect(ctx.deps.showToast).not.toHaveBeenCalledWith(expect.anything(), 'success');
  });

  it('does not send credentials for a first-time TLS-only probe', async () => {
    let pinned = false;
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') { pinned = true; return jsonResponse(CONFIGURED); }
      if (options.method === 'POST') {
        return pinned
          ? jsonResponse({ ok: true, fingerprint: FINGERPRINT })
          : jsonResponse({ requiresPinApproval: true, fingerprint: FINGERPRINT });
      }
      return jsonResponse({ ...CONFIGURED, pinnedFingerprint: '' });
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('btn-live-camera-test').click();
    await vi.waitFor(() => expect(postCalls(fetchMock)).toHaveLength(1));

    const body = bodyOf(postCalls(fetchMock)[0]);
    expect(body.username).toBeUndefined();
    expect(body.password).toBeUndefined();
  });

  it('sends no credentials on the first TLS-only probe of a freshly saved unconfigured enclosure', async () => {
    // A genuine first-time flow: start unconfigured, type credentials, Save, then Test. The initial
    // TLS-only probe must still carry no credential bytes; they are validated only before pinning.
    const saved = {
      configured: true,
      host: '10.0.0.9',
      port: 443,
      channel: 0,
      pinnedFingerprint: '',
      username: 'keeper',
      hasPassword: true
    };
    let pinned = false;
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') {
        const body = JSON.parse(options.body);
        if (body.pinnedFingerprint) { pinned = true; return jsonResponse({ ...saved, pinnedFingerprint: body.pinnedFingerprint }); }
        return jsonResponse(saved);
      }
      if (options.method === 'POST') {
        return pinned
          ? jsonResponse({ ok: true, fingerprint: FINGERPRINT })
          : jsonResponse({ requiresPinApproval: true, fingerprint: FINGERPRINT });
      }
      return jsonResponse(UNCONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('live-camera-host').value = '10.0.0.9';
    $('live-camera-username').value = 'keeper';
    $('live-camera-password').value = 'secret';
    $('live-camera-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect($('live-camera-status').textContent).toContain('Saved'));

    $('btn-live-camera-test').click();
    await vi.waitFor(() => expect(postCalls(fetchMock)).toHaveLength(1));

    const body = bodyOf(postCalls(fetchMock)[0]);
    expect(body.username).toBeUndefined();
    expect(body.password).toBeUndefined();
    // The credentials typed for the fresh save must not leak into the discovery probe either.
    expect(JSON.stringify(body)).not.toContain('secret');
  });

  it('acknowledges the complete camera form when first-use Test connection persists its config', async () => {
    const saved = {
      ...CONFIGURED,
      host: '10.0.0.9',
      username: 'keeper',
      snapshotQuality: '1080p',
      pinnedFingerprint: FINGERPRINT
    };
    let pinned = false;
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') {
        pinned = true;
        return jsonResponse(saved);
      }
      if (options.method === 'POST') {
        return pinned
          ? jsonResponse({ ok: true, fingerprint: FINGERPRINT })
          : jsonResponse({ requiresPinApproval: true, fingerprint: FINGERPRINT });
      }
      return jsonResponse(UNCONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();
    $('live-camera-host').value = '10.0.0.9';
    $('live-camera-username').value = 'keeper';
    $('live-camera-password').value = ' exact secret ';
    $('live-camera-quality').value = '1080p';

    $('btn-live-camera-test').click();
    await vi.waitFor(() => expect($('live-camera-status').textContent).toContain('Connected. Camera certificate pinned.'));

    expect(bodyOf(putCalls(fetchMock)[0])).toMatchObject({
      host: '10.0.0.9', username: 'keeper', password: ' exact secret ', snapshotQuality: '1080p'
    });
    expect($('live-camera-password').value).toBe('');
    expect(isSettingsFormDirty('liveCamera')).toBe(false);
    expect(hasUnsavedDrafts()).toBe(false);
  });

  it('does not pin or persist credentials when requiresPinApproval returns with missing username and password', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'POST') {
        return jsonResponse({ requiresPinApproval: true, fingerprint: FINGERPRINT });
      }
      return jsonResponse(UNCONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('live-camera-host').value = '10.0.0.9';
    $('btn-live-camera-test').click();

    await vi.waitFor(() => expect(postCalls(fetchMock)).toHaveLength(1));
    await vi.waitFor(() => expect($('live-camera-status').textContent).toContain('Enter the camera username and password'));

    // Assert the pinning PUT is never made
    expect(putCalls(fetchMock)).toHaveLength(0);

    // Assert credentials and fingerprint remain unpinned
    expect($('live-camera-status').textContent).not.toMatch(/pinned|verified/i);
    expect(ctx.deps.showToast).toHaveBeenCalledWith('Camera username is required.', 'error');
    expect(ctx.deps.showToast).not.toHaveBeenCalledWith(expect.stringContaining('pinned'), 'success');

    // Assert required inline validation appears
    expect($('live-camera-username').getAttribute('aria-invalid')).toBe('true');
    expect($('live-camera-password').getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById('live-camera-username-error')?.textContent).toBe('Camera username is required.');
    expect(document.getElementById('live-camera-password-error')?.textContent).toBe('Camera password is required.');

    // Assert focus appears on the first invalid field
    expect(document.activeElement).toBe($('live-camera-username'));
  });

  it('does not pin or persist when requiresPinApproval returns with missing password', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'POST') {
        return jsonResponse({ requiresPinApproval: true, fingerprint: FINGERPRINT });
      }
      return jsonResponse(UNCONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('live-camera-host').value = '10.0.0.9';
    $('live-camera-username').value = 'keeper';
    $('btn-live-camera-test').click();

    await vi.waitFor(() => expect(postCalls(fetchMock)).toHaveLength(1));
    await vi.waitFor(() => expect($('live-camera-status').textContent).toContain('Enter the camera username and password'));

    expect(putCalls(fetchMock)).toHaveLength(0);
    expect($('live-camera-status').textContent).not.toMatch(/pinned|verified/i);
    expect(ctx.deps.showToast).toHaveBeenCalledWith('Camera password is required.', 'error');

    expect($('live-camera-username').getAttribute('aria-invalid')).toBeNull();
    expect($('live-camera-password').getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById('live-camera-password-error')?.textContent).toBe('Camera password is required.');

    expect(document.activeElement).toBe($('live-camera-password'));
  });

  it('reports a verified connection when a pin is already trusted', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'POST') return jsonResponse({ ok: true, fingerprint: FINGERPRINT });
      return jsonResponse(CONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('btn-live-camera-test').click();
    await vi.waitFor(() => expect($('live-camera-status').textContent).toContain('Connection verified'));
    expect(ctx.deps.showToast).toHaveBeenCalledWith('Camera connection verified.', 'success');
    expect($('btn-live-camera-save').classList.contains('primary')).toBe(true);
  });

  it('surfaces an honest lockout message and never retries', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'POST') return jsonResponse({ ok: false, code: 'CAMERA_LOCKED', status: 'unavailable' }, { ok: false, status: 502 });
      return jsonResponse(CONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('btn-live-camera-test').click();
    await vi.waitFor(() => expect($('live-camera-status').textContent).toContain('locked'));

    expect(postCalls(fetchMock)).toHaveLength(1);
    expect(ctx.deps.showToast).toHaveBeenCalledWith(expect.stringContaining('locked'), 'error');
  });

  it('keeps fail-closed on a certificate change and re-pins only after explicit re-approval', async () => {
    let posts = 0;
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'POST') {
        posts += 1;
        if (posts === 1) return jsonResponse({ ok: false, code: 'CAMERA_CERTIFICATE_CHANGED', status: 'unavailable' }, { ok: false, status: 502 });
        if (posts === 2) return jsonResponse({ requiresPinApproval: true, fingerprint: FINGERPRINT });
        return jsonResponse({ ok: true, fingerprint: FINGERPRINT });
      }
      if (options.method === 'PUT') {
        const body = JSON.parse(options.body);
        return jsonResponse({ ...CONFIGURED, pinnedFingerprint: body.pinnedFingerprint || '' });
      }
      return jsonResponse(CONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    // Test against the changed certificate fails closed and offers Re-approve; nothing is re-pinned.
    $('btn-live-camera-test').click();
    await vi.waitFor(() => expect($('live-camera-status-actions').hidden).toBe(false));
    expect($('live-camera-status').textContent).toContain('certificate changed');
    expect(putCalls(fetchMock)).toHaveLength(0);

    // Explicit re-approval clears the stale pin, then re-pins the new certificate and verifies.
    $('btn-live-camera-reapprove').click();
    await vi.waitFor(() => expect($('live-camera-status').textContent).toContain('Connected. Camera certificate pinned.'));

    expect(bodyOf(putCalls(fetchMock)[0]).pinnedFingerprint).toBe('');
    expect(bodyOf(putCalls(fetchMock)[1]).pinnedFingerprint).toBe(FINGERPRINT);
    expect(posts).toBe(3);
  });
});

describe('live camera settings card — Remove', () => {
  it('confirming navigation discard cancels a pending Remove camera prompt', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(CONFIGURED));
    boot({ fetchImpl: fetchMock });
    ctx.deps.showConfirmDialog = showConfirmDialog;
    await loadCameraLiveConfig();
    $('live-camera-host').value = 'unsaved.invalid';
    $('btn-live-camera-remove').click();
    expect($('system-dialog-confirm').textContent).toBe('Remove camera');
    const leaving = confirmDiscardSettingsChanges({ dirtyKeys: ['liveCamera'] });
    expect($('system-dialog-confirm').textContent).toBe('Discard changes');
    $('system-dialog-confirm').click();
    await expect(leaving).resolves.toBe(true);
    expect(deleteCalls(fetchMock)).toHaveLength(0);
  });

  it.each(['confirmation', 'response', 'rejection'])('ignores an obsolete removal %s', async stage => {
    const pending = Promise.withResolvers();
    const fetchMock = vi.fn(async (_, options) => options?.method === 'DELETE'
      ? pending.promise : jsonResponse(CONFIGURED));
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();
    if (stage === 'confirmation') ctx.deps.showConfirmDialog.mockReturnValueOnce(pending.promise);
    $('btn-live-camera-remove').click();
    await new Promise(resolve => setImmediate(resolve));
    ctx.state.activeTerrarium = 'replacement';
    await loadCameraLiveConfig();
    const saving = Promise.withResolvers();
    fetchMock.mockReturnValueOnce(saving.promise);
    $('btn-live-camera-test').click();
    if (stage === 'rejection') pending.reject(new Error('Obsolete'));
    else pending.resolve(stage === 'confirmation' ? true : jsonResponse({ deleted: true }));
    await new Promise(resolve => setImmediate(resolve));
    expect(deleteCalls(fetchMock).map(([url]) => url)).toEqual(stage === 'confirmation'
      ? [] : ['/api/cameras/custom-enclosure/config']);
    expect($('live-camera-host').value).toBe(CONFIGURED.host);
    expect($('btn-live-camera-test').disabled).toBe(true);
    expect(ctx.deps.showToast).not.toHaveBeenCalled();
    saving.resolve(jsonResponse({ ok: true }));
    await vi.waitFor(() => expect($('btn-live-camera-test').disabled).toBe(false));
  });

  it('requires confirmation and deletes on confirm', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'DELETE') return jsonResponse({ ok: true, deleted: true });
      return jsonResponse(CONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('btn-live-camera-remove').click();
    await vi.waitFor(() => expect(deleteCalls(fetchMock)).toHaveLength(1));
    expect(ctx.deps.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ variant: 'danger' }));
    await vi.waitFor(() => expect($('live-camera-host').value).toBe(''));
    expect($('btn-live-camera-remove').hidden).toBe(true);
    expect($('live-camera-password-field').hidden).toBe(false);
  });

  it('makes no request when the keeper cancels the confirmation', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(CONFIGURED));
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();
    ctx.deps.showConfirmDialog = vi.fn(async () => false);

    $('btn-live-camera-remove').click();

    await vi.waitFor(() => expect(ctx.deps.showConfirmDialog).toHaveBeenCalled());
    expect(deleteCalls(fetchMock)).toHaveLength(0);
  });
});

describe('live camera settings card — snapshot resolution (IR-08)', () => {
  it('loads the stored resolution and defaults to 720p when the config has none', async () => {
    boot({ fetchImpl: vi.fn(async () => jsonResponse({ ...CONFIGURED, snapshotQuality: '1080p' })) });
    await loadCameraLiveConfig();
    expect($('live-camera-quality').value).toBe('1080p');

    // An older record (or a corrupted value) has no usable quality: the card defaults to 720p.
    boot({ fetchImpl: vi.fn(async () => jsonResponse(CONFIGURED)) });
    await loadCameraLiveConfig();
    expect($('live-camera-quality').value).toBe('720p');
  });

  it('saves the chosen resolution with the rest of the card', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') return jsonResponse({ ...CONFIGURED, snapshotQuality: '4k' });
      return jsonResponse(CONFIGURED);
    });
    boot({ fetchImpl: fetchMock });
    await loadCameraLiveConfig();

    $('live-camera-quality').value = '4k';
    $('live-camera-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(putCalls(fetchMock)).toHaveLength(1));
    expect(bodyOf(putCalls(fetchMock)[0]).snapshotQuality).toBe('4k');
    await vi.waitFor(() => expect($('live-camera-quality').value).toBe('4k'));
  });

  it('stays Owner-gated with the rest of the card', async () => {
    const fetchMock = vi.fn();
    boot({ role: 'keeper', fetchImpl: fetchMock });

    const loaded = await loadCameraLiveConfig();

    expect(loaded).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect($('live-camera-section').hidden).toBe(true);
  });
});

describe('live camera settings card — markup contract', () => {
  it('hides the Channel field from the form', () => {
    expect(fragment).not.toContain('live-camera-channel');
    expect(fragment).not.toContain('>Channel<');
  });

  it('offers Change credentials and a help trigger that follows the tooltip contract', () => {
    expect(fragment).toContain('btn-live-camera-credentials-change');
    expect(fragment).toContain('>Change credentials<');
    const help = fragment.slice(fragment.indexOf('class="help-trigger"'));
    expect(help).toContain('data-tooltip-touch="toggle"');
    expect(help).toContain('aria-label="About live camera security"');
    expect(help).toContain('pins its certificate');
    expect(help).toContain('never reach the browser');
    expect(help).toContain('never changes saved camera files, timelapse, or timeline history');
    // The hint has trailing whitespace and is last on its line (no control follows it).
    expect(fragment).toMatch(/not a replacement\. <button type="button" class="help-trigger"/);
  });

  it('no longer ships the manual certificate approval panel', () => {
    expect(fragment).not.toContain('live-camera-pin-panel');
    expect(fragment).not.toContain('Approve &amp; save this certificate');
    expect(fragment).not.toContain('>Replace password<');
  });

  it('offers the snapshot resolution control with 720p/1080p/4k and bandwidth helper copy', () => {
    expect(fragment).toContain('id="live-camera-quality"');
    expect(fragment).toContain('<option value="720p">720p</option>');
    expect(fragment).toContain('<option value="1080p">1080p</option>');
    expect(fragment).toContain('<option value="4k">4k</option>');
    expect(fragment).toContain('Lower resolution uses far less bandwidth and reduces lag.');
    // The helper is bound to the select for screen readers.
    expect(fragment).toContain('aria-describedby="live-camera-quality-help"');
  });
});
