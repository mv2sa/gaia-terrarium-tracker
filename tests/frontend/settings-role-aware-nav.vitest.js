import { beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { currentRole, currentUserId, fetchAuthRole } from '../../public/app/features/auth/role.js';
import {
  BASELINE_SETTINGS_SUBPAGE_IDS,
  SETTINGS_SUBPAGE_VISIBILITY,
  baselineSaveLabelForSubPage,
  isSettingsSubPageVisible,
  visibleSettingsSubPageIds
} from '../../public/app/features/settings/constants.js';
import {
  activateSettingsSubPage,
  applySettingsTabVisibility,
  isSettingsTabVisible,
  resolveSettingsSubPageId,
  setupSettingsSubPages
} from '../../public/app/features/settings/state.js';

function renderSettingsFixture(role = 'owner') {
  appState.auth = { role };
  appState.activeSettingsSubPage = 'setup-hardware';
  document.body.innerHTML = `
    <nav class="sidebar-nav">
      <button class="tab-btn" data-tab="tab-report">Reports</button>
      <button class="tab-btn" data-tab="tab-settings">Settings</button>
    </nav>
    <div id="tab-settings" class="tab-pane">
      <div class="settings-container">
        <div class="settings-subpage-shell">
          <div id="settings-subpage-nav"></div>
          <p id="settings-dirty-status" hidden></p>
        </div>
        <div class="settings-section" id="system-engine-section"></div>
        <div class="settings-section" id="sighting-profile-section"></div>
        <div class="settings-section" id="settings-residents-section"></div>
        <div class="settings-section" id="settings-care-profiles-section"></div>
        <div class="settings-section" id="settings-environment-targets"></div>
        <div class="settings-section" id="settings-substrate-section"></div>
        <div class="settings-section" id="settings-cleanup-crew-section"></div>
        <div class="settings-section" id="data-protection-section"></div>
      </div>
    </div>
  `;
}

function settingsTabButton() {
  return document.querySelector('.tab-btn[data-tab="tab-settings"]');
}

describe('role-aware settings navigation', () => {
  beforeEach(() => {
    appState.auth = { role: null };
    appState.activeSettingsSubPage = 'setup-hardware';
    document.body.innerHTML = '';
  });

  it('maps roles to the correct subpage visibility', () => {
    expect(SETTINGS_SUBPAGE_VISIBILITY.owner).toEqual([
      'setup-hardware', 'timelapse-capture', 'residents-care', 'environmental-setup', 'bioactive-inventory', 'data-support'
    ]);
    expect(SETTINGS_SUBPAGE_VISIBILITY.keeper).toEqual(['residents-care', 'bioactive-inventory']);
    expect(SETTINGS_SUBPAGE_VISIBILITY.demo).toEqual([]);
  });

  it('exposes a currentRole() helper that defaults to owner when auth is missing or empty', () => {
    expect(currentRole()).toBe('owner');
    appState.auth = { role: 'keeper' };
    expect(currentRole()).toBe('keeper');
    appState.auth = { role: 'demo' };
    expect(currentRole()).toBe('demo');
    appState.auth = { role: '' };
    expect(currentRole()).toBe('owner');
  });

  it('filters subpage visibility by role', () => {
    expect(isSettingsSubPageVisible('setup-hardware', 'owner')).toBe(true);
    expect(isSettingsSubPageVisible('residents-care', 'keeper')).toBe(true);
    expect(isSettingsSubPageVisible('bioactive-inventory', 'keeper')).toBe(true);
    expect(isSettingsSubPageVisible('setup-hardware', 'keeper')).toBe(false);
    expect(isSettingsSubPageVisible('residents-care', 'demo')).toBe(false);
    expect(isSettingsSubPageVisible('setup-hardware', 'unknown-role')).toBe(true);
  });

  it('lists visible subpages in order', () => {
    expect(visibleSettingsSubPageIds('owner').map(p => p.id)).toEqual([
      'setup-hardware', 'timelapse-capture', 'residents-care', 'environmental-setup', 'bioactive-inventory', 'data-support'
    ]);
    expect(visibleSettingsSubPageIds('keeper').map(p => p.id)).toEqual(['residents-care', 'bioactive-inventory']);
    expect(visibleSettingsSubPageIds('demo')).toEqual([]);
  });

  it('fetches and stores the authenticated role, defaulting to owner when auth is off or missing', async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock;

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ enabled: true, authenticated: true, user: { id: 'k1', username: 'keeper', role: 'keeper' } })
    });
    await fetchAuthRole();
    expect(currentRole()).toBe('keeper');
    expect(currentUserId()).toBe('k1');

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ enabled: false, authenticated: false })
    });
    await fetchAuthRole();
    expect(currentRole()).toBe('owner');
    expect(currentUserId()).toBeNull();

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ enabled: true, authenticated: true, user: { id: 'o1', username: 'owner' } })
    });
    await fetchAuthRole();
    expect(currentRole()).toBe('owner');
    expect(currentUserId()).toBe('o1');

    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await fetchAuthRole();
    expect(currentRole()).toBe('owner');
    expect(currentUserId()).toBeNull();
  });

  it('currentUserId never falls back to another account\u2019s id and is null when auth state is missing', () => {
    appState.auth = { role: 'owner' };
    expect(currentUserId()).toBeNull();
    appState.auth = { role: 'owner', userId: 'explicit-id' };
    expect(currentUserId()).toBe('explicit-id');
  });

  it('renders all subpage chips for the owner', () => {
    renderSettingsFixture('owner');
    setupSettingsSubPages();
    const chips = document.querySelectorAll('.settings-subpage-chip');
    expect(chips.length).toBe(6);
    expect(document.querySelector('.settings-subpage-chip[aria-selected]')).toBeNull();
    activateSettingsSubPage('data-support');
    expect(document.querySelectorAll('.settings-subpage-chip[aria-current="page"]')).toHaveLength(1);
    expect(document.getElementById('settings-subpage-chip-data-support').getAttribute('aria-current')).toBe('page');
    expect(document.getElementById('settings-subpage-chip-setup-hardware')).not.toBeNull();
    expect(document.getElementById('settings-subpage-chip-data-support')).not.toBeNull();
    expect(settingsTabButton().hidden).toBe(false);
  });

  it('renders only residents-care and bioactive-inventory for the keeper', () => {
    renderSettingsFixture('keeper');
    setupSettingsSubPages();
    const chips = document.querySelectorAll('.settings-subpage-chip');
    expect(chips.length).toBe(2);
    expect(document.getElementById('settings-subpage-chip-residents-care')).not.toBeNull();
    expect(document.getElementById('settings-subpage-chip-bioactive-inventory')).not.toBeNull();
    expect(document.getElementById('settings-subpage-chip-setup-hardware')).toBeNull();
    expect(document.getElementById('settings-subpage-chip-timelapse-capture')).toBeNull();
    expect(document.getElementById('settings-subpage-chip-environmental-setup')).toBeNull();
    expect(document.getElementById('settings-subpage-chip-data-support')).toBeNull();
    expect(settingsTabButton().hidden).toBe(false);
    expect(appState.activeSettingsSubPage).toBe('residents-care');
  });

  it('hides the top-level Settings tab and renders no subpage chips for the demo role', () => {
    renderSettingsFixture('demo');
    setupSettingsSubPages();
    expect(document.querySelectorAll('.settings-subpage-chip').length).toBe(0);
    expect(settingsTabButton().hidden).toBe(true);
    expect(appState.activeSettingsSubPage).toBeNull();
  });

  it('falls back to the first visible subpage when the default or requested subpage is hidden', () => {
    appState.auth = { role: 'keeper' };
    expect(resolveSettingsSubPageId('setup-hardware')).toBe('residents-care');
    expect(resolveSettingsSubPageId('environmental-setup')).toBe('residents-care');
    expect(resolveSettingsSubPageId('data-support')).toBe('residents-care');
    expect(resolveSettingsSubPageId('residents-care')).toBe('residents-care');
    expect(resolveSettingsSubPageId('bioactive-inventory')).toBe('bioactive-inventory');
    expect(resolveSettingsSubPageId(null, 'settings-substrate-section')).toBe('bioactive-inventory');
  });

  it('keeps the owner default when auth is disabled or unauthenticated', () => {
    appState.auth = { role: null };
    expect(resolveSettingsSubPageId('setup-hardware')).toBe('setup-hardware');
    expect(resolveSettingsSubPageId('data-support')).toBe('data-support');
    expect(resolveSettingsSubPageId('unknown')).toBe('setup-hardware');
  });

  it('applySettingsTabVisibility follows the role visibility map', () => {
    document.body.innerHTML = `
      <nav class="sidebar-nav">
        <button class="tab-btn" data-tab="tab-settings">Settings</button>
      </nav>
    `;
    appState.auth = { role: 'owner' };
    applySettingsTabVisibility();
    expect(settingsTabButton().hidden).toBe(false);

    appState.auth = { role: 'keeper' };
    applySettingsTabVisibility();
    expect(settingsTabButton().hidden).toBe(false);

    appState.auth = { role: 'demo' };
    applySettingsTabVisibility();
    expect(settingsTabButton().hidden).toBe(true);

    appState.auth = { role: null };
    applySettingsTabVisibility();
    expect(settingsTabButton().hidden).toBe(false);
  });

  it('reports tab visibility through isSettingsTabVisible', () => {
    expect(isSettingsTabVisible('owner')).toBe(true);
    expect(isSettingsTabVisible('keeper')).toBe(true);
    expect(isSettingsTabVisible('demo')).toBe(false);
    expect(isSettingsTabVisible('unknown-role')).toBe(true);
  });

  it('names the shared baseline save action after the active baseline Settings sub-page, matching the menu item', () => {
    expect(baselineSaveLabelForSubPage('residents-care')).toBe('Save Residents & Care Settings');
    expect(baselineSaveLabelForSubPage('environmental-setup')).toBe('Save Environmental Setup Settings');
    expect(baselineSaveLabelForSubPage('bioactive-inventory')).toBe('Save Bioactive Inventory Settings');
    // Non-baseline sub-pages (where the shared save button is hidden) and unknown ids fall back
    // to a deterministic label rather than surfacing an empty/undefined button.
    expect(baselineSaveLabelForSubPage('setup-hardware')).toBe('Save Residents & Care Settings');
    expect(baselineSaveLabelForSubPage(undefined)).toBe('Save Residents & Care Settings');
    expect([...BASELINE_SETTINGS_SUBPAGE_IDS]).toEqual(['residents-care', 'environmental-setup', 'bioactive-inventory']);
  });
});
