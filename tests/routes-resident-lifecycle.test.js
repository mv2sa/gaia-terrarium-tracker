'use strict';

const express = require('express');
const request = require('supertest');
const { createResidentLifecycleRouter } = require('../routes/resident-lifecycle');

function mounted({ service = { operate: jest.fn(async ({ operation, body }) => ({ operation, body })) }, authorize } = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.tPaths = { terrariumId: 'habitat' }; next(); });
  app.use(createResidentLifecycleRouter({ service, authorize }));
  return { client: request(app), service };
}

test('routes forward exact operations, bodies, resident params, and terrarium scope', async () => {
  const { client, service } = mounted();
  expect((await client.post('/api/residents').send({ operation_id: 'x' })).body.operation).toBe('create');
  expect((await client.post('/api/residents/gaia/archive').send({ reason: 'rehomed' })).body).toMatchObject({
    operation: 'archive', body: { resident_id: 'gaia', reason: 'rehomed' }
  });
  expect((await client.post('/api/residents/gaia/reactivate').send({ primary: true })).body.operation).toBe('reactivate');
  expect((await client.post('/api/residents/succession').send({ outgoing_resident_id: 'gaia' })).body.operation).toBe('succession');
  expect(service.operate).toHaveBeenCalledWith(expect.objectContaining({ tPaths: { terrariumId: 'habitat' } }));
});

test('authorization denial prevents lifecycle execution', async () => {
  const { client, service } = mounted({ authorize: jest.fn(async () => false) });
  expect(await client.post('/api/residents').send({})).toMatchObject({ status: 403, body: { code: 'LIFECYCLE_FORBIDDEN' } });
  expect(service.operate).not.toHaveBeenCalled();
});

test.each([
  ['LIFECYCLE_INVALID_REQUEST', 400, false],
  ['LIFECYCLE_EPOCH_CONFLICT', 409, true],
  ['LIFECYCLE_OPERATION_CONFLICT', 409, true],
  ['LIFECYCLE_OPERATION_SUPERSEDED', 409, false],
  ['LIFECYCLE_LOCK_BUSY', 409, true],
  ['LIFECYCLE_REPAIR_PENDING', 409, true],
  ['LIFECYCLE_AUTHORITY_UNAVAILABLE', 503, false],
  ['LIFECYCLE_DURABLE_STATE_CORRUPT', 503, false]
])('maps %s to status %s', async (code, status, retryable) => {
  const error = Object.assign(new Error(code), { code });
  const { client } = mounted({ service: { operate: jest.fn(async () => { throw error; }) } });
  expect(await client.post('/api/residents').send({})).toMatchObject({ status, body: { code, retryable } });
});

test.each([
  'EIO', 'ENOSPC', 'EACCES', 'EROFS', 'EDQUOT', 'EMFILE', 'ENFILE',
  'REGISTRY_PUBLICATION_PENDING', 'LIFECYCLE_REGISTRY_TARGET_MISSING'
])('maps durability failure %s to 503', async code => {
  const error = Object.assign(new Error(code), { code });
  const { client } = mounted({ service: { operate: jest.fn(async () => { throw error; }) } });
  expect(await client.post('/api/residents').send({})).toMatchObject({ status: 503, body: { code } });
});

test('normalizes raw lock errors and returns exact postcommit response', async () => {
  const lock = Object.assign(new Error('held'), { code: 'FILE_LOCK_BUSY' });
  const first = mounted({ service: { operate: jest.fn(async () => { throw lock; }) } });
  expect(await first.client.post('/api/residents').send({})).toMatchObject({ status: 409, body: { code: 'LIFECYCLE_LOCK_BUSY', retryable: true } });

  const response = { operation_id: 'op', context_epoch: 'e' };
  const committed = Object.assign(new Error('repair'), { code: 'LIFECYCLE_DURABLE_STATE_CORRUPT', committed: true, response, repair_status: 'required' });
  const second = mounted({ service: { operate: jest.fn(async () => { throw committed; }) } });
  expect(await second.client.post('/api/residents').send({})).toMatchObject({
    status: 503,
    body: { committed: true, response, repair_status: 'required' }
  });
});

test('authorization failures use safe default mapping', async () => {
  const { client } = mounted({ authorize: jest.fn(async () => { throw new Error('auth unavailable'); }) });
  expect(await client.post('/api/residents').send({})).toMatchObject({ status: 400, body: { code: 'LIFECYCLE_UNAVAILABLE' } });
});

test('authorization allows execution and generic errors use the non-retryable fallback', async () => {
  const authorize = jest.fn(async () => true);
  const service = { operate: jest.fn(async () => { throw Object.assign(new Error('bad'), { code: 'OTHER' }); }) };
  const { client } = mounted({ authorize, service });
  const response = await client.post('/api/residents').send({ operation_id: 'x' });
  expect(authorize).toHaveBeenCalled();
  expect(response).toMatchObject({ status: 400, body: { code: 'OTHER', retryable: false } });
});

test('copies an empty request body and handles a missing error code', async () => {
  const service = { operate: jest.fn(async () => { throw new Error('uncoded'); }) };
  const { client } = mounted({ service });
  const response = await client.post('/api/residents').send();
  expect(response).toMatchObject({ status: 400, body: { code: 'LIFECYCLE_UNAVAILABLE', retryable: false } });
  expect(service.operate).toHaveBeenCalledWith(expect.objectContaining({ body: {} }));
});
