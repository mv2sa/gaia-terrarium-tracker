import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init as initResidents } from '../../public/app/features/residents/index.js';
import { renderResidentRoster, setupResidentRosterControls } from '../../public/app/features/residents/roster.js';
import { closeLegacyProfileModal, openLegacyProfileModal } from '../../public/app/features/residents/legacy-profile.js';
import { bindIdleReturn } from '../../public/app/core/idle-return.js';

const EPOCH = 'a'.repeat(64);
const PROFILE_FORMAT = 'test-resident-profile';

function fixtureHtml() {
  document.body.innerHTML = `
    <form id="baseline-form">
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
    <div id="legacy-profile-modal" hidden>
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

  beforeEach(() => {
    fixtureHtml();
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
      state: {},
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
    stopIdle?.(); stopIdle = null; vi.useRealTimers(); vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });


  it('shows a retryable error state when the legacy profile itself fails to load, and retry recovers it', async () => {
    fetchMock.mockImplementation((url) => {
      if (String(url).includes('/profile')) return jsonResponse(500, { error: 'Profile store is unreachable.' });
      return jsonResponse(200, { media: [] });
    });
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    const status = document.getElementById('legacy-profile-status');
    expect(status.hidden).toBe(false);
    expect(status.textContent).toContain('Profile store is unreachable.');
    expect(status.querySelector('#btn-legacy-profile-retry')).not.toBeNull();

    fetchMock.mockImplementation((url) => {
      if (String(url).includes('/media-catalogue')) return jsonResponse(200, { media: [] });
      if (String(url).includes('/profile')) return jsonResponse(200, { profile: profileFor({ story: 'Recovered.' }) });
      return jsonResponse(404, { error: 'unexpected' });
    });
    document.getElementById('btn-legacy-profile-retry').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(document.getElementById('legacy-profile-story').value).toBe('Recovered.');
  });

  it.each(['resident_id', 'terrarium_id', 'revision'])('keeps edits when the save receipt has an invalid %s', async field => {
    await openLegacyProfileModal('fern');
    const story = document.getElementById('legacy-profile-story');
    story.value = 'New draft';
    story.dispatchEvent(new Event('input', { bubbles: true }));
    const profile = { ...profileFor({ story: 'Other text' }), [field]: field === 'revision' ? '' : 'other' };
    fetchMock.mockImplementationOnce(() => jsonResponse(200, { profile }));
    document.getElementById('btn-save-legacy-profile').click();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('Save status unknown. Your draft is kept.', 'error'));
    expect(story.value).toBe('New draft');
    expect(document.getElementById('legacy-profile-save-state').textContent).toBe('Unsaved changes');
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
  });

  it('never sends a save request when the editor fields fail validation', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    document.getElementById('legacy-profile-story').value = 'x'.repeat(12001);
    document.getElementById('legacy-profile-story').dispatchEvent(new Event('input', { bubbles: true }));
    fetchMock.mockClear();

    document.getElementById('btn-save-legacy-profile').click();
    await Promise.resolve();

    expect(fetchMock.mock.calls.some(call => call[1]?.method === 'PUT')).toBe(false);
  });

  it('never sends a save request when a highlight has no text', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    document.getElementById('btn-add-legacy-highlight').click();
    fetchMock.mockClear();

    document.getElementById('btn-save-legacy-profile').click();
    await Promise.resolve();

    expect(fetchMock.mock.calls.some(call => call[1]?.method === 'PUT')).toBe(false);
  });

  it('tracks dirty state honestly when only a highlight date changes', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    document.getElementById('btn-add-legacy-highlight').click();
    const row = document.querySelector('.legacy-profile-highlight-row');
    row.querySelector('[data-highlight-field="text"]').value = 'Shed observed.';
    row.querySelector('[data-highlight-field="text"]').dispatchEvent(new Event('input', { bubbles: true }));

    const saved = profileFor({ highlights: [{ id: row.dataset.highlightId, date: null, text: 'Shed observed.' }] });
    fetchMock.mockImplementationOnce(() => jsonResponse(200, { profile: saved }));
    document.getElementById('btn-save-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(document.getElementById('legacy-profile-save-state').textContent).toContain('Saved');

    // Save regenerates the highlight row's DOM node from the freshly-saved draft -- re-query it
    // rather than reusing the pre-save reference, which is now detached.
    const refreshedRow = document.querySelector('.legacy-profile-highlight-row');
    refreshedRow.querySelector('[data-highlight-field="date"]').value = '2024-03-01';
    refreshedRow.querySelector('[data-highlight-field="date"]').dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.getElementById('legacy-profile-save-state').textContent).toContain('Unsaved');
  });

  it('reports a friendly error (never a silent overwrite) when saving fails with a non-conflict server error', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    fetchMock.mockImplementationOnce(() => jsonResponse(500, { error: 'Profile store is unreachable.' }));
    document.getElementById('btn-save-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    expect(showToast).toHaveBeenCalledWith('Profile store is unreachable.', 'error');
    expect(document.getElementById('legacy-profile-conflict').hidden).toBe(true);
  });

  it('reports a friendly error and restores the button label when saving throws a network error', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    fetchMock.mockImplementationOnce(() => Promise.reject(new Error('Network is unreachable.')));
    document.getElementById('btn-save-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    expect(showToast).toHaveBeenCalledWith('Network is unreachable.', 'error');
    const btn = document.getElementById('btn-save-legacy-profile');
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('Save legacy profile');
  });

  it('reports a friendly error and does not add a highlight when the browser has no secure random source', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    const originalCrypto = globalThis.crypto;
    // eslint-disable-next-line no-global-assign
    delete globalThis.crypto;
    try {
      document.getElementById('btn-add-legacy-highlight').click();
      expect(document.querySelectorAll('.legacy-profile-highlight-row')).toHaveLength(0);
      expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/secure highlight id/), 'error');
    } finally {
      globalThis.crypto = originalCrypto;
    }
  });

  it('setting up the legacy profile controls twice is a no-op the second time', async () => {
    // setupResidentRosterControls() in beforeEach already wired the modal once; calling the
    // module's own setup again directly must not double-bind listeners (dataset.ready guard).
    const { setupLegacyProfileControls } = await import('../../public/app/features/residents/legacy-profile.js');
    expect(() => setupLegacyProfileControls()).not.toThrow();

    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    document.getElementById('btn-add-legacy-highlight').click();
    // A double-bound click listener would add two rows per click.
    expect(document.querySelectorAll('.legacy-profile-highlight-row')).toHaveLength(1);
  });

  it('resolves a shared dependency through ctx.actions when ctx.deps omits it', async () => {
    // Every wired function is resolved through `dep(name) || action(name)` -- re-init with
    // `escapeHtml`/`escapeAttr` only under `actions` (never `deps`) to prove that fallback path
    // genuinely works end to end, not just that `deps` happens to be the only path exercised.
    let actionsEscapeHtml;
    initResidents({
      state: {},
      deps: {
        document,
        window,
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
      actions: {
        escapeHtml: (actionsEscapeHtml = vi.fn(escapeHtml)),
        escapeAttr: escapeHtml
      }
    });
    renderResidentRoster(appState.currentBaseline);

    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    expect(actionsEscapeHtml).toHaveBeenCalled();
    expect(document.getElementById('legacy-profile-lifecycle-summary').textContent).toContain('Rehomed');
  });

  it('ignores an arbitrary keydown that is neither Escape nor Tab', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))).not.toThrow();
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(false);
  });

  it('closes when the backdrop itself (not a child element) is clicked', async () => {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    document.getElementById('legacy-profile-modal').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);
  });

  it('openLegacyProfileModal is a no-op for a valid resident when the modal element itself is missing', async () => {
    document.getElementById('legacy-profile-modal').remove();
    await expect(openLegacyProfileModal('fern')).resolves.toBeUndefined();
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/profile'))).toBe(false);
  });

  it('tolerates a malformed (non-JSON) response body when loading the profile', async () => {
    fetchMock.mockImplementation((url) => {
      if (String(url).includes('/media-catalogue')) return jsonResponse(200, { media: [] });
      if (String(url).includes('/profile')) return Promise.resolve({ ok: false, status: 500, json: () => Promise.reject(new Error('bad json')) });
      return jsonResponse(404, { error: 'unexpected' });
    });
    await openLegacyProfileModal('fern');
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(document.getElementById('legacy-profile-status').textContent).toContain('Failed to load legacy profile.');
  });

  it('never renders a closed resident A\'s stale profile response after opening a different resident B', async () => {
    appState.currentBaseline.residents.push({
      id: 'moss', name: 'Moss', species: 'Bryophyta', active: false,
      arrival_date: '2023-01-01', departure_date: '2023-06-01', archive_reason: 'other'
    });
    renderResidentRoster(appState.currentBaseline);

    let resolveFernProfile;
    fetchMock.mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/api/residents/fern/profile')) return new Promise(resolve => { resolveFernProfile = resolve; });
      if (target.includes('/api/residents/moss/profile')) return jsonResponse(200, { profile: profileFor({ residentId: 'moss', story: 'Moss is calm and slow.' }) });
      if (target.includes('/media-catalogue')) return jsonResponse(200, { media: [] });
      return jsonResponse(404, { error: 'unexpected fetch' });
    });

    // Open A (Fern) -- its profile fetch is deliberately left pending.
    document.querySelector('.resident-legacy-profile[data-resident-lifecycle-id="fern"]').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(resolveFernProfile).toBeTypeOf('function');

    // Close A, then open B (Moss) before A's fetch ever settles.
    document.getElementById('legacy-profile-modal-close').click();
    document.querySelector('.resident-legacy-profile[data-resident-lifecycle-id="moss"]').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    expect(document.getElementById('legacy-profile-modal-title').textContent).toContain('Moss');
    expect(document.getElementById('legacy-profile-story').value).toBe('Moss is calm and slow.');

    // Now let A's late response resolve -- it must not overwrite B's already-rendered profile,
    // steal its "Saved."/loading status text, or touch B's dirty/save state.
    resolveFernProfile(jsonResponse(200, { profile: profileFor({ residentId: 'fern', story: 'Fern secret story that must never leak.' }) }));
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    expect(document.getElementById('legacy-profile-modal-title').textContent).toContain('Moss');
    expect(document.getElementById('legacy-profile-story').value).toBe('Moss is calm and slow.');
    expect(document.getElementById('legacy-profile-story').value).not.toContain('Fern secret story');
    expect(document.getElementById('legacy-profile-status').hidden).toBe(true);
  });

  it('never renders a stale response from a prior open of the *same* resident after it is reopened', async () => {
    let resolveFirstOpen;
    fetchMock.mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/api/residents/fern/profile')) {
        if (!resolveFirstOpen) return new Promise(resolve => { resolveFirstOpen = resolve; });
        return jsonResponse(200, { profile: profileFor({ story: 'Second open, fresh from the server.' }) });
      }
      if (target.includes('/media-catalogue')) return jsonResponse(200, { media: [] });
      return jsonResponse(404, { error: 'unexpected fetch' });
    });

    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(resolveFirstOpen).toBeTypeOf('function');

    // Close and reopen the exact same resident before the first open's fetch ever settles.
    document.getElementById('legacy-profile-modal-close').click();
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    expect(document.getElementById('legacy-profile-story').value).toBe('Second open, fresh from the server.');

    // The first open's response finally resolves -- it must not stomp the second open's content.
    resolveFirstOpen(jsonResponse(200, { profile: profileFor({ story: 'First open, now stale.' }) }));
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    expect(document.getElementById('legacy-profile-story').value).toBe('Second open, fresh from the server.');
  });

  it('never lets a closed resident A\'s stale in-flight Save PUT re-enable/relabel resident B\'s Save button', async () => {
    appState.currentBaseline.residents.push({
      id: 'moss', name: 'Moss', species: 'Bryophyta', active: false,
      arrival_date: '2023-01-01', departure_date: '2023-06-01', archive_reason: 'other'
    });
    renderResidentRoster(appState.currentBaseline);

    let resolveFernPut;
    fetchMock.mockImplementation((url, options) => {
      const target = String(url);
      if (options?.method === 'PUT' && target.includes('/api/residents/fern/profile')) {
        return new Promise(resolve => { resolveFernPut = resolve; });
      }
      if (target.includes('/api/residents/fern/profile')) return jsonResponse(200, { profile: null });
      if (target.includes('/api/residents/moss/profile')) return jsonResponse(200, { profile: null });
      if (target.includes('/media-catalogue')) return jsonResponse(200, { media: [] });
      return jsonResponse(404, { error: 'unexpected fetch' });
    });

    // Open Fern (A), make a dirty edit, click Save -- and deliberately leave its PUT pending.
    document.querySelector('.resident-legacy-profile[data-resident-lifecycle-id="fern"]').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    document.getElementById('legacy-profile-story').value = 'Fern edit in flight.';
    document.getElementById('legacy-profile-story').dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('btn-save-legacy-profile').click();
    await Promise.resolve();
    expect(resolveFernPut).toBeTypeOf('function');
    expect(document.getElementById('btn-save-legacy-profile').disabled).toBe(true);
    expect(document.getElementById('btn-save-legacy-profile').textContent).toBe('Saving…');

    // Close Fern (its PUT is still pending). The editor is still dirty (the pending save has not
    // cleared it), so closing goes through the discard-confirmation dialog (mocked to
    // auto-confirm, which blocks further interaction with the roster until it settles in the real
    // app) -- await that settling before opening Moss (B).
    document.getElementById('legacy-profile-modal-close').click();
    await Promise.resolve(); await Promise.resolve();
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);
    document.querySelector('.resident-legacy-profile[data-resident-lifecycle-id="moss"]').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    // Moss's own Save button starts out enabled/normal -- opening it never inherits Fern's
    // in-flight "Saving…" state left over on the shared DOM node.
    expect(document.getElementById('legacy-profile-modal-title').textContent).toContain('Moss');
    expect(document.getElementById('btn-save-legacy-profile').disabled).toBe(false);
    expect(document.getElementById('btn-save-legacy-profile').textContent).toBe('Save legacy profile');

    // Now let Fern's PUT finally resolve (success) -- it must not touch Moss's now-open modal at
    // all: no re-enabling/relabeling its Save button beyond what Moss's own open already set, no
    // "Saved." status text, and no success toast for a save Moss never made.
    showToast.mockClear();
    resolveFernPut(jsonResponse(200, { profile: profileFor({ story: 'Fern edit in flight.' }) }));
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    expect(document.getElementById('legacy-profile-modal-title').textContent).toContain('Moss');
    expect(document.getElementById('btn-save-legacy-profile').disabled).toBe(false);
    expect(document.getElementById('btn-save-legacy-profile').textContent).toBe('Save legacy profile');
    expect(document.getElementById('legacy-profile-save-state').textContent).not.toContain('Saved.');
    expect(showToast).not.toHaveBeenCalledWith('Legacy profile saved.', 'success');
  });

  it('never lets a stale in-flight Save PUT from a prior open of the *same* resident re-enable/relabel the reopened modal\'s Save button', async () => {
    let resolveFirstPut;
    let putCallCount = 0;
    fetchMock.mockImplementation((url, options) => {
      const target = String(url);
      if (options?.method === 'PUT' && target.includes('/api/residents/fern/profile')) {
        putCallCount += 1;
        if (putCallCount === 1) return new Promise(resolve => { resolveFirstPut = resolve; });
        return jsonResponse(200, { profile: profileFor({ story: 'Second save, fresh.' }) });
      }
      if (target.includes('/api/residents/fern/profile')) return jsonResponse(200, { profile: null });
      if (target.includes('/media-catalogue')) return jsonResponse(200, { media: [] });
      return jsonResponse(404, { error: 'unexpected fetch' });
    });

    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    document.getElementById('legacy-profile-story').value = 'First open edit.';
    document.getElementById('legacy-profile-story').dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('btn-save-legacy-profile').click();
    await Promise.resolve();
    expect(resolveFirstPut).toBeTypeOf('function');

    // Close and reopen the exact same resident before the first Save's PUT ever settles. The
    // editor is still dirty (the pending save has not cleared it), so closing goes through the
    // discard-confirmation dialog (mocked to auto-confirm) -- await that settling before
    // reopening, exactly like the existing "confirms discard before closing a dirty modal" test.
    document.getElementById('legacy-profile-modal-close').click();
    await Promise.resolve(); await Promise.resolve();
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    // Reopening resets the Save button to its normal baseline -- it is never left stuck mid-save.
    expect(document.getElementById('btn-save-legacy-profile').disabled).toBe(false);
    expect(document.getElementById('btn-save-legacy-profile').textContent).toBe('Save legacy profile');
    expect(document.getElementById('legacy-profile-story').value).toBe('');

    // The stale first PUT finally resolves -- it must not overwrite the freshly reopened editor,
    // flip its dirty state, or claim a save the keeper never made in this new session.
    showToast.mockClear();
    resolveFirstPut(jsonResponse(200, { profile: profileFor({ story: 'First save, now stale.' }) }));
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    expect(document.getElementById('legacy-profile-story').value).toBe('');
    expect(document.getElementById('btn-save-legacy-profile').disabled).toBe(false);
    expect(document.getElementById('btn-save-legacy-profile').textContent).toBe('Save legacy profile');
    expect(showToast).not.toHaveBeenCalledWith('Legacy profile saved.', 'success');
  });
});
