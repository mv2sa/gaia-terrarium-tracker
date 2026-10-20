import { turnHtml, usageText } from './presentation.js';
import { revealReviewFeedback, stillAtAction } from './review-feedback.js';

const node = (ctx, id) => ctx.deps.document.getElementById(id);

export function publishKeeperTurn(ctx, data, question, followup, lease) {
  const v = ctx.state.keeperReview, field = node(ctx, 'keeper-followup');
  const anchored = stillAtAction(ctx, lease);
  const composerTop = node(ctx, 'keeper-followup-form').getBoundingClientRect().top;
  node(ctx, 'keeper-transcript').insertAdjacentHTML('beforeend', turnHtml(data, question, v.turns));
  node(ctx, 'keeper-conversation').hidden = false;
  node(ctx, 'keeper-manifest').hidden = true;
  node(ctx, 'keeper-followup-form').insertBefore(node(ctx, 'keeper-action-feedback'), node(ctx, 'keeper-followup-form').querySelector('.keeper-actions'));
  node(ctx, 'keeper-pending-question').hidden = true;
  node(ctx, 'keeper-response-ready').hidden = false;
  v.turns++;
  v.remaining = data.remaining_followups;
  field.value = '';
  const limits = v.prepared.limits || v.status?.limits || {};
  node(ctx, 'keeper-followup-context').textContent = `${v.remaining} of ${limits.followups || 10} follow-ups remaining · ${v.prepared.manifest.notes_included ? 'Notes included.' : 'Notes excluded.'}`;
  node(ctx, 'keeper-conversation-limits').textContent = `${limits.input_tokens || 16000} input-token / ${limits.output_tokens || 2000} output-token limit · ${limits.idle_minutes || 30} minutes idle / ${limits.lifetime_minutes || 120} minutes total.`;
  if (anchored) {
    if (followup) {
      const delta = node(ctx, 'keeper-followup-form').getBoundingClientRect().top - composerTop;
      if (delta) ctx.deps.document.defaultView.scrollBy({ top: delta, left: 0, behavior: 'instant' });
      lease.y = ctx.deps.document.defaultView.scrollY;
      revealReviewFeedback(ctx, node(ctx, 'keeper-response-ready'), lease);
    } else {
      const heading = node(ctx, `keeper-answer-${v.turns - 1}`);
      heading.focus({ preventScroll: true }); lease.focus = heading;
      revealReviewFeedback(ctx, heading, lease);
    }
  }
  if (data.currentStatus) v.status = data.currentStatus;
  const responseTokens = data.usageTotalsUnavailable ? ['prompt', 'output', 'thinking'].map(kind => {
    const count = data.usage?.[`${kind}_tokens`];
    return `${Number.isFinite(count) ? count : 'Unreported'} ${kind} tokens`;
  }).join(' · ') : '';
  const usage = node(ctx, 'keeper-usage');
  usage.textContent = data.usageTotalsUnavailable ? `Daily provider usage totals are unavailable. This response: ${responseTokens}.`
    : usageText(data.currentStatus?.usage || data.usage, v.status?.daily_limit);
  usage.hidden = false;
}
