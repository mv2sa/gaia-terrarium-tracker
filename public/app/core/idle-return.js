import { blockingReasons, registerUnloadGuard } from './unload-guard.js';
import { isSemanticTextControl, trimAsciiWhitespace } from './form-validation.js';

const IDLE_MS = 4 * 60 * 60 * 1000;

let appLastInteraction = Date.now();

function markAppActivity(time = Date.now()) {
  appLastInteraction = typeof time === 'function' ? time() : time;
}

export function isAppIdle(now = Date.now, maxIdleMs = IDLE_MS) {
  const current = typeof now === 'function' ? now() : now;
  return current - appLastInteraction > maxIdleMs;
}

// Preserve even the original encoding/order of unrelated query parameters and the fragment.
export function withoutDate(href) {
  const [address, ...fragment] = href.split('#');
  const index = address.indexOf('?');
  if (index < 0) return href;
  const query = address.slice(index + 1).split('&').filter(part => {
    try { return decodeURIComponent(part.split('=')[0].replaceAll('+', ' ')) !== 'date'; }
    catch { return true; }
  }).join('&');
  return address.slice(0, index) + (query ? `?${query}` : '') + (fragment.length ? `#${fragment.join('#')}` : '');
}

export function reloadBlocked(ctx, doc = document, win = window) {
  const state = ctx.state;
  if (ctx.deps.anySettingsFormDirty?.() || state.caretakerDrafts?.size || state.pendingSettingsWrites?.size
    || state.dataProtectionBusy || state.pendingBrowserWrites || state.modalLocks?.size
    || [...(state.reloadBlockers || [])].some(blocked => blocked())) return true;
  if (doc.querySelector('[data-note-dirty="true"]')) return true;
  if ([...doc.querySelectorAll('[role="dialog"], dialog[open], [aria-modal="true"]')]
    .some(el => !el.closest('[hidden]') && win.getComputedStyle(el).display !== 'none')) return true;
  return blockingReasons().length > 0;
}

const originals = new Map();
const drafts = new Map();
const DRAFT_OWNERS = new Set(['settings', 'sensors', 'generic-field', 'weights', 'backup-restore', 'reports', 'residents', 'observations', 'timelapse']);
const DRAFT_LIFECYCLES = new Set(['edit', 'review', 'loading', 'confirming', 'active', 'idle']);

const value = el => ['checkbox', 'radio'].includes(el.type) ? el.checked : el.value;

// The app trims leading/trailing ASCII whitespace on focusout and then dispatches `input`
// (bindAppWhitespaceNormalization). Comparing raw strings would therefore record a draft -- and
// block every refresh -- for a control the user only tapped into, with no edit at all. Compare
// the way the app normalizes, so a normalization is never mistaken for unsaved work.
const comparable = el => {
  const current = value(el) ?? el.textContent;
  return (typeof current === 'string' && isSemanticTextControl(el)) ? trimAsciiWhitespace(current) : current;
};

function pruneDrafts() {
  for (const el of [...drafts.keys()]) {
    if (!originals.has(el)) { drafts.delete(el); continue; }
    if (comparable(el) === originals.get(el)) drafts.delete(el);
    else if (el.type === 'file' && !el.files?.length) drafts.delete(el);
  }
  return drafts.size;
}

// Self-healing: prune before reporting, so a draft can never outlive a value that matches
// semantically (after the app normalizes the control, or re-saves it).
export function hasUnsavedDrafts() {
  return pruneDrafts() > 0;
}

function fieldRole(el) {
  const tag = el?.tagName?.toUpperCase();
  const type = String(el?.type || '').toLowerCase();
  if (tag === 'TEXTAREA' || el?.isContentEditable) return 'textarea';
  if (tag === 'SELECT') return 'select';
  if (['checkbox', 'radio'].includes(type)) return 'checkbox';
  if (['number', 'range'].includes(type)) return 'number';
  if (['date', 'datetime-local', 'month', 'time', 'week'].includes(type)) return 'schedule';
  return ['text', 'search', 'url', 'tel', 'email', 'password'].includes(type) ? 'text' : 'unknown';
}

function draftDetails() {
  pruneDrafts();
  const el = [...drafts.keys()].find(field => originals.has(field) && comparable(field) !== originals.get(field));
  if (!el) return null;
  const owner = DRAFT_OWNERS.has(el.dataset?.draftOwner) ? el.dataset.draftOwner : 'generic-field';
  const lifecycle = DRAFT_LIFECYCLES.has(el.dataset?.draftLifecycle) ? el.dataset.draftLifecycle : 'edit';
  return { owner, reason: 'draft-present', fieldRole: fieldRole(el), lifecycle };
}

export function releaseFieldDrafts(container) {
  if (!container || typeof container.contains !== 'function') return;
  for (const el of [...drafts.keys()]) {
    if (container === el || container.contains(el)) {
      drafts.delete(el);
      originals.delete(el);
    }
  }
  for (const el of [...originals.keys()]) {
    if (container === el || container.contains(el)) {
      originals.delete(el);
    }
  }
}

registerUnloadGuard('unsaved-field-draft', () => hasUnsavedDrafts(), draftDetails);

export function bindIdleReturn(ctx, { doc = document, win = window, now = Date.now,
  reload = () => {
    const target = withoutDate(win.location.href);
    win.history.replaceState(win.history.state, '', target);
    if (win.location.href !== target) {
      win.location.replace(target);
    } else {
      win.location.reload();
    }
  }
} = {}) {
  let lastInteraction = now();
  markAppActivity(lastInteraction);
  let pending = false;
  let reloading = false;
  let timer;
  originals.clear();
  drafts.clear();
  const field = el => el?.matches?.('input, textarea, select, [contenteditable="true"]')
    && !['date-select', 'terrarium-switcher'].includes(el.id)
    && !el.closest('#baseline-form, #config-form, #terrarium-branding-form, #sensor-assignment-body, #caretaker-modal, #overview-reading-form, #legacy-profile-modal, #resident-weight-modal, #resident-notes-modal, #live-monitor-mode-form, #live-camera-form')
    && el.dataset.dirtyIgnore !== 'true';
  // Attribute an event to the control it concerns. `closest` is deliberately not used: a <label>
  // that wraps a checkbox is the control's *ancestor*, so a label-mediated toggle would otherwise
  // be missed.
  const resolveField = target => (field(target) ? target : null);
  const resolveInteractedField = target => {
    if (!target) return null;
    if (field(target)) return target;
    const nested = target.matches?.('label') ? target.querySelector('input, textarea, select, [contenteditable="true"]') : null;
    return field(nested) ? nested : null;
  };
  // Remember a control's value the moment the user is about to interact with it, so the later
  // input/change compares against what the user actually started from.
  const capture = event => {
    const el = resolveInteractedField(event.target);
    if (el && !originals.has(el)) originals.set(el, comparable(el));
  };
  const edit = event => {
    const el = resolveField(event.target);
    if (!el) return;
    // No captured starting value means the user never interacted with this control: it was filled
    // by browser/extension autofill, a restored form value, or another feature's programmatic
    // dispatch. With no baseline there is nothing to compare against, so it cannot be proven to
    // hold unsaved work. Treating it as a draft would block beforeunload/idle refresh forever,
    // because no later value can ever clear it.
    if (!originals.has(el)) return;
    if (comparable(el) !== originals.get(el)) drafts.set(el, comparable(el));
    else drafts.delete(el);
  };
  const check = () => {
    win.clearTimeout(timer);
    timer = null;
    if (!pending || doc.hidden || reloading) return;
    pruneDrafts();
    // Detached unfinished controls remain protected; a form reset explicitly discards them.
    if (drafts.size || reloadBlocked(ctx, doc, win)) {
      timer = win.setTimeout(check, 1000);
      return;
    }
    reloading = true;
    reload();
  };
  const returned = (force = false) => {
    if (doc.hidden) { win.clearTimeout(timer); timer = null; return; }
    if (now() - lastInteraction > IDLE_MS) pending = true;
    if (pending && !reloading) {
      if (force && !drafts.size && !reloadBlocked(ctx, doc, win)) {
        win.clearTimeout(timer);
        timer = null;
        check();
      } else if (!timer) {
        timer = win.setTimeout(check, 1000);
      }
    }
  };
  const refocus = () => returned(true);
  const interaction = event => {
    if (!event.isTrusted) return;
    returned(false);
    lastInteraction = now();
    markAppActivity(lastInteraction);
  };
  const reset = event => {
    const container = event.target;
    for (const el of [...originals.keys()]) {
      if (container === el || container.contains?.(el)) {
        drafts.delete(el);
        originals.delete(el);
      }
    }
  };
  const interactions = ['pointerdown', 'pointermove', 'keydown', 'input', 'change', 'wheel'];
  for (const type of interactions) doc.addEventListener(type, interaction, { capture: true, passive: true });
  doc.addEventListener('focusin', capture);
  doc.addEventListener('beforeinput', capture);
  doc.addEventListener('pointerdown', capture, true);
  doc.addEventListener('keydown', capture, true);
  doc.addEventListener('input', edit);
  doc.addEventListener('change', edit);
  doc.addEventListener('reset', reset);
  doc.addEventListener('visibilitychange', refocus);
  win.addEventListener('focus', refocus);
  win.addEventListener('pageshow', refocus);
  return () => {
    win.clearTimeout(timer);
    for (const type of interactions) doc.removeEventListener(type, interaction, true);
    doc.removeEventListener('focusin', capture);
    doc.removeEventListener('beforeinput', capture);
    doc.removeEventListener('pointerdown', capture, true);
    doc.removeEventListener('keydown', capture, true);
    doc.removeEventListener('input', edit);
    doc.removeEventListener('change', edit);
    doc.removeEventListener('reset', reset);
    doc.removeEventListener('visibilitychange', refocus);
    win.removeEventListener('focus', refocus);
    win.removeEventListener('pageshow', refocus);
    drafts.clear();
    originals.clear();
  };
}
