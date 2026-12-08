'use strict';
const express = require('express');
const request = require('supertest');
const { createSmartPlugSyncRouter } = require('../routes/smart-plug-sync');
const { decideApplicationAccess } = require('../lib/application-authorization');

function fixture({ authorized = true, paths, overrides = {}, pinned = true } = {}) {
  const result = { available: true, plugs: [], bindings: [] };
  const service = Object.assign({
    snapshot: jest.fn(() => result),
    register: jest.fn(() => result),
    remove: jest.fn(() => result),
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
  const removed = await client.delete('/api/smart-plug-sync/plugs').send({ plugId: 'plug-1' });
  expect(removed.status).toBe(200);
  expect(removed.headers['cache-control']).toBe('no-store');
  const body = { target: 'ventilation', plugId: 'plug-1', bulbOnly: true,
    expectedSchedule: { intervals: [{ start: '08:00', end: '09:00' }], timezone: 'UTC' } };
  expect((await client.put('/api/smart-plug-sync/binding?terrarium=t').send(body)).status).toBe(200);
  expect((await client.delete('/api/smart-plug-sync/binding?terrarium=t').send({ target: 'ventilation' })).status).toBe(200);
  expect(service.register).toHaveBeenCalledWith({ name: 'bulb' }, issuer);
  expect(service.remove).toHaveBeenCalledWith({ plugId: 'plug-1' }, issuer);
  expect(service.bind).toHaveBeenCalledWith(expect.any(Object), body, issuer);
  expect(service.stop).toHaveBeenCalledWith(expect.any(Object), { target: 'ventilation' });
});

test('refuses all operations without the Owner guard', async () => {
  const { client, service } = fixture({ authorized: false });
  expect((await client.get('/api/smart-plug-sync')).status).toBe(403);
  expect((await client.post('/api/smart-plug-sync/plugs')).status).toBe(403);
  expect((await client.delete('/api/smart-plug-sync/plugs')).status).toBe(403);
  expect((await client.put('/api/smart-plug-sync/binding?terrarium=t')).status).toBe(403);
  expect((await client.delete('/api/smart-plug-sync/binding?terrarium=t')).status).toBe(403);
  expect(service.snapshot).not.toHaveBeenCalled();
  expect(service.remove).not.toHaveBeenCalled();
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
  expect((await client.delete('/api/smart-plug-sync/plugs').send({})).status).toBe(403);
  expect((await client.put('/api/smart-plug-sync/binding?terrarium=t').send({})).status).toBe(403);
  expect((await client.get('/api/smart-plug-sync')).status).toBe(200);
  expect((await client.delete('/api/smart-plug-sync/binding?terrarium=t').send({})).status).toBe(200);
  expect(service.register).not.toHaveBeenCalled();
  expect(service.remove).not.toHaveBeenCalled();
  expect(service.bind).not.toHaveBeenCalled();
});

test.each([
  ['SMART_PLUG_SYNC_AUTH_REQUIRED', 400],
  ['SMART_PLUG_SYNC_UNSUPPORTED_DEVICE', 400],
  ['SMART_PLUG_SYNC_AUTH_FAILED', 400],
  ['SMART_PLUG_SYNC_HOST_NOT_ALLOWED', 403],
  ['SMART_PLUG_SYNC_PLUG_LIMIT', 409],
  ['SMART_PLUG_SYNC_DEVICE_UNREACHABLE', 502]
])('maps sanitized registration refusal %s to HTTP %d', async (code, status) => {
  const { client } = fixture({ overrides: { register: () => { throw Object.assign(new Error('private upstream'), { code }); } } });
  const response = await client.post('/api/smart-plug-sync/plugs').send({});
  expect(response.status).toBe(status);
  expect(response.body).toEqual({ code });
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

test('application authorization classifies DELETE /api/smart-plug-sync/plugs as active local Owner only', () => {
  const owner = { id: 'owner-1', role: 'owner' };
  const keeper = { id: 'keeper-1', role: 'keeper' };
  expect(decideApplicationAccess({ method: 'DELETE', path: '/api/smart-plug-sync/plugs', user: owner, role: 'owner', localAuthEnabled: true }))
    .toMatchObject({ allowed: true, classification: 'owner' });
  for (const denied of [
    { user: keeper, role: 'keeper', localAuthEnabled: true },
    { user: owner, role: 'owner', localAuthEnabled: false },
    { user: owner, role: 'owner', localAuthEnabled: true, isDemoScope: true },
    { user: null, role: undefined, localAuthEnabled: true }
  ]) {
    expect(decideApplicationAccess({ method: 'DELETE', path: '/api/smart-plug-sync/plugs', ...denied }))
      .toMatchObject({ allowed: false, status: 403, noStore: true });
  }
});
