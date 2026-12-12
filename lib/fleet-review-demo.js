'use strict';

const { identity } = require('./arcadia-contract.json');
const { computeFleetSnapshotHash } = require('./keeper-ai/fleet-briefing-projection');
const { PROBE_SAFETY_DISCLOSURE, RETROSPECTIVE_SCHEDULE_DISCLOSURE } = require('./basking-probes');
const { computeEvidenceFingerprint, EMPTY_QUEUE_LABEL, CALIBRATION_VERSION, EVALUATION_WINDOW_MS } = require('./fleet-review-rules');

function buildDemoFleetReviewSnapshot({ now = Date.now, timezone = 'Etc/UTC' } = {}) {
  const common = { terrarium_id: identity.terrarium_id, enclosure_name: identity.terrarium_name,
    source: 'ka04', reviewed: false, reviewed_at: null, reviewed_by: null, resurfaced: false, resurface_reason: null,
    buzz_episode_id: null, buzz_revision: null };
  const items = [
    { ...common, issue_key: 'demo:camera_stale', tier: 1, rank_group: '1c', issue_type: 'camera_stale',
      severity: 'source_fault', probe_label: null, metric: null, phase: null, direction: null,
      title: 'Camera frame is stale', summary: 'The latest synthetic frame is older than 24 hours.',
      evidence: { basis: 'demo_fixture' }, disclosures: [] },
    { ...common, issue_key: 'demo:basking:below', tier: 2, rank_group: '2b', issue_type: 'basking_temperature',
      severity: 'sustained', probe_label: 'Basking', metric: 'temperature', phase: 'lights_on', direction: 'below',
      title: 'Basking temperature review', summary: 'Synthetic readings were below the configured target after warm-up.',
      target_band: { min_c: 24, max_c: 26 }, probe_set: [{ terrarium: identity.terrarium_id, label: 'Basking' }],
      evidence: { peak_exceedance: 2, out_share_pct: 25, warmup_grace_ms: 1800000, warmup_grace_applied: true, schedule_source: 'demo_fixture' },
      disclosures: [RETROSPECTIVE_SCHEDULE_DISCLOSURE, PROBE_SAFETY_DISCLOSURE] }
  ];
  for (const item of items) item.evidence_fingerprint = computeEvidenceFingerprint(item);
  const end = now(), endAt = new Date(end).toISOString();
  const snapshot = { contract_version: 'fleet-review-v1', calibration_version: CALIBRATION_VERSION, scope: 'demo', read_only: true,
    generated_at: endAt, timezone, window: { start_at: new Date(end - EVALUATION_WINDOW_MS).toISOString(), end_at: endAt, duration_ms: EVALUATION_WINDOW_MS },
    buzz: { active: false, monitoring: false, coverage: 'unconfigured', basis: 'demo_fixture', muted_active_count: 0 }, restored_mode: false,
    degraded: false, degraded_reasons: [], review_state_unavailable: false,
    empty_label: EMPTY_QUEUE_LABEL, counts: { total_active: 2, non_buzz_active: 2, buzz_active: 0, tier1_active: 1,
      tier2_active: 1, reviewed: 0, insufficient_coverage: 0 }, items, reviewed_items: [],
    enclosures: [{ terrarium_id: identity.terrarium_id, enclosure_name: identity.terrarium_name }],
    disclosures: { probe_safety: PROBE_SAFETY_DISCLOSURE, retrospective_schedule: RETROSPECTIVE_SCHEDULE_DISCLOSURE } };
  snapshot.fleet_snapshot_hash = computeFleetSnapshotHash(snapshot);
  return snapshot;
}
module.exports = { buildDemoFleetReviewSnapshot };
