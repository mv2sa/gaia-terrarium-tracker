import { renderIcon } from '../../../components.js';
import { keeperError } from './presentation.js';

const areas = ['settings', 'key', 'model', 'limit', 'enable'];
const node = (ctx, id) => ctx.deps.document.getElementById(id);

// Each action owns a stable polite status and alert. A failure never leaves a success-like notice.
export function setupStatus(ctx, message, error = false, area = 'settings') {
  const outcome = typeof message === 'string' ? { message } : message;
  for (const kind of ['status', 'error']) {
    const el = node(ctx, `keeper-${area}-${kind}`);
    const active = kind === (error ? 'error' : 'status') && Boolean(outcome.message);
    el.replaceChildren();
    if (active) {
      const summary = ctx.deps.document.createElement('span');
      summary.dataset.keeperOutcome = '';
      summary.textContent = outcome.message;
      el.append(summary);
      if (outcome.detail) {
        const details = ctx.deps.document.createElement('details');
        details.className = 'keeper-disclosure';
        const toggle = ctx.deps.document.createElement('summary'), copy = ctx.deps.document.createElement('p');
        toggle.textContent = 'Failure details';
        copy.textContent = outcome.detail;
        details.append(toggle, copy);
        el.append(details);
      }
    }
    el.hidden = !active;
  }
}

export function clearSetupFeedback(ctx) {
  for (const area of areas) setupStatus(ctx, '', false, area);
}

export function setupError(error, action, failure) {
  if (action === 'care-test' && ['REQUEST_TIMEOUT', 'TIMEOUT'].includes(error?.code)) {
    return { message: 'Care research test timed out. If a request was sent, the provider may still charge.', detail: 'No care sheet changed.' };
  }
  if (error?.code === 'MODEL_NOT_VALIDATED') return { message: 'Keeper AI could not be enabled. Test the saved model first.' };
  const message = keeperError(error);
  if (action === 'test' && (/TEST_FAILED|REJECT|SCHEMA|RESPONSE_INVALID|INVALID_RESPONSE|INVALID_EVIDENCE|SAFETY_POLICY|UNSUPPORTED_OUTPUT/.test(String(error?.code || '')) || message.includes('Reference: '))) {
    return { message: 'Response validation failed.',
      detail: `The synthetic response failed validation. This does not mean the saved key is invalid.${message.includes('Reference: ') ? ` ${message}` : ''}` };
  }
  return { message: action === 'test' ? 'Test could not complete.' : failure || 'Keeper AI settings could not be loaded.', detail: message };
}

export function preserveKeeperHeading(ctx) {
  // Shared Settings collapsibles preserve child nodes. Recover the same decorative glyph as static headings.
  const title = node(ctx, 'keeper-ai-settings-section').querySelector('.settings-section-title');
  if (!title || title.querySelector('[aria-hidden]')) return;
  title.innerHTML = `${renderIcon('keeper-ai')} Keeper AI`;
}

export function restoreSetupFocus(ctx, previousFocus) {
  const document = ctx.deps.document, root = node(ctx, 'keeper-ai-settings-section');
  if (!previousFocus?.isConnected || !root.contains(previousFocus) || root.classList.contains('collapsed')
    || document.querySelector('.system-dialog-modal:not([hidden])')) return;
  const hidden = previousFocus.closest('[hidden]');
  if (document.activeElement !== document.body && !(document.activeElement === previousFocus && hidden)) return;
  const target = hidden ? node(ctx, node(ctx, 'keeper-settings-controls').hidden ? 'keeper-settings-retry' : 'keeper-key-state') : previousFocus;
  if (!target.disabled) target.focus({ preventScroll: true });
}

export function setupViewport(ctx) {
  const window = ctx.deps.document.defaultView;
  return { x: window.scrollX, y: window.scrollY };
}

export function revealSetupOutcome(ctx, area, previousFocus, viewport) {
  const document = ctx.deps.document, window = document.defaultView;
  const root = node(ctx, 'keeper-ai-settings-section');
  if (area === 'settings' || !previousFocus?.isConnected || !root.contains(previousFocus)
    || root.classList.contains('collapsed') || root.closest('[hidden]')
    || document.querySelector('.system-dialog-modal:not([hidden])')
    || Math.abs(window.scrollY - viewport.y) > 1 || Math.abs(window.scrollX - viewport.x) > 1) return;
  const focus = previousFocus.closest('[hidden]') ? node(ctx, 'keeper-key-state') : previousFocus;
  if (document.activeElement !== focus || focus.closest('[hidden]')) return;
  const feedback = ['error', 'status'].map(kind => node(ctx, `keeper-${area}-${kind}`)).find(el => !el.hidden);
  const outcome = feedback?.querySelector('[data-keeper-outcome]');
  if (!outcome || outcome.closest('[hidden]')) return;
  const rect = outcome.getBoundingClientRect();
  if (!rect.height) return;
  const gap = parseFloat(window.getComputedStyle(outcome).fontSize) / 2;
  let top = gap;
  for (const overlay of document.querySelectorAll('.app-header, .control-panel, #demo-mode-ribbon')) {
    const box = overlay.getBoundingClientRect();
    if (['sticky', 'fixed'].includes(window.getComputedStyle(overlay).position) && box.top < window.innerHeight
      && box.bottom > 0 && box.left < rect.right && box.right > rect.left) top = Math.max(top, box.bottom + gap);
  }
  let bottom = window.innerHeight - gap;
  const toasts = document.querySelector('.toast-container');
  if (toasts?.childElementCount) {
    const box = toasts.getBoundingClientRect();
    if (box.height && box.left < rect.right && box.right > rect.left) bottom = Math.min(bottom, box.top - gap);
  }
  if (rect.top >= top && rect.bottom <= bottom) return;
  const action = focus.getBoundingClientRect();
  const box = feedback.getBoundingClientRect();
  const compact = box.height && !feedback.querySelector('details[open]') ? box : rect;
  const showCompact = Math.max(action.bottom, compact.bottom) - Math.min(action.top, compact.top) <= bottom - top;
  const target = showCompact ? compact : rect;
  const start = Math.min(action.top, target.top), end = Math.max(action.bottom, target.bottom);
  const fits = end - start <= bottom - top;
  const targetTop = fits ? start : target.top, targetBottom = fits ? end : target.bottom;
  const delta = targetBottom > bottom ? targetBottom - bottom : targetTop < top ? targetTop - top : 0;
  // Include the closed detail affordance when compact; never scroll through expanded diagnostics.
  if (delta) window.scrollBy({ top: delta, left: 0, behavior: 'instant' });
}
