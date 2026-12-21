import { beforeEach, expect, it, vi } from 'vitest';
import dashboard from '../../public/html/09-tab-settings-shell-setup-dashboard.html?raw';
import timelapse from '../../public/html/11-tab-settings-sensors-sighting-timelapse.html?raw';
import nav from '../../public/html/04-banners-sidebar-nav.html?raw';
import uploads from '../../public/html/07-tab-observations-uploads.html?raw';
import { loadApp, loadAppModules } from './helpers/load-app.js';

let modules, app;
beforeEach(async () => {
  app = await loadApp('?terrarium=custom');
  modules = await loadAppModules();
  document.body.innerHTML = `${dashboard}${timelapse}</div></div>`;
  app.__setSettingsReadyForTest('custom');
});

it('keeps exactly one temperature control in Dashboard Configuration and saves through the existing scoped config endpoint', async () => {
  const { appState } = await import('../../public/app/app-state.js');
  appState.currentConfig = { temperatureUnit: 'c' };
  modules.setupSystemSettingsControls();
  modules.markSettingsFormClean('systemEngine');
  modules.markSettingsFormClean('dashboardConfig');
  expect(document.querySelectorAll('#temperature-unit')).toHaveLength(1);
  expect(document.getElementById('dashboard-config-section').contains(document.getElementById('config-form'))).toBe(true);
  expect(document.getElementById('system-engine-section')).toBeNull();
  document.getElementById('temperature-unit').value = 'f';
  expect(modules.isSettingsFormDirty('systemEngine')).toBe(true);
  expect(modules.isSettingsFormDirty('dashboardConfig')).toBe(false);
  window.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ temperatureUnit: 'f' }) }));
  document.getElementById('config-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(modules.isSettingsFormDirty('systemEngine')).toBe(false));
  expect(window.fetch).toHaveBeenCalledWith('/api/config?terrarium=custom', expect.objectContaining({ method: 'POST', body: JSON.stringify({ temperatureUnit: 'f' }) }));
  expect(appState.currentConfig.temperatureUnit).toBe('f');
  expect(document.querySelector('#config-form button[type="submit"]').textContent).toBe('Save Temperature Unit');
  expect(document.getElementById('retry-temperature-unit').hidden).toBe(true);
});

it('preserves failed unit edits and unrelated dashboard edits', async () => {
  modules.setupSystemSettingsControls();
  modules.markSettingsFormClean('systemEngine'); modules.markSettingsFormClean('dashboardConfig');
  document.getElementById('temperature-unit').value = 'f';
  document.getElementById('terrarium-display-name').value = 'Unsaved enclosure';
  window.fetch = vi.fn(async () => ({ ok: false }));
  document.getElementById('config-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(document.querySelector('#config-form button[type="submit"]').disabled).toBe(false));
  expect(modules.isSettingsFormDirty('systemEngine')).toBe(true);
  expect(modules.isSettingsFormDirty('dashboardConfig')).toBe(true);
  expect(document.getElementById('temperature-unit').value).toBe('f');
});

it('expands timelapse configuration with date/time details initially closed, without re-collapsing on repeat setup or category navigation', () => {
  modules.setupSettingsSubPages(); modules.setupSettingsCollapsibles();
  modules.activateSettingsSubPage('timelapse-capture');
  const section = document.getElementById('timelapse-settings-section');
  const range = section.querySelector('.timelapse-range');
  expect(section.querySelector('.settings-section-toggle').getAttribute('aria-expanded')).toBe('true');
  expect(section.querySelector('.settings-section-content').hidden).toBe(false);
  expect(range.open).toBe(false);
  modules.setupSettingsCollapsibles(); modules.activateSettingsSubPage('setup-hardware'); modules.activateSettingsSubPage('timelapse-capture');
  expect(section.classList.contains('collapsed')).toBe(false);
  expect(range.open).toBe(false);
  expect(document.getElementById('timelapse-mode').value).toBe('daily-best');
  expect(document.getElementById('timelapse-dark-enabled').checked).toBe(true);
  expect(document.getElementById('timelapse-blur-enabled').checked).toBe(true);
  expect(document.getElementById('timelapse-condensation-enabled').checked).toBe(true);
});

it('preserves a keeper-opened or keeper-closed date/time range through repeat setup and category navigation', () => {
  modules.setupSettingsSubPages(); modules.setupSettingsCollapsibles();
  modules.activateSettingsSubPage('timelapse-capture');
  const range = document.getElementById('timelapse-settings-section').querySelector('.timelapse-range');
  range.open = true;
  modules.setupSettingsCollapsibles(); modules.setupSettingsSubPages();
  modules.activateSettingsSubPage('setup-hardware'); modules.activateSettingsSubPage('timelapse-capture');
  expect(range.open).toBe(true);
  range.open = false;
  modules.setupSettingsCollapsibles(); modules.activateSettingsSubPage('setup-hardware'); modules.activateSettingsSubPage('timelapse-capture');
  expect(range.open).toBe(false);
});

it('retains navigation and gallery instructions without redundant headings or analysis copy', () => {
  const doc = new DOMParser().parseFromString(`${nav}${uploads}`, 'text/html');
  expect([...doc.querySelectorAll('.tab-btn')].map(button => button.dataset.tab)).toEqual([
    'tab-overview', 'tab-timeline', 'tab-trends', 'tab-reports', 'tab-settings'
  ]);
  expect(doc.querySelector('.sidebar-logo')).toBeNull();
  expect(doc.body.textContent).not.toContain('Control Panel');
  expect(doc.body.textContent).not.toContain('Photos are not analyzed.');
  expect(doc.querySelector('#tab-timeline-heading').textContent).toBe('Timeline');
  expect(doc.querySelector('#tab-timeline [aria-label="Timeline tools"]')).not.toBeNull();
  expect(doc.body.textContent).not.toContain('Camera frames, keeper photos and caretaker notes.');
  expect(doc.querySelector('#tab-timeline #timeline-upload-dropzone')).not.toBeNull();
  expect(doc.querySelector('#tab-uploads')).toBeNull();
});
