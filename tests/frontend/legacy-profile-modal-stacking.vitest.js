import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init as initResidents } from '../../public/app/features/residents/index.js';
import { renderResidentRoster, setupResidentRosterControls } from '../../public/app/features/residents/roster.js';
import * as uiPrimitives from '../../public/app/core/ui-primitives.js';
import { closeModal, openModal } from '../../public/components.js';

// Evergreen EV-02 modal stacking: the shared photo lightbox opens *above* #legacy-profile-modal.
// These focused tests pin the two seams that make that correct -- the profile modal's own
// document-capture keydown handler standing down while a higher overlay is open, and the shared
// closeModal()/body-lock bookkeeping not clearing state out from under the still-open profile
// modal. The full Escape/back-button wiring is exercised by the integrated browser gate.

const EPOCH = 'a'.repeat(64);

const CATALOGUE = [
  {
    media_id: 'resident-reference:profile',
    slot: 'profile',
    original_url: '/api/media/profile-1/original?terrarium=gaia',
    thumbnail_url: '/api/media/profile-1/thumbnail?terrarium=gaia'
  }
];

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
    <div class="lightbox-modal" id="lightbox" role="dialog" aria-modal="true" aria-label="Photo viewer" hidden>
      <button type="button" class="close-lightbox btn-close" id="close-lightbox" aria-label="Close image viewer">×</button>
      <div class="lightbox-image-shell" id="lightbox-image-shell">
        <img class="lightbox-content" id="lightbox-img" src="#" alt="Selected original photo">
      </div>
      <div class="lightbox-caption" id="lightbox-caption"></div>
      <div class="lightbox-recovery">
        <p id="lightbox-media-status" role="alert" hidden></p>
        <button type="button" id="lightbox-refresh-source" class="btn secondary" hidden>Refresh source view</button>
      </div>
    </div>
    <div id="toast-container"></div>
    <div id="legacy-profile-modal" class="legacy-profile-modal" hidden>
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

describe('Legacy profile modal stacking above the shared lightbox (Evergreen EV-02)', () => {
  let state;
  let fetchMock;

  beforeEach(() => {
    fixtureHtml();
    // jsdom does not implement window.scrollTo, which the real unlockBodyScroll() calls when the
    // last lock is released. Stub it so the production lock/unlock path runs without console noise.
    window.scrollTo = vi.fn();
    document.body.className = '';
    document.body.style.position = '';
    document.body.style.top = '';
    document.body.style.width = '';
    document.body.style.overflow = '';

    state = {
      selectedDate: '2024-01-01',
      evidenceEpoch: 0,
      isInternalLightboxClose: false,
      modalLocks: new Set(),
      lockedBodyScrollY: 0,
      lightboxSourceContext: null
    };

    uiPrimitives.init({
      state,
      deps: {
        document,
        openModal,
        closeModal,
        lockBodyScroll: uiPrimitives.lockBodyScroll,
        unlockBodyScroll: uiPrimitives.unlockBodyScroll,
        getActiveTabId: () => 'tab-settings'
      },
      actions: {}
    });

    appState.activeTerrarium = 'gaia';
    appState.demoModeActive = false;
    appState.currentBaseline = {
      context_epoch: EPOCH,
      primary_resident_id: null,
      residents: [{
        id: 'fern', name: 'Fern', species: 'Phelsuma grandis', active: false,
        arrival_date: '2024-01-01', departure_date: '2025-06-01', archive_reason: 'rehomed'
      }]
    };

    fetchMock = vi.fn((url) => {
      if (String(url).includes('/media-catalogue')) return jsonResponse(200, { media: CATALOGUE });
      if (String(url).includes('/profile')) return jsonResponse(200, { profile: null });
      return jsonResponse(404, { error: 'unexpected fetch' });
    });
    vi.stubGlobal('fetch', fetchMock);

    initResidents({
      state,
      deps: {
        document,
        window,
        escapeHtml,
        escapeAttr: escapeHtml,
        showToast: vi.fn(),
        showConfirmDialog: vi.fn().mockResolvedValue(true),
        apiPathForTerrarium: (path, terrarium) => `${path}?terrarium=${terrarium || appState.activeTerrarium}`,
        lockBodyScroll: uiPrimitives.lockBodyScroll,
        unlockBodyScroll: uiPrimitives.unlockBodyScroll,
        openModal,
        closeModal,
        scheduleCareReconciliationRefresh: vi.fn(),
        updateCareSheetLabels: vi.fn(),
        getActiveTerrarium: () => ({ has_camera: true }),
        getTerrariumName: () => 'Gaia'
      },
      actions: {
        openImageLightbox: uiPrimitives.openImageLightbox,
        getActiveTabId: () => 'tab-settings'
      }
    });
    renderResidentRoster(appState.currentBaseline);
    setupResidentRosterControls();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function openProfileModal() {
    document.querySelector('.resident-legacy-profile').click();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  }

  function openLightboxFromImage() {
    const imageButton = document.querySelector('.legacy-profile-media-item [data-evidence-original]');
    expect(imageButton).not.toBeNull();
    imageButton.focus();
    imageButton.click();
    return imageButton;
  }

  it('wraps focus at the visible edge as the archive link becomes available', async () => {
    await openProfileModal();
    const first = document.getElementById('legacy-profile-modal-close');
    const download = document.getElementById('legacy-profile-export-download');
    const tab = shiftKey => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Tab', bubbles: true, cancelable: true, shiftKey
    }));
    const section = download.closest('.legacy-profile-export-section');
    section.hidden = true;
    first.focus();
    tab(true);
    expect(document.activeElement.matches('[data-evidence-original]')).toBe(true);
    section.hidden = false;
    const create = document.getElementById('btn-create-protected-export');
    create.disabled = create.hidden = false;
    for (const hidden of [true, false]) {
      download.hidden = hidden;
      first.focus();
      tab(true);
      expect(document.activeElement.id).toBe(hidden ? 'btn-create-protected-export' : download.id);
      tab(false);
      expect(document.activeElement).toBe(first);
    }
    section.setAttribute('inert', '');
    tab(true);
    expect(document.activeElement.matches('[data-evidence-original]')).toBe(true);
  });

  it('does not clear body modal-open while #legacy-profile-modal is still visible', () => {
    openModal('legacy-profile-modal');
    openModal('lightbox');
    expect(document.body.classList.contains('modal-open')).toBe(true);

    closeModal('lightbox');
    // The profile modal is still open, so the shared marker and scroll lock must survive.
    expect(document.body.classList.contains('modal-open')).toBe(true);

    closeModal('legacy-profile-modal');
    expect(document.body.classList.contains('modal-open')).toBe(false);
  });

  it('closes only the lightbox and keeps the body locked and the profile modal open, restoring focus to the image button', async () => {
    await openProfileModal();
    const imageButton = openLightboxFromImage();

    expect(document.getElementById('lightbox').hidden).toBe(false);
    expect(document.body.classList.contains('modal-open')).toBe(true);
    expect(document.body.style.position).toBe('fixed');
    expect(document.activeElement).toBe(document.getElementById('close-lightbox'));

    uiPrimitives.closeImageLightbox();

    expect(document.getElementById('lightbox').hidden).toBe(true);
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(false);
    // Profile modal is still open, so body-scroll stays locked.
    expect(document.body.classList.contains('modal-open')).toBe(true);
    expect(document.body.style.position).toBe('fixed');
    // Focus returns to the image button that opened the lightbox.
    expect(document.activeElement).toBe(imageButton);
  });

  it('stands down while the lightbox is open so Escape cannot close the profile modal underneath', async () => {
    await openProfileModal();
    openLightboxFromImage();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    // The profile modal's capture handler stood down; the lightbox is the only surface Escape
    // may close, and this focused test does not wire the app-level Escape listener.
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(false);
    expect(document.getElementById('lightbox').hidden).toBe(false);

    uiPrimitives.closeImageLightbox();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(document.getElementById('legacy-profile-modal').hidden).toBe(true);
  });

  it('does not steal Tab focus into the profile modal while the lightbox is open', async () => {
    await openProfileModal();
    openLightboxFromImage();

    const closeBtn = document.getElementById('close-lightbox');
    closeBtn.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    // No profile-modal trap ran, so the lightbox's own focus position is untouched.
    expect(document.activeElement).toBe(closeBtn);
  });
});
