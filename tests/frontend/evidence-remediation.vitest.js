import { afterEach, expect, it, vi } from 'vitest';
import { appState, createInitialAppState } from '../../public/app/app-state.js';
import { init as initRegistry, fetchTerrariums } from '../../public/app/features/terrarium-manager/index.js';
import { init as initChecklist, loadOnboardingChecklist, setupOnboardingChecklistControls } from '../../public/app/features/onboarding/index.js';
import { invalidateEvidenceViews } from '../../public/app/features/evidence/paging.js';
import { bindLightboxRecovery, prepareLightboxMedia, invalidateLightboxMedia } from '../../public/app/core/lightbox-recovery.js';
import { cameraEvent, deferred, enclosure, evidenceFixture, response, timelinePage } from './evidence-fixture.js';
import { bindTimeline, loadTimeline } from '../../public/app/features/timeline/index.js';
import { bindOverview, loadOverview } from '../../public/app/features/overview/index.js';
import { revokePhotoAccess } from '../../public/app/core/lightbox-recovery.js';
import { escapeHtml, escapeAttr } from '../../public/app/domain/html-escape.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each(['timeline', 'overview'])('rejects pre-denial %s responses and detached old openers until a new read', async surface => {
  const ctx = evidenceFixture();
  const timeline = surface === 'timeline';
  const load = timeline ? loadTimeline : loadOverview;
  const result = response(timeline ? timelinePage([cameraEvent()]) : { items: [enclosure()], timezone: 'UTC' });
  const root = document.getElementById(timeline ? 'timeline-list' : 'overview-grid');
  if (timeline) bindTimeline(ctx);
  else bindOverview(ctx);
  ctx.deps.fetch.mockResolvedValue(result);
  await load(ctx);
  const old = root.querySelector('[data-evidence-original]');
  old.remove();
  const pending = deferred();
  ctx.deps.fetch.mockReturnValueOnce(pending.promise);
  const request = load(ctx);
  revokePhotoAccess(ctx);
  pending.resolve(result);
  await request;
  expect(root.querySelector('[data-evidence-original]')).toBeNull();
  root.append(old);
  old.click();
  expect(ctx.actions.openImageLightbox).not.toHaveBeenCalled();
  await load(ctx);
  root.querySelector('[data-evidence-original]').click();
  expect(ctx.actions.openImageLightbox).toHaveBeenCalledOnce();
});
const checklist = { items: [{ id: 'task', label: 'Task', status: 'optional', complete: false }] };

it('retires rendered checklist controls on B, failed B reload and ABA; POST uses rendered A scope', async () => {
  const ctx = evidenceFixture();
  Object.assign(ctx.state, {
    registryReadinessKnown: true,
    registryNeedsSetup: true,
    registryReadinessScope: 'real',
    registryReadinessGeneration: 1,
    terrariumsRegistry: []
  });
  Object.assign(ctx.deps, { escapeHtml, escapeAttr, apiPathForTerrarium: (url, id) => `${url}?terrarium=${id}` });
  ctx.actions.showToast = vi.fn();
  initChecklist(ctx); setupOnboardingChecklistControls();
  fetch.mockResolvedValue(response(checklist));
  await loadOnboardingChecklist();
  const old = document.querySelector('[data-action="dismiss-onboarding-checklist"]');
  old.click();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/onboarding-checklist/dismiss?terrarium=arbitrary-a', expect.anything()));
  invalidateEvidenceViews(ctx);
  ctx.state.activeTerrarium = 'b';
  expect(document.getElementById('onboarding-checklist-items').children).toHaveLength(0);
  fetch.mockResolvedValue(response({}, 503));
  await loadOnboardingChecklist();
  invalidateEvidenceViews(ctx);
  ctx.state.activeTerrarium = 'arbitrary-a';
  fetch.mockResolvedValue(response(checklist));
  await loadOnboardingChecklist();
  fetch.mockClear();
  // Even a detached old control reinserted by stale code cannot gain the new scope.
  document.getElementById('onboarding-checklist-items').append(old);
  old.click();
  await Promise.resolve();
  expect(fetch).not.toHaveBeenCalled();
});

function registryContext() {
  Object.assign(appState, createInitialAppState(), { activeTerrarium: 'real-a', defaultTerrarium: 'real-a' });
  document.body.innerHTML = '<select id="terrarium-switcher"></select><div id="terrarium-picker-list"></div>';
  const ctx = { state: appState, deps: { document }, actions: {} };
  initRegistry(ctx);
  vi.stubGlobal('fetch', vi.fn());
  vi.spyOn(console, 'error').mockImplementation(() => {});
  return ctx;
}
const registry = (id, scope) => ({ scope, default_terrarium: id, terrariums: [{ id, name: id }] });

it('rejects delayed real publication after demo and same-ID reset, even if replacement fails', async () => {
  const ctx = registryContext();
  const old = deferred();
  fetch.mockReturnValueOnce(old.promise);
  const pending = fetchTerrariums();
  invalidateEvidenceViews(ctx);
  appState.demoModeActive = true; appState.demoTerrariumId = 'workspace-a';
  fetch.mockResolvedValueOnce(response(registry('workspace-a', 'demo')));
  await fetchTerrariums();
  appState.configCacheByTerrarium.set('keep', { config: {} });
  old.resolve(response(registry('real-a', 'real')));
  await pending;
  expect(appState.terrariumsRegistry[0].id).toBe('workspace-a');
  expect(appState.configCacheByTerrarium.has('keep')).toBe(true);
  const preReset = deferred();
  fetch.mockReturnValueOnce(preReset.promise);
  const resetPending = fetchTerrariums();
  invalidateEvidenceViews(ctx);
  fetch.mockResolvedValueOnce(response({}, 503));
  await expect(fetchTerrariums()).rejects.toThrow();
  preReset.resolve(response(registry('stale-workspace', 'demo')));
  await resetPending;
  expect(appState.defaultTerrarium).toBe('workspace-a');
  expect(document.querySelector('option').value).toBe('workspace-a');
});

it('refuses the legacy mixed registry in demo instead of treating it as trusted fleet', async () => {
  registryContext();
  appState.demoModeActive = true; appState.demoTerrariumId = 'demo-a';
  fetch.mockResolvedValue(response(registry('real-a')));
  await expect(fetchTerrariums()).rejects.toThrow('Trusted demo fleet');
  expect(appState.terrariumsRegistry).toEqual([]);
});

it('announces original failure and refreshes only the captured source; reset forbids old-reference retry', async () => {
  const ctx = evidenceFixture();
  document.body.insertAdjacentHTML('beforeend', '<div id="lightbox"><img id="lightbox-img"><p id="lightbox-media-status" role="alert" hidden></p><button id="lightbox-refresh-source" hidden>Refresh source view</button></div>');
  ctx.deps.getActiveTabId = () => 'tab-timeline';
  ctx.deps.closeImageLightbox = vi.fn(); ctx.actions.refreshTimeline = vi.fn();
  bindLightboxRecovery(ctx); prepareLightboxMedia(ctx);
  const image = document.getElementById('lightbox-img'); image.src = '/api/media/expired';
  image.dispatchEvent(new Event('error'));
  expect(image.hidden).toBe(true); expect(image.hasAttribute('src')).toBe(false);
  expect(document.getElementById('lightbox-media-status').textContent).toContain('reference may have expired');
  document.getElementById('lightbox-refresh-source').click();
  expect(ctx.actions.refreshTimeline).toHaveBeenCalledOnce();
  prepareLightboxMedia(ctx); ctx.state.evidenceEpoch++;
  invalidateLightboxMedia(ctx);
  document.getElementById('lightbox-refresh-source').click();
  expect(ctx.actions.refreshTimeline).toHaveBeenCalledOnce();
  expect(document.getElementById('lightbox-refresh-source').hidden).toBe(true);
  expect(document.getElementById('lightbox-media-status').textContent).toContain('workspace changed');
});
