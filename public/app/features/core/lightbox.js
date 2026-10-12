// Pure lightbox helpers shared by cacheLightboxRegions/openImageLightbox/
// closeImageLightbox in public/app.js. None of these touch the DOM or
// module-level state — the region cache Map and history state are passed
// in explicitly — so they are imported directly by public/app.js
// runtime behavior in the browser.

const LIGHTBOX_REGION_CACHE_LIMIT = 200;

// Evicts the oldest (least-recently-set) entries from a Map in
// insertion order until its size is within `limit`. Mutates and returns
// the same Map for chaining.
function evictOldestUntilWithinLimit(map, limit = LIGHTBOX_REGION_CACHE_LIMIT) {
  while (map.size > limit) {
    map.delete(map.keys().next().value);
  }
  return map;
}

// Mirrors cacheLightboxRegions: re-inserts `url` at the most-recent
// position (so it isn't evicted next) and trims the cache to `limit`.
function cacheRegionForUrl(map, url, regions, limit = LIGHTBOX_REGION_CACHE_LIMIT) {
  if (!url) return map;
  if (map.has(url)) map.delete(url);
  map.set(url, regions);
  return evictOldestUntilWithinLimit(map, limit);
}

// Mirrors the history.pushState payload built in openImageLightbox, used
// so the browser back button closes the lightbox instead of navigating away.
function buildLightboxHistoryState(date, tab, url, caption) {
  return { date, tab, lightboxOpen: true, lightboxUrl: url, lightboxCaption: caption };
}

// Mirrors closeImageLightbox's check of history.state before calling
// history.back() — only navigate back if we're the ones who pushed the
// lightbox-open entry.
function shouldCloseLightboxViaHistoryBack(historyState) {
  return !!(historyState && historyState.lightboxOpen);
}

export {
  LIGHTBOX_REGION_CACHE_LIMIT,
  evictOldestUntilWithinLimit,
  cacheRegionForUrl,
  buildLightboxHistoryState,
  shouldCloseLightboxViaHistoryBack
};
