'use strict';
const { buildRouteWiringDeps } = require('../lib/server-wiring/route-wiring-deps');

test('route dependency bag preserves canonical instances without retired capabilities', () => {
  const deps = { rootDir: '/checkout', runtimeConstants: { NOTES_DIR: '/synthetic/notes', DEMO_NOTES_DIR: '/synthetic/demo',
    TIMELAPSE_DIR: '/synthetic/camera', PUBLIC_DIR: '/checkout/public', RESIDENT_PROFILE_AUTHORITY_DIR: '/synthetic/resident-profile-authority' }, registryService: {},
    baselineResidentHelpers: {}, careBaselineConfigGroup: {}, timelapseGroup: { selectRenderFrames: jest.fn() },
    residentsService: {}, mediaSensorsGroup: { uploadsService: {}, observationsService: {}, sensorsService: {} },
    diagnosticsObservability: {}, authService: {}, piClient: {}, renderStates: new Map(),
    stagingDir: '/staging', writeFileAtomic: jest.fn(), machineAuthority: { logicalProjectionResolver: {}, config: { authorityDir: '/synthetic/sensor-authority' } } };
  const result = buildRouteWiringDeps(deps);
  expect(result.dateFactory()).toBeInstanceOf(Date);
  expect(result.services.uploadsService).toBe(deps.mediaSensorsGroup.uploadsService);
  expect(result.services.sensorsService).toBe(deps.mediaSensorsGroup.sensorsService);
  expect(result.logicalSeriesResolver).toBe(deps.machineAuthority.logicalProjectionResolver);
  expect(result.persistentRoots).toEqual(expect.arrayContaining(['/synthetic/notes', '/synthetic/resident-profile-authority', '/synthetic/sensor-authority']));
  expect(result.timelapse.selectRenderFrames).toBe(deps.timelapseGroup.selectRenderFrames);
  expect(result.timelapse.renderStates).toBe(deps.renderStates);
  expect(result.helpers.isValidTrendDate('2026-06-18')).toBe(true);
  expect(result.helpers.isValidTrendDate('invalid')).toBe(false);
  for (const key of ['oracle', 'automation', 'feedback']) expect(result).not.toHaveProperty(key);

  // Cameras wiring dependencies
  expect(result.cameras).toBeDefined();
  expect(result.cameras.authDir).toBe('/synthetic/notes/auth');
  expect(typeof result.cameras.readConfig).toBe('function');
  expect(typeof result.cameras.writeConfig).toBe('function');
  expect(typeof result.cameras.deleteConfig).toBe('function');

  const fakeFs = {
    existsSync: jest.fn(() => true),
    openSync: jest.fn(() => { const err = new Error('ENOENT'); err.code = 'ENOENT'; throw err; }),
    lstatSync: jest.fn(file => {
      if (String(file).endsWith('.json') || String(file).includes('.tmp')) {
        return { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false, mode: 0o600 };
      }
      return { isSymbolicLink: () => false, isFile: () => false, isDirectory: () => true, mode: 0o700 };
    }),
    mkdirSync: jest.fn(),
    chmodSync: jest.fn(),
    writeFileSync: jest.fn(),
    renameSync: jest.fn(),
    unlinkSync: jest.fn()
  };
  const depsWithFs = { ...deps, core: { ...deps.core, fs: fakeFs } };
  const resultWithFs = buildRouteWiringDeps(depsWithFs);
  expect(resultWithFs.cameras.readConfig('t-live')).toBeNull();
  expect(resultWithFs.cameras.deleteConfig('t-live')).toEqual({ terrariumId: 't-live', deleted: true });
  const writeRes = resultWithFs.cameras.writeConfig({
    terrariumId: 't-live',
    host: '192.168.1.50',
    username: 'u',
    password: 'p'
  });
  expect(writeRes.terrariumId).toBe('t-live');

  const client = resultWithFs.cameras.createClient({ host: '192.168.1.50', username: 'u', password: 'p', pinnedFingerprint: '11:22' });
  expect(client).toBeDefined();
  expect(typeof client.getSnapshot).toBe('function');
  expect(typeof resultWithFs.cameras.tlsConnect).toBe('function');
  const tlsPromise = resultWithFs.cameras.tlsConnect({ host: '127.0.0.1', port: 65534, timeoutMs: 50 });
  expect(tlsPromise).toBeInstanceOf(Promise);
  tlsPromise.catch(() => {});

  const client1 = result.cameras.createClient({ host: '192.168.1.50', username: 'u', password: 'p', pinnedFingerprint: '11:22' });
  expect(client1).toBeDefined();
  expect(typeof client1.getSnapshot).toBe('function');

  // Live monitor mode wiring dependencies
  expect(result.liveMonitorMode).toBeDefined();
  expect(typeof result.liveMonitorMode.read).toBe('function');
  expect(typeof result.liveMonitorMode.write).toBe('function');
  expect(resultWithFs.liveMonitorMode.read()).toEqual({ enabled: false });
  expect(resultWithFs.liveMonitorMode.write({ enabled: true })).toEqual({ enabled: true });
});
