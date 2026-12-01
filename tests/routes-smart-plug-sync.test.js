'use strict';
const express = require('express');
const request = require('supertest');
const { createSmartPlugSyncRouter } = require('../routes/smart-plug-sync');

function fixture({ authorized = true, paths, overrides = {}, pinned = true } = {}) {
  const result = { available: true, plugs: [], binding: null };
  const service = Object.assign({
    snapshot: jest.fn(() => result),
    register: jest.fn(() => result),
    bind: jest.fn(() => result),
    stop: jest.fn(() => result)
  }, overrides);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.tPaths = paths === undefined ? { terrariumId: 't', terrarium: { id: 't' } } : paths;
    next();
  });
  const issuer = { isLive: () => true, run: fn => fn() };
  app.use(createSmartPlugSyncRouter({ service, authorizeOwner: () => authorized, pinGrantAuthority: () => pinned ? issuer : null }));
  return { client: request(app), service, result, issuer };
}

test('Owner routes dispatch and use no-store', async () => {
  const { client, service, result, issuer } = fixture();
  expect((await client.get('/api/smart-plug-sync')).body).toEqual(result);
  expect((await client.post('/api/smart-plug-sync/plugs').send({ name: 'bulb' })).headers['cache-control']).toBe('no-store');
  expect((await client.put('/api/smart-plug-sync/binding?terrarium=t').send({ timingId: 'a' })).status).toBe(200);
  expect((await client.delete('/api/smart-plug-sync/binding?terrarium=t').send({ timingId: 'a' })).status).toBe(200);
  expect(service.register).toHaveBeenCalledWith({ name: 'bulb' }, issuer);
  expect(service.bind).toHaveBeenCalledTimes(1);
  expect(service.stop).toHaveBeenCalledTimes(1);
});

test('refuses all operations without the Owner guard', async () => {
  const { client, service } = fixture({ authorized: false });
  expect((await client.get('/api/smart-plug-sync')).status).toBe(403);
  expect((await client.post('/api/smart-plug-sync/plugs')).status).toBe(403);
  expect((await client.put('/api/smart-plug-sync/binding?terrarium=t')).status).toBe(403);
  expect((await client.delete('/api/smart-plug-sync/binding?terrarium=t')).status).toBe(403);
  expect(service.snapshot).not.toHaveBeenCalled();
  expect(service.bind).not.toHaveBeenCalled();
});

test.each([
  [{ terrariumId: 't', terrarium: { id: 't', role: 'reference' } }, '?terrarium=t', 404],
  [{ terrariumId: 'other', terrarium: { id: 'other' } }, '?terrarium=t', 404],
  [{ terrariumId: 't', terrarium: { id: 't' } }, '', 400],
  [{ terrariumId: 't', terrarium: { id: 't' }, demo: true }, '?terrarium=t', 403]
])('fails closed for invalid scope', async (paths, query, status) => {
  const { client, service } = fixture({ paths });
  expect((await client.put(`/api/smart-plug-sync/binding${query}`)).status).toBe(status);
  expect(service.bind).not.toHaveBeenCalled();
});

test('sanitizes errors and marks lock conflict retryable', async () => {
  const { client } = fixture({ overrides: { snapshot: () => { throw Object.assign(new Error('private credential'), { code: 'FILE_LOCK_BUSY' }); } } });
  const response = await client.get('/api/smart-plug-sync');
  expect(response.status).toBe(409);
  expect(response.body).toEqual({ code: 'FILE_LOCK_BUSY', retryable: true });
});

test('grant routes require a pinned issuer; status and stop do not', async () => {
  const { client, service } = fixture({ pinned: false });
  expect((await client.post('/api/smart-plug-sync/plugs').send({})).status).toBe(403);
  expect((await client.put('/api/smart-plug-sync/binding?terrarium=t').send({})).status).toBe(403);
  expect((await client.get('/api/smart-plug-sync')).status).toBe(200);
  expect((await client.delete('/api/smart-plug-sync/binding?terrarium=t').send({})).status).toBe(200);
  expect(service.register).not.toHaveBeenCalled();
  expect(service.bind).not.toHaveBeenCalled();
});

test('stale timing is a sanitized nonretryable conflict', async () => {
  const { client } = fixture({ overrides: { bind: () => { throw Object.assign(new Error('private'), { code: 'SMART_PLUG_SYNC_TIMING_CHANGED' }); } } });
  const response = await client.put('/api/smart-plug-sync/binding?terrarium=t').send({});
  expect(response.status).toBe(409);
  expect(response.body).toEqual({ code: 'SMART_PLUG_SYNC_TIMING_CHANGED' });
});

test('ineligible timing has a static redacted nonretryable response', async () => {
  const { client } = fixture({ overrides: { bind: () => { throw Object.assign(new Error('private credential'), { code: 'SMART_PLUG_SYNC_TIMING_INELIGIBLE' }); } } });
  const response = await client.put('/api/smart-plug-sync/binding?terrarium=t').send({});
  expect(response.status).toBe(400);
  expect(response.body).toEqual({ code: 'SMART_PLUG_SYNC_TIMING_INELIGIBLE' });
});
