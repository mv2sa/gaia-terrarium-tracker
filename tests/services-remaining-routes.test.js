'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createApp } = require('../lib/create-app');
const { createRuntimeContext } = require('../lib/runtime-context');
const { createCaretakerNoteService, validDate } = require('../lib/services/caretaker-note');
const { touchWorkspaceActivity, withWorkspaceLifecycleLock, assertWorkspaceGeneration } = require('../lib/demo-workspace');
const { createDiagnosticService } = require('../lib/services/diagnostic');
const { createStaticService } = require('../lib/services/static');
const { createTerrariumsService } = require('../lib/services/terrariums');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { createStaticRouter } = require('../routes/static');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'services-remaining-routes-'));

function resetRoot() {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
}

function quietLogger() {
  return { log: jest.fn(), error: jest.fn() };
}

beforeEach(resetRoot);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('status and static extracted services', () => {

  test('resolves timelapse sources and static route 404/default createApp fallbacks', async () => {
    const latest = path.join(root, 'latest.mp4');
    const stateVideo = path.join(root, 'state.mp4');
    const defaultVideo = path.join(root, 'default.mp4');
    fs.writeFileSync(latest, 'latest');
    fs.writeFileSync(stateVideo, 'state');
    fs.writeFileSync(defaultVideo, 'default');

    let latestResult = { outputPath: latest };
    let stateResult = { outputPath: stateVideo };
    const service = createStaticService({
      fs,
      defaultTimelapseVideoPath: defaultVideo,
      findLatestGeneratedTimelapseVideo: () => latestResult,
      getRenderState: () => stateResult
    });
    expect(service.timelapseVideoPath('primary')).toBe(latest);
    latestResult = null;
    expect(service.timelapseVideoPath('primary')).toBe(stateVideo);
    stateResult = {};
    expect(service.timelapseVideoPath('primary')).toBe(defaultVideo);
    fs.rmSync(defaultVideo);
    expect(service.timelapseVideoPath('primary')).toBeNull();

    const app = express();
    app.use((req, res, next) => { req.tPaths = { terrariumId: 'primary' }; next(); });
    app.use(createStaticRouter({ publicDir: root, setAppShellNoCacheHeaders: jest.fn(), service }));
    await expect(request(app).get('/timelapse.mp4')).resolves.toMatchObject({ status: 404, text: 'Timelapse video not generated yet.' });

    fs.writeFileSync(path.join(root, 'index.html'), 'app shell');
    const runtime = createRuntimeContext({
      publicDir: root,
      setAppShellNoCacheHeaders: jest.fn(),
      mountAuthRoutes: jest.fn(),
      mountRoutes: jest.fn(),
      mountImageRoutes: jest.fn(),
      middleware: {
        terrariumScoping: { explicitTerrariumId: () => 'primary', invalidTerrariumId: 'INVALID', getTerrariumPaths: () => ({ terrariumId: 'primary' }), rejectUnresolvedTerrariumScope: () => false },
        localAuth: { getLocalAuthService: () => ({ sessionFromRequest: () => null }), localAuthEnabled: () => false, localAuthApiPaths: new Set(), localAuthStyleguideBypass: () => false, localAuthStyleguidePaths: new Set() }
      }
    });
    const fallback = await request(createApp(runtime)).get('/timelapse.mp4');
    expect(fallback.status).toBe(404);
  });
});

describe('caretaker note service', () => {
  function service(overrides = {}) {
    return createCaretakerNoteService({
      fs,
      observationJsonlPath: (dir, date) => validDate(date) ? path.join(dir, `${date}-observations.jsonl`) : null,
      runDailyReportBackground: (tPaths, opts, cb) => cb(null),
      triggerRollupReports: jest.fn(),
      demoReportSimulator: { simulateExistingReport: jest.fn() },
      dateFactory: () => new Date('2026-07-10T12:00:00Z'),
      logger: quietLogger(),
      ...overrides
    });
  }

  test('validates dates, missing paths, parse errors, and background compile failures', async () => {
    expect(validDate('2026-07-10')).toBe(true);
    expect(validDate('07-10-2026')).toBe(false);
    const tPaths = { observationsDir: path.join(root, 'obs') };
    expect(service().getNote(tPaths, 'bad')).toMatchObject({ status: 400 });
    expect(await service().saveNote(tPaths, {})).toMatchObject({ status: 400 });
    expect(service({ observationJsonlPath: () => null }).getNote(tPaths, '2026-07-10')).toMatchObject({ status: 400 });
    expect(service().getNote(tPaths, '2026-07-10')).toEqual({ body: { note: '' } });

    fs.mkdirSync(tPaths.observationsDir, { recursive: true });
    fs.writeFileSync(path.join(tPaths.observationsDir, '2026-07-10-observations.jsonl'), '{bad json}\n', 'utf8');
    expect(service().getNote(tPaths, '2026-07-10')).toEqual({ body: { note: '' } });
    expect(fs.readFileSync(path.join(tPaths.observationsDir, '2026-07-10-observations.jsonl'), 'utf8')).toBe('{bad json}\n');

    const logger = quietLogger();
    const saved = await service({ runDailyReportBackground: (paths, opts, cb) => cb(new Error('compile failed')), logger })
      .saveNote({ observationsDir: path.join(root, 'new-obs') }, { date: '2026-07-11', note: 'fed', actions: { misted: true } });
    expect(saved.body.entry).toMatchObject({ note: 'fed', timestamp: '2026-07-10T12:00:00.000Z' });
    expect(saved.body.entry).not.toHaveProperty('actions');
    expect(logger.error).not.toHaveBeenCalled();

    const rollup = jest.fn();
    const success = await service({ triggerRollupReports: rollup }).saveNote(tPaths, { date: '2026-07-12' });
    expect(success.body.entry).toMatchObject({ note: '' });
    expect(rollup).not.toHaveBeenCalled();
    fs.writeFileSync(path.join(tPaths.observationsDir, '2026-07-13-observations.jsonl'), JSON.stringify({ image: 'x.jpg' }) + '\n', 'utf8');
    expect(service().getNote(tPaths, '2026-07-13')).toEqual({ body: { note: '' } });
    // Byte-preserving save: a malformed pre-existing line is kept verbatim and the note is appended
    // (no reserialize, no 500), rather than the old parse-then-rewrite that failed on bad JSON.
    const badFile = path.join(tPaths.observationsDir, '2026-07-14-observations.jsonl');
    fs.writeFileSync(badFile, '{bad json}\n', 'utf8');
    const overBad = await service().saveNote(tPaths, { date: '2026-07-14', note: 'x' });
    expect(overBad.body.success).toBe(true);
    expect(fs.readFileSync(badFile, 'utf8')).toContain('{bad json}');
    expect(fs.readFileSync(badFile, 'utf8')).toContain('"caretaker_note"');
  });

  test('persists Demo notes only in the reviewed workspace without starting either report compiler', async () => {
    const runDailyReportBackground = jest.fn();
    const demoReportSimulator = { simulateExistingReport: jest.fn(() => ({ demo: true })) };
    const workspaceRoot = path.join(root, 'demo');
    fs.mkdirSync(workspaceRoot);
    const { generation } = touchWorkspaceActivity(workspaceRoot);
    const tPaths = { observationsDir: path.join(workspaceRoot, 'observations'), demo: true, workspaceRoot, workspaceGeneration: generation };
    const notes = service({ runDailyReportBackground, demoReportSimulator, withWorkspaceLifecycleLock, assertWorkspaceGeneration });
    const date = '2026-07-15';
    const result = await notes.saveNote(tPaths, { date, note: 'reviewed' });

    expect(result.body.success).toBe(true);
    expect(notes.getNote(tPaths, date).body.note).toBe('reviewed');
    const stale = await notes.saveNote({ ...tPaths, workspaceGeneration: 'stale' }, { date, note: 'wrong workspace' });
    expect(stale).toMatchObject({ status: 409, body: { code: 'DEMO_WORKSPACE_STALE' } });
    expect(notes.getNote(tPaths, date).body.note).toBe('reviewed');
    expect(demoReportSimulator.simulateExistingReport).not.toHaveBeenCalled();
    expect(runDailyReportBackground).not.toHaveBeenCalled();
  });

  test('returns 500 when the observation store write fails', async () => {
    const tPaths = { observationsDir: path.join(root, 'boom-obs') };
    const failing = service({
      observationLogStore: { appendObservationEntry: async () => { throw new Error('disk gone'); } }
    });
    expect(await failing.saveNote(tPaths, { date: '2026-07-16', note: 'x' })).toMatchObject({ status: 500 });
  });
});

describe('terrariums service', () => {
  function terrariumDeps(overrides = {}) {
    const notesDir = path.join(root, 'notes');
    const registryFile = path.join(notesDir, 'terrariums.json');
    fs.mkdirSync(notesDir, { recursive: true });
    let registry = { default_terrarium: 'primary', terrariums: [{ id: 'primary', name: 'Primary', species: 'Gecko', theme: 'tropical' }, { id: 'secondary', name: 'Secondary', species: 'Skink', theme: 'savannah' }] };
    fs.writeFileSync(registryFile, JSON.stringify(registry), 'utf8');
    return {
      fs,
      path,
      notesDir,
      registryFile,
      loadRegistry: jest.fn(() => registry),
      saveRegistry: jest.fn(next => { registry = next; fs.writeFileSync(registryFile, JSON.stringify(next), 'utf8'); }),
      mutateRegistryDurablySync: jest.fn(mutator => { const outcome = mutator(registry); registry = outcome.registry || outcome; outcome.publish?.(registry, () => {}); fs.writeFileSync(registryFile, JSON.stringify(registry), 'utf8'); return registry; }),
      getRegistryTerrariums: jest.fn(reg => (Array.isArray(reg.terrariums) ? reg.terrariums : []).filter(t => t && t.id)),
      isReferenceZone: jest.fn(item => (typeof item === 'string' ? item === 'ambient' : item && item.role === 'reference')),
      findPreservedTerrariumByName: jest.fn(() => null),
      slugifyTerrariumId: jest.fn(value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')),
      isReservedOperationalRootName: jest.fn(id => id === 'scripts'),
      reservedTerrariumIds: new Set(['ambient']),
      referenceRole: 'reference',
      terrariumDataExistsOnDisk: jest.fn(() => false),
      readTerrariumManifest: jest.fn(() => null),
      singleEmojiPattern: /^.$/u,
      terrariumThemes: new Set(['tropical', 'savannah']),
      terrariumThemeError: 'bad theme',
      getTerrariumPaths: jest.fn(id => ({ baselineJsonFile: path.join(notesDir, id, 'enclosure_baseline.json') })),
      buildSeedBaseline: jest.fn(fields => ({ fields })),
      writeBaselineFiles: jest.fn(),
      writeTerrariumManifest: jest.fn(),
      getTerrariumTimelapseOutputDir: jest.fn(id => path.join(root, 'public', 'timelapse', id)),
      renderStates: new Map([['secondary', {}]]),
      isDemoTerrariumId: jest.fn(id => String(id || '').startsWith('demo-')),
      getDemoTerrariumForSession: jest.fn(() => null),
      logger: quietLogger(),
      _getRegistry: () => registry,
      _setRegistry: next => { registry = next; },
      ...overrides
    };
  }

  test('covers registry, create, update, delete, restore, and failure paths', async () => {
    let deps = terrariumDeps();
    let service = createTerrariumsService(deps);
    expect(service.registryPayload().body.needs_setup).toBe(false);
    expect(deps.loadRegistry).toHaveBeenCalledWith({ strict: true });
    fs.rmSync(deps.registryFile, { force: true });
    deps.loadRegistry.mockReturnValue({ default_terrarium: null, terrariums: [] });
    expect(service.registryPayload()).toEqual({ body: { default_terrarium: null, terrariums: [], needs_setup: true } });
    deps.getDemoTerrariumForSession.mockReturnValue({
      id: 'demo-arcadia',
      name: 'Arcadia',
      species: 'Crested gecko',
      demo: true
    });
    expect(service.registryPayload('session-a')).toEqual({
      body: {
        scope: 'demo',
        default_terrarium: 'demo-arcadia',
        terrariums: [expect.objectContaining({ id: 'demo-arcadia', name: 'Arcadia', demo: true })],
        needs_setup: false
      }
    });
    expect(deps.getDemoTerrariumForSession).toHaveBeenCalledWith('session-a');
    deps = terrariumDeps({ loadRegistry: jest.fn(() => { throw new Error('bad registry'); }) });
    expect(createTerrariumsService(deps).registryPayload()).toEqual({
      status: 500,
      body: { error: 'Terrarium registry is unavailable', code: 'REGISTRY_UNAVAILABLE' }
    });

    deps = terrariumDeps({
      getDemoTerrariumForSession: jest.fn(() => ({ id: 'primary', name: 'Duplicate Demo' }))
    });
    const demoRegistry = createTerrariumsService(deps).registryPayload('session-a').body;
    expect(demoRegistry).toMatchObject({ scope: 'demo', default_terrarium: 'primary' });
    expect(demoRegistry.terrariums).toEqual([{ id: 'primary', name: 'Duplicate Demo', demo: true }]);
    expect(demoRegistry.terrariums.some(row => row.id === 'secondary')).toBe(false);

    deps = terrariumDeps();
    delete deps.isDemoTerrariumId;
    expect((await createTerrariumsService(deps).createTerrarium({
      id: 'demo-compatible-default',
      name: 'Default Predicate',
      species: 'Frog'
    })).status).toBe(201);

    deps = terrariumDeps();
    service = createTerrariumsService(deps);
    expect(await service.createTerrarium({})).toMatchObject({ status: 400 });
    expect(await service.createTerrarium({ name: '!!!', species: 'Frog' })).toMatchObject({ status: 400 });
    expect(await service.createTerrarium({ name: 'Scripts', species: 'Frog' })).toMatchObject({ status: 400 });
    expect(await service.createTerrarium({ id: 'auth', name: 'Auth', species: 'Frog' })).toMatchObject({ status: 400 });
    expect(await service.createTerrarium({ id: 'primary', name: 'Other', species: 'Frog' })).toMatchObject({ status: 409 });
    expect(await service.createTerrarium({ id: 'ambient', name: 'Ambient', species: 'Frog' })).toMatchObject({ status: 400 });
    expect(await service.createTerrarium({ id: 'demo-tropical', name: 'Demo Tank', species: 'Frog' })).toMatchObject({ status: 400 });
    expect(await service.createTerrarium({ name: 'Icon', species: 'Frog', icon: 'ab' })).toMatchObject({ status: 400 });
    expect(await service.createTerrarium({ name: 'Theme', species: 'Frog', theme: 'desert' })).toMatchObject({ status: 400 });
    expect(await service.createTerrarium({ name: 'No Species' })).toMatchObject({ status: 400 });
    const created = await service.createTerrarium({ name: 'New Tank', species: 'Frog', resident: 'Froggy', cameraPrefix: 'cam', hasCamera: true, hasSensors: true, icon: '🦎' });
    expect(created.status).toBe(201);
    expect(deps.writeBaselineFiles).toHaveBeenCalled();
    expect((await service.createTerrarium({ name: 'Plain Tank', species: 'Frog' })).status).toBe(201);
    const committedError = Object.assign(new Error('markdown'), { authoritativeCommitted: true });
    const committedDeps = terrariumDeps({ terrariumDataExistsOnDisk: () => true,
      writeBaselineFiles: jest.fn(() => { throw committedError; }) });
    const committed = await createTerrariumsService(committedDeps).createTerrarium({ name: 'Committed Tank', species: 'Frog' });
    expect(committed.status).toBe(201);
    expect(committedDeps.logger.error).toHaveBeenCalledWith('[terrariums] Baseline Markdown regeneration is required:', committedError);
    const failedDeps = terrariumDeps({ writeBaselineFiles: jest.fn(() => { throw new Error('baseline failed'); }) });
    expect((await createTerrariumsService(failedDeps).createTerrarium({ name: 'Failed Baseline Tank', species: 'Frog' })).status).toBe(500);

    deps = terrariumDeps();
    deps._setRegistry({ default_terrarium: 'ambient', terrariums: [{ id: 'ambient', name: 'Room', role: 'reference' }] });
    expect((await createTerrariumsService(deps).createTerrarium({ name: 'First Animal', species: 'Frog' })).body.default_terrarium).toBe('first-animal');
    deps = terrariumDeps();
    deps._setRegistry({ default_terrarium: null, terrariums: 'bad' });
    expect((await createTerrariumsService(deps).createTerrarium({ name: 'Bad Registry Array', species: 'Frog' })).status).toBe(201);
    deps = terrariumDeps();
    deps._setRegistry({ default_terrarium: 'ambient', terrariums: [{ id: 'primary', name: 'Primary', species: 'Gecko' }] });
    expect((await createTerrariumsService(deps).createTerrarium({ name: 'Animal With Reference Default', species: 'Frog' })).body.default_terrarium).toBe('animal-with-reference-default');

    const restoredManifest = { id: 'old-id', name: 'Old Name', theme: 'savannah', role: 'reference' };
    deps = terrariumDeps({ findPreservedTerrariumByName: jest.fn(() => restoredManifest), reservedTerrariumIds: new Set(['old-id']) });
    service = createTerrariumsService(deps);
    expect((await service.createTerrarium({ name: 'Old Name' })).body.created).toBe('old-id');
    deps = terrariumDeps({ findPreservedTerrariumByName: jest.fn(() => ({ id: 'ambient', name: 'Ambient', role: 'reference', theme: 'tropical' })), reservedTerrariumIds: new Set(['ambient']) });
    deps._setRegistry({ default_terrarium: null, terrariums: [{ id: 'primary', name: 'Primary', species: 'Gecko' }] });
    expect((await createTerrariumsService(deps).createTerrarium({ name: 'Ambient' })).body.default_terrarium).toBeNull();

    deps = terrariumDeps();
    service = createTerrariumsService(deps);
    expect(service.updateTerrarium('missing', { name: 'Nope' })).toMatchObject({ status: 404 });
    expect(service.updateTerrarium('primary', {})).toMatchObject({ status: 400 });
    expect(service.updateTerrarium('primary', { name: 'Primary', icon: 'ab' })).toMatchObject({ status: 400 });
    expect(service.updateTerrarium('primary', { name: 'Primary', theme: 'bad' })).toMatchObject({ status: 400 });
    expect(service.updateTerrarium('primary', { name: 'Renamed', icon: '', cameraPrefix: '', hasCamera: false, hasSensors: true }).body.terrariums[0]).toMatchObject({ name: 'Renamed', has_camera: false, has_sensors: true });
    expect(service.updateTerrarium('primary', { name: 'Theme Default' }).body.terrariums[0].theme).toBe('tropical');
    deps._setRegistry({ default_terrarium: 'primary', terrariums: [{ id: 'primary', name: 'Primary' }] });
    expect(service.updateTerrarium('primary', { name: 'Fallback Theme' }).body.terrariums[0].theme).toBe('tropical');
    deps = terrariumDeps({ getRegistryTerrariums: jest.fn(() => [{ id: 'primary', name: 'Primary' }]) });
    deps._setRegistry({ default_terrarium: 'primary', terrariums: 'bad' });
    expect(createTerrariumsService(deps).updateTerrarium('primary', { name: 'Array Fallback' })).toMatchObject({ status: 409 });
    deps = terrariumDeps({ mutateRegistryDurablySync: jest.fn(() => { throw new Error('rename failed'); }) });
    expect(createTerrariumsService(deps).updateTerrarium('primary', { name: 'Primary' })).toMatchObject({ status: 500 });

    deps = terrariumDeps();
    service = createTerrariumsService(deps);
    expect(service.deleteTerrarium('missing')).toMatchObject({ status: 404 });
    deps._setRegistry({ default_terrarium: 'primary', terrariums: [{ id: 'primary', name: 'Primary' }] });
    expect(service.deleteTerrarium('primary')).toMatchObject({ status: 400 });
    deps._setRegistry({ default_terrarium: 'secondary', terrariums: [{ id: 'primary', name: 'Primary' }, { id: 'secondary', name: 'Secondary' }] });
    const removed = service.deleteTerrarium('secondary', { preserveData: false });
    expect(removed.body).toMatchObject({ removed: 'secondary', preservedData: false, default_terrarium: 'primary' });
    expect(deps.renderStates.has('secondary')).toBe(false);
    deps._setRegistry({ default_terrarium: null, terrariums: [{ id: 'ambient', name: 'Room', role: 'reference' }] });
    expect(service.deleteTerrarium('ambient').body.default_terrarium).toBeNull();
    deps = terrariumDeps({ getRegistryTerrariums: jest.fn(reg => Array.isArray(reg.terrariums) ? reg.terrariums : [{ id: 'secondary', name: 'Secondary' }]) });
    deps._setRegistry({ default_terrarium: 42, terrariums: 'bad' });
    expect(createTerrariumsService(deps).deleteTerrarium('secondary')).toMatchObject({ status: 400 });
    deps = terrariumDeps({ mutateRegistryDurablySync: jest.fn(() => { throw new Error('save failed'); }) });
    expect(createTerrariumsService(deps).deleteTerrarium('secondary')).toMatchObject({ status: 500 });
    expect(await createTerrariumsService(deps).createTerrarium({ name: 'Fragile', species: 'Frog' })).toMatchObject({ status: 500 });
  });

  test('defaults isDemoTerrariumId to a no-op when the dependency is omitted', async () => {
    const deps = terrariumDeps({ isDemoTerrariumId: undefined });
    const service = createTerrariumsService(deps);
    expect((await service.createTerrarium({ id: 'demo-tropical', name: 'Demo Tank', species: 'Frog' })).status).toBe(201);
  });

  test('maps registry concurrency conflicts to retryable 409 responses', async () => {
    const conflict = () => { throw Object.assign(new Error('concurrent registry change'), { code: 'REGISTRY_CAS_MISMATCH', retryable: true }); };
    const deps = terrariumDeps({ mutateRegistryDurablySync: conflict });
    const service = createTerrariumsService(deps);
    await expect(service.createTerrarium({ name: 'Concurrent', species: 'Frog' })).resolves.toMatchObject({ status: 409, body: { code: 'REGISTRY_CAS_MISMATCH', retryable: true } });
    expect(service.updateTerrarium('primary', { name: 'Concurrent' })).toMatchObject({ status: 409, body: { code: 'REGISTRY_CAS_MISMATCH', retryable: true } });
    expect(service.deleteTerrarium('secondary')).toMatchObject({ status: 409, body: { code: 'REGISTRY_CAS_MISMATCH', retryable: true } });
  });

  test('validates camera prefixes without blocking incremental repair of legacy registries', async () => {
    const service = createTerrariumsService(terrariumDeps());
    expect(service.cameraConfigurationValidation(
      [{ id: 'one', has_camera: true }],
      [{ id: 'one', has_camera: true }, { id: 'two', has_camera: true }]
    )).toMatchObject({
      status: 409,
      body: {
        code: 'CAMERA_PREFIX_REQUIRED',
        camera_status: { missingPrefixOwnerIds: ['one', 'two'] }
      }
    });
    expect(service.cameraConfigurationValidation(
      [{ id: 'one', has_camera: true }, { id: 'two', has_camera: true }],
      [{ id: 'one', has_camera: true, camera_prefix: 'one' }, { id: 'two', has_camera: true }]
    )).toMatchObject({
      status: 409,
      body: {
        camera_status: { missingPrefixOwnerIds: ['two'] }
      }
    });
    expect(service.cameraConfigurationValidation(
      [{ id: 'one', has_camera: true, camera_prefix: 'one' }],
      [{ id: 'one', has_camera: true, camera_prefix: 'one' }]
    )).toBeNull();
    expect(service.cameraConfigurationValidation(
      [{ id: 'arbitrary-one', has_camera: true, camera_prefix: 'north' }],
      [
        { id: 'arbitrary-one', has_camera: true, camera_prefix: 'north' },
        { id: 'arbitrary-two', has_camera: true, camera_prefix: 'NORTH' }
      ]
    )).toMatchObject({
      status: 409,
      body: {
        code: 'CAMERA_PREFIX_REQUIRED',
        camera_status: {
          ambiguousOwnerIds: ['arbitrary-one', 'arbitrary-two'],
          duplicatePrefixes: [{
            cameraPrefix: 'north',
            ownerIds: ['arbitrary-one', 'arbitrary-two']
          }]
        }
      }
    });

    let deps = terrariumDeps();
    deps._setRegistry({
      default_terrarium: 'one',
      terrariums: [{ id: 'one', name: 'One', has_camera: true }]
    });
    expect(await createTerrariumsService(deps).createTerrarium({
      name: 'Two',
      species: 'Frog',
      hasCamera: true
    })).toMatchObject({ status: 409, body: { code: 'CAMERA_PREFIX_REQUIRED' } });

    deps = terrariumDeps();
    deps._setRegistry({
      default_terrarium: 'one',
      terrariums: [
        { id: 'one', name: 'One', has_camera: true },
        { id: 'two', name: 'Two', has_camera: false }
      ]
    });
    expect(createTerrariumsService(deps).updateTerrarium('two', {
      name: 'Two',
      hasCamera: true
    })).toMatchObject({ status: 409, body: { code: 'CAMERA_PREFIX_REQUIRED' } });

    deps = terrariumDeps();
    deps._setRegistry({
      default_terrarium: 'arbitrary-one',
      terrariums: [{
        id: 'arbitrary-one',
        name: 'One',
        species: 'Frog',
        has_camera: true,
        camera_prefix: 'North Door'
      }]
    });
    const duplicateCreate = await createTerrariumsService(deps).createTerrarium({
      id: 'arbitrary-two',
      name: 'Two',
      species: 'Frog',
      hasCamera: true,
      cameraPrefix: 'north door'
    });
    expect(duplicateCreate).toMatchObject({
      status: 409,
      body: { code: 'CAMERA_PREFIX_REQUIRED' }
    });
    expect(deps.saveRegistry).not.toHaveBeenCalled();
  });

  test('validates restored manifests before mutating registry or preserved state', async () => {
    function restoreDeps(restoredManifest, existingTerrariums) {
      const deps = terrariumDeps({
        findPreservedTerrariumByName: jest.fn(() => restoredManifest),
        fs: {
          ...fs,
          mkdirSync: jest.fn(fs.mkdirSync)
        }
      });
      deps._setRegistry({
        default_terrarium: existingTerrariums[0]?.id || null,
        terrariums: existingTerrariums
      });
      return deps;
    }

    const duplicateManifest = {
      id: 'restored-zoo-47',
      name: 'Restored Zoo',
      species: 'Frog',
      theme: 'tropical',
      has_camera: true,
      camera_prefix: 'NORTH DOOR'
    };
    let deps = restoreDeps(duplicateManifest, [{
      id: 'active-zoo-19',
      name: 'Active Zoo',
      species: 'Gecko',
      has_camera: true,
      camera_prefix: 'north door'
    }]);
    let service = createTerrariumsService(deps);
    const duplicateResult = await service.createTerrarium({ name: 'Restored Zoo' });
    expect(duplicateResult).toMatchObject({
      status: 409,
      body: {
        code: 'CAMERA_PREFIX_REQUIRED',
        camera_status: {
          ambiguousOwnerIds: ['active-zoo-19', 'restored-zoo-47'],
          duplicatePrefixes: [{
            cameraPrefix: 'north door',
            ownerIds: ['active-zoo-19', 'restored-zoo-47']
          }]
        }
      }
    });
    expect(deps.saveRegistry).not.toHaveBeenCalled();
    expect(deps.fs.mkdirSync).not.toHaveBeenCalled();
    expect(deps.writeTerrariumManifest).not.toHaveBeenCalled();
    expect(deps.writeBaselineFiles).not.toHaveBeenCalled();
    expect(deps._getRegistry().terrariums).toHaveLength(1);

    const prefixlessManifest = {
      id: 'restored-zoo-88',
      name: 'Prefixless Zoo',
      species: 'Newt',
      theme: 'savannah',
      has_camera: true
    };
    deps = restoreDeps(prefixlessManifest, [{
      id: 'active-zoo-23',
      name: 'Active Zoo',
      species: 'Gecko',
      has_camera: true,
      camera_prefix: 'active'
    }]);
    service = createTerrariumsService(deps);
    expect(await service.createTerrarium({ name: 'Prefixless Zoo' })).toMatchObject({
      status: 409,
      body: {
        code: 'CAMERA_PREFIX_REQUIRED',
        camera_status: {
          missingPrefixOwnerIds: ['restored-zoo-88'],
          ambiguousOwnerIds: ['restored-zoo-88']
        }
      }
    });
    expect(deps.saveRegistry).not.toHaveBeenCalled();
    expect(deps.fs.mkdirSync).not.toHaveBeenCalled();
    expect(deps.writeTerrariumManifest).not.toHaveBeenCalled();
    expect(deps.writeBaselineFiles).not.toHaveBeenCalled();

    const safeManifest = {
      id: 'single-camera-zoo-101',
      name: 'Single Camera Zoo',
      species: 'Salamander',
      theme: 'tropical',
      has_camera: true
    };
    deps = restoreDeps(safeManifest, [{
      id: 'plant-room-62',
      name: 'Plant Room',
      species: 'Moss',
      has_camera: false
    }]);
    const safeResult = await createTerrariumsService(deps).createTerrarium({
      id: 'ignored-request-id',
      name: 'Single Camera Zoo'
    });
    expect(safeResult).toMatchObject({
      status: 201,
      body: {
        created: 'single-camera-zoo-101',
        restoredData: true
      }
    });
    expect(deps.mutateRegistryDurablySync).toHaveBeenCalled();
    expect(deps._getRegistry().terrariums).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'single-camera-zoo-101', has_camera: true })
    ]));
  });
});

describe('diagnostic service and router', () => {
  function diagnosticDeps(overrides = {}) {
    const diagnosticsDir = path.join(root, 'diagnostics');
    const observationsDir = path.join(root, 'observations');
    const baselineJsonFile = path.join(root, 'baseline.json');
    const coverage = overrides.coverage || { days_covered: 0, coverage_pct: 0 };
    const deps = {
      fs,
      path,
      notesDir: path.join(root, 'notes'),
      timelapseDir: path.join(root, 'timelapse'),
      timelapseHostDir: '',
      publicDir: path.join(root, 'public'),
      registryFile: path.join(root, 'notes', 'terrariums.json'),
      env: {},
      loadRegistry: jest.fn(() => ({ terrariums: [{ id: 'primary' }, { id: 'ambient', role: 'reference' }] })),
      buildSetupChecks: jest.fn(input => ({ input })),
      getRegistryTerrariums: jest.fn(reg => reg.terrariums),
      isReferenceZone: jest.fn(item => item && item.role === 'reference'),
      aiStatusPayload: jest.fn(() => ({ status: 'ok' })),
      smtpValidationCheck: jest.fn(() => ({ ok: true })),
      createDiagnosticsBundle: jest.fn(async () => ({ buffer: Buffer.from('zip'), sha256: 'a'.repeat(64) })),
      piOfflinePayload: jest.fn(() => ({ offline: true })),
      fetchPiHistoryRange: jest.fn(async () => [{ temp_c: 1 }]),
      getSensorTerrariumParam: jest.fn(t => t.sensor_id || t.id),
      referenceZoneId: 'ambient',
      getTerrariumPaths: jest.fn(() => ({ baselineJsonFile })),
      deriveDayWindowFromBaseline: jest.fn(() => null),
      aggregateSensorStats: jest.fn(() => ({ coverage, stats: true })),
      readObservationsRange: jest.fn(() => []),
      loadConfig: jest.fn(() => ({ temperatureUnit: 'c', sightingProfile: 'auto' })),
      withConfigDefaults: jest.fn(cfg => ({ temperatureUnit: cfg.temperatureUnit || 'c' })),
      aggregateBehavior: jest.fn(() => ({ available: false, activity: { total_episodes: 0 }, regime: 'unknown' })),
      diagnosticMinDays: 7,
      diagnosticTimeoutMs: 150,
      buildDiagnosticPrompt: jest.fn(() => 'prompt'),
      stableHash: jest.fn(() => 'hash'),
      getOracleCachedValue: jest.fn(() => null),
      runAiText: jest.fn(async () => ({ text: '# AI', modeId: 'mode' })),
      setOracleCachedValue: jest.fn(),
      setAiStatus: jest.fn(),
      renderFallbackReport: jest.fn(() => '# fallback'),
      getDiagnosticsDir: jest.fn(() => diagnosticsDir),
      listDiagnostics: jest.fn(() => []),
      diagnosticIdRe: /^[0-9A-Za-z-]+$/,
      buildContextBaselineMarkdown: jest.fn((baseline) => baseline ? 'BASELINE\n' : ''),
      buildSensorTelemetryMarkdown: jest.fn(async () => 'TELEMETRY\n'),
      residentSighted: jest.fn(entry => !!entry.sighted),
      residentConfirmed: jest.fn(entry => !!entry.confirmed),
      residentNotes: jest.fn(entry => entry.notes || ''),
      dateFactory: () => new Date('2026-07-10T12:00:00Z'),
      logger: quietLogger(),
      tPaths: { terrarium: { id: 'primary', name: 'Primary', resident: 'Gaia', has_camera: true }, terrariumId: 'primary', observationsDir, baselineJsonFile },
      diagnosticsDir,
      observationsDir,
      baselineJsonFile
    };
    return { ...deps, ...overrides };
  }

  test('handles diagnostics bundle, CRUD, and router error branch', async () => {
    fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'notes', 'terrariums.json'), '{}', 'utf8');
    let deps = diagnosticDeps({ env: { PI_API_URL: 'http://pi' }, timelapseHostDir: 'host' });
    let service = createDiagnosticService(deps);
    const bundle = await service.diagnosticsBundle('private');
    expect(bundle.headers['Content-Disposition']).toContain('terrarium-tracker-diagnostics-2026-07-10T12-00-00-000Z.zip');
    expect(deps.createDiagnosticsBundle).toHaveBeenCalledWith(expect.objectContaining({ feedbackNote: 'private', sensorStatus: { state: 'unknown' } }));

    deps = diagnosticDeps({ createDiagnosticsBundle: jest.fn(async () => { throw new Error('zip fail'); }) });
    service = createDiagnosticService(deps);
    expect(await service.diagnosticsBundle()).toMatchObject({ status: 500 });


    const app = express();
    app.use(express.json());
    app.use(createDiagnosticRouter({ service: {
      diagnosticsBundle: jest.fn(async () => ({ status: 500, body: { error: 'nope' } })),
      reportProgress: jest.fn(() => ({ status: 'generating', step: 2, total_steps: 6, action: 'working', pct: 30 }))
    } }));
    const res = await request(app).post('/api/diagnostics/bundle').send({});
    expect(res.status).toBe(500);
    const progRes = await request(app).get('/api/data-report/progress').query({ terrarium: 't1', reportId: 'r1' });
    expect(progRes.status).toBe(200);
    expect(progRes.body.status).toBe('generating');
    const progRes2 = await request(app).get('/api/data-report/progress').query({ terrariumId: 't2', report_id: 'r2' });
    expect(progRes2.status).toBe(200);

    const appNoService = express();
    appNoService.use(createDiagnosticRouter({ service: {} }));
    const noProgRes = await request(appNoService).get('/api/data-report/progress');
    expect(noProgRes.status).toBe(200);
    expect(noProgRes.body).toEqual({ status: 'idle' });
  });

  test('builds context dumps across empty/full data, reports, telemetry, and errors', async () => {
    let deps = diagnosticDeps();
    let service = createDiagnosticService(deps);
    let dump = await service.contextDump(deps.tPaths, { question: 'What is the current health status?' });
    expect(dump.body.markdown).toContain('No caretaker notes recorded');
    expect(dump.body.markdown).toContain('TELEMETRY');
    expect(dump.body.markdown).toContain('# 📋 Data Report');
    expect(dump.body.markdown).not.toContain('What is the current health status?');
    expect(dump.body.markdown).not.toContain('Terrarium Context Dump');
    dump = await service.contextDump(deps.tPaths, { baseline: 'false', stats: 'false', logs: 'false', sightings: 'false', reports: 'false', telemetry: 'false', timeframe: 'bad' });
    expect(dump.body.markdown).toContain('Timeframe: 30 local dates');
    expect(dump.body.markdown).not.toContain('TELEMETRY');
    expect(dump.body.markdown).not.toContain('What is the current health status?');
    expect(dump.body.markdown).not.toContain('Terrarium Context Dump');

    dump = await service.contextDump(deps.tPaths, { question: ['repeated', 'array'] });
    expect(dump.body.markdown).not.toContain('repeated');
    expect(dump.body.markdown).not.toContain('Terrarium Context Dump');

    fs.mkdirSync(deps.observationsDir, { recursive: true });
    fs.writeFileSync(deps.baselineJsonFile, '{"baseline":true}', 'utf8');
    fs.writeFileSync(path.join(deps.observationsDir, '2026-07-10-observations.jsonl'), [
      JSON.stringify({ type: 'caretaker_note', timestamp: '2026-07-10T09:00:00Z', note: ' Fed ', actions: { misted: true, skipped: false } }),
      JSON.stringify({ type: 'caretaker_note', note: '', actions: { skipped: false } }),
      JSON.stringify({ type: 'caretaker_note' }),
      JSON.stringify({ image_time: '2026-07-10T10:30:00Z', color: { green_pct: 40 }, condensation: { fog_pct: 5, top_condensation_pct: 7 }, observation: { timestamp: '10:30', concerns: ['dry'], summary: 'visible' }, sighted: true, confirmed: false, notes: 'tail', caretaker_insights: ['check plant'] }),
      JSON.stringify({ image_time: '2026-07-10T10:45:00Z', condensation: {}, sighted: true }),
      JSON.stringify({ timestamp: '2026-07-10T10:47:00Z', sighted: true }),
      JSON.stringify({ analyzed_at: '2026-07-10T10:48:00Z', sighted: true }),
      JSON.stringify({ image_time: '2026-07-10T10:50:00Z', observation: { timestamp: '10:50', summary: 'summary sighting', concerns: [] }, sighted: true }),
      JSON.stringify({ timestamp: '2026-07-10T11:00:00Z', confirmed: true, observation: { concerns: [] } }),
      JSON.stringify({ analyzed_at: '2026-07-10T11:30:00Z', caretaker_insights: ['analyzed insight'] }),
      '{bad json}'
    ].join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(deps.observationsDir, '2026-07-10-report.json'), JSON.stringify({ date: '2026-07-10', cadence: 'daily', sections: [{ title: 'Summary', content: 'Good' }] }), 'utf8');
    fs.writeFileSync(path.join(deps.observationsDir, '2026-07-09-report.json'), JSON.stringify({ sections: null }), 'utf8');
    fs.writeFileSync(path.join(deps.observationsDir, '2026-07-08-report.json'), '{bad', 'utf8');
    fs.writeFileSync(path.join(deps.observationsDir, '2026-07-09-observations.jsonl'), JSON.stringify({ type: 'caretaker_note', note: 'only note' }) + '\n', 'utf8');
    dump = await service.contextDump(deps.tPaths, { timeframe: '5', question: 'How is the temperature trend?' });
    expect(dump.body.markdown).toContain('BASELINE');
    expect(dump.body.markdown).not.toContain('Daily Observation Stats');
    expect(dump.body.markdown).not.toContain('How is the temperature trend?');
    expect(dump.body.markdown).toContain('# 📋 Data Report');
    expect(dump.body.markdown).toContain('Caretaker Note:** Fed');
    for (const retired of ['misted: ✅ Yes', 'Pending Confirmation', 'summary sighting', '✅ Confirmed', 'DAILY Report']) expect(dump.body.markdown).not.toContain(retired);
    expect(dump.body.markdown).toContain('TELEMETRY');

    const emptyObs = path.join(root, 'empty-observations');
    fs.mkdirSync(emptyObs, { recursive: true });
    const emptyDump = await service.contextDump({ ...deps.tPaths, observationsDir: emptyObs }, { telemetry: 'false', stats: 'false', baseline: 'false' });
    expect(emptyDump.body.markdown).not.toContain('Daily Observation Stats');
    expect(emptyDump.body.markdown).not.toContain('BASELINE');
    expect(emptyDump.body.markdown).toContain('No caretaker notes recorded');
    const emptyStatsDump = await service.contextDump({ observationsDir: emptyObs, baselineJsonFile: deps.baselineJsonFile }, { telemetry: 'false' });
    expect(emptyStatsDump.body.markdown).toContain('No caretaker notes recorded');

    deps = diagnosticDeps();
    fs.mkdirSync(deps.observationsDir, { recursive: true });
    fs.writeFileSync(deps.baselineJsonFile, '{bad', 'utf8');
    const failed = await createDiagnosticService(deps).contextDump(deps.tPaths, {});
    expect(failed).toMatchObject({ status: 500, body: { error: expect.stringContaining('Failed to compile Data Report:') } });
  });
});
