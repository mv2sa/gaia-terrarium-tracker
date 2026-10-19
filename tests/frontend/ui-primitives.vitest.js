import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import {
  init,
  showToast,
  lockBodyScroll,
  unlockBodyScroll,
  readThemeColor,
  hexToRgba,
  setLightboxMedia,
  openImageLightbox,
  closeImageLightbox
} from '../../public/app/core/ui-primitives.js';

function setupUiContext(overrides = {}) {
  document.body.innerHTML = `
    <div id="toast-container"></div>
    <div id="lightbox" hidden>
      <div id="lightbox-image-shell"><img id="lightbox-img"></div>
      <div id="lightbox-caption"></div>
      <div id="lightbox-detection-overlay"></div>
      <div class="lightbox-recovery">
        <p id="lightbox-media-status" role="alert" hidden></p>
        <button type="button" id="lightbox-refresh-source" class="btn secondary" hidden>Refresh source view</button>
      </div>
    </div>
  `;
  const state = createInitialAppState({ now: () => new Date('2026-07-10T12:00:00Z') });
  state.selectedDate = '2026-07-10';
  const ctx = {
    state,
    deps: {
      document,
      window,
      lightbox: document.getElementById('lightbox'),
      closeModal: vi.fn(id => { document.getElementById(id).hidden = true; }),
      isCameraUnavailableMediaUrl: vi.fn(url => url === 'unavailable'),
      renderCameraUnavailableMedia: vi.fn(() => '<div class="lightbox-camera-unavailable">Camera unavailable</div>'),
      getActiveTabId: vi.fn(() => 'tab-report'),
      ...overrides.deps
    },
    actions: {
      openModal: vi.fn(id => { document.getElementById(id).hidden = false; }),
      ...overrides.actions
    }
  };
  init(ctx);
  window.scrollTo = vi.fn();
  return ctx;
}

describe('core/ui-primitives', () => {
  beforeEach(() => {
    vi.useRealTimers();
    setupUiContext();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete window.showToast;
    document.body.innerHTML = '';
  });

  it('shows toast messages and removes them after the animation timeout', () => {
    vi.useFakeTimers();

    showToast('Saved', 'success');
    showToast('Problem', 'error');
    showToast('', 'info');

    const toasts = document.querySelectorAll('.toast');
    expect(toasts).toHaveLength(3);
    expect(toasts[0].className).toBe('toast success');
    expect(toasts[0].querySelector('.ph-check-circle')).not.toBeNull();
    expect(toasts[0].textContent).toContain('Saved');
    expect(toasts[1].querySelector('.ph-x-circle')).not.toBeNull();
    expect(toasts[1].textContent).toContain('Problem');
    expect(toasts[2].querySelector('.ph-info')).not.toBeNull();

    vi.advanceTimersByTime(4000);
    expect(toasts[0].style.animation).toBe('slideIn 0.3s reverse forwards');
    vi.advanceTimersByTime(300);
    expect(document.querySelectorAll('.toast')).toHaveLength(0);
  });

  it('delegates toast calls to an external window override without recursing through the registered action', () => {
    const ctx = setupUiContext();
    const registeredAction = vi.fn();
    ctx.actions.showToast = registeredAction;
    window.showToast = registeredAction;

    showToast('Local', 'info');
    expect(registeredAction).not.toHaveBeenCalled();
    expect(document.querySelector('.toast')?.textContent).toContain('Local');

    const override = vi.fn();
    window.showToast = override;
    showToast('Override', 'error');
    expect(override).toHaveBeenCalledWith('Override', 'error');
  });

  it('locks body scroll until the last modal lock is released', () => {
    const ctx = setupUiContext();
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 42 });

    lockBodyScroll('lightbox');
    lockBodyScroll('onboarding');
    expect(ctx.state.modalLocks.has('lightbox')).toBe(true);
    expect(document.body.classList.contains('modal-open')).toBe(true);
    expect(document.body.style.position).toBe('fixed');
    expect(document.body.style.top).toBe('-42px');

    unlockBodyScroll('lightbox');
    expect(document.body.classList.contains('modal-open')).toBe(true);
    expect(window.scrollTo).not.toHaveBeenCalled();

    unlockBodyScroll('onboarding');
    expect(document.body.classList.contains('modal-open')).toBe(false);
    expect(document.body.style.position).toBe('');
    expect(window.scrollTo).toHaveBeenCalledWith(0, 42);
    expect(ctx.state.lockedBodyScrollY).toBe(0);
  });

  it('reads theme colors with fallbacks and converts hex colors to rgba', () => {
    document.body.style.setProperty('--accent-test', '#123456');
    expect(readThemeColor('--accent-test', '#000000')).toBe('#123456');
    expect(readThemeColor('--missing-color', '#abcdef')).toBe('#abcdef');
    expect(hexToRgba('#336699', 0.4)).toBe('rgba(51, 102, 153, 0.4)');
    expect(hexToRgba('336699', 1)).toBe('rgba(51, 102, 153, 1)');
    expect(hexToRgba('hsl(1 2 3)', 0.4)).toBe('hsl(1 2 3)');

    const originalGetComputedStyle = globalThis.getComputedStyle;
    globalThis.getComputedStyle = () => { throw new Error('no styles'); };
    expect(readThemeColor('--accent-test', '#fedcba')).toBe('#fedcba');
    globalThis.getComputedStyle = originalGetComputedStyle;
  });

  it('clears stale placeholders when opening original media', () => {
    const ctx = setupUiContext();
    const shell = document.getElementById('lightbox-image-shell');
    shell.insertAdjacentHTML('afterbegin', '<div class="lightbox-camera-unavailable old">Old</div>');

    const img = document.getElementById('lightbox-img');

    setLightboxMedia('/camera.jpg');

    expect(shell.querySelector('.lightbox-camera-unavailable')).toBeNull();
    expect(shell.querySelector('.old')).toBeNull();
    // The original is requested immediately but stays hidden behind the loading state until it
    // has actually decoded, so a previous photo can never keep painting during the swap.
    expect(img.src).toBe('http://localhost:3000/camera.jpg');
    expect(img.hidden).toBe(true);
    expect(shell.querySelector('.lightbox-media-loading').hidden).toBe(false);
    expect(shell.getAttribute('aria-busy')).toBe('true');

    img.dispatchEvent(new Event('load'));
    expect(img.hidden).toBe(false);
    expect(shell.querySelector('.lightbox-media-loading').hidden).toBe(true);
    expect(shell.hasAttribute('aria-busy')).toBe(false);
  });

  it('hides and replaces the previous original before the new one loads', () => {
    setupUiContext();
    const img = document.getElementById('lightbox-img');
    const shell = document.getElementById('lightbox-image-shell');

    setLightboxMedia('/first.jpg');
    img.dispatchEvent(new Event('load'));
    expect(img.hidden).toBe(false);
    expect(img.getAttribute('src')).toBe('/first.jpg');

    setLightboxMedia('/second.jpg');
    // The old original is gone and the element is hidden, so it cannot flash before the new load.
    expect(img.hidden).toBe(true);
    expect(img.getAttribute('src')).not.toBe('/first.jpg');
    expect(img.getAttribute('src')).toBe('/second.jpg');
    expect(shell.querySelector('.lightbox-media-loading').hidden).toBe(false);

    img.dispatchEvent(new Event('load'));
    expect(img.hidden).toBe(false);
    expect(img.getAttribute('src')).toBe('/second.jpg');
    expect(shell.querySelector('.lightbox-media-loading').hidden).toBe(true);
  });

  it('reveals an already-complete cached original immediately without a loading flash', () => {
    setupUiContext();
    const img = document.getElementById('lightbox-img');
    Object.defineProperty(img, 'complete', { configurable: true, get: () => true });
    Object.defineProperty(img, 'naturalWidth', { configurable: true, get: () => 1 });

    setLightboxMedia('/cached.jpg');

    expect(img.hidden).toBe(false);
    expect(document.querySelector('.lightbox-media-loading').hidden).toBe(true);
  });

  it('clears the image state on close so a stale src cannot flash into the next open', () => {
    setupUiContext();
    vi.spyOn(history, 'back').mockImplementation(() => {});
    const img = document.getElementById('lightbox-img');

    openImageLightbox('/photo.jpg', 'Morning basking');
    img.dispatchEvent(new Event('load'));
    expect(img.hidden).toBe(false);

    closeImageLightbox();

    expect(img.hidden).toBe(true);
    expect(img.hasAttribute('src')).toBe(false);
    expect(document.querySelector('.lightbox-media-loading').hidden).toBe(true);
    expect(document.getElementById('lightbox-image-shell').hasAttribute('aria-busy')).toBe(false);
  });

  it('routes a load error through the existing failure UI instead of showing the stale photo', () => {
    setupUiContext();
    vi.spyOn(history, 'back').mockImplementation(() => {});
    const img = document.getElementById('lightbox-img');
    const status = document.getElementById('lightbox-media-status');

    openImageLightbox('/first.jpg', 'First');
    img.dispatchEvent(new Event('load'));
    expect(img.hidden).toBe(false);

    openImageLightbox('/broken.jpg', 'Broken');
    expect(img.hidden).toBe(true);
    img.dispatchEvent(new Event('error'));

    expect(img.hidden).toBe(true);
    expect(img.hasAttribute('src')).toBe(false);
    expect(status.hidden).toBe(false);
    expect(status.textContent).toContain('reference may have expired');
    expect(document.querySelector('.lightbox-media-loading').hidden).toBe(true);
  });

  it('makes a load callback captured before a newer request a no-op', () => {
    setupUiContext();
    const shell = document.getElementById('lightbox-image-shell');
    const img = document.getElementById('lightbox-img');

    setLightboxMedia('/first.jpg');
    const supersededOnload = img.onload;
    expect(typeof supersededOnload).toBe('function');

    setLightboxMedia('/second.jpg');
    // Invoke the superseded callback directly (as a stale event task would): it belongs to the
    // older request, so it must not reveal the image or drop the newer request's loading state.
    supersededOnload();

    expect(img.hidden).toBe(true);
    expect(img.getAttribute('src')).toBe('/second.jpg');
    expect(shell.querySelector('.lightbox-media-loading').hidden).toBe(false);
    expect(shell.getAttribute('aria-busy')).toBe('true');
  });

  it('ignores a late error once the current original is already displayed', () => {
    setupUiContext();
    vi.spyOn(history, 'back').mockImplementation(() => {});
    const img = document.getElementById('lightbox-img');
    const status = document.getElementById('lightbox-media-status');

    openImageLightbox('/photo.jpg', 'Photo');
    Object.defineProperty(img, 'complete', { configurable: true, get: () => true });
    Object.defineProperty(img, 'naturalWidth', { configurable: true, get: () => 1 });
    img.dispatchEvent(new Event('load'));
    expect(img.hidden).toBe(false);

    // A superseded request's late error must not tear down the healthy current image.
    img.dispatchEvent(new Event('error'));

    expect(img.hidden).toBe(false);
    expect(img.getAttribute('src')).toBe('/photo.jpg');
    expect(status.hidden).toBe(true);
  });

  it('lets a healthy current load clear failure text raised by a superseded error', () => {
    setupUiContext();
    vi.spyOn(history, 'back').mockImplementation(() => {});
    const img = document.getElementById('lightbox-img');
    const status = document.getElementById('lightbox-media-status');

    openImageLightbox('/photo.jpg', 'Photo');
    // A late error from the previous request raises the failure UI while the current one is still
    // pending; the current original must still be able to reveal and supersede that stale copy.
    img.dispatchEvent(new Event('error'));
    expect(status.hidden).toBe(false);

    img.dispatchEvent(new Event('load'));
    expect(img.hidden).toBe(false);
    expect(status.hidden).toBe(true);
    expect(document.querySelector('.lightbox-media-loading').hidden).toBe(true);
  });

  it('opens and closes the image lightbox, preserving history-backed close behavior', () => {
    const ctx = setupUiContext();
    window.history.pushState({ date: '2026-07-09' }, '', '/?date=2026-07-10&tab=tab-uploads');
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => {});

    openImageLightbox('/photo.jpg', 'Morning basking');

    expect(ctx.actions.openModal).toHaveBeenCalledWith('lightbox');
    expect(document.body.classList.contains('modal-open')).toBe(true);
    expect(document.getElementById('lightbox-img').src).toBe('http://localhost:3000/photo.jpg');
    expect(document.getElementById('lightbox-caption').textContent).toBe('Morning basking');
    expect(document.getElementById('lightbox').dataset.imageUrl).toBe('/photo.jpg');
    expect(history.state).toMatchObject({
      date: '2026-07-10',
      tab: 'tab-uploads',
      lightboxOpen: true,
      lightboxUrl: '/photo.jpg',
      lightboxCaption: 'Morning basking'
    });

    closeImageLightbox();

    expect(ctx.deps.closeModal).toHaveBeenCalledWith('lightbox');
    expect(document.body.classList.contains('modal-open')).toBe(false);
    expect(document.getElementById('lightbox').dataset.imageUrl).toBe('');
    expect(ctx.state.isInternalLightboxClose).toBe(true);
    expect(backSpy).toHaveBeenCalledTimes(1);
  });
});
