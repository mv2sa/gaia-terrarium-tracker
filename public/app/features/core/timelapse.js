// Pure timelapse URL/player-metadata helpers shared by
// checkRenderStatus/updateTimelapsePlayer in public/app.js. None of these
// touch the DOM or module-level state — everything the caller needs
// (video stats, cache keys, etc.) is passed in explicitly — so they can
// delegation seam there) without changing runtime behavior in the
// browser.

import { displayClockOptions } from '../../core/clock-preference.js';

function formatTimelapseVideoSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = bytes;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  return `${size.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function formatTimelapseGeneratedAt(mtime) {
  if (!mtime) return '';
  const generatedAt = new Date(mtime);
  if (Number.isNaN(generatedAt.getTime())) return '';
  return generatedAt.toLocaleString(undefined, {
    ...displayClockOptions(),
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function timelapseUrlWithCacheBust(videoUrl, videoStats) {
  const cacheKey = videoStats?.mtime || videoStats?.size || Date.now();
  const separator = videoUrl.includes('?') ? '&' : '?';
  return `${videoUrl}${separator}v=${encodeURIComponent(cacheKey)}`;
}

function mediaUrlWithCacheBust(mediaUrl, cacheKey = Date.now()) {
  if (!mediaUrl) return '';
  const separator = mediaUrl.includes('?') ? '&' : '?';
  return `${mediaUrl}${separator}v=${encodeURIComponent(cacheKey)}`;
}

// Mirrors the `details` join in updateTimelapsePlayer: generated-at date,
// resolution mode, and formatted size, falling back to a generic message
// when none of those are available.
function buildTimelapsePlayerMetaText(videoStats, downscaleHd) {
  const generatedAt = formatTimelapseGeneratedAt(videoStats?.mtime);
  const size = formatTimelapseVideoSize(videoStats?.size);
  const details = [
    generatedAt && `Generated ${generatedAt}`,
    downscaleHd ? 'HD 1080p' : 'Original resolution',
    size
  ].filter(Boolean);
  return details.length ? details.join(' · ') : 'Latest generated video is ready.';
}

export {
  formatTimelapseVideoSize,
  formatTimelapseGeneratedAt,
  timelapseUrlWithCacheBust,
  mediaUrlWithCacheBust,
  buildTimelapsePlayerMetaText
};
