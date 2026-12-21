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
  document.body.replaceChildren(...['live-camera-section', 'live-monitor-mode-form'].map(id => fragment.getElementById(id).cloneNode(true)));
  delete appState.changedLiveCameras;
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

it('retains an uncertain revision during a pending or failed account check until explicit Retry', async () => {
  ctx.deps.fetch.mockRejectedValueOnce(new Error('lost write receipt'));
  $('btn-live-camera-save').click();
  await vi.waitFor(() => expect($('live-camera-error').hidden).toBe(false));
  const headerRequests = () => ctx.deps.fetch.mock.calls.filter(([, init]) => init?.headers?.['X-Camera-Recover']);
  const held = Promise.withResolvers();
  identity.mockReturnValueOnce(held.promise);
  window.dispatchEvent(new Event('focus'));
  await loadCameraLiveConfig();
  $('btn-live-camera-retry').click();
  await Promise.resolve();
  expect(headerRequests()).toHaveLength(0);
  held.reject(new Error('offline'));
  await vi.waitFor(() => expect(appState.experimentalFeatures.recordProbe).toBeNull());
  await loadCameraLiveConfig();
  $('btn-live-camera-retry').click();
  await Promise.resolve();
  expect(headerRequests()).toHaveLength(0);
  expect(sessionStorage.getItem('camera.pending.fern')).toBe('fixture');
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(appState.experimentalFeatures.recordCheckRequired).toBe(false));
  resetCameraLiveConfig();
  await loadCameraLiveConfig();
  expect(headerRequests()).toHaveLength(0);
  expect(sessionStorage.getItem('camera.pending.fern')).toBe('fixture');
  expect($('live-camera-error').hidden).toBe(false);
  ctx.deps.fetch.mockResolvedValueOnce({ ...reply(configured), headers: new Headers({ 'X-Camera-Revision': 'fresh' }) });
  $('btn-live-camera-retry').click();
  await vi.waitFor(() => expect($('live-camera-form').hidden).toBe(false));
  expect(headerRequests()).toHaveLength(1);
  expect(sessionStorage.getItem('camera.pending.fern')).toBeNull();
});

it.each(['PUT', 'DELETE'])('records a confirmed %s for the original camera even if the enclosure changed', async method => {
  const pending = Promise.withResolvers();
  ctx.deps.fetch.mockReturnValueOnce(pending.promise);
  $(method === 'PUT' ? 'btn-live-camera-save' : 'btn-live-camera-remove').click();
  await vi.waitFor(() => expect(sessionStorage.getItem('camera.pending.fern')).toBe('fixture'));
  appState.activeTerrarium = 'bamboo';
  resetCameraLiveConfig();
  pending.resolve(reply(method === 'PUT' ? configured : { ok: true, deleted: true }));
  await vi.waitFor(() => expect(sessionStorage.getItem('camera.pending.fern')).toBeNull());
  expect(appState.changedLiveCameras).toEqual(new Set(['fern']));
  expect($('live-camera-host').value).toBe('');
  expect(ctx.deps.showToast).not.toHaveBeenCalled();
});

it('does not pass a previous Owner’s camera retry to a replacement account', async () => {
  const pending = Promise.withResolvers();
  ctx.deps.fetch.mockReturnValueOnce(pending.promise);
  $('btn-live-camera-save').click();
  await vi.waitFor(() => expect(sessionStorage.getItem('camera.pending.fern')).toBe('fixture'));
  appState.auth = { ...appState.auth, userId: 'second' };
  pending.resolve(reply(configured));
  await vi.waitFor(() => expect(sessionStorage.getItem('camera.pending.fern')).toBeNull());
  expect(appState.changedLiveCameras).toBeUndefined();
  expect(ctx.deps.showToast).not.toHaveBeenCalled();
});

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

it.each(['pending', 'finished'])('explains how to finish certificate approval after a %s account check', async phase => {
  const cleared = Promise.withResolvers(), check = Promise.withResolvers();
  ctx.deps.fetch.mockResolvedValueOnce(reply({ ...configured, pinnedFingerprint: 'a'.repeat(64) }));
  await loadCameraLiveConfig();
  probe.mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({ code: 'CAMERA_CERTIFICATE_CHANGED' }) });
  $('btn-live-camera-test').click();
  await vi.waitFor(() => expect($('live-camera-status-actions').hidden).toBe(false));
  ctx.deps.fetch.mockReturnValueOnce(cleared.promise);
  $('btn-live-camera-reapprove').click();
  await vi.waitFor(() => expect(sessionStorage.getItem('camera.pending.fern')).toBe('fixture'));
  identity.mockReturnValueOnce(check.promise);
  window.dispatchEvent(new Event('focus'));
  if (phase === 'finished') {
    check.resolve(reply(account));
    await vi.waitFor(() => { if (appState.experimentalFeatures.recordCheckRequired) throw new Error('Identity pending'); });
  }
  cleared.resolve(reply(configured));
  await vi.waitFor(() => expect($('btn-live-camera-test').disabled).toBe(false));
  check.resolve(reply(account));
  await vi.waitFor(() => expect(appState.experimentalFeatures.recordCheckRequired).toBe(false));
  expect($('live-camera-status').textContent).toMatch(/cleared.*Test connection/);
  expect(probe).toHaveBeenCalledOnce();
  expect(ctx.deps.fetch.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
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
