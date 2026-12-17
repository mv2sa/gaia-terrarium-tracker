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
    probePlug: jest.fn(() => result),
    bind: jest.fn(() => result),
    setSteadyOutput: jest.fn(() => result),
    startOverride: jest.fn(() => result),
    cancelOverride: jest.fn(() => result),
    readAuditLog: jest.fn(() => ({ events: [], hasMore: false, nextCursor: null, unparseableLines: 0, storage: {}, summary24h: {} })),
    exportAuditLog: jest.fn(() => ({ mode: 'sanitized', ndjson: '{"v":1}\n' })),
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

test('new Babylon routes (audit, download, probe, override) enforce Owner authority, scope, no-store, and sanitized errors', async () => {
  const { client, service, issuer } = fixture();
  const auditRes = await client.get('/api/smart-plug-sync/audit?limit=10&faultsOnly=1');
  expect(auditRes.status).toBe(200);
  expect(auditRes.headers['cache-control']).toBe('no-store');
  expect(service.readAuditLog).toHaveBeenCalledWith({ limit: '10', faultsOnly: '1' });

  const dlRes = await client.get('/api/smart-plug-sync/audit/download?mode=sanitized');
  expect(dlRes.status).toBe(200);
  expect(dlRes.headers['content-type']).toMatch(/application\/x-ndjson/);
  expect(dlRes.headers['content-disposition']).toBe('attachment; filename="smart-plug-sync-audit-sanitized.jsonl"');
  expect(dlRes.text).toBe('{"v":1}\n');

  const probeRes = await client.post('/api/smart-plug-sync/plugs/probe').send({ plugId: 'plug-1' });
  expect(probeRes.status).toBe(200);
  expect(service.probePlug).toHaveBeenCalledWith({ plugId: 'plug-1' }, issuer);

  const ovStart = await client.post('/api/smart-plug-sync/override?terrarium=t')
    .send({ target: 'main_lights', bindingId: 'b1', output: true, durationSec: 300 });
  expect(ovStart.status).toBe(200);
  expect(service.startOverride).toHaveBeenCalledWith(expect.any(Object), { target: 'main_lights', bindingId: 'b1', output: true, durationSec: 300 }, issuer);

  const ovCancel = await client.delete('/api/smart-plug-sync/override?terrarium=t')
    .send({ target: 'main_lights', bindingId: 'b1', overrideId: 'ov-1' });
  expect(ovCancel.status).toBe(200);
  expect(service.cancelOverride).toHaveBeenCalledWith(expect.any(Object), { target: 'main_lights', bindingId: 'b1', overrideId: 'ov-1' }, issuer);

  // Near-edge error exposes bounded maxAllowedSec; plug-fault maps to 409; download errors map cleanly
  const edgeFix = fixture({
    overrides: {
      startOverride: () => { throw Object.assign(new Error('edge'), { code: 'SMART_PLUG_SYNC_NEAR_EDGE', maxAllowedSec: 420 }); },
      exportAuditLog: () => { throw Object.assign(new Error('off'), { code: 'SMART_PLUG_SYNC_UNAVAILABLE' }); }
    }
  });
  const edgeRes = await edgeFix.client.post('/api/smart-plug-sync/override?terrarium=t').send({});
  expect(edgeRes.status).toBe(409);
  expect(edgeRes.body).toEqual({ code: 'SMART_PLUG_SYNC_NEAR_EDGE', maxAllowedSec: 420 });
  const cooldown = fixture({ overrides: {
    startOverride: () => { throw Object.assign(new Error('private'), { code: 'SMART_PLUG_SYNC_COOLDOWN' }); }
  } });
  const refusal = await cooldown.client.post('/api/smart-plug-sync/override?terrarium=t').send({});
  expect(refusal.status).toBe(409);
  expect(refusal.body).toEqual({ code: 'SMART_PLUG_SYNC_COOLDOWN' });
  const badDl = await edgeFix.client.get('/api/smart-plug-sync/audit/download');
  expect(badDl.status).toBe(503);
  expect(badDl.body).toEqual({ code: 'SMART_PLUG_SYNC_UNAVAILABLE' });

  // Classification in lib/application-authorization.js covers all new Babylon routes as Owner-only
  const owner = { id: 'owner-1', role: 'owner' };
  const keeper = { id: 'keeper-1', role: 'keeper' };
  for (const [method, routePath] of [
    ['GET', '/api/smart-plug-sync/audit'],
    ['GET', '/api/smart-plug-sync/audit/download'],
    ['POST', '/api/smart-plug-sync/plugs/probe'],
    ['POST', '/api/smart-plug-sync/override'],
    ['DELETE', '/api/smart-plug-sync/override']
  ]) {
    expect(decideApplicationAccess({ method, path: routePath, user: owner, role: 'owner', localAuthEnabled: true }))
      .toMatchObject({ allowed: true, classification: 'owner' });
    expect(decideApplicationAccess({ method, path: routePath, user: keeper, role: 'keeper', localAuthEnabled: true }))
      .toMatchObject({ allowed: false, status: 403, noStore: true });
    expect(decideApplicationAccess({ method, path: routePath, user: owner, role: 'owner', localAuthEnabled: true, isDemoScope: true }))
      .toMatchObject({ allowed: false, status: 403, noStore: true });
  }
});
