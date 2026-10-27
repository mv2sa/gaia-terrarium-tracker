'use strict';

const express = require('express');
const request = require('supertest');
const { createSensorAssignmentBrowserService } = require('../lib/services/sensor-assignment-browser');
const { createSensorAssignmentBrowserRouter } = require('../routes/sensor-assignment-browser');
const {
  buildV2Document
} = require('./helpers/sensor-logical-v2-domain-fixture');
const {
  importConfirmationCodeV2,
  importOperationId
} = require('../lib/sensor-logical-series-v2-canonical');

const OPERATION_ID = '11111111-1111-4111-8111-111111111111';
const SERIES_ID = 'series-11111111-1111-4111-8111-111111111111';

function mounted(service, purposeEditEnabled = false) {
  const app = express();
  app.use('/api/sensors/logical-series/import', express.raw({ limit: '1mb', type: () => true }));
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { user: { id: 'owner-1' } }; next(); });
  app.use(createSensorAssignmentBrowserRouter({
    service,
    runtimeSchema: 'v10',
    assignmentControlsEnabled: true,
    purposeEditEnabled
  }));
  return app;
}

function purposeBody(purpose = 'Basking zone') {
  return {
    operation_id: OPERATION_ID,
    base_purpose_version: 1,
    purpose
  };
}

describe('V10 sensor assignment browser integration', () => {
  test('map headers and logical list expose independent Purpose capability and explicit projection v2', async () => {
    const service = {
      list: jest.fn(() => []),
      listLogicalSeries: jest.fn(version => ({ contract_version: `sensor-logical-series-browser-v${version}`, series: [] }))
    };
    let response = await request(mounted(service, false)).get('/api/sensors/map');
    expect(response.headers).toMatchObject({
      'cache-control': 'no-store',
      'x-sensor-logical-series': 'available',
      'x-sensor-assignment-controls': 'enabled',
      'x-sensor-purpose-edit': 'disabled'
    });
    response = await request(mounted(service, true)).get('/api/sensors/map');
    expect(response.headers['x-sensor-purpose-edit']).toBe('enabled');

    response = await request(mounted(service)).get('/api/sensors/logical-series');
    expect(response.body.contract_version).toBe('sensor-logical-series-browser-v1');
    expect(response.headers['x-sensor-purpose-edit']).toBe('disabled');
    expect(service.listLogicalSeries).toHaveBeenLastCalledWith(1);
    expect(createSensorAssignmentBrowserService({ withAssignmentRequest: fn => fn(service) }).listLogicalSeries())
      .toMatchObject({ contract_version: 'sensor-logical-series-browser-vundefined' });
    response = await request(mounted(service)).get('/api/sensors/logical-series?format=v2');
    expect(response.body.contract_version).toBe('sensor-logical-series-browser-v2');
    expect(service.listLogicalSeries).toHaveBeenLastCalledWith(2);
    expect((await request(mounted(service, true)).get('/api/sensors/logical-series?format=v2')).headers['x-sensor-purpose-edit']).toBe('enabled');
    expect((await request(mounted(service)).get('/api/sensors/logical-series?format=v3')).body)
      .toEqual({ code: 'SENSOR_LOGICAL_PROJECTION_VERSION_INVALID' });

    const v9App = express();
    v9App.use(createSensorAssignmentBrowserRouter({ service, runtimeSchema: 'v9' }));
    const unavailableV2 = await request(v9App).get('/api/sensors/logical-series?format=v2');
    expect(unavailableV2.status).toBe(400);
    expect(unavailableV2.body).toEqual({ code: 'SENSOR_LOGICAL_PROJECTION_V2_UNAVAILABLE' });
    expect((await request(v9App).get('/api/sensors/logical-series')).headers['x-sensor-purpose-edit']).toBe('unavailable');
  });

  test('Purpose route is independently disabled, then forwards exact Owner input and maps conflicts', async () => {
    const updatePurpose = jest.fn(input => ({
      contract_version: 'sensor-logical-purpose-update-result-v1',
      operation_id: input.operation_id,
      series_id: input.series_id,
      purpose: input.purpose,
      purpose_version: 2,
      result: 'updated',
      replayed: false
    }));
    const audit = jest.fn();
    const withAssignmentRequest = fn => fn({ updatePurpose });
    const disabled = createSensorAssignmentBrowserService({
      runtimeSchema: 'v10', purposeEditEnabled: false, controlsEnabled: true, withAssignmentRequest
    });
    let response = await request(mounted(disabled, false)).post(`/api/sensors/logical-series/${SERIES_ID}/purpose`).send(purposeBody());
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ code: 'SENSOR_LOGICAL_PURPOSE_DISABLED', retryable: true });
    expect(updatePurpose).not.toHaveBeenCalled();

    const enabled = createSensorAssignmentBrowserService({
      runtimeSchema: 'v10', purposeEditEnabled: true, controlsEnabled: true,
      withAssignmentRequest, audit
    });
    response = await request(mounted(enabled, true)).post(`/api/sensors/logical-series/${SERIES_ID}/purpose`).send(purposeBody());
    expect(response.status).toBe(200);
    expect(updatePurpose).toHaveBeenCalledWith({ contract_version: 'sensor-logical-purpose-update-v1', ...purposeBody(), series_id: SERIES_ID });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      event: 'sensor_logical_series_purpose_updated', actorUserId: 'owner-1',
      operationId: OPERATION_ID, seriesId: SERIES_ID,
      requestHash: expect.stringMatching(/^[0-9a-f]{64}$/)
    }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain('Basking zone');
    expect(enabled.updatePurpose(SERIES_ID, {
      purpose: 'Basking zone', base_purpose_version: 1, operation_id: OPERATION_ID
    }, 'owner-1')).toMatchObject({ result: 'updated' });
    for (const invalid of [null, {}, [], { ...purposeBody(), extra: true }, { contract_version: 'sensor-logical-purpose-update-v1', ...purposeBody() }]) {
      expect(() => enabled.updatePurpose(SERIES_ID, invalid, 'owner-1')).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' })
      );
    }
    updatePurpose.mockImplementationOnce(() => { throw Object.assign(new Error('stale'), { code: 'SENSOR_LOGICAL_PURPOSE_STALE_VERSION' }); });
    expect((await request(mounted(enabled, true)).post(`/api/sensors/logical-series/${SERIES_ID}/purpose`).send(purposeBody())).status).toBe(409);

    const v9 = createSensorAssignmentBrowserService({ runtimeSchema: 'v9', purposeEditEnabled: true });
    expect(() => v9.updatePurpose(SERIES_ID, purposeBody())).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_V10_REQUIRED' })
    );
  });

  test('current export requires explicit v2 and rejects downgrade and old runtime selection', async () => {
    const exportLogicalSeriesMetadataV2 = jest.fn(() => ({ format: 'gaia-sensor-logical-series', version: 2 }));
    const service = createSensorAssignmentBrowserService({
      runtimeSchema: 'v10', controlsEnabled: true,
      withAssignmentRequest: fn => fn({ exportLogicalSeriesMetadataV2 })
    });
    expect(() => service.exportLogicalMetadata()).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_FORMAT_REQUIRED' }));
    expect(() => service.exportLogicalMetadata('v1')).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_FORMAT_UNSUPPORTED' }));
    expect(service.exportLogicalMetadata('v2')).toEqual({ format: 'gaia-sensor-logical-series', version: 2 });
    const response = await request(mounted(service)).get('/api/sensors/logical-series/export?format=v2');
    expect(response.status).toBe(200);
    expect(response.headers['content-disposition']).toContain('gaia-sensor-logical-series.json');

    const v9 = createSensorAssignmentBrowserService({ runtimeSchema: 'v9' });
    expect(() => v9.exportLogicalMetadata('v2')).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_V10_REQUIRED' }));
    expect(() => v9.exportLogicalMetadata('v3')).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_FORMAT_UNSUPPORTED' }));
  });

  test('V10 preview/apply derive one import identity, use maintenance, and audit hashes only', async () => {
    const document = buildV2Document({ seriesSpecs: [] });
    const maintenance = jest.fn((_identity, callback) => callback());
    const preview = jest.fn(() => ({ contract_version: 'sensor-logical-series-import-preview-v2', result: 'no_change' }));
    const apply = jest.fn(() => ({ contract_version: 'sensor-logical-series-import-v2', result: 'no_change' }));
    const audit = jest.fn();
    const service = createSensorAssignmentBrowserService({
      runtimeSchema: 'v10', controlsEnabled: true, withLogicalImportMaintenance: maintenance,
      validateTerrarium: () => true, audit,
      withAssignmentRequest: fn => fn({
        previewLogicalSeriesMetadataV10: preview,
        applyLogicalSeriesMetadataV10: apply
      })
    });
    expect(service.previewLogicalMetadata(document.bytes)).toMatchObject({ result: 'no_change' });
    expect(maintenance).toHaveBeenLastCalledWith({
      operationId: importOperationId(document.sha256), documentSha256: document.sha256, archiveVersion: 2
    }, expect.any(Function));
    const body = {
      document: document.value,
      document_sha256: document.sha256,
      confirmation_code: importConfirmationCodeV2(document.sha256)
    };
    expect(service.applyLogicalMetadata(body, 'owner-1')).toMatchObject({ result: 'no_change' });
    expect(apply).toHaveBeenCalledWith(body, expect.any(Function));
    expect(audit).toHaveBeenCalledWith({
      event: 'sensor_logical_series_imported', actorUserId: 'owner-1', outcome: 'success',
      operationId: importOperationId(document.sha256), documentSha256: document.sha256
    });
    expect(JSON.stringify(audit.mock.calls)).not.toMatch(/purpose|terrarium|producer|path/i);

    const routeResponse = await request(mounted(service)).post('/api/sensors/logical-series/import/preview')
      .set('Content-Type', 'application/octet-stream').send(document.bytes);
    expect(routeResponse.status).toBe(200);
    expect(preview).toHaveBeenCalled();
  });

  test('current default service admits v1 documents through V10 maintenance and never stages old DB imports', () => {
    const { canonicalBytes, sha256 } = require('../lib/sensor-logical-series-canonical');
    const payload = { format: 'gaia-sensor-logical-series', version: 1, generated_at: '2026-10-25T00:00:00.000Z', source_schema: 9, series: [], name_events: [], rename_requests: [], name_reservations: [], memberships: [] };
    const document = { ...payload, document_sha256: sha256(canonicalBytes(payload)) };
    const maintenance = jest.fn((_identity, callback) => callback());
    const preview = jest.fn(() => ({ result: 'no_change' }));
    const apply = jest.fn(() => ({ result: 'no_change' }));
    const service = createSensorAssignmentBrowserService({
      controlsEnabled: true, withLogicalImportMaintenance: maintenance,
      withAssignmentRequest: callback => callback({ previewLogicalSeriesMetadataV10: preview, applyLogicalSeriesMetadataV10: apply })
    });
    expect(service.previewLogicalMetadata(canonicalBytes(document))).toEqual({ result: 'no_change' });
    const body = { document, document_sha256: document.document_sha256, confirmation_code: importConfirmationCodeV2(document.document_sha256) };
    expect(service.applyLogicalMetadata(body)).toEqual({ result: 'no_change' });
    expect(maintenance).toHaveBeenCalledWith({ operationId: importOperationId(document.document_sha256), documentSha256: document.document_sha256, archiveVersion: 1 }, expect.any(Function));
    expect(preview).toHaveBeenCalledWith(canonicalBytes(document), undefined);
    expect(apply).toHaveBeenCalledWith(body, undefined);
    const disabled = createSensorAssignmentBrowserService({ controlsEnabled: false });
    expect(() => disabled.previewLogicalMetadata(canonicalBytes(document))).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE' }));
    expect(() => disabled.applyLogicalMetadata(body)).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE' }));
  });

  test('service fails closed when V10 domains or maintenance are absent and router validates V10 flags', () => {
    const requestScope = fn => fn({});
    const service = createSensorAssignmentBrowserService({
      runtimeSchema: 'v10', controlsEnabled: true, purposeEditEnabled: true,
      withAssignmentRequest: requestScope
    });
    expect(() => service.listLogicalSeries(2)).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE' }));
    expect(() => service.updatePurpose(SERIES_ID, purposeBody())).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_V10_REQUIRED' }));
    expect(() => service.exportLogicalMetadata('v2')).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_V10_REQUIRED' }));
    const document = buildV2Document({ seriesSpecs: [] });
    expect(() => service.previewLogicalMetadata(document.bytes)).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_UNAVAILABLE' }));
    expect(() => service.applyLogicalMetadata({ document: document.value })).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_UNAVAILABLE' }));

    const maintenance = (_identity, callback) => callback();
    const missingPreview = createSensorAssignmentBrowserService({ runtimeSchema: 'v10', controlsEnabled: true, withLogicalImportMaintenance: maintenance, withAssignmentRequest: requestScope });
    expect(() => missingPreview.previewLogicalMetadata(document.bytes)).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_V10_REQUIRED' }));
    expect(() => missingPreview.applyLogicalMetadata({ document: document.value })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_V10_REQUIRED' }));
    expect(() => createSensorAssignmentBrowserRouter({ runtimeSchema: 'v10', purposeEditEnabled: '1' })).toThrow(
      expect.objectContaining({ code: 'SENSOR_PURPOSE_EDIT_FLAG_INVALID' })
    );
  });

  test('V10 Purpose and import audit failures are reported after commit without leaking raw metadata', () => {
    const document = buildV2Document({ seriesSpecs: [] });
    const errors = [];
    const service = createSensorAssignmentBrowserService({
      runtimeSchema: 'v10', controlsEnabled: true, purposeEditEnabled: true,
      withLogicalImportMaintenance: (_identity, callback) => callback(),
      withAssignmentRequest: fn => fn({
        updatePurpose: input => ({ ...input, purpose_version: 2, result: 'updated', replayed: false }),
        applyLogicalSeriesMetadataV10: () => ({ result: 'no_change' })
      }),
      audit: () => { throw new Error('audit unavailable'); },
      onAuditError: (error, fields) => errors.push({ error, fields })
    });
    service.updatePurpose(SERIES_ID, purposeBody(), 'owner-1');
    service.applyLogicalMetadata({
      document: document.value,
      document_sha256: document.sha256,
      confirmation_code: importConfirmationCodeV2(document.sha256)
    }, 'owner-1');
    expect(errors).toHaveLength(2);
    expect(errors.map(item => item.fields.event)).toEqual([
      'sensor_logical_series_purpose_updated', 'sensor_logical_series_imported'
    ]);
    expect(JSON.stringify(errors.map(item => item.fields))).not.toContain('Basking zone');
  });
});
