'use strict';

const nodeCrypto = require('crypto');
const { redactText } = require('./redaction');
const { extractScalarInventory } = require('./scalar-inventory');

const FLEET_PROJECTION_VERSION = 'fleet-briefing-projection-v1';
const FLEET_PROMPT_LIMIT_BYTES = 32768;
const FLEET_OMISSION_FOOTER_BYTES = 96;
const EXCLUDED_CATEGORIES = Object.freeze(['keeper_notes', 'care_sheets', 'raw_logs', 'raw_history',
  'filesystem_paths', 'actor_pii', 'credentials']);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

function computeFleetSnapshotHash(snapshot, crypto = nodeCrypto) {
  const fields = ['contract_version', 'calibration_version', 'timezone', 'window', 'buzz', 'restored_mode',
    'counts', 'items', 'reviewed_items', 'enclosures'];
  const data = Object.fromEntries(fields.map(key => [key, snapshot[key] ?? null]));
  const hashCrypto = crypto && typeof crypto.createHash === 'function' ? crypto : nodeCrypto;
  return hashCrypto.createHash('sha256').update(JSON.stringify(canonical(data))).digest('hex');
}

const text = value => typeof value === 'string' ? redactText(value).replace(/@(\d+)/g, 'at $1').replace(/\{\{/g, '(').replace(/\}\}/g, ')') : null;
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const pickText = (object, keys) => Object.fromEntries(keys.map(key => [key, text(object?.[key])]));
const idOf = enclosure => enclosure?.terrarium_id || enclosure?.id || null;
const nameOf = enclosure => enclosure?.enclosure_name || enclosure?.name || idOf(enclosure);
const count = value => ({ count: number(value) ?? 0 });

function sourceView(id, kind, scopeId, name, label) {
  return { evidence_id: id, kind, terrarium_id: text(scopeId), scope_name: text(name), label: text(label) };
}

function queueSummary(snapshot) {
  const counts = snapshot.counts || {};
  return { type: 'fleet_summary', window: { start_at: text(snapshot.window?.start_at),
    end_at: text(snapshot.window?.end_at) }, timezone: text(snapshot.timezone || 'Etc/UTC'),
  restored_mode: Boolean(snapshot.restored_mode), buzz_basis: text(snapshot.buzz?.basis),
  counts: { active_items: count(counts.total_active ?? snapshot.items.length),
    tier1_active: count(counts.tier1_active), tier2_active: count(counts.tier2_active),
    reviewed_items: count(counts.reviewed ?? snapshot.reviewed_items?.length),
    insufficient_coverage: count(counts.insufficient_coverage), enclosures_total: count(snapshot.enclosures.length) } };
}

function activeItem(item, index) {
  const evidence = item.evidence || {}, band = item.target_band || {};
  const unit = item.metric === 'humidity' || item.metric === 'humidity_pct' ? 'percentage_points' : 'c';
  const target = item.metric === 'humidity' || item.metric === 'humidity_pct'
    ? { min_pct: number(band.min_pct), max_pct: number(band.max_pct) }
    : { min_c: number(band.min_c), max_c: number(band.max_c) };
  return { type: 'fleet_active_item', rank: index + 1, tier: number(item.tier),
    ...pickText(item, ['rank_group', 'source', 'issue_type', 'severity', 'terrarium_id', 'enclosure_name',
      'probe_label', 'metric', 'phase', 'direction', 'title']),
    exceedance_direction: item.direction === 'above' ? 'above_target_by' : item.direction === 'below' ? 'below_target_by' : null,
    peak_exceedance: number(evidence.peak_exceedance) === null ? null : { value: Math.round(evidence.peak_exceedance * 10) / 10, unit },
    out_minutes: number(evidence.out_ms) === null ? null : { value: Math.round((evidence.out_ms / 60000) * 10) / 10, unit: 'min' },
    out_share: number(evidence.out_share_pct) === null ? null : { value: Math.round(evidence.out_share_pct * 10) / 10, unit: '%' },
    supported_ms: number(evidence.supported_ms), sample_count: number(evidence.valid_samples ?? evidence.sample_count),
    target_band: target, resurfaced: Boolean(item.resurfaced) };
}

function referenceValue(reference) {
  const metric = (value, humidity) => ({ ...(humidity
    ? { min_pct: number(value?.min_pct ?? value?.min), max_pct: number(value?.max_pct ?? value?.max) }
    : { min_c: number(value?.min_c ?? value?.min), max_c: number(value?.max_c ?? value?.max) }),
  mean: number(value?.mean), unit: humidity ? '%' : 'c', sample_count: number(value?.sample_count),
  coverage_pct: number(value?.coverage_pct) });
  return { type: 'reference_context', ...pickText(reference, ['zone_id', 'zone_name', 'status']),
    ...(reference.status === 'available' ? { temperature: metric(reference.temperature, false),
      humidity: metric(reference.humidity, true), probe_count: count(reference.probe_count),
      probe_labels: (reference.probe_labels || []).map(text), merged_probes: Boolean(reference.merged_probes),
      probes: (reference.probes || []).map(probe => ({ label: text(probe.label),
        temperature: metric(probe.temperature, false), humidity: metric(probe.humidity, true) })) } : {}) };
}

function gapsFor(enclosure) {
  return Object.entries(enclosure.checks || {}).filter(([, check]) =>
    check && typeof check === 'object' && !Array.isArray(check) && typeof check.status === 'string' &&
    !['available', 'historical'].includes(check.status)).map(([check, value]) => ({
    check: text(check), status: text(value.status), reason: text(value.reason),
    supported_ms: number(value.supported_ms), sample_count: number(value.sample_count ?? value.valid_samples) }));
}

function enclosureSummary(enclosure, snapshot) {
  const gaps = gapsFor(enclosure), id = idOf(enclosure);
  const reviewedCount = (snapshot.reviewed_items || []).filter(item => item.terrarium_id === id).length;
  const checks = Object.entries(enclosure.checks || {}).filter(([, c]) => c && typeof c === 'object' && !Array.isArray(c) && typeof c.status === 'string');
  const evaluated = checks.filter(([, c]) => ['available', 'historical'].includes(c.status)).map(([key]) => text(key));
  const allNotMeasured = checks.every(([, c]) => c.status === 'not_measured');
  const sufficient = enclosure.sensor_status === 'available' && !gaps.length && !reviewedCount && evaluated.length > 0 && !snapshot.degraded;
  let state = 'sufficient';
  if (!sufficient) {
    if (['unavailable', 'timeout'].includes(enclosure.sensor_status)) state = 'unavailable';
    else if (allNotMeasured || !evaluated.length) state = 'not_measured';
    else if (gaps.length || snapshot.degraded) state = 'limited';
    else if (reviewedCount) state = 'reviewed_active_only';
    else state = 'limited';
  }
  return { type: sufficient ? 'enclosure_within_target_summary' : 'enclosure_no_active_items',
    terrarium_id: text(id), enclosure_name: text(nameOf(enclosure)), sensor_status: text(enclosure.sensor_status),
    evaluated_checks: evaluated, evidence_state: state,
    ...(sufficient ? { summary_state: 'no_active_deviations_recorded' } : {}),
    ...(gaps.length ? { coverage_gap_checks: gaps.map(gap => gap.check) } : {}),
    ...(reviewedCount ? { reviewed_item_count: count(reviewedCount) } : {}) };
}

function candidatesFor(snapshot, reference) {
  const candidates = [{ section: 'fleet_summary', value: queueSummary(snapshot),
    kind: 'fleet_queue', label: 'Fleet review queue', name: 'Fleet queue' }];
  snapshot.items.forEach((item, index) => {
    const kind = ['basking_probe_unavailable', 'basking_probe_ambiguous'].includes(item.issue_type)
      ? 'enclosure_settings' : item.terrarium_id ? 'enclosure_report' : 'fleet_queue';
    candidates.push({ section: 'active_items', value: activeItem(item, index), kind,
      scope: item.terrarium_id, name: item.enclosure_name || 'Fleet queue', label: item.title || 'Fleet item' });
  });
  if (reference?.status && reference.status !== 'not_configured') {
    candidates.push({ section: 'reference_context', value: referenceValue(reference), kind: 'reference_report',
      scope: reference.zone_id, name: reference.zone_name, label: 'Room Reference 24h context' });
  }
  for (const enclosure of snapshot.enclosures) {
    const gaps = gapsFor(enclosure);
    if (gaps.length) candidates.push({ section: 'coverage_limitations',
      value: { type: 'coverage_limitation', terrarium_id: text(idOf(enclosure)), enclosure_name: text(nameOf(enclosure)),
        sensor_status: text(enclosure.sensor_status), gaps }, kind: 'enclosure_report',
      scope: idOf(enclosure), name: nameOf(enclosure), label: 'Coverage limitations' });
  }
  for (const enclosure of snapshot.enclosures) {
    if (snapshot.items.some(item => item.terrarium_id === idOf(enclosure))) continue;
    candidates.push({ section: 'enclosure_summaries', value: enclosureSummary(enclosure, snapshot), kind: 'enclosure_report',
    scope: idOf(enclosure), name: nameOf(enclosure), label: 'Enclosure review summary' });
  }
  for (const item of snapshot.reviewed_items || []) {
    candidates.push({ section: 'reviewed_items', value: { type: 'fleet_reviewed_item',
      ...pickText(item, ['terrarium_id', 'enclosure_name', 'issue_type', 'severity', 'metric', 'phase',
        'direction', 'title']), reviewed_at: text(item.reviewed_at) }, kind: item.terrarium_id ? 'enclosure_report' : 'fleet_queue',
    scope: item.terrarium_id, name: item.enclosure_name || 'Fleet queue', label: item.title || 'Reviewed item' });
  }
  return candidates;
}

function annotatedEntry(id, value) {
  const input = { ...value };
  if (Number.isFinite(input.rank)) input.rank = { count: input.rank };
  if (Number.isFinite(input.tier)) input.tier = { count: input.tier };
  if (typeof input.reviewed_at === 'string') {
    input.start_at = input.reviewed_at;
    delete input.reviewed_at;
  }
  const result = extractScalarInventory(id, input);
  for (const key of ['rank', 'tier']) {
    if (result.annotatedValue[key]?.count !== undefined) result.annotatedValue[key] = result.annotatedValue[key].count;
  }
  if (Object.hasOwn(result.annotatedValue, 'start_at')) {
    result.annotatedValue.reviewed_at = result.annotatedValue.start_at;
    delete result.annotatedValue.start_at;
  }
  for (const item of result.inventory) {
    item.path = item.path.replace(/^(rank|tier)\.count$/, '$1').replace(/^start_at$/, 'reviewed_at');
  }
  return result;
}

function projectCandidates(candidates) {
  const evidenceMap = new Map(), lines = [], omitted = new Map();
  let bytes = 0;
  for (const candidate of candidates) {
    const id = `F-${String(evidenceMap.size + 1).padStart(2, '0')}`;
    const { inventory, identities, annotatedValue } = annotatedEntry(id, candidate.value);
    const line = `${id} ${JSON.stringify(annotatedValue)}`;
    const nextBytes = bytes + (lines.length ? 1 : 0) + Buffer.byteLength(line, 'utf8');
    if (nextBytes > FLEET_PROMPT_LIMIT_BYTES - FLEET_OMISSION_FOOTER_BYTES) {
      omitted.set(candidate.section, (omitted.get(candidate.section) || 0) + 1);
      continue;
    }
    const label = text(candidate.label), section = candidate.section;
    evidenceMap.set(id, { id, label, section, value: candidate.value, inventory, identities,
      scope_id: text(candidate.scope), is_reference: section === 'reference_context',
      source_view: sourceView(id, candidate.kind, candidate.scope, candidate.name, label) });
    lines.push(line);
    bytes = nextBytes;
  }
  const omissions = [...omitted].map(([section, amount]) => ({ section, count: amount, reason: 'projection_byte_budget' }));
  if (omissions.length) lines.push('Additional evidence omitted due to projection byte budget.');
  return { evidenceMap, projectionText: lines.join('\n'), omissions };
}

function buildFleetBriefingProjection({ snapshot, referenceContext = null,
  model = { id: 'unknown', name: 'Unknown' }, provider = 'google', crypto = nodeCrypto }) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || snapshot.scope === 'demo' ||
      !Array.isArray(snapshot.items) || !Array.isArray(snapshot.enclosures)) {
    throw Object.assign(new Error('Invalid fleet review snapshot.'), { code: 'PROJECTION_INVALID_STATE', status: 409 });
  }
  const candidates = candidatesFor(snapshot, referenceContext);
  const { evidenceMap, projectionText, omissions } = projectCandidates(candidates);
  const fleetSnapshotHash = computeFleetSnapshotHash(snapshot, crypto);
  const validScopeIds = new Set(), knownDisplayNames = new Set();
  for (const entry of evidenceMap.values()) {
    for (const id of [entry.source_view?.terrarium_id, entry.value?.terrarium_id, entry.value?.zone_id]) if (id) validScopeIds.add(id);
    for (const name of [entry.source_view?.scope_name, entry.value?.enclosure_name, entry.value?.zone_name, entry.value?.probe_label]) {
      if (typeof name === 'string' && name.trim()) knownDisplayNames.add(name);
    }
    for (const name of entry.value?.probe_labels || []) if (typeof name === 'string' && name.trim()) knownDisplayNames.add(name);
    for (const name of entry.identities || []) if (typeof name === 'string' && name.trim()) knownDisplayNames.add(name);
  }
  const retainedReference = [...evidenceMap.values()].find(entry => entry.section === 'reference_context');
  const activeScopes = new Set(snapshot.items.map(item => item.terrarium_id).filter(Boolean));
  const withActive = snapshot.enclosures.filter(enclosure => activeScopes.has(idOf(enclosure))).length;
  const manifest = { projection_version: FLEET_PROJECTION_VERSION, fleet_snapshot_hash: fleetSnapshotHash,
    generated_at: snapshot.generated_at || null, timezone: snapshot.timezone || 'Etc/UTC', window: snapshot.window || null,
    restored_mode: Boolean(snapshot.restored_mode), provider,
    model: { id: String(model?.id || 'unknown'), name: redactText(String(model?.name || model?.id || 'Unknown')) },
    scope_counts: { enclosures_total: snapshot.enclosures.length, enclosures_with_active_items: withActive,
      enclosures_without_active_items: snapshot.enclosures.length - withActive, active_items: snapshot.items.length,
      reviewed_items: (snapshot.reviewed_items || []).length,
      coverage_gaps: snapshot.enclosures.reduce((sum, enclosure) => sum + gapsFor(enclosure).length, 0),
       reference_zone_included: Boolean(retainedReference) },
    reference_status: retainedReference ? retainedReference.value.status :
      referenceContext?.status && referenceContext.status !== 'not_configured' ? 'omitted' : 'not_configured',
    evidence_count: evidenceMap.size, projection_bytes: Buffer.byteLength(projectionText, 'utf8'),
    projection_limit_bytes: FLEET_PROMPT_LIMIT_BYTES, compacted: omissions.length > 0,
    omissions, excluded_categories: [...EXCLUDED_CATEGORIES] };
  return { projectionVersion: FLEET_PROJECTION_VERSION, fleetSnapshotHash, projectionText, evidenceMap, validScopeIds, knownDisplayNames, manifest };
}

module.exports = { FLEET_PROMPT_LIMIT_BYTES,
  EXCLUDED_CATEGORIES, computeFleetSnapshotHash, buildFleetBriefingProjection };
