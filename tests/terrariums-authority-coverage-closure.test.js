'use strict';

const { createTerrariumsService } = require('../lib/services/terrariums');
const { contextEpoch } = require('../lib/occupancy-authority');

function deps(overrides = {}) {
  let registry = { default_terrarium: null, terrariums: [] };
  const base = {
    fs: { existsSync: jest.fn(() => false), readFileSync: jest.fn() },
    path: { join: (...parts) => parts.join('/'), resolve: value => String(value).replace(/\/+$|^$/, '') || '/', relative: (from, to) => to.startsWith(`${from}/`) ? to.slice(from.length + 1) : `../${to}`, sep: '/', isAbsolute: value => String(value).startsWith('/') },
    notesDir: '/notes', loadRegistry: jest.fn(() => registry),
    mutateRegistryDurablySync: jest.fn(mutator => {
      const result = mutator(registry);
      registry = result.registry;
      return registry;
    }), getRegistryTerrariums: value => Array.isArray(value?.terrariums) ? value.terrariums : [],
    isReferenceZone: value => value?.role === 'reference', findPreservedTerrariumByName: () => null,
    slugifyTerrariumId: value => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    isReservedOperationalRootName: value => value === 'scripts', reservedTerrariumIds: new Set(['room']), referenceRole: 'reference',
    terrariumDataExistsOnDisk: () => false, readTerrariumManifest: () => null,
    singleEmojiPattern: /^.$/u, terrariumThemes: new Set(['tropical']), terrariumThemeError: 'bad theme',
    getTerrariumPaths: id => ({ baselineJsonFile: `/notes/${id}/enclosure_baseline.json` }),
    buildSeedBaseline: jest.fn(({ residentName, species }) => ({ resident: { name: residentName }, species, residents: [], primary_resident_id: null })),
    writeBaselineFiles: jest.fn(), getTerrariumTimelapseOutputDir: id => `/tmp/${id}`, renderStates: new Map(),
    cameraConfigurationValidation: () => null, logger: { error: jest.fn() }
  };
  return { ...base, ...overrides, setRegistry: value => { registry = value; }, registry: () => registry };
}

test('registry payload exposes demo fallback and maps strict registry failures', () => {
  const successful = deps({
    loadRegistry: () => ({ terrariums: [{ id: 'room', role: 'reference' }] }),
    getDemoTerrariumForSession: () => ({ id: 'demo', role: 'animal' })
  });
  const service = createTerrariumsService(successful);
  expect(service.registryPayload('s').body).toMatchObject({ default_terrarium: 'demo', needs_setup: false });
  const failed = deps({ loadRegistry: () => { throw new Error('unreadable'); } });
  expect(createTerrariumsService(failed).registryPayload()).toMatchObject({ status: 500, body: { code: 'REGISTRY_UNAVAILABLE' } });
});

test('the public registry identifies historical reserved reference rows without changing the stored registration', () => {
  const registered = [{ id: 'legacy-room' }, { id: 'canopy' }];
  const service = createTerrariumsService(deps({ loadRegistry: () => ({ terrariums: registered }),
    isReferenceZone: item => item.id === 'legacy-room' }));
  expect(service.registryPayload().body.terrariums).toEqual([{ id: 'legacy-room', role: 'reference' }, { id: 'canopy' }]);
  expect(registered[0]).toEqual({ id: 'legacy-room' });
  const unconfigured = createTerrariumsService(deps({ referenceRole: undefined,
    loadRegistry: () => ({ terrariums: registered }), isReferenceZone: item => item.id === 'legacy-room' }));
  expect(unconfigured.registryPayload().body.terrariums).toStrictEqual(registered);
});

test('occupied creation reads valid authority and publishes it without seeding legacy data', async () => {
  const authority = { schema_version: 1, primary_resident_id: null, resident: null, residents: [], periods: [], installation_timezone: 'UTC', provenance: { source: 'test' } };
  authority.context_epoch = contextEpoch(authority);
  const writeBaselineFiles = jest.fn();
  const env = deps({ evergreenCutover: { baseline_migration: true },
    fs: { existsSync: jest.fn(() => true), readFileSync: jest.fn(() => JSON.stringify(authority)) }, writeBaselineFiles });
  const result = await createTerrariumsService(env).createTerrarium({ name: 'Occupied', species: 'gecko' });
  expect(result.status).toBe(201);
  expect(writeBaselineFiles).toHaveBeenCalledWith(expect.objectContaining({
    notesDir: '/notes/occupied',
    baselineJsonFile: '/notes/occupied/enclosure_baseline.json',
    baselineFile: '/notes/occupied/enclosure_baseline.txt'
  }), authority, { authority: true });
});

test('occupied creation writes pending authority under the requested id, not the resolver default', async () => {
  const authority = { schema_version: 1, primary_resident_id: null, resident: null, residents: [], periods: [], installation_timezone: 'UTC', provenance: { source: 'test' } };
  authority.context_epoch = contextEpoch(authority);
  const written = new Map([
    ['/notes/default/enclosure_baseline.json', JSON.stringify({ untouched: true })]
  ]);
  const env = deps({
    evergreenCutover: { baseline_migration: true },
    getTerrariumPaths: () => ({ baselineJsonFile: '/notes/default/enclosure_baseline.json' }),
    fs: {
      existsSync: file => written.has(file),
      readFileSync: file => written.get(file) || (() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); })()
    },
    writeBaselineFiles: (tPaths, value) => written.set(tPaths.baselineJsonFile, JSON.stringify(value))
  });
  const result = await createTerrariumsService(env).createTerrarium({ id: 'new-habitat', name: 'New Habitat', species: 'gecko' });
  expect(result.status).toBe(201);
  expect(JSON.parse(written.get('/notes/default/enclosure_baseline.json'))).toEqual({ untouched: true });
  expect(JSON.parse(written.get('/notes/new-habitat/enclosure_baseline.json'))).toMatchObject({ bioactive: false, schema_version: 2, species: 'gecko' });
});

test('occupied creation rejects invalid authority and keeps registry unpublished', async () => {
  const env = deps({ evergreenCutover: { baseline_migration: true },
    fs: { existsSync: jest.fn(() => true), readFileSync: jest.fn(() => JSON.stringify({ schema_version: 1 })) } });
  const result = await createTerrariumsService(env).createTerrarium({ name: 'Invalid', species: 'gecko' });
  expect(result.status).toBe(500);
  expect(env.mutateRegistryDurablySync).not.toHaveBeenCalled();
});

test('occupied creation seeds and migrates on ENOENT, propagating reads and writes safely', async () => {
  const seed = jest.fn(() => ({ resident: {}, residents: [], primary_resident_id: null }));
  const write = jest.fn();
  const missing = deps({ evergreenCutover: { baseline_migration: true }, buildSeedBaseline: seed,
    fs: { existsSync: jest.fn(() => false), readFileSync: jest.fn(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }) }, writeBaselineFiles: write });
  expect((await createTerrariumsService(missing).createTerrarium({ name: 'Migrated', species: 'gecko' })).status).toBe(201);
  expect(seed).toHaveBeenCalled(); expect(write).toHaveBeenCalledWith(expect.objectContaining({ baselineJsonFile: '/notes/migrated/enclosure_baseline.json' }), expect.any(Object), { authority: true, forCreationJournal: true });

  const readError = deps({ evergreenCutover: { baseline_migration: true }, fs: { existsSync: jest.fn(() => true), readFileSync: jest.fn(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }) } });
  expect((await createTerrariumsService(readError).createTerrarium({ name: 'Read Error', species: 'gecko' })).status).toBe(500);
  const writeError = deps({ evergreenCutover: { baseline_migration: true }, fs: { existsSync: jest.fn(() => false), readFileSync: jest.fn(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }) }, writeBaselineFiles: jest.fn(() => { throw new Error('disk full'); }) });
  const failed = await createTerrariumsService(writeError).createTerrarium({ name: 'Write Error', species: 'gecko' });
  expect(failed.status).toBe(500); expect(writeError.registry().terrariums).toEqual([]);
});

test.each(['Main_Tank', 'tank--a'])('reattachment keeps the original safe registry ID %s in both baseline modes', async id => {
  for (const baseline_migration of [false, true]) {
    const readFileSync = jest.fn(() => JSON.stringify({ resident: { id: 'r', name: 'Keeper', species: 'Synthetic' } }));
    const env = deps({ evergreenCutover: { baseline_migration }, fs: { existsSync: () => true, readFileSync },
      findPreservedTerrariumByName: () => ({ id, name: 'Restored', species: 'Synthetic' }) });
    const result = await createTerrariumsService(env).createTerrarium({ name: 'Restored' });
    expect(result).toMatchObject({ status: 201, body: { created: id, restoredData: true } });
    expect(env.registry().terrariums[0].id).toBe(id);
    expect(readFileSync.mock.calls.map(([file]) => file)).toEqual(Array(2).fill(`/notes/${id}/enclosure_baseline.json`));
    expect(env.writeBaselineFiles).toHaveBeenCalledTimes(Number(baseline_migration));
  }
});

test('occupied creation restores manifest identity when request identity is omitted', async () => {
  const write = jest.fn();
  const restored = deps({
    evergreenCutover: { baseline_migration: true },
    findPreservedTerrariumByName: () => ({ id: 'restored', name: 'Restored', resident: 'Manifest resident', species: 'gecko' }),
    fs: { existsSync: jest.fn(() => false), readFileSync: jest.fn(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }) },
    writeBaselineFiles: write
  });
  expect((await createTerrariumsService(restored).createTerrarium({ name: 'Restored' })).status).toBe(201);
  expect(restored.buildSeedBaseline).toHaveBeenCalledWith(expect.objectContaining({ residentName: 'Manifest resident', species: 'gecko' }));
});

test('covers legacy seed completion, reserved identifiers, and demo collisions', async () => {
  const authoritative = Object.assign(new Error('markdown failed'), { authoritativeCommitted: true });
  const legacy = deps({ terrariumDataExistsOnDisk: () => true, writeBaselineFiles: jest.fn(() => { throw authoritative; }) });
  expect((await createTerrariumsService(legacy).createTerrarium({ name: 'Legacy', species: 'gecko' })).status).toBe(201);
  const reserved = deps({ isDemoTerrariumId: id => id === 'demo' });
  expect(await createTerrariumsService(reserved).createTerrarium({ id: 'demo', name: 'Demo', species: 'gecko' })).toMatchObject({ status: 400 });
  const room = deps();
  expect(await createTerrariumsService(room).createTerrarium({ id: 'room', name: 'Room', species: 'gecko' })).toMatchObject({ status: 400 });
  const ordinaryFailure = deps({ writeBaselineFiles: jest.fn(() => { throw new Error('markdown failed'); }) });
  expect((await createTerrariumsService(ordinaryFailure).createTerrarium({ name: 'Ordinary Failure', species: 'gecko' })).status).toBe(500);
});

test('resident-less creation rejects identity fields and unavailable publication dependencies', async () => {
  const invalid = deps({ evergreenCutover: { residentless_creation: true } });
  expect(await createTerrariumsService(invalid).createTerrarium({ name: 'No Identity', occupancy: 'residentless', species: 'gecko' }))
    .toMatchObject({ status: 400 });

  const noPublisher = deps({ evergreenCutover: { residentless_creation: true } });
  expect(await createTerrariumsService(noPublisher).createTerrarium({ name: 'No Publisher', occupancy: 'residentless' }))
    .toMatchObject({ status: 500, body: { error: expect.stringContaining('publisher is unavailable') } });

  const noMutator = deps({ evergreenCutover: { residentless_creation: true }, residentlessPublication: {
    emptyAuthority: () => ({}), publish: jest.fn()
  } });
  expect(await createTerrariumsService(noMutator).createTerrarium({ name: 'No Mutator', occupancy: 'residentless' }))
    .toMatchObject({ status: 500, body: { error: expect.stringContaining('durable registry mutator is unavailable') } });
});

test('pending authority creation rejects invalid and escaping pending paths', async () => {
  const invalid = deps({ evergreenCutover: { baseline_migration: true }, slugifyTerrariumId: () => '---' });
  expect((await createTerrariumsService(invalid).createTerrarium({ id: 'bad', name: 'Bad', species: 'gecko' })).status).toBe(500);
  const escapingPath = { ...invalid.path, resolve: value => String(value).includes('escape') ? '/outside' : value, relative: () => '..' };
  const escaping = deps({ evergreenCutover: { baseline_migration: true }, path: escapingPath });
  expect((await createTerrariumsService(escaping).createTerrarium({ id: 'escape', name: 'Escape', species: 'gecko' })).status).toBe(500);
});

test.each([undefined, true, false])('reattachment preserves existing Bioactive flag %p for either authority version', async flag => {
  for (const schema_version of [1, 2]) {
    const baseline = { schema_version, primary_resident_id: null, residents: [], periods: [], installation_timezone: 'UTC', provenance: { source: 'restored' }, ...(flag === undefined ? {} : { bioactive: flag }) };
    baseline.context_epoch = contextEpoch(baseline);
    const env = deps({ evergreenCutover: { baseline_migration: true }, terrariumDataExistsOnDisk: () => true,
      fs: { existsSync: () => true, readFileSync: () => JSON.stringify(baseline) } });
    expect((await createTerrariumsService(env).createTerrarium({ name: 'Reattached', species: 'gecko' })).status).toBe(201);
    expect(env.writeBaselineFiles.mock.calls[0][1]).toEqual(baseline);
  }
});

test.each([false, true])('legacy seed distinguishes genuinely new from reattached missing baseline (restored=%p)', async restored => {
  const env = deps({ terrariumDataExistsOnDisk: () => restored });
  expect((await createTerrariumsService(env).createTerrarium({ name: 'Seeded', species: 'gecko' })).status).toBe(201);
  const baseline = env.writeBaselineFiles.mock.calls[0][1];
  if (restored) expect(baseline).not.toHaveProperty('bioactive');
  else expect(baseline.bioactive).toBe(false);
});

test('updating a terrarium icon publishes the explicit value through the durable registry path', () => {
  const env = deps(); env.setRegistry({ default_terrarium: 'tank', terrariums: [{ id: 'tank', name: 'Tank', theme: 'tropical' }] });
  const result = createTerrariumsService(env).updateTerrarium('tank', { name: 'Tank', icon: 'x' });
  expect(result.body.terrariums[0].icon).toBe('x');
  expect(env.registry().terrariums[0].icon).toBe('x');
});
