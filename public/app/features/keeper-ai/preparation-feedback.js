import { keeperPreparationError } from './presentation.js';
import { actionViewport, renderReviewError, revealReviewFeedback, stillAtAction } from './review-feedback.js';

const node = (ctx, id) => ctx.deps.document.getElementById(id);

export function renderPreparationError(ctx, error) {
  const feedback = keeperPreparationError(error);
  renderReviewError(ctx, feedback.message, { outcome: 'Could not prepare review.',
    recovery: feedback.reload && typeof ctx.state.keeperReview.ports.reloadSavedReport === 'function' });
}

// This action reloads retained evidence only. It never retries preparation or sends a turn.
export async function reloadPreparationReport(ctx, button, syncControls) {
  const v = ctx.state.keeperReview, ports = v.ports;
  if (v.busy || v.prepared || v.preparationReload || button.disabled || !ports.reloadSavedReport) return;
  const c = { ...ports.getReportContext() }, identity = ports.getIdentityKey();
  if (c.blocked || c.latestLoading || ports.getActiveTabId() !== 'tab-reports' || (!c.demo && !ports.canUseProvider())) return;
  const request = { controller: new AbortController() };
  const lease = actionViewport(ctx, 'reload');
  v.preparationReload = request;
  button.setAttribute('aria-busy', 'true');
  syncControls(ctx);
  const working = node(ctx, 'keeper-working');
  working.textContent = 'Reloading the saved report. Nothing is being sent to a provider.'; working.hidden = false;
  revealReviewFeedback(ctx, working, lease);
  const current = () => v.preparationReload === request && !request.controller.signal.aborted
    && identity === ports.getIdentityKey() && (c.demo || ports.canUseProvider()) && ports.getActiveTabId() === 'tab-reports'
    && ['scopeId', 'epoch', 'demo', 'blocked'].every(key => c[key] === ports.getReportContext()[key]);
  let stayed, focus, feedback;
  try {
    const loaded = await ports.reloadSavedReport({ scopeId: c.scopeId, signal: request.controller.signal });
    if (!current()) return;
    if (loaded !== true) throw new Error('Saved report reload not confirmed');
    stayed = stillAtAction(ctx, lease);
    renderReviewError(ctx, '');
    working.textContent = 'Saved report reloaded. Check the report and availability above before choosing Prepare review again. Your question and notes choice are unchanged.';
    working.hidden = false;
    if (node(ctx, 'keeper-prepare-form').hidden) node(ctx, 'keeper-review').append(node(ctx, 'keeper-action-feedback'));
    focus = node(ctx, node(ctx, 'keeper-prepare-form').hidden ? 'keeper-review-heading' : 'keeper-prepare');
    feedback = working;
  } catch {
    if (!current()) return;
    stayed = stillAtAction(ctx, lease);
    working.hidden = true;
    renderReviewError(ctx, 'The saved report could not be reloaded. Any report already displayed remains available to download. Your question and notes choice are unchanged. Choose Reload saved report when ready.',
      { outcome: 'Could not reload saved report.', recovery: true });
    feedback = node(ctx, 'keeper-error');
    focus = feedback.querySelector('[data-keeper-reload-report]');
  } finally {
    if (v.preparationReload === request) {
      v.preparationReload = null;
      button.setAttribute('aria-busy', 'false');
      syncControls(ctx);
    }
  }
  if (stayed && !focus.disabled) { focus.focus({ preventScroll: true }); lease.focus = focus; }
  revealReviewFeedback(ctx, feedback, lease);
}
