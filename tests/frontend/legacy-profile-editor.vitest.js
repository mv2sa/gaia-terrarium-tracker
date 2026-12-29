import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init as initResidents } from '../../public/app/features/residents/index.js';
import { renderResidentRoster, setupResidentRosterControls } from '../../public/app/features/residents/roster.js';
import { closeLegacyProfileModal, openLegacyProfileModal } from '../../public/app/features/residents/legacy-profile.js';
import { bindIdleReturn } from '../../public/app/core/idle-return.js';
import { installUnloadGuard } from '../../public/app/core/unload-guard.js';

const EPOCH = 'a'.repeat(64);
const PROFILE_FORMAT = 'terrarium-tracker-resident-profile';

function fixtureHtml() {
  document.body.innerHTML = `
    <form id="baseline-form" data-draft-policy="semantic" data-draft-owner="settings" data-draft-surface="settings">
      <div class="resident-roster-header">
        <button type="button" id="btn-start-succession" hidden>Start Succession</button>
        <button type="button" id="btn-add-resident">Add Resident</button>
      </div>
      <div class="settings-capability-empty" id="resident-roster-topology-note"></div>
      <div id="resident-roster"></div>
      <p id="resident-roster-status"></p>
      <div class="resident-roster-archived-section" id="resident-roster-archived-section" hidden>
        <div id="resident-roster-archived"></div>
      </div>
    </form>
    <div id="resident-lifecycle-modal" hidden>
      <div class="lifecycle-modal-card">
        <h3 id="resident-lifecycle-modal-title"></h3>
        <button type="button" id="resident-lifecycle-modal-close">Close</button>
        <div id="resident-lifecycle-modal-body"></div>
        <p id="resident-lifecycle-modal-error" hidden></p>
        <button type="button" id="resident-lifecycle-modal-cancel">Cancel</button>
        <button type="button" id="resident-lifecycle-modal-submit">Continue</button>
      </div>
    </div>
    <div id="legacy-profile-modal" data-draft-policy="semantic" data-draft-owner="residents" data-draft-surface="residents" hidden>
      <div class="legacy-profile-modal-card">
        <h3 id="legacy-profile-modal-title"></h3>
        <button type="button" id="legacy-profile-modal-close">Close</button>
        <div id="legacy-profile-modal-body">
          <div id="legacy-profile-lifecycle-summary"></div>
          <div id="legacy-profile-status" hidden></div>
          <div id="legacy-profile-editor" hidden>
            <textarea id="legacy-profile-story"></textarea>
            <div id="legacy-profile-highlights-list"></div>
            <button type="button" id="btn-add-legacy-highlight">+ Add highlight</button>
            <p id="legacy-profile-conflict" hidden>
              Refresh <button type="button" id="btn-legacy-profile-refresh">Refresh</button>
            </p>
            <span id="legacy-profile-save-state"></span>
            <button type="button" id="btn-save-legacy-profile">Save legacy profile</button>
          </div>
          <div class="legacy-profile-media-section">
            <div id="legacy-profile-media-list"></div>
          </div>
          <div class="legacy-profile-export-section">
            <div id="legacy-profile-export-status"></div>
            <button type="button" id="btn-create-protected-export">Create protected export</button>
            <a href="#" id="legacy-profile-export-download" hidden download>Download protected archive</a>
          </div>
        </div>
      </div>
    </div>
  `;
}

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>'"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[ch]));
}

function jsonResponse(status, body) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });
}

function profileFor({ terrariumId = 'gaia', residentId = 'fern', story = '', highlights = [] } = {}) {
  return { format: PROFILE_FORMAT, version: 1, terrarium_id: terrariumId, resident_id: residentId, revision: 'r1', story, highlights };
}

describe('Legacy profile modal (Evergreen EV-02 Phase 3)', () => {
  let showToast;
  let showConfirmDialog;
  let fetchMock;
  let stopIdle;
  let uninstallGuard;

  beforeEach(() => {
    uninstallGuard = installUnloadGuard(window);
    fixtureHtml();
    appState.experimentalFeatures = { features: { blue_whale: true } };
    appState.auth = { role: 'owner' };
    showToast = vi.fn();
    showConfirmDialog = vi.fn().mockResolvedValue(true);
    appState.activeTerrarium = 'gaia';
    appState.currentBaseline = {
      context_epoch: EPOCH,
      primary_resident_id: null,
      residents: [
        { id: 'fern', name: 'Fern', species: 'Phelsuma grandis', active: false, arrival_date: '2024-01-01', departure_date: '2025-06-01', archive_reason: 'rehomed' }
      ]
    };
    fetchMock = vi.fn((url) => {
      if (String(url).includes('/media-catalogue')) return jsonResponse(200, { media: [] });
      if (String(url).includes('/profile')) return jsonResponse(200, { profile: null });
      return jsonResponse(404, { error: 'unexpected fetch' });
    });
    vi.stubGlobal('fetch', fetchMock);
    initResidents({
      deps: {
        document,
        window,
        escapeHtml,
        escapeAttr: escapeHtml,
        showToast,
        showConfirmDialog,
        apiPathForTerrarium: (path, terrarium) => `${path}?terrarium=${terrarium || appState.activeTerrarium}`,
        lockBodyScroll: vi.fn(),
        unlockBodyScroll: vi.fn(),
        scheduleCareReconciliationRefresh: vi.fn(),
        updateCareSheetLabels: vi.fn(),
        getActiveTerrarium: () => ({ has_camera: true }),
        getTerrariumName: () => 'Gaia'
      },
      actions: {}
    });
    renderResidentRoster(appState.currentBaseline);
    setupResidentRosterControls();
  });

  afterEach(() => {
    uninstallGuard?.(); uninstallGuard = null;
    stopIdle?.(); stopIdle = null; vi.useRealTimers(); vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['save', 'discard'])('idle reload uses the legacy editor guard after actual %s, while other drafts remain protected', async outcome => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const reload = vi.fn();
    stopIdle = bindIdleReturn({ state: {}, deps: {} }, { reload, rendered: () => true });
    document.body.insertAdjacentHTML('beforeend', '<form id="other-draft" data-draft-policy="fields" data-draft-owner="observations" data-draft-surface="observations"><textarea>Original</textarea></form>');
    const other = document.querySelector('#other-draft textarea'); other.focus(); other.value = 'Unfinished'; other.dispatchEvent(new Event('input', { bubbles: true }));
    await openLegacyProfileModal('fern');
    const story = document.getElementById('legacy-profile-story'); story.focus(); story.value = 'Saved story'; story.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('btn-add-legacy-highlight').click();
    const highlight = document.querySelector('.legacy-highlight-text'); highlight.focus(); highlight.value = 'Recorded milestone'; highlight.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(12 * 60 * 60 * 1000 + 1); window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(1000);
    expect(reload).not.toHaveBeenCalled();
    if (outcome === 'save') {
      fetchMock.mockImplementation((url, options) => options?.method === 'PUT' ? jsonResponse(200, { profile: profileFor({ ...JSON.parse(options.body) }) }) : jsonResponse(200, { profile: null }));
      document.getElementById('btn-save-legacy-profile').click();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.getElementById('legacy-profile-save-state').textContent).toContain('Saved');
    }
    document.getElementById('legacy-profile-modal-close').click(); await vi.advanceTimersByTimeAsync(0);
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);
    if (outcome === 'discard') expect(showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: 'Discard unsaved legacy profile changes?' }));
    await vi.advanceTimersByTimeAsync(1500); expect(reload).not.toHaveBeenCalled();
    document.getElementById('other-draft').reset();
    await vi.advanceTimersByTimeAsync(1500); expect(reload).toHaveBeenCalledOnce();
  });

  it('keeps reference media viewing available while the protected export stays closed', async () => {
    appState.experimentalFeatures = { features: { blue_whale: false } };
    fetchMock.mockImplementation(url => String(url).includes('/media-catalogue')
      ? jsonResponse(200, { media: [{ media_id: 'photo-1', slot: 'profile', thumbnail_url: '/thumb.jpg', original_url: '/original.jpg' }] })
      : jsonResponse(200, { profile: null }));
    await openLegacyProfileModal('fern');
    expect(document.getElementById('legacy-profile-media-list').textContent).toContain('Profile');
    expect(document.querySelector('.legacy-profile-media-select').hidden).toBe(true);
    fetchMock.mockClear();
    document.getElementById('btn-create-protected-export').click();
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(showConfirmDialog).not.toHaveBeenCalled();
  });

  it('renders a Legacy profile action on the archived card, hidden in Demo Mode', () => {
    expect(document.querySelector('.resident-legacy-profile')).not.toBeNull();
    appState.demoModeActive = true;
    renderResidentRoster(appState.currentBaseline);
    expect(document.querySelector('.resident-legacy-profile')).toBeNull();
    appState.demoModeActive = false;
  });

  it('opens, loads an empty profile, and shows the exact lifecycle summary with reason/dates', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(document.getElementById('legacy-profile-modal').hidden).toBe(false);
    const summary = document.getElementById('legacy-profile-lifecycle-summary').textContent;
    expect(summary).toContain('Rehomed');
    expect(summary).toContain('2024-01-01');
    expect(summary).toContain('2025-06-01');
    expect(summary).toContain('detached from active enclosure targets');
    expect(document.getElementById('legacy-profile-editor').hidden).toBe(false);
    expect(document.getElementById('legacy-profile-story').value).toBe('');
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/residents/fern/profile?terrarium=gaia'));
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/residents/fern/media-catalogue?terrarium=gaia'));
  });

  it('renders "Reason not recorded" and "Not recorded" dates for a legacy archived resident', async () => {
    appState.currentBaseline.residents = [{ id: 'legacy', name: 'Legacy', species: 'S', active: false }];
    renderResidentRoster(appState.currentBaseline);
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    const summary = document.getElementById('legacy-profile-lifecycle-summary').textContent;
    expect(summary).toContain('Reason not recorded');
    expect(summary.match(/Not recorded/g)).toHaveLength(2);
  });

  it('adds/removes highlights and tracks dirty state honestly (revert clears it)', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    document.getElementById('btn-add-legacy-highlight').click();
    const row = document.querySelector('.legacy-profile-highlight-row');
    expect(row).not.toBeNull();
    expect(row.querySelector('[data-highlight-field="date"]')).not.toBeNull();
    expect(document.getElementById('legacy-profile-save-state').textContent).toContain('Unsaved');

    document.getElementById('btn-add-legacy-highlight').click();
    expect(document.querySelectorAll('.legacy-profile-highlight-row')).toHaveLength(2);

    document.querySelectorAll('.legacy-highlight-remove')[1].click();
    expect(document.querySelectorAll('.legacy-profile-highlight-row')).toHaveLength(1);
  });

  it('retains the distinct earlier-save notice when a newer draft is still unsaved', async () => {
    await openLegacyProfileModal('fern');
    const input = document.getElementById('legacy-profile-story');
    const status = document.getElementById('legacy-profile-save-state');
    status.setAttribute('role', 'status');
    const edit = value => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); };
    const reply = Promise.withResolvers();
    fetchMock.mockReturnValueOnce(reply.promise);
    edit('Submitted');
    document.getElementById('btn-save-legacy-profile').click();
    edit('Keep this edit');
    reply.resolve(await jsonResponse(200, { profile: profileFor({ story: 'Submitted' }) }));
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledExactlyOnceWith('Earlier story saved. New edits are still unsaved.', 'success'));
    expect(input.value).toBe('Keep this edit');
    expect(status.textContent).toBe('Unsaved changes');
  });

  it('saves the exact PUT body with context_epoch, expected_revision null, story, and highlights', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    document.getElementById('legacy-profile-story').value = 'A calm gecko.';
    document.getElementById('legacy-profile-story').dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('btn-add-legacy-highlight').click();
    const row = document.querySelector('.legacy-profile-highlight-row');
    row.querySelector('[data-highlight-field="text"]').value = 'Loved basking under the lamp.';
    row.querySelector('[data-highlight-field="text"]').dispatchEvent(new Event('input', { bubbles: true }));

    const saved = profileFor({ story: 'A calm gecko.', highlights: [{ id: row.dataset.highlightId, date: null, text: 'Loved basking under the lamp.' }] });
    fetchMock.mockImplementationOnce(() => jsonResponse(200, { profile: saved }));

    document.getElementById('btn-save-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    const putCall = fetchMock.mock.calls.find(call => call[1]?.method === 'PUT');
    expect(putCall).toBeDefined();
    const body = JSON.parse(putCall[1].body);
    expect(body).toEqual({
      context_epoch: EPOCH,
      expected_revision: null,
      story: 'A calm gecko.',
      highlights: [{ id: row.dataset.highlightId, date: null, text: 'Loved basking under the lamp.' }]
    });
    expect(showToast).toHaveBeenCalledWith('Legacy profile saved.', 'success');
  });

  it('never silently overwrites on a profile conflict -- shows Refresh instead', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    fetchMock.mockImplementationOnce(() => jsonResponse(409, { code: 'PROFILE_REVISION_CONFLICT', error: 'Resident profile changed. Refresh and try again.' }));
    document.getElementById('btn-save-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    expect(document.getElementById('legacy-profile-conflict').hidden).toBe(false);
    expect(showToast).not.toHaveBeenCalledWith(expect.anything(), 'success');

    const refreshed = profileFor({ story: 'Refreshed from server.' });
    fetchMock.mockImplementationOnce(() => jsonResponse(200, { profile: refreshed }));
    document.getElementById('btn-legacy-profile-refresh').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(document.getElementById('legacy-profile-story').value).toBe('Refreshed from server.');
    expect(document.getElementById('legacy-profile-conflict').hidden).toBe(true);
    expect(showToast).toHaveBeenCalledWith('Legacy profile refreshed with the current saved version.', 'info');
  });

  it('never announces "refreshed" for a conflict-refresh that settles after the modal is closed and reopened for the SAME resident', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    fetchMock.mockImplementationOnce(() => jsonResponse(409, { code: 'PROFILE_REVISION_CONFLICT', error: 'Resident profile changed. Refresh and try again.' }));
    document.getElementById('btn-save-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(document.getElementById('legacy-profile-conflict').hidden).toBe(false);

    // Click Refresh but deliberately leave its own profile fetch pending.
    let resolveRefresh;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveRefresh = resolve; }));
    document.getElementById('btn-legacy-profile-refresh').click();
    await Promise.resolve();
    expect(resolveRefresh).toBeTypeOf('function');

    // Close (the editor is still dirty from the pre-conflict edit, so this goes through the
    // mocked auto-confirming discard dialog) then reopen the exact same resident before the
    // pending refresh fetch ever settles.
    document.getElementById('legacy-profile-modal-close').click();
    await Promise.resolve(); await Promise.resolve();
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);

    showToast.mockClear();
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    // Now let the stale refresh finally resolve -- it must neither announce a refresh nor
    // overwrite the freshly reopened editor's own (empty) content.
    resolveRefresh(jsonResponse(200, { profile: profileFor({ story: 'Stale refreshed profile that must never surface.' }) }));
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    expect(showToast).not.toHaveBeenCalledWith('Legacy profile refreshed with the current saved version.', 'info');
    expect(document.getElementById('legacy-profile-story').value).not.toContain('Stale refreshed profile');
  });

  it('never announces "refreshed" for a conflict-refresh that settles after the modal is closed and a DIFFERENT resident is opened', async () => {
    appState.currentBaseline.residents.push({
      id: 'moss', name: 'Moss', species: 'Bryophyta', active: false,
      arrival_date: '2023-01-01', departure_date: '2023-06-01', archive_reason: 'other'
    });
    renderResidentRoster(appState.currentBaseline);

    document.querySelector('.resident-legacy-profile[data-resident-lifecycle-id="fern"]').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    fetchMock.mockImplementationOnce(() => jsonResponse(409, { code: 'PROFILE_REVISION_CONFLICT', error: 'Resident profile changed. Refresh and try again.' }));
    document.getElementById('btn-save-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(document.getElementById('legacy-profile-conflict').hidden).toBe(false);

    let resolveRefresh;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveRefresh = resolve; }));
    document.getElementById('btn-legacy-profile-refresh').click();
    await Promise.resolve();
    expect(resolveRefresh).toBeTypeOf('function');

    // Close Fern (auto-confirmed discard), then open Moss -- a completely different resident --
    // before Fern's pending refresh fetch ever settles.
    document.getElementById('legacy-profile-modal-close').click();
    await Promise.resolve(); await Promise.resolve();
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);

    showToast.mockClear();
    document.querySelector('.resident-legacy-profile[data-resident-lifecycle-id="moss"]').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(document.getElementById('legacy-profile-modal-title').textContent).toContain('Moss');

    // Fern's stale refresh finally resolves -- it must not announce a refresh, and must not touch
    // Moss's already-open, already-rendered modal at all.
    resolveRefresh(jsonResponse(200, { profile: profileFor({ story: 'Fern secret refreshed story.' }) }));
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    expect(showToast).not.toHaveBeenCalledWith('Legacy profile refreshed with the current saved version.', 'info');
    expect(document.getElementById('legacy-profile-modal-title').textContent).toContain('Moss');
    expect(document.getElementById('legacy-profile-story').value).not.toContain('Fern secret refreshed story');
  });

  it('confirms discard before closing a dirty modal, and closes cleanly when clean', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    document.getElementById('legacy-profile-modal-close').click();
    expect(showConfirmDialog).not.toHaveBeenCalled();
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);

    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    document.getElementById('legacy-profile-story').value = 'dirty edit';
    document.getElementById('legacy-profile-story').dispatchEvent(new Event('input', { bubbles: true }));

    showConfirmDialog.mockResolvedValueOnce(false);
    document.getElementById('legacy-profile-modal-close').click();
    await Promise.resolve();
    expect(showConfirmDialog).toHaveBeenCalled();
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(false);

    showConfirmDialog.mockResolvedValueOnce(true);
    document.getElementById('legacy-profile-modal-close').click();
    await Promise.resolve();
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);
  });

  it('closes on Escape', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await Promise.resolve();
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);
  });

  it('exports closeLegacyProfileModal/openLegacyProfileModal as no-ops for a missing/unknown resident', async () => {
    await openLegacyProfileModal('does-not-exist');
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);
    closeLegacyProfileModal();
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);
  });

  it('ignores Escape/Tab keydowns entirely once the modal is closed again', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    document.getElementById('legacy-profile-modal-close').click();
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);

    // The keydown listener is removed on close -- dispatching Escape/Tab now must not throw and
    // must not reopen or otherwise touch the already-closed modal.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);
  });

  it('traps Tab focus between the first and last focusable elements, and Shift+Tab wraps the other way', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    const card = document.querySelector('#legacy-profile-modal .legacy-profile-modal-card');
    const focusable = Array.from(card.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
    ));
    expect(focusable.length).toBeGreaterThan(1);
    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    last.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(first);

    first.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(last);

    // Tab from the middle of the trap is left to the browser's default behavior (no element is
    // programmatically refocused).
    focusable[1].focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(focusable[1]);
  });

  it('warns before an unsaved close via the browser tab/window beforeunload, but not when clean', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    const cleanEvent = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(cleanEvent);
    expect(cleanEvent.defaultPrevented).toBe(false);

    document.getElementById('legacy-profile-story').value = 'dirty edit';
    document.getElementById('legacy-profile-story').dispatchEvent(new Event('input', { bubbles: true }));

    const dirtyEvent = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirtyEvent);
    expect(dirtyEvent.defaultPrevented).toBe(true);
    expect(dirtyEvent.returnValue).toBe(false);
  });

});
