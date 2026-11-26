'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBaselineService } = require('../lib/services/baseline');
const { createBaselineResidentHelpers } = require('../lib/baseline-residents');
const { createTerrariumsService } = require('../lib/services/terrariums');
const { createAtomicBaselinePersistence } = require('../lib/occupancy-persistence');
const { validateOccupancyAuthority } = require('../lib/occupancy-authority');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'first-occupied-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(defaults = {}) {
  const care = { sanitizeEnvironmentTargets: value => value, formatScheduleEntry: String };
  let baseline;
  const residents = createBaselineResidentHelpers({
    ...care, path, residentIdPattern: /^[a-z0-9-]+$/, residentPhotoSlots: [],
    residentPhotoQuality: new Set(), maxActiveResidents: 10,
    cameraLocationValues: new Set(['unknown']), cameraLocationLabels: { unknown: 'Unknown' },
    normalizeResidentReferenceScores: () => ({}), emptyBaseline: () => baseline.emptyBaseline(),
    normalizeBaselineCareProfiles: value => baseline.normalizeBaselineCareProfiles(value)
  });
  const paths = id => ({
    terrariumId: id, terrarium: { id, name: 'Habitat' }, notesDir: path.join(root, id),
    baselineJsonFile: path.join(root, id, 'enclosure_baseline.json'),
    baselineFile: path.join(root, id, 'enclosure_baseline.txt')
  });
  baseline = createBaselineService({
    ...care, ...residents, ...defaults, fs, getTerrariumPaths: paths,
    persistBaseline: createAtomicBaselinePersistence({ fs })
  });
  let registry = { default_terrarium: null, terrariums: [] };
  const terrariums = createTerrariumsService({
    fs, path, notesDir: root, loadRegistry: () => registry,
    mutateRegistryDurablySync: mutator => { registry = mutator(registry).registry; return registry; },
    getRegistryTerrariums: value => value.terrariums, isReferenceZone: () => false,
    findPreservedTerrariumByName: () => null, slugifyTerrariumId: value => value.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    isReservedOperationalRootName: () => false, reservedTerrariumIds: new Set(),
    terrariumDataExistsOnDisk: () => false, readTerrariumManifest: () => null,
    singleEmojiPattern: /^.$/u, terrariumThemes: new Set(['tropical']),
    getTerrariumPaths: paths, buildSeedBaseline: residents.buildSeedBaseline,
    writeBaselineFiles: baseline.writeBaselineFiles, evergreenCutover: { baseline_migration: true },
    installationTimezone: 'UTC', logger: { error: jest.fn() }
  });
  return { baseline, terrariums, paths };
}

test.each([
  ['unconfigured production default', {}, undefined],
  ['explicit nonempty default', { defaultGeneralInstructions: 'Keep this guidance.' }, 'Keep this guidance.'],
  ['explicit empty default', { defaultGeneralInstructions: '' }, ''],
  ['explicit null default', { defaultGeneralInstructions: null }, null]
])('first occupied creation reloads valid authority with %s', async (_name, defaults, expected) => {
  const { baseline, terrariums, paths } = fixture(defaults);
  const result = await terrariums.createTerrarium({ name: 'Habitat', resident: 'Moss', species: 'Gecko' });
  expect(result).toMatchObject({ status: 201, body: { created: 'habitat', default_terrarium: 'habitat' } });
  const tPaths = paths('habitat');
  const stored = JSON.parse(fs.readFileSync(tPaths.baselineJsonFile, 'utf8'));
  expect(validateOccupancyAuthority(stored)).toEqual({ valid: true, errors: [] });
  expect(stored).toMatchObject({ schema_version: 2, residents: [{ name: 'Moss', species: 'Gecko' }], periods: [expect.any(Object)] });
  if (expected === undefined) expect(stored).not.toHaveProperty('general_instructions');
  else expect(stored.general_instructions).toBe(expected);
  const loaded = baseline.authorityRead(tPaths, fs);
  expect(loaded).toMatchObject({ outcome: 'active', context: { resident: { name: 'Moss', species: 'Gecko' }, context_epoch: stored.context_epoch } });
  expect(loaded.data.resident.name).toBe('Moss');
});
