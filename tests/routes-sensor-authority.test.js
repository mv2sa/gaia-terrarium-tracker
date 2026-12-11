'use strict';
const express = require('express');
const request = require('supertest');
const { createSensorAuthorityRouter } = require('../routes/sensor-authority');

function appFor(role, overrides = {}, options = {}) {
  const service = {
    enrollNode: jest.fn(() => ({ nodeId: 'node1', credentialId: 'cred1', allowedTerrariumIds: ['terra'], secret: 'secret-once' })),
    registerProducer: jest.fn(input => ({ producerId: input.producerId, generationId: input.generationId, fence: input.fence })),
    saveRevision: jest.fn(() => ({ created: true })),
    issueAssignmentRevisions: jest.fn(input => ({ ...input, created: true })),
    saveAndIssueAssignmentRevisions: jest.fn(input => ({ producerId: input.producerId, generationId: input.generationId, configRevisionId: input.config.revisionId, calibrationRevisionId: input.calibration.revisionId, created: true })),
    stageGeneration: jest.fn(input => ({ producerId: input.producerId, generationId: input.generationId, fence: input.fence, configRevisionId: input.config.revisionId, calibrationRevisionId: input.calibration.revisionId, created: true })),
    deliveryProgress: jest.fn(() => ({ assignments: [{ producer_id: 'p1', node_id: 'n1', terrarium_id: 'terra', label: 'temp', generation_id: 'g1', fence: 1, committed_through_sequence: 7, latest_sequence: 8, latest_event_type: 'reading' }] })),
    ...overrides
  };
  const app = express(); app.use(express.json());
  if (role !== undefined || options.authenticated) app.use((req, _res, next) => { req.auth = { user: role === undefined ? {} : { role } }; if (options.demo === 'paths') req.tPaths = { demo: true }; if (options.demo === 'marker') req[require('../lib/middleware/arcadia-scope-policy').ARCADIA_DEMO_ACTIVE] = true; next(); });
  app.use(createSensorAuthorityRouter({ service, localAuthEnabled: () => options.localAuthEnabled !== false }));
  return { client: request(app), service };
}

test.each([undefined, 'keeper'])('all sensor authority routes reject non-owner role %s', async role => {
  const { client, service } = appFor(role);
  for (const [url, body] of [
    ['/api/sensor-authority/nodes', { allowed_terrarium_ids: ['terra'] }],
    ['/api/sensor-authority/assignments', {}],
    ['/api/sensor-authority/assignments/p1/g1/revisions', {}],
    ['/api/sensor-authority/assignments/p1/staged', {}],
  ]) expect((await client.post(url).send(body)).status).toBe(403);
  expect((await client.get('/api/sensor-authority/progress')).status).toBe(403);
  expect(service.enrollNode).not.toHaveBeenCalled(); expect(service.registerProducer).not.toHaveBeenCalled(); expect(service.saveRevision).not.toHaveBeenCalled();
});

test('owner progress exposes delivery context without credential material', async () => {
  const { client, service } = appFor('owner');
  const response = await client.get('/api/sensor-authority/progress');
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ assignments: [{ producer_id: 'p1', node_id: 'n1', terrarium_id: 'terra', label: 'temp', generation_id: 'g1', fence: 1, committed_through_sequence: 7, latest_sequence: 8, latest_event_type: 'reading' }] });
  expect(service.deliveryProgress).toHaveBeenCalledTimes(1);
  expect(response.text).not.toMatch(/credential|secret/i);
});

test('progress is dormant when the authority service is disabled', async () => {
  const { client, service } = appFor('owner', { deliveryProgress: jest.fn(() => { throw Object.assign(new Error('off'), { code: 'SENSOR_AUTHORITY_DISABLED' }); }) });
  const response = await client.get('/api/sensor-authority/progress');
  expect(response.status).toBe(503);
  expect(response.body).toEqual({ code: 'SENSOR_AUTHORITY_DISABLED', retryable: true });
  expect(service.deliveryProgress).toHaveBeenCalledTimes(1);
});

test.each(['owner', 'admin'])('enrolls for privileged role %s and returns the secret only in creation response', async role => {
  const { client, service } = appFor(role);
  const response = await client.post('/api/sensor-authority/nodes').send({ allowed_terrarium_ids: ['terra'] });
  expect(response.status).toBe(201);
  expect(response.body).toEqual({ node_id: 'node1', credential_id: 'cred1', allowed_terrarium_ids: ['terra'], credential_secret: 'secret-once' });
  expect(response.headers['cache-control']).toBe('no-store');
  expect(service.enrollNode).toHaveBeenCalledWith({ allowedTerrariumIds: ['terra'] });
});

test.each([undefined, null, ''])('authenticated legacy role %s normalizes to Owner', async role => {
  const { client, service } = appFor(role, {}, { authenticated: true });
  const response = await client.post('/api/sensor-authority/nodes').send({ allowed_terrarium_ids: ['terra'] });
  expect(response.status).toBe(201); expect(response.headers['cache-control']).toBe('no-store'); expect(service.enrollNode).toHaveBeenCalledTimes(1);
});

test.each([
  [{ demo: 'paths' }, 'demo paths'],
  [{ demo: 'marker' }, 'Arcadia marker'],
  [{ localAuthEnabled: false }, 'disabled Local Auth']
])('refuses %s scope without minting credentials', async (options) => {
  const { client, service } = appFor('owner', {}, options);
  const response = await client.post('/api/sensor-authority/nodes').send({ allowed_terrarium_ids: ['terra'] });
  expect(response.status).toBe(403); expect(response.body).toEqual({ error: 'Forbidden.' }); expect(response.headers['cache-control']).toBe('no-store'); expect(service.enrollNode).not.toHaveBeenCalled();
});

test('accepts the compatibility enrollment field and registers an assignment', async () => {
  const { client, service } = appFor('owner');
  expect((await client.post('/api/sensor-authority/nodes').send({ allowedTerrariumIds: ['terra'] })).status).toBe(201);
  const body = { producer_id: 'p1', node_id: 'n1', terrarium_id: 'terra', label: 'temp', generation_id: 'g1', fence: 2 };
  const response = await client.post('/api/sensor-authority/assignments').send(body);
  expect(response.status).toBe(201); expect(response.body).toEqual({ producer_id: 'p1', generation_id: 'g1', fence: 2 });
  expect(service.registerProducer).toHaveBeenCalledWith({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 2 });
});

test('stores exact string and JSON revision bytes then issues their binding', async () => {
  const { client, service } = appFor('owner', { saveAndIssueAssignmentRevisions: jest.fn(() => ({ producerId: 'p1', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1', created: false })) });
  const response = await client.post('/api/sensor-authority/assignments/p1/g1/revisions').send({ terrarium_id: 'terra', label: 'temp', config_revision_id: 'r1', calibration_revision_id: 'c1', config_payload: '{"sample":1}', calibration_payload: '{"offset":0}' });
  expect(response.status).toBe(201); expect(response.body.created).toBe(false);
  expect(service.saveAndIssueAssignmentRevisions).toHaveBeenCalledWith(expect.objectContaining({ producerId: 'p1', generationId: 'g1', config: expect.objectContaining({ payloadJson: '{"sample":1}' }), calibration: expect.objectContaining({ payloadJson: '{"offset":0}' }) }));
});

test('owner atomically stages exact revision bytes and exact retry returns 200', async () => {
  const stageGeneration = jest.fn(input => ({ producerId: input.producerId, generationId: input.generationId, fence: input.fence, configRevisionId: input.config.revisionId, calibrationRevisionId: input.calibration.revisionId, created: false }));
  const { client } = appFor('owner', { stageGeneration });
  const body = { node_id: 'n1', terrarium_id: 'terra', label: 'temp', generation_id: 'g2', fence: 2, config_revision_id: 'r2', calibration_revision_id: 'c2', config_payload: '{"config":2}', calibration_payload: '{"offset":1}' };
  const response = await client.post('/api/sensor-authority/assignments/p1/staged').send(body);
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ producer_id: 'p1', generation_id: 'g2', fence: 2, config_revision_id: 'r2', calibration_revision_id: 'c2', created: false });
  expect(stageGeneration).toHaveBeenCalledWith(expect.objectContaining({ producerId: 'p1', nodeId: 'n1', generationId: 'g2', config: expect.objectContaining({ payloadJson: '{"config":2}' }), calibration: expect.objectContaining({ payloadJson: '{"offset":1}' }) }));
});

test('new staging returns 201 and identifier-only audit metadata', async () => {
  const audit = jest.fn(); const logger = { error: jest.fn() }; const { service } = appFor('owner');
  const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.auth = { user: { role: 'owner', id: 'owner-1' } }; next(); });
  app.use(createSensorAuthorityRouter({ service, localAuthEnabled: () => true, appendAuditEvent: audit, logger }));
  const response = await request(app).post('/api/sensor-authority/assignments/p1/staged').send({ node_id: 'n1', terrarium_id: 'terra', label: 'temp', generation_id: 'g2', fence: 2, config_revision_id: 'r2', calibration_revision_id: 'c2', config_payload: '{}', calibration_payload: '{}' });
  expect(response.status).toBe(201); expect(response.body.created).toBe(true);
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({ event: 'sensor_authority_generation_stage', nodeId: 'n1', producerId: 'p1', generationId: 'g2', fence: 2, configRevisionId: 'r2', calibrationRevisionId: 'c2' }));
  expect(JSON.stringify(audit.mock.calls)).not.toContain('config_payload'); expect(JSON.stringify(audit.mock.calls)).not.toContain('{}');
});

test('staging rejects object revision payloads before calling the service', async () => {
  const { client, service } = appFor('owner');
  const response = await client.post('/api/sensor-authority/assignments/p1/staged').send({ config_payload: {}, calibration_payload: '{}' });
  expect(response.status).toBe(400); expect(response.body.code).toBe('SENSOR_REVISION_INVALID'); expect(service.stageGeneration).not.toHaveBeenCalled();
});

test('assignment registration handles unparsed undefined body under Express 5 cleanly', async () => {
  const registerProducer = jest.fn(() => { throw Object.assign(new Error('invalid'), { code: 'SENSOR_PRODUCER_INVALID' }); });
  const app = express();
  app.use((req, _res, next) => { req.auth = { user: { role: 'owner', id: 'owner' } }; next(); });
  app.use(createSensorAuthorityRouter({ service: { registerProducer }, localAuthEnabled: () => true }));
  const response = await request(app).post('/api/sensor-authority/assignments');
  expect(response.status).toBe(400);
  expect(response.body).toEqual({ code: 'SENSOR_PRODUCER_INVALID' });
  expect(registerProducer).toHaveBeenCalledWith({
    producerId: undefined, nodeId: undefined, terrariumId: undefined, label: undefined, generationId: undefined, fence: undefined
  });
});

test('staging rejects a missing body without calling the service', async () => {
  const { service } = appFor('owner'); const app = express();
  app.use((req, _res, next) => { req.auth = { user: { role: 'owner' } }; req.body = null; next(); });
  app.use(createSensorAuthorityRouter({ service, localAuthEnabled: () => true }));
  const response = await request(app).post('/api/sensor-authority/assignments/p1/staged');
  expect(response.status).toBe(400); expect(response.body.code).toBe('SENSOR_REVISION_INVALID'); expect(service.stageGeneration).not.toHaveBeenCalled();
});

test('refuses object payloads rather than reserializing them', async () => {
  const { client, service } = appFor('owner');
  const response = await client.post('/api/sensor-authority/assignments/p1/g1/revisions').send({ config_payload: {}, calibration_payload: '{}' });
  expect(response.status).toBe(400); expect(response.body.code).toBe('SENSOR_REVISION_INVALID'); expect(service.saveAndIssueAssignmentRevisions).not.toHaveBeenCalled();
});

test('audit storage failures do not turn committed mutations into HTTP failures', async () => {
  const audit = jest.fn(() => { throw new Error('audit unavailable'); }); const { service } = appFor('owner');
  const logger = { error: jest.fn() };
  const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.auth = { user: { role: 'owner', id: 'owner' } }; next(); });
  app.use(createSensorAuthorityRouter({ service, localAuthEnabled: () => true, appendAuditEvent: audit, logger }));
  const response = await request(app).post('/api/sensor-authority/nodes').send({ allowed_terrarium_ids: ['terra'] });
  expect(response.status).toBe(201); expect(response.body.credential_secret).toBe('secret-once');
  // The mutation is durable and the one-time secret was delivered, but an unaudited enrollment
  // must still be discoverable by an operator rather than vanishing.
  expect(logger.error).toHaveBeenCalledTimes(1);
  const [message, details] = logger.error.mock.calls[0];
  expect(message).toContain('audit write failed');
  expect(details).toMatchObject({ event: 'sensor_authority_enrollment', nodeId: response.body.node_id, credentialId: response.body.credential_id });
  expect(JSON.stringify(logger.error.mock.calls)).not.toContain('secret-once');
});

test('sanitizes successful route results and audit identifiers without secrets or payloads', async () => {
  const audit = jest.fn(); const { client } = appFor('owner', {}, {});
  const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.auth = { user: { role: 'owner', id: 'owner-1' } }; next(); });
  app.use(createSensorAuthorityRouter({ service: { enrollNode: jest.fn(() => ({ nodeId: 'n', credentialId: 'c', allowedTerrariumIds: ['t'], secret: 'secret' })), registerProducer: jest.fn(() => ({ producerId: 'p', generationId: 'g', fence: 1 })), saveAndIssueAssignmentRevisions: jest.fn(() => ({ producerId: 'p', generationId: 'g', configRevisionId: 'r', calibrationRevisionId: 'a', created: true })) }, localAuthEnabled: () => true, appendAuditEvent: audit }));
  await request(app).post('/api/sensor-authority/nodes').send({ allowed_terrarium_ids: ['t'] });
  await request(app).post('/api/sensor-authority/assignments').send({});
  await request(app).post('/api/sensor-authority/assignments/p/g/revisions').send({ terrarium_id: 't', label: 'l', config_revision_id: 'r', calibration_revision_id: 'a', config_payload: '{}', calibration_payload: '{}' });
  expect(audit).toHaveBeenCalledTimes(3); expect(JSON.stringify(audit.mock.calls)).not.toContain('secret'); expect(JSON.stringify(audit.mock.calls)).not.toContain('{}');
});

test('rejects a missing revision body without leaking internals', async () => {
  const service = { saveRevision: jest.fn() }; const app = express();
  app.use((req, _res, next) => { req.auth = { user: { role: 'owner' } }; req.body = null; next(); });
  app.use(createSensorAuthorityRouter({ service, localAuthEnabled: () => true }));
  const response = await request(app).post('/api/sensor-authority/assignments/p1/g1/revisions');
  expect(response.status).toBe(400); expect(response.body).toEqual({ code: 'SENSOR_REVISION_INVALID' });
});

test.each([
  [{ enrollNode: jest.fn(() => { throw Object.assign(new Error('off'), { code: 'SENSOR_AUTHORITY_DISABLED' }); }) }, '/api/sensor-authority/nodes', {}, 503, { code: 'SENSOR_AUTHORITY_DISABLED', retryable: true }],
  [{ registerProducer: jest.fn(() => { throw Object.assign(new Error('stale'), { code: 'SENSOR_FENCE_STALE' }); }) }, '/api/sensor-authority/assignments', {}, 400, { code: 'SENSOR_FENCE_STALE' }],
  [{ saveAndIssueAssignmentRevisions: jest.fn(() => { throw Object.assign(new Error('busy'), { code: 'SENSOR_AUTHORITY_MAINTENANCE', retryable: true }); }) }, '/api/sensor-authority/assignments/p1/g1/revisions', { config_payload: '{}', calibration_payload: '{}' }, 503, { code: 'SENSOR_AUTHORITY_MAINTENANCE', retryable: true }],
  [{ enrollNode: jest.fn(() => { throw new Error('private secret-once'); }) }, '/api/sensor-authority/nodes', {}, 400, { code: 'SENSOR_AUTHORITY_UNAVAILABLE' }]
])('sanitizes service failure %#', async (overrides, url, body, status, expected) => {
  const { client } = appFor('owner', overrides); const response = await client.post(url).send(body);
  expect(response.status).toBe(status); expect(response.body).toEqual(expected); expect(response.text).not.toContain('secret-once');
});
