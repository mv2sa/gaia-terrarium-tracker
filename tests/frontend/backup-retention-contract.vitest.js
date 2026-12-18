import { describe, expect, it } from 'vitest';
import { category, preview, sensorPreview, applyId, outcome } from '../helpers/retention-ui.js';
import { evaluateRetentionPreview } from '../../lib/backup-retention-preview.js';
import { evaluateSensorRetentionPreview } from '../../lib/backup-sensor-retention-preview.js';
import { confirmation, renderPreview } from '../../public/app/features/backup-restore/retention-render.js';
import {
  buildPolicy, bindPreview, applyRequest, auditLines, auditReference, reconcileRequest, errorCopy
} from '../../public/app/features/backup-restore/retention-contract.js';

const fields = { rule: 'keep_days', value: '30', scope: [category], pins: 'spring\nsummer' };
const now = Date.UTC(2026, 11, 15);

describe('server preview binding and destructive boundaries', () => {
  it('keeps pagination focus and reports inspection gaps without leaking raw leaves', () => {
    const request = { categories: [category], policy: { keep_last: 1 } };
    const data = evaluateRetentionPreview({ request, nowMs: now, scopes: [{
      category, scope_id: 'dest:reserve', status: 'ok', points: [],
      unverified_entries: Array.from({ length: 81 }, (_, i) => ({
        id: `id-${i}`, leaf: '/private', reason: 'pending_retirement'
      }))
    }] });
    const result = document.createElement('div');
    document.body.append(result);
    try {
      renderPreview(result, bindPreview(request, data));
      result.querySelector('details').open = true;
      const more = result.querySelector('button');
      more.focus();
      more.click();
      expect(document.activeElement).toBe(more);
      more.click();
      expect(document.activeElement).toBe(result.querySelector('summary'));
      expect(result.textContent).toContain('id-80 · pending retirement');
      expect(result.textContent).not.toContain('/private');
      const sensor = { policy: { keep_days: 1 }, terrarium_ids: ['north'] };
      const response = evaluateSensorRetentionPreview({ request: sensor, nowMs: now,
        proofDestinations: [{ destination_id: 'reserve', fail_closed_reason: 'inventory_unreadable' }] });
      renderPreview(result, bindPreview(sensor, response));
      expect(result.textContent).toContain('Backup proofs: fail closed');
      expect(result.textContent).toContain('reserve · inventory unreadable');
    } finally { result.remove(); }
  });

  it('reports confirmed partial changes even without uncertainty flags and qualifies zero reconciliations', () => {
    const body = { confirm_preview_digest: 'b'.repeat(64) };
    const data = outcome(body);
    data.scopes[0].failed_points.push(
      { point_id: 'archive', receipt_unlinked: true, error_code: 'BACKUP_RETENTION_DISK_FULL' },
      { point_id: 'camera', retired: true, files_unlinked: 3, error_code: '/private' });
    const text = auditLines(data, body, true).join(' ');
    expect(text).toContain('Deleted: spring');
    expect(text).toContain('Failed: archive · BACKUP_RETENTION_DISK_FULL · receipt removed');
    expect(text).toContain('camera point retired · 3 files unlinked');
    expect(text).not.toContain('/private');
    expect(auditLines({ ok: true, reconciled: [], reconciled_count: 0, remaining_in_progress: 0 }, {}).join())
      .toContain('Inspect the audit and destination');
  });
  it.each([category, 'raw_camera_media'])('requires case-sensitive proof of every pin for %s', category => {
    const camera = category === 'raw_camera_media';
    const points = ['oldest', 'middle', 'latest'].map((point_id, i) => ({
      point_id, category, source_kind: camera ? 'raw_camera_point' : 'manual_delivery',
      timestamp_ms: i + 1, timestamp_iso: new Date(i + 1).toISOString(), measured_bytes: 42, inode_keys: [point_id]
    }));
    const scopes = [{ category, scope_id: camera ? 'camera:default' : 'dest:reserve',
      points, status: 'ok', restore_anchors_inspected: true,
      byte_accounting_mode: camera ? 'hardlink_exclusive_inodes' : 'exact_file_size',
      inode_sizes: { oldest: 42, middle: 42, latest: 42 } }];
    const request = { categories: [category], policy: { keep_last: 1 }, pinned_point_ids: ['OLDEST', 'latest'] };
    const data = evaluateRetentionPreview({ request, scopes, nowMs: now });
    const binding = bindPreview(request, data);
    expect(binding.unmatchedPins).toEqual(['OLDEST']);
    expect(applyRequest(binding)).toBeNull();
    expect(() => confirmation(binding)).toThrow();
    const result = document.createElement('div');
    renderPreview(result, binding);
    expect(result.textContent).toContain('No confirmed pin for: OLDEST');
    const corrected = { ...request, pinned_point_ids: ['oldest', 'latest'] };
    const fresh = bindPreview(corrected, evaluateRetentionPreview({ request: corrected, scopes, nowMs: now }));
    expect(applyRequest(fresh).pinned_point_ids).toEqual(corrected.pinned_point_ids);
    expect(confirmation(fresh).sections.find(s => s.heading === 'Protected').body).toContain('oldest, latest');
  });

  it('keeps server hardlink accounting when neither candidate exclusively owns a shared inode', () => {
    const category = 'raw_camera_media';
    const request = { categories: [category], policy: { keep_last: 1 } };
    const points = [1, 2, 3].map(i => ({
      point_id: `camera-${i}`, category, source_kind: 'raw_camera_point', timestamp_ms: i,
      timestamp_iso: new Date(i).toISOString(), inode_keys: [i < 3 ? 'shared' : 'latest'], measured_bytes: 42
    }));
    const data = evaluateRetentionPreview({ request, nowMs: now, scopes: [{
      category, scope_id: 'camera:default', points, status: 'ok', restore_anchors_inspected: true,
      byte_accounting_mode: 'hardlink_exclusive_inodes', inode_sizes: { shared: 42, latest: 42 }
    }] });
    const binding = bindPreview(request, data);
    expect(data.scopes[0].candidates.map(c => c.exclusive_bytes)).toEqual([0, 0]);
    expect(applyRequest(binding).categories).toEqual([category]);
    const result = document.createElement('div');
    renderPreview(result, binding);
    expect(result.textContent).toContain('42 bytes) estimated reclaimable');
  });

  it('renders a proven sensor prefix and rejects a binding to a different backup', () => {
    const request = { terrarium_ids: ['ridge'], policy: { keep_days: 30 } };
    const series = { terrarium_id: 'ridge', label: 'Canopy', series_id: 'ridge-temp' };
    const generation = { producer_id: 'source', generation_id: 'gen', fence: 7, purpose: 'capture' };
    const events = [1, 2, 3].map(sequence => ({
      sequence, observed_at_utc: new Date(Date.UTC(2026, sequence, 1)).toISOString(),
      payload_hash: String(sequence).repeat(64), event_type: 'reading', config_revision_id: 'cfg',
      calibration_revision_id: 'cal', migration_pinned: false, gap_range_end: null, gap_reason: null
    }));
    const hash = 'a'.repeat(64);
    const data = evaluateSensorRetentionPreview({ request, nowMs: now,
      authority: { status: 'ok', series: [{ ...series, series_status: 'active',
        calibration_revisions: [{ revision_id: 'cal', payload_hash: hash }],
        generations: [{ ...generation, state: 'active', events }] }] },
      proofs: [{ verified: true, proof_id: 'backup:1', archive_sha256: hash, receipt_sha256: hash,
        dla_root: hash, source_fingerprint: hash, snapshot_time: new Date(now).toISOString(),
        verified_at: new Date(now).toISOString(), lineages: [{ ...series, ...generation,
          sequence_start: 1, sequence_end: 3, observed_from_utc: events[0].observed_at_utc,
          observed_to_utc: events[2].observed_at_utc, calibration_revisions: { cal: hash },
          events_by_sequence: Object.fromEntries(events.map(e => [e.sequence, e])) }] }]
    });
    const result = document.createElement('div');
    renderPreview(result, bindPreview(request, data));
    expect(result.textContent).toContain('sequences 1–2 · 2 rows');
    expect(result.textContent).toContain('Fence 7 · proof IDs: backup:1');
    const changed = JSON.parse(JSON.stringify(data));
    changed.series[0].candidates[0].proof_bindings[0].dla_root = 'b'.repeat(64);
    expect(() => bindPreview(request, changed)).toThrow();
  });
  it.each([
    [{ rule: '' }, 'rule'], [{ value: '1.5' }, 'value'], [{ value: '0' }, 'value'],
    [{ value: '40000' }, 'value'], [{ rule: 'keep_last', value: '10001' }, 'value'],
    [{ pins: 'same\nsame' }, 'pins'], [{ pins: '/private' }, 'pins'], [{ scope: [] }, 'scope'],
    [{ rule: 'older_than_iso', value: '2026-12-31T00:00:00.000Z' }, 'value']
  ])('rejects unsafe policy %j', (patch, key) => {
    expect(buildPolicy({ ...fields, ...patch }, false, [], now).errors[key]).toBeTruthy();
  });

  it('binds a real preview to the exact cutoff, selections and pins, expiring after 24h', () => {
    const { body } = buildPolicy({ ...fields, pins: 'spring' }, false, [], now);
    const result = preview(body);
    const binding = bindPreview(body, result);
    expect(result.apply_supported).toBe(false);
    expect(applyRequest(binding, now + 86400000)).toEqual({
      policy: { keep_days: 30, resolved_cutoff_iso: '2026-11-15T00:00:00.000Z' },
      categories: [category], pinned_point_ids: ['spring'], confirm_preview_digest: result.preview_digest
    });
    expect(applyRequest(binding, now + 86400001)).toBeNull();
    expect(applyRequest(bindPreview(body, preview(body, true)), now)).toBeNull();
    for (const bad of [{ preview_digest: 'AA' }, { policy: body.policy }, { totals: {} }, { scopes: [] }]) {
      expect(() => bindPreview(body, { ...result, ...bad })).toThrow();
    }
  });

  it('keeps age and count modes distinct and refuses missing restore inspection', () => {
    const policy = { older_than_iso: '2026-11-01T00:00:00.000Z' };
    const request = { policy, categories: [category] };
    const data = preview(request);
    expect(applyRequest(bindPreview(request, data)).policy.resolved_cutoff_iso).toBe(policy.older_than_iso);
    const missing = { ...data, scopes: [{ ...data.scopes[0], restore_anchors_inspected: false }] };
    expect(applyRequest(bindPreview(request, missing))).toBeNull();
    expect(() => bindPreview(request, { ...data, read_only: false })).toThrow();
  });

  it('validates proof-only scope, tail floors and contradictory candidates', () => {
    const registry = ['north'];
    const input = { ...fields, scope: registry, protected_tail_hours: '23', protected_tail_events: '0' };
    expect(Object.keys(buildPolicy(input, true, registry).errors)).toHaveLength(2);
    expect(buildPolicy(input, true, []).errors.scope).toBeTruthy();
    expect(buildPolicy(input, true, ['other']).errors.scope).toBeTruthy();
    const { body } = buildPolicy({ ...input, protected_tail_hours: '24', protected_tail_events: '1' }, true, registry);
    const data = sensorPreview(body);
    expect(applyRequest(bindPreview(body, data))).toBeNull();
    expect(() => bindPreview(body, { ...data, apply_supported: true })).toThrow();
    expect(() => bindPreview(body, { ...data, series: [{ ...data.series[0], candidates: [{}] }] })).toThrow();
    expect(buildPolicy({ ...input, all: true }, true, registry).body.terrarium_ids).toBeUndefined();
  });

  it('does not widen invalid targeted reconciliation or expose error strings', () => {
    expect(reconcileRequest('', false)).toBeNull();
    expect(reconcileRequest('garbage', true)).toBeNull();
    expect(reconcileRequest(applyId, false)).toEqual({ apply_id: applyId });
    expect(reconcileRequest('', true)).toEqual({});
    expect(errorCopy('/secret', true)).toContain('Outcome unknown');
    expect(errorCopy('BACKUP_RETENTION_LOCK_HELD')).toContain('lock');
    const body = { confirm_preview_digest: 'a'.repeat(64) };
    const result = outcome(body);
    expect(auditLines(result, body).join()).toContain('16384 bytes');
    expect(auditReference({ ...result, apply_id: '/secret' })).toBe('');
    expect(() => auditLines(result, { confirm_preview_digest: 'b'.repeat(64) })).toThrow();
    const reconciled = [{ ...result, status: 'failed', reconciled_at: new Date(now).toISOString() }];
    expect(auditLines({ ok: true, reconciled, reconciled_count: 1, remaining_in_progress: 2 },
      { apply_id: applyId }).join()).toContain('2 still in progress');
  });
});
