import { afterEach, expect, it, vi } from 'vitest';
import { evidenceFixture, enclosure, response, timelinePage, cameraEvent, deferred } from './evidence-fixture.js';
import { loadOverview } from '../../public/app/features/overview/index.js';
import { loadTimeline, bindTimeline } from '../../public/app/features/timeline/index.js';
import { evidenceCaption } from '../../public/app/features/evidence/caption.js';
import { init, renderOnboardingChecklist } from '../../public/app/features/onboarding/index.js';
import { escapeHtml, escapeAttr } from '../../public/app/domain/html-escape.js';
import { appState, createInitialAppState } from '../../public/app/app-state.js';
import * as settings from '../../public/app/features/settings/state.js';
import { SETTINGS_SUBPAGES } from '../../public/app/features/settings/constants.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('success is quiet, loading uses graph spinner, and the checklist never flashes ahead of the fleet', async () => {
  const ctx = evidenceFixture(); Object.assign(ctx.deps, { escapeHtml, escapeAttr });
  Object.assign(ctx.state, {
    registryReadinessKnown: true,
    registryNeedsSetup: true,
    registryReadinessScope: 'real',
    registryReadinessGeneration: 1,
    terrariumsRegistry: [{ id: 'ambient', role: 'reference' }]
  });
  init(ctx);
  const result = deferred(); ctx.deps.fetch.mockReturnValueOnce(result.promise);
  const pending = loadOverview(ctx);
  renderOnboardingChecklist({ items: [{ id: 'task', label: 'Finish setup', complete: false, status: 'optional' }] });
  expect(document.getElementById('onboarding-checklist-card').hidden).toBe(true);
  expect(document.querySelector('#overview-grid .chart-plot-state-body .chart-state-spinner')).not.toBeNull();
  expect(document.querySelector('[data-overview-refresh]').hidden).toBe(true);
  result.resolve(response({ items: [] })); await pending;
  expect(document.getElementById('onboarding-checklist-card').hidden).toBe(false);
  expect(document.getElementById('overview-status').className).toBe('visually-hidden');
  renderOnboardingChecklist({ items: [{ id: 'task', complete: true }] });
  expect(document.getElementById('onboarding-checklist-card').hidden).toBe(true);
  ctx.deps.fetch.mockResolvedValue(response(timelinePage([cameraEvent()])));
  bindTimeline(ctx); await loadTimeline(ctx);
  expect(document.querySelector('[data-timeline-refresh]').hidden).toBe(true);
  expect(document.querySelector('[data-timeline-stop]')).toBeNull();
  expect(document.getElementById('timeline-sources')).toBeNull();
  expect(document.getElementById('timeline-status').className).toBe('visually-hidden');
  const image = document.querySelector('#timeline-list [data-evidence-original]');
  expect(image.tagName).toBe('BUTTON'); expect(image.querySelector('img')).not.toBeNull();
  expect(image.textContent).not.toContain('Open original'); image.click();
  expect(ctx.actions.openImageLightbox).toHaveBeenCalledOnce();
});

it('actual API local clocks are visible without manufacturing UTC instants or repeated metadata', () => {
  const caption = evidenceCaption({ type: 'camera', date: '2026-09-07', time: { at: null, basis: 'filename', precision: 'local_clock', localTime: '17:42:09', timezone: 'America/Los_Angeles', offset: null, ambiguity: 'unresolved' } }, 'America/Los_Angeles');
  document.body.innerHTML = caption.html;
  expect(document.querySelector('time').textContent).toBe('5:42:09 PM');
  expect(document.querySelector('time').getAttribute('datetime')).toBe('2026-09-07T17:42:09');
  expect(document.body.textContent).toContain('UTC offset not recorded');
  expect(document.body.textContent).not.toMatch(/snapshot|source_payload|local_clock/);
  const dateOnly = evidenceCaption({ type: 'upload', date: '2026-09-07', time: { at: '2026-09-07', precision: 'date' } }, 'UTC');
  expect(dateOnly.html).toContain('Time of day not recorded');
});

it('does not surface a supplied timeline filename in the evidence caption or its accessible text', () => {
  // Captions carry no filename at all — not as a visible row and not in the announced string, which
  // is only observable when an item supplies one.
  const caption = evidenceCaption({ type: 'upload', date: '2026-09-07', filename: 'uploaded_synthetic.jpg', time: { at: '2026-09-07T09:30:00Z', basis: 'captured_at' } }, 'UTC');
  document.body.innerHTML = caption.html;
  expect(caption.html).not.toContain('uploaded_synthetic');
  expect(caption.accessible).not.toContain('uploaded_synthetic');
  expect(document.querySelector('.photo-caption-filename')).toBeNull();
  expect(document.body.textContent).not.toContain('uploaded_synthetic');
});

it('opens the first or requested Settings card and confirms draft loss only when leaving Settings', async () => {
  Object.assign(appState, createInitialAppState());
  document.body.innerHTML = '<div id="tab-settings"><div class="settings-container"><div class="settings-subpage-shell"><div id="settings-subpage-nav"></div></div><form id="baseline-form"></form></div></div>';
  const container = document.querySelector('.settings-container');
  for (const page of SETTINGS_SUBPAGES) for (const id of [...(page.sections || []), ...(page.baselineSections || [])]) {
    container.insertAdjacentHTML('beforeend', `<section class="settings-section" id="${id}"><h3>${id}</h3><p>Content</p></section>`);
  }
  const confirm = vi.fn(async () => false);
  settings.init({ state: appState, deps: { showConfirmDialog: confirm }, actions: {} });
  settings.setupSettingsSubPages(); settings.setupSettingsCollapsibles();
  for (const page of SETTINGS_SUBPAGES) {
    settings.activateSettingsSubPage(page.id, { sectionId: null });
    const id = [...(page.sections || []), ...(page.baselineSections || [])][0];
    expect(document.querySelector(`#${id} .settings-section-toggle`).getAttribute('aria-expanded')).toBe('true');
  }
  settings.activateSettingsSubPage('environmental-setup', { sectionId: 'settings-fans-section' });
  expect(appState.activeSettingsSection).toBe('settings-fans-section');
  expect(document.querySelector('#settings-fans-section .settings-section-content').hidden).toBe(false);
  const form = document.getElementById('baseline-form'); form.insertAdjacentHTML('beforeend', '<input id="draft" value="saved">');
  settings.markSettingsFormClean('enclosureBaseline'); document.getElementById('draft').value = 'unsaved';
  expect(await settings.switchSettingsSubPage('data-support')).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
  expect(await settings.confirmDiscardSettingsChanges({ reason: 'switch tabs' })).toBe(false);
  expect(confirm).toHaveBeenCalledOnce();
  expect(document.getElementById('draft').value).toBe('unsaved');
  expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(true);
});
