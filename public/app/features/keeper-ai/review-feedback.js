const node = (ctx, id) => ctx.deps.document.getElementById(id);

export function renderReviewError(ctx, message, { outcome: outcomeText, recovery } = {}) {
  const document = ctx.deps.document, target = node(ctx, 'keeper-error');
  target.replaceChildren(); target.hidden = !message;
  if (!message) return;
  const outcome = document.createElement('span'), details = document.createElement('details');
  outcome.dataset.keeperOutcome = '';
  outcome.textContent = outcomeText || (/daily provider request limit/i.test(message) ? 'Daily request limit reached.'
    : /review has ended|review has expired/i.test(message) ? 'This review has ended.'
      : /access|account or enclosure/i.test(message) ? 'Review access unavailable.'
         : /response/i.test(message) ? 'Response could not be shown.' : 'Review could not complete.');
  details.className = 'keeper-disclosure';
  const summary = document.createElement('summary'), copy = document.createElement('p');
  summary.textContent = 'Failure details'; copy.textContent = message;
  details.append(summary, copy); target.append(outcome, details);
  if (recovery) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'btn secondary';
    button.dataset.keeperReloadReport = ''; button.textContent = 'Reload saved report';
    target.append(button);
  }
}

export function actionViewport(ctx, action) {
  const document = ctx.deps.document, window = document.defaultView;
  return { action, focus: document.activeElement, x: window.scrollX, y: window.scrollY };
}

export function stillAtAction(ctx, lease) {
  const document = ctx.deps.document, window = document.defaultView;
  return lease && (document.activeElement === lease.focus || document.activeElement === document.body)
    && Math.abs(window.scrollY - lease.y) <= 1 && Math.abs(window.scrollX - lease.x) <= 1;
}

export function finishReviewProgress(ctx, lease, finish) {
  const stayed = stillAtAction(ctx, lease);
  finish();
  if (stayed) lease.y = ctx.deps.document.defaultView.scrollY;
  return stayed;
}

export function revealReviewFeedback(ctx, target, lease) {
  if (!stillAtAction(ctx, lease) || target.closest('[hidden]')) return;
  const document = ctx.deps.document, window = document.defaultView, rect = target.getBoundingClientRect();
  if (!rect.height) return;
  const gap = parseFloat(window.getComputedStyle(target).fontSize) / 2;
  let top = gap;
  for (const overlay of document.querySelectorAll('.app-header, .control-panel, #demo-mode-ribbon')) {
    const box = overlay.getBoundingClientRect();
    if (['sticky', 'fixed'].includes(window.getComputedStyle(overlay).position) && box.bottom > 0
      && box.top < window.innerHeight && box.left < rect.right && box.right > rect.left) top = Math.max(top, box.bottom + gap);
  }
  const bottom = window.innerHeight - gap;
  const delta = rect.height > bottom - top || rect.top < top ? rect.top - top : rect.bottom > bottom ? rect.bottom - bottom : 0;
  if (delta) window.scrollBy({ top: delta, left: 0, behavior: 'instant' });
  lease.x = window.scrollX; lease.y = window.scrollY;
}

export function placeReviewFeedback(ctx, action, question = '') {
  const form = node(ctx, action === 'followup' ? 'keeper-followup-form' : action === 'initial' ? 'keeper-manifest' : 'keeper-prepare-form');
  form.insertBefore(node(ctx, 'keeper-action-feedback'), form.querySelector('.keeper-actions'));
  const pending = node(ctx, 'keeper-pending-question');
  pending.textContent = question;
  pending.hidden = !question;
  node(ctx, 'keeper-response-ready').hidden = true;
}
