'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createResidentLengthsRouter } = require('../routes/resident-lengths');
const { createResidentLengthsService } = require('../lib/services/resident-lengths');
const { mountResidentLengthRoutes } = require('../lib/route-wiring/resident-length-routes');
const { decide } = require('../lib/authorization');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { createRuntimeHandlers } = require('../lib/runtime-handlers');
const { injectRuntimeHandlers } = require('../lib/runtime-router');
const { createRuntimeRouteDeps } = require('../lib/server-wiring/runtime-route-deps');

const id = '123e4567-e89b-42d3-a456-426614174000';
const factories = { createResidentLengthsService, createResidentLengthsRouter };

describe('routes-resident-lengths', () => {
  test.each([
    ['GET', '/api/resident-lengths', 'history'],
    ['POST', '/api/resident-lengths', 'record'],
    ['POST', `/api/resident-lengths/${id}/corrections`, 'record'],
    ['PUT', '/api/resident-lengths/preference', 'preference'],
    ['GET', '/api/resident-lengths/export', 'exportHistory']
  ])('injected %s %s owns the complete service promise after response close', async (method, url, operation) => {
    const { EventEmitter } = require('events');
    const runtimeLifecycle = createRuntimeLifecycle();
    let release;
    const service = { [operation]: jest.fn(() => new Promise(resolve => { release = resolve; })) };
    const router = createResidentLengthsRouter({ ...createRuntimeRouteDeps(), service });
    const req = { method, url, query: {}, body: {} };
    const res = new EventEmitter();
    res.set = jest.fn();
    res.status = jest.fn(() => res);
    res.json = jest.fn();
    injectRuntimeHandlers(createRuntimeHandlers({ runtimeLifecycle }))(req, res, () => {});
    router(req, res, jest.fn());
    expect(service[operation]).toHaveBeenCalledTimes(1);
    const closed = jest.fn();
    runtimeLifecycle.registerResource('provider', closed);
    res.emit('close');
    const stop = runtimeLifecycle.shutdown('test');
    await new Promise(resolve => setImmediate(resolve));
    expect(closed).not.toHaveBeenCalled();
    release(operation === 'exportHistory' ? { format: 'json', body: { records: [] } } : { items: [], record: {} });
    expect((await stop).status).toBe('drained');
    expect(closed).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledTimes(1);
  });

  test('HTTP DTOs, mutation status, no-store, safe downloads and redacted I/O errors', async () => {
    const service = {
      history: jest.fn(async () => ({ items: [] })),
      record: jest.fn(async () => ({ record: {}, replayed: false })),
      preference: jest.fn(async () => ({ preferred_unit: 'cm', context_epoch: 'epoch' })),
      exportHistory: jest.fn(async () => ({ format: 'csv', body: 'csv\r\n' }))
    };
    const app = express();
    app.use(express.json());
    app.use(createResidentLengthsRouter({ service }));

    expect((await request(app).get('/api/resident-lengths?terrarium=h&resident_id=r')).headers['cache-control']).toBe('no-store');
    expect((await request(app).post('/api/resident-lengths').send({ x: 1 })).status).toBe(201);
    expect(service.record.mock.calls[0][0].body).toEqual({ x: 1 });

    service.record.mockResolvedValueOnce({ replayed: true });
    expect((await request(app).post(`/api/resident-lengths/${id}/corrections`).send({})).status).toBe(200);
    expect(service.record.mock.calls[1][0].recordId).toBe(id);

    expect((await request(app).put('/api/resident-lengths/preference').send({ unit: 'cm' })).body).toEqual({
      preferred_unit: 'cm',
      context_epoch: 'epoch'
    });

    const csv = await request(app).get('/api/resident-lengths/export');
    expect(csv.headers['content-disposition']).toBe('attachment; filename="resident-lengths.csv"');
    expect(csv.text).toBe('csv\r\n');

    service.exportHistory.mockResolvedValueOnce({ format: 'json', body: { records: [] } });
    expect((await request(app).get('/api/resident-lengths/export')).body).toEqual({ records: [] });

    service.history.mockRejectedValueOnce(new Error('/private/path'));
    const error = await request(app).get('/api/resident-lengths');
    expect(error.status).toBe(503);
    expect(error.text).not.toContain('/private/path');

    for (const status of [400, 409, 503]) {
      service.history.mockRejectedValueOnce(Object.assign(new Error('LENGTH_TEST'), { status, code: 'LENGTH_TEST' }));
      expect((await request(app).get('/api/resident-lengths')).body).toEqual({
        code: 'LENGTH_TEST',
        error: 'LENGTH_TEST',
        retryable: status !== 400
      });
    }
  });

  test.each([
    'GET /api/resident-lengths',
    'POST /api/resident-lengths',
    `POST /api/resident-lengths/${id}/corrections`,
    'PUT /api/resident-lengths/preference',
    'GET /api/resident-lengths/export'
  ])('central policy explicitly classifies %s', route => {
    const [method, url] = route.split(' ');
    for (const role of ['owner', 'keeper']) expect(decide({ role, method, path: url }).allowed).toBe(true);
    expect(decide({ role: 'corrupt', method, path: url }).allowed).toBe(false);
    expect(decide({ role: 'demo', method, path: url }).allowed).toBe(false);
    expect(decide({ role: 'keeper', isDemoScope: true, method, path: url }).allowed).toBe(true);
  });

  const roots = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function wired() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'length-route-'));
    roots.push(root);
    const p = {
      notesDir: path.join(root, 'arbitrary_Name'),
      terrariumId: 'arbitrary_Name',
      baselineJsonFile: path.join(root, 'arbitrary_Name/enclosure_baseline.json')
    };
    fs.mkdirSync(p.notesDir);
    const authority = {
      residents: [{ id: 'resident' }],
      context_epoch: 'a'.repeat(64),
      periods: [{ resident_id: 'resident', start_at: null, end_at: null }],
      installation_timezone: 'UTC'
    };
    const user = { role: 'keeper' };
    const session = { id: 'session' };
    const deps = {
      core: { fs, path, crypto },
      paths: { NOTES_DIR: root },
      dateFactory: () => new Date('2026-10-02T12:00:00Z'),
      constants: { INSTALLATION_TIMEZONE: 'UTC' },
      auth: {
        localAuthEnabled: () => true,
        getLocalAuthService: () => ({ sessionFromRequest: () => ({ user, session }) })
      },
      services: { lifecycleService: { load: () => authority, assertRepairClearLocked: async () => {} } },
      registry: { loadRegistry: () => ({ terrariums: [{ id: p.terrariumId }] }) },
      restoreBlocked: () => false,
      infrastructure: {
        assertWorkspaceGeneration: jest.fn(),
        withWorkspaceLifecycleLock: (_root, work) => work(),
        directorySizeBytes: () => 0,
        demoWorkspaceMaxBytes: 100000
      }
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.tPaths = p;
      req.auth = { user, session: { id: 'session' } };
      next();
    });
    const service = mountResidentLengthRoutes(deps, register => register(app), factories);
    const url = '/api/resident-lengths?terrarium=arbitrary_Name&resident_id=resident';
    const body = {
      operation_id: id,
      context_epoch: authority.context_epoch,
      measurement_type: 'svl',
      measurement_label: null,
      source_value: '120.50',
      source_unit: 'mm',
      measured_date: '2026-10-01'
    };
    return { app, deps, p, user, session, service, url, body };
  }

  test('composition uses auth-derived provenance and supports arbitrary registered names', async () => {
    const s = wired();
    const result = await request(s.app).post(s.url).send(s.body);
    expect(result.status).toBe(201);
    expect(result.body.record.actor).toEqual({ kind: 'keeper', label: 'Keeper' });

    s.user.role = 'owner';
    s.body.operation_id = crypto.randomUUID();
    s.body.measured_date = '2026-10-02';
    expect((await request(s.app).post(s.url).send(s.body)).body.record.actor.label).toBe('Owner');

    s.user.disabled = true;
    expect((await request(s.app).post(s.url).send(s.body)).status).toBe(403);
  });

  test.each(['json', 'csv'])('a pinned %s export cannot follow a same-ID replacement under the lock', async format => {
    const s = wired();
    const authority = s.deps.services.lifecycleService.load();
    const url = s.url.replace('lengths?', 'lengths/export?') + `&format=${format}&context_epoch=${authority.context_epoch}`;
    expect((await request(s.app).get(url)).status).toBe(200);
    s.deps.services.lifecycleService.assertRepairClearLocked = async () => {
      authority.context_epoch = 'b'.repeat(64);
      authority.residents[0].name = 'Replacement';
    };
    const blocked = await request(s.app).get(url);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('LENGTH_EPOCH_CONFLICT');
    expect(blocked.headers['content-disposition']).toBeUndefined();
    expect(blocked.body).not.toHaveProperty('records');
    Object.assign(s.p, { demo: true, workspaceRoot: path.dirname(s.p.notesDir), workspaceGeneration: 'generation' });
    expect((await request(s.app).get(url)).status).toBe(409);
  });

  test('HTTP endpoints enforce scope, dates, replay, corrections and exports', async () => {
    const s = wired();
    const result = await request(s.app).post(s.url).send(s.body);
    expect(result.status).toBe(201);
    const original = result.body.record;

    // Date collision
    const dup = await request(s.app).post(s.url).send({ ...s.body, operation_id: crypto.randomUUID() });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('LENGTH_DATE_CONFLICT');

    // Replay with original ID
    const replay = await request(s.app).post(s.url).send(s.body);
    expect(replay.status).toBe(200);
    expect(replay.body.record).toEqual(original);

    // Correction
    const corrUrl = `/api/resident-lengths/${original.record_id}/corrections?terrarium=arbitrary_Name&resident_id=resident`;
    const corrBody = { ...s.body, operation_id: crypto.randomUUID(), measured_date: '2026-09-30' };
    const corrRes = await request(s.app).post(corrUrl).send(corrBody);
    expect(corrRes.status).toBe(201);

    // History query
    const hist = await request(s.app).get(`${s.url}&series=svl`);
    expect(hist.status).toBe(200);
    expect(hist.body.total).toBe(1);

    // Preference
    const prefRes = await request(s.app).put('/api/resident-lengths/preference?terrarium=arbitrary_Name&resident_id=resident')
      .send({ unit: 'cm', context_epoch: s.deps.services.lifecycleService.load().context_epoch });
    expect(prefRes.status).toBe(200);
    expect(prefRes.body.preferred_unit).toBe('cm');

    // Export
    const exp = await request(s.app).get('/api/resident-lengths/export?terrarium=arbitrary_Name&resident_id=resident');
    expect(exp.status).toBe(200);
    expect(exp.body.format).toBe('gaia-resident-lengths');
  });

  test('wiring rejects unknown, reference and malicious scope without fallback', async () => {
    const s = wired();
    expect((await request(s.app).get(s.url.replace('arbitrary_Name', 'unknown'))).status).toBe(404);
    expect((await request(s.app).get(s.url.replace('arbitrary_Name', '..%2Fescape'))).status).toBe(400);

    s.deps.registry.loadRegistry = () => ({ terrariums: [] });
    expect((await request(s.app).get(s.url)).status).toBe(404);

    s.deps.registry.loadRegistry = () => ({ terrariums: [{ id: s.p.terrariumId, role: 'reference' }] });
    expect((await request(s.app).get(s.url)).status).toBe(404);
  });

  test('demo fences workspace generation, quota and session; never reaches real roots', async () => {
    const s = wired();
    s.p.demo = true;
    expect((await request(s.app).get(s.url)).status).toBe(403);

    s.p.workspaceRoot = path.dirname(s.p.notesDir);
    s.p.workspaceGeneration = 'generation';
    const result = await request(s.app).post(s.url).send(s.body);
    expect(result.status).toBe(201);
    expect(result.body.record.actor.kind).toBe('demo');

    s.session.id = 'changed';
    expect((await request(s.app).get(s.url)).status).toBe(403);
    s.session.id = 'session';

    s.deps.infrastructure.directorySizeBytes = () => 100000;
    expect((await request(s.app).get(s.url)).status).toBe(413);
  });

  test('local-auth-disabled provenance is explicit and demo remains forbidden', async () => {
    const s = wired();
    s.deps.auth.localAuthEnabled = () => false;
    const service = mountResidentLengthRoutes(s.deps, () => {}, factories);
    const input = {
      request: { tPaths: s.p },
      query: { terrarium: s.p.terrariumId, resident_id: 'resident' },
      body: s.body
    };
    expect((await service.record(input)).record.actor).toEqual({ kind: 'local', label: 'Local keeper' });

    s.p.demo = true;
    s.p.workspaceRoot = path.dirname(s.p.notesDir);
    s.p.workspaceGeneration = 'generation';
    input.request.auth = { session: { id: 'session' } };
    await expect(service.history(input)).rejects.toMatchObject({ status: 403 });
  });
});
