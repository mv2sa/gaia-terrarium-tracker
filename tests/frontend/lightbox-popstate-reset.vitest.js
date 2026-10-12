import { afterEach, describe, expect, it, vi } from 'vitest';
import { init as initUiPrimitives, setLightboxMedia } from '../../public/app/core/ui-primitives.js';
import { bindShellListeners } from '../../public/app/features/core/event-listeners.js';

// Browser back/forward closes the viewer without going through closeImageLightbox. That path must
// still run the same media reset, or the last original stays decoded in the hidden modal, the
// loading placeholder can stay visible, and #lightbox.dataset.imageUrl stays stale.
//
// The popstate listener is registered on window and cannot be unregistered, so both halves are
// asserted inside one test with a single registration to avoid cross-test listener leakage.

function setupContext() {
  document.body.innerHTML = `
    <input id="date-select" value="2026-07-08">
    <div id="lightbox" hidden>
      <div class="lightbox-image-shell" id="lightbox-image-shell"><img id="lightbox-img"></div>
      <div id="lightbox-caption"></div>
      <div class="lightbox-recovery">
        <p id="lightbox-media-status" role="alert" hidden></p>
        <button type="button" id="lightbox-refresh-source" hidden>Refresh source view</button>
      </div>
    </div>
    <button id="close-lightbox"></button>
  `;
  window.scrollTo = vi.fn();
  const state = {
    selectedDate: '2026-07-08',
    activeTerrarium: 'gaia',
    evidenceEpoch: 0,
    modalLocks: new Set(),
    lockedBodyScrollY: 0,
    lightboxSourceContext: null,
    isInternalLightboxClose: false
  };
  const ctx = {
    state,
    deps: {
      document,
      getActiveTabId: () => 'tab-timeline',
      isModalOpen: () => true,
      closeModal: vi.fn(id => { document.getElementById(id).hidden = true; }),
      unlockBodyScroll: vi.fn(),
      lockBodyScroll: vi.fn(),
      openModal: vi.fn(id => { document.getElementById(id).hidden = false; })
    },
    actions: {}
  };
  initUiPrimitives(ctx);
  const shellPorts = {
    getActiveTabId: () => 'tab-timeline',
    switchTab: vi.fn(),
    syncStateToUrl: vi.fn(),
    loadStateFromUrl: vi.fn(),
    fetchConfig: vi.fn(),
    fetchData: vi.fn(),
    loadTrends: vi.fn(),
    showConfirmDialog: vi.fn(),
    closeCaretakerModal: vi.fn(),
    confirmDiscardSettingsChanges: vi.fn(),
    confirmSettingsSubPageSwitch: vi.fn(),
    activateSettingsSubPage: vi.fn(),
    isValidSettingsSectionId: vi.fn(),
    resolveSettingsSubPageId: vi.fn(),
    settingsSubPageById: vi.fn(),
    openModal: ctx.deps.openModal,
    closeModal: ctx.deps.closeModal,
    isModalOpen: ctx.deps.isModalOpen,
    lockBodyScroll: ctx.deps.lockBodyScroll,
    unlockBodyScroll: ctx.deps.unlockBodyScroll,
    setLightboxMedia: vi.fn(url => setLightboxMedia(url)),
    closeImageLightbox: vi.fn()
  };
  bindShellListeners(ctx, shellPorts);
  return ctx;
}

describe('lightbox popstate media reset', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('resets the media state when the browser back button closes the viewer', async () => {
    const ctx = setupContext();
    const lightbox = document.getElementById('lightbox');
    const img = document.getElementById('lightbox-img');
    const shell = document.getElementById('lightbox-image-shell');

    // Simulate an open viewer with a fully-decoded original.
    lightbox.hidden = false;
    lightbox.dataset.imageUrl = '/photo.jpg';
    setLightboxMedia('/photo.jpg');
    img.dispatchEvent(new Event('load'));
    expect(img.hidden).toBe(false);

    // A closeImageLightbox-driven popstate is an internal close and must stand down untouched.
    ctx.state.isInternalLightboxClose = true;
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    await Promise.resolve();
    expect(ctx.deps.closeModal).not.toHaveBeenCalled();
    expect(ctx.deps.unlockBodyScroll).not.toHaveBeenCalled();
    expect(ctx.state.isInternalLightboxClose).toBe(false);

    // A genuine back-button close must reset the media exactly like the close button does.
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    await Promise.resolve();

    expect(ctx.deps.closeModal).toHaveBeenCalledWith('lightbox');
    expect(ctx.deps.unlockBodyScroll).toHaveBeenCalledWith('lightbox');
    expect(lightbox.hidden).toBe(true);
    expect(lightbox.dataset.imageUrl).toBe('');
    expect(img.hidden).toBe(true);
    expect(img.hasAttribute('src')).toBe(false);
    expect(shell.querySelector('.lightbox-media-loading').hidden).toBe(true);
    expect(shell.hasAttribute('aria-busy')).toBe(false);
  });
});
