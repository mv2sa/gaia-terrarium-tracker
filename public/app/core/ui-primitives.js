import { appState } from '../app-state.js';
import { renderIcon } from '../../components.js';
import * as lightboxCore from '../features/core/lightbox.js';
import { bindLightboxRecovery, hideLightboxFailure, prepareLightboxMedia } from './lightbox-recovery.js';

let activeCtx = null;
let lightbox = null;
let lightboxImg = null;
let lightboxCaption = null;
let toastContainer = null;

export function init(ctx) {
  activeCtx = ctx;
  lightbox = document.getElementById('lightbox');
  lightboxImg = document.getElementById('lightbox-img');
  lightboxCaption = document.getElementById('lightbox-caption');
  toastContainer = document.getElementById('toast-container');
  bindLightboxRecovery(ctx);
  return ctx;
}

function dep(name) {
  return activeCtx?.deps?.[name];
}

function action(name) {
  return activeCtx?.actions?.[name];
}

function call(name, ...args) {
  const fn = dep(name) || action(name);
  return typeof fn === 'function' ? fn(...args) : undefined;
}

function state() {
  return activeCtx?.state || appState;
}

function showToast(message, type = 'info') {
  const override = typeof window !== 'undefined' ? window.showToast : null;
  const registeredAction = activeCtx?.actions?.showToast;
  if (typeof override === 'function' && override !== showToast && override !== registeredAction) {
    return override(message, type);
  }
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;

  let iconName = 'info';
  if (type === 'success') iconName = 'check-circle';
  if (type === 'error') iconName = 'x-circle';
  if (type === 'warning') iconName = 'warning';
  const icon = document.createElement('span');
  icon.innerHTML = renderIcon(iconName);
  const text = document.createElement('span');
  text.textContent = String(message || '');
  toast.append(icon, text);
  toastContainer.appendChild(toast);

  // Auto remove toast
  setTimeout(() => {
    toast.style.animation = 'slideIn 0.3s reverse forwards';
    setTimeout(() => toast.remove(), 300);
  }, 4000);
}

function lockBodyScroll(lockId) {
  const currentState = state();
  if (currentState.modalLocks.size === 0) {
    currentState.lockedBodyScrollY = window.scrollY || document.documentElement.scrollTop || 0;
    document.body.style.top = `-${currentState.lockedBodyScrollY}px`;
    document.body.style.position = 'fixed';
    document.body.style.width = '100%';
    document.body.style.overflow = 'hidden';
  }
  currentState.modalLocks.add(lockId);
  document.body.classList.add('modal-open');
}

function unlockBodyScroll(lockId) {
  const currentState = state();
  currentState.modalLocks.delete(lockId);
  if (currentState.modalLocks.size === 0) {
    document.body.classList.remove('modal-open');
    document.body.style.position = '';
    document.body.style.top = '';
    document.body.style.width = '';
    document.body.style.overflow = '';
    window.scrollTo(0, currentState.lockedBodyScrollY);
    currentState.lockedBodyScrollY = 0;
  }
}

// Read a CSS custom property (theme variable) from the current document, with a fallback.
function readThemeColor(varName, fallback) {
  try {
    const value = getComputedStyle(document.body).getPropertyValue(varName).trim();
    return value || fallback;
  } catch (_) {
    return fallback;
  }
}

// Convert a #rrggbb hex color into an rgba() string with the given alpha. Non-hex inputs
// (already rgba/hsl/named) are returned unchanged so callers can pass them through safely.
function hexToRgba(hex, alpha) {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!match) return hex;
  const int = parseInt(match[1], 16);
  return `rgba(${(int >> 16) & 255}, ${(int >> 8) & 255}, ${int & 255}, ${alpha})`;
}

// Monotonic token for the most recent media request. setLightboxMedia replaces the element's
// onload/onerror handlers on every call; this token additionally makes any callback captured from
// a superseded request a no-op if it is invoked later (including tests that hold a callback).
let lightboxMediaRequestId = 0;

function lightboxShell() {
  return document.getElementById('lightbox-image-shell');
}

// Media recovery helpers live in lightbox-recovery.js and expect a ctx whose deps carry the
// document; build that view once here instead of repeating the spread at every call site.
function recoveryCtx() {
  return { ...activeCtx, deps: { ...activeCtx.deps, document } };
}

// A purely decorative placeholder shown while the original decodes. It is aria-hidden because the
// visible photo itself (and the #lightbox-media-status alert on failure) already carries the
// meaning; announcing "loading" here would duplicate that or read as a second status.
function lightboxLoadingEl() {
  const shell = lightboxShell();
  if (!shell) return null;
  let el = shell.querySelector('.lightbox-media-loading');
  if (!el) {
    el = document.createElement('div');
    el.className = 'lightbox-media-loading';
    el.setAttribute('aria-hidden', 'true');
    const spinner = document.createElement('span');
    spinner.className = 'spinner';
    el.appendChild(spinner);
    shell.appendChild(el);
  }
  return el;
}

function showLightboxLoading() {
  const shell = lightboxShell();
  const el = lightboxLoadingEl();
  if (el) el.hidden = false;
  // aria-busy marks the image shell as updating. The spinner is aria-hidden and the failure alert
  // stays the only live announcement, so this adds state without duplicating either.
  if (shell) shell.setAttribute('aria-busy', 'true');
}

function hideLightboxLoading() {
  const shell = lightboxShell();
  if (!shell) return;
  const el = shell.querySelector('.lightbox-media-loading');
  if (el) el.hidden = true;
  shell.removeAttribute('aria-busy');
}

// Fully reset the viewer's media state: cancel any pending fetch and drop the previous original so
// it can never keep painting into the next open. Used on close and at the start of every open.
function clearLightboxMedia() {
  lightboxMediaRequestId += 1;
  if (lightboxImg) {
    lightboxImg.onload = null;
    lightboxImg.onerror = null;
    lightboxImg.hidden = true;
    lightboxImg.removeAttribute('src');
  }
  hideLightboxLoading();
}

function setLightboxMedia(url) {
  prepareLightboxMedia(recoveryCtx());
  const shell = lightboxShell();
  const existingPlaceholder = shell?.querySelector('.lightbox-camera-unavailable');
  if (existingPlaceholder) existingPlaceholder.remove();

  const requestId = ++lightboxMediaRequestId;
  if (!lightboxImg) return;

  // Clear the previous original before requesting the new one: an <img> keeps painting its old src
  // until the replacement decodes, which is exactly the stale-photo flash this guards against.
  lightboxImg.onload = null;
  lightboxImg.onerror = null;
  lightboxImg.hidden = true;
  lightboxImg.removeAttribute('src');

  showLightboxLoading();

  const settle = reveal => {
    if (requestId !== lightboxMediaRequestId) return;
    if (reveal) {
      lightboxImg.onload = null;
      lightboxImg.onerror = null;
      lightboxImg.hidden = false;
      // A successful current load supersedes any failure text a late, superseded error raised.
      hideLightboxFailure(recoveryCtx());
    }
    hideLightboxLoading();
  };

  lightboxImg.onload = () => settle(true);
  // A failed load is handled by the shared recovery flow; here we only drop the loading state and
  // keep onload attached so the current original can still reveal if it arrives after a stale
  // error from a superseded request.
  lightboxImg.onerror = () => settle(false);
  lightboxImg.src = url || '#';

  // An already-complete cached original is revealed immediately, without an extra loading flash.
  if (lightboxImg.complete && lightboxImg.naturalWidth > 0) settle(true);
}

let lightboxTriggerElement = null;

function focusImageLightbox() {
  if (!lightbox?.contains(document.activeElement)) lightboxTriggerElement = document.activeElement;
  document.getElementById('close-lightbox')?.focus({ preventScroll: true });
}

function restoreLightboxFocus() {
  if (lightboxTriggerElement?.isConnected) lightboxTriggerElement.focus({ preventScroll: true });
  lightboxTriggerElement = null;
}

function openImageLightbox(url, caption) {
  if (!lightbox || !lightboxImg || !lightboxCaption) return;
  setLightboxMedia(url);
  lightboxCaption.textContent = caption;
  lightbox.dataset.imageUrl = url || '';
  call('openModal', 'lightbox');
  if (lightbox.hidden) return;

  // Capture the source entry's scroll before fixing the body resets the viewport to zero.
  const params = new URLSearchParams(window.location.search);
  const date = params.get('date') || state().selectedDate;
  const tab = params.get('tab') || call('getActiveTabId');
  const historyState = lightboxCore.buildLightboxHistoryState(date, tab, url, caption);
  historyState.evidenceEpoch = state().evidenceEpoch || 0;
  history.pushState(historyState, '');
  lockBodyScroll('lightbox');
  focusImageLightbox();
}

function closeImageLightbox() {
  call('closeModal', 'lightbox');
  unlockBodyScroll('lightbox');
  lightbox.dataset.imageUrl = '';
  // Drop the last original so a stale src cannot flash into the next open.
  clearLightboxMedia();
  restoreLightboxFocus();
  const shouldGoBack = lightboxCore.shouldCloseLightboxViaHistoryBack(history.state);
  if (shouldGoBack) {
    state().isInternalLightboxClose = true;
    history.back();
  }
}

export {
  showToast,
  lockBodyScroll,
  unlockBodyScroll,
  readThemeColor,
  hexToRgba,
  setLightboxMedia,
  clearLightboxMedia,
  focusImageLightbox,
  restoreLightboxFocus,
  openImageLightbox,
  closeImageLightbox
};
