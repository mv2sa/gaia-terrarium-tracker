'use strict';

const crypto = require('node:crypto');
const { types } = require('node:util');

const SENSOR_PREVIEW_CONTRACT_VERSION = 1;
const MIN_PROTECTED_TAIL_HOURS = 24;
const MAX_PROTECTED_TAIL_HOURS = 8760;
const MIN_PROTECTED_TAIL_EVENTS = 1;
const MAX_PROTECTED_TAIL_EVENTS = 100000;
const MAX_TIMESTAMP_MS = 8640000000000000;
const HEX64 = /^[0-9a-f]{64}$/;
const TERRARIUM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const DEST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ANCHOR_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const SENSOR_PROTECTION_REASONS = Object.freeze({
  WITHIN_CUTOFF: 'within_cutoff',
  PROTECTED_TAIL_WINDOW: 'protected_tail_window',
  ACTIVE_TAIL_PROTECTED: 'active_tail_protected',
  LATEST_SERIES_READING: 'latest_series_reading',
  CALIBRATION_REFERENCED_BY_RETAINED: 'calibration_referenced_by_retained_rows',
  PINNED_SERIES: 'pinned_series',
  ACTIVE_RESTORE_ANCHOR: 'active_restore_anchor',
  MAINTENANCE_LOCK_ACTIVE: 'maintenance_lock_active',
  MIGRATION_INCOMPLETE: 'migration_incomplete',
  MIGRATION_LINEAGE_PINNED: 'migration_lineage_pinned',
  UNRESOLVED_GAP_WINDOW: 'unresolved_gap_window',
  UNRESOLVED_TRANSITION_WINDOW: 'unresolved_transition_window',
  CONTIGUOUS_PREFIX_FENCE: 'contiguous_prefix_fence',
  FAIL_CLOSED_UNPROVEN: 'fail_closed_unproven',
  PROOF_UNVERIFIED: 'proof_unverified',
  PROOF_LINEAGE_MISMATCH: 'proof_lineage_mismatch',
  UNREGISTERED_TERRARIUM: 'unregistered_terrarium'
});

const SENSOR_RETENTION_ERROR_COPY = Object.freeze({
  BACKUP_SENSOR_RETENTION_AUTHORITY_REQUIRED: 'A current Owner session is required.',
  BACKUP_SENSOR_RETENTION_INVALID_POLICY: 'The sensor retention preview policy is invalid.',
  BACKUP_SENSOR_RETENTION_INVALID_INPUT: 'The sensor retention preview request is invalid.',
  BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM: 'Unknown terrarium identifier.',
  BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE: 'The sensor retention preview could not be completed.'
});

function sensorRetentionError(code, status = 503) {
  return Object.assign(new Error(SENSOR_RETENTION_ERROR_COPY[code] || SENSOR_RETENTION_ERROR_COPY.BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE), { code, status });
}

function validObject(value, keys) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && !types.isProxy(value) &&
    Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key) &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value')));
}

function parseStrictIso(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_TIMESTAMP_MS) return null;
  return new Date(ms).toISOString() === value ? ms : null;
}

function compareAscii(a, b) {
  const x = String(a ?? ''), y = String(b ?? '');
  return x < y ? -1 : x > y ? 1 : 0;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item) ?? 'null').join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(key => value[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function computeSensorPreviewDigest(payload, cryptoImpl = crypto) {
  return cryptoImpl.createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
}

function checkedSum(a, b) {
  const sum = a + b;
  if (!Number.isSafeInteger(b) || b < 0 || !Number.isSafeInteger(sum)) {
    throw sensorRetentionError('BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', 503);
  }
  return sum;
}

function validateSensorRetentionPolicy(policy, nowMs) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > MAX_TIMESTAMP_MS) {
    throw sensorRetentionError('BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', 503);
  }
  const invalid = () => { throw sensorRetentionError('BACKUP_SENSOR_RETENTION_INVALID_POLICY', 400); };
  if (!validObject(policy, ['keep_days', 'older_than_iso', 'protected_tail_hours', 'protected_tail_events'])) invalid();
  const keep_days = policy.keep_days ?? null;
  const older_than_iso = policy.older_than_iso ?? null;
  const protected_tail_hours = policy.protected_tail_hours ?? MIN_PROTECTED_TAIL_HOURS;
  const protected_tail_events = policy.protected_tail_events ?? MIN_PROTECTED_TAIL_EVENTS;

  if ((keep_days === null) === (older_than_iso === null)) invalid();
  if (keep_days !== null && (!Number.isSafeInteger(keep_days) || keep_days < 1 || keep_days > 36500)) invalid();
  if (!Number.isSafeInteger(protected_tail_hours) || protected_tail_hours < MIN_PROTECTED_TAIL_HOURS ||
      protected_tail_hours > MAX_PROTECTED_TAIL_HOURS) invalid();
  if (!Number.isSafeInteger(protected_tail_events) || protected_tail_events < MIN_PROTECTED_TAIL_EVENTS ||
      protected_tail_events > MAX_PROTECTED_TAIL_EVENTS) invalid();

  let resolved_cutoff_ms;
  let resolved_cutoff_iso;
  if (keep_days !== null) {
    resolved_cutoff_ms = nowMs - keep_days * 86400000;
    if (resolved_cutoff_ms < 0) invalid();
    resolved_cutoff_iso = new Date(resolved_cutoff_ms).toISOString();
  } else {
    resolved_cutoff_ms = parseStrictIso(older_than_iso);
    if (resolved_cutoff_ms === null || resolved_cutoff_ms > nowMs) invalid();
    resolved_cutoff_iso = older_than_iso;
  }

  const protected_tail_cutoff_ms = Math.max(0, nowMs - protected_tail_hours * 3600000);
  const protected_tail_cutoff_iso = new Date(protected_tail_cutoff_ms).toISOString();
  return Object.freeze({
    keep_days,
    older_than_iso,
    resolved_cutoff_iso,
    resolved_cutoff_ms,
    protected_tail_hours,
    protected_tail_cutoff_iso,
    protected_tail_cutoff_ms,
    protected_tail_events
  });
}

function validateStringList(value, { fallback, min, max, pattern }) {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || types.isProxy(value) || value.length < min || value.length > max ||
      new Set(value).size !== value.length ||
      value.some(item => typeof item !== 'string' || !pattern.test(item))) {
    throw sensorRetentionError('BACKUP_SENSOR_RETENTION_INVALID_INPUT', 400);
  }
  return Object.freeze([...value]);
}

function validatePinnedSeries(value) {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || types.isProxy(value) || value.length > 256) {
    throw sensorRetentionError('BACKUP_SENSOR_RETENTION_INVALID_INPUT', 400);
  }
  const seen = new Set();
  const normalized = [];
  for (const item of value) {
    if (!validObject(item, ['terrarium_id', 'label']) ||
        typeof item.terrarium_id !== 'string' || !TERRARIUM_ID_RE.test(item.terrarium_id) ||
        typeof item.label !== 'string' || item.label.length < 1 || item.label.length > 64 ||
        item.label.trim() !== item.label || /[\x00-\x1f\x7f]/.test(item.label)) {
      throw sensorRetentionError('BACKUP_SENSOR_RETENTION_INVALID_INPUT', 400);
    }
    const key = `${item.terrarium_id}\0${item.label}`;
    if (seen.has(key)) throw sensorRetentionError('BACKUP_SENSOR_RETENTION_INVALID_INPUT', 400);
    seen.add(key);
    normalized.push(Object.freeze({ terrarium_id: item.terrarium_id, label: item.label }));
  }
  return Object.freeze(normalized);
}

function validateSensorPreviewRequest(input, nowMs) {
  if (!validObject(input, ['policy', 'terrarium_ids', 'destination_ids', 'pinned_series', 'active_restore_anchors'])) {
    throw sensorRetentionError('BACKUP_SENSOR_RETENTION_INVALID_INPUT', 400);
  }
  const policy = validateSensorRetentionPolicy(input.policy, nowMs);
  const terrarium_ids = validateStringList(input.terrarium_ids, { fallback: null, min: 1, max: 64, pattern: TERRARIUM_ID_RE });
  const destination_ids = validateStringList(input.destination_ids, { fallback: null, min: 1, max: 16, pattern: DEST_ID_RE });
  const pinned_series = validatePinnedSeries(input.pinned_series);
  const active_restore_anchors = validateStringList(input.active_restore_anchors, {
    fallback: Object.freeze([]), min: 0, max: 512, pattern: ANCHOR_ID_RE
  });
  return Object.freeze({ policy, terrarium_ids, destination_ids, pinned_series, active_restore_anchors });
}

function mapLookup(container, key) {
  if (container instanceof Map) return container.get(key);
  if (container && typeof container === 'object' && Object.hasOwn(container, key)) return container[key];
  return undefined;
}

function validFenceForPurpose(fence, purpose) {
  if (purpose === 'capture') return Number.isSafeInteger(fence) && fence > 0;
  if (purpose === 'legacy_import') return fence === null;
  return false;
}

function validProofRecord(proof) {
  if (!proof || typeof proof !== 'object' || proof.verified !== true) return false;
  if (typeof proof.proof_id !== 'string' || !proof.proof_id ||
      !HEX64.test(proof.archive_sha256 || '') || !HEX64.test(proof.receipt_sha256 || '') ||
      !HEX64.test(proof.dla_root || '') || !HEX64.test(proof.source_fingerprint || '') ||
      parseStrictIso(proof.snapshot_time) === null || parseStrictIso(proof.verified_at) === null ||
      !Array.isArray(proof.lineages)) return false;
  return true;
}

function validProofLineage(lineage) {
  if (!lineage || typeof lineage !== 'object') return false;
  if (typeof lineage.terrarium_id !== 'string' || !lineage.terrarium_id ||
      typeof lineage.label !== 'string' || !lineage.label ||
      typeof lineage.producer_id !== 'string' || !lineage.producer_id ||
      typeof lineage.generation_id !== 'string' || !lineage.generation_id ||
      !validFenceForPurpose(lineage.fence, lineage.purpose)) return false;
  if (lineage.series_id !== null && typeof lineage.series_id !== 'string') return false;
  if (!Number.isSafeInteger(lineage.sequence_start) || lineage.sequence_start < 1 ||
      !Number.isSafeInteger(lineage.sequence_end) || lineage.sequence_end < lineage.sequence_start) return false;
  const fromMs = parseStrictIso(lineage.observed_from_utc);
  const toMs = parseStrictIso(lineage.observed_to_utc);
  if (fromMs === null || toMs === null || toMs < fromMs) return false;
  if (!lineage.events_by_sequence || typeof lineage.events_by_sequence !== 'object') return false;
  return true;
}

function normalizeProofs(proofs, unverifiedProofs) {
  const verified = [];
  const rejected = [...(unverifiedProofs || [])].map(item => ({
    proof_id: typeof item?.proof_id === 'string' ? item.proof_id : '',
    destination_id: typeof item?.destination_id === 'string' ? item.destination_id : null,
    leaf: typeof item?.leaf === 'string' ? item.leaf : null,
    reason: typeof item?.reason === 'string' && item.reason ? item.reason : SENSOR_PROTECTION_REASONS.PROOF_UNVERIFIED
  }));

  for (const proof of proofs || []) {
    if (!validProofRecord(proof) || proof.lineages.some(l => !validProofLineage(l))) {
      rejected.push({
        proof_id: typeof proof?.proof_id === 'string' ? proof.proof_id : '',
        destination_id: typeof proof?.destination_id === 'string' ? proof.destination_id : null,
        leaf: null,
        reason: SENSOR_PROTECTION_REASONS.PROOF_UNVERIFIED
      });
      continue;
    }
    verified.push(proof);
  }

  verified.sort((a, b) => compareAscii(a.destination_id, b.destination_id) ||
    compareAscii(a.proof_id, b.proof_id) || compareAscii(a.archive_sha256, b.archive_sha256));
  rejected.sort((a, b) => compareAscii(a.destination_id, b.destination_id) ||
    compareAscii(a.proof_id, b.proof_id) || compareAscii(a.leaf, b.leaf) || compareAscii(a.reason, b.reason));
  return { verified, rejected };
}

function buildProofIndex(verifiedProofs) {
  const bySeries = new Map();
  const byLineage = new Map();
  for (const proof of verifiedProofs) {
    for (const lineage of proof.lineages) {
      const seriesKey = `${lineage.terrarium_id}\0${lineage.label}`;
      if (!bySeries.has(seriesKey)) bySeries.set(seriesKey, []);
      bySeries.get(seriesKey).push({ proof, lineage });

      const fenceKey = lineage.fence === null ? 'null' : String(lineage.fence);
      const lineageKey = `${seriesKey}\0${lineage.series_id ?? ''}\0${lineage.producer_id}\0${lineage.generation_id}\0${fenceKey}\0${lineage.purpose}`;
      if (!byLineage.has(lineageKey)) byLineage.set(lineageKey, []);
      byLineage.get(lineageKey).push({
        proof,
        lineage,
        fromMs: Date.parse(lineage.observed_from_utc),
        toMs: Date.parse(lineage.observed_to_utc)
      });
    }
  }
  return { bySeries, byLineage };
}

function eventCoveredByEntry(entry, event, observedMs, seriesCalHashes, seriesCfgHashes) {
  const { lineage } = entry;
  if (event.sequence < lineage.sequence_start || event.sequence > lineage.sequence_end) return false;
  if (observedMs < entry.fromMs || observedMs > entry.toMs) return false;
  const backed = mapLookup(lineage.events_by_sequence, String(event.sequence)) ??
    mapLookup(lineage.events_by_sequence, event.sequence);
  if (!backed || typeof backed !== 'object') return false;
  if (backed.payload_hash !== event.payload_hash ||
      backed.observed_at_utc !== event.observed_at_utc ||
      backed.event_type !== event.event_type ||
      backed.calibration_revision_id !== event.calibration_revision_id ||
      backed.config_revision_id !== event.config_revision_id) return false;
  if (event.event_type === 'gap_marker' &&
      (backed.gap_range_end !== event.gap_range_end || backed.gap_reason !== event.gap_reason)) return false;
  const expectedCalHash = seriesCalHashes.get(event.calibration_revision_id);
  const backedCalHash = mapLookup(lineage.calibration_revisions, event.calibration_revision_id);
  if (!expectedCalHash || !backedCalHash || backedCalHash !== expectedCalHash) return false;
  if (seriesCfgHashes.size > 0) {
    const expectedCfgHash = seriesCfgHashes.get(event.config_revision_id);
    const backedCfgHash = mapLookup(lineage.config_revisions, event.config_revision_id);
    if (!expectedCfgHash || !backedCfgHash || backedCfgHash !== expectedCfgHash) return false;
  }
  return true;
}

function findMatchingProofs(proofIndex, series, gen, event, observedMs, seriesCalHashes, seriesCfgHashes) {
  const seriesKey = `${series.terrarium_id}\0${series.label}`;
  const fenceKey = gen.fence === null ? 'null' : String(gen.fence);
  const lineageKey = `${seriesKey}\0${series.series_id ?? ''}\0${gen.producer_id}\0${gen.generation_id}\0${fenceKey}\0${gen.purpose}`;
  const exactEntries = proofIndex.byLineage.get(lineageKey) || [];
  const matched = [];
  for (const entry of exactEntries) {
    if (eventCoveredByEntry(entry, event, observedMs, seriesCalHashes, seriesCfgHashes)) {
      matched.push(entry.proof);
    }
  }
  if (matched.length > 0) return { covered: true, proofs: matched, lineageMismatch: false };
  const seriesEntries = proofIndex.bySeries.get(seriesKey) || [];
  const lineageMismatch = exactEntries.length === 0 && seriesEntries.length > 0;
  return { covered: false, proofs: [], lineageMismatch };
}

function findLatestSeriesReading(generations) {
  let latest = null;
  for (const gen of generations) {
    for (const ev of gen.events || []) {
      if (ev.event_type !== 'reading') continue;
      const ms = parseStrictIso(ev.observed_at_utc);
      if (ms === null) continue;
      if (!latest || ms > latest.observed_ms ||
          (ms === latest.observed_ms && (compareAscii(gen.producer_id, latest.producer_id) > 0 ||
            (gen.producer_id === latest.producer_id && (compareAscii(gen.generation_id, latest.generation_id) > 0 ||
              (gen.generation_id === latest.generation_id && ev.sequence > latest.sequence)))))) {
        latest = {
          producer_id: gen.producer_id,
          generation_id: gen.generation_id,
          fence: gen.fence,
          sequence: ev.sequence,
          observed_at_utc: ev.observed_at_utc,
          observed_ms: ms,
          payload_hash: ev.payload_hash
        };
      }
    }
  }
  return latest;
}

function checkGenerationContinuity(gen, seriesCalHashes) {
  const events = [...(gen.events || [])].sort((a, b) => a.sequence - b.sequence);
  if (gen.unresolved_transition || gen.state === 'staged') return { events, fault: SENSOR_PROTECTION_REASONS.UNRESOLVED_TRANSITION_WINDOW };
  if (gen.unresolved_gap) return { events, fault: SENSOR_PROTECTION_REASONS.UNRESOLVED_GAP_WINDOW };
  const expectedFirst = Number.isSafeInteger(gen.pruned_through_sequence) && gen.pruned_through_sequence >= 1
    ? gen.pruned_through_sequence + 1
    : 1;
  if (events.length > 0 && events[0].sequence !== expectedFirst) {
    return { events, fault: SENSOR_PROTECTION_REASONS.UNRESOLVED_GAP_WINDOW };
  }
  let prevEnd = null;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!Number.isSafeInteger(ev.sequence) || ev.sequence < 1 || !HEX64.test(ev.payload_hash || '') ||
        parseStrictIso(ev.observed_at_utc) === null || !seriesCalHashes.has(ev.calibration_revision_id)) {
      return { events, fault: SENSOR_PROTECTION_REASONS.PROOF_UNVERIFIED };
    }
    const isGap = ev.event_type === 'gap_marker';
    if (isGap && (!Number.isSafeInteger(ev.gap_range_end) || ev.gap_range_end < ev.sequence ||
        typeof ev.gap_reason !== 'string' || !ev.gap_reason)) {
      return { events, fault: SENSOR_PROTECTION_REASONS.UNRESOLVED_GAP_WINDOW };
    }
    if (!isGap && (ev.gap_range_end !== null && ev.gap_range_end !== undefined)) {
      return { events, fault: SENSOR_PROTECTION_REASONS.UNRESOLVED_GAP_WINDOW };
    }
    if (prevEnd !== null && ev.sequence !== prevEnd + 1) {
      return { events, fault: SENSOR_PROTECTION_REASONS.UNRESOLVED_GAP_WINDOW };
    }
    prevEnd = isGap ? ev.gap_range_end : ev.sequence;
  }
  if (gen.state === 'active' && events.length > 0 && events[events.length - 1].event_type === 'gap_marker') {
    return { events, fault: SENSOR_PROTECTION_REASONS.UNRESOLVED_GAP_WINDOW };
  }
  return { events, fault: null };
}

function evaluateGeneration({ series, gen, request, proofIndex, globalFence, seriesFence, latestReading, seriesCalHashes, seriesCfgHashes, cryptoImpl }) {
  const { events, fault } = checkGenerationContinuity(gen, seriesCalHashes);
  const genFence = globalFence || seriesFence || fault;
  const activeTailStart = gen.state === 'active'
    ? Math.max(0, events.length - request.policy.protected_tail_events)
    : events.length;
  const genReasons = new Set();
  const candidateRows = [];
  const retainedRows = [];
  let unprovenReason = null;
  let prefixStopped = false;

  for (let index = 0; index < events.length; index++) {
    const ev = events[index];
    const observedMs = parseStrictIso(ev.observed_at_utc);
    const reasons = [];
    if (genFence) reasons.push(genFence);
    if (ev.migration_pinned === true) reasons.push(SENSOR_PROTECTION_REASONS.MIGRATION_LINEAGE_PINNED);
    if (observedMs !== null && observedMs >= request.policy.resolved_cutoff_ms) reasons.push(SENSOR_PROTECTION_REASONS.WITHIN_CUTOFF);
    if (observedMs !== null && observedMs >= request.policy.protected_tail_cutoff_ms) reasons.push(SENSOR_PROTECTION_REASONS.PROTECTED_TAIL_WINDOW);
    if (index >= activeTailStart) reasons.push(SENSOR_PROTECTION_REASONS.ACTIVE_TAIL_PROTECTED);
    if (latestReading && latestReading.producer_id === gen.producer_id &&
        latestReading.generation_id === gen.generation_id && latestReading.sequence === ev.sequence) {
      reasons.push(SENSOR_PROTECTION_REASONS.LATEST_SERIES_READING);
    }

    let matchedProofs = [];
    if (!reasons.length) {
      const check = findMatchingProofs(proofIndex, series, gen, ev, observedMs, seriesCalHashes, seriesCfgHashes);
      if (check.covered) {
        matchedProofs = check.proofs;
      } else {
        reasons.push(SENSOR_PROTECTION_REASONS.FAIL_CLOSED_UNPROVEN);
        const detail = check.lineageMismatch ? SENSOR_PROTECTION_REASONS.PROOF_LINEAGE_MISMATCH : SENSOR_PROTECTION_REASONS.PROOF_UNVERIFIED;
        reasons.push(detail);
        if (!unprovenReason) unprovenReason = check.lineageMismatch ? SENSOR_PROTECTION_REASONS.PROOF_LINEAGE_MISMATCH : SENSOR_PROTECTION_REASONS.FAIL_CLOSED_UNPROVEN;
      }
    }

    if (!reasons.length && prefixStopped) {
      reasons.push(SENSOR_PROTECTION_REASONS.CONTIGUOUS_PREFIX_FENCE);
    }

    if (reasons.length) {
      prefixStopped = true;
      for (const reason of reasons) genReasons.add(reason);
      retainedRows.push(ev);
    } else {
      candidateRows.push({ ev, proofs: matchedProofs });
    }
  }

  let candidate = null;
  if (candidateRows.length > 0) {
    const digestHash = cryptoImpl.createHash('sha256');
    const bindingMap = new Map();
    let gapMarkerCount = 0;
    let minObsMs = Infinity, maxObsMs = -1, minObsIso = null, maxObsIso = null;
    for (const item of candidateRows) {
      digestHash.update(`${item.ev.sequence}:${item.ev.payload_hash}\n`, 'utf8');
      if (item.ev.event_type === 'gap_marker') gapMarkerCount++;
      const ms = Date.parse(item.ev.observed_at_utc);
      if (ms < minObsMs) { minObsMs = ms; minObsIso = item.ev.observed_at_utc; }
      if (ms > maxObsMs) { maxObsMs = ms; maxObsIso = item.ev.observed_at_utc; }
      for (const proof of item.proofs) {
        if (!bindingMap.has(proof.proof_id)) {
          bindingMap.set(proof.proof_id, {
            proof_id: proof.proof_id,
            archive_sha256: proof.archive_sha256,
            dla_root: proof.dla_root,
            snapshot_time: proof.snapshot_time
          });
        }
      }
    }
    const proofBindings = [...bindingMap.values()].sort((a, b) =>
      compareAscii(a.proof_id, b.proof_id) || compareAscii(a.archive_sha256, b.archive_sha256));
    const first = candidateRows[0].ev;
    const last = candidateRows[candidateRows.length - 1].ev;
    candidate = {
      terrarium_id: series.terrarium_id,
      label: series.label,
      series_id: series.series_id ?? null,
      producer_id: gen.producer_id,
      generation_id: gen.generation_id,
      fence: gen.fence,
      generation_purpose: gen.purpose,
      generation_state: gen.state,
      sequence_start: first.sequence,
      sequence_end: last.sequence,
      row_count: candidateRows.length,
      gap_marker_count: gapMarkerCount,
      observed_from_utc: minObsIso,
      observed_to_utc: maxObsIso,
      first_payload_hash: first.payload_hash,
      last_payload_hash: last.payload_hash,
      events_digest: digestHash.digest('hex'),
      reason: 'older_than_cutoff_and_proof_verified',
      proof_bindings: proofBindings
    };
  }

  const summary = {
    producer_id: gen.producer_id,
    generation_id: gen.generation_id,
    fence: gen.fence,
    generation_purpose: gen.purpose,
    generation_state: gen.state,
    total_events: events.length,
    protected_events: retainedRows.length,
    candidate_events: candidateRows.length,
    retained_sequence_start: retainedRows.length ? retainedRows[0].sequence : null,
    retained_sequence_end: retainedRows.length ? retainedRows[retainedRows.length - 1].sequence : null,
    protection_reasons: [...genReasons].sort(compareAscii)
  };
  return { candidate, summary, retainedRows, candidateRows, fault, unprovenReason, reasons: genReasons };
}

function evaluateSeriesPass(series, generations, { request, proofIndex, globalFence, seriesFence, latestReading, seriesCalHashes, seriesCfgHashes, cryptoImpl }) {
  const candidates = [];
  const protectedGenerations = [];
  const allReasons = new Set();
  const retainedCalIds = new Set(series.referenced_metadata_calibration_ids || []);
  const candidateCalIds = new Set();
  let totalEvents = 0, protectedEvents = 0, candidateEvents = 0;
  let generationFault = null, unprovenFault = null;

  for (const gen of generations) {
    const res = evaluateGeneration({
      series, gen, request, proofIndex, globalFence, seriesFence, latestReading, seriesCalHashes, seriesCfgHashes, cryptoImpl
    });
    totalEvents = checkedSum(totalEvents, res.summary.total_events);
    protectedEvents = checkedSum(protectedEvents, res.summary.protected_events);
    candidateEvents = checkedSum(candidateEvents, res.summary.candidate_events);
    if (res.candidate) candidates.push(res.candidate);
    protectedGenerations.push(res.summary);
    for (const r of res.reasons) allReasons.add(r);
    for (const row of res.retainedRows) retainedCalIds.add(row.calibration_revision_id);
    for (const item of res.candidateRows) candidateCalIds.add(item.ev.calibration_revision_id);
    if (res.fault && !generationFault) generationFault = res.fault;
    if (res.unprovenReason && !unprovenFault) unprovenFault = res.unprovenReason;
  }

  return {
    candidates, protectedGenerations, allReasons, retainedCalIds, candidateCalIds,
    totalEvents, protectedEvents, candidateEvents, generationFault, unprovenFault
  };
}

function evaluateSeries(series, { request, proofIndex, globalFence, pinnedKeys, cryptoImpl }) {
  const seriesCalHashes = new Map();
  for (const rev of series.calibration_revisions || []) {
    if (typeof rev?.revision_id === 'string' && rev.revision_id && HEX64.test(rev.payload_hash || '')) {
      seriesCalHashes.set(rev.revision_id, rev.payload_hash);
    }
  }
  const seriesCfgHashes = new Map();
  for (const rev of series.config_revisions || []) {
    if (typeof rev?.revision_id === 'string' && rev.revision_id && HEX64.test(rev.payload_hash || '')) {
      seriesCfgHashes.set(rev.revision_id, rev.payload_hash);
    }
  }
  const pinned = pinnedKeys.has(`${series.terrarium_id}\0${series.label}`);
  let seriesFence = null;
  if (series.fail_closed_reason) seriesFence = series.fail_closed_reason;
  else if (series.unregistered_terrarium) seriesFence = SENSOR_PROTECTION_REASONS.UNREGISTERED_TERRARIUM;
  else if (series.unresolved_transition || series.series_status === 'staged') seriesFence = SENSOR_PROTECTION_REASONS.UNRESOLVED_TRANSITION_WINDOW;
  else if (series.unresolved_gap) seriesFence = SENSOR_PROTECTION_REASONS.UNRESOLVED_GAP_WINDOW;
  else if (pinned) seriesFence = SENSOR_PROTECTION_REASONS.PINNED_SERIES;

  const generations = [...(series.generations || [])].sort((a, b) =>
    compareAscii(a.producer_id, b.producer_id) || compareAscii(a.generation_id, b.generation_id));
  const latestReading = findLatestSeriesReading(generations);

  let pass = evaluateSeriesPass(series, generations, {
    request, proofIndex, globalFence, seriesFence, latestReading, seriesCalHashes, seriesCfgHashes, cryptoImpl
  });

  const nonPinSeriesFailure = seriesFence && seriesFence !== SENSOR_PROTECTION_REASONS.PINNED_SERIES ? seriesFence : null;
  const effectiveFailClosed = globalFence || nonPinSeriesFailure || pass.generationFault || pass.unprovenFault || null;

  // Never emit partial candidates from a series whose overall status is fail_closed:
  // re-evaluate with the series-wide failure fence so candidates, counts, calibration
  // references, and preview_digest reflect full retention for this series only.
  if (effectiveFailClosed && pass.candidateEvents > 0) {
    const priorReasons = pass.allReasons;
    pass = evaluateSeriesPass(series, generations, {
      request, proofIndex, globalFence, seriesFence: effectiveFailClosed, latestReading, seriesCalHashes, seriesCfgHashes, cryptoImpl
    });
    for (const r of priorReasons) pass.allReasons.add(r);
  }

  const protectedCalIds = [...seriesCalHashes.keys()].filter(id => pass.retainedCalIds.has(id)).sort(compareAscii);
  const unreferencedCalIds = [...seriesCalHashes.keys()]
    .filter(id => !pass.retainedCalIds.has(id) && pass.candidateCalIds.has(id))
    .sort(compareAscii);
  if (protectedCalIds.length > 0 && pass.protectedEvents > 0) {
    pass.allReasons.add(SENSOR_PROTECTION_REASONS.CALIBRATION_REFERENCED_BY_RETAINED);
  }
  if (seriesFence === SENSOR_PROTECTION_REASONS.PINNED_SERIES) pass.allReasons.add(SENSOR_PROTECTION_REASONS.PINNED_SERIES);
  if (globalFence) pass.allReasons.add(globalFence);

  const status = effectiveFailClosed ? 'fail_closed' : pass.totalEvents > 0 ? 'ok' : 'empty';

  return {
    terrarium_id: series.terrarium_id,
    label: series.label,
    series_id: series.series_id ?? null,
    series_status: series.series_status || 'active',
    status,
    fail_closed_reason: effectiveFailClosed,
    pinned,
    latest_reading: latestReading ? {
      producer_id: latestReading.producer_id,
      generation_id: latestReading.generation_id,
      fence: latestReading.fence,
      sequence: latestReading.sequence,
      observed_at_utc: latestReading.observed_at_utc,
      payload_hash: latestReading.payload_hash
    } : null,
    calibration_revisions: {
      protected_ids: protectedCalIds,
      unreferenced_after_prune_ids: unreferencedCalIds,
      prune_eligible: false
    },
    protection_reasons: [...pass.allReasons].sort(compareAscii),
    protected_events_count: pass.protectedEvents,
    candidate_events_count: pass.candidateEvents,
    candidates: pass.candidates,
    protected_generations: pass.protectedGenerations
  };
}

function normalizeRequestForEvaluate(request, nowMs) {
  if (!validObject(request, ['policy', 'terrarium_ids', 'destination_ids', 'pinned_series', 'active_restore_anchors'])) {
    throw sensorRetentionError('BACKUP_SENSOR_RETENTION_INVALID_INPUT', 400);
  }
  const policy = request.policy;
  const alreadyNormalized = validObject(policy, [
    'keep_days', 'older_than_iso', 'resolved_cutoff_iso', 'resolved_cutoff_ms',
    'protected_tail_hours', 'protected_tail_cutoff_iso', 'protected_tail_cutoff_ms', 'protected_tail_events'
  ]) && Object.hasOwn(policy, 'resolved_cutoff_iso') && Object.hasOwn(policy, 'resolved_cutoff_ms');
  const rawPolicy = alreadyNormalized ? {
    keep_days: policy.keep_days,
    older_than_iso: policy.older_than_iso,
    protected_tail_hours: policy.protected_tail_hours,
    protected_tail_events: policy.protected_tail_events
  } : policy;
  return validateSensorPreviewRequest({
    policy: rawPolicy,
    terrarium_ids: request.terrarium_ids === null ? undefined : request.terrarium_ids,
    destination_ids: request.destination_ids === null ? undefined : request.destination_ids,
    pinned_series: request.pinned_series,
    active_restore_anchors: request.active_restore_anchors
  }, nowMs);
}

function resolveGlobalFence(authority, normalized, globalFailClosedReason) {
  if (authority?.status === 'not_configured') return { notConfigured: true, globalFence: null };
  const hostRestoreAnchors = Number.isSafeInteger(authority?.active_restore_anchors_count) ? authority.active_restore_anchors_count : 0;
  const totalRestoreAnchors = hostRestoreAnchors + normalized.active_restore_anchors.length;
  let globalFence = null;
  if (authority?.fail_closed_reason) globalFence = authority.fail_closed_reason;
  else if (authority?.status && !['ok', 'empty'].includes(authority.status)) globalFence = authority.status;
  else if (authority?.maintenance_lock_active) globalFence = SENSOR_PROTECTION_REASONS.MAINTENANCE_LOCK_ACTIVE;
  else if (authority?.migration_state === 'incomplete') globalFence = SENSOR_PROTECTION_REASONS.MIGRATION_INCOMPLETE;
  else if (globalFailClosedReason) globalFence = globalFailClosedReason;
  else if (totalRestoreAnchors > 0) globalFence = SENSOR_PROTECTION_REASONS.ACTIVE_RESTORE_ANCHOR;
  return { notConfigured: false, globalFence, totalRestoreAnchors };
}

function buildProofInventoryDto(verified, rejected, proofDestinations) {
  const destinations = [...(proofDestinations || [])].map(dest => ({
    destination_id: dest?.destination_id ?? null,
    destination_label: dest?.destination_label ?? null,
    status: dest?.status || 'ok',
    fail_closed_reason: dest?.fail_closed_reason ?? null,
    verified_proofs: Number.isSafeInteger(dest?.verified_proofs) ? dest.verified_proofs : 0,
    unverified_proofs: Number.isSafeInteger(dest?.unverified_proofs) ? dest.unverified_proofs : 0
  })).sort((a, b) => compareAscii(a.destination_id, b.destination_id));
  const anyDestFailed = destinations.some(d => Boolean(d.fail_closed_reason));
  const status = anyDestFailed && !verified.length ? 'fail_closed'
    : (anyDestFailed || rejected.length > 0) ? (verified.length ? 'partial_unverified' : 'fail_closed')
      : verified.length ? 'ok' : 'empty';
  return {
    status,
    destinations_inspected: destinations.length,
    verified_proofs_count: verified.length,
    unverified_proofs_count: rejected.length,
    destinations,
    verified_proofs: verified.map(proof => ({
      proof_id: proof.proof_id,
      source_kind: proof.source_kind || null,
      destination_id: proof.destination_id ?? null,
      archive_sha256: proof.archive_sha256,
      receipt_sha256: proof.receipt_sha256,
      dla_root: proof.dla_root,
      source_fingerprint: proof.source_fingerprint,
      snapshot_time: proof.snapshot_time,
      verified_at: proof.verified_at,
      lineage_count: proof.lineages.length
    })),
    unverified_proofs: rejected
  };
}

function evaluateSensorRetentionPreview({
  request,
  authority = { status: 'empty', series: [] },
  proofs = [],
  proofDestinations = [],
  unverifiedProofs = [],
  restoreAnchorsInspected = false,
  globalFailClosedReason = null,
  nowMs = Date.now(),
  crypto: cryptoImpl = crypto
}) {
  const normalized = normalizeRequestForEvaluate(request, nowMs);
  const { verified, rejected } = normalizeProofs(proofs, unverifiedProofs);
  const proofIndex = buildProofIndex(verified);
  const { notConfigured, globalFence, totalRestoreAnchors = 0 } = resolveGlobalFence(authority, normalized, globalFailClosedReason);

  const pinnedKeys = new Set(normalized.pinned_series.map(item => `${item.terrarium_id}\0${item.label}`));
  const sortedSeries = [...(authority?.series || [])].sort((a, b) =>
    compareAscii(a.terrarium_id, b.terrarium_id) ||
    compareAscii(a.label, b.label) ||
    compareAscii(a.series_id ?? '', b.series_id ?? ''));
  const evaluatedSeries = notConfigured ? [] : sortedSeries.map(series =>
    evaluateSeries(series, { request: normalized, proofIndex, globalFence, pinnedKeys, cryptoImpl }));

  const terrariumSet = new Set(evaluatedSeries.map(s => s.terrarium_id));
  const totals = evaluatedSeries.reduce((acc, s) => {
    acc.series_inspected++;
    if (s.fail_closed_reason) acc.series_fail_closed++;
    acc.generations_inspected = checkedSum(acc.generations_inspected, s.protected_generations.length);
    acc.total_events = checkedSum(acc.total_events, checkedSum(s.protected_events_count, s.candidate_events_count));
    acc.protected_events = checkedSum(acc.protected_events, s.protected_events_count);
    acc.candidate_events = checkedSum(acc.candidate_events, s.candidate_events_count);
    acc.candidate_generations = checkedSum(acc.candidate_generations, s.candidates.length);
    acc.protected_calibration_revisions = checkedSum(acc.protected_calibration_revisions, s.calibration_revisions.protected_ids.length);
    acc.unreferenced_after_prune_calibration_revisions = checkedSum(
      acc.unreferenced_after_prune_calibration_revisions, s.calibration_revisions.unreferenced_after_prune_ids.length);
    return acc;
  }, {
    terrariums_inspected: terrariumSet.size,
    series_inspected: 0,
    series_fail_closed: 0,
    generations_inspected: 0,
    total_events: 0,
    protected_events: 0,
    candidate_events: 0,
    candidate_generations: 0,
    protected_calibration_revisions: 0,
    unreferenced_after_prune_calibration_revisions: 0
  });

  const unresolvedTransitions = evaluatedSeries.filter(s => s.fail_closed_reason === SENSOR_PROTECTION_REASONS.UNRESOLVED_TRANSITION_WINDOW).length;
  const unresolvedGaps = evaluatedSeries.filter(s => s.fail_closed_reason === SENSOR_PROTECTION_REASONS.UNRESOLVED_GAP_WINDOW).length;

  const overallStatus = notConfigured ? 'not_configured'
    : globalFence ? 'fail_closed'
      : totals.series_inspected === 0 ? 'empty'
        : totals.series_fail_closed === totals.series_inspected ? 'fail_closed'
          : totals.series_fail_closed > 0 ? 'partial_fail_closed'
            : totals.total_events > 0 ? 'ok' : 'empty';

  const {
    keep_days, older_than_iso, resolved_cutoff_iso,
    protected_tail_hours, protected_tail_cutoff_iso, protected_tail_events
  } = normalized.policy;

  const payload = {
    contract_version: SENSOR_PREVIEW_CONTRACT_VERSION,
    category: 'sensor_authority',
    read_only: true,
    apply_supported: false,
    automatic_deletion_enabled: false,
    verification_mode: 'dla_cryptographic_proof',
    restore_anchors_inspected: Boolean(restoreAnchorsInspected),
    policy: {
      keep_days,
      older_than_iso,
      resolved_cutoff_iso,
      protected_tail_hours,
      protected_tail_cutoff_iso,
      protected_tail_events
    },
    status: overallStatus,
    fail_closed_reason: globalFence,
    authority: {
      schema_version: Number.isSafeInteger(authority?.schema_version) ? authority.schema_version : null,
      maintenance_lock_active: Boolean(authority?.maintenance_lock_active),
      migration_state: typeof authority?.migration_state === 'string' ? authority.migration_state : 'none',
      active_restore_anchors_count: totalRestoreAnchors,
      unresolved_transitions_count: unresolvedTransitions,
      unresolved_gaps_count: unresolvedGaps
    },
    proof_inventory: buildProofInventoryDto(verified, rejected, proofDestinations),
    totals,
    series: evaluatedSeries
  };

  return freezeDeep({
    ...payload,
    generated_at: new Date(nowMs).toISOString(),
    preview_digest: computeSensorPreviewDigest(payload, cryptoImpl)
  });
}

module.exports = {
  SENSOR_PREVIEW_CONTRACT_VERSION,
  MIN_PROTECTED_TAIL_HOURS,
  MAX_PROTECTED_TAIL_HOURS,
  MIN_PROTECTED_TAIL_EVENTS,
  MAX_PROTECTED_TAIL_EVENTS,
  SENSOR_PROTECTION_REASONS,
  SENSOR_RETENTION_ERROR_COPY,
  sensorRetentionError,
  validateSensorRetentionPolicy,
  validateSensorPreviewRequest,
  canonicalJson,
  computeSensorPreviewDigest,
  evaluateSensorRetentionPreview
};
