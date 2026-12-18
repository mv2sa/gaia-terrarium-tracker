const { evaluateRetentionPreview } = require('../../lib/backup-retention-preview');
const { evaluateSensorRetentionPreview } = require('../../lib/backup-sensor-retention-preview');

const category = 'application_archives';
const applyId = '00000000-0000-4000-8000-000000000001';
function preview(request, blocked = false, nowMs = Date.UTC(2026, 11, 15)) {
  const points = ['spring', 'summer', 'autumn'].map((point_id, i) => {
    const timestamp_ms = Date.UTC(2026, i * 3, 1);
    return { point_id, timestamp_ms, timestamp_iso: new Date(timestamp_ms).toISOString(),
      measured_bytes: 8192, category, source_kind: 'manual_delivery' };
  });
  const scopes = [{ category, scope_id: 'dest:reserve', destination_id: 'reserve',
    restore_anchors_inspected: true, byte_accounting_mode: 'exact_file_size',
    status: blocked ? 'inventory_unreadable' : 'ok', points }];
  return evaluateRetentionPreview({ request, nowMs, scopes });
}

function sensorPreview(request) {
  return evaluateSensorRetentionPreview({ request, nowMs: Date.UTC(2026, 11, 15),
    unverifiedProofs: [{ reason: 'proof_encrypted_uninspectable' }],
    authority: { status: 'ok', series: [{ terrarium_id: request.terrarium_ids[0], label: 'Canopy',
      fail_closed_reason: 'fail_closed_unproven', generations: [] }] } });
}

function outcome(body) {
  return { contract_version: 1, read_only: false, automatic_deletion_enabled: false,
    status: 'applied', apply_id: applyId, preview_digest: body.confirm_preview_digest, audit_persisted: true,
    totals: { deleted_points: 2, preserved_points: 1, failed_points: 0, reclaimed_bytes: 16384,
      surviving_verified: 1, preserved_shared_links: 0 },
    scopes: [{ scope_id: 'dest:reserve', deleted_points: [{ point_id: 'summer' }, { point_id: 'spring' }], failed_points: [] }] };
}

module.exports = { preview, sensorPreview, outcome, category, applyId };
