import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { appState, createInitialAppState } from '../../public/app/app-state.js';
import { initializeExperimentalFeatures } from '../../public/app/features/experimental-features.js';
import { init as initState, isSettingsFormDirty } from '../../public/app/features/settings/state.js';
import { init as initCamera, loadCameraLiveConfig, resetCameraLiveConfig, setupCameraLiveControls } from '../../public/app/features/settings/camera-live.js';
import { init as initMonitor, loadLiveMonitorModeSetting, resetLiveMonitorModeSetting, setupLiveMonitorModeControls } from '../../public/app/features/settings/live-monitor-mode.js';

const fragment = new DOMParser().parseFromString(readFileSync('public/html/09-tab-settings-shell-setup-dashboard.html', 'utf8'), 'text/html');
const $ = id => document.getElementById(id);
const reply = body => ({ ok: true, headers: new Headers({ 'X-Camera-Revision': 'fixture' }), json: async () => body });
const configured = { host: 'camera.invalid', port: 443, configured: true, username: 'previous-owner', hasPassword: true, pinnedFingerprint: '' };
const account = { enabled: true, authenticated: true, user: { role: 'owner', id: 'first' } };
let ctx, controller, identity, workspace, requests, probe;

beforeEach(async () => {
  document.body.innerHTML = ['live-camera-section', 'live-monitor-mode-form'].map(id => fragment.getElementById(id).outerHTML).join('');
  Object.assign(appState, createInitialAppState(), { activeTerrarium: 'fern', demoModeActive: false,
    auth: { enabled: true, authenticated: true, role: 'owner', userId: 'first' } });
  controller = new AbortController();
  requests = [];
  identity = vi.fn(async () => reply(account));
  workspace = vi.fn(async () => reply({ provisioned: false }));
  probe = vi.fn(async () => reply({ ok: true }));
  const fetch = vi.fn(async (path, options) => {
    if (path === '/api/auth/status') return identity();
    if (path === '/api/demo/status') return workspace();
    if (path === '/api/experimental-features') return reply({ features: { keeper_ai: false, blue_whale: false } });
    if (options?.method) requests.push([options.method, path]);
    if (path.endsWith('/test')) return probe();
    if (path.endsWith('/config')) return reply(configured);
    if (path === '/api/live-monitor-mode') return reply({ enabled: options?.method !== 'PUT' });
    throw new Error('Unexpected request');
  });
  ctx = { state: appState, actions: { resetCameraLiveConfig, resetLiveMonitorModeSetting, recheckRecordAccount: vi.fn() },
    deps: { document, window, fetch, currentRole: () => 'owner', showConfirmDialog: vi.fn(async () => true), showToast: vi.fn() } };
  initState(ctx);
  initCamera(ctx);
  initMonitor(ctx);
  setupCameraLiveControls();
  setupLiveMonitorModeControls();
  await initializeExperimentalFeatures(ctx, { signal: controller.signal });
  await loadCameraLiveConfig();
  await loadLiveMonitorModeSetting();
  $('btn-live-camera-credentials-change').click();
  $('live-camera-password').value = 'draft-value';
  $('live-monitor-mode-toggle').click();
});

afterEach(() => {
  controller.abort();
  sessionStorage.clear();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function tryActions() {
  $('btn-live-camera-save').click();
  $('btn-live-camera-test').click();
  $('btn-live-camera-remove').click();
  $('live-monitor-mode-form').dispatchEvent(new Event('submit', { cancelable: true }));
}

it.each(['owner change', 'signed out', 'Demo'])('retires both camera editors and saved values after %s', async change => {
  if (change === 'Demo') workspace.mockResolvedValueOnce(reply({ provisioned: true, generation: 'other', terrariumId: 'sample' }));
  if (change === 'owner change') identity.mockResolvedValueOnce(reply({ ...account, user: { id: 'second', role: 'owner' } }));
  if (change === 'signed out') identity.mockResolvedValueOnce(reply({ enabled: true, authenticated: false }));
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(appState.experimentalFeatures.scopeChanged).toBe(true));
  expect($('live-camera-section').hidden).toBe(true);
  expect($('live-camera-form').hidden).toBe(true);
  for (const field of ['host', 'username', 'password']) expect($(`live-camera-${field}`).value).toBe('');
  expect($('live-camera-saved-username').textContent).not.toContain('previous-owner');
  expect($('live-monitor-mode-form').hidden).toBe(true);
  expect($('live-monitor-mode-toggle').checked).toBe(false);
  expect(isSettingsFormDirty('liveMonitorMode')).toBe(false);
  expect(isSettingsFormDirty('liveCamera')).toBe(false);
  expect(requests).toEqual([]);
});

it('holds both editors during failed or pending checks and requires a separate save on recovery', async () => {
  const held = Promise.withResolvers();
  identity.mockReturnValueOnce(held.promise);
  window.dispatchEvent(new Event('focus'));
  tryActions();
  held.reject(new Error('offline'));
  await vi.waitFor(() => expect(appState.experimentalFeatures.recordProbe).toBeNull());
  tryActions();
  expect(ctx.actions.recheckRecordAccount).toHaveBeenCalled();
  expect(requests).toEqual([]);
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(appState.experimentalFeatures.recordCheckRequired).toBe(false));
  expect($('live-camera-password').value).toBe('draft-value');
  expect($('live-monitor-mode-toggle').checked).toBe(false);
  expect(requests).toEqual([]);
  $('btn-live-camera-save').click();
  $('live-monitor-mode-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => expect(requests).toEqual([['PUT', '/api/cameras/fern/config'], ['PUT', '/api/live-monitor-mode']]));
});

it('does not let a different cached Owner submit either active draft', async () => {
  appState.auth = { ...appState.auth, userId: 'another' };
  tryActions();
  await new Promise(resolve => setImmediate(resolve));
  expect(requests).toEqual([]);
});

it.each(['pending', 'finished'])('stops automatic camera persistence if a foreground check is %s', async phase => {
  const held = Promise.withResolvers();
  const pending = Promise.withResolvers();
  probe.mockReturnValueOnce(pending.promise);
  $('btn-live-camera-test').click();
  expect(probe).toHaveBeenCalledOnce();
  identity.mockReturnValueOnce(held.promise);
  window.dispatchEvent(new Event('focus'));
  if (phase === 'finished') {
    held.resolve(reply(account));
    await vi.waitFor(() => { if (appState.experimentalFeatures.recordCheckRequired) throw new Error('Identity pending'); });
  }
  pending.resolve(reply({ requiresPinApproval: true, fingerprint: 'a'.repeat(64) }));
  await vi.waitFor(() => expect($('btn-live-camera-test').disabled).toBe(false));
  held.resolve(reply(account));
  await vi.waitFor(() => expect(appState.experimentalFeatures.recordCheckRequired).toBe(false));
  expect(requests).toEqual([['POST', '/api/cameras/fern/test']]);
  expect($('live-camera-password').value).toBe('draft-value');
});
