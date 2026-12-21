'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createTerrariumsService } = require('../lib/services/terrariums');

describe('EX03 registry publication and demo projection edge cases', () => {
  let root, registry, deps, service;
  const animal = id => ({ id, name: id, has_camera: false, has_sensors: false, theme: 'tropical', species: 'fixture' });
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex03-registry-coverage-'));
    registry = { default_terrarium: 'first', terrariums: [animal('first'), animal('second')] };
    deps = { fs, path, notesDir: root,
      loadRegistry: jest.fn(() => registry), getRegistryTerrariums: value => Array.isArray(value.terrariums) ? value.terrariums.filter(row => row?.id) : [],
      mutateRegistryDurablySync: mutator => { const result = mutator(registry); registry = result.registry || result; result.publish?.(registry, () => {}); return registry; },
      isReferenceZone: row => typeof row === 'string' ? row === 'ambient' : row?.role === 'reference',
      findPreservedTerrariumByName: jest.fn(() => null), slugifyTerrariumId: name => name.toLowerCase(),
      isReservedOperationalRootName: () => false, reservedTerrariumIds: new Set(['ambient']), referenceRole: 'reference',
      terrariumDataExistsOnDisk: () => false, readTerrariumManifest: () => null,
      singleEmojiPattern: /^.$/u, terrariumThemes: new Set(['tropical']), terrariumThemeError: 'Invalid theme',
      getTerrariumPaths: id => ({ baselineJsonFile: path.join(root, id, 'baseline.json') }),
      buildSeedBaseline: jest.fn(value => value), writeBaselineFiles: jest.fn(),
      getTerrariumTimelapseOutputDir: id => path.join(root, 'videos', id), renderStates: new Map(),
      logger: { error: jest.fn() } };
    service = createTerrariumsService(deps);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test.each([null, { name: 4 }, { name: '' }])('non-string/missing create names never publish: %j', async body => {
    const before = JSON.stringify(registry);
    expect((await service.createTerrarium(body)).status).toBe(400); expect(JSON.stringify(registry)).toBe(before);
    expect(deps.writeBaselineFiles).not.toHaveBeenCalled();
  });
  test('creates with a registered icon and without a valid current default', async () => {
    registry.default_terrarium = null;
    const result = await service.createTerrarium({ id: 'third', name: 'Third', species: 'fixture', icon: '🦎' });
    expect(result.status).toBe(201); expect(result.body.default_terrarium).toBe('third');
    expect(result.body.terrariums.find(row => row.id === 'third').icon).toBe('🦎');
    const emptyIcon = await service.createTerrarium({ id: 'fourth', name: 'Fourth', species: 'fixture', icon: '' });
    expect(emptyIcon.status).toBe(201); expect(emptyIcon.body.terrariums.find(row => row.id === 'fourth')).not.toHaveProperty('icon');
  });
  test.each([null, 'ambient'])('restores a reserved reference manifest with default %j without inventing animal identity', async defaultId => {
    registry = { default_terrarium: defaultId, terrariums: [] };
    deps.findPreservedTerrariumByName.mockReturnValue({ id: 'ambient', name: 'Room', role: 'reference', has_camera: false });
    const result = await service.createTerrarium({ name: 'Room' });
    expect(result.status).toBe(201); expect(result.body.default_terrarium).toBe(defaultId);
    expect(deps.buildSeedBaseline).toHaveBeenCalledWith(expect.objectContaining({ residentName: '', species: '' }));
  });
  test('a preserved animal cannot take a reserved reference identifier', async () => {
    deps.findPreservedTerrariumByName.mockReturnValue({ id: 'ambient', name: 'Room', role: 'animal' });
    expect((await service.createTerrarium({ name: 'Room' })).status).toBe(400);
  });
  test('create normalizes a legacy malformed collection at both snapshot and commit boundaries', async () => {
    registry = { default_terrarium: null, terrariums: 'legacy-invalid' };
    expect((await service.createTerrarium({ name: 'New', species: 'fixture' })).status).toBe(201);
    expect(registry.terrariums.map(row => row.id)).toEqual(['new']);
  });
  test('update of unknown scope or missing name never publishes', () => {
    expect(service.updateTerrarium('unknown', { name: 'New' }).status).toBe(404);
    expect(service.updateTerrarium('first', { name: 4 }).status).toBe(400);
    expect(service.updateTerrarium('first', {}).status).toBe(400);
    expect(registry.terrariums[0].name).toBe('first');
  });
  test('a theme change preserves a delayed rename even if it commits after the initial registry read', () => {
    deps.terrariumThemes.add('wetlands');
    const apply = deps.mutateRegistryDurablySync;
    deps.mutateRegistryDurablySync = mutator => {
      registry = { ...registry, terrariums: [{ ...animal('first'), name: 'Confirmed rename', has_camera: true }, animal('second')] };
      return apply(mutator);
    };
    const result = createTerrariumsService(deps).updateTerrarium('first', { theme: 'wetlands' });
    expect(result.body.terrariums[0]).toMatchObject({ name: 'Confirmed rename', theme: 'wetlands', has_camera: true });
    expect(registry.terrariums[0].name).toBe('Confirmed rename');
  });
  test('malformed registry collection projected by injected adapter cannot bypass commit membership check', () => {
    deps.getRegistryTerrariums = value => Array.isArray(value.terrariums) ? value.terrariums : [animal('first')];
    registry.terrariums = 'invalid'; service = createTerrariumsService(deps);
    const result = service.updateTerrarium('first', { name: 'Renamed' });
    expect(result.status).toBe(409); expect(result.body.code).toBe('REGISTRY_CAS_MISMATCH'); expect(registry.terrariums).toBe('invalid');
  });
  test('concurrent registry corruption after a valid update read fails CAS without publication', () => {
    deps.mutateRegistryDurablySync = mutator => mutator({ ...registry, terrariums: null });
    service = createTerrariumsService(deps);
    expect(service.updateTerrarium('first', { name: 'Renamed' })).toMatchObject({ status: 409, body: { code: 'REGISTRY_CAS_MISMATCH' } });
    expect(registry.terrariums[0].name).toBe('first');
  });
  test.each([true, false])('all registry responses distinguish a legacy reference without rewriting it (preserve=%s)', async preserveData => {
    const reference = { id: 'ambient', name: 'Room Reference' };
    registry = { default_terrarium: null, terrariums: [reference, animal('east'), animal('west')] };
    deps.isReferenceZone = row => row === reference.id || row?.id === reference.id || row?.role === 'reference';
    service = createTerrariumsService(deps);
    const projected = { ...reference, role: 'reference' };
    expect(service.registryPayload().body.terrariums[0]).toEqual(projected);
    const removed = service.deleteTerrarium('east', { preserveData });
    expect(removed.body).toMatchObject({ default_terrarium: null, removed: 'east', preservedData: preserveData });
    expect(removed.body.terrariums[0]).toEqual(projected);
    expect(removed.body.terrariums.filter(row => row.role !== 'reference').map(row => row.id)).toEqual(['west']);
    const created = await service.createTerrarium({ name: 'Garden', species: 'fixture' });
    expect(created.body.terrariums[0]).toEqual(projected);
    const updated = service.updateTerrarium('west', { name: 'Western garden' });
    expect(updated.body.terrariums[0]).toEqual(projected);
    expect(registry.terrariums[0]).toStrictEqual({ id: 'ambient', name: 'Room Reference' });
  });

  test.each([null, 42])('delete repairs a non-string default %j without deleting remaining data', defaultId => {
    registry.default_terrarium = defaultId;
    const result = service.deleteTerrarium('second');
    expect(result.body.default_terrarium).toBeNull(); expect(result.body.terrariums.map(row => row.id)).toEqual(['first']);
    expect(result.body.preservedData).toBe(true);
  });
});
