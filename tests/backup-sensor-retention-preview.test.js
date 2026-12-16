'use strict';

const {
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
} = require('../lib/backup-sensor-retention-preview');

const NOW_MS = Date.parse('2026-01-10T00:00:00.000Z');
const CUTOFF = '2025-11-01T00:00:00.000Z';
const H1 = '1'.repeat(64);
const H2 = '2'.repeat(64);
const H3 = '3'.repeat(64);
const H4 = '4'.repeat(64);
const H5 = '5'.repeat(64);
const HCAL1 = 'a'.repeat(64);
const HCAL2 = 'b'.repeat(64);

function expectError(fn, code, status) {
  try {
    fn();
    throw new Error('expected error');
  } catch (error) {
    expect(error).toMatchObject({ code, status });
  }
}

function makeEvent(seq, iso, overrides = {}) {
  return {
    sequence: seq,
    payload_hash: String(seq % 10).repeat(64),
    event_type: 'reading',
    observed_at_utc: iso,
    config_revision_id: 'cfg-1',
    calibration_revision_id: 'cal-1',
    gap_range_end: null,
    gap_reason: null,
    migration_pinned: false,
    ...overrides
  };
}

function makeSeries(overrides = {}) {
  const events = overrides.events || [
    makeEvent(1, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
    makeEvent(2, '2025-02-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
    makeEvent(3, '2025-11-15T00:00:00.000Z', { calibration_revision_id: 'cal-new' }),
    makeEvent(4, '2026-01-09T12:00:00.000Z', { calibration_revision_id: 'cal-new' })
  ];
  return {
    terrarium_id: 'paludarium-north',
    label: 'canopy-temp',
    series_id: 'series-north-temp',
    series_status: 'active',
    calibration_revisions: [
      { revision_id: 'cal-old', payload_hash: HCAL1 },
      { revision_id: 'cal-new', payload_hash: HCAL2 }
    ],
    referenced_metadata_calibration_ids: ['cal-new'],
    generations: [{
      producer_id: 'prod-1',
      generation_id: 'gen-1',
      fence: 1,
      purpose: 'capture',
      state: 'active',
      events
    }],
    ...overrides
  };
}

function makeProofFromSeries(seriesList, overrides = {}) {
  const lineages = [];
  for (const s of seriesList) {
    const calMap = Object.fromEntries((s.calibration_revisions || []).map(c => [c.revision_id, c.payload_hash]));
    for (const g of s.generations || []) {
      const evs = g.events || [];
      if (!evs.length) continue;
      const evMap = new Map();
      for (const e of evs) {
        evMap.set(String(e.sequence), {
          payload_hash: e.payload_hash,
          observed_at_utc: e.observed_at_utc,
          event_type: e.event_type,
          calibration_revision_id: e.calibration_revision_id,
          config_revision_id: e.config_revision_id,
          gap_range_end: e.gap_range_end ?? null,
          gap_reason: e.gap_reason ?? null
        });
      }
      lineages.push({
        terrarium_id: s.terrarium_id,
        label: s.label,
        series_id: s.series_id ?? null,
        producer_id: g.producer_id,
        generation_id: g.generation_id,
        fence: g.fence,
        purpose: g.purpose,
        sequence_start: evs[0].sequence,
        sequence_end: evs[evs.length - 1].sequence,
        observed_from_utc: evs[0].observed_at_utc,
        observed_to_utc: evs[evs.length - 1].observed_at_utc,
        events_by_sequence: evMap,
        calibration_revisions: calMap
      });
    }
  }
  return {
    verified: true,
    proof_id: 'scheduled-backup:00000000-0000-4000-8000-000000000001',
    source_kind: 'scheduled_cycle',
    destination_id: 'dest-a',
    archive_sha256: H1,
    receipt_sha256: H2,
    dla_root: H3,
    source_fingerprint: H4,
    snapshot_time: '2026-01-09T23:00:00.000Z',
    verified_at: '2026-01-09T23:05:00.000Z',
    lineages,
    ...overrides
  };
}

describe('sensor retention preview policy & request validation', () => {
  test('exports stable constants and error helpers', () => {
    expect(SENSOR_PREVIEW_CONTRACT_VERSION).toBe(1);
    expect(MIN_PROTECTED_TAIL_HOURS).toBe(24);
    expect(MAX_PROTECTED_TAIL_HOURS).toBe(8760);
    expect(MIN_PROTECTED_TAIL_EVENTS).toBe(1);
    expect(MAX_PROTECTED_TAIL_EVENTS).toBe(100000);
    expect(SENSOR_PROTECTION_REASONS.FAIL_CLOSED_UNPROVEN).toBe('fail_closed_unproven');
    expect(sensorRetentionError('BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM', 400)).toMatchObject({
      message: SENSOR_RETENTION_ERROR_COPY.BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM,
      status: 400
    });
    expect(sensorRetentionError('UNKNOWN_CODE')).toMatchObject({
      message: SENSOR_RETENTION_ERROR_COPY.BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE,
      status: 503
    });
  });

  test.each([
    undefined, null, [], new Proxy({}, {}), {}, { extra: 1 },
    Object.defineProperty({}, 'keep_days', { get() { return 30; }, enumerable: true }),
    { keep_days: 30, older_than_iso: CUTOFF },
    { keep_days: 0 }, { keep_days: -5 }, { keep_days: 1.5 }, { keep_days: 36501 }, { keep_days: '30' },
    { older_than_iso: 123 }, { older_than_iso: '2025-11-01T00:00:00Z' },
    { older_than_iso: '2026-01-11T00:00:00.000Z' }, { older_than_iso: 'not-a-date' },
    { keep_days: 30, protected_tail_hours: 23 }, { keep_days: 30, protected_tail_hours: 8761 },
    { keep_days: 30, protected_tail_hours: 24.5 },
    { keep_days: 30, protected_tail_events: 0 }, { keep_days: 30, protected_tail_events: 100001 }
  ])('rejects invalid policy %#', policy => {
    expectError(() => validateSensorRetentionPolicy(policy, NOW_MS), 'BACKUP_SENSOR_RETENTION_INVALID_POLICY', 400);
  });

  test('rejects invalid clocks and negative cutoffs', () => {
    for (const clock of [-1, NaN, 1.5, 8640000000000001]) {
      expectError(() => validateSensorRetentionPolicy({ keep_days: 1 }, clock), 'BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', 503);
    }
    expectError(() => validateSensorRetentionPolicy({ keep_days: 1 }, 0), 'BACKUP_SENSOR_RETENTION_INVALID_POLICY', 400);
  });

  test('normalizes valid policy bounds and enforces mandatory floor', () => {
    const p1 = validateSensorRetentionPolicy({ keep_days: 30 }, NOW_MS);
    expect(Object.isFrozen(p1)).toBe(true);
    expect(p1).toMatchObject({
      keep_days: 30,
      older_than_iso: null,
      protected_tail_hours: 24,
      protected_tail_events: 1
    });
    const p2 = validateSensorRetentionPolicy({ older_than_iso: CUTOFF, protected_tail_hours: 72, protected_tail_events: 5 }, NOW_MS);
    expect(p2.resolved_cutoff_iso).toBe(CUTOFF);
    expect(p2.protected_tail_hours).toBe(72);
    expect(p2.protected_tail_events).toBe(5);
  });

  test.each([
    null, [], new Proxy({}, {}), { policy: { keep_days: 30 }, extra: true },
    { policy: { keep_days: 30 }, terrarium_ids: [] },
    { policy: { keep_days: 30 }, terrarium_ids: ['a', 'a'] },
    { policy: { keep_days: 30 }, terrarium_ids: ['bad/id'] },
    { policy: { keep_days: 30 }, destination_ids: [] },
    { policy: { keep_days: 30 }, destination_ids: ['d', 'd'] },
    { policy: { keep_days: 30 }, destination_ids: ['bad id'] },
    { policy: { keep_days: 30 }, pinned_series: 'not-array' },
    { policy: { keep_days: 30 }, pinned_series: new Proxy([], {}) },
    { policy: { keep_days: 30 }, pinned_series: [{ terrarium_id: 't1', label: 'temp', extra: 1 }] },
    { policy: { keep_days: 30 }, pinned_series: [{ terrarium_id: 'bad/id', label: 'temp' }] },
    { policy: { keep_days: 30 }, pinned_series: [{ terrarium_id: 't1', label: ' temp ' }] },
    { policy: { keep_days: 30 }, pinned_series: [{ terrarium_id: 't1', label: '' }] },
    { policy: { keep_days: 30 }, pinned_series: [{ terrarium_id: 't1', label: 'a\x00b' }] },
    { policy: { keep_days: 30 }, pinned_series: [{ terrarium_id: 't1', label: 'temp' }, { terrarium_id: 't1', label: 'temp' }] },
    { policy: { keep_days: 30 }, active_restore_anchors: ['bad/anchor'] },
    { policy: { keep_days: 30 }, active_restore_anchors: ['a', 'a'] }
  ])('rejects invalid request %#', input => {
    expectError(() => validateSensorPreviewRequest(input, NOW_MS), 'BACKUP_SENSOR_RETENTION_INVALID_INPUT', 400);
  });

  test('canonicalJson and digest stability', () => {
    expect(canonicalJson({ z: undefined, b: [undefined, 1], a: true })).toBe('{"a":true,"b":[null,1]}');
    expect(computeSensorPreviewDigest({ a: 1, b: 2 })).toBe(computeSensorPreviewDigest({ b: 2, a: 1 }));
    expect(computeSensorPreviewDigest({ a: 1 })).not.toBe(computeSensorPreviewDigest({ a: 2 }));
  });
});

describe('proof-bound sensor retention evaluation', () => {
  test('emits exact proof-bound candidate bounds and retains referenced calibrations', () => {
    const s = makeSeries();
    const proof = makeProofFromSeries([s]);
    const result = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s] },
      proofs: [proof],
      proofDestinations: [{ destination_id: 'dest-a', destination_label: 'NAS', status: 'ok', verified_proofs: 1, unverified_proofs: 0 }],
      restoreAnchorsInspected: true,
      nowMs: NOW_MS
    });

    expect(result).toMatchObject({
      contract_version: 1,
      category: 'sensor_authority',
      read_only: true,
      apply_supported: false,
      automatic_deletion_enabled: false,
      verification_mode: 'dla_cryptographic_proof',
      restore_anchors_inspected: true,
      status: 'ok',
      fail_closed_reason: null
    });
    expect(result.totals).toMatchObject({
      terrariums_inspected: 1,
      series_inspected: 1,
      series_fail_closed: 0,
      total_events: 4,
      protected_events: 2,
      candidate_events: 2,
      candidate_generations: 1,
      protected_calibration_revisions: 1,
      unreferenced_after_prune_calibration_revisions: 1
    });
    expect(result.series[0].candidates).toHaveLength(1);
    expect(result.series[0].candidates[0]).toMatchObject({
      terrarium_id: 'paludarium-north',
      label: 'canopy-temp',
      series_id: 'series-north-temp',
      producer_id: 'prod-1',
      generation_id: 'gen-1',
      fence: 1,
      sequence_start: 1,
      sequence_end: 2,
      row_count: 2,
      gap_marker_count: 0,
      observed_from_utc: '2025-01-01T00:00:00.000Z',
      observed_to_utc: '2025-02-01T00:00:00.000Z',
      reason: 'older_than_cutoff_and_proof_verified'
    });
    expect(result.series[0].candidates[0].events_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(result.series[0].calibration_revisions).toEqual({
      protected_ids: ['cal-new'],
      unreferenced_after_prune_ids: ['cal-old'],
      prune_eligible: false
    });
    expect(Object.isFrozen(result.series[0].candidates[0].proof_bindings)).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/resolved_cutoff_ms|protected_tail_cutoff_ms|events_by_sequence/);
  });

  test('protects calibration revisions referenced by retained rows even if also referenced by candidates', () => {
    const s = makeSeries({
      events: [
        makeEvent(1, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
        makeEvent(2, '2025-12-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
        makeEvent(3, '2026-01-09T12:00:00.000Z', { calibration_revision_id: 'cal-new' })
      ]
    });
    const result = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s] },
      proofs: [makeProofFromSeries([s])],
      nowMs: NOW_MS
    });
    expect(result.series[0].candidates[0]).toMatchObject({ sequence_start: 1, sequence_end: 1, row_count: 1 });
    expect(result.series[0].calibration_revisions).toEqual({
      protected_ids: ['cal-new', 'cal-old'],
      unreferenced_after_prune_ids: [],
      prune_eligible: false
    });
  });

  test('fails closed on missing, unverified, malformed, payload-mismatched, or lineage-mismatched proofs', () => {
    const s = makeSeries();

    // Missing proof
    const missing = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s] },
      proofs: [],
      nowMs: NOW_MS
    });
    expect(missing.status).toBe('fail_closed');
    expect(missing.totals.candidate_events).toBe(0);
    expect(missing.series[0].fail_closed_reason).toBe('fail_closed_unproven');
    expect(missing.series[0].protection_reasons).toEqual(expect.arrayContaining(['fail_closed_unproven', 'proof_unverified']));

    // Malformed / verified:false proof rejected into unverified_proofs
    const badProof = makeProofFromSeries([s], { verified: false });
    const badLineageProof = makeProofFromSeries([s], {
      lineages: [{ terrarium_id: 'paludarium-north', label: 'canopy-temp', producer_id: 'prod-1', generation_id: 'gen-1', fence: -1, purpose: 'capture' }]
    });
    const unverified = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s] },
      proofs: [badProof, badLineageProof],
      nowMs: NOW_MS
    });
    expect(unverified.status).toBe('fail_closed');
    expect(unverified.proof_inventory.verified_proofs_count).toBe(0);
    expect(unverified.proof_inventory.unverified_proofs_count).toBe(2);

    // Lineage mismatch: different fence
    const wrongFence = makeProofFromSeries([s]);
    wrongFence.lineages[0].fence = 2;
    const mismatch = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s] },
      proofs: [wrongFence],
      nowMs: NOW_MS
    });
    expect(mismatch.status).toBe('fail_closed');
    expect(mismatch.series[0].fail_closed_reason).toBe('proof_lineage_mismatch');
    expect(mismatch.series[0].protection_reasons).toContain('proof_lineage_mismatch');

    // Payload hash mismatch inside exact lineage
    const tamperedHash = makeProofFromSeries([s]);
    tamperedHash.lineages[0].events_by_sequence.get('1').payload_hash = H5;
    const hashFail = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s] },
      proofs: [tamperedHash],
      nowMs: NOW_MS
    });
    expect(hashFail.status).toBe('fail_closed');
    expect(hashFail.totals.candidate_events).toBe(0);
    // Sequence 2 is also fenced by contiguous_prefix_fence because sequence 1 was unproven!
    expect(hashFail.series[0].protection_reasons).toContain('contiguous_prefix_fence');

    // Partial proof covering seq 1 but NOT seq 2 must retract seq 1 so a fail_closed series emits ZERO candidates,
    // retains seq 1's calibration revision, and does not disturb an unaffected sibling series.
    const partialSeries = makeSeries({
      events: [
        makeEvent(1, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
        makeEvent(2, '2025-02-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
        makeEvent(3, '2026-01-09T12:00:00.000Z', { calibration_revision_id: 'cal-new' })
      ]
    });
    const healthySibling = makeSeries({
      terrarium_id: 'vivarium-west',
      label: 'floor-humidity',
      series_id: 'series-west-hum',
      events: [
        makeEvent(1, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
        makeEvent(2, '2026-01-09T12:00:00.000Z', { calibration_revision_id: 'cal-new' })
      ]
    });
    const partialProof = makeProofFromSeries([partialSeries, healthySibling]);
    partialProof.lineages[0].events_by_sequence.delete('2');
    const partialRetracted = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [partialSeries, healthySibling] },
      proofs: [partialProof],
      nowMs: NOW_MS
    });
    expect(partialRetracted.status).toBe('partial_fail_closed');
    const failedNorth = partialRetracted.series.find(x => x.terrarium_id === 'paludarium-north');
    expect(failedNorth).toMatchObject({
      status: 'fail_closed',
      fail_closed_reason: 'fail_closed_unproven',
      candidates: [],
      candidate_events_count: 0,
      protected_events_count: 3
    });
    expect(failedNorth.calibration_revisions).toEqual({
      protected_ids: ['cal-new', 'cal-old'],
      unreferenced_after_prune_ids: [],
      prune_eligible: false
    });
    const healthyWest = partialRetracted.series.find(x => x.terrarium_id === 'vivarium-west');
    expect(healthyWest).toMatchObject({ status: 'ok', candidate_events_count: 1 });
    expect(partialRetracted.totals.candidate_events).toBe(1);

    // Calibration hash mismatch in proof fails closed
    const badCalProof = makeProofFromSeries([s]);
    badCalProof.lineages[0].calibration_revisions['cal-old'] = H5;
    const calFail = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s] },
      proofs: [badCalProof],
      nowMs: NOW_MS
    });
    expect(calFail.status).toBe('fail_closed');
    expect(calFail.totals.candidate_events).toBe(0);
  });

  test('enforces mandatory protected tail window, active tail events, and latest reading per series', () => {
    const oldSeries = makeSeries({
      events: [
        makeEvent(1, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
        makeEvent(2, '2025-01-02T00:00:00.000Z', { calibration_revision_id: 'cal-old' })
      ]
    });
    // Even with cutoff = NOW_MS, latest reading (seq 2) and active tail are protected!
    const oldRes = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: '2026-01-10T00:00:00.000Z' } },
      authority: { status: 'ok', schema_version: 10, series: [oldSeries] },
      proofs: [makeProofFromSeries([oldSeries])],
      nowMs: NOW_MS
    });
    expect(oldRes.series[0].candidates[0]).toMatchObject({ sequence_start: 1, sequence_end: 1, row_count: 1 });
    expect(oldRes.series[0].protection_reasons).toEqual(expect.arrayContaining(['active_tail_protected', 'latest_series_reading']));

    // Event within last 24h is ALWAYS protected by protected_tail_window even if cutoff is 1 hour ago
    const recentSeries = makeSeries({
      events: [
        makeEvent(1, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
        makeEvent(2, '2026-01-09T10:00:00.000Z', { calibration_revision_id: 'cal-new' }),
        makeEvent(3, '2026-01-09T23:30:00.000Z', { calibration_revision_id: 'cal-new' })
      ]
    });
    const tailRes = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: '2026-01-09T23:00:00.000Z', protected_tail_hours: 24, protected_tail_events: 1 } },
      authority: { status: 'ok', schema_version: 10, series: [recentSeries] },
      proofs: [makeProofFromSeries([recentSeries])],
      nowMs: NOW_MS
    });
    expect(tailRes.series[0].candidates[0]).toMatchObject({ sequence_start: 1, sequence_end: 1, row_count: 1 });
    expect(tailRes.series[0].protection_reasons).toContain('protected_tail_window');
  });

  test('protects durable gap markers with matching proof, and fails closed on unresolved gap or transition windows', () => {
    // Valid resolved gap marker in older prefix covered by proof
    const withResolvedGap = makeSeries({
      events: [
        makeEvent(1, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
        makeEvent(2, '2025-01-02T00:00:00.000Z', {
          event_type: 'gap_marker', calibration_revision_id: 'cal-old', gap_range_end: 4, gap_reason: 'power_loss'
        }),
        makeEvent(5, '2025-01-03T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
        makeEvent(6, '2026-01-09T12:00:00.000Z', { calibration_revision_id: 'cal-new' })
      ]
    });
    const resolved = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [withResolvedGap] },
      proofs: [makeProofFromSeries([withResolvedGap])],
      nowMs: NOW_MS
    });
    expect(resolved.status).toBe('ok');
    expect(resolved.series[0].candidates[0]).toMatchObject({
      sequence_start: 1, sequence_end: 5, row_count: 3, gap_marker_count: 1
    });

    // Missing sequence 1 (unacknowledged tail starting at seq 2) fails closed as unresolved_gap_window
    const missingSeq1 = makeSeries({
      events: [
        makeEvent(2, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
        makeEvent(3, '2026-01-09T12:00:00.000Z', { calibration_revision_id: 'cal-new' })
      ]
    });
    const seq1Res = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [missingSeq1] },
      proofs: [makeProofFromSeries([missingSeq1])],
      nowMs: NOW_MS
    });
    expect(seq1Res.status).toBe('fail_closed');
    expect(seq1Res.series[0].fail_closed_reason).toBe('unresolved_gap_window');
    expect(seq1Res.totals.candidate_events).toBe(0);

    // Unrecorded sequence hole (seq 1 -> seq 3 without gap_marker) fails closed
    const withHole = makeSeries({
      events: [
        makeEvent(1, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
        makeEvent(3, '2026-01-09T12:00:00.000Z', { calibration_revision_id: 'cal-new' })
      ]
    });
    const holeRes = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [withHole] },
      proofs: [makeProofFromSeries([withHole])],
      nowMs: NOW_MS
    });
    expect(holeRes.status).toBe('fail_closed');
    expect(holeRes.series[0].fail_closed_reason).toBe('unresolved_gap_window');
    expect(holeRes.authority.unresolved_gaps_count).toBe(1);

    // Trailing gap_marker on active generation fails closed
    const trailingGap = makeSeries({
      events: [
        makeEvent(1, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
        makeEvent(2, '2026-01-09T12:00:00.000Z', {
          event_type: 'gap_marker', calibration_revision_id: 'cal-new', gap_range_end: 5, gap_reason: 'outage'
        })
      ]
    });
    expect(evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [trailingGap] },
      proofs: [makeProofFromSeries([trailingGap])],
      nowMs: NOW_MS
    }).series[0].fail_closed_reason).toBe('unresolved_gap_window');

    // Staged generation / unresolved transition fails closed
    const stagedSeries = makeSeries({ series_status: 'staged' });
    const stagedRes = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [stagedSeries] },
      proofs: [makeProofFromSeries([stagedSeries])],
      nowMs: NOW_MS
    });
    expect(stagedRes.series[0].fail_closed_reason).toBe('unresolved_transition_window');
    expect(stagedRes.authority.unresolved_transitions_count).toBe(1);
    expect(stagedRes.totals.candidate_events).toBe(0);
  });

  test('enforces global maintenance, migration, restore, pinned, legacy_import, and partial_fail_closed rules', () => {
    const s1 = makeSeries();
    const s2 = makeSeries({
      terrarium_id: 'vivarium-west',
      label: 'floor-humidity',
      series_id: 'series-west-hum',
      generations: [{
        producer_id: 'prod-2',
        generation_id: 'gen-legacy',
        fence: null,
        purpose: 'legacy_import',
        state: 'retired',
        events: [
          makeEvent(1, '2024-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old', migration_pinned: true }),
          makeEvent(2, '2024-01-02T00:00:00.000Z', { calibration_revision_id: 'cal-old' })
        ]
      }]
    });
    const proof = makeProofFromSeries([s1, s2]);

    // Maintenance lock active -> global fail_closed
    const maint = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, maintenance_lock_active: true, series: [s1] },
      proofs: [proof],
      nowMs: NOW_MS
    });
    expect(maint.status).toBe('fail_closed');
    expect(maint.fail_closed_reason).toBe('maintenance_lock_active');
    expect(maint.totals.candidate_events).toBe(0);

    // Incomplete migration -> global fail_closed
    const mig = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, migration_state: 'incomplete', series: [s1] },
      proofs: [proof],
      nowMs: NOW_MS
    });
    expect(mig.fail_closed_reason).toBe('migration_incomplete');
    expect(mig.totals.candidate_events).toBe(0);

    // Caller active restore anchor -> global fail_closed
    const restored = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF }, active_restore_anchors: ['restore-job-1'] },
      authority: { status: 'ok', schema_version: 10, series: [s1] },
      proofs: [proof],
      nowMs: NOW_MS
    });
    expect(restored.fail_closed_reason).toBe('active_restore_anchor');
    expect(restored.authority.active_restore_anchors_count).toBe(1);
    expect(restored.totals.candidate_events).toBe(0);

    // Pinned series protects cleanly without marking fail_closed
    const pinned = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF }, pinned_series: [{ terrarium_id: 'paludarium-north', label: 'canopy-temp' }] },
      authority: { status: 'ok', schema_version: 10, series: [s1] },
      proofs: [proof],
      nowMs: NOW_MS
    });
    expect(pinned.status).toBe('ok');
    expect(pinned.series[0].pinned).toBe(true);
    expect(pinned.series[0].protection_reasons).toContain('pinned_series');
    expect(pinned.totals.candidate_events).toBe(0);

    // Migration-pinned legacy_import protects seq 1 + contiguous_prefix_fence on seq 2
    const legacyRes = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s1, s2] },
      proofs: [proof],
      nowMs: NOW_MS
    });
    expect(legacyRes.status).toBe('ok');
    expect(legacyRes.series[1].protection_reasons).toEqual(expect.arrayContaining(['migration_lineage_pinned', 'latest_series_reading']));
    expect(legacyRes.series[1].candidate_events_count).toBe(0);

    // Partial fail closed when one series is ok and another is unregistered_terrarium
    const s3 = makeSeries({ terrarium_id: 'orphan-box', label: 'temp', unregistered_terrarium: true });
    const partial = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s1, s3] },
      proofs: [proof],
      nowMs: NOW_MS
    });
    expect(partial.status).toBe('partial_fail_closed');
    expect(partial.totals.series_fail_closed).toBe(1);
    expect(partial.totals.candidate_events).toBe(2);

    // Not configured & empty
    expect(evaluateSensorRetentionPreview({
      request: { policy: { keep_days: 30 } },
      authority: { status: 'not_configured', series: [] },
      nowMs: NOW_MS
    }).status).toBe('not_configured');
    expect(evaluateSensorRetentionPreview({
      request: { policy: { keep_days: 30 } },
      authority: { status: 'empty', series: [] },
      nowMs: NOW_MS
    }).status).toBe('empty');
  });

  test('digest is deterministic regardless of input order and sensitive to policy, proofs, and anchors', () => {
    const s1 = makeSeries({ terrarium_id: 'zeta-box', label: 'b' });
    const s2 = makeSeries({ terrarium_id: 'Alpha-box', label: 'a' });
    const p = makeProofFromSeries([s1, s2]);
    const a = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s1, s2] },
      proofs: [p],
      nowMs: NOW_MS
    });
    const b = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s2, s1] },
      proofs: [p],
      nowMs: NOW_MS
    });
    expect(a.preview_digest).toBe(b.preview_digest);
    expect(a.series.map(s => s.terrarium_id)).toEqual(['Alpha-box', 'zeta-box']);
    const c = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF, protected_tail_hours: 48 } },
      authority: { status: 'ok', schema_version: 10, series: [s1, s2] },
      proofs: [p],
      nowMs: NOW_MS
    });
    expect(a.preview_digest).not.toBe(c.preview_digest);
    const normalized = validateSensorPreviewRequest({ policy: { older_than_iso: CUTOFF } }, NOW_MS);
    expect(evaluateSensorRetentionPreview({
      request: normalized,
      authority: { status: 'ok', schema_version: 10, series: [s1, s2] },
      proofs: [p],
      nowMs: NOW_MS
    }).preview_digest).toBe(a.preview_digest);
  });

  test('defensive edge cases: bad event metadata, gap mismatches, global fail closed, proof inventory states', () => {
    const badMeta = makeSeries({ events: [makeEvent(1, 'invalid-date', { calibration_revision_id: 'cal-old' })] });
    expect(evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [badMeta] },
      nowMs: NOW_MS
    }).series[0].fail_closed_reason).toBe('proof_unverified');

    const badGap = makeSeries({ events: [makeEvent(1, '2025-01-01T00:00:00.000Z', {
      event_type: 'gap_marker', calibration_revision_id: 'cal-old', gap_range_end: 0, gap_reason: ''
    })] });
    expect(evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [badGap] },
      nowMs: NOW_MS
    }).series[0].fail_closed_reason).toBe('unresolved_gap_window');

    const strayGapField = makeSeries({ events: [makeEvent(1, '2025-01-01T00:00:00.000Z', {
      event_type: 'reading', calibration_revision_id: 'cal-old', gap_range_end: 2
    })] });
    expect(evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [strayGapField] },
      nowMs: NOW_MS
    }).series[0].fail_closed_reason).toBe('unresolved_gap_window');

    const authorityError = evaluateSensorRetentionPreview({
      request: { policy: { keep_days: 30 } },
      authority: { status: 'authority_db_unreadable', series: [] },
      proofDestinations: [{ destination_id: 'd1', status: 'destination_unavailable', fail_closed_reason: 'destination_unavailable' }],
      unverifiedProofs: [{ proof_id: 'p1', destination_id: 'd1', reason: 'archive_sha256_mismatch' }],
      nowMs: NOW_MS
    });
    expect(authorityError.status).toBe('fail_closed');
    expect(authorityError.fail_closed_reason).toBe('authority_db_unreadable');
    expect(authorityError.proof_inventory.status).toBe('fail_closed');

    // Partial unverified proof inventory when at least one valid proof also exists
    const s = makeSeries();
    const partialProof = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s] },
      proofs: [makeProofFromSeries([s])],
      unverifiedProofs: [{ proof_id: 'bad', destination_id: 'dest-b', leaf: 'bad.zip', reason: 'archive_sha256_mismatch' }],
      nowMs: NOW_MS
    });
    expect(partialProof.proof_inventory.status).toBe('partial_unverified');
    expect(partialProof.totals.candidate_events).toBe(2);

    // Rejects invalid direct request
    expectError(() => evaluateSensorRetentionPreview({ request: null, nowMs: NOW_MS }), 'BACKUP_SENSOR_RETENTION_INVALID_INPUT', 400);

    // Proof record and lineage validation failures (missing hashes, bad ISO, bad purpose, bad range, plain-object event lookup)
    const badProofs = [
      makeProofFromSeries([s], { archive_sha256: 'short' }),
      makeProofFromSeries([s], { lineages: [{ terrarium_id: 'paludarium-north', label: 'canopy-temp', series_id: 123, producer_id: 'p', generation_id: 'g', fence: 1, purpose: 'capture', sequence_start: 1, sequence_end: 1, observed_from_utc: '2025-01-01T00:00:00.000Z', observed_to_utc: '2025-01-01T00:00:00.000Z', events_by_sequence: {} }] }),
      makeProofFromSeries([s], { lineages: [{ terrarium_id: 'paludarium-north', label: 'canopy-temp', series_id: null, producer_id: 'p', generation_id: 'g', fence: 1, purpose: 'unknown', sequence_start: 1, sequence_end: 1, observed_from_utc: '2025-01-01T00:00:00.000Z', observed_to_utc: '2025-01-01T00:00:00.000Z', events_by_sequence: {} }] }),
      makeProofFromSeries([s], { lineages: [{ terrarium_id: 'paludarium-north', label: 'canopy-temp', series_id: null, producer_id: 'p', generation_id: 'g', fence: 1, purpose: 'capture', sequence_start: 3, sequence_end: 1, observed_from_utc: '2025-01-01T00:00:00.000Z', observed_to_utc: '2025-01-01T00:00:00.000Z', events_by_sequence: {} }] }),
      makeProofFromSeries([s], { lineages: [{ terrarium_id: 'paludarium-north', label: 'canopy-temp', series_id: null, producer_id: 'p', generation_id: 'g', fence: 1, purpose: 'capture', sequence_start: 1, sequence_end: 2, observed_from_utc: '2025-02-01T00:00:00.000Z', observed_to_utc: '2025-01-01T00:00:00.000Z', events_by_sequence: {} }] }),
      makeProofFromSeries([s], { lineages: [{ terrarium_id: 'paludarium-north', label: 'canopy-temp', series_id: null, producer_id: 'p', generation_id: 'g', fence: 1, purpose: 'capture', sequence_start: 1, sequence_end: 2, observed_from_utc: '2025-01-01T00:00:00.000Z', observed_to_utc: '2025-02-01T00:00:00.000Z', events_by_sequence: null }] }),
      makeProofFromSeries([s], { lineages: [null] })
    ];
    const rejectedRes = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s] },
      proofs: badProofs,
      unverifiedProofs: [{}],
      nowMs: NOW_MS
    });
    expect(rejectedRes.proof_inventory.verified_proofs_count).toBe(0);
    expect(rejectedRes.proof_inventory.unverified_proofs_count).toBe(badProofs.length + 1);

    // Plain-object events_by_sequence and missing event in range fail cleanly
    const objProof = makeProofFromSeries([s]);
    objProof.lineages[0].events_by_sequence = Object.fromEntries(objProof.lineages[0].events_by_sequence);
    delete objProof.lineages[0].events_by_sequence['1'];
    const partialObjRes = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s] },
      proofs: [objProof],
      nowMs: NOW_MS
    });
    expect(partialObjRes.totals.candidate_events).toBe(0);

    // Series-level explicit fail_closed_reason, unresolved_gap, latest-reading tie-breaking, and empty series
    const tiedSeries = makeSeries({
      generations: [
        { producer_id: 'p1', generation_id: 'g1', fence: 1, purpose: 'capture', state: 'retired',
          events: [makeEvent(1, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' })] },
        { producer_id: 'p2', generation_id: 'g1', fence: 1, purpose: 'capture', state: 'retired',
          events: [makeEvent(1, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' })] },
        { producer_id: 'p2', generation_id: 'g2', fence: 2, purpose: 'capture', state: 'active',
          events: [
            makeEvent(1, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' }),
            makeEvent(2, '2025-01-01T00:00:00.000Z', { calibration_revision_id: 'cal-old' })
          ] }
      ]
    });
    const customFail = makeSeries({ terrarium_id: 'b', label: 'l', fail_closed_reason: 'custom_fence' });
    const seriesGap = makeSeries({ terrarium_id: 'c', label: 'l', unresolved_gap: true });
    const emptyEvents = makeSeries({ terrarium_id: 'd', label: 'l', generations: [] });
    const multi = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [tiedSeries, customFail, seriesGap, emptyEvents] },
      proofs: [makeProofFromSeries([tiedSeries])],
      nowMs: NOW_MS
    });
    expect(multi.series.find(x => x.terrarium_id === 'paludarium-north').latest_reading).toMatchObject({
      producer_id: 'p2', generation_id: 'g2', sequence: 2
    });
    expect(multi.series.find(x => x.terrarium_id === 'b').fail_closed_reason).toBe('custom_fence');
    expect(multi.series.find(x => x.terrarium_id === 'c').fail_closed_reason).toBe('unresolved_gap_window');
    expect(multi.series.find(x => x.terrarium_id === 'd').status).toBe('empty');

    // Default authority and nowMs when omitted
    const defaultsRes = evaluateSensorRetentionPreview({ request: { policy: { keep_days: 30 } } });
    expect(defaultsRes.status).toBe('empty');

    // Out-of-bounds sequence / timestamp in proof coverage fails closed
    const narrowedProof = makeProofFromSeries([s]);
    narrowedProof.lineages[0].sequence_start = 2;
    expect(evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s] },
      proofs: [narrowedProof],
      nowMs: NOW_MS
    }).totals.candidate_events).toBe(0);

    const narrowedTimeProof = makeProofFromSeries([s]);
    narrowedTimeProof.lineages[0].observed_from_utc = '2025-01-15T00:00:00.000Z';
    expect(evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [s] },
      proofs: [narrowedTimeProof],
      nowMs: NOW_MS
    }).totals.candidate_events).toBe(0);

    // Gap marker mismatch in proof fails closed
    const withGap = makeSeries({
      events: [
        makeEvent(1, '2025-01-01T00:00:00.000Z', { event_type: 'gap_marker', calibration_revision_id: 'cal-old', gap_range_end: 2, gap_reason: 'loss' }),
        makeEvent(3, '2026-01-09T12:00:00.000Z', { calibration_revision_id: 'cal-new' })
      ]
    });
    const wrongGapProof = makeProofFromSeries([withGap]);
    wrongGapProof.lineages[0].events_by_sequence.get('1').gap_reason = 'different';
    expect(evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: { status: 'ok', schema_version: 10, series: [withGap] },
      proofs: [wrongGapProof],
      nowMs: NOW_MS
    }).totals.candidate_events).toBe(0);
  });
});
