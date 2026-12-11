import { limitsText, turnHtml, usageText } from './presentation.js';
import { revealReviewFeedback, stillAtAction } from './review-feedback.js';

const node = (ctx, id) => ctx.deps.document.getElementById(id);

export function publishKeeperTurn(ctx, data, question, followup, lease) {
  const v = ctx.state.keeperReview, field = node(ctx, 'keeper-followup');
  const anchored = stillAtAction(ctx, lease);
  const composerTop = node(ctx, 'keeper-followup-form').getBoundingClientRect().top;
  const serverTurnIndex = Number.isSafeInteger(data?.turn_index) && data.turn_index >= 0 ? data.turn_index : null;
  const canSave = !v.local && serverTurnIndex !== null && typeof v.ports?.api?.saveReviewTurn === 'function';
  node(ctx, 'keeper-transcript').insertAdjacentHTML('beforeend',
    turnHtml(data, question, v.turns, { canSave, saveTurnIndex: serverTurnIndex, isDemo: Boolean(v.local) }));
  node(ctx, 'keeper-conversation').hidden = false;
  node(ctx, 'keeper-manifest').hidden = true;
  node(ctx, 'keeper-followup-form').insertBefore(node(ctx, 'keeper-action-feedback'), node(ctx, 'keeper-followup-form').querySelector('.keeper-actions'));
  node(ctx, 'keeper-pending-question').hidden = true;
  node(ctx, 'keeper-response-ready').hidden = false;
  v.turns++;
  v.remaining = data.remaining_followups;
  field.value = '';
  const limits = v.prepared.limits || v.status?.limits || {};
  node(ctx, 'keeper-followup-context').textContent = v.local
    ? 'Local Demo review. Nothing is sent to a provider.'
    : (v.prepared.manifest.notes_included
      ? 'Notes, care sheets, and instructions may be included.'
      : 'Notes, care sheets, and instructions were not opted in. Other selected text can still be sent.');
  node(ctx, 'keeper-conversation-limits').textContent = limitsText(limits);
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
