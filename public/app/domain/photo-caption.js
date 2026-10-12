import { escapeHtml, escapeAttr } from './html-escape.js';
import { clockOptions, localClock as formatLocalClock } from './display-clock.js';

function timestampPresentation(value, { locale, timeZone, format = '12' } = {}) {
  // Do not turn null into the Unix epoch, a date-only value into a capture time, or
  // an invalid capture timestamp into the upload timestamp.
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return null;
  const calendarDate = value.slice(0, 10);
  const calendar = new Date(`${calendarDate}T00:00:00Z`);
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== calendarDate) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const zoneKnown = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
  const options = timeZone && zoneKnown ? { timeZone } : zoneKnown ? {} : { timeZone: 'UTC' };
  // Unzoned source clocks must never be converted through the browser timezone.
  if (!zoneKnown) date.setTime(Date.parse(`${value}Z`));
  const day = new Intl.DateTimeFormat(locale, { ...options, day: 'numeric', month: 'short', year: 'numeric' }).format(date);
  const time = new Intl.DateTimeFormat(locale, { ...options, ...clockOptions(format), hour: 'numeric', minute: '2-digit' }).format(date);
  const full = new Intl.DateTimeFormat(locale, { ...options, ...clockOptions(format), day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', ...(zoneKnown ? { timeZoneName: 'longOffset' } : {}) }).format(date);
  const zone = zoneKnown
    ? new Intl.DateTimeFormat(locale, { ...options, timeZoneName: 'short' }).formatToParts(date).find(part => part.type === 'timeZoneName').value
    : 'Timezone not recorded';
  return { raw: value, day, time, zone, full: zoneKnown ? full : `${full} · timezone not recorded` };
}

export function photoCaption({ capturedAt, uploadedAt, upload = false, sourceTime, sourceBasis, sourcePrecision, sourceLocalClock, sourceDate, sourceTimezone }, options = {}) {
  // Timeline ordering time is not necessarily capture time. Only explicit capture
  // bases may supply the capture caption; filesystem/ingestion clocks never do.
  if (!capturedAt && ['captured_at', 'capture', 'filename_capture', 'filename_timestamp', 'historical_image_time', 'historical_observation_datetime', 'demo_asset'].includes(sourceBasis) && sourcePrecision !== 'date') capturedAt = sourceTime;
  if (!uploadedAt && ['uploaded_at', 'upload_time'].includes(sourceBasis)) uploadedAt = sourceTime;
  const capture = timestampPresentation(capturedAt, options);
  const uploaded = upload ? timestampPresentation(uploadedAt, options) : null;
  const captureLabel = capture ? `Captured ${capture.full}` : 'Capture time unavailable · Needs timestamp review';
  const uploadedLabel = uploaded ? `Uploaded ${uploaded.full}` : 'Upload time unavailable';
  const primary = capture
    ? `<time class="photo-caption-date" datetime="${escapeAttr(capture.raw)}"><span class="visually-hidden">${escapeHtml(captureLabel)}</span><span aria-hidden="true">${escapeHtml(capture.day)}</span><span class="photo-caption-clock" aria-hidden="true">${escapeHtml(capture.time)}</span></time>`
    : '<p class="photo-caption-date">Capture time unavailable</p>';
  const provenance = capture ? `Captured · ${capture.zone}` : 'Needs timestamp review';
  const uploadLine = upload ? `<p class="photo-caption-meta">${uploaded ? `<time datetime="${escapeAttr(uploaded.raw)}"><span class="visually-hidden">${escapeHtml(uploadedLabel)}</span><span aria-hidden="true">Uploaded ${escapeHtml(uploaded.day)} · ${escapeHtml(uploaded.time)} · ${escapeHtml(uploaded.zone)}</span></time>` : uploadedLabel}</p>` : '';
  const source = timestampPresentation(sourceTime, options);
  const basisLabels = { filesystem_mtime: 'File modified (not capture time)', source_payload: 'Source report time', filename: 'Filename time', filename_capture: 'Capture time from filename', filename_timestamp: 'Capture time from filename', captured_at: 'Capture time', capture: 'Capture time', uploaded_at: 'Upload time', upload_time: 'Upload time', historical_image_time: 'Historical capture time', historical_observation_datetime: 'Historical photo timestamp', demo_asset: 'Synthetic demo time' };
  const localClock = sourcePrecision === 'local_clock' && /^\d{2}:\d{2}(?::\d{2})?$/.test(sourceLocalClock || '')
    ? `Filename clock · ${sourceDate || 'Date unknown'} ${formatLocalClock(sourceLocalClock, options.format)} · ${sourceTimezone || 'Timezone not recorded'} · UTC offset unresolved; needs timestamp review` : '';
  const sourceLabel = localClock || (sourceTime ? `${basisLabels[sourceBasis] || 'Recorded time (capture basis not established)'} · ${source?.full || sourceTime}` : '');
  const sourceLine = sourceLabel ? `<p class="photo-caption-meta">${escapeHtml(sourceLabel)}</p>` : '';
  return {
    accessible: [captureLabel, sourceLabel, upload ? uploadedLabel : ''].filter(Boolean).join(' · '),
    html: `<div class="photo-caption">${primary}<p class="photo-caption-meta">${escapeHtml(provenance)}</p>${sourceLine}${uploadLine}</div>`
  };
}
