'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

test('actual server composition rechecks the fresh session workspace after a provider await', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-demo-wiring-'));
  const names = ['TERRARIUM_HELPERS_ONLY', 'LOCAL_AUTH_ENABLED', 'NOTES_DIR', 'TIMELAPSE_DIR', 'PUBLIC_DIR', 'DEMO_NOTES_DIR', 'BACKUP_EXPORT_STAGING_DIR', 'BACKUP_RESTORE_STAGING_DIR'];
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  let app;
  jest.resetModules();
  try {
    Object.assign(process.env, { TERRARIUM_HELPERS_ONLY: '1', LOCAL_AUTH_ENABLED: '0',
      NOTES_DIR: path.join(root, 'notes'), TIMELAPSE_DIR: path.join(root, 'timelapse'), PUBLIC_DIR: path.join(root, 'public'),
      DEMO_NOTES_DIR: path.join(root, 'demo'), BACKUP_EXPORT_STAGING_DIR: path.join(root, 'exports'), BACKUP_RESTORE_STAGING_DIR: path.join(root, 'restores') });
    for (const name of ['notes', 'timelapse', 'public']) fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, 'notes', 'terrariums.json'), JSON.stringify({ default_terrarium: 'primary', terrariums: [
      { id: 'primary', name: 'Synthetic enclosure', species: 'Example', theme: 'tropical', has_sensors: false, has_camera: false }
    ] }));
    const factories = require('../lib/services/keeper-ai');
    const actualFactory = factories.createKeeperAiService;
    const keeperFactory = jest.spyOn(factories, 'createKeeperAiService');
    const demoFactory = jest.spyOn(require('../lib/services/demo-scope'), 'createDemoScopeResolver');
    app = require('../server');
    expect(keeperFactory).toHaveBeenCalledTimes(1);
    expect(demoFactory).toHaveBeenCalledTimes(1);
    const options = keeperFactory.mock.calls[0][0];
    expect(options.resolveDay(new Date('2026-10-15T12:00:00Z'))).toMatch(/^2026-10-\d{2}$/);
    expect(Number.isFinite(options.clock())).toBe(true);
    expect(options.resolveCurrentScope({ query: {} })).toBeNull();
    expect(options.resolveCurrentScope({ query: { terrarium: 'primary' }, tPaths: { demo: true } })).toBeNull();
    expect(options.resolveCurrentScope({ query: { terrarium: 'unregistered-example' }, tPaths: { demo: false } })).toBeNull();
    const registered = options.resolveCurrentScope({ query: { terrarium: 'primary' }, tPaths: { demo: false } });
    expect(registered.canonicalTerrariumId).toBe('primary');
    expect(registered.workspaceKey).toBe(options.notesDir);
    expect(registered.isDemo).toBe(false);
    expect(registered.tPaths.terrarium.id).toBe('primary');
    const actualResolver = demoFactory.mock.results[0].value;
    let demo = false;
    const currentWorkspace = jest.spyOn(actualResolver, 'isActiveDemoSession').mockImplementation(req => {
      expect(req.auth.session.id).toBe('fresh-trusted-session');
      return demo;
    });
    expect(options.isActiveDemoSession({ auth: { session: { id: 'fresh-trusted-session' } } })).toBe(false);
    const user = { id: 'synthetic-owner', role: 'owner' };
    const req = { query: { terrarium: 'primary' }, tPaths: { demo: false }, auth: { session: { id: 'stale-request-session' } } };
    const stateStore = require('../lib/keeper-ai/state-store').createStateStore({
      notesDir: options.notesDir, clock: () => new Date(options.clock()), resolveDay: options.resolveDay
    });
    stateStore.mutateState(state => {
      state.key = 'synthetic-key-no-network'; state.key_revision = 'synthetic-key-revision'; state.model = 'gemini-example';
      state.catalog_key_revision = state.key_revision;
      state.catalog_models = [{ id: state.model, name: 'Synthetic example', input_token_limit: 16000, output_token_limit: 2000 }];
    });
    const client = { countTokens: jest.fn(async input => {
      await input.beforeRequest();
      demo = true;
      return { totalTokens: 100 };
    }), generateContent: jest.fn() };
    const service = actualFactory({ ...options, localAuthEnabled: () => true,
      getLocalAuthService: () => ({ sessionFromRequest: () => ({ user, session: { id: 'fresh-trusted-session' } }) }), googleClient: client });
    await expect(service.runTest({ req })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(client.countTokens).toHaveBeenCalledTimes(1);
    expect(client.generateContent).not.toHaveBeenCalled();
    expect(currentWorkspace.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(stateStore.readState().validated_key_revision).toBeNull();
  } finally {
    await app?.locals.overviewTimeline?.close();
    jest.restoreAllMocks();
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
    }
    jest.resetModules();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);
