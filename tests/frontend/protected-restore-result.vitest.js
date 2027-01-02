import fs from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';
import * as ui from '../../public/app/core/ui-primitives.js';
import * as registry from '../../public/app/features/terrarium-manager/index.js';
import * as restore from '../../public/app/features/backup-restore/protected-restore.js';
import * as backup from '../../public/app/features/backup-restore/index.js';

const html = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
const key = 'terrarium_protected_restore_job_v1';
const pointer = { jobId: 'synthetic', sha256: 'a'.repeat(64) };
const preview = { archive_scope: 'protected_resident_profile', subject: { terrarium_id: 'fern' } };
const ready = 'Protected archive detected. Review the protected restore preview below.';
const receipt = 'Protected restore applied: legacy profile added, 2 media file(s) added.';
const applied = { success: true, restored: { profile: true, media: 2 } };
const fleet = { needs_setup: false, terrariums: [{ id: 'fern' }] };
const response = (data, ok = true) => ({ ok, json: async () => data });
const button = name => document.getElementById(`btn-protected-restore-${name}`);
const notices = () => [...document.querySelectorAll('.toast')].map(node => node.textContent);
const frame = () => vi.advanceTimersToNextFrame();
const flush = () => vi.advanceTimersByTimeAsync(0);
const ctx = { state: appState, deps: { document, window }, actions: {} };

function adopt(id) {
  expect(restore.adoptStagedProtectedRestoreJob({ id, sha256: pointer.sha256, preview, status: 'previewed' }))
    .toEqual({ accepted: true, pointerStored: true });
}

async function start(action = 'apply') {
  if (action === 'apply') adopt(pointer.jobId);
  else {
    localStorage.setItem(key, JSON.stringify(pointer));
    await restore.rehydrateProtectedRestoreJob();
  }
  expect(button(action).closest('[hidden], [inert]')).toBeNull();
  button(action).click();
  await flush();
  expect(ctx.actions.showConfirmDialog).toHaveBeenCalledOnce();
  const writes = fetch.mock.calls.filter(([, options]) => options?.method === 'POST');
  expect(writes).toHaveLength(1);
  expect(writes[0][0]).toBe(`/api/backup/restore/jobs/synthetic/${action === 'abort' ? 'abort' : 'apply'}`);
}

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = `${html}<div id="toast-container"></div>`;
  document.getElementById('data-protection-section').hidden = false;
  Object.assign(appState, {
    activeTerrarium: 'fern', demoModeActive: false, evidenceEpoch: 7,
    auth: { enabled: true, authenticated: true, role: 'owner', userId: 'synthetic-owner' }
  });
  appState.experimentalFeatures = { identity: experimentalIdentityKey(ctx), authorityVerified: true, identityGeneration: 1 };
  ctx.actions = {
    showToast: ui.showToast, showConfirmDialog: vi.fn(async () => true), readJsonResponse: r => r.json(),
    fetchTerrariums: registry.fetchTerrariums, fetchConfig: vi.fn(), refreshSettingsFormsForTerrarium: vi.fn()
  };
  ui.init(ctx);
  registry.init(ctx);
  restore.init(ctx);
  restore.resetProtectedRestoreState();
  restore.setupProtectedRestoreControls();
  vi.stubGlobal('fetch', vi.fn(async url => {
    if (url === '/api/terrariums') return response(fleet);
    if (url.endsWith('/apply')) return response(applied);
    if (url.endsWith('/abort')) return response({ status: 'aborted' });
    if (url.endsWith('/synthetic')) return response({ id: pointer.jobId, sha256: pointer.sha256, status: 'interrupted' });
    throw new Error(`Unexpected request: ${url}`);
  }));
});

afterEach(() => {
  restore.resetProtectedRestoreState();
  ui.init(ctx);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function expectPublished(copy) {
  expect(notices()).toEqual(['']);
  frame();
  expect(notices()).toEqual(['']);
  frame();
  expect(notices()).toEqual([copy]);
  const toast = document.querySelector('.toast');
  expect(toast.getAttribute('role')).toBe('status');
  expect(toast.closest('[aria-hidden="true"], [hidden], [inert]')).toBeNull();
}

it.each(['direct', 'staged'])('announces a newly revealed %s protected preview through the polite toast', async source => {
  const panel = document.getElementById('protected-restore-panel');
  const summary = document.getElementById('protected-restore-summary');
  expect(panel.hidden).toBe(true);
  if (source === 'direct') {
    const job = { id: pointer.jobId, sha256: pointer.sha256 };
    fetch.mockResolvedValueOnce(response(job)).mockResolvedValueOnce(response({ ...job, status: 'previewed', preview }));
    await restore.handleProtectedRestoreDetected(new File(['test'], 'test.zip'));
  } else adopt(pointer.jobId);
  expect(panel.hidden).toBe(false);
  expect(summary.textContent).toContain('fern');
  expectPublished(ready);
  summary.textContent = 'Earlier preview';
  adopt('replacement');
  expect(summary.textContent).toContain('fern');
  expect(document.querySelectorAll('.toast[role="status"]')).toHaveLength(0);
  expect(document.querySelector('.toast[aria-hidden="true"]').textContent).toBe(ready);
});

it.each(['apply', 'resume'])('publishes once across the actual registry invalidation on %s', async action => {
  await start(action);
  expect(appState.evidenceEpoch).toBe(8);
  expect(ctx.actions.refreshSettingsFormsForTerrarium).toHaveBeenCalledOnce();
  expect(restore.hasActiveProtectedRestoreJob()).toBe(false);
  expect(localStorage.getItem(key)).toBeNull();
  expect(button(action).hidden).toBe(true);
  expectPublished(receipt);
  button(action).click();
  await flush();
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(1);
});

it('publishes on a stable evidence scope without registry invalidation', async () => {
  ctx.actions.fetchTerrariums = async () => ({ needsSetup: false });
  await start();
  expect(appState.evidenceEpoch).toBe(7);
  expectPublished(receipt);
});

it('keeps the ordinary direct restore receipt in its exposed live output across the same refresh', async () => {
  backup.init(ctx);
  appState.experimentalFeatures.features = { blue_whale: true };
  document.getElementById('backup-selective').remove();
  Object.defineProperty(document.getElementById('restore-archive-file'), 'files', { value: [new File(['test'], 'test.zip')] });
  fetch.mockResolvedValueOnce(response({ files_written: ['synthetic'] }));
  await backup.applyRestoreArchive();
  frame();
  frame();
  expect(appState.evidenceEpoch).toBe(8);
  const output = document.getElementById('restore-preview-output');
  expect(output.closest('[hidden], [inert], [aria-hidden="true"]')).toBeNull();
  expect(output.textContent).toContain('Applied restore: 1 file(s) written.');
  expect(document.querySelector('.toast.success').textContent).toBe('Restore applied: 1 file(s) written.');
  expect(document.querySelector('.toast[role="status"]')).toBeNull();
});

it('publishes rollback once after retiring the interrupted job', async () => {
  await start('abort');
  expect(localStorage.getItem(key)).toBeNull();
  expect(appState.evidenceEpoch).toBe(7);
  expectPublished('Protected restore rolled back.');
});

it.each(['apply', 'abort'])('keeps a failed %s alert and actionable interruption', async action => {
  if (action === 'abort') fetch.mockResolvedValueOnce(response({ id: pointer.jobId, sha256: pointer.sha256, status: 'interrupted' }));
  fetch.mockResolvedValueOnce(response({ error: 'Recovery still required.' }, false));
  await start(action);
  expect(document.querySelector('[role="alert"].toast').textContent).toBe('Recovery still required.');
  expect(button('resume').hidden).toBe(false);
  expect(JSON.parse(localStorage.getItem(key))).toEqual(pointer);
  frame();
  frame();
  expect(notices()).toEqual(['Recovery still required.']);
});

it('shows terminal evidence while the registry is pending and keeps a later refresh error separate', async () => {
  const pending = Promise.withResolvers();
  fetch.mockResolvedValueOnce(response(applied)).mockReturnValueOnce(pending.promise);
  await start();
  expect(appState.evidenceEpoch).toBe(8);
  expect(localStorage.getItem(key)).toBeNull();
  expectPublished(receipt);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  pending.reject(new Error('Registry unavailable.'));
  await flush();
  log.mockRestore();
  expect(notices()).toEqual([receipt, 'Registry unavailable.']);
  expect(document.querySelector('.toast[role="alert"]').textContent).toBe('Registry unavailable.');
  expect(ctx.actions.fetchConfig).not.toHaveBeenCalled();
  expect(button('apply').hidden).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each(['actor', 'role', 'enclosure', 'epoch', 'job', 'authority', 'identity generation'])('retires only obsolete pending feedback on %s change', async change => {
  ctx.actions.fetchTerrariums = async () => ({ needsSetup: false });
  await start();
  frame();
  expect(notices()).toEqual(['']);
  if (change === 'actor') appState.auth.userId = 'another';
  if (change === 'role') appState.auth.role = 'keeper';
  if (change === 'enclosure') appState.activeTerrarium = 'other';
  if (change === 'epoch') appState.evidenceEpoch++;
  if (change === 'job') adopt('replacement');
  if (change === 'authority') appState.experimentalFeatures.suspended = true;
  if (change === 'identity generation') appState.experimentalFeatures.identityGeneration++;
  ui.showToast('Independent warning.', 'warning');
  frame();
  frame();
  expect(notices()).toEqual(change === 'job' ? [ready, 'Independent warning.'] : ['Independent warning.']);
});

it('does not transfer the rollback notice to another protected job', async () => {
  await start('abort');
  frame();
  adopt('replacement');
  frame();
  frame();
  expect(notices()).toEqual([ready]);
});

it('does not follow a superseded registry response into Settings or retarget the receipt', async () => {
  const pending = Promise.withResolvers();
  fetch.mockResolvedValueOnce(response(applied)).mockReturnValueOnce(pending.promise);
  await start();
  await registry.fetchTerrariums();
  pending.resolve(response(fleet));
  await flush();
  frame();
  frame();
  expect(notices()).toEqual([]);
  expect(ctx.actions.fetchConfig).not.toHaveBeenCalled();
});

it('keeps the current receipt and the exact immediate Settings error', async () => {
  ctx.actions.refreshSettingsFormsForTerrarium.mockRejectedValueOnce(new Error('Settings unavailable.'));
  await start();
  frame();
  frame();
  expect(notices()).toEqual([receipt, 'Settings unavailable.']);
  expect(restore.hasActiveProtectedRestoreJob()).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('suppresses a late refresh error after a real enclosure change without losing terminal settlement', async () => {
  const pending = Promise.withResolvers();
  ctx.actions.fetchConfig.mockReturnValueOnce(pending.promise);
  await start();
  appState.activeTerrarium = 'other';
  pending.reject(new Error('Earlier enclosure.'));
  await flush();
  frame();
  frame();
  expect(notices()).toEqual([]);
  expect(ctx.actions.refreshSettingsFormsForTerrarium).not.toHaveBeenCalled();
  expect(localStorage.getItem(key)).toBeNull();
  expect(restore.hasActiveProtectedRestoreJob()).toBe(false);
});

it.each(['actor', 'role', 'enclosure', 'round trip', 'job'])('does not transfer a delayed receipt after %s change', async change => {
  const pending = Promise.withResolvers();
  fetch.mockReturnValueOnce(pending.promise);
  await start();
  if (change === 'actor') appState.auth.userId = 'another';
  if (change === 'role') appState.auth.role = 'keeper';
  if (change === 'enclosure') appState.activeTerrarium = 'other';
  if (change === 'round trip') appState.evidenceEpoch += 2;
  if (change === 'job') adopt('replacement');
  pending.resolve(response(applied));
  await flush();
  frame();
  frame();
  expect(notices()).toEqual(change === 'job' ? [ready] : []);
  expect(fetch).toHaveBeenCalledOnce();
});

it('does not surface a delayed rollback failure in the replacement job', async () => {
  const pending = Promise.withResolvers();
  fetch.mockResolvedValueOnce(response({ id: pointer.jobId, sha256: pointer.sha256, status: 'interrupted' }))
    .mockReturnValueOnce(pending.promise);
  await start('abort');
  adopt('replacement');
  pending.reject(new Error('Prior job error.'));
  await flush();
  frame();
  frame();
  expect(notices()).toEqual([ready]);
  expect(JSON.parse(localStorage.getItem(key)).jobId).toBe('replacement');
});
