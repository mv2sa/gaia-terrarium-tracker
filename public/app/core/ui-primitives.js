import { appState } from '../app-state.js';
import { canFocus, renderIcon } from '../../components.js';
import * as lightboxCore from '../features/core/lightbox.js';
import { captureRecordActor } from '../features/evidence/record-actor.js';
import { bindLightboxRecovery, hideLightboxFailure, prepareLightboxMedia } from './lightbox-recovery.js';

let activeCtx = null;
let lightbox = null;
let lightboxImg = null;
let lightboxCaption = null;
let toastContainer = null;
let toastLayout;
let pendingReveal;
let pendingEditorReturn;
let lightboxTrigger = null;
let lightboxMediaRequestId = 0;
const pendingNotices = new Set();
const MAX_PENDING_NOTICES = 8;

export function init(ctx) {
  toastLayout?.dispose();
  pendingReveal?.abort();
  pendingEditorReturn?.abort();
  for (const retire of pendingNotices) retire();
  activeCtx = ctx;
  releasePhotoEditors();
  lightboxTrigger?.cancelReturn?.();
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

// A job can be replaced without changing accounts or enclosures. Check its
// ownership in addition to the normal notice scope on both pending frames.
export function showScopedToast(port, message, type, current) {
  if (!current()) return;
  if (port !== showToast || toastOverride()) return port?.(message, type);
  return renderToast(message, type, true, current);
}

export function exposedLiveRegion(status) {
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
  // Revealing a populated region does not guarantee an announcement.
  const wasExposed = exposedLiveRegion(status);
  const previous = status?.lastChild;
  publish();
  if (port !== showToast || toastOverride()) { port?.(message, type); return; }
  const local = wasExposed && status.lastChild !== previous && status.textContent.trim() && exposedLiveRegion(status);
  // The publisher can retire just this message if its action becomes invalid.
  return renderToast(message, type, !local);
}

function captureNoticeScope() {
  const ctx = activeCtx;
  const sameActor = captureRecordActor(ctx);
  const enclosure = ctx?.state?.activeTerrarium;
  const epoch = ctx?.state?.evidenceEpoch;
  return () => sameActor() && enclosure === ctx?.state?.activeTerrarium && epoch === ctx?.state?.evidenceEpoch;
}

// Allow a rendering opportunity with an empty status before its first polite
// update. Each pending toast owns its frames. Alerts have native initial-content
// announcement semantics and bypass the queue.
function publishPoliteToast(toast, text, message, ownsResult = () => true) {
  const hub = toast.parentElement;
  const sameScope = captureNoticeScope();
  let frame;
  function current() {
    return pendingNotices.has(retire) && toast.parentElement === hub && text.parentElement === toast &&
      !text.hasChildNodes() && sameScope() && ownsResult() && exposedLiveRegion(toast);
  }
  function retire() {
    cancelAnimationFrame(frame);
    pendingNotices.delete(retire);
    removeToast(toast, hub);
  }
  // Hidden tabs may suspend frames indefinitely. Only unpublished polite
  // notices compete for these slots; never shorten a displayed result.
  if (pendingNotices.size >= MAX_PENDING_NOTICES) pendingNotices.values().next().value();
  pendingNotices.add(retire);
  frame = requestAnimationFrame(() => {
    if (!current()) return retire();
    frame = requestAnimationFrame(() => {
      if (!current()) return retire();
      pendingNotices.delete(retire);
      publishToast(toast, text, message);
    });
  });
  return retire;
}

function renderToast(message, type, announce, ownsResult) {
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
  watchToastFocus(toastContainer);
  const value = String(message || '');
  if (value && announce && type !== 'error') {
    revealNewestToast(toastContainer);
    return publishPoliteToast(toast, text, value, ownsResult);
  }
  const hub = toastContainer;
  publishToast(toast, text, value);
  return () => removeToast(toast, hub);
}

function toastOverlap(target, hub, field = target) {
  const box = target.getBoundingClientRect(), stack = hub.getBoundingClientRect();
  const style = getComputedStyle(field);
  const ring = Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset) || 0);
  if (box.right + ring <= stack.left || box.left >= stack.right + ring ||
      box.top >= stack.bottom + ring || box.bottom + ring <= stack.top) return 0;
  const gap = Math.max(ring, parseFloat(style.getPropertyValue('--space-2')) || 0);
  return Math.max(0, Math.ceil(box.bottom + gap - stack.top));
}

function resetToastSpace(hub) {
  hub.style.removeProperty('max-block-size');
  hub.style.removeProperty('bottom');
  hub.style.removeProperty('inline-size');
  hub.style.removeProperty('inset-inline-end');
  hub.removeAttribute('data-toast-docked');
}

// Walk up from the bottom of the viewport to the first free interval
// that can show the newest item. Older notices scroll inside that interval.
function toastInterval(boxes, top, bottom, gap, newest) {
  for (const box of boxes.filter(rect => rect.height).sort((a, b) => b.bottom - a.bottom)) {
    if (box.top - gap >= bottom) continue;
    const start = Math.max(top, box.bottom + gap);
    if (bottom - start >= newest) return { start, bottom };
    bottom = Math.min(bottom, box.top - gap);
  }
  if (bottom - top >= newest) return { start: top, bottom };
}

function alignPanelToast(hub, row, field) {
  const bounds = row.getBoundingClientRect();
  if (!bounds.width) return false;
  const style = getComputedStyle(hub);
  hub.style.inlineSize = `${bounds.width}px`;
  hub.style.insetInlineEnd = style.direction === 'rtl' ? `${bounds.left}px` : `calc(100% - ${bounds.right}px)`;
  const before = [...document.querySelectorAll('[data-toast-before]')].map(el => el.getBoundingClientRect());
  if (!before.some(box => box.height)) return false;
  const edge = Math.max(...before.map(box => box.bottom));
  const rowStyle = getComputedStyle(row);
  const gap = parseFloat(rowStyle.getPropertyValue('--space-2')) || 0;
  const minimum = parseFloat(rowStyle.getPropertyValue('--space-1')) || gap;
  const margin = parseFloat(style.getPropertyValue('--space-5')) || 0;
  const height = () => Math.max(hub.lastElementChild.offsetHeight, Math.ceil(hub.lastElementChild.getBoundingClientRect().height));
  const bottom = window.innerHeight - margin;
  const top = Math.max(margin, ...[...document.querySelectorAll('.app-header, .control-panel')]
    .filter(el => getComputedStyle(el).position === 'sticky').map(el => el.getBoundingClientRect().bottom + gap));
  const focus = field && !hub.contains(field) ? [(field.closest('label') || field).getBoundingClientRect()] : [];
  const warnings = [...document.querySelectorAll('[data-toast-warning]')].map(el => el.getBoundingClientRect());
  const controls = [...document.querySelectorAll('[data-toast-avoid]')].map(el => el.getBoundingClientRect());
  const priority = [...focus, row.parentElement.getBoundingClientRect(), ...warnings];
  // Constraining a stack can introduce a classic scrollbar and wrap
  // the last line. Refit once with the narrower measured text column.
  function place(newest) {
    const inset = Math.max(minimum, Math.min(gap, (bounds.top - edge - newest) / 2));
    const end = Math.min(bottom, bounds.top - inset);
    const start = Math.max(top, edge + inset);
    const dock = end - start >= newest && focus.every(box => box.bottom + gap <= start || box.top - gap >= end);
    const space = dock ? { start, bottom: end } :
      toastInterval([...priority, ...before, ...controls], top, bottom, gap, newest) ||
      toastInterval([...priority, ...before], top, bottom, gap, newest) ||
      toastInterval(priority, top, bottom, gap, newest);
    if (!space) return false;
    hub.toggleAttribute('data-toast-docked', dock);
    hub.style.bottom = `calc(100dvh - ${space.bottom}px)`;
    hub.style.maxBlockSize = `${space.bottom - space.start}px`;
    return true;
  }
  if (!place(height())) return false;
  const wrapped = height();
  if (wrapped <= hub.clientHeight || place(wrapped)) return true;
  resetToastSpace(hub);
  return false;
}

function fitToastSpace(hub, field) {
  const target = field.closest('label') || field;
  const overlap = toastOverlap(target, hub, field);
  if (!overlap) return;
  const below = hub.clientHeight - overlap;
  const newest = hub.lastElementChild.offsetHeight;
  if (below >= newest) {
    hub.style.maxBlockSize = `min(${below}px, calc(100dvh - 2 * var(--space-5)))`;
    return;
  }
  // A single notice may cover a control near the bottom. Move the stack
  // above it instead of moving the page, an editor or the user's focus.
  const gap = parseFloat(getComputedStyle(field).getPropertyValue('--space-2')) || 0;
  const edge = Math.floor(target.getBoundingClientRect().top - gap);
  const above = edge - parseFloat(getComputedStyle(hub).bottom);
  if (above >= newest) {
    hub.style.bottom = `calc(100dvh - ${edge}px)`;
    hub.style.maxBlockSize = `${above}px`;
  }
}

// Native date inputs can delegate reverse Tab to their picker button without
// matching :focus-visible on the input itself.
function keyboardTarget(field) {
  return field?.matches(':focus-visible, input[type="date"]');
}

// Scroll just the stack. Keep the newest arrival in view on publication,
// but preserve a deliberate scroll to older notices during focus changes.
function revealNewestToast(hub, focusChanged = false, restored = false) {
  const older = focusChanged && hub.scrollHeight - hub.clientHeight - hub.scrollTop > 1;
  const position = hub.scrollTop;
  resetToastSpace(hub);
  const field = document.activeElement;
  const avoid = document.querySelector('[data-toast-clearance]');
  if (avoid && !avoid.closest('[hidden]') && !alignPanelToast(hub, avoid, field === document.body ? null : field)) {
    fitToastSpace(hub, avoid);
  }
  if ((restored || keyboardTarget(field)) && !hub.contains(field) && toastOverlap(field.closest('label') || field, hub, field)) {
    // Keyboard access takes priority if both regions cannot fit.
    resetToastSpace(hub);
    fitToastSpace(hub, field);
  }
  hub.scrollTop = older ? position : hub.scrollHeight - Math.max(hub.clientHeight, hub.lastElementChild.offsetHeight);
}

function watchToastFocus(hub) {
  if (toastLayout?.hub === hub && toastLayout.current()) return;
  toastLayout?.dispose();
  const current = captureNoticeScope();
  const row = document.querySelector('[data-toast-clearance]');
  const observer = row && window.ResizeObserver ? new ResizeObserver(onReflow) : null;
  if (observer) observer.observe(row.parentElement.parentElement);
  let frame;
  function dispose() {
    observer?.disconnect();
    cancelAnimationFrame(frame);
    document.removeEventListener('focusin', onFocus);
    window.removeEventListener('resize', onReflow);
    window.removeEventListener('scroll', onReflow);
    resetToastSpace(hub);
    toastLayout = null;
  }
  function onReflow() {
    if (!current() || !hub.isConnected || !hub.childElementCount) return dispose();
    revealNewestToast(hub, true);
  }
  function onFocus({ target }) {
    cancelAnimationFrame(frame);
    if (hub.contains(target)) return;
    frame = requestAnimationFrame(() => {
      if (toastLayout?.dispose !== dispose) return;
      if (!current() || !hub.isConnected || !hub.childElementCount) return dispose();
      if (document.activeElement === target && !pendingReveal && keyboardTarget(target)) {
        revealNewestToast(hub, true);
      }
    });
  }
  toastLayout = { hub, current, dispose };
  document.addEventListener('focusin', onFocus);
  window.addEventListener('resize', onReflow);
  window.addEventListener('scroll', onReflow);
}

function removeToast(toast, hub) {
  toast.remove();
  if (toastLayout?.hub === hub && (!hub.isConnected || !hub.childElementCount)) toastLayout.dispose();
}

function publishToast(toast, text, value) {
  text.textContent = value;
  const hub = toast.parentElement;
  revealNewestToast(hub);
  setTimeout(() => {
    if (!toast.isConnected || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return removeToast(toast, hub);
    toast.style.animation = 'slideIn 0.3s reverse forwards';
    setTimeout(() => removeToast(toast, hub), 300);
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
  const access = state().photoAccessEpoch;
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
    if (!current() || access !== state().photoAccessEpoch) {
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
  const tab = ctx.deps?.getActiveTabId?.();
  const sameActor = captureRecordActor(ctx);
  return () => sameActor() && tab === ctx.deps?.getActiveTabId?.() && activeTerrarium === ctx.state.activeTerrarium &&
    selectedDate === ctx.state.selectedDate && evidenceEpoch === (ctx.state.evidenceEpoch || 0);
}

const photoEditors = '#resident-weight-modal, #resident-notes-modal, #resident-lifecycle-modal, #caretaker-modal, #legacy-profile-modal';

function focusImageLightbox() {
  if (document.querySelector('#system-dialog-modal:not([hidden])')) return;
  pendingReveal?.abort();
  if (!lightboxTrigger) {
    const element = document.activeElement;
    const layers = [...document.querySelectorAll(photoEditors)].filter(canFocus);
    lightboxTrigger = { element, layers, current: captureLightboxScope() };
  }
  // Document-level traps yield separately. Inert also excludes scheduled
  // recovery focus and native tab stops until the viewer releases this layer.
  if (!lightboxTrigger.editors) {
    lightboxTrigger.editors = lightboxTrigger.layers.filter(editor => !editor.matches('#caretaker-modal, #legacy-profile-modal'));
    for (const editor of lightboxTrigger.editors) editor.inert = true;
  }
  document.getElementById('close-lightbox')?.focus({ preventScroll: true });
}

function releasePhotoEditors() {
  for (const editor of lightboxTrigger?.editors || []) editor.inert = false;
}

// An editor can finish a request and close below the viewer. Its launcher
// belongs to that same return chain, not to a later opening or recipient.
export function deferPhotoReturn(editor, launcher, ctx = activeCtx) {
  if (lightboxTrigger?.layers.includes(editor)) {
    lightboxTrigger.launcher = launcher;
    return true;
  }
  // A save can close the editor while a confirmation still covers it, even
  // if Back has cancelled a queued photo. Only the final prompt releases focus.
  const prompt = document.querySelector('#system-dialog-modal:not([hidden])');
  if (!prompt || !ctx?.state) return !!document.querySelector('#lightbox:not([hidden])');
  pendingEditorReturn?.abort();
  const controller = new AbortController();
  pendingEditorReturn = controller;
  const current = captureLightboxScope(ctx);
  prompt.addEventListener('system-dialog-closed', () => {
    pendingEditorReturn = null;
    const active = document.activeElement;
    if (!current() || !prompt.isConnected || !prompt.hidden ||
        (active !== document.body && canFocus(active)) || lightboxTrigger ||
        [...document.querySelectorAll('[aria-modal="true"], #lightbox')].some(canFocus)) return;
    restorePhotoTarget({ current, launcher, layers: [editor] }, null, false);
  }, { once: true, signal: controller.signal });
  return true;
}

function photoReturnTargets(trigger, editor) {
  const current = trigger.current();
  if (editor) return [
    current && editor.contains(trigger.element) && trigger.element,
    editor.querySelector('#weight-title, #notes-title, #caretaker-modal-title, #resident-lifecycle-modal-close, #legacy-profile-modal-close'),
    editor.querySelector('.lifecycle-modal-card[tabindex]'),
    ...editor.querySelectorAll('button:not(:disabled)')
  ];
  if (!current) return [];
  const activeTab = document.querySelector('.tab-btn.active');
  const heading = document.getElementById(`${activeTab?.dataset.tab}-heading`);
  const fallback = trigger.layers.at(-1)?.id === 'caretaker-modal' ? 'btn-caretaker-toggle' : 'btn-add-resident';
  const targets = trigger.layers.length ? [trigger.launcher, document.getElementById(fallback)] : [trigger.element];
  return [...targets, heading, activeTab];
}

// Escape schedules history.back(); a frame can run before its popstate.
// Restore focus immediately, but reveal the launcher only after traversal.
function revealPhotoLauncher(element, trigger, waitForBack) {
  pendingReveal?.abort();
  const controller = new AbortController();
  pendingReveal = controller;
  const { signal } = controller;
  signal.addEventListener('abort', () => { pendingReveal = null; }, { once: true });
  for (const event of ['pointerdown', 'wheel', 'touchstart', 'keydown', 'focusin']) {
    window.addEventListener(event, () => controller.abort(), { signal, capture: true, passive: true });
  }
  const reveal = () => requestAnimationFrame(() => {
    if (signal.aborted) return;
    controller.abort();
    if (document.activeElement !== element || lightboxTrigger || !trigger.current() || !canFocus(element)) return;
    element.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    const hub = document.getElementById('toast-container');
    if (!hub?.childElementCount) return;
    resetToastSpace(hub);
    const correction = toastOverlap(element, hub);
    const topInset = Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
    if (correction && element.getBoundingClientRect().top - correction > topInset) {
      window.scrollBy({ top: correction, behavior: 'instant' });
    }
    // Scrolling can be clamped, or a full stack can leave no room above it.
    // Refit against the actual final geometry even if no scroll event fired.
    revealNewestToast(hub, true, true);
  });
  if (waitForBack === true) window.addEventListener('popstate', reveal, { once: true, signal });
  else reveal();
}

function restoreLightboxFocus(waitForBack = false) {
  const trigger = lightboxTrigger;
  if (!trigger) return;
  const prompt = document.querySelector('#system-dialog-modal:not([hidden])');
  if (prompt) {
    prompt.addEventListener('system-dialog-closed', restoreLightboxFocus, { once: true });
    trigger.cancelReturn = () => prompt.removeEventListener('system-dialog-closed', restoreLightboxFocus);
    return;
  }
  releasePhotoEditors();
  lightboxTrigger = null;
  // Chromium can still report focus on the just-hidden viewer's Close button.
  const owner = document.activeElement?.closest('[role="dialog"], dialog[open]');
  if (owner && owner !== lightbox && canFocus(document.activeElement)) return;
  if (document.querySelector('.benchmark-modal:not([hidden]), .onboarding-overlay:not([hidden])')) return;
  const editor = [...document.querySelectorAll(photoEditors)].findLast(canFocus);
  restorePhotoTarget(trigger, editor, waitForBack);
}

function restorePhotoTarget(trigger, editor, waitForBack) {
  for (const element of photoReturnTargets(trigger, editor)) {
    if (!canFocus(element) || element.checkVisibility?.() === false) continue;
    element.focus({ preventScroll: true });
    if (document.activeElement !== element) continue;
    if (editor) element.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    else if (trigger.layers.length || element !== trigger.element) revealPhotoLauncher(element, trigger, waitForBack);
    break;
  }
}

function openImageLightbox(url, caption) {
  if (!lightbox || !lightboxImg || !lightboxCaption || document.querySelector('#system-dialog-modal:not([hidden])')) return;
  // The compatibility entry point can also be called without a click. After a
  // denial, require a matching reference from a newly acquired source.
  const access = state().photoAccessEpoch || 0;
  if (access && ![...document.querySelectorAll('[data-photo-epoch]')].some(({ dataset }) =>
    dataset.photoEpoch === String(access) && (dataset.evidenceOriginal || dataset.cameraUrl) === url && dataset.caption === caption)) return;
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
  historyState.terrarium = state().activeTerrarium;
  historyState.photoAccessEpoch = access;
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
  const shouldGoBack = lightboxCore.shouldCloseLightboxViaHistoryBack(history.state);
  restoreLightboxFocus(shouldGoBack);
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
