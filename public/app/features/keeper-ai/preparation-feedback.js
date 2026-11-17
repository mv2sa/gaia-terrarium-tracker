import { keeperPreparationError } from './presentation.js';
import { actionViewport, renderReviewError, revealReviewFeedback, stillAtAction } from './review-feedback.js';

const node = (ctx, id) => ctx.deps.document.getElementById(id);

export function renderPreparationError(ctx, error) {
  const feedback = keeperPreparationError(error);
  renderReviewError(ctx, feedback.message, { outcome: 'Could not prepare review.',
    recovery: feedback.reload && typeof ctx.state.keeperReview.ports.reloadSavedReport === 'function' });
}

// This action reloads retained evidence only. It never retries preparation or sends a turn.
export async function reloadPreparationReport(ctx, button) {
  const v = ctx.state.keeperReview, ports = v.ports;
  if (v.busy || v.prepared || v.preparationReload || button.disabled || !ports.reloadSavedReport) return;
  const c = { ...ports.getReportContext() }, identity = ports.getIdentityKey();
  if (c.blocked || ports.getActiveTabId() !== 'tab-reports' || (!c.demo && !ports.canUseProvider())) return;
  const request = { controller: new AbortController() };
  const lease = actionViewport(ctx, 'reload');
  v.preparationReload = request;
  button.disabled = true; button.setAttribute('aria-busy', 'true');
  node(ctx, 'keeper-prepare').disabled = true;
  const working = node(ctx, 'keeper-working');
  working.textContent = 'Reloading the saved report. Nothing is being sent to a provider.'; working.hidden = false;
  revealReviewFeedback(ctx, working, lease);
  const current = () => v.preparationReload === request && !request.controller.signal.aborted
    && identity === ports.getIdentityKey() && (c.demo || ports.canUseProvider()) && ports.getActiveTabId() === 'tab-reports'
    && ['scopeId', 'epoch', 'demo', 'blocked'].every(key => c[key] === ports.getReportContext()[key]);
  try {
    const loaded = await ports.reloadSavedReport({ scopeId: c.scopeId, signal: request.controller.signal });
    if (!current()) return;
    if (loaded !== true) throw new Error('Saved report reload not confirmed');
    const stayed = stillAtAction(ctx, lease);
    renderReviewError(ctx, '');
    working.textContent = 'Saved report reloaded. Check the report and availability above before choosing Prepare review again. Your question and notes choice are unchanged.';
    working.hidden = false;
    if (node(ctx, 'keeper-prepare-form').hidden) node(ctx, 'keeper-review').append(node(ctx, 'keeper-action-feedback'));
    if (stayed) {
      const focus = node(ctx, node(ctx, 'keeper-prepare-form').hidden ? 'keeper-review-heading' : 'keeper-prepare');
      focus.disabled = false; focus.focus({ preventScroll: true }); lease.focus = focus;
    }
    revealReviewFeedback(ctx, working, lease);
  } catch {
    if (!current()) return;
    const stayed = stillAtAction(ctx, lease);
    working.hidden = true;
    renderReviewError(ctx, 'The saved report could not be reloaded. Any report already displayed remains available to download. Your question and notes choice are unchanged. Choose Reload saved report when ready.',
      { outcome: 'Could not reload saved report.', recovery: true });
    if (stayed) {
      const focus = node(ctx, 'keeper-error').querySelector('[data-keeper-reload-report]');
      focus.focus({ preventScroll: true }); lease.focus = focus;
    }
    revealReviewFeedback(ctx, node(ctx, 'keeper-error'), lease);
  } finally {
    if (v.preparationReload === request) {
      v.preparationReload = null;
      node(ctx, 'keeper-prepare').disabled = v.busy;
      button.disabled = false; button.setAttribute('aria-busy', 'false');
    }
  }
}
