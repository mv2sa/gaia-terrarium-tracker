import { afterEach, describe, expect, it, vi } from 'vitest';
import { init as initUiPrimitives, lockBodyScroll, unlockBodyScroll, openImageLightbox, setLightboxMedia } from '../../public/app/core/ui-primitives.js';
import { bindShellListeners } from '../../public/app/features/core/event-listeners.js';
import { showConfirmDialog } from '../../public/components.js';
import { caretakerAuthorityLost } from '../../public/app/features/observations/caretaker-note.js';
import { measurementRequest } from '../../public/app/features/weights/measurements/history.js';

// Browser back/forward closes the viewer without going through closeImageLightbox. That path must
// still run the same media reset, or the last original stays decoded in the hidden modal, the
// loading placeholder can stay visible, and #lightbox.dataset.imageUrl stays stale.
//
let binding;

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
  binding = new AbortController();
  bindShellListeners(ctx, shellPorts, { signal: binding.signal });
  return { ...ctx, shellPorts };
}

describe('lightbox popstate media reset', () => {
  afterEach(() => {
    binding.abort();
    document.getElementById('system-dialog-cancel')?.click();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    document.body.className = '';
    document.body.removeAttribute('style');
  });

  function forward(url = '/photo.jpg', source = {}) {
    const entry = { date: '2026-07-08', tab: 'tab-timeline', terrarium: 'gaia', photoAccessEpoch: 0,
      lightboxOpen: true, lightboxUrl: url, lightboxCaption: 'Synthetic', evidenceEpoch: 0, ...source };
    history.replaceState(entry, '');
    window.dispatchEvent(new PopStateEvent('popstate', { state: entry }));
  }

  it('opens only the latest history photo after the final replacement prompt aborts', async () => {
    vi.useFakeTimers();
    const ctx = setupContext();
    const opener = document.getElementById('image-opener');
    opener.focus();
    const old = showConfirmDialog({ title: 'First' });
    vi.runAllTimers();
    forward('/earlier.jpg');
    const dismissal = new AbortController();
    const current = showConfirmDialog({ title: 'Replacement', signal: dismissal.signal });
    await expect(old).resolves.toBe(false);
    vi.runAllTimers();
    forward('/latest.jpg');
    expect(ctx.deps.openModal).not.toHaveBeenCalled();
    expect(document.activeElement.id).toBe('system-dialog-confirm');
    dismissal.abort();
    await expect(current).resolves.toBe(false);
    vi.runAllTimers();
    expect(ctx.deps.openModal).toHaveBeenCalledTimes(1);
    expect(document.getElementById('lightbox-img').getAttribute('src')).toBe('/latest.jpg');
    expect(document.activeElement.id).toBe('close-lightbox');
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    expect(document.activeElement).toBe(opener);
    expect(ctx.state.modalLocks.size).toBe(0);
    document.getElementById('system-dialog-modal').dispatchEvent(new Event('system-dialog-closed'));
    vi.runAllTimers();
    expect(ctx.deps.openModal).toHaveBeenCalledTimes(1);
  });

  it('keeps a queued photo behind the next prompt and retires it on shell teardown', async () => {
    vi.useFakeTimers();
    const ctx = setupContext();
    const first = showConfirmDialog({ title: 'First' });
    vi.runAllTimers();
    forward();
    document.getElementById('system-dialog-cancel').click();
    await first;
    const next = showConfirmDialog({ title: 'Second' });
    vi.runAllTimers();
    expect(document.activeElement.id).toBe('system-dialog-confirm');
    expect(ctx.deps.openModal).not.toHaveBeenCalled();
    binding.abort();
    document.getElementById('system-dialog-cancel').click();
    await next;
    vi.runAllTimers();
    expect(ctx.deps.openModal).not.toHaveBeenCalled();
    expect(ctx.state.modalLocks.size).toBe(0);
  });

  it.each(['Back', 'replaced entry', 'binding abort', 'date', 'enclosure', 'epoch', 'identity', 'Demo', 'access loss'])(
    'retires the deferred photo before an obsolete callback can run: %s', async cause => {
      vi.useFakeTimers();
      const ctx = setupContext();
      const cancel = new AbortController();
      const confirmation = showConfirmDialog({ signal: cancel.signal });
      vi.runAllTimers();
      forward();
      cancel.abort();
      await expect(confirmation).resolves.toBe(false);
      if (cause === 'Back') window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
      if (cause === 'replaced entry') history.replaceState({ lightboxOpen: true, lightboxUrl: '/replacement.jpg' }, '');
      if (cause === 'binding abort') binding.abort();
      if (cause === 'date') ctx.state.selectedDate = '2026-07-09';
      if (cause === 'enclosure') ctx.state.activeTerrarium = 'other';
      if (cause === 'epoch') ctx.state.evidenceEpoch++;
      if (cause === 'identity') ctx.state.auth = { role: 'keeper', userId: 'other' };
      if (cause === 'Demo') ctx.state.demoModeActive = true;
      if (cause === 'access loss') ctx.state.experimentalFeatures = { scopeChanged: true };
      const before = history.state;
      vi.runAllTimers();
      const superseded = ['Back', 'replaced entry', 'binding abort'].includes(cause);
      expect(history.state === before).toBe(superseded);
      expect(history.state).toEqual(superseded ? before : { date: ctx.state.selectedDate, tab: 'tab-timeline', terrarium: ctx.state.activeTerrarium });
      expect(ctx.deps.openModal).not.toHaveBeenCalled();
      expect(ctx.state.modalLocks.size).toBe(0);
      expect(document.getElementById('lightbox-img').hasAttribute('src')).toBe(false);
      expect(document.getElementById('lightbox-caption').textContent).toBe('');
    });

  it('retires the current stale history photo without jumping back or exposing its caption', async () => {
    vi.useFakeTimers();
    const ctx = setupContext();
    const back = vi.spyOn(history, 'back');
    const prompt = showConfirmDialog();
    forward();
    ctx.state.evidenceEpoch++;
    document.getElementById('system-dialog-cancel').click();
    await prompt;
    vi.advanceTimersByTime(0);
    expect(history.state).toEqual({ date: '2026-07-08', tab: 'tab-timeline', terrarium: 'gaia' });
    expect(ctx.deps.openModal).not.toHaveBeenCalled();
    expect(back).not.toHaveBeenCalled();
  });

  it.each([{ tab: 'tab-settings' }, { date: '2026-07-07' }, { terrarium: 'other' }, { terrarium: undefined }])(
    'rejects a mismatched photo source immediately and behind a prompt: %j', async source => {
      vi.useFakeTimers();
      const ctx = setupContext();
      for (const deferred of [false, true]) {
        const prompt = deferred ? showConfirmDialog() : null;
        forward('/private.jpg', source);
        if (deferred) {
          document.getElementById('system-dialog-cancel').click();
          await prompt;
          vi.runAllTimers();
        }
        expect(ctx.shellPorts.syncStateToUrl).toHaveBeenCalledWith('2026-07-08', 'tab-timeline', 'gaia', { replace: true });
        expect(history.state).toEqual({ tab: 'tab-timeline', date: '2026-07-08', terrarium: 'gaia' });
        expect(ctx.deps.openModal).not.toHaveBeenCalled();
      }
    });

  it('accepts a normalized legacy Timeline tab alias', () => {
    const ctx = setupContext();
    forward('/current.jpg', { tab: 'tab-uploads' });
    expect(ctx.shellPorts.setLightboxMedia).toHaveBeenCalledWith('/current.jpg');
  });

  it.each([401, 403])('retires deferred media on a local Measurements %i before prompt dismissal', async status => {
    vi.useFakeTimers();
    const ctx = setupContext();
    const prompt = showConfirmDialog();
    forward('/private.jpg');
    ctx.deps.fetch = async () => ({ status });
    const view = { controllers: new Set() };
    const invalidate = vi.fn();
    await expect(measurementRequest({ ctx, view, current: () => true, scope: {}, invalidate }, '/measurements')).rejects.toThrow('Access');
    expect(invalidate).toHaveBeenCalledOnce();
    document.getElementById('system-dialog-cancel').click();
    await prompt;
    vi.runAllTimers();
    expect(ctx.deps.openModal).not.toHaveBeenCalled();
    expect(history.state.lightboxUrl).toBeUndefined();
    forward('/private.jpg');
    expect(ctx.shellPorts.setLightboxMedia).not.toHaveBeenCalled();
  });

  it('clears the active original on Caretaker denial and keeps a late load from revealing it', () => {
    const ctx = setupContext();
    forward();
    const img = document.getElementById('lightbox-img');
    const load = img.onload;
    caretakerAuthorityLost(ctx);
    expect(img.hasAttribute('src')).toBe(false);
    expect(document.getElementById('lightbox-caption').textContent).toBe('');
    expect(document.getElementById('lightbox').dataset.imageUrl).toBe('');
    load();
    expect(img.hidden).toBe(true);
    expect(document.getElementById('lightbox-media-status').hidden).toBe(false);
  });

  it.each([true, false])('restores an editor after losing the photo opener, prompt closes first: %s', async promptFirst => {
    vi.useFakeTimers();
    const ctx = setupContext();
    const photo = document.getElementById('lightbox');
    const close = document.getElementById('close-lightbox');
    photo.append(close);
    document.body.insertAdjacentHTML('beforeend', '<div id="caretaker-modal" role="dialog"><h3 tabindex="-1" id="caretaker-modal-title">Day log</h3><input id="field"></div>');
    const field = document.getElementById('field');
    field.focus();
    lockBodyScroll('caretaker-log');
    forward();
    const prompt = showConfirmDialog();
    vi.advanceTimersByTime(0);
    field.hidden = true;
    const back = () => window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    if (!promptFirst) back();
    expect(document.activeElement.id).toBe('system-dialog-confirm');
    document.getElementById('system-dialog-cancel').click();
    await prompt;
    expect(document.activeElement).toBe(promptFirst ? close : document.getElementById('caretaker-modal-title'));
    if (promptFirst) back();
    expect(document.activeElement.id).toBe('caretaker-modal-title');
    expect([...ctx.state.modalLocks]).toEqual(['caretaker-log']);
  });

  it.each(['benchmark-modal', 'onboarding-overlay'])('does not focus or lock a photo below a higher %s', className => {
    const ctx = setupContext();
    document.body.insertAdjacentHTML('beforeend', `<div class="${className}"><button id="higher">Continue</button></div>`);
    const control = document.getElementById('higher');
    control.focus();
    forward();
    expect(document.activeElement).toBe(control);
    expect(ctx.deps.openModal).not.toHaveBeenCalled();
    expect(ctx.state.modalLocks.size).toBe(0);
    expect(document.getElementById('lightbox-img').hasAttribute('src')).toBe(false);
  });

  it('does not re-enable a pre-existing inert editor, even on repeated Forward and identity loss', () => {
    const ctx = setupContext();
    document.body.insertAdjacentHTML('beforeend', '<div id="resident-weight-modal" inert></div><div id="resident-lifecycle-modal"><input></div>');
    const field = document.querySelector('#resident-lifecycle-modal input');
    field.focus();
    forward();
    forward('/next.jpg');
    expect(field.parentElement.inert).toBe(true);
    ctx.state.experimentalFeatures = { scopeChanged: true };
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    expect(document.activeElement).not.toBe(field);
    expect(field.parentElement.inert).toBe(false);
    expect(document.getElementById('resident-weight-modal').hasAttribute('inert')).toBe(true);
    expect(ctx.state.modalLocks.size).toBe(0);
    forward();
    expect(document.getElementById('lightbox-img').hasAttribute('src')).toBe(false);
    expect(document.getElementById('lightbox-caption').textContent).toBe('');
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
