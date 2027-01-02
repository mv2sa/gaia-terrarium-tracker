import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import { openModal, closeModal } from '../../public/components.js';
import {
  init,
  deferPhotoReturn,
  showToast,
  showStatusToast,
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
    <button id="image-opener">Open original</button>
    <div id="lightbox" hidden>
      <button id="close-lightbox">Close</button>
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
    window.history.replaceState(null, '', '/');
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete window.showToast;
    document.body.innerHTML = '';
    document.body.className = '';
    document.body.removeAttribute('style');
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
    expect(toasts[0].textContent).toBe('');
    vi.advanceTimersToNextFrame();
    expect(toasts[0].textContent).toBe('');
    vi.advanceTimersToNextFrame();
    expect(toasts[0].textContent).toContain('Saved');
    expect(toasts[1].querySelector('.ph-x-circle')).not.toBeNull();
    expect(toasts[1].textContent).toContain('Problem');
    expect(toasts[2].querySelector('.ph-info')).not.toBeNull();

    vi.advanceTimersByTime(4000);
    expect(toasts[0].style.animation).toBe('slideIn 0.3s reverse forwards');
    vi.advanceTimersByTime(300);
    expect(document.querySelectorAll('.toast')).toHaveLength(0);
  });

  it('starts the full lifetime at publication even when both frames are suspended', () => {
    vi.useFakeTimers();
    const frames = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
    showToast('Download started.', 'success');
    const toast = document.querySelector('.toast[role=status]');
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(6000);
      expect(toast.isConnected).toBe(true);
      expect(toast.textContent).toBe('');
      frames.shift()();
    }
    expect(toast.textContent).toBe('Download started.');
    vi.advanceTimersByTime(3999);
    expect(toast.style.animation).toBe('');
    vi.advanceTimersByTime(1);
    expect(toast.style.animation).toContain('reverse');
    vi.advanceTimersByTime(300);
    expect(toast.isConnected).toBe(false);
  });

  it('bounds stalled polite notices without evicting an active alert or replaying a prior enclosure', () => {
    vi.useFakeTimers();
    const ctx = setupUiContext();
    showToast('Failure', 'error');
    for (let i = 0; i < 40; i++) showToast(`Reload ${i}`);
    const hub = document.getElementById('toast-container');
    expect(hub.querySelectorAll('[role=status]')).toHaveLength(8);
    expect(hub.querySelector('[role=alert]').textContent).toBe('Failure');
    vi.advanceTimersToNextFrame();
    ctx.state.evidenceEpoch++;
    showToast('Current');
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
    expect(hub.querySelectorAll('[role=status]')).toHaveLength(1);
    expect(hub.querySelector('[role=status]').textContent).toBe('Current');
  });

  it.each(['expired', 'rebound', 'detached', 'account', 'epoch', 'enclosure'])(
    'retires a scheduled stack adjustment on %s', cause => {
      vi.useFakeTimers();
      const ctx = setupUiContext();
      const hub = document.getElementById('toast-container');
      const off = vi.spyOn(document, 'removeEventListener');
      const field = document.createElement('input');
      field.type = 'date';
      document.body.append(field);
      showToast('Failed', 'error');
      const measure = vi.spyOn(field, 'getBoundingClientRect');
      if (cause === 'expired') vi.advanceTimersByTime(4300);
      field.focus();
      if (cause === 'rebound') init(ctx);
      if (cause === 'detached') hub.remove();
      if (cause === 'account') ctx.state.auth = { role: 'keeper', userId: 'different' };
      if (cause === 'epoch') ctx.state.evidenceEpoch++;
      if (cause === 'enclosure') ctx.state.activeTerrarium = 'different';
      vi.advanceTimersToNextFrame();
      expect(measure).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(field);
      expect(off).toHaveBeenCalledWith('focusin', expect.any(Function));
    });

  it('delegates toast calls to an external window override without recursing through the registered action', () => {
    vi.useFakeTimers();
    const ctx = setupUiContext();
    const registeredAction = vi.fn();
    ctx.actions.showToast = registeredAction;
    window.showToast = registeredAction;

    showToast('Local', 'info');
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
    expect(registeredAction).not.toHaveBeenCalled();
    expect(document.querySelector('.toast')?.textContent).toContain('Local');

    const override = vi.fn();
    window.showToast = override;
    showToast('Override', 'error');
    expect(override).toHaveBeenCalledWith('Override', 'error');
  });

  it('keeps independent identical events audible and only mirrors this publication visually', () => {
    vi.useFakeTimers();
    const local = document.createElement('p');
    local.setAttribute('role', 'status');
    document.body.append(local);
    const message = 'Retry the current request.';
    showToast(message);
    showStatusToast(showToast, local, message, 'warning', () => { local.textContent = message; });
    const mirror = document.querySelector('.toast.warning');
    expect(mirror.querySelector('.ph-warning')).not.toBeNull();
    expect(mirror.getAttribute('aria-hidden')).toBe('true');
    expect(mirror.hasAttribute('role')).toBe(false);
    expect(mirror.textContent).toBe(message);
    expect(document.querySelector('.toast.info').role).toBe('status');
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
    expect([...document.querySelectorAll('[role=status]')].map(el => el.textContent)).toEqual([message, message]);
    vi.advanceTimersByTime(4300);
    expect(document.querySelector('.toast')).toBeNull();
    expect(local.textContent).toBe(message);
  });

  it('keeps separate ordered publications for repeated identical outcomes', () => {
    vi.useFakeTimers();
    for (const text of ['First', 'Repeated', 'Repeated']) showToast(text);
    const notices = [...document.querySelectorAll('.toast[role="status"]')];
    const updates = new MutationObserver(() => {});
    updates.observe(document.getElementById('toast-container'), { subtree: true, childList: true });
    vi.advanceTimersToNextFrame();
    expect(notices.map(el => el.textContent)).toEqual(['', '', '']);
    vi.advanceTimersToNextFrame();
    expect(updates.takeRecords().map(change => change.target.textContent)).toEqual(['First', 'Repeated', 'Repeated']);
    updates.disconnect();
    vi.advanceTimersByTime(4300);
    expect(document.querySelector('.toast')).toBeNull();
  });

  it.each(['removed', 'replaced', 'inert', 'rebound', 'identity', 'scope', 'enclosure', 'hidden'])('does not announce a retired message: %s', cause => {
    vi.useFakeTimers();
    const ctx = setupUiContext();
    showToast('Earlier result');
    vi.advanceTimersToNextFrame();
    const toast = document.querySelector('.toast');
    if (cause === 'removed') toast.remove();
    if (cause === 'replaced') toast.replaceWith(document.createElement('span'));
    if (cause === 'inert') toast.parentElement.setAttribute('inert', '');
    if (cause === 'hidden') toast.parentElement.hidden = true;
    if (cause === 'enclosure') ctx.state.activeTerrarium = 'different';
    if (cause === 'rebound') init(ctx);
    if (cause === 'identity') ctx.state.auth = { role: 'keeper', userId: 'different' };
    if (cause === 'scope') ctx.state.evidenceEpoch = 11;
    vi.advanceTimersToNextFrame();
    expect(toast.textContent).toBe('');
    expect(document.body.textContent).not.toContain('Earlier result');
  });

  it('does not replay a notice when its first empty frame was hidden', () => {
    vi.useFakeTimers();
    const hub = document.getElementById('toast-container');
    hub.hidden = true;
    showToast('Superseded');
    vi.advanceTimersToNextFrame();
    hub.hidden = false;
    showToast('Current');
    vi.advanceTimersToNextFrame();
    expect(hub.textContent).toBe('');
    vi.advanceTimersToNextFrame();
    expect(hub.textContent).toBe('Current');
  });

  it.each(['missing', 'hidden', 'revealed', 'concealed', 'css', 'inert', 'aria-hidden', 'silent', 'off', 'empty', 'stale', 'replaced'])(
    'announces through the toast when the paired output is %s', mode => {
      const parent = document.createElement('section');
      const local = document.createElement('p');
      local.textContent = 'Earlier status';
      parent.append(local);
      document.body.append(parent);
      if (mode !== 'silent') local.setAttribute('role', 'status');
      if (mode === 'off') local.setAttribute('aria-live', 'off');
      if (['inert', 'aria-hidden', 'hidden'].includes(mode)) parent.setAttribute(mode, 'true');
      if (mode === 'css') parent.style.display = 'none';
      if (mode === 'revealed') parent.hidden = true;
      showStatusToast(showToast, mode === 'missing' ? null : local, 'Try again.', 'error', () => {
        if (mode === 'revealed') parent.hidden = false;
        if (mode === 'concealed') parent.hidden = true;
        if (mode === 'replaced') local.replaceWith(local.cloneNode(true));
        if (!['missing', 'stale'].includes(mode)) local.textContent = mode === 'empty' ? '' : 'Try again.';
      });
      expect(document.querySelectorAll('.toast.error[role=alert]')).toHaveLength(1);
      expect(document.querySelector('.toast').hasAttribute('aria-hidden')).toBe(false);
    });

  it('honors an injected port even when it is both the registered action and the window callback', () => {
    const injected = vi.fn();
    setupUiContext({ actions: { showToast: injected } });
    window.showToast = injected;
    const local = document.createElement('p');
    local.setAttribute('aria-live', 'polite');
    document.body.append(local);
    const publish = () => { local.textContent = 'Saved.'; };
    showStatusToast(injected, local, 'Saved.', 'success', publish);
    expect(injected).toHaveBeenCalledExactlyOnceWith('Saved.', 'success');
    const external = window.showToast = vi.fn();
    showStatusToast(showToast, local, 'Saved.', 'success', publish);
    expect(external).toHaveBeenCalledExactlyOnceWith('Saved.', 'success');
    expect(document.querySelector('.toast')).toBeNull();
  });

  it('gives each message one live role, even if the hub was absent at startup', () => {
    vi.useFakeTimers();
    document.getElementById('toast-container').remove();
    init({ state: {}, deps: { document, window } });
    showToast('Connection cancelled. Monitoring remains interrupted until you reconnect the probe.', 'warning');
    showToast('<failed>', 'danger');
    showToast('Ready', 'success');
    const hub = document.getElementById('toast-container');
    expect(hub.matches('[aria-live], [role]')).toBe(false);
    expect([...hub.querySelectorAll('[role], [aria-live]')].map(el => el.role)).toEqual(['status', 'alert', 'status']);
    expect(hub.querySelector('.warning .ph-warning')).not.toBeNull();
    expect(hub.querySelector('.error .ph-x-circle')).not.toBeNull();
    expect(hub.querySelector('.error').textContent).toBe('<failed>');
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
    expect(hub.querySelector('.success').textContent).toBe('Ready');
    vi.advanceTimersByTime(4300);
    expect(hub.childElementCount).toBe(0);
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
    unlockBodyScroll('lightbox');
    expect(window.scrollTo).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('keeps the remaining overlay locked when named lock closes first: %s', namedFirst => {
    const dialog = document.createElement('div');
    dialog.className = 'system-dialog-modal';
    dialog.hidden = true;
    document.body.append(dialog);
    const hidden = document.createElement('div');
    hidden.hidden = true;
    hidden.innerHTML = '<div aria-modal="true"></div>';
    document.body.append(hidden);
    const caretaker = document.createElement('div');
    caretaker.id = 'caretaker-modal';
    caretaker.className = 'caretaker-modal';
    caretaker.setAttribute('aria-modal', 'true');
    document.body.append(caretaker);
    lockBodyScroll('caretaker-log');
    openModal(dialog);
    const release = () => {
      caretaker.hidden = true;
      unlockBodyScroll('caretaker-log');
      unlockBodyScroll('caretaker-log');
    };
    const close = () => closeModal(dialog);
    (namedFirst ? release : close)();
    expect(document.body.classList.contains('modal-open')).toBe(true);
    (namedFirst ? close : release)();
    expect(document.body.classList.contains('modal-open')).toBe(false);
    expect(window.scrollTo).toHaveBeenCalledTimes(1);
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

  it.each(['prepare', 'settle'])('moves focus to Close when %s hides a focused recovery action', phase => {
    setupUiContext({ deps: { getActiveTabId: () => 'tab-timeline' } });
    openImageLightbox('/original.jpg', 'Original');
    const image = document.getElementById('lightbox-img');
    image.dispatchEvent(new Event('error'));
    const refresh = document.getElementById('lightbox-refresh-source');
    refresh.focus();
    expect(document.activeElement).toBe(refresh);
    if (phase === 'prepare') setLightboxMedia('/other.jpg');
    else image.dispatchEvent(new Event('load'));
    expect(document.activeElement.id).toBe('close-lightbox');
    expect(refresh.hidden).toBe(true);
  });

  it('does not reissue a retired reference through the compatibility opener', () => {
    const ctx = setupUiContext();
    ctx.state.photoAccessEpoch = 1;
    openImageLightbox('/revoked.jpg', 'Old');
    expect(ctx.actions.openModal).not.toHaveBeenCalled();
    expect(document.getElementById('lightbox-img').hasAttribute('src')).toBe(false);
    expect(history.state).toBeNull();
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

  it.each(['identity', 'epoch', 'enclosure', 'date'])('refuses a late photo and stale trigger after a changed %s', change => {
    const ctx = setupUiContext();
    vi.spyOn(history, 'back').mockImplementation(() => {});
    const opener = document.getElementById('image-opener');
    opener.focus();
    openImageLightbox('/earlier.jpg', 'Earlier caption');
    const image = document.getElementById('lightbox-img');
    const late = image.onload;
    if (change === 'identity') ctx.state.auth = { role: 'keeper', userId: 'new' };
    if (change === 'epoch') ctx.state.evidenceEpoch = 91;
    if (change === 'enclosure') ctx.state.activeTerrarium = 'second';
    if (change === 'date') ctx.state.selectedDate = '2026-07-11';
    late();
    expect(image.hidden).toBe(true);
    expect(image.hasAttribute('src')).toBe(false);
    expect(document.getElementById('lightbox-caption').textContent).toBe('');
    closeImageLightbox();
    expect(document.activeElement).not.toBe(opener);
    expect(ctx.state.modalLocks.size).toBe(0);
  });

  it.each(['redacted', 'closed', 'replacement'])('releases the photo editor without reviving a stale field: %s', state => {
    const ctx = setupUiContext();
    vi.spyOn(history, 'back').mockImplementation(() => {});
    const modal = document.createElement('div');
    modal.id = 'resident-notes-modal';
    modal.innerHTML = '<h2 id="notes-title" tabindex="-1">Notes</h2><input>';
    document.body.append(modal);
    const field = modal.querySelector('input');
    document.getElementById('lightbox').setAttribute('role', 'dialog');
    field.focus();
    openImageLightbox('/original.jpg', 'Original');
    ctx.state.evidenceEpoch = 91;
    modal.hidden = state === 'closed';
    const title = modal.querySelector('h2');
    title.textContent = 'Notes unavailable';
    if (state === 'replacement') {
      document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><button id="next">Close</button></div>');
      document.getElementById('next').focus();
    }
    closeImageLightbox();
    expect(modal.inert).toBe(false);
    expect(document.activeElement).not.toBe(field);
    expect(document.activeElement === title).toBe(state === 'redacted');
    expect(document.activeElement.id === 'next').toBe(state === 'replacement');
  });

  it.each([
    ['resident-notes-modal', 'notes-title', 'disabled'],
    ['resident-weight-modal', 'weight-title', 'hidden'],
    ['resident-lifecycle-modal', 'resident-lifecycle-modal-close', 'removed'],
    ['caretaker-modal', 'caretaker-modal-title', 'absent'],
    ['legacy-profile-modal', 'legacy-profile-modal-close', 'css']
  ])('recovers focus inside %s when a photo opener is no longer usable', (id, fallback, condition) => {
    vi.spyOn(history, 'back').mockImplementation(() => {});
    const editor = document.createElement('div');
    editor.id = id;
    editor.setAttribute('role', 'dialog');
    editor.innerHTML = `<button id="${fallback}">Return</button><input>`;
    document.body.append(editor);
    const field = editor.querySelector('input');
    if (condition !== 'absent') field.focus();
    openImageLightbox('/photo.jpg', 'Synthetic original');
    if (condition === 'removed') field.remove();
    if (condition === 'disabled') field.disabled = true;
    if (condition === 'hidden') field.hidden = true;
    if (condition === 'css') field.style.display = 'none';
    closeImageLightbox();
    expect(document.activeElement.id).toBe(fallback);
  });

  it.each(['overview', 'full roster'])('reveals the mounted view when the original launcher disappears: %s', situation => {
    vi.useFakeTimers();
    vi.spyOn(history, 'back').mockImplementation(() => {});
    document.body.insertAdjacentHTML('beforeend', `<button class="tab-btn active" data-tab="tab-settings">Settings</button>
      <button id="btn-add-resident" disabled>Add</button>`);
    const tab = document.querySelector('.tab-btn');
    const opener = document.getElementById('image-opener');
    let target = tab;
    if (situation === 'overview') {
      tab.dataset.tab = 'tab-overview';
      document.body.insertAdjacentHTML('beforeend', '<h2 id="tab-overview-heading" tabindex="-1">Overview</h2>');
      target = document.getElementById('tab-overview-heading');
    } else {
      document.body.insertAdjacentHTML('beforeend', '<div id="resident-lifecycle-modal"><button>Reactivate</button></div>');
    }
    const editor = document.getElementById('resident-lifecycle-modal');
    target.scrollIntoView = vi.fn();
    (editor?.firstChild || opener).focus();
    openImageLightbox('/original.jpg', 'Original');
    opener.remove();
    if (editor) {
      editor.hidden = true;
      expect(deferPhotoReturn(editor, opener)).toBe(true);
    } else expect(target.id).toBe('tab-overview-heading');
    closeImageLightbox();
    window.dispatchEvent(new PopStateEvent('popstate'));
    vi.advanceTimersToNextFrame();
    expect(document.activeElement).toBe(target);
    expect(target.scrollIntoView).toHaveBeenCalledOnce();
  });

  it.each(['current', 'disabled', 'stale'])('uses only a current eligible lifecycle launcher: %s', condition => {
    vi.useFakeTimers();
    const ctx = setupUiContext();
    vi.spyOn(history, 'back').mockImplementation(() => {});
    document.body.insertAdjacentHTML('beforeend', `<button id="launcher">Archive</button><button id="btn-add-resident">Add</button>
      <div id="resident-lifecycle-modal" role="dialog"><button>Save</button></div>`);
    const launcher = document.getElementById('launcher');
    const editor = document.getElementById('resident-lifecycle-modal');
    editor.querySelector('button').focus();
    openImageLightbox('/original.jpg', 'Original');
    editor.hidden = true;
    launcher.disabled = condition === 'disabled';
    if (condition === 'stale') ctx.state.evidenceEpoch++;
    expect(deferPhotoReturn(editor, launcher)).toBe(true);
    closeImageLightbox();
    expect(document.activeElement === launcher).toBe(condition === 'current');
    expect(document.activeElement.id === 'btn-add-resident').toBe(condition === 'disabled');
    expect(deferPhotoReturn(editor, launcher)).toBe(false);
  });

  it.each([
    'covered', 'clear', 'focus moved', 'scope changed', 'retired', 'wheel', 'pointerdown', 'touchstart', 'keydown', 'rebound'
  ])('adjusts only a covered current launcher: %s', condition => {
    vi.useFakeTimers();
    const ctx = setupUiContext();
    vi.spyOn(history, 'back').mockImplementation(() => {});
    const scroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    document.body.insertAdjacentHTML('beforeend', '<div id="legacy-profile-modal"><button>Save</button></div>');
    const launcher = document.getElementById('image-opener');
    const editor = document.getElementById('legacy-profile-modal');
    const hub = document.getElementById('toast-container');
    hub.append(document.createElement('div'));
    hub.getBoundingClientRect = () => new DOMRect(condition === 'clear' ? 400 : 20, 700, 300, 80);
    launcher.getBoundingClientRect = () => new DOMRect(30, 710, 270, 44);
    editor.firstChild.focus();
    openImageLightbox('/original.jpg', 'Original');
    editor.hidden = true;
    deferPhotoReturn(editor, launcher);
    closeImageLightbox();
    expect(document.activeElement).toBe(launcher);
    vi.advanceTimersToNextFrame();
    expect(scroll).not.toHaveBeenCalled();
    window.dispatchEvent(new PopStateEvent('popstate'));
    if (condition === 'focus moved') document.getElementById('close-lightbox').focus();
    if (condition === 'scope changed') ctx.state.evidenceEpoch++;
    if (condition === 'retired') launcher.disabled = true;
    if (condition === 'rebound') init(ctx);
    if (['wheel', 'pointerdown', 'touchstart', 'keydown'].includes(condition)) window.dispatchEvent(new Event(condition));
    const current = document.activeElement;
    vi.advanceTimersToNextFrame();
    expect(scroll).toHaveBeenCalledTimes(condition === 'covered' ? 1 : 0);
    expect(document.activeElement).toBe(current);
  });

  it('records source history before fixing the body and focusing the lightbox', () => {
    const ctx = setupUiContext();
    ctx.state.evidenceEpoch = 7;
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 320 });
    const opener = document.getElementById('image-opener');
    opener.focus();
    const pushState = history.pushState.bind(history);
    const push = vi.spyOn(history, 'pushState').mockImplementation((...args) => {
      expect(document.body.style.position).not.toBe('fixed');
      expect(document.activeElement).toBe(opener);
      expect(ctx.state.modalLocks.has('lightbox')).toBe(false);
      expect(window.scrollY).toBe(320);
      pushState(...args);
    });

    openImageLightbox('/photo.jpg', 'Synthetic original');

    expect(push).toHaveBeenCalledTimes(1);
    expect(history.state).toMatchObject({ lightboxOpen: true, lightboxUrl: '/photo.jpg', lightboxCaption: 'Synthetic original', evidenceEpoch: 7 });
    expect(document.body.style.top).toBe('-320px');
    expect(ctx.state.lockedBodyScrollY).toBe(320);
    expect(document.activeElement.id).toBe('close-lightbox');
  });

  it.each(['lightbox', 'lightbox-img', 'lightbox-caption'])('does not push history or lock the body when %s is missing', id => {
    const ctx = setupUiContext();
    document.getElementById(id).remove();
    init(ctx);
    const push = vi.spyOn(history, 'pushState');

    openImageLightbox('/photo.jpg', 'Synthetic original');

    expect(push).not.toHaveBeenCalled();
    expect(ctx.actions.openModal).not.toHaveBeenCalled();
    expect(ctx.state.modalLocks.size).toBe(0);
  });

  it('does not add history when media preparation fails', () => {
    const ctx = setupUiContext({ deps: { getActiveTabId: () => { throw new Error('Source unavailable'); } } });
    const push = vi.spyOn(history, 'pushState');

    expect(() => openImageLightbox('/photo.jpg', 'Synthetic original')).toThrow('Source unavailable');
    expect(push).not.toHaveBeenCalled();
    expect(ctx.state.modalLocks.size).toBe(0);
    expect(document.getElementById('lightbox').hidden).toBe(true);
  });

  it('does not add history when opening the modal fails', () => {
    const ctx = setupUiContext({ actions: { openModal: () => { throw new Error('Modal unavailable'); } } });
    const push = vi.spyOn(history, 'pushState');

    expect(() => openImageLightbox('/photo.jpg', 'Synthetic original')).toThrow('Modal unavailable');
    expect(push).not.toHaveBeenCalled();
    expect(ctx.state.modalLocks.size).toBe(0);
  });

  it('does not add history or a lock when the modal stays closed', () => {
    const ctx = setupUiContext({ actions: { openModal: vi.fn() } });
    const push = vi.spyOn(history, 'pushState');

    openImageLightbox('/photo.jpg', 'Synthetic original');

    expect(push).not.toHaveBeenCalled();
    expect(ctx.state.modalLocks.size).toBe(0);
    expect(document.getElementById('lightbox').hidden).toBe(true);
  });

  it('keeps the parent modal lock and focus when its lightbox closes', () => {
    const ctx = setupUiContext();
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 320 });
    lockBodyScroll('parent-modal');
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
    const opener = document.getElementById('image-opener');
    opener.focus();
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});

    openImageLightbox('/photo.jpg', 'Nested original');
    expect([...ctx.state.modalLocks]).toEqual(['parent-modal', 'lightbox']);
    expect(ctx.state.lockedBodyScrollY).toBe(320);
    closeImageLightbox();

    expect([...ctx.state.modalLocks]).toEqual(['parent-modal']);
    expect(document.body.style.position).toBe('fixed');
    expect(document.body.style.top).toBe('-320px');
    expect(document.body.style.overflow).toBe('hidden');
    expect(document.body.classList.contains('modal-open')).toBe(true);
    expect(document.activeElement).toBe(opener);
    expect(window.scrollTo).not.toHaveBeenCalled();
    expect(back).toHaveBeenCalledTimes(1);

    unlockBodyScroll('parent-modal');
    expect(window.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 320);
    expect(document.body.style.overflow).toBe('');
  });

  it('returns to the day log launcher if an approved save retired the photo opener', () => {
    document.body.insertAdjacentHTML('beforeend', '<button id="btn-caretaker-toggle">Day log</button><div id="caretaker-modal"><button id="save-note">Save</button></div>');
    document.getElementById('save-note').focus();
    vi.spyOn(history, 'back').mockImplementation(() => {});
    openImageLightbox('/original.jpg', 'Original');
    document.getElementById('caretaker-modal').hidden = true;
    closeImageLightbox();
    expect(document.activeElement.id).toBe('btn-caretaker-toggle');
  });
});
