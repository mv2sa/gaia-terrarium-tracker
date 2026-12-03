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
  adaptHistoryToV2,
  adaptHistoryToV2Async
} = require('../lib/sensor-series-adapters');
const { aggregateSensorTrends, filterSensorHistoryForWindowAsync } = require('../lib/sensor-trends');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { createSensorTrendsRouter } = require('../routes/sensor-trends');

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

describe('sensor-series-adapters edge cases and extended behavior', () => {
  test('adapter handles object inputs, existing V2 structures, and function resolvers', () => {
    const rawObj = {
      series_id: 's-existing-1',
      name: 'Existing Name',
      purpose: 'Existing Purpose',
      recorded_label: 'RawLabel',
      metadata_status: 'resolved'
    };
    const resolvedObj = resolveDescriptor(rawObj);
    expect(resolvedObj).toEqual(rawObj);

    const fnResolver = {
      resolveDescriptor: jest.fn(({ recordedLabel }) => ({
        series_id: 's-fn-1',
        name: `Fn-${recordedLabel}`,
        purpose: null,
        recorded_label: recordedLabel,
        metadata_status: 'resolved'
      }))
    };
    const resolvedFromFn = resolveDescriptor('TestFn', {
      terrariumId: 'primary',
      logicalSeriesResolver: fnResolver
    });
    expect(resolvedFromFn.name).toBe('Fn-TestFn');

    const alreadyV2Latest = {
      contract_version: CONTRACT_VERSION_V2,
      probe_series: [{ series_id: 's-2', name: 'Z' }, { series_id: 's-1', name: 'A' }],
      readings: {}
    };
    const adaptedLatest = adaptLatestToV2(alreadyV2Latest);
    expect(adaptedLatest.probe_series[0].name).toBe('A');

    const alreadyV2History = {
      contract_version: CONTRACT_VERSION_V2,
      probe_series: [{ series_id: 's-2', name: 'Z' }, { series_id: 's-1', name: 'A' }],
      rows: []
    };
    const adaptedHist = adaptHistoryToV2(alreadyV2History);
    expect(adaptedHist.probe_series[0].name).toBe('A');

    const rowWithGapAndReadings = {
      timestamp: '2026-08-23T12:00:00.000Z',
      heater_active: false,
      instrumentation_gap: { range_end: 5, reason: 'offline' },
      readings: {
        's-1': { temp_c: 24.0, humidity_pct: 50.0 }
      }
    };
    const histFromRow = adaptHistoryToV2([rowWithGapAndReadings], {
      probe_series: [{ series_id: 's-1', name: 'Upper', recorded_label: 'Upper' }]
    });
    expect(histFromRow.rows[0].instrumentation_gap).toEqual({ range_end: 5, reason: 'offline' });
    expect(histFromRow.rows[0].readings['s-1']).toEqual({ temp_c: 24.0, humidity_pct: 50.0 });

    // historyData with embedded probe_series (non-V2 shape) seeds the descriptor map
    const embeddedSeriesHistory = adaptHistoryToV2({
      rows: [{ timestamp: '2026-08-23T12:00:00.000Z', heater_active: false, probes: { Upper: { temp_c: 25.0, humidity_pct: 55.0 } } }],
      probe_series: [{ series_id: 's-embedded', name: 'Embedded', recorded_label: 'Upper' }],
      nextCursor: null
    });
    expect(embeddedSeriesHistory.probe_series[0].name).toBe('Embedded');
    expect(embeddedSeriesHistory.rows[0].readings['s-embedded']).toEqual({ temp_c: 25.0, humidity_pct: 55.0 });
  });

  test('sensor-series-adapters exhaustive edge branch coverage', async () => {
    const {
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

    // legacySeriesId & legacyDescriptor null inputs
    expect(legacySeriesId(null, null)).toMatch(/^legacy-[a-f0-9]{64}$/);
    expect(legacyDescriptor(null, null)).toMatchObject({
      name: '',
      recorded_label: '',
      purpose: null,
      metadata_status: 'legacy_unresolved'
    });

    // sortDescriptors with empty / null / fallback values
    expect(sortDescriptors(null)).toEqual([]);
    expect(sortDescriptors([])).toEqual([]);
    expect(sortDescriptors([{ name: 'A' }, { name: 'A' }])).toHaveLength(2);
    expect(sortDescriptors([{ series_id: '1' }, { series_id: '2' }])).toHaveLength(2);

    // resolveDescriptor with object descriptors
    const descNullPurpose = resolveDescriptor({ series_id: 's-1', name: 'N1', purpose: null, recorded_label: 'r1', metadata_status: 'resolved' });
    expect(descNullPurpose).toMatchObject({ purpose: null, metadata_status: 'resolved' });

    const descNoNameNoLabel = resolveDescriptor({ series_id: 's-2' });
    expect(descNoNameNoLabel).toMatchObject({ name: 's-2', recorded_label: 's-2', purpose: null, metadata_status: 'legacy_unresolved' });

    // resolveDescriptor with string and fallback allowLegacy
    expect(resolveDescriptor('label-1', { terrariumId: 'terra', allowLegacy: true })).toMatchObject({
      metadata_status: 'legacy_unresolved',
      recorded_label: 'label-1'
    });
    expect(() => resolveDescriptor('label-1', { terrariumId: 'terra', allowLegacy: false })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' })
    );

    // resolveDescriptor with resolver throwing SENSOR_LOGICAL_SERIES_UNRESOLVED and allowLegacy = true
    const unresResolver = {
      resolveDescriptor: () => {
        const err = new Error('unresolved');
        err.code = 'SENSOR_LOGICAL_SERIES_UNRESOLVED';
        throw err;
      }
    };
    expect(() => resolveDescriptor('label-2', { terrariumId: 'terra', logicalSeriesResolver: unresResolver, allowLegacy: true })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' })
    );

    // resolveDescriptor with resolver throwing other error and allowLegacy = true -> rethrows
    const failResolver = {
      resolveDescriptor: () => {
        throw new Error('resolver DB failed');
      }
    };
    expect(() => resolveDescriptor('label-2', { terrariumId: 'terra', logicalSeriesResolver: failResolver, allowLegacy: true })).toThrow('resolver DB failed');

    // resolveDescriptor with resolver returning empty or missing series_id
    const badResolver = {
      resolveDescriptor: () => ({ name: 'No ID' })
    };
    expect(() => resolveDescriptor('label-3', { logicalSeriesResolver: badResolver })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' })
    );

    // resolveDescriptor with resolver returning null fields
    const minimalResolver = {
      resolveDescriptor: () => ({ series_id: 'sid-min', name: undefined, purpose: undefined, recorded_label: undefined, metadata_status: undefined })
    };
    expect(resolveDescriptor('label-min', { logicalSeriesResolver: minimalResolver })).toMatchObject({
      series_id: 'sid-min',
      name: 'label-min',
      purpose: null,
      recorded_label: 'label-min',
      metadata_status: 'resolved'
    });

    // escapeMarkdownText & untrusted metadata blocks
    expect(escapeMarkdownText(null)).toBe('');
    expect(stripUntrustedSensorMetadata(null)).toBe('');
    expect(untrustedSensorMetadataBlock([])).toBe('');
    const mdBlock = untrustedSensorMetadataBlock([
      { series_id: 's-1', name: 'Probe #1', purpose: null, recorded_label: 'p1', metadata_status: 'resolved' }
    ]);
    expect(mdBlock).toContain('purpose "null"');

    // adaptLatestToV2 edge branches
    expect(adaptLatestToV2(null)).toBeNull();
    expect(adaptLatestToV2(123)).toBe(123);
    const latestWithNullProbes = adaptLatestToV2({
      probes: { p1: null, p2: { temp_c: 25 } },
      timestamp: null
    }, { allowLegacy: true, terrariumId: 'terra' });
    expect(latestWithNullProbes.readings).toBeDefined();

    // adaptHistoryRowToV2 and adaptHistoryToV2 edge branches
    const { adaptHistoryRowToV2 } = require('../lib/sensor-series-adapters');
    expect(adaptHistoryRowToV2(null)).toBeNull();
    expect(adaptHistoryRowToV2(123)).toBeNull();
    expect(adaptHistoryRowToV2({ timestamp: 100, heater_active: true, instrumentation_gap: true })).toMatchObject({
      heater_active: true,
      instrumentation_gap: true,
      readings: {}
    });

    const descMap = new Map();
    const rowWithProbes = adaptHistoryRowToV2({
      observed_at_utc: '2026-01-01',
      probes: { p1: null, p2: { temp_c: 20, humidity_pct: 50 }, p3: { temp_c: undefined, humidity_pct: undefined } }
    }, { allowLegacy: true, terrariumId: 'terra', descriptorMap: descMap });
    expect(rowWithProbes.readings).toBeDefined();

    const readingWithLineage = { temp_c: 22, humidity_pct: 45 };
    Object.defineProperty(readingWithLineage, '_lineage', {
      value: { temp_c: { producer_id: 'p1', calibration_revision_id: 'c1' }, nonObject: 'ignored' },
      enumerable: false
    });
    const rowWithReadings = adaptHistoryRowToV2({
      ts: 200,
      readings: { s1: null, s2: readingWithLineage, s3: { temp_c: undefined, humidity_pct: undefined } }
    });
    expect(rowWithReadings.readings.s2).toEqual({ temp_c: 22, humidity_pct: 45 });
    expect(rowWithReadings.readings.s2._lineage).toEqual({ temp_c: { producer_id: 'p1', calibration_revision_id: 'c1' } });

    // adaptHistoryToV2 already V2 contract
    const alreadyV2 = adaptHistoryToV2({
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ name: 'B' }, { name: 'A' }],
      rows: []
    });
    expect(alreadyV2.probe_series[0].name).toBe('A');

    // adaptHistoryToV2 with nextCursor and probe_series with empty/null entries
    const historyWithCursor = adaptHistoryToV2({
      nextCursor: 'cursor-123',
      probe_series: [null, { series_id: 's1', name: 'S1' }, { series_id: 's2', recorded_label: 'p2' }, { series_id: 's3' }, {}],
      rows: [{ ts: 300, probes: { p2: { temp_c: 24, humidity_pct: 50 } } }]
    }, { terrariumId: 'terra', allowLegacy: true });
    expect(historyWithCursor.next_cursor).toBe('cursor-123');
    expect(historyWithCursor.rows).toHaveLength(1);

    // adaptLatestToV2 already V2 contract
    const latestAlreadyV2 = adaptLatestToV2({
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ name: 'Z' }, { name: 'A' }]
    });
    expect(latestAlreadyV2.probe_series[0].name).toBe('A');

    // untrustedSensorMetadataBlock with descriptor lacking name
    const mdBlockNoName = untrustedSensorMetadataBlock([
      { series_id: 's-noname', recorded_label: 'p-noname', purpose: 'p' }
    ]);
    expect(mdBlockNoName).toContain('Series "p-noname"');

    // adaptLatestToV2 with no probes property
    const latestNoProbes = adaptLatestToV2({ timestamp: 100 }, { allowLegacy: true, terrariumId: 'terra' });
    expect(latestNoProbes.readings).toEqual({});

    // adaptHistoryRowToV2 with neither readings nor probes
    const emptyRow = adaptHistoryRowToV2({ timestamp: 100 });
    expect(emptyRow.readings).toEqual({});

    // adaptHistoryToV2 with array input and null rows inside
    const arrayHistory = adaptHistoryToV2([
      null,
      { timestamp: 100, probes: { p1: { temp_c: 20 } } }
    ], { allowLegacy: true, terrariumId: 'terra' });
    expect(arrayHistory.rows).toHaveLength(1);

    // adaptHistoryToV2 with object lacking rows property
    const objHistoryNoRows = adaptHistoryToV2({});
    expect(objHistoryNoRows.rows).toEqual([]);

    // resolver returning null series_id with producerId vs recordedLabel vs fallback 'probe'
    const nullResolver = { resolveDescriptor: () => null };
    expect(() => resolveDescriptor(undefined, { producerId: 'p-1', logicalSeriesResolver: nullResolver })).toThrow(/p-1/);
    expect(() => resolveDescriptor('lbl-1', { logicalSeriesResolver: nullResolver })).toThrow(/lbl-1/);
    expect(() => resolveDescriptor(undefined, { logicalSeriesResolver: nullResolver })).toThrow(/probe/);

    // No resolver and allowLegacy = false with producerId, recordedLabel, and neither
    expect(() => resolveDescriptor(undefined, { producerId: 'p-none', allowLegacy: false })).toThrow(/p-none/);
    expect(() => resolveDescriptor('lbl-none', { allowLegacy: false })).toThrow(/lbl-none/);
    expect(() => resolveDescriptor(undefined, { allowLegacy: false })).toThrow(/probe/);

    // options.recordedLabel when labelOrId is not a string
    expect(resolveDescriptor(null, { recordedLabel: 'opt-lbl', allowLegacy: true, terrariumId: 'terra' })).toMatchObject({
      recorded_label: 'opt-lbl'
    });
    expect(resolveDescriptor(null, { allowLegacy: true, terrariumId: 'terra' })).toMatchObject({
      recorded_label: ''
    });

    // sensor-stats toProbeSeries with various descriptor shapes in probe_series
    const { toProbeSeries } = require('../lib/sensor-stats');
    const statsRes = toProbeSeries({
      rows: [{ timestamp: '2026-08-23T12:00:00Z', readings: { s1: { temp_c: 20 } } }],
      probe_series: [
        null,
        { series_id: 's1' },
        { series_id: 's2', recorded_label: 'p2' },
        { series_id: 's3', name: 'N3' },
        { series_id: 's4', name: 'N4', recorded_label: 'p4' }
      ]
    });
    expect(statsRes.descriptorMap.get('s1')).toBeDefined();
    expect(statsRes.descriptorMap.get('p2')).toBeDefined();
    expect(statsRes.descriptorMap.get('N3')).toBeDefined();
    expect(statsRes.descriptorMap.get('N4')).toBeDefined();

    // sensor-trends aggregateSensorTrends with V2 data and no descriptorMap
    const { aggregateSensorTrends } = require('../lib/sensor-trends');
    const v2Trends = aggregateSensorTrends({
      contract_version: 'sensor-telemetry-v2',
      probe_series: [
        { series_id: 's-noname', recorded_label: 'p-noname' },
        { series_id: 's-missing-bucket', name: 'Missing Bucket' }
      ],
      rows: [
        { timestamp: '2026-08-23T12:00:00Z', readings: { 's-noname': { temp_c: 25, humidity_pct: 60 } } }
      ]
    }, null, { terrariumId: 'terra', allowLegacy: true });
    expect(v2Trends.probe_series).toBeDefined();

    // sensor-trends router in server mode with format=v2 where ambient history fails
    const fetchAllCanonicalHistory = jest.fn(async id => {
      if (id === 'ambient') throw new Error('ambient offline');
      return {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: 's-1', name: 'S1', recorded_label: 's-1', metadata_status: 'resolved' }],
        rows: [{ timestamp: '2026-08-23T12:00:00Z', readings: { 's-1': { temp_c: 24 } } }]
      };
    });
    const sensorsService = createSensorsService({
      fs,
      path,
      notesDir: os.tmpdir(),
      terrariumIdPattern: /^[a-z0-9_-]+$/,
      piClient: {},
      getSensorTerrariumParam: terrarium => terrarium.id,
      selectedSource: 'server',
      logicalSeriesResolver: {
        resolveDescriptor: () => ({ series_id: 's-1', name: 'S1', recorded_label: 's-1' })
      },
      trendFetchAllCanonicalHistory: fetchAllCanonicalHistory,
      trendWindowResolver: createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => Date.parse('2026-08-23T13:00:00Z') })
    });
    const trendsRouter = createSensorTrendsRouter({
      waitForAllStarted: require('../lib/runtime-fanout').waitForAllStarted,
      sensorHistorySource: 'server',
      referenceZoneId: 'ambient',
      normalizeRange: range => range || '24h',
      rangeDays: () => 1,
      isValidTrendDate: () => false,
      isReferenceZone: () => false,
      aggregateSensorTrends,
      logicalSeriesResolver: {
        resolveDescriptor: () => ({ series_id: 's-1', name: 'S1', recorded_label: 's-1' })
      },
      sensorsService,
      logger: { error: jest.fn() },
      fetchAllCanonicalHistory: jest.fn(async (id, start, end, opts) => {
        if (id === 'ambient') throw new Error('ambient offline');
        return {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [{ series_id: 's-1', name: 'S1' }],
          rows: [{ timestamp: '2026-08-23T12:00:00Z', readings: { 's-1': { temp_c: 24 } } }]
        };
      })
    });
    const trendsApp = mountedApp(trendsRouter, {
      terrarium: { id: 'terra', has_sensors: true },
      terrariumId: 'terra',
      configFile: path.join(os.tmpdir(), 'unused-terra.json')
    });
    const rV2 = await trendsApp.get('/api/sensor-trends?format=v2&as_of=2026-08-23T13:00:00.000Z');
    expect(rV2.status).toBe(200);
    expect(rV2.body.contract_version).toBe('sensor-telemetry-v2');
    expect(rV2.body.metadata.ambient_available).toBe(false);

    // diagnostics-bundle.js sensorPurposeAggregate edge cases
    const { sensorPurposeAggregate } = require('../lib/diagnostics-bundle');
    expect(sensorPurposeAggregate()).toEqual({ status: 'unconfigured', total: 0, configured: 0, missing: 0 });
    expect(sensorPurposeAggregate(null)).toEqual({ status: 'unconfigured', total: 0, configured: 0, missing: 0 });
    expect(sensorPurposeAggregate('not-array')).toEqual({ status: 'unconfigured', total: 0, configured: 0, missing: 0 });
    expect(sensorPurposeAggregate([{ purpose: 'Basking' }, { purpose: null }])).toEqual({
      status: 'mixed', total: 2, configured: 1, missing: 1
    });

    // diagnostic service buildSensorTelemetryMarkdown with legacy format (isV2 = false)
    const { createDiagnosticService } = require('../lib/services/diagnostic');
    const legacyDiagService = createDiagnosticService({
      isReferenceZone: terrarium => terrarium?.id === 'ambient',
      getRegistryTerrariums: () => [{ id: 'ambient', role: 'reference' }],
      referenceZoneId: 'ambient',
      piClient: { getJson: async () => ({ timestamp: '2026-08-23T12:00:00Z', probes: { Room: { temp_c: 20, humidity_pct: 40 } } }) },
      sensorsService: {
        fetchLatest: jest.fn().mockResolvedValue({
          timestamp: '2026-08-23T12:00:00Z',
          heater_active: false,
          probes: { Upper: { temp_c: 25, humidity_pct: 60 }, TempOnly: { temp_c: 24 }, HumOnly: { humidity_pct: 48 } }
        }),
        fetchHistory: jest.fn().mockResolvedValue([
          { ts: '2026-08-23T10:00:00Z', probes: { SameName: { temp_c: 20, humidity_pct: 50 }, Other: { temp_c: 22, humidity_pct: 55 } } },
          { ts: '2026-08-23T11:00:00Z', probes: { SameName: { temp_c: 21, humidity_pct: 52 }, Other: { temp_c: 23, humidity_pct: 56 } } }
        ])
      },
      dateFactory: () => new Date('2026-08-23T12:00:00Z'),
      getTerrariumPaths: () => ({ configFile: path.join(os.tmpdir(), 'unused.json') })
    });
    const legacyMd = await legacyDiagService.buildSensorTelemetryMarkdown({ id: 'primary', has_sensors: true });
    expect(legacyMd).toContain('### Latest readings');
    expect(legacyMd).toContain('- **Upper** — 25.0 °C, 60.0% RH');
    expect(legacyMd).toContain('- **TempOnly** — 24.0 °C, n/a');
    expect(legacyMd).toContain('- **HumOnly** — n/a, 48.0% RH');
    expect(legacyMd).toContain('Room reference');

    const tieDiagService = createDiagnosticService({
      isReferenceZone: () => false,
      getRegistryTerrariums: () => [],
      sensorsService: {
        fetchLatest: async () => ({ contract_version: 'sensor-telemetry-v2', probe_series: [{ series_id: 's-a', name: 'Same' }], readings: { 's-a': { temp_c: 20 } } }),
        fetchHistory: async () => ({
          contract_version: 'sensor-telemetry-v2',
          probe_series: [
            { series_id: 's-b', name: 'Same', recorded_label: 'B' },
            { series_id: 's-a', name: 'Same', recorded_label: 'A' }
          ],
          rows: [{ timestamp: '2026-08-23T10:00:00Z', readings: { 's-a': { temp_c: 20 }, 's-b': { temp_c: 21 } } }]
        })
      },
      dateFactory: () => new Date('2026-08-23T12:00:00Z')
    });
    expect(await tieDiagService.buildSensorTelemetryMarkdown({ id: 'primary', has_sensors: true })).toContain('Same');

    const sparseDiagService = createDiagnosticService({
      isReferenceZone: () => false,
      getRegistryTerrariums: () => [],
      sensorsService: {
        fetchLatest: async () => ({
          contract_version: 'sensor-telemetry-v2',
          probe_series: [{ series_id: 's-sparse', recorded_label: 'Sparse' }],
          readings: undefined,
          computed: { vertical_temp_gradient_c: null, humidity_spread_pct: 4 }
        }),
        fetchHistory: async () => ({
          contract_version: 'sensor-telemetry-v2',
          probe_series: [null, { series_id: 's-sparse' }, { series_id: 's-name', name: 'Named' }, { series_id: 's-label', recorded_label: 'Labelled' }],
          rows: [
            null,
            { timestamp: '2026-08-23T10:00:00Z', readings: { 's-sparse': null, 's-name': { temp_c: 20 }, 's-label': { humidity_pct: 50 } } },
            { timestamp: '2026-08-23T11:00:00Z', probes: { Legacy: { temp_c: 21 } } },
            { timestamp: '2026-08-23T11:30:00Z' }
          ]
        })
      },
      logicalSeriesResolver: {
        resolveDescriptor: ({ recordedLabel }) => ({ series_id: `resolved-${recordedLabel}`, name: recordedLabel, recorded_label: recordedLabel })
      },
      dateFactory: () => new Date('2026-08-23T12:00:00Z')
    });
    expect(await sparseDiagService.buildSensorTelemetryMarkdown({ id: 'primary', has_sensors: true })).toContain('humidity spread: 4.0%');

    const noRowsDiagService = createDiagnosticService({
      isReferenceZone: () => false,
      getRegistryTerrariums: () => [],
      sensorsService: {
        fetchLatest: async () => ({ contract_version: 'sensor-telemetry-v2', probe_series: [{ series_id: 's1', name: 'S1' }], readings: { s1: { temp_c: 20 } } }),
        fetchHistory: async () => ({})
      },
      dateFactory: () => new Date('2026-08-23T12:00:00Z')
    });
    expect(await noRowsDiagService.buildSensorTelemetryMarkdown({ id: 'primary', has_sensors: true })).toContain('History unavailable — SENSOR_HISTORY_UNAVAILABLE');

    // diagnostic service diagnosticsBundle with no resolver (exercises config probe iteration lines 608-619)
    const terraDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-bundle-test-'));
    const cfgPath = path.join(terraDir, 'enclosure_config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ sensors: { probes: ['Upper', { label: 'Lower' }, {}] } }));
    const bundleDiagService = createDiagnosticService({
      getRegistryTerrariums: () => [{ id: 't1' }],
      loadRegistry: () => ({ terrariums: [{ id: 't1' }] }),
      getTerrariumPaths: () => ({ configFile: cfgPath }),
      withConfigDefaults: cfg => cfg,
      loadConfig: () => JSON.parse(fs.readFileSync(cfgPath, 'utf8')),
      buildSetupChecks: async () => ({}),
      createDiagnosticsBundle: async () => ({ sha256: 'f'.repeat(64), buffer: Buffer.from('zip') }),
      dateFactory: () => new Date('2026-08-23T12:00:00Z'),
      logger: { error: jest.fn(), log: jest.fn() },
      notesDir: terraDir,
      timelapseDir: terraDir,
      publicDir: terraDir,
      isReferenceZone: () => false,
      fs,
      env: {},
      smtpValidationCheck: () => ({ ok: true }),
      aiStatusPayload: () => ({ ready: true }),
      now: () => 100
    });
    const bundleRes = await bundleDiagService.diagnosticsBundle('test feedback');
    expect(bundleRes.buffer).toBeDefined();
    expect(bundleRes.headers['X-Diagnostics-SHA256']).toBe('f'.repeat(64));

    // diagnosticsBundle resolver list success/fallback branches
    const resolverBundle = createDiagnosticService({
      getRegistryTerrariums: () => [],
      loadRegistry: () => ({ terrariums: [] }),
      buildSetupChecks: async () => ({}),
      createDiagnosticsBundle: async input => ({ sha256: 'a'.repeat(64), buffer: Buffer.from(JSON.stringify(input.sensorDescriptors)) }),
      logicalSeriesResolver: { listLogicalSeries: () => ({ series: [{ series_id: 's1', purpose: 'Basking' }] }) },
      dateFactory: () => new Date('2026-08-23T12:00:00Z'),
      logger: { error: jest.fn() },
      isReferenceZone: () => false,
      notesDir: terraDir,
      timelapseDir: terraDir,
      publicDir: terraDir,
      fs,
      env: {},
      smtpValidationCheck: () => ({}),
      aiStatusPayload: () => ({})
    });
    expect((await resolverBundle.diagnosticsBundle('x')).buffer).toBeDefined();

    const throwingResolverBundle = createDiagnosticService({
      getRegistryTerrariums: () => [],
      loadRegistry: () => ({ terrariums: [] }),
      buildSetupChecks: async () => ({}),
      createDiagnosticsBundle: async () => ({ sha256: 'b'.repeat(64), buffer: Buffer.from('zip') }),
      logicalSeriesResolver: { listLogicalSeries: () => { throw new Error('resolver offline'); } },
      dateFactory: () => new Date('2026-08-23T12:00:00Z'),
      logger: { error: jest.fn() },
      isReferenceZone: () => false,
      notesDir: terraDir,
      timelapseDir: terraDir,
      publicDir: terraDir,
      fs,
      env: {},
      smtpValidationCheck: () => ({}),
      aiStatusPayload: () => ({})
    });
    expect((await throwingResolverBundle.diagnosticsBundle('x')).buffer).toBeDefined();

    const missingSeriesBundle = createDiagnosticService({
      getRegistryTerrariums: () => [], loadRegistry: () => ({ terrariums: [] }), buildSetupChecks: async () => ({}),
      createDiagnosticsBundle: async () => ({ sha256: 'c'.repeat(64), buffer: Buffer.from('zip') }),
      logicalSeriesResolver: { listLogicalSeries: () => ({}) }, dateFactory: () => new Date('2026-08-23T12:00:00Z'),
      logger: { error: jest.fn() }, isReferenceZone: () => false, notesDir: terraDir, timelapseDir: terraDir,
      publicDir: terraDir, fs, env: {}, smtpValidationCheck: () => ({}), aiStatusPayload: () => ({})
    });
    expect((await missingSeriesBundle.diagnosticsBundle('x')).buffer).toBeDefined();
    fs.rmSync(terraDir, { recursive: true, force: true });

    // lib/services/sensors.js edge coverage:
    const svc = createSensorsService({
      selectedSource: 'server',
      piClient: { getJson: jest.fn().mockResolvedValue({ timestamp: '2026-08-23T12:00:00Z', probes: {} }) },
      logicalSeriesResolver: {
        resolveDescriptor: () => ({ series_id: 's-1', name: 'S1', recorded_label: 'Upper' })
      }
    });

    // 1. projectCanonicalRows with isV2 = true where producer_id is missing
    expect(() => svc.projectCanonicalRows([
      { rowid: 1, event_type: 'reading', observed_at_utc: '2026-08-23T12:00:00Z', label: 'Upper', calibrated_value: 25, calibrated_unit: 'C' }
    ], { format: 'v2', terrariumId: 'terra' })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' }));

    // 2. projectCanonicalRows with isV2 = true with contradictory duplicate metric for same timestamp
    expect(() => svc.projectCanonicalRows([
      { rowid: 1, producer_id: 'p1', event_type: 'reading', observed_at_utc: '2026-08-23T12:00:00Z', label: 'Upper', calibrated_value: 25, calibrated_unit: 'C' },
      { rowid: 2, producer_id: 'p1', event_type: 'reading', observed_at_utc: '2026-08-23T12:00:00Z', label: 'Upper', calibrated_value: 30, calibrated_unit: 'C' }
    ], { format: 'v2', terrariumId: 'terra' })).toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_DUPLICATE' }));

    // 3. projectCanonicalRows with isV2 = true and heater_active
    const heaterRes = svc.projectCanonicalRows([
      { rowid: 1, producer_id: 'p1', event_type: 'heater_marker', heater_state: 'on', observed_at_utc: '2026-08-23T12:00:00Z', label: 'heater', calibrated_value: 1, calibrated_unit: 'active' },
      { rowid: 2, producer_id: 'p1', event_type: 'reading', observed_at_utc: '2026-08-23T12:00:00Z', label: 'Upper', calibrated_value: 25, calibrated_unit: 'C' }
    ], { format: 'v2', terrariumId: 'terra' });
    expect(heaterRes.rows[0].readings).toEqual({});

    // 4. conflicting descriptors across canonical history pages
    let readerCall = 0;
    let descriptorCall = 0;
    const t1 = '2026-08-23T10:00:00Z';
    const t2 = '2026-08-23T11:00:00Z';
    const canonicalPageReader = jest.fn(async () => {
      readerCall += 1;
      if (readerCall === 1) {
        return {
          rows: [{ rowid: 1, producer_id: 'p1', event_type: 'reading', observed_at_utc: t1, label: 'Upper', calibrated_value: 25, calibrated_unit: 'C' }],
          nextCursor: { observedAtUtc: t1, rowid: 1 }
        };
      }
      return {
        rows: [{ rowid: 2, producer_id: 'p1', event_type: 'reading', observed_at_utc: t2, label: 'Upper', calibrated_value: 26, calibrated_unit: 'C' }],
        nextCursor: null
      };
    });
    const multiPageService = createSensorsService({
      selectedSource: 'server',
      canonicalPageReader,
      logicalSeriesResolver: {
        resolveDescriptor: () => {
          descriptorCall += 1;
          return { series_id: 's-1', name: descriptorCall === 1 ? 'Name A' : 'Name B', recorded_label: 'Upper' };
        }
      }
    });
    await expect(multiPageService.fetchAllCanonicalHistory('terra', '2026-08-23T00:00:00Z', '2026-08-23T23:59:59Z', { format: 'v2' })).rejects.toThrow(
      expect.objectContaining({ code: 'SENSOR_HISTORY_SERIES_CONFLICT' })
    );

    // 5. fetchLatest with string, sensor_id only, and no getSensorTerrariumParam
    await svc.fetchLatest('string-terra');
    await svc.fetchLatest({ sensor_id: 'pi-sensor-id' });
  });

  test('adaptHistoryToV2Async and filterSensorHistoryForWindowAsync bounded batch and fallback behavior', async () => {
    let yields = 0;
    const yieldFn = jest.fn(async () => { yields++; });

    // 1. adaptHistoryToV2Async with already-V2 structure (with provenance)
    const v2Input = {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ series_id: 'b-series', name: 'B' }, { series_id: 'a-series', name: 'A' }],
      rows: [{ timestamp: '2026-08-23T12:00:00Z', readings: {} }],
      source_exclusion_provenance: [{ reason: 'unparseable_time', count: 2, scope: { type: 'report' }, source_stage: 'server' }]
    };
    const v2Res = await adaptHistoryToV2Async(v2Input, { yieldEventLoop: yieldFn });
    expect(v2Res.contract_version).toBe('sensor-telemetry-v2');
    expect(v2Res.probe_series[0].series_id).toBe('a-series');
    expect(v2Res.source_exclusion_provenance).toHaveLength(1);
    expect(yieldFn).toHaveBeenCalled();

    // 2. adaptHistoryToV2Async with already-V2 structure without provenance
    const v2NoProv = await adaptHistoryToV2Async({
      contract_version: 'sensor-telemetry-v2',
      probe_series: []
    });
    expect(v2NoProv.source_exclusion_provenance).toBeUndefined();

    // Sync adaptHistoryToV2 with provenance on both branches
    const syncV2Prov = adaptHistoryToV2({
      contract_version: 'sensor-telemetry-v2',
      probe_series: [],
      source_exclusion_provenance: [{ reason: 'unparseable_time', count: 1, scope: { type: 'report' }, source_stage: 'test' }]
    });
    expect(syncV2Prov.source_exclusion_provenance).toHaveLength(1);
    const syncRawProv = adaptHistoryToV2({
      rows: [],
      source_exclusion_provenance: [{ reason: 'unparseable_time', count: 1, scope: { type: 'report' }, source_stage: 'test' }]
    });
    expect(syncRawProv.source_exclusion_provenance).toHaveLength(1);

    // 3. adaptHistoryToV2Async with raw rows and batchSize triggering multiple yields
    const rawRows = [
      null,
      { timestamp: '2026-08-23T12:00:00Z', probes: { Upper: { temp_c: 24 } } },
      { timestamp: '2026-08-23T12:05:00Z', probes: { Upper: { temp_c: 25 } } },
      { timestamp: '2026-08-23T12:10:00Z', probes: { Upper: { temp_c: 26 } } }
    ];
    const adaptedRaw = await adaptHistoryToV2Async({
      rows: rawRows,
      probe_series: [null, { series_id: 's-upper', recorded_label: 'Upper', name: 'Upper' }],
      source_exclusion_provenance: [{ reason: 'unparseable_time', count: 1, scope: { type: 'report' }, source_stage: 'pi' }]
    }, {
      allowLegacy: true,
      batchSize: 1,
      yieldEventLoop: yieldFn,
      nextCursor: 'fallback-cur'
    });
    expect(adaptedRaw.rows).toHaveLength(3);
    expect(adaptedRaw.probe_series).toHaveLength(1);
    expect(adaptedRaw.source_exclusion_provenance).toHaveLength(1);

    // 3b. adaptHistoryToV2Async with direct array input and without provenance
    const adaptedArray = await adaptHistoryToV2Async(rawRows, {
      allowLegacy: true,
      nextCursor: 'arr-cur'
    });
    expect(adaptedArray.rows).toHaveLength(3);
    expect(adaptedArray.next_cursor).toBe('arr-cur');
    expect(adaptedArray.source_exclusion_provenance).toBeUndefined();

    // 3c. adaptHistoryToV2Async with empty object (no rows property)
    const adaptedEmptyObj = await adaptHistoryToV2Async({});
    expect(adaptedEmptyObj.rows).toEqual([]);

    // 3d. adaptHistoryToV2Async with nextCursor on historyData, and probe_series descriptors with name or series_id only
    const adaptedWithNext = await adaptHistoryToV2Async({
      nextCursor: 'hist-next-cur',
      rows: [],
      probe_series: [
        { series_id: 's-no-rec', name: 'Name Only' },
        { series_id: 's-id-only' }
      ]
    });
    expect(adaptedWithNext.next_cursor).toBe('hist-next-cur');
    expect(adaptedWithNext.probe_series).toHaveLength(2);

    // 4. filterSensorHistoryForWindowAsync with invalid window / envelope
    expect(await filterSensorHistoryForWindowAsync(null, null)).toBeNull();
    expect(await filterSensorHistoryForWindowAsync({ rows: [] }, { start_ms: NaN, end_ms: 100 })).toEqual({ rows: [] });
    expect(await filterSensorHistoryForWindowAsync({}, { start_ms: 1000, end_ms: 2000 })).toEqual([]);

    // 5. filterSensorHistoryForWindowAsync with rows envelope and batching
    const win = { start_ms: 1000, end_ms: 3000 };
    const envelope = {
      contract_version: 'sensor-telemetry-v2',
      rows: [
        { timestamp: 500 },
        { timestamp: 1500 },
        { timestamp: 2500 },
        { timestamp: 3000 },
        { timestamp: 3500 }
      ]
    };
    const filteredEnv = await filterSensorHistoryForWindowAsync(envelope, win, {
      includeEndBoundary: true,
      batchSize: 2,
      yieldEventLoop: yieldFn
    });
    expect(filteredEnv.rows).toHaveLength(3);
    expect(filteredEnv.rows.map(r => r.timestamp)).toEqual([1500, 2500, 3000]);

    // 6. filterSensorHistoryForWindowAsync with raw array and boundary exclusions
    const rawFiltered = await filterSensorHistoryForWindowAsync([
      { timestamp: 500 },
      { timestamp: 1000 },
      { timestamp: 1500 },
      { timestamp: 3000 },
      { timestamp: 'invalid' },
      { timestamp: 3500 }
    ], win);
    expect(rawFiltered).toHaveLength(2); // 1000 and 1500 (500 < 1000, 3000 excluded because includeEnd is false, 3500 > 3000)

    const rawFilteredIncl = await filterSensorHistoryForWindowAsync([
      { timestamp: 1000 },
      { timestamp: 3000 }
    ], win, { includeEndBoundary: true });
    expect(rawFilteredIncl).toHaveLength(2);

    // 6b. filterSensorHistoryForWindow sync with invalid timestamp and non-inclusive end
    const { filterSensorHistoryForWindow } = require('../lib/sensor-trends');
    const syncFiltered = filterSensorHistoryForWindow([
      { timestamp: 500 },
      { timestamp: 1000 },
      { timestamp: 3000 },
      { timestamp: 'bad' }
    ], win);
    expect(syncFiltered).toHaveLength(1); // only 1000

    const syncFilteredIncl = filterSensorHistoryForWindow([
      { timestamp: 1000 },
      { timestamp: 3000 }
    ], win, { includeEndBoundary: true });
    expect(syncFilteredIncl).toHaveLength(2);

    // 7. aggregateSensorTrends gradient calculation with multi-probe readings at same timestamp
    const gradTrends = aggregateSensorTrends({
      rows: [
        { timestamp: '2026-08-23T12:00:00Z', probes: { p1: { temp_c: 20, humidity_pct: 50 }, p2: { temp_c: 24, humidity_pct: 60 } } }
      ]
    });
    expect(gradTrends.buckets[0].temp_gradient_c).toBe(4);
    expect(gradTrends.buckets[0].humidity_spread_pct).toBe(10);

    const { createTrendWindowResolver } = require('../lib/trend-window');
    const resolver = createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => Date.parse('2026-06-19T14:30:00.000Z') });
    const winForGrad = resolver.resolve({ range: '1d', asOf: '2026-06-19T14:30:00.000Z' });
    const { aggregateSensorTrendsForWindow } = require('../lib/sensor-trends');
    const gradWinTrends = aggregateSensorTrendsForWindow(
      {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [
          { series_id: 'series-top', name: 'Top', recorded_label: 'Top' },
          { series_id: 'series-low', name: 'Low', recorded_label: 'Low' }
        ],
        rows: [
          {
            observed_at_utc: '2026-06-19T10:00:00.000Z',
            readings: {
              'series-top': { temp_c: 24, humidity_pct: null },
              'series-low': { temp_c: null, humidity_pct: 50 }
            }
          },
          {
            observed_at_utc: '2026-06-19T10:05:00.000Z',
            readings: {
              'series-top': { temp_c: 24, humidity_pct: 60 },
              'series-low': { temp_c: 20, humidity_pct: 50 }
            }
          }
        ]
      },
      [],
      winForGrad,
      { format: 'v2', terrariumId: 'primary', allowLegacy: true }
    );
    expect(gradWinTrends.buckets.some(b => b.temp_gradient_c === 4 && b.humidity_spread_pct === 10)).toBe(true);
  });
});
