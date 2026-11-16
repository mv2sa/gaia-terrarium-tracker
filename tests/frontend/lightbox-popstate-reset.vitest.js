import { afterEach, describe, expect, it, vi } from 'vitest';
import { init as initUiPrimitives, lockBodyScroll, unlockBodyScroll, openImageLightbox, setLightboxMedia } from '../../public/app/core/ui-primitives.js';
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
    <button id="image-opener">Open original</button>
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
      isModalOpen: () => !document.getElementById('lightbox').hidden,
      closeModal: vi.fn(id => { document.getElementById(id).hidden = true; }),
      unlockBodyScroll: vi.fn(id => unlockBodyScroll(id)),
      lockBodyScroll: vi.fn(id => lockBodyScroll(id)),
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
    document.body.className = '';
    document.body.removeAttribute('style');
  });

  it('resets Back media and focus, and reopens Forward without adding history', () => {
    const ctx = setupContext();
    const lightbox = document.getElementById('lightbox');
    const img = document.getElementById('lightbox-img');
    const shell = document.getElementById('lightbox-image-shell');
    const opener = document.getElementById('image-opener');
    opener.focus();
    const push = vi.spyOn(history, 'pushState');

    openImageLightbox('/photo.jpg', 'Synthetic original');
    const entry = history.state;
    img.dispatchEvent(new Event('load'));
    expect(img.hidden).toBe(false);
    expect(document.activeElement.id).toBe('close-lightbox');

    // A closeImageLightbox-driven popstate is an internal close and must stand down untouched.
    ctx.state.isInternalLightboxClose = true;
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    expect(ctx.deps.closeModal).not.toHaveBeenCalled();
    expect(ctx.deps.unlockBodyScroll).not.toHaveBeenCalled();
    expect(ctx.state.isInternalLightboxClose).toBe(false);

    // A genuine back-button close must reset the media exactly like the close button does.
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));

    expect(ctx.deps.closeModal).toHaveBeenCalledWith('lightbox');
    expect(ctx.deps.unlockBodyScroll).toHaveBeenCalledWith('lightbox');
    expect(lightbox.hidden).toBe(true);
    expect(lightbox.dataset.imageUrl).toBe('');
    expect(img.hidden).toBe(true);
    expect(img.hasAttribute('src')).toBe(false);
    expect(shell.querySelector('.lightbox-media-loading').hidden).toBe(true);
    expect(shell.hasAttribute('aria-busy')).toBe(false);
    expect(document.activeElement).toBe(opener);

    window.dispatchEvent(new PopStateEvent('popstate', { state: entry }));
    expect(lightbox.hidden).toBe(false);
    expect(img.getAttribute('src')).toBe('/photo.jpg');
    expect(document.activeElement.id).toBe('close-lightbox');
    expect(ctx.deps.lockBodyScroll).toHaveBeenCalledWith('lightbox');
    expect(push).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    expect(lightbox.hidden).toBe(true);
    expect(img.hasAttribute('src')).toBe(false);
    expect(document.activeElement).toBe(opener);
  });
});
