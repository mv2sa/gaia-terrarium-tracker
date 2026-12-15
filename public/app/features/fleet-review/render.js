import { escapeAttr, escapeHtml } from '../../domain/html-escape.js';

export const PROBE_SAFETY_DISCLOSURE = 'SHT31 probes measure local air temperature and relative humidity at the probe. They do not measure surface or basking-surface temperature.';
const EMPTY_QUEUE_LABEL = 'No active review items';

const COVERAGE_REASON_LABELS = Object.freeze({
  insufficient_coverage: 'Insufficient telemetry coverage in rolling 24h window',
  schedule_unavailable: 'Lighting schedule unavailable',
  selected_probe_is_basking: 'Overview selected probe is marked as a basking probe',
  no_ambient_probes: 'No non-basking ambient probes available',
  missing_probe: 'Selected sensor probe not found',
  basking_probe_unavailable: 'Saved basking probe not found',
  basking_probe_ambiguous: 'Multiple probes share this saved basking label',
  ambiguous_probe: 'Multiple probes share this recorded label',
  metadata_unavailable: 'Sensor metadata unavailable',
  live_inventory_unavailable: 'Live sensor inventory unavailable',
  history_unavailable: 'Sensor history unavailable',
  invalid_overview_sensor: 'Overview sensor setting is invalid',
  basking_config_unavailable: 'Basking probe configuration could not be verified',
  scope_changed: 'Enclosure registry changed during scan',
  reference: 'Reference zone probe excluded from enclosure checks',
  not_measured: 'Not measured',
  timeout: 'Evaluation timed out for this enclosure',
  unavailable: 'Sensor data unavailable',
  deadline_exceeded: 'Some enclosures timed out before the fleet deadline',
  restore_in_progress: 'Backup restore in progress; review actions are paused until restore completes',
  review_state_unavailable: 'Review state storage unavailable; queue shown read-only'
});

function cleanCopy(value) {
  return String(value ?? '').replace(/\u2014/g, ' · ');
}

function getEl(doc, id) {
  return doc?.getElementById?.(id) || null;
}

function formatTimestamp(value, timezone) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const options = {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    };
    if (timezone) options.timeZone = timezone;
    return new Intl.DateTimeFormat('en-US', options).format(date);
  } catch {
    return date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  }
}

function enclosureNameMap(ctx, snapshot) {
  const map = new Map();
  for (const item of ctx?.state?.terrariumsRegistry || []) {
    if (item?.id) map.set(item.id, item.name || item.id);
  }
  for (const enc of snapshot?.enclosures || []) {
    const id = enc?.terrarium_id || enc?.terrarium || enc?.id;
    const label = enc?.enclosure_name || enc?.name;
    if (id && label) map.set(id, label);
  }
  return map;
}

function itemTerrariumId(item) {
  return item?.terrarium || item?.terrarium_id || item?.enclosure_id || '';
}

function itemEnclosureLabel(item, names) {
  const direct = item?.terrarium_name || item?.enclosure_name;
  if (direct) return cleanCopy(direct);
  const id = itemTerrariumId(item);
  if (id && names.has(id)) return cleanCopy(names.get(id));
  return id ? cleanCopy(id) : 'All enclosures';
}

function isBaskingProbeUnavailable(item) {
  const fields = [item?.kind, item?.category, item?.code, item?.issue_type, item?.issue_key];
  return fields.some(value => typeof value === 'string'
    && (value.includes('basking_probe_unavailable') || value.includes('basking_probe_ambiguous')));
}

function severityMeta(item) {
  const raw = String(item?.severity || item?.rank_label || item?.rank || item?.category || '').toLowerCase();
  if (item?.tier === 1 || raw.includes('source') || raw.includes('fault') || raw.includes('stale') || raw.includes('unavailable')) {
    return { key: 'source-fault', label: 'Source fault', pillClass: 'fleet-review-pill-danger' };
  }
  if (raw.includes('acute') || raw.includes('high') || raw.includes('above')) {
    return { key: 'acute', label: 'Acute', pillClass: 'fleet-review-pill-warning' };
  }
  return { key: 'sustained', label: 'Sustained', pillClass: 'fleet-review-pill-info' };
}

function evidenceText(item) {
  const candidate = item?.evidence_summary || item?.measured_summary || item?.detail || item?.evidence;
  if (typeof candidate === 'string') return cleanCopy(candidate);
  if (candidate && typeof candidate === 'object') {
    if (typeof candidate.summary === 'string') return cleanCopy(candidate.summary);
    if (typeof candidate.text === 'string') return cleanCopy(candidate.text);
  }
  if (typeof item?.summary === 'string' && item.summary && item.summary !== item?.title) {
    return cleanCopy(item.summary);
  }
  return '';
}

function itemDisplayTitle(item, fallback = 'Review item') {
  if (item?.issue_type === 'basking_temperature' && item?.direction === 'above') {
    const rawTitle = cleanCopy(item?.title || '');
    if (rawTitle.includes('(lights on)') || rawTitle.includes('(lights off)') || rawTitle.includes('(24h)')) {
      return rawTitle;
    }
    if (item.phase === 'day') return 'Basking temperature above target (lights on)';
    if (item.phase === 'night') return 'Basking temperature above target (lights off)';
    if (item.phase === 'all') return 'Basking temperature above target (24h)';
  }
  return cleanCopy(item?.title || item?.summary || item?.headline || fallback);
}

function isSnapshotReadOnly(ctx, snapshot) {
  return Boolean(ctx?.state?.demoModeActive === true || snapshot?.scope === 'demo' || snapshot?.read_only === true);
}

function renderItemActions(item, { busy, readOnly, names, isOwner }) {
  const actions = [];
  const terrariumId = itemTerrariumId(item);
  const isBuzz = item?.source === 'buzz';
  const titleText = itemDisplayTitle(item, itemEnclosureLabel(item, names));

  if (isBuzz) {
    const episodeId = String(item.buzz_episode_id || item.issue_key || '');
    const revision = Number.isFinite(Number(item.buzz_revision)) ? Number(item.buzz_revision) : 0;
    const detailLabel = isOwner ? 'Mute repeats' : 'View incident';
    actions.push(
      `<button type="button" class="btn secondary small" data-fleet-review-action="review-buzz" data-episode-id="${escapeAttr(episodeId)}" data-revision="${escapeAttr(revision)}" aria-label="${escapeAttr(`Mark reviewed: ${titleText}`)}"${busy || readOnly ? ' disabled' : ''}>Mark reviewed</button>`
    );
    actions.push(
      `<button type="button" class="btn tertiary small" data-fleet-review-action="mute-buzz" data-episode-id="${escapeAttr(episodeId)}" aria-label="${escapeAttr(`${detailLabel}: ${titleText}`)}"${busy ? ' disabled' : ''}>${detailLabel}</button>`
    );
  } else {
    const issueKey = String(item?.issue_key || '');
    const fingerprint = String(item?.evidence_fingerprint || '');
    actions.push(
      `<button type="button" class="btn secondary small" data-fleet-review-action="review-ka04" data-issue-key="${escapeAttr(issueKey)}" data-fingerprint="${escapeAttr(fingerprint)}" aria-label="${escapeAttr(`Mark reviewed: ${titleText}`)}"${busy || readOnly ? ' disabled' : ''}>Mark reviewed</button>`
    );
  }

  if (terrariumId) {
    const encName = itemEnclosureLabel(item, names);
    if (isBaskingProbeUnavailable(item)) {
      actions.push(
        `<button type="button" class="btn tertiary small" data-fleet-review-action="open-settings" data-terrarium="${escapeAttr(terrariumId)}" aria-label="${escapeAttr(`Open Settings for ${encName}`)}">Open Settings</button>`
      );
    } else {
      actions.push(
        `<button type="button" class="btn tertiary small" data-fleet-review-action="open-report" data-terrarium="${escapeAttr(terrariumId)}" aria-label="${escapeAttr(`Open report for ${encName}`)}">Open report</button>`
      );
    }
  }

  if (severityMeta(item).key === 'source-fault') {
    const rawType = String(item?.issue_type || item?.category || '');
    const subsystem = item?.domain === 'camera' || rawType.startsWith('camera_') ? 'camera' : 'sensors_pi';
    const triggerCode = rawType ? rawType.toUpperCase().replace(/[^A-Z0-9_]/g, '_') : (isBuzz ? 'BUZZ_PROBE_OUTAGE' : 'SENSOR_SOURCE_UNAVAILABLE');
    actions.push(
      `<button type="button" class="btn tertiary small" data-fleet-review-action="troubleshoot" data-subsystem="${escapeAttr(subsystem)}" data-terrarium="${escapeAttr(terrariumId)}" data-trigger-code="${escapeAttr(triggerCode)}" aria-label="${escapeAttr(`Troubleshoot: ${titleText}`)}">Troubleshoot</button>`
    );
  }

  return `<div class="fleet-review-item-actions">${actions.join('')}</div>`;
}

function renderItemRow(item, opts) {
  const sev = severityMeta(item);
  const encName = itemEnclosureLabel(item, opts.names);
  const probe = cleanCopy(item?.probe_label || item?.label || '');
  const title = itemDisplayTitle(item);
  const evidence = evidenceText(item);
  const buzzPill = item?.source === 'buzz'
    ? '<span class="fleet-review-pill fleet-review-pill-buzz">Buzz</span>'
    : '';
  const probeMarkup = probe
    ? `<span class="fleet-review-probe">Probe: ${escapeHtml(probe)}</span>`
    : '';

  return `<li class="fleet-review-item" data-severity="${escapeAttr(sev.key)}" data-source="${escapeAttr(item?.source || 'ka04')}">
    <div class="fleet-review-item-main">
      <div class="fleet-review-item-meta">
        <span class="fleet-review-enclosure">${escapeHtml(encName)}</span>
        <span class="fleet-review-pill ${sev.pillClass}">${escapeHtml(sev.label)}</span>
        ${buzzPill}
        ${probeMarkup}
      </div>
      <p class="fleet-review-item-title">${escapeHtml(title)}</p>
      ${evidence ? `<p class="fleet-review-item-evidence">${escapeHtml(evidence)}</p>` : ''}
    </div>
    ${renderItemActions(item, opts)}
  </li>`;
}

function renderTierGroup(heading, items, opts) {
  if (!items.length) return '';
  const countLabel = items.length === 1 ? '1 item' : `${items.length} items`;
  return `<section class="fleet-review-tier" aria-label="${escapeAttr(heading)}">
    <h4 class="fleet-review-tier-heading">
      <span>${escapeHtml(heading)}</span>
      <span class="fleet-review-tier-count">${escapeHtml(countLabel)}</span>
    </h4>
    <ul class="fleet-review-list">${items.map(item => renderItemRow(item, opts)).join('')}</ul>
  </section>`;
}

function renderReviewedMarkup(reviewedItems, names, timezone) {
  return reviewedItems.map(item => {
    const encName = itemEnclosureLabel(item, names);
    const title = itemDisplayTitle(item, item?.issue_key || 'Reviewed item');
    const actor = cleanCopy(item?.reviewed_by || item?.actor || '');
    const when = formatTimestamp(item?.reviewed_at, timezone);
    const metaParts = [];
    if (actor) metaParts.push(`Reviewed by ${actor}`);
    else metaParts.push('Reviewed');
    if (when) metaParts.push(when);
    return `<div class="fleet-review-reviewed-row">
      <strong>${escapeHtml(encName)} · ${escapeHtml(title)}</strong>
      <p class="evidence-meta">${escapeHtml(metaParts.join(' · '))}</p>
    </div>`;
  }).join('');
}

function coverageReasonList(enc) {
  const raw = [];
  if (Array.isArray(enc?.reasons)) raw.push(...enc.reasons);
  if (Array.isArray(enc?.flags)) raw.push(...enc.flags);
  if (Array.isArray(enc?.notes)) raw.push(...enc.notes);
  if (typeof enc?.sensor_status === 'string' && COVERAGE_REASON_LABELS[enc.sensor_status]) {
    raw.push(enc.sensor_status);
  }
  if (typeof enc?.coverage_status === 'string' && COVERAGE_REASON_LABELS[enc.coverage_status]) {
    raw.push(enc.coverage_status);
  }
  if (typeof enc?.status === 'string' && COVERAGE_REASON_LABELS[enc.status]) {
    raw.push(enc.status);
  }
  if (enc?.checks && typeof enc.checks === 'object') {
    for (const [key, check] of Object.entries(enc.checks)) {
      if (key === 'basking_probes' && Array.isArray(check)) {
        for (const entry of check) {
          if (!entry || typeof entry !== 'object' || entry.status === 'available') continue;
          const reasonText = (typeof entry.reason === 'string' && COVERAGE_REASON_LABELS[entry.reason])
            || (entry.status !== 'unavailable' && typeof entry.status === 'string' && COVERAGE_REASON_LABELS[entry.status])
            || 'Unavailable';
          const label = cleanCopy(entry.label || '').trim();
          raw.push(label ? `${label}: ${reasonText}` : reasonText);
        }
        continue;
      }
      if (!check || typeof check !== 'object' || Array.isArray(check)) continue;
      if (check.status === 'unavailable') {
        if (key === 'basking' && check.reason === 'schedule_unavailable') {
          raw.push('Lighting schedule unavailable (basking above-max overheating checks still active)');
        } else if (typeof check.reason === 'string' && COVERAGE_REASON_LABELS[check.reason]) {
          raw.push(check.reason);
        } else {
          raw.push('Unavailable');
        }
        continue;
      }
      if (typeof check.status === 'string' && COVERAGE_REASON_LABELS[check.status]) {
        raw.push(check.status);
      }
      if (typeof check.reason === 'string' && COVERAGE_REASON_LABELS[check.reason]) {
        raw.push(check.reason);
      }
    }
  }
  const seen = new Set();
  const labels = [];
  for (const entry of raw) {
    const text = typeof entry === 'string'
      ? (COVERAGE_REASON_LABELS[entry] || cleanCopy(entry))
      : (typeof entry?.message === 'string' ? cleanCopy(entry.message) : '');
    if (!text || seen.has(text)) continue;
    seen.add(text);
    labels.push(text);
  }
  return labels;
}

function renderCoverageMarkup(snapshot, names) {
  const parts = [];
  if (snapshot?.degraded === true && Array.isArray(snapshot.degraded_reasons)) {
    const seenDegraded = new Set();
    for (const reason of snapshot.degraded_reasons) {
      const text = typeof reason === 'string'
        ? (COVERAGE_REASON_LABELS[reason] || cleanCopy(reason))
        : '';
      if (!text || seenDegraded.has(text)) continue;
      seenDegraded.add(text);
      parts.push(`<p class="fleet-review-disclosure-note fleet-review-disclosure-note-warning">${escapeHtml(text)}</p>`);
    }
  }

  const enclosures = Array.isArray(snapshot?.enclosures) ? snapshot.enclosures : [];
  for (const enc of enclosures) {
    const reasons = coverageReasonList(enc);
    if (!reasons.length) continue;
    const id = enc?.terrarium_id || enc?.terrarium || enc?.id || '';
    const encName = cleanCopy(enc?.enclosure_name || enc?.name || (id && names.get(id)) || id || 'Enclosure');
    parts.push(`<div class="fleet-review-coverage-row">
      <strong>${escapeHtml(encName)}</strong>
      <p class="evidence-meta">${escapeHtml(reasons.join(' · '))}</p>
    </div>`);
  }

  const mutedBuzzCount = Number(snapshot?.buzz?.muted_active_count);
  if (Number.isFinite(mutedBuzzCount) && mutedBuzzCount > 0) {
    const count = Math.trunc(mutedBuzzCount);
    const mutedLabel = count === 1
      ? '1 active monitoring incident muted in Buzz.'
      : `${count} active monitoring incidents muted in Buzz.`;
    parts.push(`<p class="fleet-review-disclosure-note">${escapeHtml(mutedLabel)}</p>`);
  }

  const probeSafety = cleanCopy(snapshot?.disclosures?.probe_safety || PROBE_SAFETY_DISCLOSURE);
  parts.push(`<p class="fleet-review-disclosure-note">${escapeHtml(probeSafety)}</p>`);

  const retrospective = cleanCopy(snapshot?.disclosures?.retrospective_schedule || '');
  if (retrospective) {
    parts.push(`<p class="fleet-review-disclosure-note">${escapeHtml(retrospective)}</p>`);
  }
  return parts.join('');
}

function renderHeaderBadges(ctx, snapshot, tier1Count, tier2Count) {
  const badges = [];
  const demo = ctx?.state?.demoModeActive === true || snapshot?.scope === 'demo';
  if (demo) {
    badges.push('<span class="fleet-review-pill fleet-review-pill-info">Demo · Read-only</span>');
  } else if (snapshot?.read_only === true) {
    badges.push('<span class="fleet-review-pill fleet-review-pill-info">Read-only</span>');
  }
  if (snapshot?.restored_mode === true) {
    badges.push('<span class="fleet-review-pill fleet-review-pill-warning">Restored cache</span>');
  }
  if (snapshot?.degraded === true) {
    badges.push('<span class="fleet-review-pill fleet-review-pill-warning">Partial</span>');
  }
  if (tier1Count > 0) {
    badges.push(`<span class="fleet-review-pill fleet-review-pill-danger">${tier1Count} source</span>`);
  }
  if (tier2Count > 0) {
    badges.push(`<span class="fleet-review-pill fleet-review-pill-warning">${tier2Count} climate</span>`);
  }
  return badges.join('');
}

export function renderOverviewCue(model) {
  const doc = model.doc;
  const cue = getEl(doc, 'fleet-review-overview-cue');
  if (!cue) return;

  const snapshot = model.snapshot;
  if (!snapshot) {
    if (!cue.hidden && cue.contains(doc.activeElement)) {
      getEl(doc, 'tab-overview-heading')?.focus();
    }
    cue.hidden = true;
    cue.textContent = '';
    cue.removeAttribute('aria-label');
    return;
  }

  const buzzOverview = getEl(doc, 'buzz-overview');
  const buzzVisible = Boolean(buzzOverview && !buzzOverview.hidden);
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  const counts = snapshot.counts || {};

  const nonBuzzCount = Number.isFinite(Number(counts.non_buzz_active))
    ? Number(counts.non_buzz_active)
    : items.filter(item => item?.source !== 'buzz').length;
  const totalCount = Number.isFinite(Number(counts.total_active))
    ? Number(counts.total_active)
    : items.length;

  const activeCount = buzzVisible ? nonBuzzCount : totalCount;
  if (activeCount <= 0) {
    if (!cue.hidden && cue.contains(doc.activeElement)) {
      getEl(doc, 'tab-overview-heading')?.focus();
    }
    cue.hidden = true;
    cue.textContent = '';
    cue.removeAttribute('aria-label');
    return;
  }

  const nonBuzzItems = items.filter(item => item?.source !== 'buzz');
  const climateOnly = buzzVisible && nonBuzzItems.length > 0 && nonBuzzItems.every(item => item?.tier === 2);
  const noun = climateOnly
    ? (activeCount === 1 ? 'climate review item' : 'climate review items')
    : (activeCount === 1 ? 'review item' : 'review items');
  const label = `${activeCount} ${noun}`;

  cue.hidden = false;
  cue.setAttribute('aria-label', `Open fleet review queue: ${label}`);
  cue.innerHTML = `<span class="fleet-review-cue-dot" aria-hidden="true"></span><span>${escapeHtml(label)}</span><span class="fleet-review-cue-arrow" aria-hidden="true">→</span>`;
}

export function renderFleetReviewQueue(model) {
  const { ctx, doc, snapshot, loading, busy, error, feedback, feedbackTone } = model;
  const section = getEl(doc, 'fleet-review-queue');
  renderOverviewCue(model);
  if (!section) return;

  const refreshBtn = getEl(doc, 'btn-fleet-review-refresh');
  if (refreshBtn) refreshBtn.disabled = Boolean(loading || busy);

  const feedbackEl = getEl(doc, 'fleet-review-feedback');
  if (feedbackEl) {
    feedbackEl.textContent = cleanCopy(feedback || '');
    feedbackEl.hidden = !feedback;
    if (feedbackTone) feedbackEl.dataset.tone = feedbackTone;
    else delete feedbackEl.dataset.tone;
  }

  const errorEl = getEl(doc, 'fleet-review-error');
  if (errorEl) {
    if (error) {
      errorEl.hidden = false;
      errorEl.innerHTML = `<span>${escapeHtml(cleanCopy(error))}</span><button type="button" class="btn secondary small" data-fleet-review-refresh>Retry</button>`;
    } else {
      errorEl.hidden = true;
      errorEl.innerHTML = '';
    }
  }

  const badgesEl = getEl(doc, 'fleet-review-badges');
  const statusEl = getEl(doc, 'fleet-review-status');
  const activeEl = getEl(doc, 'fleet-review-active');
  const reviewedDetails = getEl(doc, 'fleet-review-reviewed-disclosure');
  const reviewedCount = getEl(doc, 'fleet-review-reviewed-count');
  const reviewedList = getEl(doc, 'fleet-review-reviewed-list');
  const coverageDetails = getEl(doc, 'fleet-review-coverage-disclosure');
  const coverageBody = getEl(doc, 'fleet-review-coverage-body');

  if (!snapshot) {
    if (badgesEl) badgesEl.innerHTML = '';
    if (statusEl) statusEl.textContent = loading ? 'Checking fleet review queue...' : '';
    if (activeEl) activeEl.innerHTML = '';
    if (reviewedDetails) reviewedDetails.hidden = true;
    if (reviewedCount) reviewedCount.textContent = '';
    if (reviewedList) reviewedList.innerHTML = '';
    if (coverageDetails) coverageDetails.hidden = true;
    if (coverageBody) coverageBody.innerHTML = '';
    return;
  }

  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  const reviewedItems = Array.isArray(snapshot.reviewed_items) ? snapshot.reviewed_items : [];
  const tier1 = items.filter(item => item?.tier === 1);
  const tier2 = items.filter(item => item?.tier !== 1);
  const names = enclosureNameMap(ctx, snapshot);
  const readOnly = isSnapshotReadOnly(ctx, snapshot);
  const isOwner = ctx?.state?.auth?.role === 'owner';

  if (badgesEl) badgesEl.innerHTML = renderHeaderBadges(ctx, snapshot, tier1.length, tier2.length);

  if (statusEl) {
    const meta = [];
    const ts = formatTimestamp(snapshot.generated_at, snapshot.timezone);
    if (ts) meta.push(`Checked ${ts}`);
    if (snapshot.timezone) meta.push(cleanCopy(snapshot.timezone));
    const windowLabel = typeof snapshot.window === 'string'
      ? cleanCopy(snapshot.window)
      : cleanCopy(snapshot.window?.label || 'Rolling 24h');
    if (windowLabel) meta.push(windowLabel);
    statusEl.textContent = loading ? 'Refreshing fleet review queue...' : meta.join(' · ');
  }

  if (activeEl) {
    if (items.length === 0) {
      const emptyLabel = cleanCopy(snapshot.empty_label || EMPTY_QUEUE_LABEL);
      const ts = formatTimestamp(snapshot.generated_at, snapshot.timezone);
      const metaLine = ts
        ? `Rolling 24h window · Checked ${ts}${snapshot.timezone ? ` · ${cleanCopy(snapshot.timezone)}` : ''}`
        : 'Rolling 24h window across configured enclosures.';
      activeEl.innerHTML = `<div class="fleet-review-empty">
        <p class="fleet-review-empty-title">${escapeHtml(emptyLabel)}</p>
        <p class="evidence-meta">${escapeHtml(metaLine)}</p>
      </div>`;
    } else {
      const opts = { busy, readOnly, names, isOwner };
      activeEl.innerHTML = [
        renderTierGroup('Source & probe checks', tier1, opts),
        renderTierGroup('Climate & basking deviations', tier2, opts)
      ].filter(Boolean).join('');
    }
  }

  if (reviewedDetails && reviewedCount && reviewedList) {
    reviewedDetails.hidden = reviewedItems.length === 0;
    reviewedCount.textContent = `(${reviewedItems.length})`;
    reviewedList.innerHTML = reviewedItems.length > 0
      ? renderReviewedMarkup(reviewedItems, names, snapshot.timezone)
      : '';
  }

  if (coverageDetails && coverageBody) {
    coverageDetails.hidden = false;
    coverageBody.innerHTML = renderCoverageMarkup(snapshot, names);
  }
}
