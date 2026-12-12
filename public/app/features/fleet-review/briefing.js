import { escapeAttr, escapeHtml } from '../../domain/html-escape.js';
import { experimentalFeatureEnabled } from '../../core/experimental-access.js';
import { canUseKeeperProvider } from '../keeper-ai/identity.js';
import { canonicalProviderName, hostedProvider, retentionCopy } from '../keeper-ai/providers.js';
import { keeperError } from '../keeper-ai/presentation.js';
import { clientContractError, sanitizeServerRejection } from '../keeper-ai/api.js';

const ENDPOINTS = Object.freeze({
  prepare: '/api/keeper-ai/fleet-briefing/prepare', generate: '/api/keeper-ai/fleet-briefing/generate',
  evidence: '/api/keeper-ai/fleet-briefing/evidence', close: '/api/keeper-ai/fleet-briefing/close'
});
const REQUEST_TIMEOUT_MS = 120000;
const MAX_TIMEOUT_MS = 2147483647;
const MAX_TEXT_LENGTH = 16000;
const MAX_LIST_ITEMS = 100;
const MAX_PATTERNS = 30;
const CONFIDENCE_LEVELS = new Set(['High', 'Medium', 'Low']);

const PATTERN_CATEGORIES = Object.freeze({
  room_correlated: Object.freeze({ label: 'Room correlated', tone: 'cyan' }),
  multi_enclosure_shared: Object.freeze({ label: 'Shared across enclosures', tone: 'warning' }),
  enclosure_isolated: Object.freeze({ label: 'Isolated enclosure', tone: 'forest' }),
  coverage_gap: Object.freeze({ label: 'Coverage gap', tone: 'muted' })
});
const REFERENCE_STATUS_LABELS = Object.freeze({
  available: 'Room reference included', insufficient_coverage: 'Room reference coverage limited',
  unavailable: 'Room reference unavailable', omitted: 'Room reference omitted to fit size limit',
  not_configured: 'Room reference not configured'
});
const EVIDENCE_FIELD_LABELS = Object.freeze({
  temp_c: 'Air temperature (°C)', humidity_pct: 'Relative humidity (%)',
  coverage_pct: 'Measurement coverage (%)', sample_count: 'Contributing samples',
  supported_ms: 'Supported duration (ms)', min_c: 'Minimum (°C)', max_c: 'Maximum (°C)',
  min_pct: 'Minimum (%)', max_pct: 'Maximum (%)'
});
const EVIDENCE_STATES = Object.freeze({
  not_measured: 'Not measured', not_configured: 'Not configured', not_applicable: 'Not applicable',
  no_records: 'No records', unavailable: 'Unavailable', partial: 'Partial evidence', empty: 'No records'
});

const PAUSED_NOTICE = 'Keeper AI is currently off. This briefing remains readable here, and new requests are paused.';
const PAUSED_EVIDENCE_TITLE = 'Keeper AI is off; uncached evidence cannot be fetched';
const UNAVAILABLE_NOTICE = 'AI fleet briefings require a signed-in Keeper or Owner in a real workspace with a configured, validated provider.';
const STALE_QUEUE_NOTICE = 'The fleet review queue has changed since this briefing snapshot. Close or prepare a new briefing to use the latest queue.';
const SNAPSHOT_MISMATCH_COPY = 'The fleet review queue changed since it loaded. The queue has been refreshed; review it and prepare the briefing again.';
const EXPIRY_NOTICE = 'This AI fleet briefing expired and was cleared.';
const SAFETY_FOOTER_COPY = 'AI can make mistakes. Check important findings against the evidence. Gaia Terrarium Tracker provides environmental monitoring support, not veterinary advice.';
const NOT_SENT_COPY = 'Not sent: keeper notes, care sheets, raw sensor logs, raw history arrays, photos, filesystem paths, and credentials are excluded.';

const cleanCopy = value => String(value ?? '').replace(/\u2014/g, ' · ');
const getEl = (doc, id) => doc?.getElementById?.(id) || null;
const getFetch = model => model.ctx?.deps?.fetch || model.win?.fetch?.bind(model.win) || globalThis.fetch;
const isPlainObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const isText = value => typeof value === 'string' && value.length <= MAX_TEXT_LENGTH;
const isNonEmptyText = value => isText(value) && value.trim().length > 0;
const isStringList = value => Array.isArray(value) && value.length <= MAX_LIST_ITEMS && value.every(isText);
const warningBanner = text => (text ? `<p class="fleet-briefing-notice" data-tone="warning" role="status">${escapeHtml(text)}</p>` : '');

export function workspaceIdentity(ctx) {
  const s = ctx?.state;
  return JSON.stringify([
    Boolean(s?.demoModeActive), s?.demoTerrariumId || '', Boolean(s?.auth?.enabled),
    Boolean(s?.auth?.authenticated), s?.auth?.role || '', s?.auth?.userId || ''
  ]);
}

function identityMatches(model, expected) {
  if (workspaceIdentity(model.ctx) === expected) return true;
  closeFleetBriefing(model, { render: true });
  return false;
}

function pinnedSnapshotHash(b) {
  return b?.briefing?.fleet_snapshot_hash || b?.briefing?.provenance?.fleet_snapshot_hash
    || b?.prepared?.fleet_snapshot_hash || b?.prepared?.manifest?.fleet_snapshot_hash || '';
}

function isBriefingExpired(b) {
  const expiresAt = b?.briefing?.expires_at || b?.prepared?.expires_at;
  const targetMs = expiresAt ? Date.parse(expiresAt) : NaN;
  return Number.isFinite(targetMs) && targetMs <= Date.now();
}

function clearExpiryTimer(model) {
  const b = model?.briefing;
  if (!b || b.expiryTimer == null) return;
  (typeof model.win?.clearTimeout === 'function' ? model.win.clearTimeout : clearTimeout)(b.expiryTimer);
  b.expiryTimer = null;
}

function expireBriefing(model) {
  const b = model?.briefing;
  if (!b || (!b.prepared && !b.briefing)) return;
  closeFleetBriefing(model, { render: false });
  b.expiredNotice = EXPIRY_NOTICE;
  renderFleetBriefing(model);
}

function scheduleExpiryTimer(model, expiresAt) {
  clearExpiryTimer(model);
  const targetMs = expiresAt ? Date.parse(expiresAt) : NaN;
  if (!model?.briefing || !Number.isFinite(targetMs)) return;
  const delay = targetMs - Date.now();
  if (delay <= 0) { expireBriefing(model); return; }
  const setTimer = typeof model.win?.setTimeout === 'function' ? model.win.setTimeout.bind(model.win) : setTimeout;
  const expectedId = model.briefing.briefing?.briefing_id || model.briefing.prepared?.briefing_id || '';
  model.briefing.expiryTimer = setTimer(() => {
    const b = model.briefing;
    if (!b) return;
    b.expiryTimer = null;
    const activeId = b.briefing?.briefing_id || b.prepared?.briefing_id || '';
    if (!activeId || (expectedId && activeId !== expectedId)) return;
    if (Date.now() < targetMs) scheduleExpiryTimer(model, expiresAt);
    else expireBriefing(model);
  }, Math.min(delay, MAX_TIMEOUT_MS));
}

function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num < 0) return 'Unknown size';
  if (num < 1024) return `${Math.round(num)} bytes`;
  const kib = num / 1024;
  return `${Number.isInteger(kib) ? kib : kib.toFixed(1)} KiB`;
}

function formatTimestamp(value, timezone) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return cleanCopy(value);
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', ...(timezone ? { timeZone: timezone } : {})
    }).format(date);
  } catch {
    return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  }
}

function enclosureNameMap(ctx, snapshot) {
  const map = new Map();
  for (const item of ctx?.state?.terrariumsRegistry || []) if (item?.id) map.set(item.id, item.name || item.id);
  for (const enc of snapshot?.enclosures || []) {
    const id = enc?.terrarium_id || enc?.terrarium || enc?.id;
    if (id && (enc?.enclosure_name || enc?.name)) map.set(id, enc.enclosure_name || enc.name);
  }
  return map;
}

function friendlyScopeName(scopeId, names) {
  const raw = String(scopeId || '').trim();
  if (!raw || /^(fleet|all)$/i.test(raw)) return 'All enclosures';
  if (names.has(raw)) return cleanCopy(names.get(raw));
  if (/^room([_-]?ref(erence)?)?$/i.test(raw) || raw === 'ambient') return 'Room reference';
  return cleanCopy(raw);
}

function isBriefingUnavailable(ctx, snapshot) {
  return Boolean(ctx?.state?.demoModeActive === true || snapshot?.scope === 'demo'
    || snapshot?.read_only === true || !canUseKeeperProvider(ctx?.state?.auth));
}

function cachedReadinessHint(ctx) {
  const status = ctx?.state?.keeperReview?.status;
  if (!isPlainObject(status)) return '';
  if (status.provider_selection_required === true) return 'No AI provider is active. The Owner can choose one in Keeper AI Settings.';
  if (status.configured === false) return 'Keeper AI is not configured yet. The Owner can connect a provider in Keeper AI Settings.';
  if (status.validated === false) return 'The saved model needs a successful test in Keeper AI Settings before preparing a briefing.';
  if (status.enabled === false) return 'Keeper AI is currently turned off in Keeper AI Settings.';
  if (Number.isInteger(status.daily_limit) && Number.isInteger(status.usage?.calls) && status.usage.calls >= status.daily_limit) {
    return 'The daily provider request limit has been reached. Briefings can resume on the next usage day.';
  }
  return '';
}

function remainingDailyAllowanceNote(ctx, providerName, hosted) {
  const status = !hosted ? ctx?.state?.keeperReview?.status : null;
  if (!isPlainObject(status) || !Number.isInteger(status.daily_limit) || !Number.isInteger(status.usage?.calls)) return '';
  if (status.daily_limit - status.usage.calls !== 1) return '';
  return `Only 1 shared daily request remains. ${providerName} may need up to 2 requests (token check and generation), so this briefing may not complete until the next usage day.`;
}

function retryAfterValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined;
  if (typeof value === 'string' && value.length <= 32 && /^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value))) return value;
  return undefined;
}

function postBriefingJson(model, url, body, { signal, keepalive = false } = {}) {
  const fetchImpl = getFetch(model);
  if (typeof fetchImpl !== 'function') return Promise.reject(Object.assign(new Error('Fetch unavailable'), { code: 'REQUEST_FAILED' }));
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) controller.abort();

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(Object.assign(new Error('Request deadline'), { code: 'TIMEOUT' })); }, REQUEST_TIMEOUT_MS);
  });
  const acquire = async () => {
    const response = await fetchImpl(url, {
      method: 'POST', cache: 'no-store', keepalive, signal: controller.signal,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {})
    });
    if (response.ok && response.status === 204) return null;
    let data;
    try { data = await response.json(); }
    catch { throw Object.assign(clientContractError('Unreadable response'), { status: response.status }); }
    if (response.ok) return data;
    const rejection = sanitizeServerRejection(data?.rejection);
    throw Object.assign(new Error('Fleet briefing request failed'), {
      code: typeof data?.code === 'string' ? data.code.slice(0, 100) : 'REQUEST_FAILED',
      status: response.status, ...(rejection ? { rejection } : {}),
      retryAfter: retryAfterValue(data?.retry_after) ?? retryAfterValue(response.headers?.get?.('Retry-After'))
    });
  };
  return Promise.race([acquire(), timeout]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  });
}

function validatePreparedBriefing(data) {
  const manifest = data?.manifest;
  if (!isPlainObject(data) || !isNonEmptyText(data.briefing_id) || !isPlainObject(manifest)
    || canonicalProviderName(manifest.provider) === 'Unknown provider'
    || !isPlainObject(manifest.model) || !isNonEmptyText(manifest.model.id)
    || !Number.isInteger(manifest.evidence_count) || manifest.evidence_count < 0
    || !isNonEmptyText(manifest.fleet_snapshot_hash)
    || (data.fleet_snapshot_hash !== undefined && data.fleet_snapshot_hash !== manifest.fleet_snapshot_hash)
    || (data.expires_at !== undefined && !Number.isFinite(Date.parse(data.expires_at)))) {
    throw clientContractError('Invalid prepared fleet briefing');
  }
  return data;
}

function isValidPattern(pattern) {
  return isPlainObject(pattern) && Object.hasOwn(PATTERN_CATEGORIES, pattern.category)
    && isNonEmptyText(pattern.title) && isNonEmptyText(pattern.detail)
    && isStringList(pattern.scope_ids) && isStringList(pattern.evidence_ids)
    && CONFIDENCE_LEVELS.has(pattern.confidence) && isText(pattern.uncertainty);
}

function validateGeneratedBriefing(data, prepared) {
  const response = data?.response;
  const provenance = data?.provenance;
  const preparedHash = prepared?.fleet_snapshot_hash;
  const manifestHash = prepared?.manifest?.fleet_snapshot_hash;
  const hashMismatch = preparedHash
    ? data?.fleet_snapshot_hash !== preparedHash
    : Boolean(data?.fleet_snapshot_hash && manifestHash && data.fleet_snapshot_hash !== manifestHash);
  if (!isPlainObject(data) || data.briefing_id !== prepared?.briefing_id || hashMismatch
    || !isPlainObject(response) || !isNonEmptyText(response.briefing_summary)
    || !Array.isArray(response.cross_enclosure_patterns) || response.cross_enclosure_patterns.length > MAX_PATTERNS
    || !response.cross_enclosure_patterns.every(isValidPattern)
    || !isStringList(response.missing_limited_evidence) || !isStringList(response.manual_checks)
    || !isStringList(response.approved_source_views) || !isPlainObject(provenance)
    || !isNonEmptyText(provenance.provider) || !isNonEmptyText(provenance.model)
    || !Number.isFinite(Date.parse(provenance.generated_at))
    || (data.source_views !== undefined && !isPlainObject(data.source_views))) {
    throw clientContractError('Invalid fleet briefing response');
  }
  return data;
}

function validateEvidenceFact(data, expectedEvidenceId, expectedBriefingId, expectedHash) {
  const fact = isPlainObject(data?.evidence) ? data.evidence : data;
  const briefingId = fact?.briefing_id ?? data?.briefing_id;
  const snapshotHash = fact?.fleet_snapshot_hash ?? data?.fleet_snapshot_hash;
  if (!isPlainObject(fact) || !isNonEmptyText(fact.id) || !isNonEmptyText(fact.label)
    || (expectedEvidenceId && fact.id !== expectedEvidenceId)
    || (briefingId != null && expectedBriefingId && briefingId !== expectedBriefingId)
    || (snapshotHash != null && expectedHash && snapshotHash !== expectedHash)) {
    throw clientContractError('Invalid fleet briefing evidence');
  }
  return fact;
}

function resolveSourceViewAction(sourceView) {
  if (!isPlainObject(sourceView)) return null;
  const terrariumId = String(sourceView.terrarium_id || sourceView.terrarium || sourceView.enclosure_id || sourceView.scope_id || '').trim();
  if (!terrariumId || /[:/\\]/.test(terrariumId)) return null;
  const kind = String(sourceView.view || sourceView.kind || sourceView.target || sourceView.action || sourceView.type || '').toLowerCase();
  if (kind === 'fleet_queue' || kind === 'reference_report' || kind.includes('reference')) return null;
  const scopeName = isNonEmptyText(sourceView.scope_name) ? cleanCopy(sourceView.scope_name) : '';
  if (kind.includes('setting') || kind.includes('basking') || kind.includes('probe') || kind.includes('target')) {
    return { action: 'open-settings', terrariumId, scopeName, label: 'Open Settings' };
  }
  return { action: 'open-report', terrariumId, scopeName, label: 'Open report' };
}

function readManifestCounts(manifest) {
  const source = isPlainObject(manifest.counts) ? manifest.counts
    : isPlainObject(manifest.scope_counts) ? manifest.scope_counts : manifest;
  const countOf = key => (Number.isInteger(source[key]) && source[key] >= 0 ? source[key] : null);
  const parts = [
    ['enclosures_total', n => `${n} ${n === 1 ? 'enclosure' : 'enclosures'}`],
    ['active_items', n => `${n} active ${n === 1 ? 'item' : 'items'}`],
    ['reviewed_items', n => `${n} reviewed`],
    ['coverage_gaps', n => `${n} coverage ${n === 1 ? 'limit' : 'limits'}`]
  ].map(([key, format]) => { const n = countOf(key); return n === null ? '' : format(n); }).filter(Boolean);
  const refStatus = manifest.reference_status ?? source.reference_status ?? manifest.room_reference?.status;
  if (typeof refStatus === 'string' && Object.hasOwn(REFERENCE_STATUS_LABELS, refStatus)) {
    parts.push(REFERENCE_STATUS_LABELS[refStatus]);
  } else {
    const roomRaw = source.reference_zone_included ?? source.room_reference_included
      ?? manifest.reference_zone_included ?? manifest.room_reference_included
      ?? manifest.room_reference?.included ?? manifest.room_reference?.configured
      ?? manifest.room_reference_configured ?? (typeof manifest.room_reference === 'boolean' ? manifest.room_reference : undefined);
    parts.push(roomRaw === true ? 'Room reference included' : 'Room reference not configured');
  }
  return parts.join(' · ');
}

function formatWindowText(manifest) {
  const win = manifest.window;
  let base = 'Rolling 24h';
  if (typeof win === 'string' && win.trim()) base = cleanCopy(win.trim());
  else if (isPlainObject(win) && isNonEmptyText(win.label)) base = cleanCopy(win.label);
  else if (isPlainObject(win) && isNonEmptyText(win.start_at) && isNonEmptyText(win.end_at)) {
    const start = formatTimestamp(win.start_at, manifest.timezone);
    const end = formatTimestamp(win.end_at, manifest.timezone);
    if (start && end) base = `Rolling 24h (${start} to ${end})`;
  } else if (isNonEmptyText(manifest.window_label)) base = cleanCopy(manifest.window_label);
  return isNonEmptyText(manifest.timezone) ? `${base} · ${cleanCopy(manifest.timezone)}` : base;
}

function formatOmissionsText(omissions) {
  if (!omissions) return '';
  if (typeof omissions === 'string') return cleanCopy(omissions);
  if (Array.isArray(omissions)) {
    return omissions.map(item => {
      if (typeof item === 'string') return cleanCopy(item);
      if (!isPlainObject(item)) return '';
      const section = isNonEmptyText(item.section) ? cleanCopy(item.section.replace(/_/g, ' ')) : 'details';
      return `${section}${Number.isInteger(item.count) && item.count > 0 ? ` (${item.count})` : ''}`;
    }).filter(Boolean).join(', ');
  }
  return isPlainObject(omissions)
    ? Object.entries(omissions).map(([k, v]) => `${cleanCopy(k.replace(/_/g, ' '))}: ${cleanCopy(v)}`).join(', ')
    : '';
}

function renderManifestMarkup(model, { canSend, controlsDisabled, isQueueStale }) {
  const b = model.briefing;
  const manifest = b.prepared.manifest;
  const providerName = canonicalProviderName(manifest.provider);
  const modelName = manifest.model.name && manifest.model.name !== manifest.model.id
    ? `${cleanCopy(manifest.model.name)} (${cleanCopy(manifest.model.id)})` : cleanCopy(manifest.model.id);
  const evidenceText = `${manifest.evidence_count} typed ${manifest.evidence_count === 1 ? 'fact' : 'facts'}`;
  const hasBytes = Number.isFinite(Number(manifest.projection_bytes));
  const hasLimit = Number.isFinite(Number(manifest.projection_limit_bytes));
  const sizeText = hasBytes && hasLimit ? `${formatBytes(manifest.projection_bytes)} / ${formatBytes(manifest.projection_limit_bytes)}`
    : hasBytes ? formatBytes(manifest.projection_bytes) : 'Within briefing size limit';
  const omissions = formatOmissionsText(manifest.omissions);
  const compactionBlock = manifest.compacted === true
    ? `<p class="fleet-briefing-compaction">Some lower-priority details were summarized or omitted to fit within the briefing size limit.${omissions ? ` Omissions: ${escapeHtml(omissions)}.` : ''}</p>` : '';
  const hosted = hostedProvider(manifest.provider);
  const recipientPrefix = hosted ? `Recipient: ${escapeHtml(cleanCopy(hosted.recipient))}. ` : '';
  const consentRequestCopy = hosted
    ? 'using one shared daily request' : 'using up to two shared daily requests (token check and generation)';
  const isGenerating = b.phase === 'generating';

  return `<section class="fleet-briefing-manifest" aria-labelledby="fleet-briefing-manifest-heading">
    <h5 id="fleet-briefing-manifest-heading" class="fleet-briefing-section-heading" tabindex="-1">Review what will be sent</h5>
    ${warningBanner(isQueueStale ? STALE_QUEUE_NOTICE : '')}
    <dl class="fleet-briefing-manifest-grid">
      <div><dt>Provider and model</dt><dd>${escapeHtml(providerName)} · ${escapeHtml(modelName)}</dd></div>
      <div><dt>Scope summary</dt><dd>${escapeHtml(readManifestCounts(manifest))}</dd></div>
      <div><dt>Evidence and size</dt><dd>${escapeHtml(evidenceText)} · ${escapeHtml(sizeText)}</dd></div>
      <div><dt>Snapshot window and hash</dt><dd>${escapeHtml(formatWindowText(manifest))} · <code class="fleet-briefing-hash">${escapeHtml(cleanCopy(manifest.fleet_snapshot_hash.slice(0, 12)))}</code></dd></div>
    </dl>
    ${compactionBlock}
    <p class="fleet-briefing-not-sent">${escapeHtml(NOT_SENT_COPY)}</p>
    <p class="evidence-meta fleet-briefing-retention">${recipientPrefix}${escapeHtml(cleanCopy(retentionCopy))}</p>
    ${warningBanner(remainingDailyAllowanceNote(model.ctx, providerName, hosted))}
    <label class="form-check fleet-briefing-consent">
      <input type="checkbox" id="fleet-briefing-consent" data-dirty-ignore="true"${b.consentChecked ? ' checked' : ''}${controlsDisabled || isGenerating ? ' disabled' : ''}>
      <span class="fleet-briefing-consent-label">I understand that clicking "Send &amp; brief" sends only this summarized fleet snapshot (no notes, photos, or raw logs) to ${escapeHtml(providerName)} ${consentRequestCopy}. Unsuccessful or rejected requests can still use daily allowance.</span>
    </label>
    <div class="fleet-briefing-actions">
      <button type="button" id="btn-fleet-briefing-send" class="btn primary small" data-fleet-briefing-action="generate"${canSend ? '' : ' disabled'}${isGenerating ? ' aria-busy="true"' : ''}>${isGenerating ? 'Generating briefing...' : 'Send &amp; brief'}</button>
      <button type="button" class="btn tertiary small" data-fleet-briefing-action="cancel">Cancel</button>
    </div>
  </section>`;
}

function evidenceFieldLabel(key) {
  return EVIDENCE_FIELD_LABELS[key] || key
    .replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_pct$/, ' (%)').replace(/_ms$/, ' (ms)')
    .replace(/_c$/, ' (°C)').replace(/_/g, ' ').replace(/^./, ch => ch.toUpperCase());
}

function renderEvidenceValue(value, key = '') {
  if (value == null) return '<span class="evidence-meta">Not recorded</span>';
  if (Array.isArray(value)) {
    return value.length
      ? `<ol class="fleet-briefing-evidence-list">${value.map(item => `<li>${renderEvidenceValue(item, key)}</li>`).join('')}</ol>`
      : '<span class="evidence-meta">No entries</span>';
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    return entries.length
      ? `<dl class="fleet-briefing-inspector-facts">${entries.map(([name, item]) => `<div><dt>${escapeHtml(cleanCopy(evidenceFieldLabel(name)))}</dt><dd>${renderEvidenceValue(item, name)}</dd></div>`).join('')}</dl>`
      : '<span class="evidence-meta">No fields recorded</span>';
  }
  let formatted = typeof value === 'boolean' ? (value ? 'Yes' : 'No') : value;
  if (/status|state|reason/.test(key.toLowerCase()) && Object.hasOwn(EVIDENCE_STATES, value)) formatted = EVIDENCE_STATES[value];
  else if (/^unit$|_unit$/.test(key) && (value === 'c' || value === 'C')) formatted = '°C';
  else if (/^unit$|_unit$/.test(key) && value === 'percentage_points') formatted = 'percentage points';
  return `<span>${escapeHtml(cleanCopy(formatted))}</span>`;
}

function renderSourceNavButton(sourceView, names) {
  const nav = resolveSourceViewAction(sourceView);
  if (!nav) return '';
  const encName = nav.scopeName || friendlyScopeName(nav.terrariumId, names);
  return `<button type="button" class="btn tertiary small fleet-briefing-nav-btn" data-fleet-briefing-source="${escapeAttr(nav.action)}" data-terrarium="${escapeAttr(nav.terrariumId)}" aria-label="${escapeAttr(`${nav.label} for ${encName}`)}">${escapeHtml(nav.label)} · ${escapeHtml(encName)}</button>`;
}

function renderEvidenceChip(id, label, activeEvidenceId, paused, evidenceCache) {
  const disabledAttrs = paused && !evidenceCache?.get(id)?.data ? ` disabled title="${escapeAttr(PAUSED_EVIDENCE_TITLE)}"` : '';
  return `<button type="button" class="btn tertiary small fleet-briefing-evidence-chip" data-fleet-briefing-evidence="${escapeAttr(id)}" aria-pressed="${activeEvidenceId === id ? 'true' : 'false'}"${disabledAttrs}>${escapeHtml(label)}</button>`;
}

function renderInspectorMarkup(model, names) {
  const activeId = model.briefing.activeEvidenceId;
  const entry = activeId ? model.briefing.evidenceCache.get(activeId) : null;
  if (!activeId || !entry) return '';
  let bodyMarkup = '';
  if (entry.loading) bodyMarkup = `<p class="evidence-meta">Loading evidence ${escapeHtml(activeId)}...</p>`;
  else if (entry.error) bodyMarkup = `<p class="fleet-briefing-inspector-error" role="alert">${escapeHtml(cleanCopy(entry.error))}</p>`;
  else if (entry.data) {
    const fact = entry.data;
    const navBtn = renderSourceNavButton(fact.source_view, names);
    bodyMarkup = `<p class="fleet-briefing-inspector-label"><strong>${escapeHtml(cleanCopy(fact.label))}</strong></p>${fact.section ? `<p class="evidence-meta">Section: ${escapeHtml(cleanCopy(fact.section))}</p>` : ''}<div class="fleet-briefing-inspector-body">${renderEvidenceValue(fact.value)}</div>${navBtn ? `<div class="fleet-briefing-inspector-actions">${navBtn}</div>` : ''}`;
  }
  return `<aside id="fleet-briefing-inspector" class="fleet-briefing-inspector" role="region" aria-label="${escapeAttr(`Evidence detail for ${activeId}`)}" aria-live="polite"><div class="fleet-briefing-inspector-header"><h6 id="fleet-briefing-inspector-heading" class="fleet-briefing-inspector-title" tabindex="-1">Evidence fact <code class="fleet-briefing-hash">${escapeHtml(activeId)}</code></h6><button type="button" class="btn tertiary small" data-fleet-briefing-action="dismiss-evidence">Dismiss</button></div>${bodyMarkup}</aside>`;
}

function renderPatternCard(pattern, activeEvidenceId, names, { paused = false, evidenceCache = null } = {}) {
  const meta = PATTERN_CATEGORIES[pattern.category] || PATTERN_CATEGORIES.enclosure_isolated;
  const scopesMarkup = pattern.scope_ids.length
    ? `<div class="fleet-briefing-pattern-scopes">${pattern.scope_ids.map(id => `<span class="fleet-briefing-scope-chip">${escapeHtml(friendlyScopeName(id, names))}</span>`).join('')}</div>` : '';
  const evidenceMarkup = pattern.evidence_ids.length
    ? `<div class="fleet-briefing-evidence-row" aria-label="Cited evidence">${pattern.evidence_ids.map(id => renderEvidenceChip(id, id, activeEvidenceId, paused, evidenceCache)).join('')}</div>` : '';
  const uncertainty = cleanCopy(pattern.uncertainty || 'No additional uncertainty note supplied.');
  return `<article class="fleet-briefing-pattern" data-category="${escapeAttr(pattern.category)}" data-tone="${escapeAttr(meta.tone)}"><div class="fleet-briefing-pattern-meta"><span class="fleet-briefing-pill fleet-briefing-pill-${escapeAttr(meta.tone)}">${escapeHtml(meta.label)}</span><span class="fleet-briefing-pill fleet-briefing-pill-confidence">Confidence: ${escapeHtml(pattern.confidence)}</span></div>${scopesMarkup}<h6 class="fleet-briefing-pattern-title">${escapeHtml(cleanCopy(pattern.title))}</h6><p class="fleet-briefing-pattern-detail">${escapeHtml(cleanCopy(pattern.detail))}</p><p class="fleet-briefing-uncertainty"><strong>Uncertainty:</strong> ${escapeHtml(uncertainty)}</p>${evidenceMarkup}</article>`;
}

function renderOutputMarkup(model, { paused = false, isQueueStale = false } = {}) {
  const b = model.briefing;
  const { response: r, provenance: p, source_views: sourceViews = {} } = b.briefing;
  const names = enclosureNameMap(model.ctx, model.snapshot);
  const patternsMarkup = r.cross_enclosure_patterns.length
    ? `<div class="fleet-briefing-patterns">${r.cross_enclosure_patterns.map(item => renderPatternCard(item, b.activeEvidenceId, names, { paused, evidenceCache: b.evidenceCache })).join('')}</div>`
    : '<p class="evidence-meta">No cross-enclosure patterns were identified in this snapshot.</p>';
  const renderList = (items, empty) => (items.length
    ? `<ul class="fleet-briefing-list">${items.map(item => `<li>${escapeHtml(cleanCopy(item))}</li>`).join('')}</ul>`
    : `<p class="evidence-meta">${empty}</p>`);
  const sourcesMarkup = r.approved_source_views.length
    ? `<div class="fleet-briefing-sources">${r.approved_source_views.map(id => `<div class="fleet-briefing-source-item">${renderEvidenceChip(id, `Inspect ${id}`, b.activeEvidenceId, paused, b.evidenceCache)}${renderSourceNavButton(sourceViews[id], names)}</div>`).join('')}</div>`
    : '<p class="evidence-meta">No cited source views were listed for this briefing.</p>';
  const providerLabel = canonicalProviderName(p.provider) !== 'Unknown provider' ? canonicalProviderName(p.provider) : cleanCopy(p.provider);
  const hash = cleanCopy(pinnedSnapshotHash(b).slice(0, 12));
  const provenanceParts = [providerLabel, cleanCopy(p.model), formatTimestamp(p.generated_at, model.snapshot?.timezone)].filter(Boolean);

  return `<div class="fleet-briefing-output">
    ${warningBanner(isQueueStale ? STALE_QUEUE_NOTICE : '')}
    <section class="fleet-briefing-summary" aria-labelledby="fleet-briefing-output-heading"><h5 id="fleet-briefing-output-heading" class="fleet-briefing-section-heading" tabindex="-1">Briefing summary</h5><p class="fleet-briefing-summary-copy">${escapeHtml(cleanCopy(r.briefing_summary))}</p></section>
    <section class="fleet-briefing-section" aria-label="Cross-enclosure patterns"><h5 class="fleet-briefing-section-heading">Cross-enclosure patterns</h5>${patternsMarkup}</section>
    <div class="fleet-briefing-lists-grid">
      <section class="fleet-briefing-section" aria-label="Missing or limited evidence"><h5 class="fleet-briefing-section-heading">Missing or limited evidence</h5>${renderList(r.missing_limited_evidence, 'No additional missing or limited evidence was noted.')}</section>
      <section class="fleet-briefing-section" aria-label="Observational manual checks"><h5 class="fleet-briefing-section-heading">Observational manual checks</h5>${renderList(r.manual_checks, 'No additional manual checks were suggested.')}</section>
    </div>
    <section class="fleet-briefing-section" aria-label="Approved source views"><h5 class="fleet-briefing-section-heading">Approved source views</h5>${sourcesMarkup}${renderInspectorMarkup(model, names)}</section>
    <div class="fleet-briefing-provenance">
      <p class="evidence-meta">${escapeHtml(provenanceParts.join(' · '))}${hash ? ` · Snapshot <code class="fleet-briefing-hash">${escapeHtml(hash)}</code>` : ''}</p>
      <button type="button" class="btn secondary small" data-fleet-briefing-action="close">Close briefing</button>
    </div>
    <footer class="fleet-briefing-safety"><p>${escapeHtml(SAFETY_FOOTER_COPY)}</p></footer>
  </div>`;
}

function sendCloseBeacon(model, briefingId, { keepalive = false } = {}) {
  const fetchImpl = briefingId ? getFetch(model) : null;
  if (typeof fetchImpl !== 'function') return;
  void Promise.resolve(fetchImpl(ENDPOINTS.close, {
    method: 'POST', cache: 'no-store', keepalive,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ briefing_id: briefingId })
  })).catch(() => {});
}

function focusEvidenceTrigger(doc, triggerId) {
  const trigger = triggerId
    ? [...(doc?.querySelectorAll?.('[data-fleet-briefing-evidence]') || [])].find(el => el.dataset?.fleetBriefingEvidence === triggerId)
    : null;
  (trigger && !trigger.disabled ? trigger : getEl(doc, 'fleet-briefing-output-heading'))?.focus?.({ preventScroll: true });
}

function focusInspector(doc) {
  getEl(doc, 'fleet-briefing-inspector')?.scrollIntoView?.({ block: 'nearest' });
  getEl(doc, 'fleet-briefing-inspector-heading')?.focus?.({ preventScroll: true });
}

function setBanner(doc, id, text, tone) {
  const el = getEl(doc, id);
  if (!el) return;
  el.textContent = text;
  el.hidden = !text;
  if (tone) el.dataset.tone = tone;
  else delete el.dataset.tone;
}

export function createBriefingState(ctx) {
  return {
    phase: 'idle', prepared: null, briefing: null, consentChecked: false, error: '',
    expiredNotice: '', evidenceCache: new Map(), activeEvidenceId: '', lastEvidenceTriggerId: '',
    serial: 0, controller: null, evidenceControllers: new Set(), expiryTimer: null,
    lastIdentity: ctx ? workspaceIdentity(ctx) : ''
  };
}

export function closeFleetBriefing(model, { keepalive = false, render = true, focusHeading = false } = {}) {
  const b = model?.briefing;
  if (!b) return;
  const briefingId = b.briefing?.briefing_id || b.prepared?.briefing_id || '';
  b.serial += 1;
  clearExpiryTimer(model);
  b.controller?.abort();
  b.controller = null;
  b.evidenceControllers.forEach(controller => controller.abort());
  b.evidenceControllers.clear();
  if (briefingId) sendCloseBeacon(model, briefingId, { keepalive });
  Object.assign(b, {
    phase: 'idle', prepared: null, briefing: null, consentChecked: false,
    error: '', expiredNotice: '', activeEvidenceId: '', lastEvidenceTriggerId: ''
  });
  b.evidenceCache.clear();
  b.lastIdentity = workspaceIdentity(model.ctx);
  if (render) {
    renderFleetBriefing(model);
    if (focusHeading) {
      const prepareBtn = getEl(model.doc, 'btn-fleet-briefing-prepare');
      (prepareBtn && !prepareBtn.hidden && !prepareBtn.disabled ? prepareBtn : getEl(model.doc, 'fleet-briefing-heading'))?.focus?.({ preventScroll: true });
    }
  }
}

export function renderFleetBriefing(model) {
  const doc = model?.doc;
  const b = model?.briefing;
  const panel = getEl(doc, 'fleet-briefing-panel');
  if (!panel || !b) return;

  const currentIdentity = workspaceIdentity(model.ctx);
  const hasActiveState = Boolean(b.prepared || b.briefing || b.controller || b.evidenceControllers.size
    || b.phase !== 'idle' || b.evidenceCache.size || b.expiredNotice || b.error);
  if (b.lastIdentity && b.lastIdentity !== currentIdentity && hasActiveState) closeFleetBriefing(model, { render: false });
  else b.lastIdentity = currentIdentity;
  if ((b.prepared || b.briefing) && isBriefingExpired(b)) {
    closeFleetBriefing(model, { render: false });
    b.expiredNotice = EXPIRY_NOTICE;
  }

  const flagEnabled = experimentalFeatureEnabled(model.ctx, 'keeper_ai');
  const hasOpenOutput = Boolean(b.prepared || b.briefing);
  if (!flagEnabled && !hasOpenOutput) {
    panel.hidden = true;
    panel.dataset.experimentalState = 'off';
    for (const id of ['fleet-briefing-notice', 'fleet-briefing-status', 'fleet-briefing-error']) setBanner(doc, id, '');
    const bodyEl = getEl(doc, 'fleet-briefing-body');
    if (bodyEl) bodyEl.innerHTML = '';
    return;
  }

  const unavailable = isBriefingUnavailable(model.ctx, model.snapshot);
  const paused = !flagEnabled && hasOpenOutput;
  panel.hidden = false;
  panel.dataset.experimentalState = paused ? 'recovery-only' : 'on';

  const prepareBtn = getEl(doc, 'btn-fleet-briefing-prepare');
  if (prepareBtn) {
    const preparing = b.phase === 'preparing';
    prepareBtn.hidden = hasOpenOutput;
    prepareBtn.disabled = Boolean(paused || unavailable || preparing || b.phase === 'generating' || hasOpenOutput);
    prepareBtn.setAttribute('aria-busy', String(preparing));
    prepareBtn.textContent = preparing ? 'Preparing...' : 'Prepare AI fleet briefing';
  }

  const noticeText = paused ? PAUSED_NOTICE : unavailable ? UNAVAILABLE_NOTICE : b.expiredNotice || cachedReadinessHint(model.ctx);
  const statusText = b.phase === 'preparing' ? 'Preparing fleet briefing manifest...'
    : b.phase === 'generating' ? 'Generating AI fleet briefing...' : '';
  setBanner(doc, 'fleet-briefing-notice', noticeText, paused ? 'warning' : '');
  setBanner(doc, 'fleet-briefing-status', statusText);
  setBanner(doc, 'fleet-briefing-error', cleanCopy(b.error || ''));

  const bodyEl = getEl(doc, 'fleet-briefing-body');
  if (!bodyEl) return;
  const pinnedHash = pinnedSnapshotHash(b);
  const currentHash = model.snapshot?.fleet_snapshot_hash || '';
  const isQueueStale = Boolean(hasOpenOutput && b.phase !== 'generating' && currentHash && pinnedHash && currentHash !== pinnedHash);

  if (b.briefing) bodyEl.innerHTML = renderOutputMarkup(model, { paused, isQueueStale });
  else if (b.prepared) {
    const controlsDisabled = paused || unavailable;
    bodyEl.innerHTML = renderManifestMarkup(model, {
      canSend: !controlsDisabled && b.consentChecked && b.phase === 'prepared', controlsDisabled, isQueueStale
    });
  } else bodyEl.innerHTML = '';
}

function beginBriefingRequest(model, patch) {
  const b = model.briefing;
  b.controller?.abort();
  b.controller = new AbortController();
  const serial = ++b.serial;
  Object.assign(b, patch);
  renderFleetBriefing(model);
  return serial;
}

function canDispatchBriefing(model) {
  if (experimentalFeatureEnabled(model.ctx, 'keeper_ai') && !isBriefingUnavailable(model.ctx, model.snapshot)) return true;
  renderFleetBriefing(model);
  return false;
}

async function prepareBriefing(model) {
  const b = model.briefing;
  if (!canDispatchBriefing(model) || b.phase === 'preparing' || b.phase === 'generating') return;
  const capturedIdentity = workspaceIdentity(model.ctx);
  b.lastIdentity = capturedIdentity;
  clearExpiryTimer(model);
  const serial = beginBriefingRequest(model, { phase: 'preparing', error: '', expiredNotice: '', consentChecked: false });
  const payload = model.snapshot?.fleet_snapshot_hash ? { fleet_snapshot_hash: model.snapshot.fleet_snapshot_hash } : {};

  try {
    const data = validatePreparedBriefing(await postBriefingJson(model, ENDPOINTS.prepare, payload, { signal: b.controller.signal }));
    if (!identityMatches(model, capturedIdentity) || serial !== b.serial) return;
    b.evidenceCache.clear();
    Object.assign(b, {
      prepared: data, briefing: null, activeEvidenceId: '', lastEvidenceTriggerId: '',
      consentChecked: false, phase: 'prepared', error: '', expiredNotice: ''
    });
    scheduleExpiryTimer(model, data.expires_at);
    renderFleetBriefing(model);
    getEl(model.doc, 'fleet-briefing-manifest-heading')?.focus({ preventScroll: true });
  } catch (err) {
    if (!identityMatches(model, capturedIdentity) || serial !== b.serial || err?.name === 'AbortError') return;
    const stale = err?.status === 409 && err?.code === 'SNAPSHOT_MISMATCH';
    Object.assign(b, { phase: 'idle', error: stale ? SNAPSHOT_MISMATCH_COPY : cleanCopy(keeperError(err)) });
    renderFleetBriefing(model);
    if (stale) model.onQueueStaleRefresh?.();
  } finally {
    if (serial === b.serial) b.controller = null;
  }
}

async function generateBriefing(model) {
  const b = model.briefing;
  const capturedIdentity = workspaceIdentity(model.ctx);
  if (b.lastIdentity && !identityMatches(model, b.lastIdentity)) return;
  if (!b.prepared || !b.consentChecked || b.phase !== 'prepared' || !canDispatchBriefing(model)) return;
  const prepared = b.prepared;
  const providerName = canonicalProviderName(prepared.manifest.provider);
  const serial = beginBriefingRequest(model, { phase: 'generating', error: '' });

  try {
    const data = validateGeneratedBriefing(
      await postBriefingJson(model, ENDPOINTS.generate, { briefing_id: prepared.briefing_id, consent: true }, { signal: b.controller.signal }),
      prepared
    );
    if (!identityMatches(model, capturedIdentity) || serial !== b.serial) return;
    b.evidenceCache.clear();
    Object.assign(b, { briefing: data, phase: 'ready', error: '', activeEvidenceId: '', lastEvidenceTriggerId: '' });
    scheduleExpiryTimer(model, data.expires_at || prepared.expires_at);
    renderFleetBriefing(model);
    getEl(model.doc, 'fleet-briefing-output-heading')?.focus({ preventScroll: true });
  } catch (err) {
    if (!identityMatches(model, capturedIdentity) || serial !== b.serial || err?.name === 'AbortError') return;
    const contextGone = err?.status === 410 || /EXPIRED|NOT_FOUND|CONTEXT|SNAPSHOT|STALE/.test(String(err?.code || ''));
    if (contextGone) clearExpiryTimer(model);
    Object.assign(b, {
      prepared: contextGone ? null : b.prepared, phase: contextGone ? 'idle' : 'prepared',
      consentChecked: false, error: cleanCopy(keeperError(err, providerName))
    });
    renderFleetBriefing(model);
  } finally {
    if (serial === b.serial) b.controller = null;
  }
}

function finishEvidenceLookup(model, evidenceId, entry) {
  const b = model.briefing;
  const hadFocus = Boolean(getEl(model.doc, 'fleet-briefing-inspector')?.contains(model.doc?.activeElement));
  b.evidenceCache.set(evidenceId, entry);
  renderFleetBriefing(model);
  if (hadFocus && b.activeEvidenceId === evidenceId) {
    getEl(model.doc, 'fleet-briefing-inspector-heading')?.focus?.({ preventScroll: true });
  }
}

async function inspectEvidence(model, evidenceId) {
  const b = model.briefing;
  const capturedIdentity = workspaceIdentity(model.ctx);
  if (b.lastIdentity && !identityMatches(model, b.lastIdentity)) return;
  const briefingId = b.briefing?.briefing_id;
  if (!briefingId || !evidenceId) return;
  if (b.activeEvidenceId === evidenceId && b.evidenceCache.get(evidenceId)?.data) {
    Object.assign(b, { activeEvidenceId: '', lastEvidenceTriggerId: '' });
    renderFleetBriefing(model);
    focusEvidenceTrigger(model.doc, evidenceId);
    return;
  }
  const cached = b.evidenceCache.get(evidenceId);
  if (!experimentalFeatureEnabled(model.ctx, 'keeper_ai') && !cached?.data) return;
  Object.assign(b, { lastEvidenceTriggerId: evidenceId, activeEvidenceId: evidenceId });
  if (cached?.data || cached?.loading) { renderFleetBriefing(model); focusInspector(model.doc); return; }
  const serial = b.serial;
  const expectedHash = pinnedSnapshotHash(b);
  const controller = new AbortController();
  b.evidenceControllers.add(controller);
  b.evidenceCache.set(evidenceId, { loading: true, data: null, error: '' });
  renderFleetBriefing(model);
  focusInspector(model.doc);

  try {
    const fact = validateEvidenceFact(
      await postBriefingJson(model, ENDPOINTS.evidence, { briefing_id: briefingId, evidence_id: evidenceId }, { signal: controller.signal }),
      evidenceId, briefingId, expectedHash
    );
    if (!identityMatches(model, capturedIdentity) || serial !== b.serial) return;
    finishEvidenceLookup(model, evidenceId, { loading: false, data: fact, error: '' });
  } catch (err) {
    if (!identityMatches(model, capturedIdentity) || serial !== b.serial || err?.name === 'AbortError') return;
    finishEvidenceLookup(model, evidenceId, { loading: false, data: null, error: cleanCopy(keeperError(err)) });
  } finally {
    b.evidenceControllers.delete(controller);
  }
}

function handleSourceNavigation(model, action, terrariumId) {
  if (!terrariumId) return;
  if (action === 'open-settings') { void model.ports?.openEnclosureSettings?.(terrariumId); return; }
  const opener = model.ports?.openEnclosureReport || model.ctx?.actions?.openReports;
  if (typeof opener === 'function') {
    void Promise.resolve(opener(terrariumId)).then(opened => {
      if (opened !== false) model.doc?.getElementById?.('reports-form')?.scrollIntoView?.({ block: 'nearest' });
    });
  }
}

export function handleBriefingClick(model, event) {
  const actionBtn = event.target?.closest?.('[data-fleet-briefing-action]');
  if (actionBtn) {
    if (actionBtn.disabled) return true;
    const action = actionBtn.dataset.fleetBriefingAction;
    if (action === 'prepare') void prepareBriefing(model);
    else if (action === 'generate') void generateBriefing(model);
    else if (action === 'cancel' || action === 'close') closeFleetBriefing(model, { focusHeading: true });
    else if (action === 'dismiss-evidence') {
      const triggerId = model.briefing.lastEvidenceTriggerId || model.briefing.activeEvidenceId;
      Object.assign(model.briefing, { activeEvidenceId: '', lastEvidenceTriggerId: '' });
      renderFleetBriefing(model);
      focusEvidenceTrigger(model.doc, triggerId);
    }
    return true;
  }
  const evidenceBtn = event.target?.closest?.('[data-fleet-briefing-evidence]');
  if (evidenceBtn) {
    if (!evidenceBtn.disabled) void inspectEvidence(model, evidenceBtn.dataset.fleetBriefingEvidence);
    return true;
  }
  const sourceBtn = event.target?.closest?.('[data-fleet-briefing-source]');
  if (!sourceBtn) return false;
  if (!sourceBtn.disabled) handleSourceNavigation(model, sourceBtn.dataset.fleetBriefingSource, sourceBtn.dataset.terrarium);
  return true;
}

export function bindFleetBriefing(model, { signal } = {}) {
  const eventOptions = signal ? { signal } : undefined;
  model.doc?.addEventListener?.('change', event => {
    const input = event.target;
    if (!input || input.id !== 'fleet-briefing-consent') return;
    model.briefing.consentChecked = Boolean(input.checked);
    const sendBtn = getEl(model.doc, 'btn-fleet-briefing-send');
    if (!sendBtn) return;
    const blocked = !experimentalFeatureEnabled(model.ctx, 'keeper_ai')
      || isBriefingUnavailable(model.ctx, model.snapshot) || model.briefing.phase !== 'prepared';
    sendBtn.disabled = blocked || !model.briefing.consentChecked;
  }, eventOptions);
  model.win?.addEventListener?.('pagehide', () => closeFleetBriefing(model, { keepalive: true, render: false }), eventOptions);
  model.win?.addEventListener?.('pageshow', event => { if (event?.persisted && model.briefing) renderFleetBriefing(model); }, eventOptions);
}
