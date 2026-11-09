// Overview opts in; Timeline keeps its existing image/error behavior. No original fallback fetch.
export function settleOverviewPreview(image, failed = false) {
  if (!image?.hasAttribute('data-overview-preview') || !image.isConnected) return false;
  const frame = image.closest('[data-overview-preview-state]');
  if (!frame) return false;
  if (!failed && (!image.complete || !image.naturalWidth)) return false;
  frame.dataset.overviewPreviewState = failed ? 'unavailable' : 'ready';
  frame.setAttribute('aria-busy', 'false');
  image.hidden = failed;
  frame.querySelector('[data-overview-preview-placeholder]').hidden = true;
  frame.querySelector('.evidence-thumbnail-error').hidden = !failed;
  return true;
}

export function settleOverviewPreviews(root) {
  for (const image of root.querySelectorAll('[data-overview-preview]')) {
    if (image.complete) settleOverviewPreview(image, !image.naturalWidth);
  }
}
