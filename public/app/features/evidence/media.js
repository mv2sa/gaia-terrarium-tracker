import { escapeAttr } from '../../domain/html-escape.js';
import { evidenceCaption } from './caption.js';
import { displayClockOptions, clockFormat } from '../../core/clock-preference.js';
import { localClock } from '../../domain/display-clock.js';
import { settleOverviewPreview } from './preview-loading.js';

function localMediaUrl(url) {
  return typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !/[\\\u0000-\u001f]/.test(url) ? url : '';
}

export function sourceLabel(value) {
  const labels = {
    ok: 'Available', available: 'Available', fresh: 'Recent source time', stale: 'Older source time',
    missing: 'Not recorded', empty: 'No records', unavailable: 'Unavailable', error: 'Unavailable',
    partial: 'Partly available', not_configured: 'Not configured', disabled: 'Disabled',
    unknown: 'Time unknown', source_payload: 'Source report time', filesystem_mtime: 'File modified',
    filename: 'Filename time', filename_capture: 'Capture time from filename', captured_at: 'Capture time',
    upload_time: 'Upload time', uploaded_at: 'Upload time', recorded_at: 'Note recorded',
    live: 'Latest sensor source', pi: 'Pi sensor source', saved_baseline: 'Saved baseline',
    checked: 'Checked', snapshot: 'Snapshot prepared', pi_latest: 'Latest Pi sensor source',
    invalid: 'Invalid source time', excluded: 'Not selected', recorded_timestamp: 'Note recorded',
    live_probe: 'Live probe', sensor_cycling: 'Sensor cycling', sensors_offline: 'Sensors offline', logged_tick: 'Last probe reading'
  };
  return labels[value] || (typeof value === 'string' ? value.replaceAll('_', ' ') : 'Not recorded');
}

export function factualTime(at, basis, timezone) {
  if (!at || !Number.isFinite(Date.parse(at))) return 'Time not recorded';
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(at);
  let time = at;
  if (zoned) {
    try { time = new Date(at).toLocaleString(undefined, { ...displayClockOptions(), ...(timezone ? { timeZone: timezone } : {}), day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }); } catch { /* Preserve the source string if the zone is unsupported. */ }
  } else time = at.replace(/T(\d{2}:\d{2}(?::\d{2})?)/, (_, clock) => ` ${localClock(clock, clockFormat())}`);
  return `${sourceLabel(basis)} · ${time}${zoned ? '' : ' · timezone not recorded'}`;
}

export function probeStatusText(at, liveBasis, timezone) {
  if (liveBasis === 'live') {
    return factualTime(at, 'live_probe', timezone);
  }
  if (liveBasis === 'logged') {
    return factualTime(at, 'logged_tick', timezone);
  }
  const label = liveBasis === 'cycling' ? sourceLabel('sensor_cycling') : sourceLabel('sensors_offline');
  if (!at || !Number.isFinite(Date.parse(at))) {
    return `${label} · last reading Time not recorded`;
  }
  const full = factualTime(at, 'dummy', timezone);
  const time = full.slice('dummy'.length + 3);
  return `${label} · last reading ${time}`;
}

export function mediaMarkup(media, caption, label, { overview = false, photoEpoch = 0 } = {}) {
  const thumbnail = localMediaUrl(media?.thumbnail_url);
  const original = localMediaUrl(media?.original_url);
  const content = `${thumbnail ? `<img${overview ? ' data-overview-preview' : ''} src="${escapeAttr(thumbnail)}" alt="${escapeAttr(label)}" loading="lazy" decoding="async">` : ''}${overview && thumbnail ? '<span class="overview-preview-placeholder" data-overview-preview-placeholder aria-hidden="true">Loading preview…</span>' : ''}<span class="evidence-thumbnail-error"${thumbnail ? ' hidden' : ''}>${original ? 'Preview unavailable · Open photo' : 'Photo unavailable'}</span>`;
  const state = overview ? ` data-overview-preview-state="${thumbnail ? 'loading' : 'unavailable'}" aria-busy="${!!thumbnail}"` : '';
  return original
    ? `<button type="button" class="evidence-media evidence-image-button"${state} data-photo-epoch="${photoEpoch}" data-evidence-original="${escapeAttr(original)}" data-caption="${escapeAttr(caption)}" aria-label="Open photo: ${escapeAttr(label)} · ${escapeAttr(caption)}">${content}</button>`
    : `<div class="evidence-media"${state}>${content}</div>`;
}

export function bindEvidenceMedia(ctx, root) {
  root.addEventListener('load', event => settleOverviewPreview(event.target), true);
  root.addEventListener('error', event => {
    if (event.target.tagName !== 'IMG') return;
    if (event.target.hasAttribute('data-overview-preview')) {
      settleOverviewPreview(event.target, true);
      return;
    }
    event.target.hidden = true;
    const message = event.target.parentElement.querySelector('.evidence-thumbnail-error');
    if (message) message.hidden = false;
  }, true);
  root.addEventListener('click', event => {
    const button = event.target.closest('[data-evidence-original]');
    if (button?.dataset.photoEpoch === String(ctx.state.photoAccessEpoch || 0)) {
      ctx.actions.openImageLightbox(button.dataset.evidenceOriginal, button.dataset.caption);
    }
  });
}

export function timelineCaption(item, timezone) {
  return evidenceCaption(item, timezone);
}
