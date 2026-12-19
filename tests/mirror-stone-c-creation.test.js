'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');
const { processStartTicks } = require('../lib/fs-mutation-lock');
const { writeFileAtomicDurable } = require('../lib/atomic-write');
const { createBaselineResidentHelpers } = require('../lib/baseline-residents');
const { createAtomicBaselinePersistence } = require('../lib/occupancy-persistence');
const { createResidentlessPublication } = require('../lib/residentless-creation');
const { createBaselineService } = require('../lib/services/baseline');
const { createRegistryService } = require('../lib/services/registry');
const { createTerrariumsService } = require('../lib/services/terrariums');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'occupied-creation-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const request = {
  name: 'Canopy', theme: 'savannah', hasCamera: true, hasSensors: true,
  resident: 'Fern', species: 'Fixture species', gender: 'female', gender_confirmed: true,
  origin: 'Rescue', dob: '2024-01-02', dob_confirmed: true, diet: 'One\nTwo',
  careSheet: '# Keeper sheet\n\nLine two', generalInstructions: 'Fixture instructions'
};

function fixture(migrate, overrides = {}, registryOptions = {}) {
  const storage = { fs, path, notesDir: root, publicDir: root, registryFile: path.join(root, 'terrariums.json') };
  const registry = createRegistryService({ ...storage, ...registryOptions });
  const care = { sanitizeEnvironmentTargets: value => value, formatScheduleEntry: String };
  const residents = createBaselineResidentHelpers({
    ...care, path, residentIdPattern: /^[a-z0-9][a-z0-9-]{0,39}$/, residentPhotoSlots: [],
    residentPhotoQuality: new Set(), maxActiveResidents: 5, cameraLocationValues: new Set(['unknown']),
    cameraLocationLabels: { unknown: 'Unknown' }, normalizeResidentReferenceScores: () => ({}),
    emptyBaseline: () => baseline.emptyBaseline(), normalizeBaselineCareProfiles: data => baseline.normalizeBaselineCareProfiles(data)
  });
  const baseline = createBaselineService({
    ...care, ...residents, fs, getTerrariumPaths: registry.getTerrariumPaths,
    persistBaseline: createAtomicBaselinePersistence({ fs })
  });
  const terrariums = createTerrariumsService({
    ...storage, ...registry, isReservedOperationalRootName: () => false, reservedTerrariumIds: new Set(),
    terrariumThemes: new Set(['tropical', 'savannah']), buildSeedBaseline: residents.buildSeedBaseline,
    writeBaselineFiles: baseline.writeBaselineFiles, logger: { error: jest.fn() },
    evergreenCutover: { baseline_migration: migrate, residentless_creation: true },
    residentlessPublication: createResidentlessPublication({ ...storage, ...registry }), ...overrides
  });
  return { registry, baseline, terrariums };
}

function readFresh(migrate) {
  const { registry, baseline } = fixture(migrate);
  const paths = registry.getTerrariumPaths('canopy');
  expect(paths.terrariumId).toBe('canopy');
  const stored = JSON.parse(fs.readFileSync(paths.baselineJsonFile, 'utf8'));
  const data = migrate ? baseline.authorityRead(paths, fs).data : baseline.normalizeBaselineForWire(stored, value => value);
  return { stored, data, manifest: registry.readTerrariumManifest('canopy') };
}

test.each(['enclosure_baseline.json', 'terrarium.json', 'terrariums.json'])(
  'startup recovers both unexpired locks after abrupt exit at %s, exactly once', async filename => {
    // Exit from inside the durable writer so neither finally block can release its lock.
    const child = spawnSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      const path = require('node:path');
      const { createRegistryService } = require('./lib/services/registry');
      const { writeFileAtomicDurable } = require('./lib/atomic-write');
      const [root, stopAt] = process.argv.slice(1);
      const registry = createRegistryService({ fs, path, notesDir: root, publicDir: root,
        registryFile: path.join(root, 'terrariums.json'), writeFileAtomicDurable(io, file, bytes) {
          writeFileAtomicDurable(io, file, bytes);
          if (path.basename(file) === stopAt) process.exit(72);
        } });
      const entry = { id: 'canopy', name: 'Canopy', resident: 'Fern', species: 'Fixture species' };
      const resident = { id: 'fern', name: entry.resident, species: entry.species, active: true };
      const baseline = { resident, residents: [resident], primary_resident_id: resident.id, bioactive: false, care_sheet: 'First guidance' };
      registry.mutateRegistryDurablySync(() => ({ registry: { default_terrarium: entry.id, terrariums: [entry] },
        occupiedCreation: { id: entry.id, baseline, markdown: 'First guidance' } }));
    `, root, filename], { cwd: path.join(__dirname, '..'), timeout: 8000, encoding: 'utf8' });
    expect({ status: child.status, stderr: child.stderr }).toEqual({ status: 72, stderr: '' });
    const locks = ['terrariums.json', 'canopy/enclosure_baseline.json'].map(name => path.join(root, `${name}.mutation-lock`));
    for (const lock of locks) {
      const owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json')));
      expect(owner.pid).toBe(child.pid);
      expect(owner.start_ticks).toMatch(/^\d+$/);
      expect(Date.parse(owner.leaseUntil)).toBeGreaterThan(Date.now());
    }
    const { registry, terrariums } = fixture(false);
    expect(registry.recoverPendingPublicationAtStartup()).toBe(true);
    expect(registry.recoverPendingPublicationAtStartup()).toBe(false);
    expect(locks.some(lock => fs.existsSync(lock))).toBe(false);
    expect(fs.existsSync(path.join(root, 'terrariums.json.publication-journal'))).toBe(false);
    const recovered = readFresh(false);
    expect(recovered.stored).toMatchObject({ care_sheet: 'First guidance', resident: { name: 'Fern' } });
    expect(fs.readFileSync(path.join(root, 'canopy', 'enclosure_baseline.txt'), 'utf8')).toBe('First guidance');
    expect((await terrariums.createTerrarium({ ...request, resident: 'A different resident' })).status).toBe(409);
    expect(readFresh(false)).toEqual(recovered);
  });

describe.each([true, false])('occupied onboarding (baseline migration: %s)', migrate => {
  test('publishes every resident field and the linked care sheet on disk and on a fresh read', async () => {
    const created = await fixture(migrate).terrariums.createTerrarium(request);
    expect(created).toMatchObject({ status: 201, body: { created: 'canopy', restoredData: false } });
    const { stored, data, manifest } = readFresh(migrate);
    expect(manifest).toMatchObject({ id: 'canopy', name: request.name, theme: request.theme, has_camera: true,
      has_sensors: true, species: request.species, resident: request.resident });
    expect(created.body.terrariums).toEqual([manifest]);
    const resident = { id: 'fern', name: 'Fern', species: 'Fixture species', gender: 'female', gender_confirmed: true,
      origin: 'Rescue', dob: '2024-01-02', dob_confirmed: true, diet: ['One', 'Two'], active: true };
    for (const value of [stored, data]) {
      expect(value).toMatchObject({ resident, residents: [resident], primary_resident_id: 'fern', bioactive: false,
        care_sheet: request.careSheet, general_instructions: request.generalInstructions });
      expect(value.care_profiles).toMatchObject([{ id: value.residents[0].care_profile_id,
        species: request.species, care_sheet: request.careSheet, source: 'keeper' }]);
    }
    if (migrate) expect(data.periods).toMatchObject([{ resident_id: 'fern', primary: true }]);
    else expect(stored).not.toHaveProperty('schema_version');
  });

  test('a late registry collision cannot leave a baseline or manifest behind', async () => {
    const { terrariums } = fixture(migrate, {
      mutateRegistryDurablySync: mutate => mutate({ terrariums: [{ id: 'canopy', name: 'Winner' }] })
    });
    expect(await terrariums.createTerrarium(request)).toMatchObject({ status: 409 });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test('a failed authoritative write cannot register a partial habitat', async () => {
    const { terrariums } = fixture(migrate, { writeBaselineFiles: () => { throw new Error('Disk full'); } });
    expect(await terrariums.createTerrarium(request)).toMatchObject({ status: 500 });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test('leaves a concurrently appearing baseline untouched and the registry unpublished', async () => {
    const file = path.join(root, 'canopy', 'enclosure_baseline.json');
    const { terrariums } = fixture(migrate, { mutateRegistryDurablySync: mutate => {
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, 'concurrent data');
      return mutate({ terrariums: [] }).registry;
    } });
    expect(await terrariums.createTerrarium(request)).toMatchObject({ status: 409, body: { code: 'REGISTRY_CAS_MISMATCH' } });
    expect(fs.readFileSync(file, 'utf8')).toBe('concurrent data');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['enclosure_baseline.json']);
  });

  test('reports interrupted registry publication as pending, then recovers the same complete seed', async () => {
    const { terrariums } = fixture(migrate, {}, { writeFileAtomicDurable: (impl, file, bytes) => {
      if (file === path.join(root, 'terrariums.json')) throw new Error('Interrupted');
      return writeFileAtomicDurable(impl, file, bytes);
    } });
    expect(await terrariums.createTerrarium(request)).toMatchObject({ status: 503, body: { code: 'REGISTRY_PUBLICATION_PENDING' } });
    const restarted = fixture(migrate);
    expect(restarted.registry.recoverPendingPublicationAtStartup()).toBe(true);
    const { data } = readFresh(migrate);
    expect(data).toMatchObject({ care_sheet: request.careSheet, resident: { origin: request.origin, gender_confirmed: true } });
    expect((await restarted.terrariums.createTerrarium(request)).status).toBe(409);
  });

  test('a failure to journal cannot orphan files for another wizard to inherit', async () => {
    const { terrariums } = fixture(migrate, {}, { writeFileAtomicDurable: (impl, file, bytes) => {
      if (file.endsWith('.publication-journal')) throw new Error('Full disk');
      return writeFileAtomicDurable(impl, file, bytes);
    } });
    expect((await terrariums.createTerrarium(request)).status).toBe(500);
    expect(fs.readdirSync(root)).toEqual([]);
    const next = { ...request, resident: 'Another', careSheet: 'Another sheet' };
    expect((await fixture(migrate).terrariums.createTerrarium(next)).status).toBe(201);
    expect(readFresh(migrate).data).toMatchObject({ resident: { name: next.resident }, care_sheet: next.careSheet });
  });

  function interrupt(fileName) {
    const { terrariums } = fixture(migrate, {}, { writeFileAtomicDurable: (impl, file, bytes) => {
      if (path.basename(file) === fileName) throw new Error('Interrupted');
      return writeFileAtomicDurable(impl, file, bytes);
    } });
    return terrariums.createTerrarium(request);
  }

  test.each(['live', 'unreadable', 'unknown', 'ordinary'])('retains the journal and refuses a %s baseline lock', async kind => {
    expect((await interrupt('terrarium.json')).status).toBe(503);
    const file = path.join(root, 'canopy', 'enclosure_baseline.json');
    const journal = path.join(root, 'terrariums.json.publication-journal');
    const lock = `${file}.mutation-lock`;
    fs.mkdirSync(lock);
    const owner = { pid: process.pid, token: 'b'.repeat(48), leaseUntil: new Date(0).toISOString(),
      start_ticks: kind === 'live' ? processStartTicks(process.pid) : kind === 'unknown' ? null : '1' };
    const ownerFile = path.join(lock, 'owner.json');
    fs.writeFileSync(ownerFile, JSON.stringify(owner));
    const io = { ...fs, readFileSync(name, ...args) {
      if (kind === 'unreadable' && name === `/proc/${owner.pid}/stat`) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return fs.readFileSync(name, ...args);
    } };
    const bytes = () => [journal, file, ownerFile].map(name => fs.readFileSync(name));
    const before = bytes();
    const { registry } = fixture(migrate, {}, { fs: io });
    const recover = kind === 'ordinary' ? registry.recoverPendingPublication : registry.recoverPendingPublicationAtStartup;
    expect(recover).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    expect(bytes()).toEqual(before);
    expect(fs.existsSync(path.join(root, 'terrariums.json'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'canopy', 'terrarium.json'))).toBe(false);
  });

  test.each(['enclosure_baseline.txt.regeneration-required', 'enclosure_baseline.json', 'enclosure_baseline.txt', 'terrarium.json'])(
    'an interruption before %s recovers the original occupied seed once', async file => {
      expect(await interrupt(file)).toMatchObject({ status: 503, body: { code: 'REGISTRY_PUBLICATION_PENDING' } });
      const { registry, terrariums } = fixture(migrate);
      expect(() => registry.loadRegistry({ strict: true })).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
      expect(() => registry.saveRegistry({ terrariums: [] }, { expectedBytes: null }))
        .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
      expect(registry.recoverPendingPublicationAtStartup()).toBe(true);
      expect(registry.recoverPendingPublicationAtStartup()).toBe(false);
      expect((await terrariums.createTerrarium({ ...request, resident: 'Another' })).status).toBe(409);
      expect(readFresh(migrate).data).toMatchObject({ resident: { name: request.resident }, care_sheet: request.careSheet });
      expect(fs.readFileSync(path.join(root, 'canopy', 'enclosure_baseline.txt'), 'utf8')).toContain(request.careSheet);
    });

  test.each(['canopy/enclosure_baseline.json', 'canopy/enclosure_baseline.txt', 'canopy/terrarium.json', 'terrariums.json'])(
    'recovery refuses changed %s and does not replay other writes over it', async file => {
      expect((await interrupt('terrariums.json')).status).toBe(503);
      const target = path.join(root, file);
      fs.writeFileSync(target, 'newer bytes');
      const { registry } = fixture(migrate);
      expect(() => registry.recoverPendingPublicationAtStartup()).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
      expect(fs.readFileSync(target, 'utf8')).toBe('newer bytes');
      expect(fs.existsSync(path.join(root, 'terrariums.json.publication-journal'))).toBe(true);
    });

  test('an interrupted journal sync never exposes a new baseline before its recovery record', async () => {
    const { terrariums } = fixture(migrate, {}, { writeFileAtomicDurable: (impl, file, bytes) => {
      writeFileAtomicDurable(impl, file, bytes);
      if (file.endsWith('.publication-journal')) throw new Error('Sync failed after rename');
    } });
    expect((await terrariums.createTerrarium(request)).status).toBe(503);
    expect(fs.existsSync(path.join(root, 'canopy'))).toBe(false);
    const journal = path.join(root, 'terrariums.json.publication-journal');
    const copy = JSON.parse(fs.readFileSync(journal));
    copy.creation.markdown = 'changed';
    fs.writeFileSync(journal, JSON.stringify(copy));
    expect(() => fixture(migrate).registry.recoverPendingPublicationAtStartup())
      .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    expect(fs.existsSync(path.join(root, 'canopy'))).toBe(false);
  });

  test('recovery after registry rename verifies the published pair without rewriting it', async () => {
    const { terrariums } = fixture(migrate, {}, { writeFileAtomicDurable: (impl, file, bytes) => {
      writeFileAtomicDurable(impl, file, bytes);
      if (file === path.join(root, 'terrariums.json')) throw new Error('Lost acknowledgement');
    } });
    expect((await terrariums.createTerrarium(request)).status).toBe(503);
    const writer = jest.fn(() => { throw new Error('Unexpected replay'); });
    const { registry } = fixture(migrate, {}, { writeFileAtomicDurable: writer });
    const baseline = path.join(root, 'canopy', 'enclosure_baseline.json');
    fs.renameSync(baseline, `${baseline}.aside`);
    expect(() => registry.recoverPendingPublicationAtStartup()).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    fs.renameSync(`${baseline}.aside`, baseline);
    expect(registry.recoverPendingPublicationAtStartup()).toBe(true);
    expect(writer).not.toHaveBeenCalled();
    expect(readFresh(migrate).data.care_sheet).toBe(request.careSheet);
  });

  test('recovery refuses a substituted directory without creating any files in it', async () => {
    expect((await interrupt('enclosure_baseline.json')).status).toBe(503);
    const dir = path.join(root, 'canopy');
    const other = path.join(root, 'other');
    fs.renameSync(dir, `${dir}.aside`);
    fs.mkdirSync(other);
    fs.symlinkSync(other, dir);
    expect(() => fixture(migrate).registry.recoverPendingPublicationAtStartup())
      .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    expect(fs.readdirSync(other)).toEqual([]);
  });

  test('reattaches preserved data without mixing in a new identity or care sheet', async () => {
    const { registry, terrariums } = fixture(migrate);
    expect((await terrariums.createTerrarium(request)).status).toBe(201);
    const before = readFresh(migrate);
    registry.mutateRegistryDurablySync(() => ({ terrariums: [], default_terrarium: null }));
    const result = await terrariums.createTerrarium({ ...request, resident: 'Other', species: 'Other', careSheet: 'Other' });
    expect(result).toMatchObject({ status: 201, body: { restoredData: true } });
    expect(readFresh(migrate)).toEqual(before);
  });

  test('uses only the preserved manifest identity when its baseline is missing', async () => {
    const { registry, terrariums } = fixture(migrate);
    fs.mkdirSync(path.join(root, 'canopy'));
    fs.writeFileSync(registry.getTerrariumManifestPath('canopy'), JSON.stringify({
      id: 'canopy', name: 'Canopy', resident: 'Original', species: 'Original species'
    }));
    expect(await terrariums.createTerrarium(request)).toMatchObject({ status: 201, body: { restoredData: true } });
    expect(readFresh(migrate).data).toMatchObject({ resident: { name: 'Original', species: 'Original species',
      origin: '', gender_confirmed: false, dob: '', diet: [] }, care_sheet: '' });
  });

  test('refuses to replace a structurally invalid preserved baseline with a wizard seed', async () => {
    const directory = path.join(root, 'canopy');
    const file = path.join(directory, 'enclosure_baseline.json');
    fs.mkdirSync(directory);
    fs.writeFileSync(file, '[]');
    const { terrariums, registry } = fixture(migrate);
    expect((await terrariums.createTerrarium(request)).status).toBe(500);
    expect(fs.readFileSync(file, 'utf8')).toBe('[]');
    expect(registry.loadRegistry({ strict: true }).terrariums).toEqual([]);
  });
});

test('residentless publication remains separate and rejects even an empty identity field', async () => {
  const { terrariums } = fixture(true);
  const empty = { name: 'Canopy', occupancy: 'residentless' };
  expect((await terrariums.createTerrarium({ ...empty, careSheet: '' })).status).toBe(400);
  expect((await terrariums.createTerrarium(empty)).status).toBe(201);
  const { data, manifest } = readFresh(true);
  expect(data).toMatchObject({ residents: [], resident: null, primary_resident_id: null });
  expect(manifest).not.toHaveProperty('species');
});
