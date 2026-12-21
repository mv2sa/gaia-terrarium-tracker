import { formatBytes } from '../data-protection.js';

const archive = 'application_archives';
const name = category => category === archive ? 'Application archives' : 'Raw camera media';
const words = value => typeof value === 'string' && /^[a-z_]{1,80}$/.test(value)
  ? value.replaceAll('_', ' ') : 'unavailable';
const bytes = n => `${formatBytes(n)} (${n} bytes)`;

function add(parent, tag, text, className = '') {
  const el = parent.ownerDocument.createElement(tag);
  el.className = className;
  el.textContent = text;
  parent.append(el);
  return el;
}

function details(parent, title) {
  const group = add(parent, 'details', '', 'backup-coverage-details');
  add(group, 'summary', title);
  return group;
}

function checkbox(parent, field, value, label) {
  const wrap = add(parent, 'label', '', 'form-check');
  const input = add(wrap, 'input', '');
  Object.assign(input, { name: field, type: 'checkbox', value });
  add(wrap, 'span', label);
}

function field(parent, id, key, label, tag = 'input') {
  const group = add(parent, 'div', '', 'form-group');
  const caption = add(group, 'label', label, 'form-label');
  const control = add(group, tag, '', tag === 'select' ? 'custom-select' : 'form-control');
  control.id = `${id}-${key}`;
  control.name = key;
  caption.htmlFor = control.id;
  return control;
}

function recovery(card) {
  const group = details(card, 'Reconcile an interrupted operation');
  add(group, 'p', 'Record interrupted outcomes in the audit. This does not undo or resume deletion.');
  field(group, 'retention', 'apply_id', 'Operation ID (UUID)');
  checkbox(group, 'allInterrupted', 'all', 'Reconcile all interrupted operations instead');
  add(group, 'button', 'Review reconciliation…', 'btn secondary').type = 'button';
  return group.querySelector('button');
}

export function createCard(host, sensor, registry) {
  const id = sensor ? 'retention-sensor' : 'retention-backup';
  const card = add(host, 'article', '', 'retention-card');
  card.id = id;
  add(card, 'h5', sensor ? 'Canonical sensor history' : 'Archive and raw camera retention');
  add(card, 'p', sensor
    ? 'Preview only. Sensor history cannot be deleted here.'
    : 'Reviews selected categories across all destinations. Nothing is deleted automatically.',
  'retention-notice');
  const form = add(card, 'form', '');
  form.noValidate = true;
  form.autocomplete = 'off';
  const scope = add(form, 'fieldset', '');
  add(scope, 'legend', sensor ? 'Enclosures and reference zones' : 'Backup categories');
  if (sensor) {
    if (!registry.length) add(scope, 'p', 'No registry available. Reload to check again.');
    if (registry.length > 64) checkbox(scope, 'all', 'all', 'All registered enclosures and reference zones');
    for (const t of registry) checkbox(scope, 'scope', t.id,
      `${t.name || t.id} (${t.id})${t.role === 'reference' ? ' · Reference zone' : ''}`);
  } else {
    for (const category of [archive, 'raw_camera_media']) checkbox(scope, 'scope', category, name(category));
  }
  const grid = add(form, 'div', '', 'retention-fields');
  const rule = field(grid, id, 'rule', 'Retention rule', 'select');
  add(rule, 'option', 'Choose…').value = '';
  if (!sensor) add(rule, 'option', 'Keep latest').value = 'keep_last';
  add(rule, 'option', 'Keep days').value = 'keep_days';
  add(rule, 'option', 'Older than').value = 'older_than_iso';
  const value = field(grid, id, 'value', 'Rule value');
  value.disabled = true;
  const extra = details(form, sensor ? 'Additional protected history' : 'Protect additional backup points');
  if (sensor) {
    field(extra, id, 'protected_tail_hours', 'Recent hours · 24–8,760 (default 24)').inputMode = 'numeric';
    field(extra, id, 'protected_tail_events', 'Trailing events · 1–100,000 (default 1)').inputMode = 'numeric';
  } else {
    field(extra, id, 'pins', 'Pinned point IDs for this operation · one per line', 'textarea');
  }
  const preview = add(form, 'button', sensor ? 'Preview sensor history' : 'Preview retention', 'btn secondary');
  preview.type = 'submit';
  const status = add(card, 'p', '', 'retention-status');
  status.setAttribute('role', 'status');
  status.tabIndex = -1;
  const result = add(card, 'div', '', 'retention-result');
  if (sensor) return { card, form, status, result, preview };
  const apply = add(card, 'button', 'Apply retention…', 'btn danger');
  apply.type = 'button';
  apply.disabled = true;
  const reconcile = recovery(card);
  const audit = add(card, 'div', '', 'retention-audit');
  audit.setAttribute('role', 'status');
  return { card, form, status, result, preview, apply, reconcile, audit };
}

function describeRule(binding) {
  const p = binding.data.policy;
  if (p.keep_last) return `Keep the latest ${p.keep_last} per destination`;
  return `${p.keep_days ? `Keep ${p.keep_days} days · ` : ''}Older than ${p.resolved_cutoff_iso}`;
}

function coverageWarning(scope) {
  if (scope.category !== archive || !scope.candidates.length) return '';
  const missing = scope.coverage?.losing_terrarium_ids;
  const unknown = !Array.isArray(missing) || scope.coverage.incomplete !== false;
  const warnings = [];
  if (Array.isArray(missing) && missing.length) {
    warnings.push(`No retained backup here ${unknown ? 'is known to cover' : 'covers'}: ${missing.join(', ')}.`);
  }
  const references = scope.coverage?.losing_reference_ids;
  if (Array.isArray(references) && references.length) {
    warnings.push(`Room Reference without known remaining coverage here: ${references.join(', ')}.`);
  }
  if (unknown) warnings.push('Enclosure coverage is incomplete. Deleting these points may remove an enclosure’s last backup.');
  return warnings.length ? `${warnings.join(' ')} Check the candidates and pin any points you need before deleting.` : '';
}

export function confirmation(binding) {
  if (binding.unmatchedPins.length) throw new Error('Unconfirmed point protection');
  const { data, request } = binding;
  return {
    title: 'Delete backup points?', confirmLabel: 'Delete backup points', cancelLabel: 'Cancel',
    variant: 'danger', scrollable: true, reviewLabel: 'Retention review',
    acknowledge: { label: 'I understand these backup points will be permanently removed.' },
    sections: [
      { heading: 'Destinations', body: data.scopes.map(s => `${name(s.category)} · ${s.scope_id}`).join('\n') },
      { heading: 'Rule', body: describeRule(binding) },
      ...data.scopes.flatMap(scope => {
        const body = coverageWarning(scope);
        return body ? [{ heading: `Coverage at risk · ${scope.scope_id}`, body }] : [];
      }),
      { heading: 'Permanent change', body: `${data.totals.candidate_points} backup points · ${bytes(data.totals.reclaimable_bytes_estimate)} estimated. Live records and original camera files are not deleted.` },
      { heading: 'Protected', body: `${data.totals.protected_points} retained. Additional pins: ${request.pinned_point_ids?.join(', ') || 'none'}.` },
      { heading: 'Preview SHA-256', body: data.preview_digest }
    ]
  };
}

function list(parent, title, rows, render) {
  if (!rows.length) return;
  const group = details(parent, `${title} (${rows.length})`);
  let offset = 0;
  const more = add(group, 'button', 'Show more', 'btn tertiary');
  more.type = 'button';
  function next() {
    const end = Math.min(rows.length, offset + 40);
    const chunk = group.ownerDocument.createDocumentFragment();
    while (offset < end) render(chunk, rows[offset++]);
    group.insertBefore(chunk, more);
    if (offset === rows.length && group.ownerDocument.activeElement === more) group.querySelector('summary').focus();
    more.hidden = offset === rows.length;
  }
  more.addEventListener('click', next);
  next();
}

function archives(parent, data) {
  const t = data.totals;
  add(parent, 'strong', `${t.candidate_points} candidates · ${t.protected_points} protected · ${bytes(t.reclaimable_bytes_estimate)} estimated reclaimable`);
  for (const s of data.scopes) {
    const group = add(parent, 'section', '', 'retention-scope');
    add(group, 'h6', `${name(s.category)} · ${s.scope_id}`);
    const warning = coverageWarning(s);
    if (warning) add(group, 'p', warning, 'retention-warning');
    add(group, 'p', `${words(s.status)} · ${s.unverified_entries.length} unverified · ${bytes(s.reclaimable_bytes_estimate)} estimated`);
    if (s.fail_closed_reason) add(group, 'p', `Blocked: ${words(s.fail_closed_reason)}`, 'retention-warning');
    list(group, 'Unverified entries', s.unverified_entries, (el, entry) => {
      const id = typeof entry.id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(entry.id) ? `${entry.id} · ` : '';
      add(el, 'p', `${id}${words(entry.reason)}`, 'retention-warning');
    });
    if (!s.restore_anchors_inspected) add(group, 'p', 'Restore anchors not inspected. Apply blocked.', 'retention-warning');
    add(group, 'p', s.category === archive
      ? 'Exact file sizes · receipt metadata only. Apply verifies surviving archives before deletion.'
      : 'Shared hardlinks are accounted for across points. Individual sizes may not add up to the estimate.');
    list(group, 'Candidates', s.candidates, (el, p) => {
      add(el, 'p', `${p.point_id} · ${words(p.source_kind)} · ${p.timestamp_iso} · ${bytes(p.measured_bytes)} measured · ${p.exclusive_bytes} exclusive bytes · ${words(p.reason)}`);
    });
    list(group, 'Protected points', s.protected_points, (el, p) => {
      add(el, 'p', `${p.point_id} · ${p.timestamp_iso} · ${p.protection_reasons.map(words).join(', ')}`);
    });
  }
}

function sensors(parent, data) {
  const { totals: t, proof_inventory: proof, policy } = data;
  add(parent, 'strong', `${t.series_inspected} series · ${t.series_fail_closed} blocked · ${t.candidate_events} candidate events · ${t.protected_events} protected`);
  add(parent, 'p', `Protected tail: ${policy.protected_tail_hours} hours · ${policy.protected_tail_events} trailing ${policy.protected_tail_events === 1 ? 'event' : 'events'}. Calibration revisions cannot be pruned.`);
  if (data.fail_closed_reason) add(parent, 'p', `Blocked: ${words(data.fail_closed_reason)}`, 'retention-warning');
  add(parent, 'p', `Backup proofs: ${words(proof.status)} · ${proof.verified_proofs_count} verified · ${proof.unverified_proofs_count} unverified.`);
  for (const destination of proof.destinations) {
    if (destination.fail_closed_reason || !['ok', 'empty'].includes(destination.status)) {
      const id = typeof destination.destination_id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(destination.destination_id)
        ? destination.destination_id : 'Unknown destination';
      add(parent, 'p', `Proof inspection unavailable: ${id} · ${words(destination.fail_closed_reason || destination.status)}`, 'retention-warning');
    }
  }
  const a = data.authority;
  add(parent, 'p', `Migration: ${words(a.migration_state)} · maintenance lock ${a.maintenance_lock_active ? 'active' : 'inactive'} · restore anchors: ${data.restore_anchors_inspected ? a.active_restore_anchors_count : 'not inspected'} · ${a.unresolved_transitions_count} unresolved transitions · ${a.unresolved_gaps_count} unresolved gaps.`);
  list(parent, 'Verified proofs', proof.verified_proofs, (el, p) => {
    add(el, 'p', `${p.proof_id} · ${p.snapshot_time} · archive SHA-256 ${p.archive_sha256} · DLA root ${p.dla_root}`);
  });
  for (const reason of new Set(proof.unverified_proofs.map(p => p.reason))) {
    add(parent, 'p', reason === 'proof_encrypted_uninspectable'
      ? 'Encrypted backups cannot be inspected for proof. This does not establish corruption.' : words(reason), 'retention-warning');
  }
  list(parent, 'Sensor series', data.series, (el, s) => {
    const group = details(el, `${s.terrarium_id} · ${s.label} · ${words(s.status)} · ${s.candidate_events_count} candidates`);
    if (s.fail_closed_reason) add(group, 'p', `Blocked: ${words(s.fail_closed_reason)}`, 'retention-warning');
    add(group, 'p', [`${s.protected_events_count} protected`, ...s.protection_reasons.map(words)].join(' · '));
    add(group, 'p', `${s.calibration_revisions.protected_ids.length} protected calibration revisions · ${s.calibration_revisions.unreferenced_after_prune_ids.length} would be unreferenced.`);
    if (s.latest_reading) add(group, 'p', `Latest reading retained: ${s.latest_reading.observed_at_utc}`);
    for (const g of s.protected_generations) {
      add(group, 'p', `${g.producer_id} · ${g.generation_id} · fence ${g.fence} · ${g.protected_events} protected · ${g.protection_reasons.map(words).join(', ')}`);
    }
    for (const c of s.candidates) {
      add(group, 'p', `${c.producer_id} · ${c.generation_id} · sequences ${c.sequence_start}–${c.sequence_end} · ${c.row_count} rows · ${c.gap_marker_count} gap markers · ${c.proof_bindings.length} verified proofs · ${c.observed_from_utc} to ${c.observed_to_utc}`);
      add(group, 'p', `Fence ${c.fence} · proof IDs: ${c.proof_bindings.map(b => b.proof_id).join(', ')}`);
    }
  });
}

export function renderPreview(parent, binding) {
  const { data } = binding;
  const fragment = parent.ownerDocument.createDocumentFragment();
  add(fragment, 'p', `${describeRule(binding)} · checked ${data.generated_at}`);
  if (binding.request.categories) {
    if (binding.unmatchedPins.length) {
      add(fragment, 'p', `Apply blocked. No confirmed pin for: ${binding.unmatchedPins.join(', ')}. Check capitalization and selected categories, then preview again.`, 'retention-warning');
    }
    archives(fragment, data);
  } else sensors(fragment, data);
  add(fragment, 'p', 'Preview SHA-256');
  add(fragment, 'code', data.preview_digest);
  parent.replaceChildren(fragment);
}
