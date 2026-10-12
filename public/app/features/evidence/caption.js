import { escapeHtml, escapeAttr } from '../../domain/html-escape.js';
import { localClock } from '../../domain/display-clock.js';
import { clockFormat, displayClockOptions } from '../../core/clock-preference.js';

export function evidenceDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return 'Undated';
  const parsed = new Date(`${date}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) ? parsed.toLocaleDateString(undefined, { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }) : 'Undated';
}

export function evidenceCaption(item, timezone) {
  const time = item.time || {};
  const basis = time.basis;
  const local = time.precision === 'local_clock' && /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time.localTime || '');
  const at = item.captured_at || time.at;
  const valid = typeof at === 'string' && /T\d{2}:\d{2}/.test(at) && Number.isFinite(Date.parse(at));
  const zoned = valid && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(at);
  const zoneName = zone => zone ? zone.split('/').at(-1).replaceAll('_', ' ') : 'Timezone not recorded';
  let clock = 'Time not recorded';
  let detail = item.type === 'note' ? 'Caretaker note' : 'Capture time unavailable';
  if (local) {
    clock = localClock(time.localTime, clockFormat());
    detail = `Camera clock · ${time.timezone || 'Timezone not recorded'}${time.offset == null ? ' · UTC offset not recorded' : ` · Recorded UTC offset ${time.offset}`}`;
  } else if (valid && time.precision !== 'date') {
    if (zoned) {
      try { clock = new Date(at).toLocaleTimeString(undefined, { ...displayClockOptions(), ...(timezone ? { timeZone: timezone } : {}), hour: 'numeric', minute: '2-digit', ...(time.precision === 'second' ? { second: '2-digit' } : {}) }); }
      catch { clock = localClock(at.slice(11, 19), clockFormat()); }
    } else clock = localClock(at.slice(11, 19), clockFormat());
    const labels = { filesystem_mtime: 'File modified, not capture time', source_payload: 'Source report',
      uploaded_at: 'Uploaded', upload_time: 'Uploaded', recorded_timestamp: 'Note recorded', recorded_at: 'Note recorded',
      demo_asset: 'Demo time', filename: 'Filename time', historical_image_time: 'Captured', historical_observation_datetime: 'Photo timestamp',
      captured_at: 'Captured', capture: 'Captured', filename_capture: 'Captured' };
    detail = `${item.captured_at ? 'Captured' : labels[basis] || 'Recorded time'} · ${zoned ? timezone ? zoneName(timezone) : 'Local time' : 'Timezone not recorded'}`;
  } else if (time.precision === 'date') detail = 'Time of day not recorded';
  if (!item.date && item.type === 'upload' && !valid) detail = 'Capture time unavailable · Needs timestamp review';
  const uploaded = item.type === 'upload' && item.uploaded_at && item.uploaded_at !== at && Number.isFinite(Date.parse(item.uploaded_at))
    ? `Uploaded ${new Date(item.uploaded_at).toLocaleString(undefined, { ...displayClockOptions(), ...(timezone ? { timeZone: timezone } : {}), dateStyle: 'medium', timeStyle: 'short' })}` : '';
  const accessible = [evidenceDate(item.date), clock, detail, local ? time.timezone : timezone, uploaded].filter(Boolean).join(' · ');
  const timestamp = local ? `${item.date}T${time.localTime}` : valid ? at : null;
  const details = local ? `<details class="photo-details"><summary>Time details</summary><p class="photo-caption-meta">${escapeHtml(detail)} · Filename clock; no instant inferred.</p></details>` : '';
  return { accessible, html: `<div class="photo-caption">${timestamp ? `<time class="photo-caption-date" datetime="${escapeAttr(timestamp)}">${escapeHtml(clock)}</time>` : `<p class="photo-caption-date">${escapeHtml(clock)}</p>`}<p class="photo-caption-meta">${escapeHtml(local ? 'Camera local time' : detail)}</p>${details}${uploaded ? `<p class="photo-caption-meta">${escapeHtml(uploaded)}</p>` : ''}</div>` };
}
