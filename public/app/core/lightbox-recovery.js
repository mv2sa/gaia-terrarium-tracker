// Never retry an expired media reference. Recovery returns to its scoped evidence
// view and asks that view for newly authorized URLs.
function lightboxScope(ctx) {
  return { epoch: ctx.state.evidenceEpoch || 0, terrarium: ctx.state.activeTerrarium,
    date: ctx.state.selectedDate, tab: ctx.deps.getActiveTabId?.() };
}

function current(ctx, scope) {
  return scope && JSON.stringify(scope) === JSON.stringify(lightboxScope(ctx));
}

// Hide the failure copy and its refresh affordance. Shared by prepareLightboxMedia (a new request
// starts clean) and a successful load (a late, superseded error must not leave stale failure text).
export function hideLightboxFailure(ctx) {
  const doc = ctx.deps.document;
  const status = doc.getElementById('lightbox-media-status');
  const refresh = doc.getElementById('lightbox-refresh-source');
  if (status) { status.hidden = true; status.textContent = ''; }
  if (refresh) refresh.hidden = true;
}

export function showLightboxFailure(ctx, stale = false) {
  const doc = ctx.deps.document;
  const image = doc.getElementById('lightbox-img');
  if (image) { image.hidden = true; image.removeAttribute('src'); }
  const shell = doc.getElementById('lightbox-image-shell');
  const loading = shell?.querySelector('.lightbox-media-loading');
  if (loading) loading.hidden = true;
  if (shell) shell.removeAttribute('aria-busy');
  const status = doc.getElementById('lightbox-media-status');
  if (!status) return;
  status.hidden = false;
  status.textContent = stale
    ? 'The enclosure or workspace changed. Close this viewer and open a photo from the current view.'
    : 'The original could not be loaded. Its reference may have expired or the file may be unavailable. Refresh the source view to obtain current photo links.';
  const refresh = doc.getElementById('lightbox-refresh-source');
  if (refresh) refresh.hidden = stale || !['tab-overview', 'tab-timeline'].includes(ctx.state.lightboxSourceContext?.tab);
}

export function bindLightboxRecovery(ctx) {
  const doc = ctx.deps.document || document;
  const image = doc.getElementById('lightbox-img');
  image?.addEventListener('error', () => {
    const box = doc.getElementById('lightbox');
    if (!box || box.hidden) return;
    // A late error from a superseded request would otherwise tear down the current original. Once
    // a healthy image is already displayed, ignore it; if one is still in flight, the per-request
    // onload stays attached so the successful load still reveals and clears any failure text.
    if (image.complete && image.naturalWidth > 0 && !image.hidden) return;
    showLightboxFailure(ctx, !current(ctx, ctx.state.lightboxSourceContext));
  });
  doc.getElementById('lightbox-refresh-source')?.addEventListener('click', async () => {
    const scope = ctx.state.lightboxSourceContext;
    if (!current(ctx, scope)) { showLightboxFailure(ctx, true); return; }
    ctx.deps.closeImageLightbox();
    if (scope.tab === 'tab-overview') await ctx.actions.loadOverview();
    else await ctx.actions.refreshTimeline();
    if (current(ctx, scope)) doc.getElementById(`${scope.tab}-heading`)?.focus({ preventScroll: true });
  });
}

export function prepareLightboxMedia(ctx) {
  ctx.state.lightboxSourceContext = lightboxScope(ctx);
  hideLightboxFailure(ctx);
}

export function invalidateLightboxMedia(ctx) {
  if (ctx.deps.document.getElementById('lightbox')?.hidden === false) showLightboxFailure(ctx, true);
}
