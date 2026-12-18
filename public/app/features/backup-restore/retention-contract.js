const digest = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const point = /^[A-Za-z0-9._:-]{1,128}$/;
const count = n => Number.isSafeInteger(n) && n >= 0;
const iso = text => typeof text === 'string' && Number.isFinite(Date.parse(text))
  && new Date(text).toISOString() === text;
const token = text => typeof text === 'string' && point.test(text);
const validHash = text => typeof text === 'string' && digest.test(text);
const validId = text => typeof text === 'string' && uuid.test(text);
const categories = ['application_archives', 'raw_camera_media'];

export function buildPolicy(fields, sensor, registry, now = Date.now()) {
  const errors = {};
  const policy = {};
  const body = { policy };
  const integer = (name, value, min, max) => {
    const n = Number(value);
    if (!/^\d+$/.test(value) || n < min || n > max) errors[name] = `Enter a whole number from ${min} to ${max}.`;
    return n;
  };
  const { rule, value } = fields;
  if (!sensor && rule === 'keep_last') policy.keep_last = integer('value', value, 1, 10000);
  else if (rule === 'keep_days') {
    policy.keep_days = integer('value', value, 1, 36500);
    if (policy.keep_days * 86400000 > now) errors.value = 'Choose a shorter period starting in 1970 or later.';
  } else if (rule === 'older_than_iso') {
    if (!iso(value) || Date.parse(value) > now || Date.parse(value) < 0) {
      errors.value = 'Enter a past UTC instant, for example 2025-01-01T00:00:00.000Z.';
    }
    policy.older_than_iso = value;
  } else errors.rule = 'Choose a retention rule.';
  const ids = fields.scope;
  if (new Set(ids).size !== ids.length) errors.scope = 'Choose each scope only once.';
  if (sensor) {
    for (const [key, min, max] of [['protected_tail_hours', 24, 8760], ['protected_tail_events', 1, 100000]]) {
      if (fields[key]) policy[key] = integer(key, fields[key], min, max);
    }
    if (!registry.length) errors.scope = 'Reload to check registered enclosures.';
    else if (!fields.all) {
      if (!ids.length || ids.length > 64 || ids.some(id => !registry.includes(id))) {
        errors.scope = 'Choose 1–64 registered enclosures or reference zones.';
      }
      body.terrarium_ids = ids;
    }
  } else {
    if (!ids.length || ids.some(id => !categories.includes(id))) errors.scope = 'Choose at least one backup category.';
    body.categories = ids;
    const pins = fields.pins.split('\n').map(id => id.trim()).filter(Boolean);
    if (pins.length > 512 || pins.some(id => !token(id)) || new Set(pins).size !== pins.length) {
      errors.pins = 'Enter up to 512 unique IDs, one per line (1–128 letters, digits or . _ : -).';
    }
    if (pins.length) body.pinned_point_ids = pins;
  }
  return { body, errors };
}

export function reconcileRequest(id, all) {
  if (all && !id) return {};
  return !all && validId(id) ? { apply_id: id } : null;
}

function check(condition) {
  if (!condition) throw new Error('Invalid retention response');
}

function freeze(data) {
  if (data && typeof data === 'object') {
    Object.values(data).forEach(freeze);
    Object.freeze(data);
  }
  return data;
}

function checkPolicy(p, request, generated) {
  const { policy } = request;
  for (const key of ['keep_days', 'older_than_iso', ...(request.categories ? ['keep_last'] : [])]) {
    check(p[key] === (policy[key] ?? null));
  }
  const cutoff = policy.keep_days ? new Date(Date.parse(generated) - policy.keep_days * 86400000).toISOString()
    : policy.older_than_iso ?? null;
  check(p.resolved_cutoff_iso === cutoff);
}

function checkArchive(data, request) {
  const { scopes, totals } = data;
  check(Array.isArray(scopes) && new Set(scopes.map(s => s.scope_id)).size === scopes.length
    && request.categories.every(c => scopes.some(s => s.category === c)));
  let candidates = 0, protectedCount = 0, bytes = 0, blocked = 0, unverified = 0;
  for (const s of scopes) {
    check(request.categories.includes(s.category) && token(s.scope_id) && s.verification_mode === 'receipt_metadata_only'
      && typeof s.restore_anchors_inspected === 'boolean' && count(s.reclaimable_bytes_estimate)
      && Array.isArray(s.candidates) && Array.isArray(s.protected_points) && Array.isArray(s.unverified_entries)
      && s.byte_accounting_mode === (s.category === 'application_archives' ? 'exact_file_size' : 'hardlink_exclusive_inodes'));
    if (s.fail_closed_reason) blocked++;
    else check(s.fail_closed_reason === null && ['ok', 'empty', 'not_configured'].includes(s.status));
    if (s.status !== 'ok' || s.fail_closed_reason || s.unverified_entries.length) check(!s.candidates.length);
    if (s.candidates.length) check(s.protected_points.some(p => p.protection_reasons.includes('latest_verified')));
    const seen = new Set();
    for (const p of [...s.candidates, ...s.protected_points]) {
      const key = `${p.source_kind}/${p.point_id}`;
      check(!seen.has(key) && p.category === s.category && token(p.point_id) && iso(p.timestamp_iso) && count(p.measured_bytes));
      seen.add(key);
    }
    for (const p of s.protected_points) check(Array.isArray(p.protection_reasons) && p.protection_reasons.length);
    for (const p of s.candidates) {
      check(count(p.exclusive_bytes) && ![p.point_id, p.sha256, p.manifest_sha256].some(id => request.pinned_point_ids?.includes(id))
        && (request.policy.keep_last ? p.reason === 'exceeds_keep_count'
          : p.reason === 'older_than_cutoff' && Date.parse(p.timestamp_iso) < Date.parse(data.policy.resolved_cutoff_iso)));
    }
    candidates += s.candidates.length;
    protectedCount += s.protected_points.length;
    bytes += s.reclaimable_bytes_estimate;
    unverified += s.unverified_entries.length;
  }
  check(totals.scopes_inspected === scopes.length && totals.scopes_fail_closed === blocked
    && totals.verified_points === protectedCount + candidates && totals.protected_points === protectedCount
    && totals.candidate_points === candidates && totals.unverified_entries === unverified
    && count(bytes) && totals.reclaimable_bytes_estimate === bytes);
}

function checkSensor(data, request) {
  const { proof_inventory: inventory, series, totals } = data;
  check(data.category === 'sensor_authority' && data.verification_mode === 'dla_cryptographic_proof'
    && data.policy.protected_tail_hours === (request.policy.protected_tail_hours ?? 24)
    && data.policy.protected_tail_events === (request.policy.protected_tail_events ?? 1)
    && Array.isArray(series) && Array.isArray(inventory.unverified_proofs) && Array.isArray(inventory.verified_proofs)
    && Array.isArray(inventory.destinations) && inventory.destinations.length === inventory.destinations_inspected
    && ['ok', 'empty', 'partial_unverified', 'fail_closed'].includes(inventory.status)
    && totals.series_fail_closed === series.filter(s => s.fail_closed_reason).length
    && inventory.unverified_proofs.length === inventory.unverified_proofs_count
    && inventory.verified_proofs.length === inventory.verified_proofs_count);
  let candidates = 0, retained = 0;
  for (const s of series) {
    check(token(s.terrarium_id) && (!request.terrarium_ids || request.terrarium_ids.includes(s.terrarium_id))
      && typeof s.label === 'string' && s.label.length > 0 && s.label.length <= 64
      && Array.isArray(s.protection_reasons) && s.calibration_revisions.prune_eligible === false
      && Array.isArray(s.candidates) && count(s.protected_events_count));
    if (data.fail_closed_reason || data.status === 'fail_closed' || s.status !== 'ok' || s.fail_closed_reason) {
      check(!s.candidates.length);
    }
    let rows = 0;
    for (const c of s.candidates) {
      check(c.label === s.label && c.terrarium_id === s.terrarium_id && count(c.sequence_start)
        && c.sequence_start > 0 && count(c.sequence_end) && c.sequence_end >= c.sequence_start
        && count(c.row_count) && c.row_count > 0 && count(c.gap_marker_count)
        && c.gap_marker_count <= c.row_count && c.row_count <= c.sequence_end - c.sequence_start + 1
        && iso(c.observed_from_utc) && iso(c.observed_to_utc) && c.observed_from_utc <= c.observed_to_utc
        && validHash(c.events_digest) && Array.isArray(c.proof_bindings) && c.proof_bindings.length
        && c.proof_bindings.every(b => validHash(b.archive_sha256) && validHash(b.dla_root) && token(b.proof_id))
        && c.proof_bindings.every(b => inventory.verified_proofs.some(v => v.proof_id === b.proof_id
          && v.archive_sha256 === b.archive_sha256 && v.dla_root === b.dla_root)));
      rows += c.row_count;
    }
    check(rows === s.candidate_events_count);
    candidates += rows;
    retained += s.protected_events_count;
  }
  check(totals.series_inspected === series.length && totals.candidate_events === candidates
    && totals.protected_events === retained && totals.total_events === retained + candidates);
}

export function bindPreview(request, data) {
  check(data.contract_version === 1 && data.read_only === true && data.apply_supported === false
    && data.automatic_deletion_enabled === false && validHash(data.preview_digest) && iso(data.generated_at)
    && ['ok', 'empty', 'not_configured', 'partial_fail_closed', 'fail_closed'].includes(data.status));
  checkPolicy(data.policy, request, data.generated_at);
  if (!request.categories) {
    checkSensor(data, request);
    return freeze({ request, data });
  }
  checkArchive(data, request);
  // Only an exact point ID with explicit pin evidence satisfies the UI promise.
  // Other protection reasons and server-side hash aliases are not point-ID matches.
  const confirmed = new Set();
  for (const scope of data.scopes) {
    for (const p of scope.protected_points) {
      if (p.protection_reasons.includes('pinned')) confirmed.add(p.point_id);
    }
  }
  const unmatchedPins = (request.pinned_point_ids || []).filter(id => !confirmed.has(id));
  return freeze({ request, data, unmatchedPins });
}

export function applyRequest(binding, now = Date.now()) {
  if (!binding?.request.categories || binding.unmatchedPins.length) return null;
  const { request, data } = binding;
  if (data.status !== 'ok' || !data.totals.candidate_points || data.totals.scopes_fail_closed
      || data.totals.unverified_entries || data.scopes.some(s => !s.restore_anchors_inspected || s.status === 'not_configured')
      || (request.policy.keep_days && now - Date.parse(data.generated_at) > 86400000)) return null;
  const policy = { ...request.policy };
  if (data.policy.resolved_cutoff_iso) policy.resolved_cutoff_iso = data.policy.resolved_cutoff_iso;
  return { ...request, policy, confirm_preview_digest: data.preview_digest };
}

export function auditReference(ref) {
  if (!validId(ref?.apply_id) || typeof ref.audit_persisted !== 'boolean'
    || !['applied', 'noop', 'failed', 'partial_failure', 'in_progress'].includes(ref.status)) return '';
  return `Operation ${ref.apply_id} · ${ref.status.replaceAll('_', ' ')} · audit ${ref.audit_persisted ? 'saved' : 'not confirmed'}.`;
}

function auditTotals(t) {
  check([t.deleted_points, t.failed_points, t.preserved_points, t.reclaimed_bytes, t.surviving_verified,
    t.preserved_shared_links].every(count));
  return `${t.deleted_points} deleted · ${t.preserved_points} preserved · ${t.failed_points} failed · ${t.reclaimed_bytes} bytes reclaimed · ${t.surviving_verified} ${t.surviving_verified === 1 ? 'survivor' : 'survivors'} verified · ${t.preserved_shared_links} shared links preserved.`;
}

function pointOutcome(point, action) {
  const parts = [`${action}: ${token(point.point_id) ? point.point_id : 'ID unavailable'}`];
  if (action === 'Failed') {
    const code = typeof point.error_code === 'string' && /^BACKUP_RETENTION_[A-Z_]{1,64}$/.test(point.error_code)
      ? point.error_code : 'failure code unavailable';
    parts.push(code);
    if (point.receipt_unlinked === true) parts.push('receipt removed');
    if (point.archive_unlinked === true) parts.push('archive removed');
    if (point.retired === true) parts.push('camera point retired');
    if (count(point.files_unlinked)) parts.push(`${point.files_unlinked} files unlinked`);
  }
  if (point.sync_uncertain || point.mutation_uncertain) parts.push('change unconfirmed');
  return parts.join(' · ');
}

export function auditLines(data, body, partial = false) {
  if (!body.confirm_preview_digest) {
    check(data.ok === true && Array.isArray(data.reconciled) && data.reconciled_count === data.reconciled.length
      && count(data.remaining_in_progress));
    return [`${data.reconciled_count} interrupted operations reconciled · ${data.remaining_in_progress} still in progress.`,
      'Zero deletions or zero reconciled records do not rule out changes. Inspect the audit and destination before retrying.',
      ...data.reconciled.map(r => {
        check(validId(r.apply_id) && (!body.apply_id || r.apply_id === body.apply_id)
          && ['failed', 'partial_failure'].includes(r.status) && iso(r.reconciled_at));
        return `${r.apply_id} · ${r.status.replaceAll('_', ' ')} · ${r.reconciled_at}. ${auditTotals(r.totals)}`;
      })];
  }
  check(auditReference(data) && data.preview_digest === body.confirm_preview_digest && Array.isArray(data.scopes));
  if (!partial) check(data.contract_version === 1 && data.read_only === false && data.audit_persisted
    && data.automatic_deletion_enabled === false && ['applied', 'noop'].includes(data.status));
  const lines = [auditReference(data), auditTotals(data.totals)];
  for (const s of data.scopes) {
    check(token(s.scope_id) && Array.isArray(s.deleted_points) && Array.isArray(s.failed_points));
    lines.push(`${s.scope_id}: ${s.deleted_points.length} deleted · ${s.failed_points.length} failed.`);
    for (const p of s.deleted_points) lines.push(pointOutcome(p, 'Deleted'));
    for (const p of s.failed_points) lines.push(pointOutcome(p, 'Failed'));
    if (s.pending_point) lines.push(pointOutcome(s.pending_point, 'Pending'));
    if (s.pending_point || s.failed_points.some(p => p.mutation_uncertain) || s.deleted_points.some(p => p.sync_uncertain)) {
      lines.push('Some changes could not be confirmed. Inspect the audit before continuing.');
    }
  }
  return lines;
}

const errors = new Map(Object.entries({
  PREVIEW_STALE: 'The preview is out of date. Preview again.',
  SURVIVING_ARCHIVE_CORRUPT: 'A protected archive failed full verification. Investigate it before continuing.',
  ACTIVE_CONTENTION: 'Backup, delivery or restore activity is blocking retention. Wait for it to finish.',
  LOCK_HELD: 'A lock is held. An operation may still be running.',
  SCOPE_FAIL_CLOSED: 'A selected scope could not be verified. Check its configuration.',
  DISK_FULL: 'Insufficient disk space. Check storage and audit progress.',
  AUDIT_UNAVAILABLE: 'Audit storage unavailable. Check the audit before continuing.',
  APPLY_PARTIAL: 'Deletion stopped with partial changes. Review the audit.',
  APPLY_INTERRUPTED: 'An interrupted operation was reconciled.',
  INVALID_INPUT: 'Check the selected scope and identifiers.',
  UNKNOWN_TERRARIUM: 'An enclosure is no longer registered. Reload the registry.',
  INVALID_POLICY: 'Check the rule and cutoff, then preview again.'
}));

export function errorCopy(code, mutation) {
  return errors.get(String(code).replace(/^BACKUP_(SENSOR_)?RETENTION_/, ''))
    || (mutation ? 'Outcome unknown. Check the audit and reconcile interrupted work before trying again.'
      : 'Preview unavailable. Check access and try again.');
}
