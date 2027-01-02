import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init as initResidents } from '../../public/app/features/residents/index.js';
import { renderResidentRoster, setupResidentRosterControls } from '../../public/app/features/residents/roster.js';
import { loadLegacyProfileMedia } from '../../public/app/features/residents/legacy-profile-media-export.js';

const EPOCH = 'a'.repeat(64);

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

function jsonResponse(status, body, headers = {}) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    headers: { get: name => headers[name.toLowerCase()] || null },
    blob: () => Promise.resolve(new Blob(['zip-bytes']))
  });
}

const CATALOGUE = [
  {
    media_id: 'resident-reference:profile',
    slot: 'profile',
    original_url: '/api/media/profile-1/original?terrarium=gaia',
    thumbnail_url: '/api/media/profile-1/thumbnail?terrarium=gaia'
  },
  {
    media_id: 'resident-reference:head',
    slot: 'head',
    original_url: '/api/media/head-1/original?terrarium=gaia',
    thumbnail_url: '/api/media/head-1/thumbnail?terrarium=gaia'
  }
];

describe('Legacy profile media catalogue and protected export (Evergreen EV-02 Phase 3)', () => {
  let showToast;
  let showConfirmDialog;
  let openImageLightbox;
  let fetchMock;

  beforeEach(() => {
    fixtureHtml();
    showToast = vi.fn();
    showConfirmDialog = vi.fn().mockResolvedValue(true);
    openImageLightbox = vi.fn();
    appState.activeTerrarium = 'gaia';
    appState.demoModeActive = false;
    appState.experimentalFeatures = { features: { blue_whale: true } };
    appState.auth = { role: 'owner' };
    appState.currentBaseline = {
      context_epoch: EPOCH,
      primary_resident_id: null,
      residents: [{ id: 'fern', name: 'Fern', species: 'Phelsuma grandis', active: false, arrival_date: '2024-01-01', departure_date: '2025-06-01', archive_reason: 'rehomed' }]
    };
    fetchMock = vi.fn((url) => {
      const target = String(url);
      if (target.includes('/media-catalogue')) return jsonResponse(200, { media: CATALOGUE });
      if (target.endsWith('/profile') || target.includes('/profile?')) return jsonResponse(200, { profile: null });
      return jsonResponse(404, { error: 'unexpected fetch' });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn() });
    initResidents({
      state: appState,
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
      actions: { openImageLightbox }
    });
    renderResidentRoster(appState.currentBaseline);
    setupResidentRosterControls();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function openModal() {
    document.querySelector('.resident-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  }

  // Every fetch/json/blob hop is its own microtask tick; flush generously so the whole
  // upload -> preview/poll -> download chain settles before assertions run.
  async function flush(times = 20) {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
  }

  it('is a no-op before any legacy profile modal has ever opened (no terrarium/resident context yet)', async () => {
    await loadLegacyProfileMedia();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows an explicit empty state when the resident has no reference images on file', async () => {
    fetchMock.mockImplementation((url) => {
      if (String(url).includes('/media-catalogue')) return jsonResponse(200, { media: [] });
      return jsonResponse(200, { profile: null });
    });
    await openModal();
    const emptyText = document.getElementById('legacy-profile-media-list').textContent;
    expect(emptyText).toContain('No reference images are on file');
    expect(emptyText).not.toContain('identity-reference');
    expect(document.querySelectorAll('.legacy-profile-media-item')).toHaveLength(0);
  });

  it('renders only server-issued slots as native, unchecked checkboxes -- never preselected, never a path', async () => {
    await openModal();
    const items = Array.from(document.querySelectorAll('.legacy-profile-media-item'));
    expect(items).toHaveLength(2);
    const checkboxes = Array.from(document.querySelectorAll('[data-media-id]'));
    expect(checkboxes.every(box => box.type === 'checkbox' && box.checked === false)).toBe(true);
    expect(document.getElementById('legacy-profile-media-list').textContent).not.toMatch(/\/home\/|\/notes\//);
    expect(document.getElementById('legacy-profile-media-list').innerHTML).not.toContain('display_url');
  });

  it('renders each thumbnail from thumbnail_url and keeps the full-resolution original_url for the shared lightbox', async () => {
    await openModal();
    const item = document.querySelector('.legacy-profile-media-item');
    const image = item.querySelector('img');
    const button = item.querySelector('[data-evidence-original]');
    expect(image.getAttribute('src')).toBe('/api/media/profile-1/thumbnail?terrarium=gaia');
    expect(image.getAttribute('src')).not.toContain('/original');
    expect(button).not.toBeNull();
    expect(button.dataset.evidenceOriginal).toBe('/api/media/profile-1/original?terrarium=gaia');
    expect(button.getAttribute('aria-label')).toContain('Fern Profile identity reference photo');
  });

  it('keeps the image button and the export checkbox independent -- activating one never triggers the other', async () => {
    await openModal();
    const imageButton = document.querySelector('.legacy-profile-media-item [data-evidence-original]');
    const checkbox = document.querySelector('[data-media-id="resident-reference:profile"]');
    expect(imageButton.contains(checkbox)).toBe(false);
    expect(checkbox.closest('[data-evidence-original]')).toBeNull();

    // Activating the image opens the original and must never toggle export selection.
    imageButton.click();
    expect(openImageLightbox).toHaveBeenCalledWith('/api/media/profile-1/original?terrarium=gaia', 'Profile');
    expect(checkbox.checked).toBe(false);

    // Checking the box selects media and must never open the original.
    openImageLightbox.mockClear();
    checkbox.click();
    expect(checkbox.checked).toBe(true);
    expect(openImageLightbox).not.toHaveBeenCalled();
  });

  it('shows the explicit preview-unavailable state on a failed thumbnail while preserving the original action', async () => {
    fetchMock.mockImplementation((url) => {
      if (String(url).includes('/media-catalogue')) {
        return jsonResponse(200, {
          media: [{
            media_id: 'resident-reference:profile',
            slot: 'profile',
            original_url: '/api/media/broken/original?terrarium=gaia',
            thumbnail_url: '/api/media/broken/thumbnail?terrarium=gaia'
          }]
        });
      }
      return jsonResponse(200, { profile: null });
    });
    await openModal();
    const image = document.querySelector('.legacy-profile-media-item img');
    const message = document.querySelector('.legacy-profile-media-item .evidence-thumbnail-error');
    expect(message.hidden).toBe(true);

    image.dispatchEvent(new Event('error'));

    expect(image.hidden).toBe(true);
    expect(message.hidden).toBe(false);
    expect(message.textContent).toContain('Preview unavailable');
    // The full-resolution original is never substituted as a fallback image, and the
    // original-opening action remains available on the same button.
    expect(image.getAttribute('src')).toBe('/api/media/broken/thumbnail?terrarium=gaia');
    const button = document.querySelector('.legacy-profile-media-item [data-evidence-original]');
    expect(button.dataset.evidenceOriginal).toBe('/api/media/broken/original?terrarium=gaia');
  });

  it('binds the shared evidence listener once per session and never responds from a stale closed modal', async () => {
    await openModal();
    document.querySelector('.legacy-profile-media-item [data-evidence-original]').click();
    expect(openImageLightbox).toHaveBeenCalledTimes(1);

    // A re-render (as the retry path triggers) must not stack a second delegated listener.
    await loadLegacyProfileMedia();
    await flush();
    document.querySelector('.legacy-profile-media-item [data-evidence-original]').click();
    expect(openImageLightbox).toHaveBeenCalledTimes(2);

    // Closing clears the private catalogue. Even a stale render in the closed
    // modal must not restore the delegated listener for the previous session.
    const list = document.getElementById('legacy-profile-media-list');
    const stale = list.querySelector('.legacy-profile-media-item');
    document.getElementById('legacy-profile-modal-close').click();
    expect(list.childElementCount).toBe(0);
    list.append(stale);
    stale.querySelector('[data-evidence-original]').click();
    expect(openImageLightbox).toHaveBeenCalledTimes(2);
    stale.remove();

    // Reopening restores the same single, live binding.
    document.querySelector('.resident-legacy-profile').click();
    await flush();
    document.querySelector('.legacy-profile-media-item [data-evidence-original]').click();
    expect(openImageLightbox).toHaveBeenCalledTimes(3);
  });

  it('requires the disclosure acknowledgement before Create protected export can proceed', async () => {
    await openModal();
    showConfirmDialog.mockResolvedValueOnce(false);
    document.getElementById('btn-create-protected-export').click();
    await Promise.resolve();
    expect(showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      acknowledge: expect.objectContaining({ label: expect.stringMatching(/private/i) }),
      scrollable: true
    }));
    // Cancelled disclosure -> no export request was ever sent.
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('protected-resident-profile'))).toBe(false);
  });

  it('sends the exact protected export request body with only checked media, polls, and reveals a real download link once ready -- without auto-downloading', async () => {
    await openModal();
    document.querySelector('[data-media-id="resident-reference:head"]').click();

    fetchMock.mockImplementationOnce(() => jsonResponse(202, { job_id: 'job-1', status: 'queued', phase: 'queued' }));
    fetchMock.mockImplementationOnce(() => jsonResponse(200, { job_id: 'job-1', status: 'ready', phase: 'ready', omissions: [] }));

    document.getElementById('btn-create-protected-export').click();
    await flush();

    const exportCall = fetchMock.mock.calls.find(call => String(call[0]).includes('protected-resident-profile'));
    expect(exportCall).toBeDefined();
    const body = JSON.parse(exportCall[1].body);
    expect(body).toEqual({
      terrarium_id: 'gaia',
      resident_id: 'fern',
      expected_revision: null,
      media_ids: ['resident-reference:head'],
      sensitive_media_acknowledged: true
    });

    // Ready reveals the link and says "ready" -- it never fetches the archive itself and never
    // claims a download has started before the keeper has clicked anything.
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/download'))).toBe(false);
    expect(showToast).toHaveBeenCalledWith('Protected archive ready.', 'success');
    expect(showToast).not.toHaveBeenCalledWith(expect.stringContaining('Download started'), 'success');
    const link = document.getElementById('legacy-profile-export-download');
    expect(link.hidden).toBe(false);
    expect(link.href).toContain('/api/backup/export/jobs/job-1/download');
    expect(link.download).toBe('terrarium-tracker-protected-Fern.zip');
    expect(document.getElementById('legacy-profile-export-status').textContent).toContain('Protected archive ready.');
    expect(document.getElementById('legacy-profile-export-status').textContent).not.toContain('Download started');

    // Only the keeper's own click on the real link marks the download as started. jsdom has no
    // real navigation implementation, so swallow its default action here -- this test is only
    // exercising the module's own click handler, not an actual file transfer.
    link.addEventListener('click', event => event.preventDefault(), { once: true });
    link.click();
    expect(showToast).toHaveBeenCalledWith('Download started.', 'success');
    expect(document.getElementById('legacy-profile-export-status').textContent).toContain('Download started.');
  });

  it('preserves selections and reports a friendly error on export failure, and resets the button for a retry', async () => {
    await openModal();
    document.querySelector('[data-media-id="resident-reference:profile"]').click();

    fetchMock.mockImplementationOnce(() => jsonResponse(202, { job_id: 'job-2', status: 'queued', phase: 'queued' }));
    fetchMock.mockImplementationOnce(() => jsonResponse(200, { job_id: 'job-2', status: 'failed', phase: 'failed', error: { message: 'Backup export failed because the disk is full.' } }));

    document.getElementById('btn-create-protected-export').click();
    await flush();

    expect(showToast).toHaveBeenCalledWith('Backup export failed because the disk is full.', 'error');
    const btn = document.getElementById('btn-create-protected-export');
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('Create protected export');
    // The checkbox selection survives the failure so a retry does not require re-selecting media.
    expect(document.querySelector('[data-media-id="resident-reference:profile"]').checked).toBe(true);
  });

  it.each(['catalogue', 'create', 'poll'])('retires photo history when access to the current %s request is denied', async phase => {
    const epoch = appState.photoAccessEpoch || 0;
    if (phase === 'catalogue') {
      fetchMock.mockImplementation(url => String(url).includes('/media-catalogue') ? jsonResponse(403, {}) : jsonResponse(200, { profile: null }));
    }
    await openModal();
    if (phase !== 'catalogue') {
      if (phase === 'poll') fetchMock.mockImplementationOnce(() => jsonResponse(202, { job_id: 'job-9' }));
      fetchMock.mockImplementationOnce(() => jsonResponse(401, {}));
      document.getElementById('btn-create-protected-export').click();
    }
    await flush();
    expect(appState.photoAccessEpoch).toBe(epoch + 1);
    expect(document.getElementById('legacy-profile-export-download').hidden).toBe(true);
  });

  it('shows a retryable error state when the media catalogue fails to load', async () => {
    fetchMock.mockImplementation((url) => {
      if (String(url).includes('/media-catalogue')) return jsonResponse(500, { error: 'boom' });
      return jsonResponse(200, { profile: null });
    });
    await openModal();
    const errorText = document.getElementById('legacy-profile-media-list').textContent;
    expect(errorText).toContain('Could not load reference images.');
    expect(errorText).not.toContain('identity-reference');
    expect(errorText).toContain('Retry');
    fetchMock.mockImplementation((url) => {
      if (String(url).includes('/media-catalogue')) return jsonResponse(200, { media: CATALOGUE });
      return jsonResponse(200, { profile: null });
    });
    document.getElementById('btn-legacy-media-retry').click();
    await flush();
    expect(document.querySelectorAll('.legacy-profile-media-item')).toHaveLength(2);
  });

  it('reports a friendly error when starting the protected export job itself fails', async () => {
    await openModal();
    fetchMock.mockImplementationOnce(() => jsonResponse(500, { error: 'Export queue is full.' }));

    document.getElementById('btn-create-protected-export').click();
    await flush();

    expect(showToast).toHaveBeenCalledWith('Export queue is full.', 'error');
    expect(document.getElementById('legacy-profile-export-download').hidden).toBe(true);
  });

  it('reports a friendly error when checking export progress itself fails', async () => {
    await openModal();
    fetchMock.mockImplementationOnce(() => jsonResponse(202, { job_id: 'job-9', status: 'queued', phase: 'queued' }));
    fetchMock.mockImplementationOnce(() => jsonResponse(500, { error: 'Job status lookup failed.' }));

    document.getElementById('btn-create-protected-export').click();
    await flush();

    expect(showToast).toHaveBeenCalledWith('Job status lookup failed.', 'error');
  });

  it('polls through a running phase, showing live progress, before the job becomes ready', async () => {
    vi.useFakeTimers();
    try {
      await openModal();
      fetchMock.mockImplementationOnce(() => jsonResponse(202, { job_id: 'job-run', status: 'queued', phase: 'queued' }));
      fetchMock.mockImplementationOnce(() => jsonResponse(200, {
        job_id: 'job-run', status: 'running', phase: 'archiving',
        counts: { files_processed: 1, files_total: 3 }, bytes: { processed: 10, total: 30, archive: 0 }
      }));
      fetchMock.mockImplementationOnce(() => jsonResponse(200, { job_id: 'job-run', status: 'ready', phase: 'ready', omissions: [] }));

      document.getElementById('btn-create-protected-export').click();
      await flush();
      expect(document.getElementById('legacy-profile-export-status').textContent).toContain('Files: 1 / 3');

      await vi.advanceTimersByTimeAsync(700);
      await flush();

      expect(document.getElementById('legacy-profile-export-download').hidden).toBe(false);
      expect(showToast).toHaveBeenCalledWith('Protected archive ready.', 'success');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a click on the download link before the export is genuinely ready', async () => {
    await openModal();
    const link = document.getElementById('legacy-profile-export-download');
    link.hidden = false; // simulate a stale/forged DOM state -- production never reveals it early
    link.addEventListener('click', event => event.preventDefault(), { once: true });
    link.click();
    expect(showToast).not.toHaveBeenCalledWith('Download started.', 'success');
  });

  it('ignores an unrelated change event inside the media list', async () => {
    await openModal();
    document.getElementById('legacy-profile-media-list').dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.querySelector('[data-media-id="resident-reference:profile"]').checked).toBe(false);
  });

  it('never renders a closed resident A\'s stale media-catalogue response after opening a different resident B', async () => {
    appState.currentBaseline.residents.push({
      id: 'moss', name: 'Moss', species: 'Bryophyta', active: false,
      arrival_date: '2023-01-01', departure_date: '2023-06-01', archive_reason: 'other'
    });
    renderResidentRoster(appState.currentBaseline);

    let resolveFernCatalogue;
    fetchMock.mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/api/residents/fern/media-catalogue')) return new Promise(resolve => { resolveFernCatalogue = resolve; });
      if (target.includes('/api/residents/moss/media-catalogue')) return jsonResponse(200, { media: [] });
      if (target.includes('/profile')) return jsonResponse(200, { profile: null });
      return jsonResponse(404, { error: 'unexpected fetch' });
    });

    document.querySelector('.resident-legacy-profile[data-resident-lifecycle-id="fern"]').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(resolveFernCatalogue).toBeTypeOf('function');
    expect(document.getElementById('legacy-profile-media-list').textContent).toContain('Loading reference images…');

    document.getElementById('legacy-profile-modal-close').click();
    document.querySelector('.resident-legacy-profile[data-resident-lifecycle-id="moss"]').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    // Moss has no media on file -- its explicit empty state, never Fern's catalogue or a stale
    // "Loading…" leftover from the still-pending Fern request.
    expect(document.getElementById('legacy-profile-media-list').textContent).toContain('No reference images are on file');

    resolveFernCatalogue(jsonResponse(200, { media: CATALOGUE }));
    await flush();

    expect(document.querySelectorAll('.legacy-profile-media-item')).toHaveLength(0);
    expect(document.getElementById('legacy-profile-media-list').textContent).toContain('No reference images are on file');
  });

  it('never lets a closed resident A\'s stale in-flight export create request render into resident B\'s modal', async () => {
    appState.currentBaseline.residents.push({
      id: 'moss', name: 'Moss', species: 'Bryophyta', active: false,
      arrival_date: '2023-01-01', departure_date: '2023-06-01', archive_reason: 'other'
    });
    renderResidentRoster(appState.currentBaseline);

    let resolveFernCreate;
    fetchMock.mockImplementation((url) => {
      const target = String(url);
      if (target.includes('protected-resident-profile')) return new Promise(resolve => { resolveFernCreate = resolve; });
      if (target.includes('/api/residents/fern/media-catalogue')) return jsonResponse(200, { media: CATALOGUE });
      if (target.includes('/api/residents/moss/media-catalogue')) return jsonResponse(200, { media: [] });
      if (target.includes('/profile')) return jsonResponse(200, { profile: null });
      return jsonResponse(404, { error: 'unexpected fetch' });
    });

    document.querySelector('.resident-legacy-profile[data-resident-lifecycle-id="fern"]').click();
    await flush();
    document.querySelector('[data-media-id="resident-reference:head"]').click();
    document.getElementById('btn-create-protected-export').click();
    await flush();
    expect(resolveFernCreate).toBeTypeOf('function');
    expect(document.getElementById('btn-create-protected-export').disabled).toBe(true);
    expect(document.getElementById('btn-create-protected-export').textContent).toBe('Creating export…');

    // Close Fern (no unsaved profile edits, so this closes immediately with no confirm dialog)
    // and open Moss (B) instead, before Fern's pending create request ever resolves.
    document.getElementById('legacy-profile-modal-close').click();
    document.querySelector('.resident-legacy-profile[data-resident-lifecycle-id="moss"]').click();
    await flush();

    // Moss's own export button/status/download-link all start out at their idle baseline --
    // opening it never inherits Fern's in-flight "Creating export…" state left over on the
    // shared DOM nodes.
    expect(document.getElementById('legacy-profile-modal-title').textContent).toContain('Moss');
    expect(document.getElementById('btn-create-protected-export').disabled).toBe(false);
    expect(document.getElementById('btn-create-protected-export').textContent).toBe('Create protected export');
    expect(document.getElementById('legacy-profile-export-status').textContent).toBe('');
    expect(document.getElementById('legacy-profile-export-download').hidden).toBe(true);

    // Fern's create request finally resolves as if the job had actually been created -- it must
    // not touch Moss's now-open modal at all: no button/status/toast/download-link changes for an
    // export Moss never started, and the (ghost) job is never even polled.
    showToast.mockClear();
    resolveFernCreate(jsonResponse(202, { job_id: 'fern-ghost-job', status: 'queued', phase: 'queued' }));
    await flush();

    expect(document.getElementById('legacy-profile-modal-title').textContent).toContain('Moss');
    expect(document.getElementById('btn-create-protected-export').disabled).toBe(false);
    expect(document.getElementById('btn-create-protected-export').textContent).toBe('Create protected export');
    expect(document.getElementById('legacy-profile-export-status').textContent).toBe('');
    expect(document.getElementById('legacy-profile-export-download').hidden).toBe(true);
    expect(showToast).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('fern-ghost-job'))).toBe(false);
  });

  it('never lets a closed resident A\'s stale in-flight export poll tick render into resident B\'s modal', async () => {
    appState.currentBaseline.residents.push({
      id: 'moss', name: 'Moss', species: 'Bryophyta', active: false,
      arrival_date: '2023-01-01', departure_date: '2023-06-01', archive_reason: 'other'
    });
    renderResidentRoster(appState.currentBaseline);

    let resolveFernPoll;
    fetchMock.mockImplementation((url) => {
      const target = String(url);
      if (target.includes('protected-resident-profile')) return jsonResponse(202, { job_id: 'fern-job', status: 'queued', phase: 'queued' });
      if (target.includes('/api/backup/export/jobs/fern-job')) return new Promise(resolve => { resolveFernPoll = resolve; });
      if (target.includes('/api/residents/fern/media-catalogue')) return jsonResponse(200, { media: CATALOGUE });
      if (target.includes('/api/residents/moss/media-catalogue')) return jsonResponse(200, { media: [] });
      if (target.includes('/profile')) return jsonResponse(200, { profile: null });
      return jsonResponse(404, { error: 'unexpected fetch' });
    });

    document.querySelector('.resident-legacy-profile[data-resident-lifecycle-id="fern"]').click();
    await flush();
    document.querySelector('[data-media-id="resident-reference:head"]').click();
    document.getElementById('btn-create-protected-export').click();
    await flush();
    expect(resolveFernPoll).toBeTypeOf('function');

    // Close Fern and open Moss (B) instead, while Fern's export is still mid-poll.
    document.getElementById('legacy-profile-modal-close').click();
    document.querySelector('.resident-legacy-profile[data-resident-lifecycle-id="moss"]').click();
    await flush();
    expect(document.getElementById('legacy-profile-modal-title').textContent).toContain('Moss');

    // Fern's poll tick finally resolves as "ready" -- it must not reveal a download link, show a
    // ready toast, or write any progress/summary text into Moss's now-open modal.
    showToast.mockClear();
    resolveFernPoll(jsonResponse(200, { job_id: 'fern-job', status: 'ready', phase: 'ready', omissions: [] }));
    await flush();

    expect(document.getElementById('legacy-profile-modal-title').textContent).toContain('Moss');
    expect(document.getElementById('legacy-profile-export-download').hidden).toBe(true);
    expect(document.getElementById('legacy-profile-export-status').textContent).toBe('');
    expect(showToast).not.toHaveBeenCalledWith('Protected archive ready.', 'success');
  });

  it('never lets a stale in-flight export create request from a prior open of the *same* resident render into the reopened modal', async () => {
    let resolveFirstCreate;
    let createCallCount = 0;
    fetchMock.mockImplementation((url) => {
      const target = String(url);
      if (target.includes('protected-resident-profile')) {
        createCallCount += 1;
        if (createCallCount === 1) return new Promise(resolve => { resolveFirstCreate = resolve; });
        return jsonResponse(202, { job_id: 'second-open-job', status: 'queued', phase: 'queued' });
      }
      if (target.includes('/api/backup/export/jobs/second-open-job')) return jsonResponse(200, { job_id: 'second-open-job', status: 'ready', phase: 'ready', omissions: [] });
      if (target.includes('/media-catalogue')) return jsonResponse(200, { media: CATALOGUE });
      if (target.includes('/profile')) return jsonResponse(200, { profile: null });
      return jsonResponse(404, { error: 'unexpected fetch' });
    });

    await openModal();
    document.querySelector('[data-media-id="resident-reference:head"]').click();
    document.getElementById('btn-create-protected-export').click();
    await flush();
    expect(resolveFirstCreate).toBeTypeOf('function');

    // Close and reopen the exact same resident before the first export's create request ever
    // settles (no unsaved profile edits here, so this closes immediately with no confirm dialog).
    document.getElementById('legacy-profile-modal-close').click();
    document.querySelector('.resident-legacy-profile').click();
    await flush();

    // Reopening resets the export button/status/download-link to their idle baseline.
    expect(document.getElementById('btn-create-protected-export').disabled).toBe(false);
    expect(document.getElementById('btn-create-protected-export').textContent).toBe('Create protected export');
    expect(document.getElementById('legacy-profile-export-status').textContent).toBe('');

    // The first (stale) create request finally resolves -- it must not reveal a download link,
    // show a ready toast, or write any progress/summary text into the reopened session.
    showToast.mockClear();
    resolveFirstCreate(jsonResponse(202, { job_id: 'first-open-ghost-job', status: 'queued', phase: 'queued' }));
    await flush();

    expect(document.getElementById('btn-create-protected-export').disabled).toBe(false);
    expect(document.getElementById('btn-create-protected-export').textContent).toBe('Create protected export');
    expect(document.getElementById('legacy-profile-export-status').textContent).toBe('');
    expect(document.getElementById('legacy-profile-export-download').hidden).toBe(true);
    expect(showToast).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('first-open-ghost-job'))).toBe(false);
  });

  it('never lets a stale in-flight export poll tick from a prior open of the *same* resident render into the reopened modal', async () => {
    let resolveFirstPoll;
    let pollCallCount = 0;
    fetchMock.mockImplementation((url) => {
      const target = String(url);
      if (target.includes('protected-resident-profile')) return jsonResponse(202, { job_id: 'shared-job', status: 'queued', phase: 'queued' });
      if (target.includes('/api/backup/export/jobs/shared-job')) {
        pollCallCount += 1;
        if (pollCallCount === 1) return new Promise(resolve => { resolveFirstPoll = resolve; });
        return jsonResponse(200, { job_id: 'shared-job', status: 'ready', phase: 'ready', omissions: [] });
      }
      if (target.includes('/media-catalogue')) return jsonResponse(200, { media: CATALOGUE });
      if (target.includes('/profile')) return jsonResponse(200, { profile: null });
      return jsonResponse(404, { error: 'unexpected fetch' });
    });

    await openModal();
    document.querySelector('[data-media-id="resident-reference:head"]').click();
    document.getElementById('btn-create-protected-export').click();
    await flush();
    expect(resolveFirstPoll).toBeTypeOf('function');

    // Close and reopen the exact same resident while the first export's poll tick is still
    // pending (no unsaved profile edits, so this closes immediately with no confirm dialog).
    document.getElementById('legacy-profile-modal-close').click();
    document.querySelector('.resident-legacy-profile').click();
    await flush();

    expect(document.getElementById('btn-create-protected-export').disabled).toBe(false);
    expect(document.getElementById('legacy-profile-export-status').textContent).toBe('');

    // The first (stale) poll tick finally resolves as "ready" -- it must not reveal a download
    // link, show a ready toast, or write any progress/summary text into the reopened session.
    showToast.mockClear();
    resolveFirstPoll(jsonResponse(200, { job_id: 'shared-job', status: 'ready', phase: 'ready', omissions: [] }));
    await flush();

    expect(document.getElementById('btn-create-protected-export').disabled).toBe(false);
    expect(document.getElementById('btn-create-protected-export').textContent).toBe('Create protected export');
    expect(document.getElementById('legacy-profile-export-status').textContent).toBe('');
    expect(document.getElementById('legacy-profile-export-download').hidden).toBe(true);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('blocks opening the protected-export disclosure while the legacy profile editor has unsaved edits', async () => {
    await openModal();
    document.getElementById('legacy-profile-story').value = 'An edit that was never saved.';
    document.getElementById('legacy-profile-story').dispatchEvent(new Event('input', { bubbles: true }));
    expect(document.getElementById('legacy-profile-save-state').textContent).toContain('Unsaved');

    document.getElementById('btn-create-protected-export').click();
    await Promise.resolve();

    // The disclosure dialog (and therefore the whole export request) never opens/starts.
    expect(showConfirmDialog).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('protected-resident-profile'))).toBe(false);
    expect(showToast).toHaveBeenCalledWith('Save your legacy profile before creating a protected export.', 'error');
    expect(document.getElementById('legacy-profile-export-status').textContent).toContain('Save your legacy profile before creating a protected export.');
    expect(document.activeElement).toBe(document.getElementById('btn-save-legacy-profile'));
  });

  it.each(['pending', 'lost', 'changed after disclosure', 'saved after disclosure'])(
    'does not export a profile whose save or disclosure is unsettled: %s', async phase => {
      await openModal();
      const story = document.getElementById('legacy-profile-story');
      const edit = value => {
        story.value = value;
        story.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const button = document.getElementById('btn-create-protected-export');
      const disclosure = Promise.withResolvers(), saved = Promise.withResolvers();
      const opened = phase.endsWith('after disclosure');
      if (opened) {
        showConfirmDialog.mockReturnValueOnce(disclosure.promise);
        button.click();
      }
      edit('Submitted text');
      if (phase !== 'changed after disclosure') {
        fetchMock.mockReturnValueOnce(saved.promise);
        document.getElementById('btn-save-legacy-profile').click();
        if (phase !== 'saved after disclosure') edit('');
        if (phase === 'lost') saved.reject(new Error('Lost reply'));
        if (phase === 'saved after disclosure') saved.resolve(await jsonResponse(200, {
          profile: { terrarium_id: 'gaia', resident_id: 'fern', revision: 'r2', story: 'Submitted text', highlights: [] }
        }));
        await flush();
      }
      if (opened) disclosure.resolve(true);
      else button.click();
      await flush();
      if (phase === 'pending') { saved.reject(new Error('Lost reply')); await flush(); }
      expect(fetchMock.mock.calls.filter(([url]) => url.includes('protected-resident-profile'))).toHaveLength(0);
      expect(showConfirmDialog).toHaveBeenCalledTimes(Number(opened));
    });

  it('allows the protected-export disclosure again once the dirty edit is saved', async () => {
    await openModal();
    document.getElementById('legacy-profile-story').value = 'A saved story.';
    document.getElementById('legacy-profile-story').dispatchEvent(new Event('input', { bubbles: true }));

    fetchMock.mockImplementationOnce(() => jsonResponse(200, {
      profile: {
        format: 'terrarium-tracker-resident-profile', version: 1, terrarium_id: 'gaia', resident_id: 'fern',
        revision: 'r1', story: 'A saved story.', highlights: []
      }
    }));
    document.getElementById('btn-save-legacy-profile').click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(document.getElementById('legacy-profile-save-state').textContent).toContain('Saved');

    document.getElementById('btn-create-protected-export').click();
    await Promise.resolve();
    expect(showConfirmDialog).toHaveBeenCalled();
  });
});
