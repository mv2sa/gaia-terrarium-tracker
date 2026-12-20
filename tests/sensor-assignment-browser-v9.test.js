'use strict';

const express=require('express');const request=require('supertest');const {createSensorAssignmentBrowserService}=require('../lib/services/sensor-assignment-browser');const {createSensorAssignmentBrowserRouter}=require('../routes/sensor-assignment-browser');
const uuid='01234567-89ab-4cde-8123-456789abcdef',hash='a'.repeat(64),probe={channel:0,terrarium:'ambient',label:'Room'},body={operation_id:uuid,node_id:'node',base_version:hash,intent:'start_fresh',history_policy:'preserve',probes:[probe],reset_scopes:[{terrarium:'ambient',label:'Room'}],confirm_remove_all:false};
const validTerrarium = id => ['terra', 'ambient'].includes(id);
const browserDefaults = { validateTerrarium: validTerrarium };
function app(service,runtimeSchema='v10',assignmentControlsEnabled){
  const app=express();
  app.use('/api/sensors/logical-series/import', express.raw({ limit: '1mb', type: () => true }));
  app.use(express.json());
  app.use((err, req, res, next) => {
    if (err && (req.originalUrl || req.path || '').startsWith('/api/sensors/logical-series/import')) {
      res.set('Cache-Control', 'no-store');
      return res.status(400).json({ code: err.type === 'entity.too.large' || err.status === 413 ? 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' : 'SENSOR_LOGICAL_IMPORT_INVALID' });
    }
    next(err);
  });
  app.use((req,_res,next)=>{req.auth={user:{id:'owner'}};next();});
  app.use(createSensorAssignmentBrowserRouter({service,runtimeSchema,assignmentControlsEnabled}));
  app.use((_req,res)=>res.status(418).json({legacy:true}));
  return app;
}


// Historical filename: current V10 execution still admits canonical V1 documents.
describe('current logical series browser routes & service', () => {
  test('browser service and routes for logical-series, rename, assign, reassign, move, and companion archive with no-store', async () => {
    const seriesId = 'series-' + uuid;
    const domain = {
      listNodeMaps: jest.fn(() => [{ node_id: 'node', probes: [probe] }]),
      listLogicalSeries: jest.fn(() => ({ contract_version: 'sensor-logical-series-browser-v1', series: [{ series_id: seriesId, name: 'Warm Side' }] })),
      renameLogicalSeries: jest.fn(() => ({ operation_id: uuid, series_id: seriesId, name: 'Basking Zone', name_version: 2, result: 'renamed' })),
      assign: jest.fn(() => ({ operation_id: uuid, result: 'transition', series_id: seriesId, name: 'New Sensor', purpose: 'Ambient' })),
      reassign: jest.fn(() => ({ operation_id: uuid, result: 'transition', series_id: seriesId, name: 'Reassigned', purpose: 'Warm' })),
      moveDestination: jest.fn(() => ({ operation_id: uuid, result: 'transition', series_id: seriesId, name: 'Moved', purpose: 'Cool' })),
      exportLogicalSeriesMetadataV2: jest.fn(() => ({ format: 'gaia-sensor-logical-series', version: 2, series: [] })),
      previewLogicalSeriesMetadataV10: jest.fn(() => ({ contract_version: 'sensor-logical-series-import-preview-v2', confirmation_code: '1234567890ab' })),
      applyLogicalSeriesMetadataV10: jest.fn(() => ({ contract_version: 'sensor-logical-series-import-v2', result: 'applied' }))
    };

    const authorityService = {
      beginMaintenance: jest.fn(() => ({ phase: 'draining' })),
      holdMaintenance: jest.fn(() => ({ phase: 'held' })),
      releaseMaintenance: jest.fn()
    };
    const withAssignmentRequest = jest.fn(fn => fn(domain, authorityService));
    const audit = jest.fn();
    const service = createSensorAssignmentBrowserService({
      withAssignmentRequest,
      withAssignmentReadOnlyRequest: withAssignmentRequest,
      authorityService,
      withLogicalImportMaintenance: (_metadata, callback) => {
        authorityService.beginMaintenance(); authorityService.holdMaintenance();
        try { return callback(); } finally { authorityService.releaseMaintenance(); }
      },
      runtimeSchema: 'v10',
      controlsEnabled: true,
      referenceZoneId: 'ambient',
      validateTerrarium: validTerrarium,
      audit
    });

    const instance = app(service, 'v10');

    // GET /api/sensors/map advertises logical-series capability without changing its array body.
    let res = await request(instance).get('/api/sensors/map');
    expect(res.status).toBe(200);
    expect(res.headers['x-sensor-logical-series']).toBe('available');
    expect(res.headers['x-sensor-assignment-controls']).toBe('disabled');
    expect(res.body).toEqual([{ node_id: 'node', probes: [probe] }]);

    // GET /api/sensors/logical-series
    res = await request(instance).get('/api/sensors/logical-series');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.contract_version).toBe('sensor-logical-series-browser-v1');

    // POST /api/sensors/logical-series/:seriesId/rename
    res = await request(instance).post(`/api/sensors/logical-series/${seriesId}/rename`).send({
      operation_id: uuid,
      base_name_version: 1,
      name: 'Basking Zone'
    });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.result).toBe('renamed');

    // POST /api/sensors/assign
    res = await request(instance).post('/api/sensors/assign').send({
      operation_id: uuid,
      node_id: 'node',
      base_version: hash,
      destination: { channel: 1, terrarium: 'terra', name: 'New Sensor', purpose: 'Ambient' }
    });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');

    // POST /api/sensors/reassign
    res = await request(instance).post('/api/sensors/reassign').send({
      operation_id: uuid,
      node_id: 'node',
      base_version: hash,
      source: { terrarium: 'ambient', label: 'Room' },
      destination: { channel: 0, terrarium: 'terra', name: 'Reassigned', purpose: 'Warm' },
      confirm_remove_all: false
    });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');

    // POST /api/sensors/move/destination
    res = await request(instance).post('/api/sensors/move/destination').send({
      operation_id: uuid,
      node_id: 'node',
      base_version: hash,
      series_id: seriesId,
      channel: 2,
      terrarium: 'terra',
      confirm_remove_all: false
    });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');

    // GET /api/sensors/logical-series/export
    res = await request(instance).get('/api/sensors/logical-series/export?format=v2');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-disposition']).toBe('attachment; filename="gaia-sensor-logical-series.json"');

    // Preview uses the current held-coordinator admission path for canonical V1 input.
    const emptyPayload = { format: 'gaia-sensor-logical-series', version: 1, generated_at: '2026-08-23T00:00:00.000Z', source_schema: 9, series: [], name_events: [], rename_requests: [], name_reservations: [], memberships: [] };
    const emptyDoc = { ...emptyPayload, document_sha256: require('../lib/sensor-logical-series-canonical').sha256(require('../lib/sensor-logical-series-canonical').canonicalBytes(emptyPayload)) };
    res = await request(instance).post('/api/sensors/logical-series/import/preview').send(emptyDoc);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(authorityService.beginMaintenance).toHaveBeenCalled();
    expect(authorityService.holdMaintenance).toHaveBeenCalled();
    expect(authorityService.releaseMaintenance).toHaveBeenCalled();

    // POST /api/sensors/logical-series/import/apply (mutating, holds maintenance)
    res = await request(instance).post('/api/sensors/logical-series/import/apply').send({
      document: emptyDoc,
      document_sha256: emptyDoc.document_sha256,
      confirmation_code: require('../lib/sensor-logical-series-canonical').importConfirmationCode(emptyDoc.document_sha256)
    });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(authorityService.beginMaintenance).toHaveBeenCalled();
    expect(authorityService.holdMaintenance).toHaveBeenCalled();
    expect(authorityService.releaseMaintenance).toHaveBeenCalled();

    // Verify audit logs NEVER contain raw name or purpose
    for (const [callArgs] of audit.mock.calls) {
      expect(callArgs.name).toBeUndefined();
      expect(callArgs.purpose).toBeUndefined();
    }
  });

  test('browser service fails closed when controls are disabled or coordinator is unavailable', async () => {
    // 1. Controls disabled
    const disabledService = createSensorAssignmentBrowserService({
      withAssignmentRequest: jest.fn(),
      runtimeSchema: 'v10',
      controlsEnabled: false
    });
    const disabledApp = app(disabledService, 'v10');

    let res = await request(disabledApp).post('/api/sensors/assign').send({});
    expect(res.status).toBe(503);

    res = await request(disabledApp).post('/api/sensors/reassign').send({});
    expect(res.status).toBe(503);

    res = await request(disabledApp).post('/api/sensors/move/destination').send({});
    expect(res.status).toBe(503);

    res = await request(disabledApp).post('/api/sensors/logical-series/series-1/rename').send({});
    expect(res.status).toBe(503);

    const payload = { format: 'gaia-sensor-logical-series', version: 1, generated_at: '2026-08-23T00:00:00.000Z', source_schema: 9, series: [], name_events: [], rename_requests: [], name_reservations: [], memberships: [] };
    const validDoc = { ...payload, document_sha256: require('../lib/sensor-logical-series-canonical').sha256(require('../lib/sensor-logical-series-canonical').canonicalBytes(payload)) };
    res = await request(disabledApp).post('/api/sensors/logical-series/import/preview').send(validDoc);
    expect(res.status).toBe(503);

    res = await request(disabledApp).post('/api/sensors/logical-series/import/apply').send({ document: validDoc, document_sha256: validDoc.document_sha256, confirmation_code: require('../lib/sensor-logical-series-canonical').importConfirmationCode(validDoc.document_sha256) });
    expect(res.status).toBe(503);

    // 2. Coordinator unavailable
    const noCoordService = createSensorAssignmentBrowserService({
      withAssignmentRequest: jest.fn(fn => fn({}, null)),
      withAssignmentReadOnlyRequest: jest.fn(fn => fn({}, null)),
      runtimeSchema: 'v10',
      controlsEnabled: true
    });
    const noCoordApp = app(noCoordService, 'v10');

    res = await request(noCoordApp).post('/api/sensors/logical-series/import/preview').send(validDoc);
    expect(res.status).toBe(503);

    res = await request(noCoordApp).post('/api/sensors/logical-series/import/apply').send({ document: validDoc, document_sha256: validDoc.document_sha256, confirmation_code: require('../lib/sensor-logical-series-canonical').importConfirmationCode(validDoc.document_sha256) });
    expect(res.status).toBe(503);
  });

  const destination = { channel: 1, terrarium: 'ambient', name: 'Room', purpose: 'Room air' };
  test.each([
    ['assign', 'assign', { destination }],
    ['reassign', 'reassign', { source: { terrarium: 'terra', label: 'Canopy' }, destination, confirm_remove_all: true }],
    ['move/destination', 'moveDestination', { series_id: `series-${uuid}`, channel: 1, terrarium: 'ambient' }]
  ])('%s provisions the reference zone only after fleet admission, before the mutation', async (path, method, fields) => {
    const order = [];
    const other = { node_id: 'node-b', node_version: 'b'.repeat(64), probes: [], unresolved_operation: { operation_id: 'competing', phase: 'requested' } };
    const mutation = jest.fn(() => { order.push(method); return { operation_id: uuid, result: 'transition' }; });
    const domain = {
      listNodeMaps() {
        order.push('fleet');
        return [{ node_id: 'node-a', node_version: hash, probes: [{ channel: 0, terrarium: 'terra', label: 'Canopy' }] }, other];
      },
      [method]: mutation
    };
    const service = createSensorAssignmentBrowserService({
      withAssignmentRequest: fn => fn(domain), controlsEnabled: true, referenceZoneId: 'ambient',
      validateTerrarium: id => id === 'terra',
      ensureReferenceZone: () => order.push('reference'), audit: () => order.push('audit')
    });
    const instance = app(service, 'v10', true);
    const payload = { operation_id: uuid, node_id: 'node-a', base_version: hash, ...fields };
    const submit = () => request(instance).post(`/api/sensors/${path}`).send(payload);
    const denied = await submit();
    expect(denied.status).toBe(409);
    expect(denied.body).toEqual({ code: 'SENSOR_ASSIGNMENT_OPERATION_CONFLICT' });
    expect(order).toEqual(['fleet']);
    expect(mutation).not.toHaveBeenCalled();
    other.unresolved_operation = null;
    const admitted = await submit();
    expect(admitted.status).toBe(201);
    expect(admitted.body).toEqual({ operation_id: uuid, result: 'transition' });
    expect(order).toEqual(['fleet', 'fleet', 'reference', method, 'audit']);
    expect(mutation).toHaveBeenCalledWith(payload);
  });

  test('validates assign, reassign, move, and rename inputs and handles validator branches and unavailable domain methods', async () => {
    let ensuredRef = 0;
    const mockValidator = jest.fn(id => {
      if (id === 'throw') throw new Error('validator failed');
      return id === 'valid';
    });

    const authorityService = {
      beginMaintenance: jest.fn(() => ({ phase: 'draining' })),
      holdMaintenance: jest.fn(() => ({ phase: 'held' })),
      releaseMaintenance: jest.fn()
    };

    // An admitted node without logical mutation methods must not provision a zone.
    const emptyDomain = { listNodeMaps: () => [{ node_id: 'node', node_version: hash, probes: [] }] };
    const service = createSensorAssignmentBrowserService({
      withAssignmentRequest: jest.fn(fn => fn(emptyDomain, authorityService)),
      withAssignmentReadOnlyRequest: jest.fn(fn => fn(emptyDomain, authorityService)),
      authorityService,
      withLogicalImportMaintenance: (_metadata, callback) => callback(),
      runtimeSchema: 'v10',
      controlsEnabled: true,
      referenceZoneId: 'ref-zone',
      ensureReferenceZone: () => { ensuredRef += 1; },
      validateTerrarium: mockValidator
    });

    const instance = app(service, 'v10');

    // 1. Rename invalid body & missing domain method
    let res = await request(instance).post('/api/sensors/logical-series/series-1/rename').send([]);
    expect(res.status).toBe(400);

    res = await request(instance).post('/api/sensors/logical-series/series-1/rename').send({ name: 'Valid' });
    expect(res.status).toBe(503);

    // 2. Assign invalid inputs, terrarium checks, ensureReferenceZone, and missing method
    res = await request(instance).post('/api/sensors/assign').send('invalid');
    expect(res.status).toBe(400);

    res = await request(instance).post('/api/sensors/assign').send([]);
    expect(res.status).toBe(400);

    res = await request(instance).post('/api/sensors/assign').send({ destination: 'invalid' });
    expect(res.status).toBe(400);

    res = await request(instance).post('/api/sensors/assign').send({ destination: { terrarium: 'throw' } });
    expect(res.status).toBe(503);

    res = await request(instance).post('/api/sensors/assign').send({ destination: { terrarium: 'unknown' } });
    expect(res.status).toBe(400);

    res = await request(instance).post('/api/sensors/assign').send({ node_id: 'node', destination: { terrarium: 'ref-zone' } });
    expect(res.status).toBe(503);
    expect(ensuredRef).toBe(0);

    // 3. Reassign invalid inputs, terrarium checks, ensureReferenceZone, and missing method
    res = await request(instance).post('/api/sensors/reassign').send('invalid');
    expect(res.status).toBe(400);

    res = await request(instance).post('/api/sensors/reassign').send([]);
    expect(res.status).toBe(400);

    res = await request(instance).post('/api/sensors/reassign').send({ destination: 'invalid' });
    expect(res.status).toBe(400);

    res = await request(instance).post('/api/sensors/reassign').send({ destination: { terrarium: 'throw' } });
    expect(res.status).toBe(503);

    res = await request(instance).post('/api/sensors/reassign').send({ destination: { terrarium: 'unknown' } });
    expect(res.status).toBe(400);

    res = await request(instance).post('/api/sensors/reassign').send({ node_id: 'node', destination: { terrarium: 'ref-zone' } });
    expect(res.status).toBe(503);
    expect(ensuredRef).toBe(0);

    // 4. Move destination invalid inputs, terrarium checks, ensureReferenceZone, and missing method
    res = await request(instance).post('/api/sensors/move/destination').send('invalid');
    expect(res.status).toBe(400);

    res = await request(instance).post('/api/sensors/move/destination').send([]);
    expect(res.status).toBe(400);

    res = await request(instance).post('/api/sensors/move/destination').send({ terrarium: 'throw' });
    expect(res.status).toBe(503);

    res = await request(instance).post('/api/sensors/move/destination').send({ terrarium: 'unknown' });
    expect(res.status).toBe(400);

    res = await request(instance).post('/api/sensors/move/destination').send({ node_id: 'node', terrarium: 'ref-zone' });
    expect(res.status).toBe(503);
    expect(ensuredRef).toBe(0);

    // 5. Route 404 status mapping
    const notFoundDomain = {
      renameLogicalSeries: () => { throw Object.assign(new Error('not found'), { code: 'SENSOR_LOGICAL_SERIES_NOT_FOUND' }); }
    };
    const notFoundService = createSensorAssignmentBrowserService({
      withAssignmentRequest: jest.fn(fn => fn(notFoundDomain, authorityService)),
      controlsEnabled: true
    });
    const notFoundApp = app(notFoundService, 'v10');
    res = await request(notFoundApp).post('/api/sensors/logical-series/series-missing/rename').send({ name: 'Valid' });
    expect(res.status).toBe(404);

    // 5. list, export, preview, apply missing domain methods
    res = await request(instance).get('/api/sensors/logical-series');
    expect(res.status).toBe(503);

    res = await request(instance).get('/api/sensors/logical-series/export?format=v2');
    expect(res.status).toBe(409);

    const emptyPayload = { format: 'gaia-sensor-logical-series', version: 1, generated_at: '2026-08-23T00:00:00.000Z', source_schema: 9, series: [], name_events: [], rename_requests: [], name_reservations: [], memberships: [] };
    const emptyDoc = { ...emptyPayload, document_sha256: require('../lib/sensor-logical-series-canonical').sha256(require('../lib/sensor-logical-series-canonical').canonicalBytes(emptyPayload)) };
    res = await request(instance).post('/api/sensors/logical-series/import/preview').send(emptyDoc);
    expect(res.status).toBe(409);

    res = await request(instance).post('/api/sensors/logical-series/import/apply').send({ document: emptyDoc, document_sha256: emptyDoc.document_sha256, confirmation_code: require('../lib/sensor-logical-series-v2-canonical').importConfirmationCodeV2(emptyDoc.document_sha256) });
    expect(res.status).toBe(409);
  });

  test('dedicated 1MiB parser rejects oversized and malformed bytes on import routes', async () => {
    const service = {
      previewLogicalMetadata: jest.fn(() => ({ status: 'previewed' })),
      applyLogicalMetadata: jest.fn(() => ({ status: 'applied' }))
    };
    const testApp = app(service, 'v10');

    // 1. Oversized body (> 1MiB) rejected with 400 SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED
    const bigBuffer = Buffer.alloc(1048577, 0x20);
    let res = await request(testApp)
      .post('/api/sensors/logical-series/import/preview')
      .set('Content-Type', 'application/json')
      .send(bigBuffer);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED');

    res = await request(testApp)
      .post('/api/sensors/logical-series/import/apply')
      .set('Content-Type', 'application/json')
      .send(bigBuffer);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED');

    // 2. Malformed JSON bytes rejected with 400 SENSOR_LOGICAL_IMPORT_INVALID
    res = await request(testApp)
      .post('/api/sensors/logical-series/import/preview')
      .set('Content-Type', 'application/json')
      .send('not valid json {');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('SENSOR_LOGICAL_IMPORT_INVALID');

    // 3. String body with invalid JSON rejected
    res = await request(testApp)
      .post('/api/sensors/logical-series/import/preview')
      .set('Content-Type', 'text/plain')
      .send('{invalid');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('SENSOR_LOGICAL_IMPORT_INVALID');
  });

  test('V8 apply route rejects logical import before parsing its document', async () => {
    const logical = require('../lib/sensor-logical-series-canonical');
    const payload = { format: 'gaia-sensor-logical-series', version: 1, generated_at: '2026-08-23T00:00:00.000Z', source_schema: 9, series: [], name_events: [], rename_requests: [], name_reservations: [], memberships: [] };
    const canonicalDocument = { ...payload, document_sha256: logical.sha256(logical.canonicalBytes(payload)) };
    const reorderedDocument = {
      version: canonicalDocument.version,
      format: canonicalDocument.format,
      generated_at: canonicalDocument.generated_at,
      source_schema: canonicalDocument.source_schema,
      series: [], name_events: [], rename_requests: [], name_reservations: [], memberships: [],
      document_sha256: canonicalDocument.document_sha256
    };
    const service = createSensorAssignmentBrowserService({
      runtimeSchema: 'v8', controlsEnabled: true, authorityDir: require('os').tmpdir(), fs: require('fs'), path: require('path'),
      validateTerrarium: () => true
    });
    expect(() => service.applyLogicalMetadata({
      document: reorderedDocument,
      document_sha256: canonicalDocument.document_sha256,
      confirmation_code: logical.importConfirmationCode(canonicalDocument.document_sha256)
    })).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_UNAVAILABLE' }));
    const response = await request(app(service, 'v8')).post('/api/sensors/logical-series/import/apply').send({
      document: reorderedDocument,
      document_sha256: canonicalDocument.document_sha256,
      confirmation_code: logical.importConfirmationCode(canonicalDocument.document_sha256)
    });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('SENSOR_LOGICAL_SERIES_V9_REQUIRED');
  });

  test('router and service comprehensive edge branch coverage', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const logical = require('../lib/sensor-logical-series-canonical');

    // 1. Canonical V1 admission now executes on V10, never stages a predecessor runtime file.
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-browser-edge-'));
    const payload = { format: 'gaia-sensor-logical-series', version: 1, generated_at: '2026-08-23T00:00:00.000Z', source_schema: 9, series: [], name_events: [], rename_requests: [], name_reservations: [], memberships: [] };
    const doc = { ...payload, document_sha256: logical.sha256(logical.canonicalBytes(payload)) };

    const db = new (require('better-sqlite3'))(':memory:');
    require('../lib/sensor-authority-current-schema').createCurrentSensorAuthoritySchema(db);
    const domain = require('../lib/sensor-logical-series-v2-domain').createSensorLogicalSeriesV2Domain({ database: db, now: () => 1000 });
    const { heldCoordinator } = require('./helpers/sensor-logical-v2-domain-fixture');
    const currentCanonical = require('../lib/sensor-logical-series-v2-canonical');
    const coordinator = { releaseMaintenance: jest.fn() };
    const withLogicalImportMaintenance = (metadata, callback) => {
      const parsed = currentCanonical.parseBoundedCompanionDocumentV10(activeDocument);
      expect(metadata.archiveVersion).toBe(1);
      heldCoordinator(db, parsed.value, 1);
      try { return callback(); } finally { coordinator.releaseMaintenance(); }
    };
    let activeDocument = doc;
    const currentService = createSensorAssignmentBrowserService({
      runtimeSchema: 'v10',
      controlsEnabled: true,
      withLogicalImportMaintenance,
      withAssignmentRequest: callback => callback(domain),
      authorityDir: tempDir,
      fs,
      path,
      validateTerrarium: id => id === 'allowed-terra'
    });

    // Unknown terrarium in series or memberships
    const alienSeries = { series_id: 'series-11111111-1111-4111-8111-111111111111', terrarium_id: 'forbidden-terra', recorded_label: 'temp', name: 'Temp', purpose: 'temp', name_version: 1, status: 'active', created_at_ms: 100 };
    const alienSeriesHash = logical.sha256(logical.canonicalBytes(alienSeries));
    const alienRes = { terrarium_id: 'forbidden-terra', name: 'Temp', series_id: alienSeries.series_id, reserved_at_ms: 100 };
    const alienResHash = logical.sha256(logical.canonicalBytes(alienRes));
    const alienPayload = { ...payload, series: [{ ...alienSeries, entry_sha256: alienSeriesHash }], name_reservations: [{ ...alienRes, entry_sha256: alienResHash }] };
    const alienDocRaw = { ...alienPayload }; delete alienDocRaw.document_sha256;
    const alienDocHash = logical.sha256(logical.canonicalBytes(alienDocRaw));
    const alienTerraDoc = { ...alienPayload, document_sha256: alienDocHash };

    activeDocument = alienTerraDoc;
    expect(() => currentService.applyLogicalMetadata({
      document: alienTerraDoc,
      document_sha256: alienTerraDoc.document_sha256,
      confirmation_code: currentCanonical.importConfirmationCodeV2(alienTerraDoc.document_sha256)
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_TERRARIUM_UNKNOWN' }));

    const currentPreview = createSensorAssignmentBrowserService({
      runtimeSchema: 'v10', controlsEnabled: true, withLogicalImportMaintenance,
      withAssignmentRequest: callback => callback(domain), validateTerrarium: id => id === 'allowed-terra'
    });
    expect(() => currentPreview.previewLogicalMetadata(logical.canonicalBytes(alienTerraDoc))).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_TERRARIUM_UNKNOWN' }));
    expect(coordinator.releaseMaintenance).toHaveBeenCalled();
    activeDocument = doc;
    const currentPreviewResult = currentPreview.previewLogicalMetadata(logical.canonicalBytes(doc));
    expect(currentPreviewResult).toMatchObject({
      contract_version: 'sensor-logical-series-import-preview-v2', document_sha256: doc.document_sha256,
      series_add: 0, name_events_add: 0, purpose_events_add: 0, purpose_requests_add: 0, rename_requests_add: 0, reservations_add: 0, memberships_add: 0,
      detached_memberships: 0, confirmation_code: currentCanonical.importConfirmationCodeV2(doc.document_sha256)
    });
    // Wrong confirmation_code or wrong document_sha256 remains rejected on V10.
    expect(() => currentService.applyLogicalMetadata({
      document: doc,
      document_sha256: doc.document_sha256,
      confirmation_code: 'bad-code-1234'
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' }));

    expect(() => currentService.applyLogicalMetadata({
      document: doc,
      document_sha256: '0'.repeat(64),
      confirmation_code: currentCanonical.importConfirmationCodeV2(doc.document_sha256)
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' }));

    // Successful V1-on-V10 admission, and replay without a second application proof.
    const validSeries = { series_id: 'series-11111111-1111-4111-8111-111111111111', terrarium_id: 'allowed-terra', recorded_label: 'temp', name: 'Temp', purpose: 'temp', name_version: 1, status: 'active', created_at_ms: 100 };
    const validSeriesHash = logical.sha256(logical.canonicalBytes(validSeries));
    const validRes = { terrarium_id: 'allowed-terra', name: 'Temp', series_id: validSeries.series_id, reserved_at_ms: 100 };
    const validResHash = logical.sha256(logical.canonicalBytes(validRes));
    const validPayload = { ...payload, series: [{ ...validSeries, entry_sha256: validSeriesHash }], name_reservations: [{ ...validRes, entry_sha256: validResHash }] };
    const validDocRaw = { ...validPayload }; delete validDocRaw.document_sha256;
    const validDocHash = logical.sha256(logical.canonicalBytes(validDocRaw));
    const validTerraDoc = { ...validPayload, document_sha256: validDocHash };
    activeDocument = validTerraDoc;
    expect(currentService.previewLogicalMetadata(logical.canonicalBytes(validTerraDoc))).toMatchObject({ series_add: 1, reservations_add: 1 });

    const firstStage = currentService.applyLogicalMetadata({
      document: validTerraDoc,
      document_sha256: validTerraDoc.document_sha256,
      confirmation_code: currentCanonical.importConfirmationCodeV2(validTerraDoc.document_sha256)
    });
    expect(firstStage).toMatchObject({ replayed: false });

    // Replay with the identical stored import proof.
    const secondStage = currentService.applyLogicalMetadata({
      document: validTerraDoc,
      document_sha256: validTerraDoc.document_sha256,
      confirmation_code: currentCanonical.importConfirmationCodeV2(validTerraDoc.document_sha256)
    });
    expect(secondStage).toMatchObject({ replayed: true });
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_logical_import_applications').get().count).toBe(1);
    expect(fs.existsSync(path.join(tempDir, 'pending-logical-series-import-v1.json'))).toBe(false);

    const busyCurrent = createSensorAssignmentBrowserService({
      runtimeSchema: 'v10', controlsEnabled: true, authorityDir: tempDir, fs, path, validateTerrarium: () => true,
      withLogicalImportMaintenance: () => { throw Object.assign(new Error('busy'), { code: 'SENSOR_AUTHORITY_MAINTENANCE', retryable: true }); }
    });
    expect(() => busyCurrent.applyLogicalMetadata({
      document: validTerraDoc, document_sha256: validTerraDoc.document_sha256,
      confirmation_code: currentCanonical.importConfirmationCodeV2(validTerraDoc.document_sha256)
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_MAINTENANCE', retryable: true }));

    // Conflicting series state replaces obsolete different-pending-file conflict semantics.
    const conflictingSeries = { ...validSeries, purpose: 'conflicting purpose' };
    const diffPayload = { ...validPayload, series: [{ ...conflictingSeries, entry_sha256: logical.sha256(logical.canonicalBytes(conflictingSeries)) }] };
    const diffDoc = { ...diffPayload, document_sha256: logical.sha256(logical.canonicalBytes(diffPayload)) };
    activeDocument = diffDoc;
    expect(() => currentService.applyLogicalMetadata({
      document: diffDoc,
      document_sha256: diffDoc.document_sha256,
      confirmation_code: currentCanonical.importConfirmationCodeV2(diffDoc.document_sha256)
    })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT' }));

    expect(db.prepare('SELECT COUNT(*) count FROM sensor_logical_import_applications').get().count).toBe(1);
    // Explicit membership terrarium identity remains admitted without fabricating a producer.
    fs.rmSync(path.join(tempDir, 'pending-logical-series-import-v1.json'), { force: true });
    const memItem = { series_id: validSeries.series_id, producer_id: 'prod-1', terrarium_id: 'allowed-terra', recorded_label: 'temp', reason: 'restore', linked_at_ms: 100 };
    const memItemHash = logical.sha256(logical.canonicalBytes(memItem));
    const memPayload = {
      ...payload,
      series: [{ ...validSeries, entry_sha256: validSeriesHash }],
      name_reservations: [{ ...validRes, entry_sha256: validResHash }],
      memberships: [{ ...memItem, entry_sha256: memItemHash }]
    };
    const memDocRaw = { ...memPayload }; delete memDocRaw.document_sha256;
    const memDocHash = logical.sha256(logical.canonicalBytes(memDocRaw));
    const memDoc = { ...memPayload, document_sha256: memDocHash };
    activeDocument = memDoc;
    expect(currentPreview.previewLogicalMetadata(logical.canonicalBytes(memDoc))).toMatchObject({ detached_memberships: 1 });
    const memStage = currentService.applyLogicalMetadata({
      document: memDoc,
      document_sha256: memDoc.document_sha256,
      confirmation_code: currentCanonical.importConfirmationCodeV2(memDoc.document_sha256)
    });
    expect(memStage).toMatchObject({ replayed: false });
    db.close();

    fs.rmSync(tempDir, { recursive: true, force: true });

    // 2. Audit and onAuditError remain post-commit for each current operation.
    let auditErrors = [];
    const v9AuditService = createSensorAssignmentBrowserService({
      runtimeSchema: 'v10',
      controlsEnabled: true,
      referenceZoneId: 'ambient',
      ensureReferenceZone: () => {},
      validateTerrarium: () => true,
      authorityService: {
        beginMaintenance: jest.fn(), holdMaintenance: jest.fn(), releaseMaintenance: jest.fn()
      },
      withLogicalImportMaintenance: (_metadata, callback) => callback(),
      withAssignmentRequest: fn => fn({
        listNodeMaps: () => [{ node_id: 'node-a', node_version: hash, probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }] }],
        renameLogicalSeries: () => ({ result: 'renamed' }),
        reassign: () => ({ result: 'transition' }),
        assign: () => ({ result: 'transition' }),
        moveDestination: () => ({ result: 'transition' }),
        applyLogicalSeriesMetadataV10: () => ({ result: 'applied' })
      }),
      audit: () => { throw new Error('audit failed'); },
      onAuditError: (err) => { auditErrors.push(err); }
    });

    v9AuditService.renameLogicalSeries('series-1', { name: 'New Name' }, 'owner');
    v9AuditService.reassign({ node_id: 'node-a', source: { terrarium: 'terra', label: 'temp' }, destination: { channel: 1, terrarium: 'terra', name: 'N', purpose: 'P' } }, 'owner');
    v9AuditService.assign({ node_id: 'node-a', destination: { channel: 1, terrarium: 'terra', name: 'N', purpose: 'P' } }, 'owner');
    v9AuditService.moveDestination({ node_id: 'node-a', series_id: 'series-1', terrarium: 'terra', channel: 1 }, 'owner');
    v9AuditService.applyLogicalMetadata({ document: doc, document_sha256: doc.document_sha256 }, 'owner');
    expect(auditErrors).toHaveLength(5);

    // 3. Router parser edge cases (String body > 1MB, string valid/invalid JSON, array body, buffer > 1MB, router error middleware)
    const mockService = {
      previewLogicalMetadata: jest.fn(() => ({ status: 'previewed' })),
      applyLogicalMetadata: jest.fn(() => ({ status: 'applied' }))
    };
    const router = createSensorAssignmentBrowserRouter({ service: mockService, runtimeSchema: 'v10' });

    // Mount router in a raw express app to test express buffer / string / error handler branches
    const directApp = express();
    directApp.use(express.raw({ limit: '2mb', type: () => true }));
    directApp.use(router);

    // Buffer > 1MB on preview route
    const bigBuf = Buffer.alloc(1048577, 0x20);
    let r = await request(directApp).post('/api/sensors/logical-series/import/preview').send(bigBuf);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED');

    // Buffer with pretty (non-compact) JSON
    const prettyBuf = Buffer.from(JSON.stringify(doc, null, 2));
    r = await request(directApp).post('/api/sensors/logical-series/import/preview').send(prettyBuf);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('SENSOR_LOGICAL_IMPORT_INVALID');

    // String body routes
    const stringApp = express();
    stringApp.use(express.text({ limit: '2mb', type: () => true }));
    stringApp.use(router);

    // String body with invalid JSON
    r = await request(stringApp).post('/api/sensors/logical-series/import/preview').send('{not valid json');
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('SENSOR_LOGICAL_IMPORT_INVALID');

    // String body > 1MB
    const bigStr = ' '.repeat(1048577);
    r = await request(stringApp).post('/api/sensors/logical-series/import/preview').send(bigStr);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED');

    // String body with valid JSON
    r = await request(stringApp).post('/api/sensors/logical-series/import/preview').send(JSON.stringify(doc));
    expect(r.status).toBe(200);

    // parseImportBody non-object/null/array branches
    const noBodyApp = express();
    noBodyApp.use((req, res, next) => { req.body = null; next(); });
    noBodyApp.use(router);
    r = await request(noBodyApp).post('/api/sensors/logical-series/import/preview');
    expect(r.status).toBe(400);

    const numBodyApp = express();
    numBodyApp.use((req, res, next) => { req.body = 123; next(); });
    numBodyApp.use(router);
    r = await request(numBodyApp).post('/api/sensors/logical-series/import/preview');
    expect(r.status).toBe(400);

    const arrBodyApp = express();
    arrBodyApp.use((req, res, next) => { req.body = [1, 2, 3]; next(); });
    arrBodyApp.use(router);
    r = await request(arrBodyApp).post('/api/sensors/logical-series/import/preview');
    expect(r.status).toBe(400);

    // Router error handler middleware
    const errHandler = router.stack.find(layer => layer.handle.length === 4)?.handle;
    expect(errHandler).toBeDefined();
    const mockRes = { set: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };

    errHandler({ type: 'entity.too.large' }, {}, mockRes, jest.fn());
    expect(mockRes.json).toHaveBeenCalledWith({ code: 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' });

    errHandler({ status: 413 }, {}, mockRes, jest.fn());
    expect(mockRes.json).toHaveBeenCalledWith({ code: 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' });

    errHandler(new Error('generic'), {}, mockRes, jest.fn());
    expect(mockRes.json).toHaveBeenCalledWith({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' });

    const nextSpy = jest.fn();
    errHandler(null, {}, mockRes, nextSpy);
    expect(nextSpy).toHaveBeenCalled();

    // Current import dependency check: filesystem-only predecessor staging cannot substitute for a coordinator.
    const noFsService = createSensorAssignmentBrowserService({
      runtimeSchema: 'v10', controlsEnabled: true, authorityDir: '/tmp',
      authorityService: { beginMaintenance: jest.fn(), holdMaintenance: jest.fn(), releaseMaintenance: jest.fn() }
    });
    expect(() => noFsService.applyLogicalMetadata({ document: doc, document_sha256: doc.document_sha256, confirmation_code: logical.importConfirmationCode(doc.document_sha256) })).toThrow(
      expect.objectContaining({ code: 'SENSOR_COORDINATOR_UNAVAILABLE' })
    );

    // previewLogicalMetadata with only withAssignmentRequest (no withAssignmentReadOnlyRequest)
    const readOnlyFallbackService = createSensorAssignmentBrowserService({
      controlsEnabled: true,
      withLogicalImportMaintenance: (_metadata, callback) => callback(),
      authorityService: { beginMaintenance: jest.fn(), holdMaintenance: jest.fn(), releaseMaintenance: jest.fn() },
      withAssignmentRequest: fn => fn({ previewLogicalSeriesMetadataV10: () => ({ status: 'previewed-ro' }) })
    });
    expect(readOnlyFallbackService.previewLogicalMetadata(doc)).toEqual({ status: 'previewed-ro' });
  });

  test('router map returns exact X-Sensor-Assignment-Controls header for V8 and V9 enabled/disabled combinations', async () => {
    const listResult = [{ node_id: 'node-1', probes: [probe] }];
    const service = { list: jest.fn(() => listResult) };

    for (const [schema, enabled, expectedControls, expectedLogical] of [
      ['v8', true, 'enabled', 'unavailable'],
      ['v8', false, 'disabled', 'unavailable'],
      ['v9', true, 'enabled', 'available'],
      ['v9', false, 'disabled', 'available'],
      [' V9 ', '1', 'enabled', 'available'],
      [' v8 ', '0', 'disabled', 'unavailable']
    ]) {
      const instance = app(service, schema, enabled);
      const res = await request(instance).get('/api/sensors/map');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-sensor-logical-series']).toBe(expectedLogical);
      expect(res.headers['x-sensor-assignment-controls']).toBe(expectedControls);
      expect(res.body).toEqual(listResult);
    }
  });

  test('router constructor validates and normalizes constructor parameters', async () => {
    const service = { list: () => [] };
    expect(createSensorAssignmentBrowserRouter()).toBeDefined();
    expect(createSensorAssignmentBrowserRouter({ service, runtimeSchema: null })).toBeDefined();
    const aliasApp = express();
    aliasApp.use(createSensorAssignmentBrowserRouter({ service, runtimeSchema: 'v8', controlsEnabled: true }));
    let res = await request(aliasApp).get('/api/sensors/map');
    expect(res.headers['x-sensor-assignment-controls']).toBe('enabled');

    for (const [flag, expected] of [
      ['true', 'enabled'],
      ['false', 'disabled'],
      ['enabled', 'enabled'],
      ['disabled', 'disabled'],
      [1, 'enabled'],
      [0, 'disabled'],
      [undefined, 'disabled'],
      [null, 'disabled']
    ]) {
      const a = express();
      a.use(createSensorAssignmentBrowserRouter({ service, runtimeSchema: 'v8', assignmentControlsEnabled: flag }));
      res = await request(a).get('/api/sensors/map');
      expect(res.headers['x-sensor-assignment-controls']).toBe(expected);
    }

    for (const badSchema of ['unknown', 123, {}, []]) {
      expect(() => createSensorAssignmentBrowserRouter({ service, runtimeSchema: badSchema })).toThrow(
        expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_RUNTIME_SCHEMA_INVALID' })
      );
    }

    for (const badFlag of ['invalid', 'maybe', {}, [], 42, -1]) {
      expect(() => createSensorAssignmentBrowserRouter({ service, runtimeSchema: 'v8', assignmentControlsEnabled: badFlag })).toThrow(
        expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_CONTROLS_FLAG_INVALID' })
      );
    }

    const v9PreviewService = { previewLogicalMetadata: jest.fn(() => ({ status: 'previewed-v9' })) };
    const v9PreviewApp = app(v9PreviewService, 'v9', true);
    const canonical = require('../lib/sensor-logical-series-canonical');
    const payload = {
      format: 'gaia-sensor-logical-series',
      version: 1,
      generated_at: '2026-08-23T00:00:00.000Z',
      source_schema: 9,
      series: [],
      name_events: [],
      rename_requests: [],
      name_reservations: [],
      memberships: []
    };
    const doc = { ...payload, document_sha256: canonical.sha256(canonical.canonicalBytes(payload)) };
    const previewRes = await request(v9PreviewApp).post('/api/sensors/logical-series/import/preview').send(doc);
    expect(previewRes.status).toBe(200);
    expect(v9PreviewService.previewLogicalMetadata).toHaveBeenCalledWith(expect.any(Buffer));
  });
});
