import { experimentalRecoveryAuthorityVerified, hasSelectiveRestoreRecoveryPointer } from '../../core/experimental-access.js';
import { captureRecordActor } from '../evidence/record-actor.js';
import { describeRestoreError, RESTORE_PHASE_COPY } from './restore-copy.js';
import { isSameRestoreArchive, readRestorePointer } from './restore-session.js';

// A missing POST target gives no settlement evidence. Keep this alert separate
// from a missing status GET, which has its own recovery and focus handling.
export function showMissingPost(el, error, finishing) {
  if (error?.status !== 404 || error.code !== 'RESTORE_JOB_NOT_FOUND') return false;
  showErrorDisplay(el, {
    kind: 'interrupted',
    heading: 'Restore job not found',
    message: finishing ? 'Restore completion could not be verified.' : 'Restore outcome unknown. Earlier files may already be written.'
  });
  el.errorBanner?.setAttribute('data-missing-post', '');
  el.output.textContent = finishing
    ? 'Finish restore still needs completion evidence. Editing stays paused. Do not reapply.\n\nFinishing records completion only; it does not upload, decrypt, or reapply the archive.'
    : 'Do not reapply.';
  return true;
}

export function missingPostHelp(el) {
  if (el.errorBanner?.hasAttribute('data-unverified-apply')) return 'Do not reapply.';
  if (!el.errorBanner?.hasAttribute('data-missing-post')) return null;
  return el.refresh.disabled || el.refresh.hidden
    ? 'Wait until the status check is available.'
    : 'Use Refresh restore status to check the same restore.';
}

export function showPostError(el, error, job, phase) {
  if (job && showMissingPost(el, error, job.completion_pending)) return;
  const info = error?.kind ? error : describeRestoreError({ status: error?.status || 0 }, { code: error?.code || '' });
  const preview = phase === 'preview';
  if (!preview && (error?.safeCopy !== true || error.unreadableSuccess || error.kind === 'generic')) {
    showErrorDisplay(el, { kind: 'interrupted', heading: 'Restore outcome unknown',
      message: 'Earlier files may already be written.' });
    el.errorBanner?.setAttribute('data-unverified-apply', '');
    el.output.textContent = 'The restore result could not be verified.';
    return;
  }
  const message = error?.safeCopy === true ? error.message : 'The staged archive could not be verified. Refresh status before continuing.';
  el.output.textContent = preview ? `Restore preview unavailable. ${message}` : `Restore did not complete. ${message}`;
  showErrorDisplay(el, { ...info, message: !preview && info.kind === 'conflict' ? '' : message });
}

export function showErrorDisplay(el, info) {
  if (!el.errorBanner) return;
  const kind = info?.kind || 'generic';
  el.errorBanner.dataset.kind = kind;
  if (el.errorHeading) el.errorHeading.textContent = info?.heading || 'Restore needs attention';
  if (el.errorMessage) el.errorMessage.textContent = info?.message || '';
  if (el.errorNext) {
    el.errorNext.textContent = info?.nextStep || '';
    el.errorNext.hidden = !info?.nextStep;
  }
  el.errorBanner.hidden = false;
  if (el.materialFields) {
    el.materialFields.classList.toggle('restore-material-highlight', info?.needsMaterial === true);
    if (info?.needsMaterial === true) el.materialFields.scrollIntoView?.({ block: 'nearest' });
  }
}

export function clearErrorDisplay(el) {
  if (el.errorBanner) {
    el.errorBanner.hidden = true;
    el.errorBanner.removeAttribute('data-missing-post');
    el.errorBanner.removeAttribute('data-unverified-apply');
    delete el.errorBanner.dataset.kind;
    if (el.errorHeading) el.errorHeading.textContent = '';
    if (el.errorMessage) el.errorMessage.textContent = '';
    if (el.errorNext) { el.errorNext.textContent = ''; el.errorNext.hidden = true; }
  }
  el.materialFields?.classList.remove('restore-material-highlight');
}

export function setProgressDisplay(el, phase, percent = null, detail = '') {
  if (!el.progress) return;
  if (!phase || phase === 'idle') {
    el.progress.hidden = true;
    if (el.progressLabel) el.progressLabel.textContent = '';
    if (el.progressDetail) el.progressDetail.textContent = '';
    if (el.progressBar) el.progressBar.value = 0;
    return;
  }
  if (el.progressLabel) el.progressLabel.textContent = RESTORE_PHASE_COPY[phase] || RESTORE_PHASE_COPY.idle;
  if (el.progressDetail) el.progressDetail.textContent = detail;
  if (el.progressBar) {
    if (typeof percent === 'number') el.progressBar.value = Math.max(0, Math.min(100, percent));
    else el.progressBar.removeAttribute('value');
  }
  el.progress.hidden = false;
}

// A result belongs to this view. It is never work, a recovery pointer or permission
// to start a job. A gate repaint can outlive the status request that produced it.
const results = new WeakMap();
const CHECKING = 'Checking restore status…';

export function hasRestoreResult(ctx) {
  return results.get(ctx.state.stagedBackupRestore)?.() === true;
}

export function restoreOutputExposed(output) {
  return output.isConnected && !output.closest('[hidden], [inert], [aria-hidden="true"], [aria-live="off"]') &&
    output.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false;
}

// A viewport intersection alone includes text behind sticky navigation.
// Require both ends of the message to be readable, including after zoom.
function readablePause(output) {
  const doc = output.ownerDocument;
  if (!restoreOutputExposed(output) || !doc.elementFromPoint) return false;
  const range = doc.createRange();
  range.selectNodeContents(output);
  const rect = range.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  return [rect.left + 1, rect.right - 1].every(x =>
    [rect.top + 1, rect.bottom - 1].every(y => output.contains(doc.elementFromPoint(x, y))));
}

// Use the same sticky bounds and outward rounding as retention review. A
// positive distance reveals the lower edge; a negative one clears the header.
function focusBounds(button, win) {
  const box = button.getBoundingClientRect();
  const style = win.getComputedStyle(button);
  const ring = Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset) || 0);
  let top = 0;
  for (const bar of button.ownerDocument.querySelectorAll('.app-header, .control-panel')) {
    if (!['sticky', 'fixed'].includes(win.getComputedStyle(bar).position)) continue;
    const rect = bar.getBoundingClientRect();
    if (rect.left < box.right && rect.right > box.left && rect.top < win.innerHeight) top = Math.max(top, rect.bottom);
  }
  const start = box.top - ring - top;
  const end = box.bottom + ring - win.innerHeight;
  return {
    delta: start < 0 ? Math.floor(start) : Math.max(0, Math.ceil(end)),
    fits: box.height > 0 && box.height + 2 * ring <= win.innerHeight - top,
    geometry: [top, box.top, box.height, ring, win.innerHeight].join(',')
  };
}

function foreground(doc) {
  return !doc.hidden && doc.hasFocus() &&
    ![...doc.querySelectorAll('dialog[open], [aria-modal="true"]')].some(restoreOutputExposed);
}

// Refresh follows size changes while paused. A recovery expansion instead
// gets one bounded settlement, with no persistent observer or focus change.
function trackRestoreFocus(button, expansion) {
  const doc = button.ownerDocument;
  const win = doc.defaultView;
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  const size = () => [win.innerWidth, win.innerHeight, win.getComputedStyle(doc.documentElement).fontSize].join(',');
  const eligible = () => doc.activeElement === button && button.matches(':enabled:focus-visible') &&
    restoreOutputExposed(button) && foreground(doc);
  let baseline;
  let pending;
  let enter = false;
  function cancel() {
    enter = false;
    baseline = null;
    if (pending) win.cancelAnimationFrame(pending.frame);
    pending = null;
    if (expansion) listeners.abort();
  }
  function remember() {
    if (!eligible() || !doc.elementFromPoint) return;
    const bounds = focusBounds(button, win);
    const box = button.getBoundingClientRect();
    if (bounds.fits && !bounds.delta && [box.top + 2, box.bottom - 2].every(y =>
      button.contains(doc.elementFromPoint(box.left + box.width / 2, y)))) baseline = size();
  }
  function settle(request) {
    if (pending !== request) return;
    if (!eligible() || !request.current() || ++request.frames > 90) return cancel();
    const bounds = focusBounds(button, win);
    const moving = doc.getAnimations?.().some(animation => animation.transitionProperty &&
      animation.effect?.target?.closest('.app-header, .control-panel, .settings-subpage-shell, #data-protection-section'));
    if (moving || request.geometry !== bounds.geometry || request.stable < 3) {
      request.stable = !moving && request.geometry === bounds.geometry ? request.stable + 1 : 0;
      request.geometry = bounds.geometry;
      request.frame = win.requestAnimationFrame(() => settle(request));
      return;
    }
    cancel();
    if (bounds.fits && bounds.delta) win.scrollBy({ top: bounds.delta, behavior: 'instant' });
    if (!expansion) remember();
  }
  function update(current) {
    if ((!baseline && !current) || pending) return;
    if (!eligible()) return cancel();
    if (!current && size() === baseline) {
      if (focusBounds(button, win).delta) cancel();
      return;
    }
    const request = { frames: 0, current: current || (() => true) };
    pending = request;
    request.frame = win.requestAnimationFrame(() => settle(request));
  }
  if (!expansion) {
    button.addEventListener('focus', remember, options);
    button.addEventListener('keydown', event => {
      enter = event.isTrusted && event.key === 'Enter' && !event.repeat && !!baseline && eligible();
    }, options);
    button.addEventListener('keyup', () => { enter = false; }, options);
  }
  button.addEventListener('blur', cancel, options);
  win.addEventListener('blur', cancel, { signal: listeners.signal });
  win.addEventListener('pagehide', cancel, options);
  for (const event of ['pointerdown', 'touchstart', 'wheel', 'visibilitychange']) doc.addEventListener(event, cancel, options);
  doc.addEventListener('keydown', event => {
    if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', 'Tab'].includes(event.key) ||
        (event.key === ' ' && !button.matches('input'))) cancel();
  }, options);
  remember();
  if (expansion) {
    if (baseline) update(expansion);
    else cancel();
  }
  return { update, retry: () => enter && eligible(), cancel, dispose() { cancel(); listeners.abort(); } };
}

function ownsFocus(ctx, model, doc) {
  const { job, generation } = model;
  const { evidenceEpoch, activeTerrarium } = ctx.state;
  const sameActor = captureRecordActor(ctx);
  const pointer = () => {
    try { return readRestorePointer(doc.defaultView.localStorage); }
    catch { return null; }
  };
  const saved = pointer();
  const samePointer = () => {
    const next = pointer();
    return saved ? isSameRestoreArchive(job, saved) && isSameRestoreArchive(saved, next) &&
      saved.mode === next.mode && saved.completion_pending === next.completion_pending : !next;
  };
  return () => ctx.state.stagedBackupRestore === model && model.job === job && model.generation === generation &&
    ctx.state.activeTerrarium === activeTerrarium && ctx.state.evidenceEpoch === evidenceEpoch &&
    sameActor() && ctx.state.auth?.role === 'owner' && experimentalRecoveryAuthorityVerified(ctx) && samePointer();
}

// Sample before the recovery-only layout disappears. The control can be
// inside the Owner prompt or the staged job's own material and action rows.
export function preserveRestoreFocus(ctx, section) {
  const model = ctx.state.stagedBackupRestore;
  const control = section.ownerDocument.activeElement;
  if (!model?.job || model.job.missing || !section.contains(control) || !control.closest(
    '#backup-key-confirmation, [data-existing-restore], .restore-audit-actions'
  )) return;
  const current = ownsFocus(ctx, model, section.ownerDocument);
  if (!current()) return;
  trackRestoreFocus(control, () => section.dataset.experimentalState === 'on' && section.contains(control) && current());
}

// Only a missing-job result explains the pause itself. Keep both text nodes
// stable as the disclosure, viewport and Settings navigation change.
function followPause(output, hold, currentCopy, focus) {
  const win = output.ownerDocument.defaultView;
  let active = true;
  let frame;
  const update = () => {
    if (!active) return;
    focus.update();
    const covered = output.textContent === currentCopy() && !hold.querySelector('button') && readablePause(output);
    if (covered === hold.hasAttribute('aria-hidden')) return;
    if (covered) hold.setAttribute('aria-hidden', 'true');
    else hold.removeAttribute('aria-hidden');
  };
  const schedule = () => {
    if (!active || frame !== undefined) return;
    frame = win.requestAnimationFrame(() => { frame = undefined; update(); });
  };
  win.addEventListener('scroll', schedule, true);
  win.addEventListener('resize', schedule);
  const resize = win.ResizeObserver && new win.ResizeObserver(schedule);
  resize?.observe(output);
  resize?.observe(output.ownerDocument.body);
  const observer = new win.MutationObserver(update);
  const attributeFilter = ['hidden', 'inert', 'aria-hidden', 'aria-live', 'class', 'style'];
  for (let node = output; node; node = node.parentElement) {
    observer.observe(node, { attributeFilter, childList: true });
  }
  observer.observe(hold, { childList: true });
  update();
  return () => {
    active = false;
    focus.dispose();
    win.removeEventListener('scroll', schedule, true);
    win.removeEventListener('resize', schedule);
    if (frame !== undefined) win.cancelAnimationFrame(frame);
    resize?.disconnect();
    observer.disconnect();
    hold.removeAttribute('aria-hidden');
  };
}

export function syncRestoreHelp(section, enabled) {
  if (!section) return;
  const first = section.hasAttribute('data-restore-notice');
  const help = section.querySelector(':scope > .section-desc-spaced, :scope > .settings-section-content > .section-desc-spaced');
  if (help) help.hidden = !enabled || first;
  const limit = section.querySelector('[data-uploads-unavailable]');
  if (limit) limit.hidden = first;
}

function watchRetryIntent(button) {
  const doc = button.ownerDocument;
  const intent = new AbortController();
  if (doc.activeElement !== button || !foreground(doc)) intent.abort();
  doc.defaultView.addEventListener('blur', () => intent.abort(), { signal: intent.signal });
  for (const type of ['pointerdown', 'keydown', 'focusin', 'wheel', 'touchstart', 'visibilitychange']) {
    doc.addEventListener(type, () => intent.abort(), { capture: true, signal: intent.signal });
  }
  return intent;
}

// A repeated read temporarily shortens the warning and disables its button.
// Reserve the original height and return only focus lost to that disable.
function reserveRetry({ output, refresh }, job, currentFocus, keyboard) {
  const doc = output.ownerDocument;
  const height = output.getBoundingClientRect().height;
  const previous = output.style.minHeight;
  if (height) output.style.minHeight = `${height}px`;
  const intent = watchRetryIntent(refresh);
  return current => {
    const restore = !intent.signal.aborted && current === job && current.missing;
    intent.abort();
    if (height) output.style.minHeight = previous;
    if (!restore || !currentFocus() || !foreground(doc) || refresh.disabled || !restoreOutputExposed(refresh)) return;
    if (doc.activeElement === doc.body) refresh.focus({ preventScroll: true });
    if (keyboard && doc.activeElement === refresh) return currentFocus;
  };
}

const REPLACED = 'The saved restore changed. Reload the page to check the new archive.';

export function createReplacementNotice(recovery) {
  const doc = recovery.ownerDocument;
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'btn secondary small';
  const check = 'Check and reload workspace';
  let intent;
  let displayed;
  let result;

  function clear() {
    intent?.abort();
    intent = displayed = result = null;
    if (button.isConnected) button.remove();
  }

  function sync(review, disabled, busy) {
    const offered = Boolean(review.raw);
    const message = result || review.message || REPLACED;
    const losing = doc.activeElement === button && (!offered || disabled) && foreground(doc);
    if (busy && losing) intent ??= watchRetryIntent(button);
    if (offered && displayed !== review.raw) button.textContent = check;
    displayed = review.raw;
    if (offered) {
      if (!button.isConnected) recovery.replaceChildren(`${message} `, button);
      button.disabled = disabled;
    } else if (recovery.textContent !== message) recovery.textContent = message;
    if (busy) return;
    const restore = intent ? !intent.signal.aborted && foreground(doc) : losing;
    intent?.abort();
    intent = null;
    if (!restore || !restoreOutputExposed(recovery) || ![doc.body, button].includes(doc.activeElement)) return;
    if (offered && !disabled) button.focus();
    else {
      recovery.tabIndex = -1;
      recovery.focus();
    }
  }

  function accepts(review, disabled) {
    if (!button.isConnected || button.disabled) return false;
    if (review.raw && review.raw === displayed && !disabled) return true;
    sync(review, disabled, false);
    if (review.raw && !disabled) button.textContent = 'Saved restore changed again. Check again';
    return false;
  }

  return { button, sync, clear, accepts, leave: () => intent?.abort(), released(message) { result = `${message} ${REPLACED}`; } };
}

export function createRestoreNotice(ctx, ports, model, el) {
  const section = el.output.closest('#data-protection-section');
  const regular = ports.document.getElementById('experimental-backup-regular-controls');
  const actions = el.refresh.closest('.restore-audit-actions');
  const row = el.file.closest('.data-protection-row');
  let checking = false;
  let stopFollowing;
  let pauseCopy;
  let finishRetry;
  let focus;

  function endRetry(current) {
    const finish = finishRetry;
    finishRetry = null;
    return finish?.(current);
  }

  function setChecking(value) {
    checking = value;
    if (value && model.job?.missing) {
      finishRetry ??= reserveRetry(el, model.job, ownsFocus(ctx, model, el.refresh.ownerDocument), focus?.retry());
    }
  }

  function showWayfinding() {
    endRetry();
    stopTracking();
  }

  function stopTracking() {
    stopFollowing?.();
    stopFollowing = null;
    focus = null;
  }

  // Keep the original polite node and button listeners. Move them only at a
  // transition, ahead of the camera review, and restore normal preview order.
  function place(first) {
    if (!section || !regular || !actions || section.hasAttribute('data-restore-notice') === first) return;
    section.toggleAttribute('data-restore-notice', first);
    el.output.classList.toggle('experimental-recovery-notice', first);
    if (first) regular.before(el.output, actions);
    else {
      el.accountingWarning.before(el.output);
      el.recovery.after(actions);
    }
    syncRestoreHelp(section, ports.isExperimentalEnabled());
  }

  function clear() {
    showWayfinding();
    if (!results.delete(model)) return;
    el.output.textContent = '';
    place(false);
  }

  function result(message) {
    const { state } = ctx;
    const { activeTerrarium, evidenceEpoch } = state;
    const generation = state.experimentalFeatures?.identityGeneration;
    const sameActor = captureRecordActor(ctx);
    checking = false;
    place(true);
    el.output.textContent = message;
    results.set(model, () => {
      if (!model.job && sameActor() && ports.currentRole() === 'owner' && state.activeTerrarium === activeTerrarium &&
          state.evidenceEpoch === evidenceEpoch && state.experimentalFeatures?.identityGeneration === generation &&
          !hasSelectiveRestoreRecoveryPointer(ctx) && el.output.textContent === message) return experimentalRecoveryAuthorityVerified(ctx);
      clear();
      return false;
    });
  }

  function sync(holdNotice) {
    const { job, busy } = model;
    if (el.errorBanner?.hasAttribute('data-unverified-apply')) {
      const action = el.refresh.disabled || el.refresh.hidden
        ? 'Wait until the status check is available.' : 'Refresh status for this same staged restore before continuing.';
      const copy = `The restore result could not be verified. ${action}`;
      if (el.output.textContent !== copy) el.output.textContent = copy;
    }
    if (!busy) {
      checking = false;
      if (!job?.missing) endRetry();
      if (!job?.missing && el.output.textContent === CHECKING) el.output.textContent = 'Restore status could not be verified.';
    }
    const leading = checking || job?.missing || (job?.coldPointer && !job.status) || hasRestoreResult(ctx);
    if (checking || !job?.missing) stopTracking();
    place(Boolean(leading));
    if (row) row.hidden = Boolean(checking || job?.missing || (leading && !ports.isExperimentalEnabled()));
    if (!leading) return false;
    if (!checking && !job?.missing) return true;
    const paused = 'Settings editing is paused for restore. See Data & Support.';
    if (holdNotice.isConnected && holdNotice.textContent !== paused) holdNotice.textContent = paused;
    const subject = job?.completion_pending ? 'Finish restore still needs completion evidence.' : 'Restore outcome unknown.';
    const retry = el.refresh.disabled || el.refresh.hidden ? '' : ' Use Refresh restore status to check again.';
    const copy = checking ? CHECKING : `${subject} Editing stays paused. Do not reapply.${retry}`;
    if (el.output.textContent !== copy) el.output.textContent = copy;
    const retryFocus = !busy && endRetry(job);
    if (!checking && holdNotice.isConnected) {
      pauseCopy = copy;
      focus ??= trackRestoreFocus(el.refresh);
      if (retryFocus) focus.update(retryFocus);
      stopFollowing ??= followPause(el.output, holdNotice, () => pauseCopy, focus);
    }
    return true;
  }

  function leave() {
    focus?.cancel();
    endRetry();
    if (!results.has(model)) return;
    clear();
    ctx.actions?.syncExperimentalIdentity?.();
  }

  return { result, clear, sync, leave, showWayfinding, setChecking };
}
