'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createSensorsRouter } = require('../routes/sensors');
const { createSensorsService } = require('../lib/services/sensors');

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

describe('sensor metadata isolation, history, and assignment staging', () => {
  test('routes handle invalid queries, missing caches, and error fallbacks', async () => {
    const tPaths = { terrarium: { id: 'primary', sensor_id: 'pi-primary' }, terrariumId: 'primary', sensorsDir: '/tmp/sensors-dir' };
    const mockSensorsService = {
      fetchHistory: jest.fn().mockRejectedValue(Object.assign(new Error('fail'), { code: 'SENSOR_QUERY_PAGE_INVALID' })),
      checkHistoryPresence: jest.fn().mockRejectedValue(Object.assign(new Error('unavail'), { code: 'SENSOR_HISTORY_UNAVAILABLE' }))
    };
    const router = createSensorsRouter({
      piClient: { getJson: jest.fn().mockRejectedValue(new Error('network offline')) },
      piOfflinePayload: (msg) => ({ error: msg || 'offline' }),
      getSensorTerrariumParam: t => t.id,
      sensorHistorySource: 'server',
      sensorsService: mockSensorsService,
      logger: { error: jest.fn(), log: jest.fn() }
    });

    const badDateRes = await mountedApp(router, tPaths).get('/api/sensors/history?date=invalid');
    expect(badDateRes.status).toBe(400);

    const failPageRes = await mountedApp(router, tPaths).get('/api/sensors/history?date=2026-08-23');
    expect(failPageRes.status).toBe(400);

    const offlineLatest = await mountedApp(router, tPaths).get('/api/sensors/latest');
    expect(offlineLatest.status).toBe(503);

    const presenceErr = await mountedApp(router, tPaths).post('/api/sensors/history/exists').send({});
    expect(presenceErr.status).toBe(503);
  });

  test('fetchAllCanonicalHistory unions multi-page probe series and detects conflicts', async () => {
    const { createSensorsService } = require('../lib/services/sensors');

    const eventsSet1 = [
      { observed_at_utc: '2026-08-23T10:00:00.000Z', rowid: 1, event_type: 'reading', label: 'upper', raw_unit: 'C', raw_value: 26.0, producer_id: 'prod-1' },
      { observed_at_utc: '2026-08-23T11:00:00.000Z', rowid: 2, event_type: 'reading', label: 'lower', raw_unit: 'C', raw_value: 22.0, producer_id: 'prod-2' }
    ];

    const mockCanonicalReader = {
      listEvents: jest.fn(async ({ cursor }) => {
        const startIndex = cursor ? eventsSet1.findIndex(e => e.observed_at_utc === cursor.observedAtUtc && e.rowid === cursor.rowid) + 1 : 0;
        const rows = eventsSet1.slice(startIndex, startIndex + 1);
        const hasMore = startIndex + 1 < eventsSet1.length;
        const nextCursor = hasMore ? { observedAtUtc: rows[0].observed_at_utc, rowid: rows[0].rowid } : null;
        return { rows, nextCursor };
      })
    };

    const resolver = {
      resolveDescriptor: jest.fn(({ producerId, recordedLabel }) => {
        if (producerId === 'prod-1' || recordedLabel === 'upper') {
          return { series_id: 'series-1', name: 'Upper Canopy', purpose: 'Basking', recorded_label: 'upper', metadata_status: 'resolved' };
        }
        if (producerId === 'prod-2' || recordedLabel === 'lower') {
          return { series_id: 'series-2', name: 'Lower Floor', purpose: 'Substrate', recorded_label: 'lower', metadata_status: 'resolved' };
        }
        return { series_id: 'legacy-unk', name: recordedLabel, purpose: null, recorded_label: recordedLabel, metadata_status: 'legacy_unresolved' };
      })
    };

    const service = createSensorsService({
      canonicalPageReader: mockCanonicalReader,
      logicalSeriesResolver: resolver,
      selectedSource: 'server'
    });

    const onProgress = jest.fn();
    const fullHistory = await service.fetchAllCanonicalHistory('terra', '2026-08-23T00:00:00.000Z', '2026-08-23T23:59:59.000Z', { format: 'v2', onProgress });
    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ currentTimestamp: '2026-08-23T11:00:00.000Z', rowCount: 2 }));
    expect(fullHistory.probe_series).toHaveLength(2);
    expect(fullHistory.probe_series[0].name).toBe('Lower Floor');
    expect(fullHistory.probe_series[1].name).toBe('Upper Canopy');
    expect(fullHistory.rows).toHaveLength(2);

    // Conflict detection across pages
    const eventsConflict = [
      { observed_at_utc: '2026-08-23T10:00:00.000Z', rowid: 1, event_type: 'reading', label: 'upper', raw_unit: 'C', raw_value: 26.0, producer_id: 'prod-1' },
      { observed_at_utc: '2026-08-23T11:00:00.000Z', rowid: 2, event_type: 'reading', label: 'upper-conflict', raw_unit: 'C', raw_value: 27.0, producer_id: 'prod-conflict' }
    ];

    const conflictingReader = {
      listEvents: jest.fn(async ({ cursor }) => {
        const startIndex = cursor ? eventsConflict.findIndex(e => e.observed_at_utc === cursor.observedAtUtc && e.rowid === cursor.rowid) + 1 : 0;
        const rows = eventsConflict.slice(startIndex, startIndex + 1);
        const hasMore = startIndex + 1 < eventsConflict.length;
        const nextCursor = hasMore ? { observedAtUtc: rows[0].observed_at_utc, rowid: rows[0].rowid } : null;
        return { rows, nextCursor };
      })
    };
    const conflictingResolver = {
      resolveDescriptor: jest.fn(({ producerId }) => {
        if (producerId === 'prod-1') return { series_id: 'series-1', name: 'Upper Canopy', purpose: 'Basking', recorded_label: 'upper', metadata_status: 'resolved' };
        return { series_id: 'series-1', name: 'Conflicting Name', purpose: 'Basking', recorded_label: 'upper', metadata_status: 'resolved' };
      })
    };
    const conflictService = createSensorsService({
      canonicalPageReader: conflictingReader,
      logicalSeriesResolver: conflictingResolver,
      selectedSource: 'server'
    });

    await expect(conflictService.fetchAllCanonicalHistory('terra', '2026-08-23T00:00:00.000Z', '2026-08-23T23:59:59.000Z', { format: 'v2' })).rejects.toThrow(
      expect.objectContaining({ code: 'SENSOR_HISTORY_SERIES_CONFLICT' })
    );
  });

  test('V1 document admission through current V10 maintenance succeeds and preserves pending file absence', () => {
    const { createSensorAssignmentBrowserService } = require('../lib/services/sensor-assignment-browser');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-stage-test-'));
    const authorityDir = path.join(root, 'authority');
    fs.mkdirSync(authorityDir, { mode: 0o700 });

    const applyLogicalSeriesMetadataV10 = jest.fn(() => ({ status: 'applied', replayed: false }));
    const domain = { applyLogicalSeriesMetadataV10 };
    const withLogicalImportMaintenance = jest.fn((metadata, fn) => fn());
    const withAssignmentRequest = jest.fn(fn => fn(domain));

    const browserService = createSensorAssignmentBrowserService({
      withAssignmentRequest,
      withLogicalImportMaintenance,
      runtimeSchema: 'v10',
      controlsEnabled: true,
      authorityDir,
      fs,
      path,
      validateTerrarium: id => id === 'primary'
    });

    const doc = {
      format: 'gaia-sensor-logical-series',
      version: 1,
      generated_at: new Date(100).toISOString(),
      source_schema: 9,
      series: [],
      name_events: [],
      rename_requests: [],
      name_reservations: [],
      memberships: []
    };
    const docWithHash = {
      ...doc,
      document_sha256: require('../lib/sensor-logical-series-canonical').sha256(
        require('../lib/sensor-logical-series-canonical').canonicalBytes(doc)
      )
    };

    const confirmation = require('../lib/sensor-logical-series-v2-canonical').importConfirmationCodeV2(docWithHash.document_sha256);
    const res = browserService.applyLogicalMetadata({ document: docWithHash, document_sha256: docWithHash.document_sha256, confirmation_code: confirmation });
    expect(res.status).toBe('applied');
    expect(withLogicalImportMaintenance).toHaveBeenCalled();
    expect(applyLogicalSeriesMetadataV10).toHaveBeenCalled();

    // In current V10 runtime, pending files are never written to disk
    const pendingFile = path.join(authorityDir, 'pending-logical-series-import-v1.json');
    expect(fs.existsSync(pendingFile)).toBe(false);

    fs.rmSync(root, { recursive: true, force: true });
  });

  test('apply guards controls-disabled and missing coordinator', () => {
    const { createSensorAssignmentBrowserService } = require('../lib/services/sensor-assignment-browser');

    const disabled = createSensorAssignmentBrowserService({ controlsEnabled: false });
    expect(() => disabled.applyLogicalMetadata({})).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE' }));

    const doc = {
      format: 'gaia-sensor-logical-series',
      version: 1,
      generated_at: new Date(100).toISOString(),
      source_schema: 9,
      series: [],
      name_events: [],
      rename_requests: [],
      name_reservations: [],
      memberships: []
    };
    const docWithHash = {
      ...doc,
      document_sha256: require('../lib/sensor-logical-series-canonical').sha256(
        require('../lib/sensor-logical-series-canonical').canonicalBytes(doc)
      )
    };

    const missingCoord = createSensorAssignmentBrowserService({ controlsEnabled: true, runtimeSchema: 'v10', withAssignmentRequest: jest.fn() });
    expect(() => missingCoord.applyLogicalMetadata({ document: docWithHash })).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_UNAVAILABLE' }));
  });
});
