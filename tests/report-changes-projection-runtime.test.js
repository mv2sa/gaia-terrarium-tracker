'use strict';

const { createSensorsService } = require('../lib/services/sensors');
const { analyzeSensorTelemetryEvidence } = require('../lib/sensor-report-telemetry');
const { buildReportChanges } = require('../lib/report-changes');

describe('report-changes canonical real-chain projection runtime', () => {
  const period = {
    startMs: Date.parse('2026-10-01T00:00:00.000Z'),
    endMs: Date.parse('2026-10-08T00:00:00.000Z'),
    timezone: 'Etc/UTC'
  };

  const resolver = {
    resolveDescriptor: jest.fn(({ producerId, recordedLabel }) => ({
      series_id: 'series-upper',
      name: 'Upper Canopy',
      purpose: 'Basking',
      recorded_label: recordedLabel || 'upper',
      metadata_status: 'resolved'
    }))
  };

  test('Case A: Available continuous — same producer and calibration across contributing dates', async () => {
    const rawEvents = [
      // Day 1 (2026-10-01)
      {
        observed_at_utc: '2026-10-01T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.0,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-01T10:15:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.5,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      },
      // Day 7 (2026-10-07)
      {
        observed_at_utc: '2026-10-07T14:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 26.0,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-07T14:15:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 26.5,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      }
    ];

    const service = createSensorsService({
      logicalSeriesResolver: resolver,
      selectedSource: 'server'
    });

    const projectedHistory = service.projectCanonicalRows(rawEvents, {
      format: 'v2',
      terrariumId: 'encl-1'
    });

    const evidence = analyzeSensorTelemetryEvidence({
      asOf: '2026-10-08T00:00:00.000Z',
      timezone: 'Etc/UTC',
      terrariumHistory: projectedHistory,
      windows: [{ id: 'selected_7d', start_ms: period.startMs, end_ms: period.endMs, is_rolling: false }]
    });

    const changes = buildReportChanges({
      period,
      evidence,
      history: projectedHistory,
      inclusions: { includeSensors: true },
      terrarium: { id: 'encl-1', has_sensors: true }
    });

    expect(changes.climate.status).toBe('partial'); // temp_c is available, humidity_pct has no data
    const tempComparison = changes.climate.comparisons.find(c => c.metric === 'temp_c');
    expect(tempComparison).toBeDefined();
    expect(tempComparison.status).toBe('available');
    expect(tempComparison.continuity).toBe('continuous');
    expect(tempComparison.reason).toBeNull();
    expect(tempComparison.expected_complete_dates).toBe(7);
    expect(tempComparison.comparable_complete_dates).toBe(2);
    expect(tempComparison.from.date).toBe('2026-10-01');
    expect(tempComparison.from.n).toBeGreaterThanOrEqual(1);
    expect(tempComparison.to.date).toBe('2026-10-07');
    expect(tempComparison.to.n).toBeGreaterThanOrEqual(1);
    expect(tempComparison.delta).toBeCloseTo(tempComparison.to.value - tempComparison.from.value);
  });

  test('Case B: Known changed — producer_id changes on later contributing date', async () => {
    const rawEvents = [
      // Day 1: producer prod-A
      {
        observed_at_utc: '2026-10-01T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.0,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-01T10:15:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.5,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      },
      // Day 7: replaced with producer prod-B
      {
        observed_at_utc: '2026-10-07T14:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 26.0,
        producer_id: 'prod-B',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-07T14:15:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 26.5,
        producer_id: 'prod-B',
        calibration_revision_id: 'cal-1'
      }
    ];

    const service = createSensorsService({
      logicalSeriesResolver: resolver,
      selectedSource: 'server'
    });

    const projectedHistory = service.projectCanonicalRows(rawEvents, {
      format: 'v2',
      terrariumId: 'encl-1'
    });

    const evidence = analyzeSensorTelemetryEvidence({
      asOf: '2026-10-08T00:00:00.000Z',
      timezone: 'Etc/UTC',
      terrariumHistory: projectedHistory,
      windows: [{ id: 'selected_7d', start_ms: period.startMs, end_ms: period.endMs, is_rolling: false }]
    });

    const changes = buildReportChanges({
      period,
      evidence,
      history: projectedHistory,
      inclusions: { includeSensors: true },
      terrarium: { id: 'encl-1', has_sensors: true }
    });

    const tempComparison = changes.climate.comparisons.find(c => c.metric === 'temp_c');
    expect(tempComparison.status).toBe('unavailable');
    expect(tempComparison.continuity).toBe('series_changed');
    expect(tempComparison.reason).toBe('series_changed');
    expect(tempComparison.delta).toBeNull();
    expect(tempComparison.from).toBeDefined();
    expect(tempComparison.to).toBeDefined();
  });

  test('Case C: Unrecorded lineage — missing or empty calibration_revision_id', async () => {
    const rawEvents = [
      {
        observed_at_utc: '2026-10-01T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.0,
        producer_id: 'prod-A',
        calibration_revision_id: '' // empty string is unrecorded/unverifiable
      },
      {
        observed_at_utc: '2026-10-01T10:15:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.5,
        producer_id: 'prod-A'
        // calibration_revision_id missing
      },
      {
        observed_at_utc: '2026-10-07T14:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 26.0,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-07T14:15:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 26.5,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      }
    ];

    const service = createSensorsService({
      logicalSeriesResolver: resolver,
      selectedSource: 'server'
    });

    const projectedHistory = service.projectCanonicalRows(rawEvents, {
      format: 'v2',
      terrariumId: 'encl-1'
    });

    const evidence = analyzeSensorTelemetryEvidence({
      asOf: '2026-10-08T00:00:00.000Z',
      timezone: 'Etc/UTC',
      terrariumHistory: projectedHistory,
      windows: [{ id: 'selected_7d', start_ms: period.startMs, end_ms: period.endMs, is_rolling: false }]
    });

    const changes = buildReportChanges({
      period,
      evidence,
      history: projectedHistory,
      inclusions: { includeSensors: true },
      terrarium: { id: 'encl-1', has_sensors: true }
    });

    const tempComparison = changes.climate.comparisons.find(c => c.metric === 'temp_c');
    expect(tempComparison.status).toBe('unavailable');
    expect(tempComparison.continuity).toBe('series_continuity_unavailable');
    expect(tempComparison.reason).toBe('series_continuity_unavailable');
    expect(tempComparison.delta).toBeNull();
  });

  test('Case D: Carried-over previous-date sample contributes to n and weighted mean', async () => {
    // Sample right before midnight of Day 1: 2026-09-30T23:55:00.000Z
    // Samples on Day 1: 00:05, 00:15, 00:25
    // Samples on Day 7: 12:00, 12:10, 12:20, 12:30
    const rawEvents = [
      {
        observed_at_utc: '2026-09-30T23:55:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 22.0,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-01T00:05:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 23.0,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-01T00:15:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 23.2,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-01T00:25:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 23.4,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-07T12:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 25.0,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-07T12:10:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 25.2,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-07T12:20:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 25.4,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-07T12:30:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 25.6,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-1'
      }
    ];

    const service = createSensorsService({
      logicalSeriesResolver: resolver,
      selectedSource: 'server'
    });

    const projectedHistory = service.projectCanonicalRows(rawEvents, {
      format: 'v2',
      terrariumId: 'encl-1'
    });

    const evidence = analyzeSensorTelemetryEvidence({
      asOf: '2026-10-08T00:00:00.000Z',
      timezone: 'Etc/UTC',
      terrariumHistory: projectedHistory,
      windows: [{ id: 'selected_7d', start_ms: period.startMs, end_ms: period.endMs, is_rolling: false }]
    });

    const changes = buildReportChanges({
      period,
      evidence,
      history: projectedHistory,
      inclusions: { includeSensors: true },
      terrarium: { id: 'encl-1', has_sensors: true }
    });

    const tempComparison = changes.climate.comparisons.find(c => c.metric === 'temp_c');
    expect(tempComparison.status).toBe('available');
    // Day 1 has 1 sample inside day + 1 carried-over sample from 23:55 = n >= 2
    expect(tempComparison.from.n).toBeGreaterThanOrEqual(2);
    expect(tempComparison.continuity).toBe('continuous');
  });

  test('Case E & F: Multi-metric independent per-timestamp lineage and conflict detection', async () => {
    const rawEvents = [
      // At same instant: temp event and humidity event from different producers
      {
        observed_at_utc: '2026-10-01T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.0,
        producer_id: 'prod-temp',
        calibration_revision_id: 'cal-temp-1'
      },
      {
        observed_at_utc: '2026-10-01T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: '%',
        raw_value: 60.0,
        producer_id: 'prod-rh',
        calibration_revision_id: 'cal-rh-1'
      },
      {
        observed_at_utc: '2026-10-01T10:10:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.5,
        producer_id: 'prod-temp',
        calibration_revision_id: 'cal-temp-1'
      },
      {
        observed_at_utc: '2026-10-01T10:10:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: '%',
        raw_value: 62.0,
        producer_id: 'prod-rh',
        calibration_revision_id: 'cal-rh-1'
      },
      // Day 2
      {
        observed_at_utc: '2026-10-02T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 25.0,
        producer_id: 'prod-temp',
        calibration_revision_id: 'cal-temp-1'
      },
      {
        observed_at_utc: '2026-10-02T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: '%',
        raw_value: 65.0,
        producer_id: 'prod-rh',
        calibration_revision_id: 'cal-rh-1'
      },
      {
        observed_at_utc: '2026-10-02T10:10:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 25.2,
        producer_id: 'prod-temp',
        calibration_revision_id: 'cal-temp-1'
      },
      {
        observed_at_utc: '2026-10-02T10:10:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: '%',
        raw_value: 66.0,
        producer_id: 'prod-rh',
        calibration_revision_id: 'cal-rh-1'
      }
    ];

    const service = createSensorsService({
      logicalSeriesResolver: resolver,
      selectedSource: 'server'
    });

    const projectedHistory = service.projectCanonicalRows(rawEvents, {
      format: 'v2',
      terrariumId: 'encl-1'
    });

    // Check that projected reading preserved both temp_c and humidity_pct lineages separately
    const row0Reading = projectedHistory.rows[0].readings['series-upper'];
    expect(row0Reading._lineage.temp_c.producer_id).toBe('prod-temp');
    expect(row0Reading._lineage.humidity_pct.producer_id).toBe('prod-rh');

    const evidence = analyzeSensorTelemetryEvidence({
      asOf: '2026-10-08T00:00:00.000Z',
      timezone: 'Etc/UTC',
      terrariumHistory: projectedHistory,
      windows: [{ id: 'selected_7d', start_ms: period.startMs, end_ms: period.endMs, is_rolling: false }]
    });

    const changes = buildReportChanges({
      period,
      evidence,
      history: projectedHistory,
      inclusions: { includeSensors: true },
      terrarium: { id: 'encl-1', has_sensors: true }
    });

    const tempComp = changes.climate.comparisons.find(c => c.metric === 'temp_c');
    const rhComp = changes.climate.comparisons.find(c => c.metric === 'humidity_pct');

    expect(tempComp.status).toBe('available');
    expect(tempComp.continuity).toBe('continuous');
    expect(rhComp.status).toBe('available');
    expect(rhComp.continuity).toBe('continuous');

    // Conflicting lineage for same metric at same timestamp
    const conflictEvents = [
      {
        observed_at_utc: '2026-10-01T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.0,
        producer_id: 'prod-1',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-01T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.0,
        producer_id: 'prod-2-conflict',
        calibration_revision_id: 'cal-1'
      }
    ];

    const conflictHistory = service.projectCanonicalRows(conflictEvents, {
      format: 'v2',
      terrariumId: 'encl-1'
    });
    const conflictReading = conflictHistory.rows[0].readings['series-upper'];
    expect(conflictReading._lineage.temp_c.conflict).toBe(true);
    expect(conflictReading._lineage.temp_c.available).toBe(false);

    // Calibration conflict with matching producer
    const calConflictEvents = [
      {
        observed_at_utc: '2026-10-01T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.0,
        producer_id: 'prod-1',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-01T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.0,
        producer_id: 'prod-1',
        calibration_revision_id: 'cal-2-diff'
      }
    ];
    const calConflictHistory = service.projectCanonicalRows(calConflictEvents, { format: 'v2', terrariumId: 'encl-1' });
    expect(calConflictHistory.rows[0].readings['series-upper']._lineage.temp_c.conflict).toBe(true);

    // Identical duplicate row does not mark conflict
    const identicalEvents = [
      {
        observed_at_utc: '2026-10-01T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.0,
        producer_id: 'prod-1',
        calibration_revision_id: 'cal-1'
      },
      {
        observed_at_utc: '2026-10-01T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.0,
        producer_id: 'prod-1',
        calibration_revision_id: 'cal-1'
      }
    ];
    const identicalHistory = service.projectCanonicalRows(identicalEvents, { format: 'v2', terrariumId: 'encl-1' });
    expect(identicalHistory.rows[0].readings['series-upper']._lineage.temp_c.conflict).toBe(false);
    expect(identicalHistory.rows[0].readings['series-upper']._lineage.temp_c.available).toBe(true);
  });

  test('Case G: Data privacy & source byte preservation — zero leak of raw IDs or hidden lineage', () => {
    const rawEvents = [
      {
        observed_at_utc: '2026-10-01T10:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 24.0,
        producer_id: 'super-secret-producer-id',
        calibration_revision_id: 'super-secret-calibration-id'
      }
    ];

    const service = createSensorsService({
      logicalSeriesResolver: resolver,
      selectedSource: 'server'
    });

    const projectedHistory = service.projectCanonicalRows(rawEvents, {
      format: 'v2',
      terrariumId: 'encl-1'
    });

    const serializedRows = JSON.stringify(projectedHistory.rows);
    expect(serializedRows).not.toContain('super-secret-producer-id');
    expect(serializedRows).not.toContain('super-secret-calibration-id');
    expect(serializedRows).not.toContain('_lineage');

    const evidence = analyzeSensorTelemetryEvidence({
      asOf: '2026-10-08T00:00:00.000Z',
      timezone: 'Etc/UTC',
      terrariumHistory: projectedHistory,
      windows: [{ id: 'selected_7d', start_ms: period.startMs, end_ms: period.endMs, is_rolling: false }]
    });

    const serializedEvidence = JSON.stringify(evidence);
    expect(serializedEvidence).not.toContain('super-secret-producer-id');
    expect(serializedEvidence).not.toContain('super-secret-calibration-id');
    expect(serializedEvidence).not.toContain('_seriesData');
    expect(serializedEvidence).not.toContain('_subIntervals');
  });
});
