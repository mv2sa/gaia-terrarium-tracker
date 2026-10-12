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

const countText = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : 'Unavailable';

// These are camera filename wall clocks, not instants. Never feed them to Date or infer a zone.
function formatTimelapseCameraTimestamp(value) {
  if (typeof value !== 'string') return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?)?$/.exec(value);
  if (!match) return '';
  const [, year, month, day, hour] = match;
  const y = Number(year);
  const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (Number(day) < 1 || Number(day) > (days[Number(month) - 1] || 0)) return '';
  return hour === undefined ? `${value} (date only)` : value.replace('T', ' ');
}

function sourceRangeText(source) {
  const first = formatTimelapseCameraTimestamp(source?.firstTimestamp);
  const last = formatTimelapseCameraTimestamp(source?.lastTimestamp);
  if (!first || !last) return 'Source timestamps unavailable';
  return first === last ? first : `${first} → ${last}`;
}

function requestedRangeText(requested = {}) {
  const start = formatTimelapseCameraTimestamp(requested.startDate)?.replace(' (date only)', '');
  const end = formatTimelapseCameraTimestamp(requested.endDate)?.replace(' (date only)', '');
  const dates = start && end ? `${start} → ${end}` : start ? `From ${start}` : end ? `Through ${end}` : 'Any date';
  const clock = value => Number.isInteger(value) && value >= 0 && value < 1440
    ? `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}` : '';
  const from = clock(requested.startMinute);
  const to = clock(requested.endMinute);
  const window = from && to ? `${from}–${to} each day` : from ? `From ${from} each day` : to ? `Through ${to} each day` : 'All day';
  return `${dates} · ${window} · inclusive`;
}

function timelapseQualityRows(quality) {
  if (!quality) return [];
  return [
    ['Historical exclusions', countText(quality.excluded_legacy)],
    ['Quality exclusions', countText(quality.excluded_quality)],
    ['Unavailable photos', countText(quality.unavailable)],
    ['Daily Best alternatives not selected', countText(quality.excluded_sampling ?? 0)],
    ['Cannot group by date', countText(quality.excluded_timestamp ?? 0)]
  ];
}

function buildTimelapseCoverage(coverage, quality) {
  if (coverage?.clock !== 'camera_filename_wall_time' || !coverage.selected) return null;
  const selected = coverage.selected;
  const hasInventory = coverage.availabilityReason == null && Number.isSafeInteger(coverage.available?.count) && coverage.available.count >= 0;
  const available = hasInventory ? coverage.available : null;
  const inventoryReason = coverage.availabilityReason === 'archive_budget' ? 'Inventory scan limit reached.' : 'Inventory could not be completed.';
  return {
    selected: `${countText(selected.count)}${hasInventory ? ` of ${countText(available.count)}` : ''}`,
    encoded: countText(coverage.encodedFrameCount),
    availability: hasInventory ? '' : `Archive availability unavailable. ${inventoryReason}`,
    note: `Camera filename dates and times; no timezone conversion. ${hasInventory ? 'Available counts reflect photos observed during the inventory scan. ' : ''}Selection is fixed for this video; later arrivals need another render. Video frames can repeat or blend photos.`,
    range: `${selected.unknownTimestampCount > 0 ? 'Known selected' : 'Selected'} photo range: ${sourceRangeText(selected)}.`,
    unknown: selected.unknownTimestampCount > 0 ? `${countText(selected.unknownTimestampCount)} selected photos have unknown timestamps.` : '',
    rows: [
      ['Available photo range', hasInventory ? sourceRangeText(available) : 'Unavailable'],
      ['Requested range', requestedRangeText(coverage.requested || {})],
      ['Outside requested range', hasInventory ? countText(coverage.excludedRange) : 'Unavailable'],
      ...(quality ? [['Photos considered in requested range', countText(quality.considered)]] : []),
      ...timelapseQualityRows(quality),
      ['Available photos with unknown timestamps', countText(available?.unknownTimestampCount)],
      ['Selected photos with unknown timestamps', countText(selected.unknownTimestampCount)]
    ]
  };
}

function buildTimelapseQualityText(quality) {
  if (!quality) return '';
  const rows = timelapseQualityRows(quality);
  return `Filtering ${quality.enabled ? 'on' : 'off'}: ${countText(quality.considered)} considered, ${countText(quality.included)} selected, ${rows[0][1]} historical exclusions, ${rows[1][1]} quality exclusions, ${rows[2][1]} omitted because unavailable, ${rows[3][1]} Daily Best alternatives not selected, ${rows[4][1]} cannot group by date.`;
}

export {
  formatTimelapseVideoSize,
  formatTimelapseGeneratedAt,
  timelapseUrlWithCacheBust,
  mediaUrlWithCacheBust,
  buildTimelapsePlayerMetaText,
  formatTimelapseCameraTimestamp,
  buildTimelapseCoverage,
  buildTimelapseQualityText
};
