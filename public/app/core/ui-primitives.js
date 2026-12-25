import { appState } from '../app-state.js';
import { renderIcon } from '../../components.js';
import * as lightboxCore from '../features/core/lightbox.js';
import { captureRecordActor } from '../features/evidence/record-actor.js';
import { bindLightboxRecovery, hideLightboxFailure, prepareLightboxMedia } from './lightbox-recovery.js';

let activeCtx = null;
let lightbox = null;
let lightboxImg = null;
let lightboxCaption = null;
let toastContainer = null;
let lightboxTrigger = null;
let lightboxMediaRequestId = 0;
let pendingNotices = new AbortController();

export function init(ctx) {
  pendingNotices.abort();
  pendingNotices = new AbortController();
  activeCtx = ctx;
  releasePhotoEditors();
  lightboxTrigger = null;
  lightboxMediaRequestId++;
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

function toastOverride() {
  const override = typeof window !== 'undefined' ? window.showToast : null;
  if (typeof override === 'function' && override !== showToast && override !== action('showToast')) return override;
}

function showToast(message, type = 'info') {
  const override = toastOverride();
  if (override) return override(message, type);
  renderToast(message, type, true);
}

function exposedLiveRegion(status) {
  if (!status?.isConnected || status.ownerDocument !== document ||
      !status.matches('[role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"]') ||
      status.closest('[hidden], [inert], [aria-hidden="true"], [aria-live="off"]')) return false;
  for (let el = status; el; el = el.parentElement) {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.contentVisibility === 'hidden' || style.opacity === '0') return false;
  }
  return status.checkVisibility?.() !== false;
}

// The caller pairs two presentations of one result. Only a fresh local
// publication can own the announcement; never deduplicate unrelated messages.
export function showStatusToast(port, status, message, type, publish) {
  const previous = status?.lastChild;
  publish();
  if (port === showToast && !toastOverride() && status?.lastChild !== previous && status?.textContent.trim() && exposedLiveRegion(status)) {
    renderToast(message, type, false);
  } else {
    port?.(message, type);
  }
}

// Allow a rendering opportunity with an empty status before its first polite
// update. Each toast owns its frames; an unrelated or repeated message cannot
// cancel it. Alerts have native initial-content announcement semantics.
function publishPoliteToast(toast, text, message) {
  const signal = pendingNotices.signal;
  const hub = toast.parentElement;
  const ctx = activeCtx;
  const sameActor = captureRecordActor(ctx);
  const enclosure = ctx?.state?.activeTerrarium;
  const epoch = ctx?.state?.evidenceEpoch;
  let frame;
  function current() {
    return !signal.aborted && toast.parentElement === hub && text.parentElement === toast &&
      !text.hasChildNodes() && sameActor() && enclosure === ctx?.state?.activeTerrarium &&
      epoch === ctx?.state?.evidenceEpoch && exposedLiveRegion(toast);
  }
  function retire() {
    cancelAnimationFrame(frame);
    signal.removeEventListener('abort', retire);
    toast.remove();
  }
  signal.addEventListener('abort', retire, { once: true });
  frame = requestAnimationFrame(() => {
    if (!current()) return retire();
    frame = requestAnimationFrame(() => {
      signal.removeEventListener('abort', retire);
      if (!current()) return retire();
      text.textContent = message;
    });
  });
  return retire;
}

function renderToast(message, type, announce) {
  if (!toastContainer?.isConnected) toastContainer = document.getElementById('toast-container');
  if (!toastContainer) {
    toastContainer = document.createElement('div');
    toastContainer.id = toastContainer.className = 'toast-container';
    document.body.append(toastContainer);
  }
  if (type === 'danger') type = 'error';
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  if (announce) toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
  else toast.setAttribute('aria-hidden', 'true');

  let iconName = 'info';
  if (type === 'success') iconName = 'check-circle';
  if (type === 'error') iconName = 'x-circle';
  if (type === 'warning') iconName = 'warning';
  const icon = document.createElement('span');
  icon.innerHTML = renderIcon(iconName);
  const text = document.createElement('span');
  toast.append(icon, text);
  toastContainer.appendChild(toast);
  const value = String(message || '');
  const retire = value && announce && type !== 'error' ? publishPoliteToast(toast, text, value) : null;
  if (!retire) text.textContent = value;

  // Auto remove toast
  setTimeout(() => {
    if (retire && !text.textContent) return retire();
    if (!toast.isConnected) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return toast.remove();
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
  if (!currentState.modalLocks.delete(lockId)) return;
  if (currentState.modalLocks.size === 0) {
    const hasOverlay = [...document.querySelectorAll('[aria-modal="true"], .system-dialog-modal')]
      .some(el => !el.closest('[hidden]'));
    if (!hasOverlay) {
      document.body.classList.remove('modal-open');
    }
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
  if (lightboxCaption) lightboxCaption.textContent = '';
  if (lightbox) lightbox.dataset.imageUrl = '';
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
  const current = captureLightboxScope();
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
    if (!current()) {
      clearLightboxMedia();
      return;
    }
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

export function captureLightboxScope(ctx = activeCtx) {
  const { activeTerrarium, selectedDate, evidenceEpoch = 0 } = ctx.state;
  const sameActor = captureRecordActor(ctx);
  return () => sameActor() && activeTerrarium === ctx.state.activeTerrarium &&
    selectedDate === ctx.state.selectedDate && evidenceEpoch === (ctx.state.evidenceEpoch || 0);
}

function focusImageLightbox() {
  if (document.querySelector('#system-dialog-modal:not([hidden])')) return;
  if (!lightbox?.contains(document.activeElement)) {
    lightboxTrigger = { element: document.activeElement, current: captureLightboxScope() };
  }
  // Document-level traps yield separately. Inert also excludes scheduled
  // recovery focus and native tab stops until the viewer releases this layer.
  if (lightboxTrigger && !lightboxTrigger.editors) {
    lightboxTrigger.editors = [...document.querySelectorAll(
      ':is(#resident-weight-modal, #resident-notes-modal, #resident-lifecycle-modal):not([hidden], [inert])'
    )];
    for (const editor of lightboxTrigger.editors) editor.inert = true;
  }
  document.getElementById('close-lightbox')?.focus({ preventScroll: true });
}

function releasePhotoEditors() {
  for (const editor of lightboxTrigger?.editors || []) editor.inert = false;
}

function restoreLightboxFocus() {
  const trigger = lightboxTrigger;
  releasePhotoEditors();
  lightboxTrigger = null;
  if (!trigger || document.querySelector('#system-dialog-modal:not([hidden])')) return;
  // Chromium can still report focus on the just-hidden viewer's Close button.
  const owner = document.activeElement?.closest('[role="dialog"], dialog[open]');
  if (owner && owner !== lightbox && !owner.closest('[hidden], [inert]')) return;
  // Redaction can replace the focused field while its editor is inert. Resolve
  // the surviving editor's current title only after releasing that layer.
  const editor = trigger.editors?.find(node => node.isConnected && !node.hidden);
  if (!trigger.current() || !trigger.element?.isConnected) {
    editor?.querySelector('#weight-title, #notes-title')?.focus();
    return;
  }
  // An approved save may have closed the day editor beneath the photograph.
  const element = trigger.element?.closest('#caretaker-modal[hidden]')
    ? document.getElementById('btn-caretaker-toggle') : trigger.element;
  if (element?.isConnected && !element.closest('[hidden], [inert], :disabled, [aria-hidden="true"]') &&
      element.checkVisibility?.({ visibilityProperty: true }) !== false) {
    element.focus({ preventScroll: true });
    // A keyboard target can be outside the editor after a wheel scroll. Reveal
    // it only in a layer we released, preserving ordinary page return positions.
    if (document.activeElement === element && trigger.editors?.some(editor => editor.contains(element))) {
      element.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  }
}

function openImageLightbox(url, caption) {
  if (!lightbox || !lightboxImg || !lightboxCaption || document.querySelector('#system-dialog-modal:not([hidden])')) return;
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
