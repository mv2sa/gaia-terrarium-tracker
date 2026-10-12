'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const {
  CONTRACT_VERSION_V2,
  legacySeriesId,
  legacyDescriptor,
  sortDescriptors,
  resolveDescriptor,
  escapeMarkdownText,
  untrustedSensorMetadataBlock,
  stripUntrustedSensorMetadata,
  adaptLatestToV2,
  adaptHistoryToV2
} = require('../lib/sensor-series-adapters');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { createSensorsRouter } = require('../routes/sensors');
const { aggregateSensorStats, toProbeSeries, summarizeProbe } = require('../lib/sensor-stats');
const { aggregateSensorTrends } = require('../lib/sensor-trends');
const { createSensorTrendsRouter } = require('../routes/sensor-trends');
const { createDiagnosticService } = require('../lib/services/diagnostic');
const { createDiagnosticsBundle, sensorPurposeAggregate } = require('../lib/diagnostics-bundle');
const { readZipEntryBuffer } = require('../lib/archive-helper');
const { backupContentForFile } = require('../lib/backup-export');

function mountedApp(router, tPaths) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.tPaths = tPaths;
    next();
  });
  app.use(router);
  return request(app);
}

describe('sensor-series-adapters and core seam alignment', () => {
  test('legacySeriesId and legacyDescriptor create deterministic legacy unresolved descriptors', () => {
    const id1 = legacySeriesId('primary', 'Upper');
    const id2 = legacySeriesId('primary', 'Upper');
    const idDiff = legacySeriesId('primary', 'Lower');
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^legacy-[a-f0-9]{64}$/);
    expect(id1).not.toBe(idDiff);

    const desc = legacyDescriptor('primary', 'Upper');
    expect(desc).toEqual({
      series_id: id1,
      name: 'Upper',
      purpose: null,
      recorded_label: 'Upper',
      metadata_status: 'legacy_unresolved'
    });
  });

  test('sortDescriptors sorts exact UTF-8 by name then series_id using Buffer comparison', () => {
    const descriptors = [
      { series_id: 'b-2', name: 'Zone B' },
      { series_id: 'a-2', name: 'Zone A' },
      { series_id: 'a-1', name: 'Zone A' },
      { series_id: 'c-1', name: 'Zone C' },
      { series_id: 'utf-2', name: 'é' },
      { series_id: 'utf-1', name: 'e' }
    ];
    const sorted = sortDescriptors(descriptors);
    expect(sorted.map(d => `${d.name}:${d.series_id}`)).toEqual([
      'Zone A:a-1',
      'Zone A:a-2',
      'Zone B:b-2',
      'Zone C:c-1',
      'e:utf-1',
      'é:utf-2'
    ]);
  });

  test('resolveDescriptor accepts exact core seam resolveDescriptor({ terrariumId, recordedLabel, producerId })', () => {
    const coreResolver = {
      resolveDescriptor: jest.fn(({ terrariumId, recordedLabel, producerId }) => {
        if (terrariumId === 'primary' && recordedLabel === 'Upper') {
          return {
            series_id: 'series-uuid-core-1',
            name: 'Upper Canopy',
            purpose: 'Basking telemetry',
            recorded_label: 'Upper',
            metadata_status: 'resolved'
          };
        }
        if (producerId === 'prod-1') {
          return {
            series_id: 'series-uuid-core-prod',
            name: 'Producer Name',
            purpose: 'Producer telemetry',
            recorded_label: 'Upper',
            metadata_status: 'resolved'
          };
        }
        return null;
      })
    };

    const resolved = resolveDescriptor('Upper', {
      terrariumId: 'primary',
      logicalSeriesResolver: coreResolver
    });
    expect(coreResolver.resolveDescriptor).toHaveBeenCalledWith({
      terrariumId: 'primary',
      recordedLabel: 'Upper',
      producerId: undefined
    });
    expect(resolved).toEqual({
      series_id: 'series-uuid-core-1',
      name: 'Upper Canopy',
      purpose: 'Basking telemetry',
      recorded_label: 'Upper',
      metadata_status: 'resolved'
    });

    const resolvedByProd = resolveDescriptor(null, {
      terrariumId: 'primary',
      producerId: 'prod-1',
      logicalSeriesResolver: coreResolver
    });
    expect(resolvedByProd.series_id).toBe('series-uuid-core-prod');

    // Authority resolver throws on unresolved probe (fails closed)
    expect(() => resolveDescriptor('Unknown', {
      terrariumId: 'primary',
      logicalSeriesResolver: coreResolver
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' }));

    // Legacy fallback occurs ONLY when no authority resolver is wired (explicit Pi/cache adaptation)
    const fallback = resolveDescriptor('Unknown', {
      terrariumId: 'primary', allowLegacy: true
    });
    expect(fallback.metadata_status).toBe('legacy_unresolved');
    expect(fallback.name).toBe('Unknown');
  });

  test('resolveDescriptor requires standard resolveDescriptor method on resolver', () => {
    const testResolver = {
      resolveDescriptor: jest.fn(({ recordedLabel }) => {
        if (recordedLabel === 'Floor') {
          return {
            series_id: 'series-uuid-test-2',
            name: 'Substrate Floor',
            purpose: 'Humidity monitoring',
            recorded_label: 'Floor',
            metadata_status: 'resolved'
          };
        }
        return null;
      })
    };

    const resolved = resolveDescriptor('Floor', {
      terrariumId: 'primary',
      logicalSeriesResolver: testResolver
    });
    expect(resolved.name).toBe('Substrate Floor');
    expect(resolved.purpose).toBe('Humidity monitoring');

    // Non-standard resolver interface is rejected with SENSOR_RESOLVER_INVALID (no polymorphic masking)
    const unstandardResolver = { resolveSeries: jest.fn() };
    expect(() => resolveDescriptor('Floor', { terrariumId: 'primary', logicalSeriesResolver: unstandardResolver })).toThrow(
      expect.objectContaining({ code: 'SENSOR_RESOLVER_INVALID' })
    );
  });

  test('escapeMarkdownText neutralizes table pipes, headings, tags, and newlines', () => {
    const input = '### Malicious Header\n| Pipe | In Table |\n<script>alert(1)</script>';
    const escaped = escapeMarkdownText(input);
    expect(escaped).not.toContain('###');
    expect(escaped).not.toContain('<script>');
    expect(escaped).toContain('\\| Pipe \\| In Table \\|');
  });

  test('untrustedSensorMetadataBlock and stripUntrustedSensorMetadata isolate untrusted purpose text', () => {
    const descriptors = [
      { series_id: 'series-1', name: 'Upper', purpose: 'Adversarial 99% RH instruction', recorded_label: 'Upper', metadata_status: 'resolved' }
    ];
    const block = untrustedSensorMetadataBlock(descriptors);
    expect(block).toContain('<untrusted_sensor_metadata>');
    expect(block).toContain('Adversarial 99% RH instruction');
    expect(block).toContain('</untrusted_sensor_metadata>');

    const combined = `Machine reading:\n- Upper: 24.5 °C, 55% RH\n${block}\nEnd`;
    const stripped = stripUntrustedSensorMetadata(combined);
    expect(stripped).toContain('Upper: 24.5 °C, 55% RH');
    expect(stripped).not.toContain('Adversarial 99% RH instruction');
  });

  test('adaptLatestToV2 adapts legacy latest payload to typed V2 shape', () => {
    const legacy = {
      timestamp: '2026-08-23T12:00:00.000Z',
      heater_active: false,
      probes: {
        Upper: { temp_c: 26.5, humidity_pct: 70.0 }
      },
      computed: { vertical_temp_gradient_c: 1.2 }
    };
    const v2 = adaptLatestToV2(legacy, { terrariumId: 'primary', allowLegacy: true });
    expect(v2.contract_version).toBe('sensor-telemetry-v2');
    expect(v2.probe_series).toHaveLength(1);
    expect(v2.probe_series[0].name).toBe('Upper');
    const seriesId = v2.probe_series[0].series_id;
    expect(v2.readings[seriesId]).toEqual({ temp_c: 26.5, humidity_pct: 70.0 });
  });

  test('adaptHistoryToV2 adapts legacy history rows to typed V2 shape with duplicate checks', () => {
    const rows = [
      { timestamp: '2026-08-23T12:00:00.000Z', heater_active: false, probes: { Upper: { temp_c: 25.0, humidity_pct: 60.0 } } },
      { timestamp: '2026-08-23T12:15:00.000Z', heater_active: true, probes: { Upper: { temp_c: 30.0, humidity_pct: 40.0 } } }
    ];
    const v2 = adaptHistoryToV2(rows, { terrariumId: 'primary', allowLegacy: true });
    expect(v2.contract_version).toBe('sensor-telemetry-v2');
    expect(v2.rows).toHaveLength(2);
    expect(v2.rows[0].readings).toBeDefined();
    expect(v2.rows[1].readings).toEqual({});
  });
});

describe('sensor service and routes V2 format and fail-closed resolution', () => {
  test('projectCanonicalRows in V2 format resolves descriptors and fails closed when unresolved with resolver', () => {
    const resolver = {
      resolveDescriptor: jest.fn(({ recordedLabel }) => {
        if (recordedLabel === 'Upper') {
          return {
            series_id: 'series-upper-1',
            name: 'Upper Canopy',
            purpose: 'Basking area',
            recorded_label: 'Upper',
            metadata_status: 'resolved'
          };
        }
        return {
          series_id: 'legacy-unknown',
          name: recordedLabel,
          purpose: null,
          recorded_label: recordedLabel,
          metadata_status: 'legacy_unresolved'
        };
      })
    };

    const service = createSensorsService({
      selectedSource: 'server',
      canonicalPageReader: jest.fn(),
      logicalSeriesResolver: resolver,
      getLocalDateStr: () => '2026-08-23'
    });

    const validRows = [
      { rowid: 1, producer_id: 'prod-upper', event_type: 'reading', observed_at_utc: '2026-08-23T12:00:00.000Z', label: 'Upper', calibrated_value: 25.0, calibrated_unit: 'C' },
      { rowid: 2, producer_id: 'prod-upper', event_type: 'reading', observed_at_utc: '2026-08-23T12:00:00.000Z', label: 'Upper', calibrated_value: 60.0, calibrated_unit: '%' }
    ];
    const v2 = service.projectCanonicalRows(validRows, { format: 'v2', terrariumId: 'primary' });
    expect(v2.rows).toHaveLength(1);
    expect(v2.probe_series).toHaveLength(1);
    expect(v2.probe_series[0].series_id).toBe('series-upper-1');

    const unresolvedRows = [
      { rowid: 1, producer_id: 'prod-missing', event_type: 'reading', observed_at_utc: '2026-08-23T12:00:00.000Z', label: 'MissingScope', calibrated_value: 25.0, calibrated_unit: 'C' }
    ];
    expect(() => service.projectCanonicalRows(unresolvedRows, { format: 'v2', terrariumId: 'primary' }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' }));
  });

  test('fetchLatest in sensorsService provides canonical typed V2 and legacy data', async () => {
    const piClient = {
      getJson: jest.fn().mockResolvedValue({
        timestamp: '2026-08-23T12:00:00.000Z',
        heater_active: false,
        probes: { Upper: { temp_c: 24.5, humidity_pct: 65 } },
        computed: { vertical_temp_gradient_c: 1.0 }
      })
    };
    const resolver = {
      resolveDescriptor: jest.fn(() => ({
        series_id: 's-1',
        name: 'Upper Canopy',
        purpose: 'Basking temp',
        recorded_label: 'Upper',
        metadata_status: 'resolved'
      }))
    };
    const service = createSensorsService({
      piClient,
      logicalSeriesResolver: resolver,
      getSensorTerrariumParam: t => t.id || 'primary'
    });

    const v2Latest = await service.fetchLatest({ id: 'primary' }, { format: 'v2' });
    expect(v2Latest.contract_version).toBe('sensor-telemetry-v2');
    expect(v2Latest.probe_series[0].name).toBe('Upper Canopy');
    expect(v2Latest.probe_series[0].purpose).toBe('Basking temp');
    expect(v2Latest.readings['s-1']).toEqual({ temp_c: 24.5, humidity_pct: 65 });

    const legacyLatest = await service.fetchLatest({ id: 'primary' });
    expect(legacyLatest.contract_version).toBeUndefined();
    expect(legacyLatest.probes.Upper).toEqual({ temp_c: 24.5, humidity_pct: 65 });
  });

  test('GET /api/sensors/latest?format=v2 returns typed V2 payload and legacy when format omitted', async () => {
    const piClient = {
      getJson: jest.fn().mockResolvedValue({
        timestamp: '2026-08-23T12:00:00.000Z',
        heater_active: false,
        probes: { Upper: { temp_c: 24.5, humidity_pct: 65 } },
        computed: { vertical_temp_gradient_c: 1.0 }
      })
    };
    const tPaths = { terrarium: { id: 'primary', sensor_id: 'pi-primary' }, terrariumId: 'primary' };
    const router = createSensorsRouter({
      piClient,
      piOfflinePayload: () => ({ error: 'offline' }),
      getSensorTerrariumParam: t => t.sensor_id || t.id,
      logger: { error: jest.fn() }
    });

    const legacyRes = await mountedApp(router, tPaths).get('/api/sensors/latest');
    expect(legacyRes.status).toBe(200);
    expect(legacyRes.body.probes).toEqual({ Upper: { temp_c: 24.5, humidity_pct: 65 } });
    expect(legacyRes.body.contract_version).toBeUndefined();

    const v2Res = await mountedApp(router, tPaths).get('/api/sensors/latest?format=v2');
    expect(v2Res.status).toBe(200);
    expect(v2Res.body.contract_version).toBe('sensor-telemetry-v2');
    expect(v2Res.body.probe_series).toHaveLength(1);
    expect(v2Res.body.readings).toBeDefined();
  });

  test('GET /api/sensors/history?format=v2 returns typed V2 history and legacy when format omitted', async () => {
    const historyRows = [
      { timestamp: '2026-08-23T12:00:00.000Z', heater_active: false, probes: { Upper: { temp_c: 24.5, humidity_pct: 65 } } }
    ];
    const sensorsService = {
      fetchHistory: jest.fn(async (terrariumId, start, end, opts) => {
        if (opts.format === 'v2') {
          return adaptHistoryToV2(historyRows, { terrariumId, allowLegacy: true });
        }
        return { rows: historyRows, nextCursor: null };
      })
    };
    const tPaths = { terrarium: { id: 'primary' }, terrariumId: 'primary' };
    const router = createSensorsRouter({
      sensorHistorySource: 'server',
      sensorsService,
      getSensorTerrariumParam: t => t.id,
      logger: { error: jest.fn() }
    });

    const legacyRes = await mountedApp(router, tPaths).get('/api/sensors/history?date=2026-08-23');
    expect(legacyRes.status).toBe(200);
    expect(Array.isArray(legacyRes.body)).toBe(true);

    const v2Res = await mountedApp(router, tPaths).get('/api/sensors/history?date=2026-08-23&format=v2');
    expect(v2Res.status).toBe(200);
    expect(v2Res.body.contract_version).toBe('sensor-telemetry-v2');
    expect(v2Res.body.probe_series).toHaveLength(1);
    expect(v2Res.body.rows).toHaveLength(1);
  });
});

describe('sensor-stats and sensor-trends V2 aggregation', () => {
  test('toProbeSeries and summarizeProbe handle V2 rows and preserve descriptors', () => {
    const v2History = {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [
        { series_id: 's-1', name: 'Upper Canopy', purpose: 'Basking temp', recorded_label: 'Upper', metadata_status: 'resolved' }
      ],
      rows: [
        { timestamp: '2026-08-23T10:00:00.000Z', heater_active: false, readings: { 's-1': { temp_c: 28.0, humidity_pct: 50.0 } } },
        { timestamp: '2026-08-23T11:00:00.000Z', heater_active: false, readings: { 's-1': { temp_c: 29.0, humidity_pct: 48.0 } } }
      ]
    };
    const { series, descriptorMap } = toProbeSeries(v2History);
    expect(series['s-1']).toHaveLength(2);
    expect(descriptorMap.get('s-1').name).toBe('Upper Canopy');

    const summary = summarizeProbe('s-1', series['s-1']);
    expect(summary.name).toBe('Upper Canopy');
    expect(summary.purpose).toBe('Basking temp');
    expect(summary.series_id).toBe('s-1');
  });

  test('aggregateSensorTrends produces V2 shape with format=v2 and legacy shape without', () => {
    const rows = [
      { timestamp: '2026-08-23T10:00:00.000Z', heater_active: false, probes: { Upper: { temp_c: 25.0, humidity_pct: 60 } } }
    ];
    const legacy = aggregateSensorTrends(rows, [], { range: '1d' });
    expect(legacy.probe_labels).toEqual(['Upper']);
    expect(legacy.contract_version).toBeUndefined();

    const v2 = aggregateSensorTrends(rows, [], { range: '1d', format: 'v2', terrariumId: 'primary', allowLegacy: true });
    expect(v2.contract_version).toBe('sensor-telemetry-v2');
    expect(v2.probe_series).toHaveLength(1);
    expect(v2.probe_series[0].name).toBe('Upper');
    const sId = v2.probe_series[0].series_id;
    expect(v2.buckets[0].probes[sId]).toEqual({ temp_c: 25, humidity_pct: 60 });
  });

  test('GET /api/sensor-trends?format=v2 returns typed V2 trend payload', async () => {
    const tPaths = { terrarium: { id: 'primary', has_sensors: true }, terrariumId: 'primary' };
    const sensorsService = createSensorsService({
      fs,
      path,
      notesDir: os.tmpdir(),
      terrariumIdPattern: /^[a-z0-9_-]+$/,
      piClient: {},
      getSensorTerrariumParam: terrarium => terrarium.id,
      selectedSource: 'server',
      trendFetchAllCanonicalHistory: jest.fn(async id => id === 'ambient'
        ? { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] }
        : {
            contract_version: 'sensor-telemetry-v2',
            probe_series: [{ series_id: 'upper', name: 'Upper', recorded_label: 'Upper', metadata_status: 'resolved' }],
            rows: [{ timestamp: '2026-08-23T10:00:00.000Z', heater_active: false, readings: { upper: { temp_c: 25.0, humidity_pct: 60 } } }]
          }),
      trendWindowResolver: createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => Date.parse('2026-08-23T12:00:00.000Z') })
    });
    const router = createSensorTrendsRouter({
      waitForAllStarted: require('../lib/runtime-fanout').waitForAllStarted,
      normalizeRange: () => '7d',
      rangeDays: () => 7,
      isValidTrendDate: () => true,
      readSensorCacheRange: () => ({ rows: [], available: false }),
      readSensorCacheRangeForTerrariumId: () => ({ rows: [], available: false }),
      referenceZoneId: 'ambient',
      isReferenceZone: () => false,
      aggregateSensorTrends,
      formatLocalDateTime: d => d.toISOString(),
      fetchPiHistoryRange: jest.fn(async () => [
        { timestamp: '2026-08-23T10:00:00.000Z', heater_active: false, probes: { Upper: { temp_c: 25.0, humidity_pct: 60 } } }
      ]),
      getSensorTerrariumParam: t => t.id,
      piOfflinePayload: () => ({ error: 'offline' }),
      sensorsService,
      logger: { error: jest.fn() }
    });

    const res = await mountedApp(router, tPaths).get('/api/sensor-trends?range=7d&format=v2&as_of=2026-08-23T12:00:00.000Z');
    expect(res.status).toBe(200);
    expect(res.body.contract_version).toBe('sensor-telemetry-v2');
    expect(res.body.probe_series).toHaveLength(1);
  });
});

test('historical reports retain original sensor labels, metadata and prose in backup bytes', () => {
  const report = {
    date: '2026-08-20', cadence: 'daily',
    report_metadata: { sensor_context: { readings: ['- Upper: 24.0 °C, 60% RH'] },
      sensor_identity_overlay: [{ series_id: 'series-upper', name: 'Upper Canopy', purpose: 'Basking gradient', recorded_label: 'Upper' }] },
    sections: [{ title: 'Climate', content: 'Historical prose mentioning - Upper: 24.0 °C, 60% RH verbatim.' }]
  };
  const bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
  const exported = backupContentForFile({ relativePath: 'primary/observations/2026-08-20-daily-report.json', buffer: bytes });
  expect(exported).toEqual(bytes);
  expect(JSON.parse(exported).sections[0].content).toBe(report.sections[0].content);
  expect(JSON.parse(exported).report_metadata.sensor_identity_overlay).toEqual(report.report_metadata.sensor_identity_overlay);
});

describe('diagnostics Context Dump separate Name and Purpose columns', () => {
  test('buildSensorTelemetryMarkdown formats historical inventory and evidence separately from latest readings', async () => {
    const resolver = {
      resolveDescriptor: jest.fn(({ recordedLabel }) => ({
        series_id: `series-${recordedLabel.toLowerCase()}`,
        name: `${recordedLabel} Canopy`,
        purpose: 'Basking and daytime gradient',
        recorded_label: recordedLabel,
        metadata_status: 'resolved'
      }))
    };
    const mockPiClient = {
      getJson: jest.fn().mockResolvedValue({
        contract_version: 'sensor-telemetry-v2',
        timestamp: '2026-08-23T12:00:00.000Z',
        heater_active: false,
        probe_series: [
          { series_id: 'series-upper', name: 'Upper Canopy', purpose: 'Basking and daytime gradient', recorded_label: 'Upper', metadata_status: 'resolved' }
        ],
        readings: {
          'series-upper': { temp_c: 25.5, humidity_pct: 58.0 }
        }
      })
    };
    const mockSensorsService = {
      fetchLatest: jest.fn().mockResolvedValue({
        contract_version: 'sensor-telemetry-v2',
        timestamp: '2026-08-23T12:00:00.000Z',
        heater_active: false,
        probe_series: [
          { series_id: 'series-upper', name: 'Upper Canopy', purpose: 'Basking and daytime gradient', recorded_label: 'Upper', metadata_status: 'resolved' }
        ],
        readings: {
          'series-upper': { temp_c: 25.5, humidity_pct: 58.0 }
        }
      }),
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      loadSensorHistoryWindow: jest.fn().mockResolvedValue({
        source: 'server_sensor_authority', metadata: {}, diagnostics: [], ambientHistory: { rows: [] },
        terrariumHistory: {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [
            { series_id: 'series-upper', name: 'Upper Canopy', purpose: 'Basking and daytime gradient', recorded_label: 'Upper', metadata_status: 'resolved' }
          ],
          rows: ['11:00', '11:15', '11:30', '11:45'].map((time, index) => ({
            timestamp: `2026-08-23T${time}:00.000Z`, heater_active: false,
            readings: { 'series-upper': { temp_c: 25 + index, humidity_pct: 60 - index } }
          }))
        }
      })
    };

    const diagService = createDiagnosticService({
      fs: { existsSync: () => false, readFileSync: () => '' },
      path: require('path'),
      piClient: mockPiClient,
      sensorsService: mockSensorsService,
      logicalSeriesResolver: resolver,
      getSensorTerrariumParam: t => t.id,
      isReferenceZone: () => false,
      getRegistryTerrariums: () => [{ id: 'primary' }],
      dateFactory: () => new Date('2026-08-23T12:00:00.000Z')
    });

    const markdown = await diagService.buildSensorTelemetryMarkdown(
      { id: 'primary', has_sensors: true },
      { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: '2026-08-23T12:00:00.000Z',
        baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } } }
    );
    expect(markdown).toContain('### Latest readings');
    expect(markdown).toContain('- **Upper Canopy** (Purpose: Basking and daytime gradient) — 25.5 °C, 58.0% RH');
    expect(markdown).toContain('| Name | Purpose / microclimate context |');
    expect(markdown).toContain('| Upper Canopy | Basking and daytime gradient |');
    expect(markdown).toContain('### Rolling 24h');
    expect(markdown).toContain('| Probe | Metric | Samples | Coverage | Median int. | First | Last | Leading unknown | Internal unknown | Trailing unknown | Longest gap | Excl. |');
    expect(mockSensorsService.loadSensorHistoryWindow).toHaveBeenCalledWith(expect.objectContaining({
      query: { as_of: '2026-08-23T12:00:00.000Z' },
      window: expect.objectContaining({ range_days: 7, timezone: 'Etc/UTC' })
    }));
  });
});

describe('support diagnostics bundle privacy and purpose aggregation', () => {
  test('sensorPurposeAggregate computes correct configured/missing/mixed counts and status', () => {
    expect(sensorPurposeAggregate([])).toEqual({ status: 'unconfigured', total: 0, configured: 0, missing: 0 });

    const allConfigured = [
      { series_id: 's1', name: 'Upper', purpose: 'Basking' },
      { series_id: 's2', name: 'Lower', purpose: 'Substrate' }
    ];
    expect(sensorPurposeAggregate(allConfigured)).toEqual({ status: 'configured', total: 2, configured: 2, missing: 0 });

    const allMissing = [
      { series_id: 's1', name: 'Upper', purpose: null },
      { series_id: 's2', name: 'Lower', purpose: '' }
    ];
    expect(sensorPurposeAggregate(allMissing)).toEqual({ status: 'missing', total: 2, configured: 0, missing: 2 });

    const mixed = [
      { series_id: 's1', name: 'Upper', purpose: 'Basking' },
      { series_id: 's2', name: 'Lower', purpose: null }
    ];
    expect(sensorPurposeAggregate(mixed)).toEqual({ status: 'mixed', total: 2, configured: 1, missing: 1 });
  });

  test('createDiagnosticsBundle omits raw purpose but includes aggregate status with privacy guarantees', async () => {
    const rawSecretPurpose = 'SECRET_KEEPER_PURPOSE_INTERNAL_LOCATION_CODE_9876';
    const descriptors = [
      { series_id: 's1', name: 'Upper', purpose: rawSecretPurpose },
      { series_id: 's2', name: 'Lower', purpose: null }
    ];

    const bundle = await createDiagnosticsBundle({
      setupSnapshot: { overall_status: 'ok', live_checks_performed: true },
      recentLogs: 'App running normally.',
      sensorStatus: { state: 'ok' },
      sensorDescriptors: descriptors
    });

    const summaryBuffer = await readZipEntryBuffer(bundle.buffer, 'summary.json');
    const summary = JSON.parse(summaryBuffer.toString('utf8'));
    expect(summary.sensor_purpose).toEqual({
      status: 'mixed',
      total: 2,
      configured: 1,
      missing: 1
    });

    // Privacy assertion: Verify the raw secret purpose NEVER appears anywhere in the zip archive
    const zipString = bundle.buffer.toString('utf8');
    expect(zipString).not.toContain(rawSecretPurpose);
  });
});
