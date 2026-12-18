import { blockingReasons } from './unload-guard.js';
import {
  bindFieldDrafts,
  hasUnsavedDrafts,
  releaseFieldDrafts,
  markFieldDraftsClean,
  resolveDraftPolicy,
  draftDetails
} from './field-drafts.js';

export {
  hasUnsavedDrafts,
  releaseFieldDrafts,
  markFieldDraftsClean,
  resolveDraftPolicy,
  draftDetails
};

const APP_IDLE_MS = 4 * 60 * 60 * 1000;
const DOCUMENT_RELOAD_IDLE_MS = 12 * 60 * 60 * 1000;

let appLastInteraction = Date.now();

function markAppActivity(time = Date.now()) {
  appLastInteraction = typeof time === 'function' ? time() : time;
}

export function isAppIdle(now = Date.now, maxIdleMs = APP_IDLE_MS) {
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
  if (ctx.deps?.anySettingsFormDirty?.() || state?.caretakerDrafts?.size || state?.pendingSettingsWrites?.size
    || state?.dataProtectionBusy || state?.retentionWriteBusy || state?.pendingBrowserWrites || state?.modalLocks?.size
    || [...(state?.reloadBlockers || [])].some(blocked => blocked())) return true;
  if (doc.querySelector('[data-note-dirty="true"]')) return true;
  if ([...doc.querySelectorAll('[role="dialog"], dialog[open], [aria-modal="true"]')]
    .some(el => !el.closest('[hidden]') && win.getComputedStyle(el).display !== 'none')) return true;
  return blockingReasons().length > 0;
}

export function bindIdleReturn(ctx, {
  doc = document,
  win = window,
  now = Date.now,
  rendered,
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

  const unbindFieldDrafts = bindFieldDrafts({ doc, win, rendered });

  const check = () => {
    win.clearTimeout(timer);
    timer = null;
    if (!pending || doc.hidden || reloading) return;
    // Detached unfinished controls remain protected; a form reset explicitly discards them.
    if (hasUnsavedDrafts() || reloadBlocked(ctx, doc, win)) {
      timer = win.setTimeout(check, 1000);
      return;
    }
    reloading = true;
    reload();
  };
  const returned = (force = false) => {
    if (doc.hidden) { win.clearTimeout(timer); timer = null; return; }
    if (now() - lastInteraction > DOCUMENT_RELOAD_IDLE_MS) pending = true;
    if (pending && !reloading) {
      if (force && !hasUnsavedDrafts() && !reloadBlocked(ctx, doc, win)) {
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
    if (!event.isTrusted || reloading) return;
    lastInteraction = now();
    markAppActivity(lastInteraction);
    pending = false;
    win.clearTimeout(timer);
    timer = null;
    returned(false);
  };
  const interactions = ['pointerdown', 'pointermove', 'keydown', 'input', 'change', 'wheel'];
  for (const type of interactions) doc.addEventListener(type, interaction, { capture: true, passive: true });
  doc.addEventListener('visibilitychange', refocus);
  win.addEventListener('focus', refocus);
  win.addEventListener('pageshow', refocus);
  return () => {
    win.clearTimeout(timer);
    for (const type of interactions) doc.removeEventListener(type, interaction, true);
    doc.removeEventListener('visibilitychange', refocus);
    win.removeEventListener('focus', refocus);
    win.removeEventListener('pageshow', refocus);
    unbindFieldDrafts?.();
  };
}
