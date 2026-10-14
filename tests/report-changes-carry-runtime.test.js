'use strict';

const { createSensorsService } = require('../lib/services/sensors');
const { analyzeSensorTelemetryEvidence } = require('../lib/sensor-report-telemetry');
const { buildReportChanges } = require('../lib/report-changes');

describe('report-changes canonical carry predecessor and lineage mutations (Cases D1-D4)', () => {
  const resolver = {
    resolveDescriptor: ({ producerId, recordedLabel }) => ({
      series_id: 'series-upper',
      name: 'Upper Canopy',
      purpose: 'Basking',
      recorded_label: recordedLabel || 'upper',
      metadata_status: 'resolved'
    })
  };

  const period = {
    startMs: Date.parse('2026-10-01T00:00:00.000Z'),
    endMs: Date.parse('2026-10-08T00:00:00.000Z'),
    timezone: 'Etc/UTC'
  };

  test('Case D1: Actual producer changed ONLY in predecessor marks continuity as series_changed', async () => {
    const rawEvents = [
      {
        observed_at_utc: '2026-09-30T23:55:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 22.0,
        producer_id: 'prod-B-different',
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
    expect(tempComparison.status).toBe('unavailable');
    expect(tempComparison.continuity).toBe('series_changed');
    expect(tempComparison.reason).toBe('series_changed');
    expect(tempComparison.delta).toBeNull();
  });

  test('Case D2: Actual calibration changed ONLY in predecessor marks continuity as series_changed', async () => {
    const rawEvents = [
      {
        observed_at_utc: '2026-09-30T23:55:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 22.0,
        producer_id: 'prod-A',
        calibration_revision_id: 'cal-2-diff'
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
    expect(tempComparison.status).toBe('unavailable');
    expect(tempComparison.continuity).toBe('series_changed');
    expect(tempComparison.reason).toBe('series_changed');
    expect(tempComparison.delta).toBeNull();
  });

  test('Case D3: Missing calibration ID ONLY in predecessor marks continuity as continuity_unavailable', async () => {
    const rawEvents = [
      {
        observed_at_utc: '2026-09-30T23:55:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 22.0,
        producer_id: 'prod-A',
        calibration_revision_id: null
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
    expect(tempComparison.status).toBe('unavailable');
    expect(tempComparison.continuity).toBe('series_continuity_unavailable');
    expect(tempComparison.reason).toBe('series_continuity_unavailable');
    expect(tempComparison.delta).toBeNull();
  });

  test('Case D4: Unrelated earlier bad reading before predecessor does not poison comparison', async () => {
    const rawEvents = [
      {
        observed_at_utc: '2026-09-30T22:00:00.000Z',
        event_type: 'reading',
        label: 'upper',
        raw_unit: 'C',
        raw_value: 19.0,
        producer_id: 'prod-BAD',
        calibration_revision_id: null
      },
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
    expect(tempComparison.from.n).toBe(3);
    expect(tempComparison.continuity).toBe('continuous');
  });
});
