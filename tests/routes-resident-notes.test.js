'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createResidentNotesRouter } = require('../routes/resident-notes');
const { createResidentNotesService } = require('../lib/services/resident-notes');
const { mountResidentNoteRoutes } = require('../lib/route-wiring/resident-note-routes');
const { decide, CLASSIFICATIONS } = require('../lib/authorization');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { createRuntimeHandlers } = require('../lib/runtime-handlers');
const { injectRuntimeHandlers } = require('../lib/runtime-router');
const { createRuntimeRouteDeps } = require('../lib/server-wiring/runtime-route-deps');

const id = '123e4567-e89b-42d3-a456-426614174000';
const factories = { createResidentNotesService, createResidentNotesRouter };

describe('routes-resident-notes', () => {
  test.each([
    ['GET', '/api/resident-notes', 'list'],
    ['POST', '/api/resident-notes', 'create'],
    ['POST', '/api/resident-notes/links', 'link'],
    ['POST', `/api/resident-notes/${id}/revisions`, 'revise']
  ])('injected %s %s owns the complete service promise after response close', async (method, url, operation) => {
    const { EventEmitter } = require('events');
    const runtimeLifecycle = createRuntimeLifecycle();
    let release;
    const service = { [operation]: jest.fn(() => new Promise(resolve => { release = resolve; })) };
    const router = createResidentNotesRouter({ ...createRuntimeRouteDeps(), service });
    const req = { method, url, query: {}, body: {}, params: { noteId: id } };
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

    release(operation === 'list' ? { items: [] } : { item: { note_id: id }, replayed: false });
    expect((await stop).status).toBe('drained');
    expect(closed).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledTimes(1);
  });

  test('HTTP DTOs, mutation status, no-store, and redacted I/O errors', async () => {
    const service = {
      list: jest.fn(async () => ({ items: [] })),
      create: jest.fn(async () => ({ item: { note_id: id }, replayed: false })),
      revise: jest.fn(async () => ({ item: { note_id: id, note: 'new' }, replayed: false })),
      link: jest.fn(async () => ({ item: { note_id: id, source: { type: 'caretaker_note' } }, replayed: false }))
    };

    const app = express();
    app.use(express.json());
    app.use(createResidentNotesRouter({ service }));

    const getRes = await request(app).get('/api/resident-notes?terrarium=h&resident_id=r');
    expect(getRes.headers['cache-control']).toBe('no-store');
    expect(getRes.status).toBe(200);
    expect(getRes.body).toEqual({ items: [] });

    // create 201 on append, 200 on replay
    const postRes1 = await request(app).post('/api/resident-notes').send({ operation_id: id });
    expect(postRes1.status).toBe(201);
    expect(postRes1.body).toEqual({ note_id: id });

    service.create.mockResolvedValueOnce({ item: { note_id: id }, replayed: true });
    const postRes2 = await request(app).post('/api/resident-notes').send({ operation_id: id });
    expect(postRes2.status).toBe(200);
    expect(postRes2.body).toEqual({ note_id: id });

    // link 201 on append, 200 on replay
    const linkRes1 = await request(app).post('/api/resident-notes/links').send({ operation_id: id });
    expect(linkRes1.status).toBe(201);
    expect(linkRes1.body).toEqual({ note_id: id, source: { type: 'caretaker_note' } });

    service.link.mockResolvedValueOnce({ item: { note_id: id, source: { type: 'caretaker_note' } }, replayed: true });
    const linkRes2 = await request(app).post('/api/resident-notes/links').send({ operation_id: id });
    expect(linkRes2.status).toBe(200);

    // revise 201 on append, 200 on replay
    const reviseRes1 = await request(app).post(`/api/resident-notes/${id}/revisions`).send({ operation_id: id });
    expect(reviseRes1.status).toBe(201);
    expect(reviseRes1.body).toEqual({ note_id: id, note: 'new' });
    expect(service.revise.mock.calls[0][0].noteId).toBe(id);
    expect(service.revise.mock.calls[0][0].recordId).toBe(id);

    service.revise.mockResolvedValueOnce({ item: { note_id: id, note: 'new' }, replayed: true });
    const reviseRes2 = await request(app).post(`/api/resident-notes/${id}/revisions`).send({ operation_id: id });
    expect(reviseRes2.status).toBe(200);

    // Unhandled error redacts internal paths
    service.list.mockRejectedValueOnce(new Error('/private/fs/path/leak'));
    const errRes = await request(app).get('/api/resident-notes');
    expect(errRes.status).toBe(503);
    expect(errRes.body).toEqual({
      code: 'NOTE_UNAVAILABLE',
      error: 'Resident notes are unavailable.',
      retryable: true
    });
    expect(errRes.text).not.toContain('/private/fs/path/leak');

    // Typed errors
    for (const status of [400, 403, 404, 409, 413, 503]) {
      service.list.mockRejectedValueOnce(Object.assign(new Error('NOTE_ERR'), { status, code: 'NOTE_ERR' }));
      const r = await request(app).get('/api/resident-notes');
      expect(r.status).toBe(status);
      expect(r.body).toEqual({
        code: 'NOTE_ERR',
        error: 'NOTE_ERR',
        retryable: status === 503 || status === 409
      });
    }
  });

  test.each([
    'GET /api/resident-notes',
    'POST /api/resident-notes',
    'POST /api/resident-notes/links',
    `POST /api/resident-notes/${id}/revisions`
  ])('central policy explicitly classifies %s as keeper', route => {
    const [method, pathName] = route.split(' ');
    expect(decide({ role: 'keeper', method, path: pathName }))
      .toMatchObject({ allowed: true, classification: CLASSIFICATIONS.KEEPER });
  });

  test('mountResidentNoteRoutes wires resolveScope, authorize, withDemoFence and registers router', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'note-wiring-'));
    try {
      const notesDir = path.join(root, 'notes');
      const baselineFile = path.join(notesDir, 'habitat-1', 'enclosure_baseline.json');
      fs.mkdirSync(path.dirname(baselineFile), { recursive: true });
      fs.writeFileSync(baselineFile, JSON.stringify({ schema_version: 1, residents: [], periods: [] }));

      let routerRegistered = false;
      const registerApp = fn => {
        routerRegistered = true;
        const app = express();
        fn(app);
      };

      let localAuth = true;
      let sessionUser = { role: 'keeper', active: true };
      const deps = {
        core: { fs, path, crypto },
        paths: { NOTES_DIR: notesDir },
        auth: {
          localAuthEnabled: () => localAuth,
          getLocalAuthService: () => ({
            sessionFromRequest: () => ({ user: sessionUser, session: { id: 'ses-1' } })
          })
        },
        services: {
          lifecycleService: {
            load: jest.fn(() => ({ context_epoch: 'epoch-1', residents: [] })),
            assertRepairClearLocked: jest.fn()
          }
        },
        registry: {
          loadRegistry: () => ({
            terrariums: [{ id: 'habitat-1', role: 'managed' }]
          })
        },
        restoreBlocked: () => false,
        constants: { INSTALLATION_TIMEZONE: 'UTC' },
        dateFactory: () => new Date(),
        infrastructure: {
          assertWorkspaceGeneration: jest.fn(),
          withWorkspaceLifecycleLock: jest.fn((_root, work) => work()),
          directorySizeBytes: jest.fn(() => 100),
          demoWorkspaceMaxBytes: 100000
        },
        routeRuntime: createRuntimeRouteDeps()
      };

      const service = mountResidentNoteRoutes(deps, registerApp, factories);
      expect(routerRegistered).toBe(true);
      expect(typeof service.create).toBe('function');
      expect(typeof service.link).toBe('function');
      expect(typeof service.list).toBe('function');
      expect(typeof service.revise).toBe('function');

      // Test resolveScope and authorize logic via service calls
      // 1. Terrarium not found
      await expect(service.list({ request: { tPaths: { terrariumId: 'other' } }, query: { terrarium: 'habitat-1', date: '2026-08-01' } }))
        .rejects.toThrow('NOTE_TERRARIUM_NOT_FOUND');

      // 2. Local auth disabled
      localAuth = false;
      const validTPaths = {
        terrariumId: 'habitat-1',
        notesDir: path.join(notesDir, 'habitat-1'),
        observationsDir: path.join(notesDir, 'habitat-1', 'observations'),
        baselineJsonFile: baselineFile
      };
      const res = await service.list({ request: { tPaths: validTPaths }, query: { terrarium: 'habitat-1', date: '2026-08-01' } });
      expect(res.items).toEqual([]);

      // 3. Demo scope with local auth disabled -> 403 NOTE_FORBIDDEN
      const validDemoScope = {
        ...validTPaths,
        demo: true,
        workspaceRoot: root,
        workspaceGeneration: 1
      };
      await expect(service.list({
        request: { tPaths: validDemoScope, auth: { session: { id: 'ses-1' } } },
        query: { terrarium: 'habitat-1', date: '2026-08-01' }
      })).rejects.toThrow('NOTE_FORBIDDEN');

      // 4. Local auth enabled, inactive user
      localAuth = true;
      sessionUser = { role: 'viewer', active: true };
      await expect(service.list({ request: { tPaths: validTPaths }, query: { terrarium: 'habitat-1', date: '2026-08-01' } }))
        .rejects.toThrow('NOTE_FORBIDDEN');

      // 5. Demo scope with session mismatch
      sessionUser = { role: 'keeper', active: true };
      const demoTPaths = {
        ...validTPaths,
        demo: true,
        workspaceRoot: root,
        workspaceGeneration: 1
      };
      await expect(service.list({
        request: { tPaths: demoTPaths, auth: { session: { id: 'other-session' } } },
        query: { terrarium: 'habitat-1', date: '2026-08-01' }
      })).rejects.toThrow('NOTE_FORBIDDEN');

      // 6. Demo scope without workspaceRoot -> 403 NOTE_DEMO_SCOPE_REQUIRED
      await expect(service.list({
        request: { tPaths: { ...validTPaths, demo: true } },
        query: { terrarium: 'habitat-1', date: '2026-08-01' }
      })).rejects.toThrow('NOTE_DEMO_SCOPE_REQUIRED');

      // 7. Demo quota exceeded on write
      sessionUser = { role: 'keeper', active: true };
      deps.services.lifecycleService.load = () => ({
        context_epoch: 'epoch-1',
        residents: [{ id: 'r1', name: 'R1' }],
        periods: [{ resident_id: 'r1', start_at: '2026-01-01T00:00:00Z', end_at: null }]
      });
      deps.infrastructure.directorySizeBytes.mockReturnValueOnce(200000);
      await expect(service.create({
        request: { tPaths: { ...demoTPaths, observationsDir: path.join(notesDir, 'habitat-1', 'observations') }, auth: { session: { id: 'ses-1' } } },
        query: { terrarium: 'habitat-1', resident_id: 'r1' },
        body: { operation_id: id, context_epoch: 'epoch-1', date: '2026-08-01', note: 'test' }
      })).rejects.toThrow('NOTE_DEMO_QUOTA');

      // 7b. Demo scope successful read and create within quota (covers demo keeper)
      deps.infrastructure.directorySizeBytes.mockReturnValue(100);
      const demoList = await service.list({
        request: { tPaths: demoTPaths, auth: { session: { id: 'ses-1' } } },
        query: { terrarium: 'habitat-1', date: '2026-08-01' }
      });
      expect(demoList.items).toEqual([]);

      const demoCreate = await service.create({
        request: { tPaths: { ...demoTPaths, observationsDir: path.join(notesDir, 'habitat-1', 'observations') }, auth: { session: { id: 'ses-1' } } },
        query: { terrarium: 'habitat-1', resident_id: 'r1' },
        body: { operation_id: id, context_epoch: 'epoch-1', date: '2026-08-01', note: 'test by demo keeper' }
      });
      expect(demoCreate.item.actor).toEqual({ kind: 'demo', label: 'Demo keeper' });

      // 7c. Near-limit demo quota: large note refused 413, small note accepted
      deps.infrastructure.directorySizeBytes.mockReturnValue(99500);
      const largeNoteOpId = '123e4567-e89b-42d3-a456-000000000090';
      await expect(service.create({
        request: { tPaths: { ...demoTPaths, observationsDir: path.join(notesDir, 'habitat-1', 'observations') }, auth: { session: { id: 'ses-1' } } },
        query: { terrarium: 'habitat-1', resident_id: 'r1' },
        body: { operation_id: largeNoteOpId, context_epoch: 'epoch-1', date: '2026-08-02', note: 'x'.repeat(1000) }
      })).rejects.toThrow('NOTE_DEMO_QUOTA');

      const smallNoteOpId = '123e4567-e89b-42d3-a456-000000000091';
      const smallRes = await service.create({
        request: { tPaths: { ...demoTPaths, observationsDir: path.join(notesDir, 'habitat-1', 'observations') }, auth: { session: { id: 'ses-1' } } },
        query: { terrarium: 'habitat-1', resident_id: 'r1' },
        body: { operation_id: smallNoteOpId, context_epoch: 'epoch-1', date: '2026-08-02', note: 'small' }
      });
      expect(smallRes.replayed).toBe(false);

      // 7c. Real scope with owner role and triggering assertRepairClearLocked on create
      sessionUser = { role: 'owner', active: true };
      const createdItem = await service.create({
        request: { tPaths: validTPaths, auth: { session: { id: 'ses-1' } } },
        query: { terrarium: 'habitat-1', resident_id: 'r1' },
        body: { operation_id: '123e4567-e89b-42d3-a456-426614174001', context_epoch: 'epoch-1', date: '2026-08-01', note: 'test by owner' }
      });
      expect(createdItem.item.actor).toEqual({ kind: 'keeper', label: 'Owner' });
      expect(deps.services.lifecycleService.assertRepairClearLocked).toHaveBeenCalled();

      // 7d. Real scope with keeper role (covers Keeper label)
      sessionUser = { role: 'keeper', active: true };
      const keeperItem = await service.create({
        request: { tPaths: validTPaths, auth: { session: { id: 'ses-1' } } },
        query: { terrarium: 'habitat-1', resident_id: 'r1' },
        body: { operation_id: '123e4567-e89b-42d3-a456-426614174002', context_epoch: 'epoch-1', date: '2026-08-01', note: 'test by keeper' }
      });
      expect(keeperItem.item.actor).toEqual({ kind: 'keeper', label: 'Keeper' });

      // 8. Missing row from registry -> 404
      deps.registry.loadRegistry = () => ({ terrariums: [] });
      await expect(service.list({ request: { tPaths: validTPaths }, query: { terrarium: 'habitat-1', date: '2026-08-01' } }))
        .rejects.toThrow('NOTE_TERRARIUM_NOT_FOUND');

      // 9. Reference terrarium -> 404
      deps.registry.loadRegistry = () => ({
        terrariums: [{ id: 'habitat-1', role: 'reference' }]
      });
      await expect(service.list({ request: { tPaths: validTPaths }, query: { terrarium: 'habitat-1', date: '2026-08-01' } }))
        .rejects.toThrow('NOTE_TERRARIUM_NOT_FOUND');

      // 10. Mismatched notesDir or baselineJsonFile -> 404
      deps.registry.loadRegistry = () => ({
        terrariums: [{ id: 'habitat-1', role: 'managed' }]
      });
      await expect(service.list({ request: { tPaths: { ...validTPaths, notesDir: '/other' } }, query: { terrarium: 'habitat-1', date: '2026-08-01' } }))
        .rejects.toThrow('NOTE_TERRARIUM_NOT_FOUND');
      await expect(service.list({ request: { tPaths: { ...validTPaths, baselineJsonFile: '/other/baseline.json' } }, query: { terrarium: 'habitat-1', date: '2026-08-01' } }))
        .rejects.toThrow('NOTE_TERRARIUM_NOT_FOUND');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
