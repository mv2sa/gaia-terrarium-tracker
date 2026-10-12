'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createResidentCareScopeFence, matchesBinding } = require('../lib/resident-care-scope');
const { createResidentCareRouteScope } = require('../lib/resident-care-route-scope');
const { createResidentWeightsService } = require('../lib/services/resident-weights');
const { createResidentLengthsService } = require('../lib/services/resident-lengths');
const { contextEpoch } = require('../lib/occupancy-authority');

describe('resident-care-scope and resident-care-route-scope', () => {
  const roots = [];
  afterEach(() => {
    jest.restoreAllMocks();
    for (const r of roots.splice(0)) {
      try { fs.rmSync(r, { recursive: true, force: true }); } catch (_) {}
    }
  });

  function makeTmp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'care-scope-'));
    roots.push(dir);
    return dir;
  }

  describe('createResidentCareScopeFence', () => {
    function setupFence(overrides = {}) {
      const root = makeTmp();
      const p = {
        terrariumId: 'hab_1',
        notesDir: root,
        baselineJsonFile: path.join(root, 'enclosure_baseline.json')
      };
      fs.writeFileSync(p.baselineJsonFile, '{}');
      const authority = {
        residents: [{ id: 'res-1', name: 'Resident 1' }],
        context_epoch: 'a'.repeat(64)
      };
      let resolveTarget = p;
      const deps = {
        fs,
        resolveScope: () => resolveTarget,
        authorize: jest.fn(() => ({ kind: 'keeper', label: 'Keeper' })),
        restoreBlocked: jest.fn(() => false),
        assertRepairClearLocked: jest.fn(async () => {}),
        loadAuthority: jest.fn(() => authority),
        withDemoFence: jest.fn((_, work) => work()),
        prefix: 'TEST',
        ...overrides
      };
      const scoped = createResidentCareScopeFence(deps);
      return { root, p, authority, deps, scoped, setResolveTarget: t => { resolveTarget = t; } };
    }

    test('validates terrarium and resident_id query presence and format', async () => {
      const { scoped } = setupFence();
      await expect(scoped({ query: {} }, () => {})).rejects.toMatchObject({ code: 'TEST_SCOPE_REQUIRED', status: 400 });
      await expect(scoped({ query: { terrarium: 'hab_1' } }, () => {})).rejects.toMatchObject({ code: 'TEST_SCOPE_REQUIRED' });
      await expect(scoped({ query: { resident_id: 'res-1' } }, () => {})).rejects.toMatchObject({ code: 'TEST_SCOPE_REQUIRED' });
      await expect(scoped({ query: { terrarium: '..bad', resident_id: 'res-1' } }, () => {})).rejects.toMatchObject({ code: 'TEST_SCOPE_REQUIRED' });
      await expect(scoped({ query: { terrarium: 'hab_1', resident_id: 'INVALID_CAPS' } }, () => {})).rejects.toMatchObject({ code: 'TEST_SCOPE_REQUIRED' });
      await expect(scoped(null, () => {})).rejects.toMatchObject({ code: 'TEST_SCOPE_REQUIRED' });
    });

    test('executes task with context and returns result', async () => {
      const { scoped } = setupFence();
      const task = jest.fn(ctx => ({ ok: true, residentId: ctx.residentId }));
      const result = await scoped({ query: { terrarium: 'hab_1', resident_id: 'res-1' }, request: {} }, task);
      expect(result).toEqual({ ok: true, residentId: 'res-1' });
      expect(task).toHaveBeenCalled();
    });

    test('fails if notesDir changes between resolve calls', async () => {
      const { scoped, p } = setupFence();
      let callCount = 0;
      const scopedFlaky = createResidentCareScopeFence({
        fs,
        resolveScope: () => (callCount++ === 0 ? p : { ...p, notesDir: '/changed' }),
        authorize: () => ({ kind: 'keeper' }),
        restoreBlocked: () => false,
        assertRepairClearLocked: async () => {},
        loadAuthority: () => ({ residents: [{ id: 'res-1' }] }),
        prefix: 'TEST'
      });
      await expect(scopedFlaky({ query: { terrarium: 'hab_1', resident_id: 'res-1' } }, () => {}))
        .rejects.toMatchObject({ code: 'TEST_SCOPE_CHANGED', status: 409 });
    });

    test('fails if restore is blocked before or after async seam outside demo', async () => {
      let blocked = true;
      const { scoped } = setupFence({ restoreBlocked: () => blocked });
      await expect(scoped({ query: { terrarium: 'hab_1', resident_id: 'res-1' } }, () => {}))
        .rejects.toMatchObject({ code: 'TEST_RESTORE_BLOCKED', status: 503 });

      blocked = false;
      let afterSeam = false;
      const seamTmp = makeTmp();
      const seamScope = { terrariumId: 'hab_1', notesDir: seamTmp, baselineJsonFile: path.join(seamTmp, 'base.json') };
      fs.writeFileSync(seamScope.baselineJsonFile, '{}');
      const scopedAfterSeam = createResidentCareScopeFence({
        fs,
        resolveScope: () => seamScope,
        authorize: () => ({ kind: 'keeper' }),
        restoreBlocked: () => afterSeam,
        assertRepairClearLocked: async () => { afterSeam = true; },
        loadAuthority: () => ({ residents: [{ id: 'res-1' }] }),
        prefix: 'TEST'
      });
      await expect(scopedAfterSeam({ query: { terrarium: 'hab_1', resident_id: 'res-1' } }, () => {}))
        .rejects.toMatchObject({ code: 'TEST_RESTORE_BLOCKED', status: 503 });
    });

    test('fails with 503 unavailable on unreadable or corrupt authority without residents array', async () => {
      const { scoped } = setupFence({ loadAuthority: () => null });
      await expect(scoped({ query: { terrarium: 'hab_1', resident_id: 'res-1' } }, () => {}))
        .rejects.toMatchObject({ code: 'TEST_UNAVAILABLE', status: 503 });

      const { scoped: scopedCorrupt } = setupFence({ loadAuthority: () => ({ residents: 'not-array' }) });
      await expect(scopedCorrupt({ query: { terrarium: 'hab_1', resident_id: 'res-1' } }, () => {}))
        .rejects.toMatchObject({ code: 'TEST_UNAVAILABLE', status: 503 });

      // Preserve WEIGHT public codes
      const { scoped: scopedWeight } = setupFence({ prefix: 'WEIGHT', loadAuthority: () => null });
      await expect(scopedWeight({ query: { terrarium: 'hab_1', resident_id: 'res-1' } }, () => {}))
        .rejects.toMatchObject({ code: 'WEIGHT_UNAVAILABLE', status: 503 });
    });

    test('fails with 404 if resident genuinely not found in valid authority', async () => {
      const { scoped } = setupFence({ loadAuthority: () => ({ residents: [{ id: 'other' }] }) });
      await expect(scoped({ query: { terrarium: 'hab_1', resident_id: 'res-1' } }, () => {}))
        .rejects.toMatchObject({ code: 'TEST_RESIDENT_NOT_FOUND', status: 404 });

      const { scoped: scopedWeight } = setupFence({ prefix: 'WEIGHT', loadAuthority: () => ({ residents: [{ id: 'other' }] }) });
      await expect(scopedWeight({ query: { terrarium: 'hab_1', resident_id: 'res-1' } }, () => {}))
        .rejects.toMatchObject({ code: 'WEIGHT_RESIDENT_NOT_FOUND', status: 404 });
    });

    test('fails if lock is busy', async () => {
      const { root, p } = setupFence();
      const lockBusy = (_file, _work, opts) => { throw opts.busyError(); };
      const scopedBusy = createResidentCareScopeFence({
        fs,
        lock: lockBusy,
        resolveScope: () => p,
        authorize: () => ({ kind: 'keeper' }),
        restoreBlocked: () => false,
        assertRepairClearLocked: async () => {},
        loadAuthority: () => ({ residents: [{ id: 'res-1' }] }),
        prefix: 'TEST'
      });
      await expect(scopedBusy({ query: { terrarium: 'hab_1', resident_id: 'res-1' } }, () => {}))
        .rejects.toMatchObject({ code: 'TEST_LOCK_BUSY', status: 409 });
    });

    test('applies demo fence when scope has demo flag', async () => {
      const { root, p } = setupFence();
      const demoScope = { ...p, demo: true };
      let fenced = false;
      const scopedDemo = createResidentCareScopeFence({
        fs,
        resolveScope: () => demoScope,
        authorize: () => ({ kind: 'demo' }),
        restoreBlocked: () => true, // Demo ignores restoreBlocked
        assertRepairClearLocked: async () => {},
        loadAuthority: () => ({ residents: [{ id: 'res-1' }] }),
        withDemoFence: (_, work) => { fenced = true; return work(); },
        prefix: 'TEST'
      });
      const res = await scopedDemo({ query: { terrarium: 'hab_1', resident_id: 'res-1' } }, () => 'from_demo');
      expect(res).toBe('from_demo');
      expect(fenced).toBe(true);
    });

    test('supports default prefix for createResidentCareScopeFence', async () => {
      const { p } = setupFence();
      const defaultFence = createResidentCareScopeFence({
        fs,
        resolveScope: () => p,
        authorize: () => ({ kind: 'keeper' }),
        restoreBlocked: () => false,
        assertRepairClearLocked: async () => {},
        loadAuthority: () => ({ residents: [{ id: 'res-1' }] })
      });
      await expect(defaultFence({ query: {} }, () => {}))
        .rejects.toMatchObject({ code: 'CARE_SCOPE_REQUIRED', status: 400 });
    });
  });

  describe('createResidentCareRouteScope', () => {
    function setupRouteScope(prefix = 'TEST') {
      const root = makeTmp();
      const notesDir = path.join(root, 'notes');
      fs.mkdirSync(notesDir);
      const terrariumDir = path.join(notesDir, 'hab_1');
      fs.mkdirSync(terrariumDir);
      const baselineJsonFile = path.join(terrariumDir, 'enclosure_baseline.json');
      fs.writeFileSync(baselineJsonFile, '{}');

      const user = { role: 'keeper', disabled: false };
      const session = { id: 'session_123' };
      let localAuth = true;

      const deps = {
        core: { path, fs },
        paths: { NOTES_DIR: notesDir },
        auth: {
          localAuthEnabled: () => localAuth,
          getLocalAuthService: () => ({
            sessionFromRequest: () => ({ user, session })
          })
        },
        registry: {
          loadRegistry: () => ({ terrariums: [{ id: 'hab_1' }] })
        },
        infrastructure: {
          assertWorkspaceGeneration: jest.fn(),
          withWorkspaceLifecycleLock: jest.fn((_, work) => work()),
          directorySizeBytes: jest.fn(() => 0),
          demoWorkspaceMaxBytes: 100000
        }
      };

      const scope = createResidentCareRouteScope({ deps, prefix });
      const tPaths = {
        terrariumId: 'hab_1',
        notesDir: terrariumDir,
        baselineJsonFile
      };
      return { root, notesDir, terrariumDir, baselineJsonFile, user, session, deps, scope, tPaths, setLocalAuth: val => { localAuth = val; } };
    }

    test('resolveScope resolves normal terrarium paths and rejects mismatches', () => {
      const { scope, tPaths, deps } = setupRouteScope();
      const req = { tPaths };
      expect(scope.resolveScope(req, 'hab_1')).toBe(tPaths);

      // Mismatched terrarium ID
      expect(() => scope.resolveScope(req, 'wrong')).toThrow('TEST_TERRARIUM_NOT_FOUND');
      expect(() => scope.resolveScope({}, 'hab_1')).toThrow('TEST_TERRARIUM_NOT_FOUND');

      // Reference role rejected
      deps.registry.loadRegistry = () => ({ terrariums: [{ id: 'hab_1', role: 'reference' }] });
      expect(() => scope.resolveScope(req, 'hab_1')).toThrow('TEST_TERRARIUM_NOT_FOUND');

      // NotesDir or baseline mismatch
      deps.registry.loadRegistry = () => ({ terrariums: [{ id: 'hab_1' }] });
      const badPaths = { ...tPaths, notesDir: '/other' };
      expect(() => scope.resolveScope({ tPaths: badPaths }, 'hab_1')).toThrow('TEST_TERRARIUM_NOT_FOUND');
    });

    test('resolveScope handles demo scope validation', () => {
      const { scope, tPaths, deps } = setupRouteScope();
      const demoPaths = {
        ...tPaths,
        demo: true,
        workspaceRoot: '/demo/root',
        workspaceGeneration: 'gen_1'
      };
      const req = { tPaths: demoPaths, auth: { session: { id: 'session_123' } } };
      expect(scope.resolveScope(req, 'hab_1')).toBe(demoPaths);
      expect(deps.infrastructure.assertWorkspaceGeneration).toHaveBeenCalledWith(demoPaths);

      // Missing demo properties
      expect(() => scope.resolveScope({ tPaths: { ...demoPaths, workspaceRoot: null } }, 'hab_1'))
        .toThrow('TEST_DEMO_SCOPE_REQUIRED');
      expect(() => scope.resolveScope({ tPaths: { ...demoPaths, workspaceGeneration: null } }, 'hab_1'))
        .toThrow('TEST_DEMO_SCOPE_REQUIRED');
      expect(() => scope.resolveScope({ tPaths: demoPaths, auth: {} }, 'hab_1'))
        .toThrow('TEST_DEMO_SCOPE_REQUIRED');
    });

    test('authorize handles local, keeper, owner, and demo sessions', () => {
      const { scope, tPaths, user, session, setLocalAuth } = setupRouteScope();
      const req = { auth: { user, session } };

      // Keeper role
      expect(scope.authorize(req, tPaths)).toEqual({ kind: 'keeper', label: 'Keeper' });

      // Owner role
      user.role = 'owner';
      expect(scope.authorize(req, tPaths)).toEqual({ kind: 'keeper', label: 'Owner' });

      // Inactive/unauthorized user
      user.disabled = true;
      expect(() => scope.authorize(req, tPaths)).toThrow('TEST_FORBIDDEN');
      user.disabled = false;
      user.role = 'unknown';
      expect(() => scope.authorize(req, tPaths)).toThrow('TEST_FORBIDDEN');

      // Demo scope authorization
      user.role = 'keeper';
      const demoPaths = { ...tPaths, demo: true };
      expect(scope.authorize(req, demoPaths)).toEqual({ kind: 'demo', label: 'Demo keeper' });

      // Demo session mismatch
      const mismatchReq = { auth: { user, session: { id: 'other' } } };
      expect(() => scope.authorize(mismatchReq, demoPaths)).toThrow('TEST_FORBIDDEN');

      // Local auth disabled
      setLocalAuth(false);
      expect(scope.authorize(req, tPaths)).toEqual({ kind: 'local', label: 'Local keeper' });
      expect(() => scope.authorize(req, demoPaths)).toThrow('TEST_FORBIDDEN');
    });

    test('withDemoFence checks generation and quota', () => {
      const { scope, deps } = setupRouteScope();
      const p = { workspaceRoot: '/demo', workspaceGeneration: 'gen1' };
      const work = jest.fn(() => 'ok');

      expect(scope.withDemoFence(p, work)).toBe('ok');
      expect(deps.infrastructure.assertWorkspaceGeneration).toHaveBeenCalledWith(p);

      // Quota exceeded
      deps.infrastructure.directorySizeBytes = () => 100000;
      expect(() => scope.withDemoFence(p, work)).toThrow('TEST_DEMO_QUOTA');

      // Test default prefix
      const defaultRouteScope = createResidentCareRouteScope({ deps });
      expect(() => defaultRouteScope.resolveScope({}, 'hab_1')).toThrow('CARE_TERRARIUM_NOT_FOUND');
    });
  });

  describe('matchesBinding helper', () => {
    const binding = Object.freeze({
      terrariumId: 'hab_1',
      notesDir: '/notes/hab_1',
      baselineJsonFile: '/notes/hab_1/enclosure_baseline.json',
      demo: false,
      workspaceRoot: null,
      workspaceGeneration: null
    });

    test('validates matching and detects mismatched properties', () => {
      expect(matchesBinding(binding, binding)).toBe(true);
      expect(matchesBinding(null, binding)).toBe(false);
      expect(matchesBinding(undefined, binding)).toBe(false);
      expect(matchesBinding('not-object', binding)).toBe(false);
      expect(matchesBinding({ ...binding, terrariumId: 'hab_2' }, binding)).toBe(false);
      expect(matchesBinding({ ...binding, notesDir: '/notes/hab_2' }, binding)).toBe(false);
      expect(matchesBinding({ ...binding, baselineJsonFile: '/other' }, binding)).toBe(false);
      expect(matchesBinding({ ...binding, demo: true }, binding)).toBe(false);
      expect(matchesBinding({ ...binding, workspaceRoot: '/root' }, binding)).toBe(false);
      expect(matchesBinding({ ...binding, workspaceGeneration: 'gen' }, binding)).toBe(false);
    });
  });

  describe('Sec1M2: Real route-scope and public Weight and Length services recovery resilience', () => {
    function setupRealServiceHarness(serviceType = 'weight') {
      const root = makeTmp();
      const notesDir = path.join(root, 'notes');
      fs.mkdirSync(notesDir);
      const terrariumId = 'hab_1';
      const terrariumDir = path.join(notesDir, terrariumId);
      fs.mkdirSync(terrariumDir);
      const baselineJsonFile = path.join(terrariumDir, 'enclosure_baseline.json');
      const authority = {
        schema_version: 1,
        installation_timezone: 'UTC',
        residents: [{ id: 'res-1', name: 'Resident 1', species: 'Example', active: true }],
        primary_resident_id: 'res-1',
        periods: [{ resident_id: 'res-1', start_at: '2026-01-01T00:00:00Z', end_at: null }],
        provenance: { source: 'test' }
      };
      authority.context_epoch = contextEpoch(authority);
      fs.writeFileSync(baselineJsonFile, JSON.stringify(authority));

      const registry = { terrariums: [{ id: terrariumId }] };
      const user = { role: 'keeper', disabled: false };
      const session = { id: 'session_123' };
      let localAuth = true;
      let restoreBlockedState = false;

      const tPaths = { terrariumId, notesDir: terrariumDir, baselineJsonFile };
      const req = { tPaths, auth: { user, session } };

      const deps = {
        core: { path, fs, crypto },
        paths: { NOTES_DIR: notesDir },
        auth: {
          localAuthEnabled: () => localAuth,
          getLocalAuthService: () => ({ sessionFromRequest: () => ({ user, session }) })
        },
        registry: { loadRegistry: () => registry },
        infrastructure: {
          assertWorkspaceGeneration: jest.fn(),
          withWorkspaceLifecycleLock: jest.fn((_, work) => work()),
          directorySizeBytes: jest.fn(() => 0),
          demoWorkspaceMaxBytes: 100000
        }
      };

      const prefix = serviceType === 'weight' ? 'WEIGHT' : 'LENGTH';
      const routeScope = createResidentCareRouteScope({ deps, prefix });

      let repairHook = async (_p) => {};

      const serviceDeps = {
        fs,
        path,
        crypto,
        now: () => new Date('2026-06-15T12:00:00Z'),
        loadAuthority: () => authority,
        assertRepairClearLocked: async (p) => { await repairHook(p); },
        resolveScope: (r, t) => ({ ...routeScope.resolveScope(r, t) }),
        authorize: (r, p) => routeScope.authorize(r, p),
        restoreBlocked: () => restoreBlockedState,
        installationTimezone: 'UTC',
        withDemoFence: routeScope.withDemoFence
      };

      const service = serviceType === 'weight'
        ? createResidentWeightsService(serviceDeps)
        : createResidentLengthsService(serviceDeps);

      const weightBody = {
        operation_id: '123e4567-e89b-42d3-a456-426614174000',
        context_epoch: authority.context_epoch,
        source_value: '42.50',
        source_unit: 'g',
        measured_date: '2026-06-01'
      };

      const lengthBody = {
        operation_id: '123e4567-e89b-42d3-a456-426614174000',
        context_epoch: authority.context_epoch,
        measurement_type: 'svl',
        measurement_label: null,
        source_value: '120.50',
        source_unit: 'mm',
        measured_date: '2026-06-01'
      };

      const body = serviceType === 'weight' ? weightBody : lengthBody;
      const input = { request: req, query: { terrarium: terrariumId, resident_id: 'res-1' }, body };
      const careFile = path.join(terrariumDir, `care/resident-${serviceType}s.jsonl`);

      return {
        root,
        terrariumId,
        terrariumDir,
        baselineJsonFile,
        authority,
        registry,
        user,
        session,
        tPaths,
        req,
        deps,
        routeScope,
        service,
        serviceDeps,
        input,
        careFile,
        setRepairHook: (fn) => { repairHook = fn; },
        setRestoreBlocked: (val) => { restoreBlockedState = val; },
        setLocalAuth: (val) => { localAuth = val; },
        prefix
      };
    }

    test.each(['weight', 'length'])('fails closed if terrarium is removed from registry during recovery (%s)', async (serviceType) => {
      const h = setupRealServiceHarness(serviceType);
      h.setRepairHook(async () => {
        h.registry.terrariums = [];
      });

      await expect(h.service.record(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_TERRARIUM_NOT_FOUND`,
        status: 404
      });
      expect(fs.existsSync(h.careFile)).toBe(false);
    });

    test.each(['weight', 'length'])('fails closed if terrarium transitions to reference role during recovery (%s)', async (serviceType) => {
      const h = setupRealServiceHarness(serviceType);
      h.setRepairHook(async () => {
        h.registry.terrariums = [{ id: h.terrariumId, role: 'reference' }];
      });

      await expect(h.service.record(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_TERRARIUM_NOT_FOUND`,
        status: 404
      });
      expect(fs.existsSync(h.careFile)).toBe(false);
    });

    test.each(['weight', 'length'])('fails closed if resolveScope returns drifted path after await (%s)', async (serviceType) => {
      const h = setupRealServiceHarness(serviceType);
      h.setRepairHook(async () => {
        h.deps.paths.NOTES_DIR = path.join(h.root, 'drifted_notes');
        h.req.tPaths = {
          terrariumId: h.terrariumId,
          notesDir: path.join(h.deps.paths.NOTES_DIR, h.terrariumId),
          baselineJsonFile: path.join(h.deps.paths.NOTES_DIR, h.terrariumId, 'enclosure_baseline.json')
        };
      });

      await expect(h.service.record(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_SCOPE_CHANGED`,
        status: 409
      });
      expect(fs.existsSync(h.careFile)).toBe(false);
    });

    test.each(['weight', 'length'])('fails closed on in-place same-reference p mutation during recovery (%s)', async (serviceType) => {
      const h = setupRealServiceHarness(serviceType);
      h.req.tPaths = { ...h.tPaths };
      h.setRepairHook(async (p) => {
        p.notesDir = '/drifted/notes';
      });

      await expect(h.service.record(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_SCOPE_CHANGED`,
        status: 409
      });
      expect(fs.existsSync(h.careFile)).toBe(false);
    });

    test.each(['weight', 'length'])('fails closed if demo workspaceGeneration or workspaceRoot changes after await (%s)', async (serviceType) => {
      const h = setupRealServiceHarness(serviceType);
      h.tPaths.demo = true;
      h.tPaths.workspaceRoot = h.root;
      h.tPaths.workspaceGeneration = 'gen1';

      h.setRepairHook(async (p) => {
        p.workspaceGeneration = 'gen2';
      });

      await expect(h.service.record(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_SCOPE_CHANGED`,
        status: 409
      });
      expect(fs.existsSync(h.careFile)).toBe(false);
    });

    test.each(['weight', 'length'])('fails closed if auth is lost / revoked during recovery (%s)', async (serviceType) => {
      const h = setupRealServiceHarness(serviceType);
      h.setRepairHook(async () => {
        h.user.disabled = true;
      });

      await expect(h.service.record(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_FORBIDDEN`,
        status: 403
      });
      expect(fs.existsSync(h.careFile)).toBe(false);
    });

    test.each(['weight', 'length'])('fails closed if restore becomes blocked during recovery (%s)', async (serviceType) => {
      const h = setupRealServiceHarness(serviceType);
      h.setRepairHook(async () => {
        h.setRestoreBlocked(true);
      });

      await expect(h.service.record(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_RESTORE_BLOCKED`,
        status: 503
      });
      expect(fs.existsSync(h.careFile)).toBe(false);
    });
  });
});
