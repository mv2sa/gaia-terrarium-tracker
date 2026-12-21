// Only the currently rendered domain can donate UI state. No cross-workspace cache or ABA reuse.
export function overviewContext(ctx) {
  return JSON.stringify(['overview', ctx.state.evidenceEpoch || 0, ctx.state.activeTerrarium,
    ctx.state.selectedDate, ctx.state.demoModeActive, ctx.state.demoTerrariumId]);
}

function focusKey(element) {
  if (!element) return null;
  if (element.tagName === 'SUMMARY') return ['detail', element.parentElement.dataset.overviewDetail];
  if (element.matches('[data-overview-live-frame] .evidence-image-button')) return ['live-image', ''];
  const attributes = ['data-summary-retry', 'data-scoped-view', 'data-evidence-original',
    'data-overview-source-retry', 'data-overview-live', 'data-overview-live-settings', 'data-overview-live-troubleshoot'];
  const attribute = attributes.find(name => element.hasAttribute(name));
  return attribute ? [attribute, attribute === 'data-evidence-original' ? '' : element.getAttribute(attribute)] : null;
}

function findFocus(root, key) {
  if (!key) return null;
  if (key[0] === 'live-image') return root.querySelector('[data-overview-live-frame] .evidence-image-button');
  if (key[0] === 'detail') return [...root.querySelectorAll('details[data-overview-detail]')]
    .find(detail => detail.dataset.overviewDetail === key[1])?.querySelector('summary');
  return [...root.querySelectorAll(`[${key[0]}]`)].find(element => key[0] === 'data-evidence-original' || element.getAttribute(key[0]) === key[1]);
}

function focusIsVisible(element) {
  if (element.hidden || element.closest('[hidden]')) return false;
  for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor.matches('details:not([open])') && ancestor.querySelector(':scope > summary') !== element) return false;
  }
  return true;
}

export function preserveDetails(root) {
  const open = new Map([...root.querySelectorAll('details[data-overview-detail]')]
    .map(detail => [detail.dataset.overviewDetail, detail.open]));
  const active = root.ownerDocument.activeElement;
  const key = root.contains(active) ? focusKey(active) : null;
  return (replacement, sameReading = true) => {
    if (sameReading) {
      for (const detail of replacement.querySelectorAll('details[data-overview-detail]')) {
        detail.open = open.get(detail.dataset.overviewDetail) || false;
      }
    }
    if (!sameReading && (key?.[0] === 'data-summary-retry' || (key?.[0] === 'detail' && key[1] !== 'targets'))) return;
    const focus = findFocus(replacement, key);
    if (focus && focusIsVisible(focus)) focus.focus({ preventScroll: true });
  };
}

export function captureOverviewCards(root, canRetainSummary) {
  return new Map([...root.querySelectorAll('[data-enclosure]')].map(card => [card.dataset.enclosure, {
    readingKey: card.dataset.readingKey,
    selection: card.querySelector('[data-overview-summary]')?.dataset.summaryKey,
    summary: canRetainSummary(card.querySelector('[data-overview-summary]')) ? card.querySelector('[data-overview-summary]') : null,
    restore: preserveDetails(card)
  }]));
}

export function restoreOverviewCards(root, retained) {
  for (const card of root.querySelectorAll('[data-enclosure]')) {
    const previous = retained.get(card.dataset.enclosure);
    const slot = card.querySelector('[data-overview-summary]');
    if (!previous) continue;
    if (previous.selection !== slot?.dataset.summaryKey || (!slot && previous.readingKey !== card.dataset.readingKey)) {
      previous.restore(card, false);
      continue;
    }
    card.dataset.overviewRetained = 'true';
    if (slot && previous.summary) {
      // Keep the actual historical result, but latest-source/check provenance belongs to this card.
      const latest = slot.querySelector('[data-summary-latest]');
      const oldLatest = previous.summary.querySelector('[data-summary-latest]');
      if (latest && oldLatest) oldLatest.replaceWith(latest);
      slot.replaceWith(previous.summary);
    }
    previous.restore(card);
  }
}
