'use strict';

const path = require('path');
const { createSensorsService } = require('../lib/services/sensors');
const { legacySeriesId } = require('../lib/sensor-series-adapters');
const { createTrendWindowResolver } = require('../lib/trend-window');

const AS_OF = '2026-08-25T12:00:00.000Z';
const READING_AT = '2026-08-24T13:00:00.000Z';
const HUMIDITY_READING_AT = '2026-08-24T13:15:00.000Z';
const REFERENCE_ID = 'reference';

function canonicalRows(label = 'Upper', producerId = 'producer-upper') {
  return [
    {
      rowid: 1,
      producer_id: producerId,
      event_type: 'reading',
      observed_at_utc: READING_AT,
      label,
      calibrated_value: 25,
      calibrated_unit: 'C'
    },
    {
      rowid: 2,
      producer_id: producerId,
      event_type: 'reading',
      observed_at_utc: HUMIDITY_READING_AT,
      label,
      calibrated_value: 60,
      calibrated_unit: '%'
    }
  ];
}

function harness({ schema, selectedSource = 'server', terrariumId = 'primary', rows = canonicalRows(), logicalSeriesResolver } = {}) {
  const canonicalPageReader = jest.fn(async ({ terrariumId: requestedId }) => ({
    rows: requestedId === terrariumId ? rows : [],
    nextCursor: null
  }));
  const piClient = {
    getJson: jest.fn(() => { throw new Error('Pi history must not be read'); }),
    postJson: jest.fn(() => { throw new Error('Pi history must not be read'); })
  };
  const writeSensorLogAtomic = jest.fn(() => { throw new Error('Trend reads must not persist'); });
  const fs = {
    existsSync: jest.fn(() => { throw new Error('Server authority trends must not read cache'); }),
    readdirSync: jest.fn(() => { throw new Error('Server authority trends must not read cache'); }),
    readFileSync: jest.fn(() => { throw new Error('Server authority trends must not read cache'); }),
    writeFileSync: jest.fn(() => { throw new Error('Trend reads must not persist'); })
  };
  const deps = {
    fs,
    path,
    notesDir: '/test/notes',
    terrariumIdPattern: /^[a-z0-9_-]+$/,
    selectedSource,
    canonicalPageReader,
    piClient,
    writeSensorLogAtomic,
    getSensorTerrariumParam: terrarium => terrarium.id,
    trendWindowResolver: createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => Date.parse(AS_OF) })
  };
  if (schema !== undefined) deps.sensorAuthorityRuntimeSchema = schema;
  if (logicalSeriesResolver !== undefined) deps.logicalSeriesResolver = logicalSeriesResolver;

  return {
    service: createSensorsService(deps),
    canonicalPageReader,
    piClient,
    writeSensorLogAtomic,
    fs,
    terrariumId,
    rows
  };
}

function compile(h) {
  return h.service.compileSensorTrendWindow({
    query: { range: '1d', date: '2026-08-24', as_of: AS_OF },
    tPaths: { terrarium: { id: h.terrariumId, has_sensors: true } },
    referenceZoneId: REFERENCE_ID,
    isReferenceZone: () => false
  });
}

describe('sensor authority v8 trend compatibility', () => {
  test('explicit v8 projects canonical authority labels to deterministic legacy V2 series without fallback or mutation', async () => {
    const h = harness({ schema: 'v8' });
    const originalRows = JSON.parse(JSON.stringify(h.rows));
    const originalSource = h.service.historySource;

    const payload = await compile(h);

    const expectedSeriesId = legacySeriesId('primary', 'Upper');
    expect(payload.contract_version).toBe('sensor-telemetry-v2');
    expect(payload.buckets.length).toBeGreaterThan(0);
    expect(payload.probe_series).toEqual([{
      series_id: expectedSeriesId,
      name: 'Upper',
      purpose: null,
      recorded_label: 'Upper',
      metadata_status: 'legacy_unresolved'
    }]);
    expect(payload.metadata.source_policy).toBe('server_sensor_authority');
    expect(payload.window).toMatchObject({
      range: '1d',
      start_at: '2026-08-24T00:00:00.000Z',
      end_at: '2026-08-25T00:00:00.000Z',
      timezone: 'Etc/UTC'
    });
    expect(h.canonicalPageReader).toHaveBeenCalledWith({
      terrariumId: 'primary',
      from: '2026-08-24T00:00:00.000Z',
      to: '2026-08-25T00:00:00.000Z',
      limit: 1000,
      cursor: null
    });
    expect(h.canonicalPageReader).toHaveBeenCalledWith(expect.objectContaining({ terrariumId: REFERENCE_ID }));
    expect(h.piClient.getJson).not.toHaveBeenCalled();
    expect(h.piClient.postJson).not.toHaveBeenCalled();
    expect(h.writeSensorLogAtomic).not.toHaveBeenCalled();
    expect(Object.values(h.fs).every(mock => mock.mock.calls.length === 0)).toBe(true);
    expect(h.rows).toEqual(originalRows);
    expect(h.service.historySource).toBe(originalSource);
  });

  test('explicit v8 does not enable the server-authority compatibility exception for a Pi-selected service', () => {
    const h = harness({ schema: 'v8', selectedSource: 'pi' });

    expect(() => h.service.projectCanonicalRows(h.rows, {
      format: 'v2',
      terrariumId: h.terrariumId
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' }));
    expect(h.service.historySource).toBe('pi');
    expect(h.canonicalPageReader).not.toHaveBeenCalled();
    expect(h.piClient.getJson).not.toHaveBeenCalled();
  });

  test('v8 keys legacy identity by recorded label when one producer reports multiple labels', async () => {
    const h = harness({
      schema: 'v8',
      rows: [
        ...canonicalRows('Upper', 'producer-shared'),
        ...canonicalRows('Lower', 'producer-shared').map((row, index) => ({
          ...row,
          rowid: index + 3,
          calibrated_value: row.calibrated_unit === 'C' ? 21 : 72
        }))
      ].sort((left, right) => left.observed_at_utc.localeCompare(right.observed_at_utc))
    });

    const payload = await compile(h);
    const descriptors = Object.fromEntries(payload.probe_series.map(desc => [desc.recorded_label, desc]));

    expect(payload.probe_series).toHaveLength(2);
    expect(descriptors.Upper.series_id).toBe(legacySeriesId('primary', 'Upper'));
    expect(descriptors.Lower.series_id).toBe(legacySeriesId('primary', 'Lower'));
    expect(descriptors.Upper.series_id).not.toBe(descriptors.Lower.series_id);
    expect(payload.buckets.some(bucket => (
      bucket.probes?.[descriptors.Upper.series_id] && bucket.probes?.[descriptors.Lower.series_id]
    ))).toBe(true);
  });

  test('v8 converges different producers with the same terrarium and label on one legacy series', async () => {
    const h = harness({
      schema: 'v8',
      rows: [
        ...canonicalRows('Upper', 'producer-temperature').slice(0, 1),
        {
          ...canonicalRows('Upper', 'producer-humidity')[1],
          rowid: 2
        }
      ]
    });

    const payload = await compile(h);
    const expectedSeriesId = legacySeriesId('primary', 'Upper');

    expect(payload.probe_series).toEqual([expect.objectContaining({
      series_id: expectedSeriesId,
      recorded_label: 'Upper',
      metadata_status: 'legacy_unresolved'
    })]);
    expect(payload.buckets.some(bucket => (
      bucket.probes?.[expectedSeriesId]?.temp_c === 25 &&
      bucket.probes?.[expectedSeriesId]?.humidity_pct === 60
    ))).toBe(true);
  });

  test('v8 fallback identity is keyed by terrarium and recorded label', async () => {
    const first = harness({ schema: 'v8', terrariumId: 'terrarium-a' });
    const second = harness({ schema: 'v8', terrariumId: 'terrarium-b' });

    const [firstPayload, secondPayload] = await Promise.all([compile(first), compile(second)]);
    const firstId = firstPayload.probe_series[0].series_id;
    const secondId = secondPayload.probe_series[0].series_id;

    expect(firstId).toBe(legacySeriesId('terrarium-a', 'Upper'));
    expect(secondId).toBe(legacySeriesId('terrarium-b', 'Upper'));
    expect(firstId).not.toBe(secondId);
  });

  test('v9 stays fail-closed without a resolver and uses resolved identity when one is supplied', async () => {
    const strict = harness({ schema: 'v9' });
    await expect(compile(strict)).rejects.toMatchObject({
      code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED',
      status: 503
    });

    const logicalSeriesResolver = {
      resolveDescriptor: jest.fn(() => ({
        series_id: 'series-resolved-upper',
        name: 'Upper Canopy',
        purpose: 'Basking telemetry',
        recorded_label: 'Upper',
        metadata_status: 'resolved'
      }))
    };
    const resolved = harness({ schema: 'v9', logicalSeriesResolver });
    const payload = await compile(resolved);

    expect(logicalSeriesResolver.resolveDescriptor).toHaveBeenCalledWith({
      terrariumId: 'primary',
      recordedLabel: 'Upper',
      producerId: 'producer-upper'
    });
    expect(payload.probe_series).toEqual([{
      series_id: 'series-resolved-upper',
      name: 'Upper Canopy',
      purpose: 'Basking telemetry',
      recorded_label: 'Upper',
      metadata_status: 'resolved'
    }]);
    expect(payload.buckets.some(bucket => bucket.probes?.['series-resolved-upper'])).toBe(true);
  });

  test('omitting runtime schema preserves strict default projection', async () => {
    const h = harness();

    await expect(compile(h)).rejects.toMatchObject({
      code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED',
      status: 503
    });
  });

  test('explicit allowLegacy:true cannot bypass strict logical identity under explicit v9', async () => {
    const h = harness({ schema: 'v9', selectedSource: 'server' });

    expect(() => h.service.projectCanonicalRows(h.rows, {
      format: 'v2',
      terrariumId: h.terrariumId,
      allowLegacy: true
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' }));

    await expect(h.service.fetchAllCanonicalHistory(h.terrariumId, '2026-08-23T12:00:00.000Z', AS_OF, {
      format: 'v2',
      allowLegacy: true
    })).rejects.toMatchObject({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' });

    await expect(h.service.fetchHistory(h.terrariumId, '2026-08-23T12:00:00.000Z', AS_OF, {
      format: 'v2',
      allowLegacy: true
    })).rejects.toMatchObject({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' });
  });

  test('explicit allowLegacy:true cannot bypass strict logical identity when runtime schema is omitted', async () => {
    const h = harness({ selectedSource: 'server' });

    expect(() => h.service.projectCanonicalRows(h.rows, {
      format: 'v2',
      terrariumId: h.terrariumId,
      allowLegacy: true
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' }));

    await expect(h.service.fetchAllCanonicalHistory(h.terrariumId, '2026-08-23T12:00:00.000Z', AS_OF, {
      format: 'v2',
      allowLegacy: true
    })).rejects.toMatchObject({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' });

    await expect(h.service.fetchHistory(h.terrariumId, '2026-08-23T12:00:00.000Z', AS_OF, {
      format: 'v2',
      allowLegacy: true
    })).rejects.toMatchObject({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' });
  });

  test('explicit allowLegacy:true cannot enable canonical legacy projection for a Pi-selected service', () => {
    const h = harness({ schema: 'v8', selectedSource: 'pi' });

    expect(() => h.service.projectCanonicalRows(h.rows, {
      format: 'v2',
      terrariumId: h.terrariumId,
      allowLegacy: true
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' }));
  });

  test('explicit allowLegacy:false disables v8 compatibility and fails closed', async () => {
    const h = harness({ schema: 'v8', selectedSource: 'server' });

    expect(() => h.service.projectCanonicalRows(h.rows, {
      format: 'v2',
      terrariumId: h.terrariumId,
      allowLegacy: false
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' }));

    await expect(h.service.fetchAllCanonicalHistory(h.terrariumId, '2026-08-23T12:00:00.000Z', AS_OF, {
      format: 'v2',
      allowLegacy: false
    })).rejects.toMatchObject({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' });

    await expect(h.service.fetchHistory(h.terrariumId, '2026-08-23T12:00:00.000Z', AS_OF, {
      format: 'v2',
      allowLegacy: false
    })).rejects.toMatchObject({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' });
  });
});
