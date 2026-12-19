'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');
const { processStartTicks, withFileMutationLock } = require('../lib/fs-mutation-lock');
const { writeFileAtomicDurable, fsyncDirectory } = require('../lib/atomic-write');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { createRestoreLifecycleAdapter } = require('../lib/restore-lifecycle-adapter');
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

test.each(['enclosure_baseline.json', 'terrarium.json', 'owner transfer', 'terrariums.json', 'journal removal',
  'terminal temporary', 'terminal rename', 'release', 'after release', 'before cleanup', 'after cleanup unlink'])(
  'startup recovers interrupted ownership after abrupt exit at %s, exactly once', async filename => {
    // Exit inside the publication so no finally block can release its lock.
    const child = spawnSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      const path = require('node:path');
      const { createRegistryService } = require('./lib/services/registry');
      const { writeFileAtomicDurable } = require('./lib/atomic-write');
      const [root, stopAt] = process.argv.slice(1);
      const io = { ...fs, renameSync(from, to) {
        if (stopAt === 'release' && from.endsWith('enclosure_baseline.json.mutation-lock')) process.exit(72);
        if (stopAt === 'terminal temporary' && to.endsWith('enclosure_baseline.json.mutation-lock/owner.json') &&
          fs.existsSync(path.join(root, 'terrariums.json'))) process.exit(72);
        fs.renameSync(from, to);
        if (stopAt === 'after release' && from.endsWith('enclosure_baseline.json.mutation-lock')) process.exit(72);
        if (stopAt === 'terminal rename' && to.endsWith('enclosure_baseline.json.mutation-lock/owner.json') &&
          fs.existsSync(path.join(root, 'terrariums.json'))) process.exit(72);
        if (stopAt === 'owner transfer' && to.endsWith('enclosure_baseline.json.mutation-lock/owner.json')) process.exit(72);
      }, unlinkSync(file) {
        if (stopAt === 'before cleanup' && file.includes('enclosure_baseline.json.mutation-lock.releasing-')) process.exit(72);
        fs.unlinkSync(file);
        if (stopAt === 'after cleanup unlink' && file.endsWith('.releasing-occupied-v3/owner.json')) process.exit(72);
      }, rmSync(file, ...args) {
        fs.rmSync(file, ...args);
        if (stopAt === 'journal removal' && file.endsWith('.publication-journal')) process.exit(72);
      } };
      const registry = createRegistryService({ fs: io, path, notesDir: root, publicDir: root,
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
    if (['after release', 'before cleanup', 'after cleanup unlink'].includes(filename)) locks[1] += '.releasing-occupied-v3';
    const unlinked = filename === 'after cleanup unlink';
    expect(fs.readdirSync(locks[1]).includes('owner.json')).toBe(!unlinked);
    for (const lock of unlinked ? locks.slice(0, 1) : locks) {
      const owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json')));
      if (lock === locks[1] && !['enclosure_baseline.json', 'terrarium.json'].includes(filename)) {
        const finished = ['terminal rename', 'release', 'after release', 'before cleanup'].includes(filename);
        expect(owner.kind).toBe(finished ? 'occupied-creation-v3-complete' : 'occupied-creation-v3');
        expect(owner.pid).toBeUndefined();
      } else {
        expect(owner.pid).toBe(child.pid);
        expect(owner.start_ticks).toMatch(/^\d+$/);
      }
      expect(Date.parse(owner.leaseUntil)).toBeGreaterThan(Date.now());
    }
    const { registry, terrariums } = fixture(false);
    expect(registry.recoverPendingPublicationAtStartup()).toBe(true);
    expect(registry.recoverPendingPublicationAtStartup()).toBe(false);
    expect(locks.some(lock => fs.existsSync(lock))).toBe(false);
    expect(fs.readdirSync(path.join(root, 'canopy')).some(name => name.includes('.mutation-lock'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'terrariums.json.publication-journal'))).toBe(false);
    const recovered = readFresh(false);
    expect(recovered.stored).toMatchObject({ care_sheet: 'First guidance', resident: { name: 'Fern' } });
    expect(fs.readFileSync(path.join(root, 'canopy', 'enclosure_baseline.txt'), 'utf8')).toBe('First guidance');
    expect((await terrariums.createTerrarium({ ...request, resident: 'A different resident' })).status).toBe(409);
    expect(readFresh(false)).toEqual(recovered);
  });

function failFinalization(stage) {
  const registryFile = path.join(root, 'terrariums.json');
  const journal = `${registryFile}.publication-journal`;
  const dir = path.join(root, 'canopy');
  const file = path.join(dir, 'enclosure_baseline.json');
  const lock = `${file}.mutation-lock`;
  const seen = [];
  function checkpoint(name) {
    seen.push([name, fs.existsSync(lock), fs.existsSync(`${registryFile}.mutation-lock`)]);
    if (stage === name) throw new Error('Simulated finalization failure');
  }
  const options = {
    fs: { ...fs, renameSync(from, to) {
      if (to === path.join(lock, 'owner.json') && fs.existsSync(registryFile)) checkpoint('terminal replace');
      return fs.renameSync(from, to);
    }, rmSync(target, ...args) {
      if (target === journal) checkpoint('remove');
      return fs.rmSync(target, ...args);
    } },
    fsyncDirectory(io, target) {
      if (target === root && fs.existsSync(registryFile)) checkpoint(fs.existsSync(journal) ? 'registry sync' : 'removal sync');
      if (fs.existsSync(registryFile) && !fs.existsSync(journal)) {
        if (target === lock) checkpoint('terminal sync');
        if (target === dir) checkpoint(fs.existsSync(lock) ? 'release sync' : 'cleanup sync');
      }
      fsyncDirectory(io, target);
    }
  };
  return { options, journal, file, lock, seen };
}

test.each(['registry sync', 'remove', 'removal sync', 'terminal replace', 'terminal sync', 'release sync'])(
  'failed %s keeps competing baseline writers out until exact v3 recovery', async stage => {
    const { options, file, lock, seen } = failFinalization(stage);
    const { terrariums } = fixture(true, {}, options);
    expect((await terrariums.createTerrarium(request)).body.code).toBe('REGISTRY_PUBLICATION_PENDING');
    expect(seen).toContainEqual([stage, true, true]);
    const initial = fs.readFileSync(file);
    const writer = createAtomicBaselinePersistence({ fs });
    const markdownFile = path.join(root, 'canopy', 'enclosure_baseline.txt');
    const updated = { ...JSON.parse(initial), general_instructions: 'Newer edit' };
    const { contextEpoch } = require('../lib/occupancy-authority');
    updated.context_epoch = contextEpoch(updated);
    const save = () => writer({ jsonFile: file, markdownFile, expectedJson: initial, baseline: updated, markdown: 'Updated' });
    expect(save).toThrow(expect.objectContaining({ code: 'FILE_LOCK_BUSY' }));
    const later = () => Date.now() + 24 * 60 * 60 * 1000;
    await expect(withFileMutationLock(lock, () => {}, { nowMs: later })).rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
    const lifecycle = createResidentLifecycleService({ fs });
    const tPaths = { baselineJsonFile: file, baselineFile: markdownFile, terrariumId: 'canopy', notesDir: path.dirname(file) };
    await expect(lifecycle.operate({ tPaths, operation: 'archive', body: { resident_id: 'fern', reason: 'other',
      operation_id: '123e4567-e89b-42d3-a456-426614174000', expected_context_epoch: JSON.parse(initial).context_epoch } }))
      .rejects.toMatchObject({ code: 'LIFECYCLE_LOCK_BUSY' });
    const restore = createRestoreLifecycleAdapter({ fs, lifecycleService: lifecycle, getTerrariumPaths: () => tPaths,
      getRegistryTerrariums: registry => registry.terrariums, nowMs: later });
    const apply = jest.fn();
    await expect(restore.withRestoreLocks({ terrariumIds: ['canopy'], expectedRegistry: { terrariums: [{ id: 'canopy' }] },
      requireBaselineLeaseFence: true }, apply)).rejects.toMatchObject({ code: 'LIFECYCLE_LOCK_BUSY' });
    expect(apply).not.toHaveBeenCalled();
    expect(fs.readFileSync(file)).toEqual(initial);
    const restarted = fixture(true).registry;
    expect(restarted.readRegistryPublicationState()).toEqual({ kind: 'generic' });
    expect(restarted.recoverPendingPublicationAtStartup()).toBe(true);
    expect(restarted.recoverPendingPublicationAtStartup()).toBe(false);
    expect(fs.existsSync(lock)).toBe(false);
    save();
    expect(fixture(true).registry.recoverPendingPublicationAtStartup()).toBe(false);
    expect(readFresh(true).stored).toEqual(updated);
  });

test('detached cleanup remains discoverable and cannot replay over a later edit or release a successor', async () => {
  const { options, lock, file, seen } = failFinalization('cleanup sync');
  const moved = `${lock}.releasing-occupied-v3`;
  const { terrariums } = fixture(false, {}, options);
  await terrariums.createTerrarium(request);
  expect(seen.slice(-3)).toEqual([['terminal sync', true, true], ['release sync', true, true], ['cleanup sync', false, true]]);
  const proof = fs.readFileSync(path.join(moved, 'owner.json'));
  const restarted = fixture(false).registry;
  expect(restarted.readRegistryPublicationState()).toEqual({ kind: 'generic' });
  expect(() => restarted.writeTerrariumManifest({ id: 'canopy', name: 'New' })).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  const original = fs.readFileSync(file);
  const updated = { ...JSON.parse(original), general_instructions: 'Newer legitimate edit' };
  createAtomicBaselinePersistence({ fs })({ jsonFile: file, markdownFile: path.join(root, 'canopy', 'enclosure_baseline.txt'),
    expectedJson: original, baseline: updated, markdown: 'Newer Markdown' });
  await withFileMutationLock(lock, () => {
    const successor = fs.readFileSync(path.join(lock, 'owner.json'));
    expect(restarted.recoverPendingPublicationAtStartup()).toBe(true);
    expect(fs.readFileSync(path.join(lock, 'owner.json'))).toEqual(successor);
  });
  expect(fs.existsSync(moved)).toBe(false);
  restarted.mutateRegistryDurablySync(current => ({ ...current, terrariums: [...current.terrariums, { id: 'another' }] }));
  // Model a crash restoring an older directory entry, after a new registry generation.
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), proof);
  const next = fixture(false).registry;
  expect(next.recoverPendingPublicationAtStartup()).toBe(true);
  expect(next.recoverPendingPublicationAtStartup()).toBe(false);
  expect(fs.existsSync(lock)).toBe(false);
  expect(JSON.parse(fs.readFileSync(file))).toEqual(updated);
  expect(fs.readFileSync(path.join(root, 'canopy', 'enclosure_baseline.txt'), 'utf8')).toBe('Newer Markdown');
  expect(next.loadRegistry().terrariums.at(-1).id).toBe('another');
});

test.each(['terminal sync', 'cleanup sync'])('corrupt completion proof stays fenced after failed %s', async stage => {
  const { options, lock, file } = failFinalization(stage);
  await fixture(false, {}, options).terrariums.createTerrarium(request);
  const location = stage === 'terminal sync' ? lock : `${lock}.releasing-occupied-v3`;
  const owner = path.join(location, 'owner.json');
  const proof = fs.readFileSync(owner);
  const bytes = fs.readFileSync(file);
  const { registry } = fixture(false);
  for (const change of [{ id: 'foreign' }, { token: 'a'.repeat(64) }, { extra: true }, { kind: 'foreign' }]) {
    const modified = JSON.stringify({ ...JSON.parse(proof), ...change });
    fs.writeFileSync(owner, modified);
    expect(registry.recoverPendingPublicationAtStartup).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    expect(fs.readFileSync(owner, 'utf8')).toBe(modified);
    expect(fs.readFileSync(file)).toEqual(bytes);
  }
  fs.writeFileSync(owner, proof);
  expect(registry.recoverPendingPublicationAtStartup()).toBe(true);
});

test.each(['extra file', 'different bytes', 'linked copy', 'other owner', 'dual completion'])(
  'cleanup refuses a substituted %s and retains the exact completion proof', async kind => {
    const { options, lock } = failFinalization('cleanup sync');
    expect((await fixture(false, {}, options).terrariums.createTerrarium(request)).status).toBe(503);
    const moved = `${lock}.releasing-occupied-v3`;
    const owner = path.join(moved, 'owner.json');
    const proof = fs.readFileSync(owner);
    const extra = path.join(moved, kind === 'extra file' ? 'foreign' : 'owner.json.1.2.0123456789abcdef.tmp');
    if (kind === 'linked copy') fs.symlinkSync(owner, extra);
    else if (kind === 'other owner') fs.writeFileSync(owner, JSON.stringify({ token: 'ordinary' }));
    else if (kind === 'dual completion') {
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, 'owner.json'), proof);
    } else fs.writeFileSync(extra, 'foreign');
    const { registry } = fixture(false);
    expect(registry.recoverPendingPublicationAtStartup).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    if (kind === 'other owner') {
      expect(JSON.parse(fs.readFileSync(owner))).toEqual({ token: 'ordinary' });
      fs.writeFileSync(owner, proof);
    } else if (kind === 'dual completion') {
      expect(fs.readFileSync(path.join(lock, 'owner.json'))).toEqual(proof);
      fs.rmSync(lock, { recursive: true });
    } else {
      expect(fs.lstatSync(extra).isSymbolicLink()).toBe(kind === 'linked copy');
      fs.unlinkSync(extra);
    }
    expect(fs.readFileSync(owner)).toEqual(proof);
    expect(registry.recoverPendingPublicationAtStartup()).toBe(true);
  });

test.each(['remove', 'removal sync'])('recovery never releases a changed reservation after failed %s', async stage => {
  const { options, lock, file } = failFinalization(stage);
  expect((await fixture(false, {}, options).terrariums.createTerrarium(request)).status).toBe(503);
  const owner = path.join(lock, 'owner.json');
  const original = fs.readFileSync(owner);
  const baseline = fs.readFileSync(file);
  const other = JSON.stringify({ ...JSON.parse(original), token: 'f'.repeat(64) });
  fs.writeFileSync(owner, other);
  const { registry } = fixture(false);
  expect(registry.recoverPendingPublicationAtStartup).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(fs.readFileSync(file)).toEqual(baseline);
  expect(fs.readFileSync(owner, 'utf8')).toBe(other);
  fs.writeFileSync(owner, original);
  expect(registry.recoverPendingPublication()).toBe(true);
  expect(fs.existsSync(lock)).toBe(false);
});

test('a second interruption during replay leaves the original reservation in place', async () => {
  const { options, lock, journal } = failFinalization('registry sync');
  expect((await fixture(true, {}, options).terrariums.createTerrarium(request)).status).toBe(503);
  const owner = path.join(lock, 'owner.json');
  const original = fs.readFileSync(owner);
  const second = failFinalization('removal sync');
  expect(fixture(true, {}, second.options).registry.recoverPendingPublicationAtStartup)
    .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(second.seen.slice(-3)).toEqual([['registry sync', true, true], ['remove', true, true], ['removal sync', true, true]]);
  expect(second.seen.every(([, baseline, registry]) => baseline && registry)).toBe(true);
  expect(fs.existsSync(journal)).toBe(false);
  expect(fs.readFileSync(owner)).toEqual(original);
  expect(fixture(true).registry.recoverPendingPublicationAtStartup()).toBe(true);
});

test.each(['directory symlink', 'dangling symlink', 'file', 'symlink to original'])(
  'an enclosure replaced by a %s after journal removal blocks recovery and writers', async kind => {
    const { options, file, journal } = failFinalization('removal sync');
    expect((await fixture(false, {}, options).terrariums.createTerrarium(request)).status).toBe(503);
    expect(fs.existsSync(journal)).toBe(false);
    const dir = path.dirname(file);
    const held = path.join(root, 'held');
    const elsewhere = path.join(root, 'elsewhere');
    const registryFile = path.join(root, 'terrariums.json');
    const before = fs.readFileSync(registryFile, 'utf8');
    fs.renameSync(dir, held);
    const owner = path.join(held, 'enclosure_baseline.json.mutation-lock', 'owner.json');
    const proof = fs.readFileSync(owner);
    if (kind === 'directory symlink') fs.mkdirSync(elsewhere);
    if (kind === 'file') fs.writeFileSync(dir, 'Another file');
    else fs.symlinkSync(kind === 'symlink to original' ? held : elsewhere, dir);
    const writeFileAtomic = jest.fn();
    const { registry } = fixture(false, {}, { writeFileAtomic });
    const pending = expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' });
    expect(registry.readRegistryPublicationState).toThrow(pending);
    expect(registry.recoverPendingPublicationAtStartup).toThrow(pending);
    expect(registry.recoverPendingPublication).toThrow(pending);
    expect(() => registry.saveRegistry({ terrariums: [] }, { expectedBytes: before })).toThrow(pending);
    expect(() => registry.writeTerrariumManifest({ id: 'canopy', name: 'New' })).toThrow(pending);
    const change = jest.fn(() => ({ terrariums: [] }));
    expect(() => registry.mutateRegistryDurablySync(change)).toThrow(pending);
    await expect(registry.mutateRegistryDurably(change)).rejects.toMatchObject({ code: 'REGISTRY_PUBLICATION_PENDING' });
    expect(change).not.toHaveBeenCalled();
    expect(writeFileAtomic).not.toHaveBeenCalled();
    expect(fs.readFileSync(registryFile, 'utf8')).toBe(before);
    expect(fs.readFileSync(owner)).toEqual(proof);
    expect(fs.existsSync(path.join(elsewhere, 'terrarium.json'))).toBe(false);
    fs.unlinkSync(dir);
    fs.renameSync(held, dir);
    expect(registry.recoverPendingPublicationAtStartup()).toBe(true);
    expect(registry.recoverPendingPublicationAtStartup()).toBe(false);
    expect(readFresh(false).data.care_sheet).toBe(request.careSheet);
  });

test.each(['enclosure_baseline.json.mutation-lock', 'enclosure_baseline.json.mutation-lock/owner.json',
  'enclosure_baseline.json', 'enclosure_baseline.txt', 'terrarium.json'])(
  'post-unlink recovery refuses a symlink in place of %s even when the bytes match', async relative => {
    const { options, file, lock } = failFinalization('removal sync');
    expect((await fixture(true, {}, options).terrariums.createTerrarium(request)).status).toBe(503);
    const target = path.join(path.dirname(file), relative);
    const held = path.join(root, 'held');
    const proof = fs.readFileSync(path.join(lock, 'owner.json'));
    fs.renameSync(target, held);
    fs.symlinkSync(held, target);
    const { registry } = fixture(true);
    expect(registry.recoverPendingPublicationAtStartup).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    fs.unlinkSync(target);
    fs.renameSync(held, target);
    expect(fs.readFileSync(path.join(lock, 'owner.json'))).toEqual(proof);
    expect(registry.recoverPendingPublicationAtStartup()).toBe(true);
  });

test('an enclosure substituted during the post-unlink barrier cannot release the original reservation', async () => {
  const { options, file } = failFinalization('removal sync');
  expect((await fixture(false, {}, options).terrariums.createTerrarium(request)).status).toBe(503);
  const dir = path.dirname(file);
  const held = path.join(root, 'held');
  const { registry } = fixture(false, {}, { fsyncDirectory(io, directory) {
    fsyncDirectory(io, directory);
    if (directory === root) {
      fs.renameSync(dir, held);
      fs.symlinkSync(held, dir);
    }
  } });
  expect(registry.recoverPendingPublicationAtStartup).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(fs.existsSync(path.join(held, 'enclosure_baseline.json.mutation-lock', 'owner.json'))).toBe(true);
  fs.unlinkSync(dir);
  fs.renameSync(held, dir);
  expect(fixture(false).registry.recoverPendingPublicationAtStartup()).toBe(true);
});

test('a journal-less interrupted release verifies the exact published artifacts and repeats the sync barrier', async () => {
  const { options, file, lock, journal } = failFinalization('removal sync');
  expect((await fixture(false, {}, options).terrariums.createTerrarium(request)).status).toBe(503);
  expect(fs.existsSync(journal)).toBe(false);
  expect(() => fixture(false, {}, options).registry.recoverPendingPublicationAtStartup())
    .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, 'foreign bytes');
  expect(() => fixture(false).registry.mutateRegistryDurablySync(() => ({ terrariums: [] })))
    .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(fs.readFileSync(file, 'utf8')).toBe('foreign bytes');
  expect(fs.existsSync(lock)).toBe(true);
  fs.writeFileSync(file, original);
  expect(fixture(false).registry.recoverPendingPublicationAtStartup()).toBe(true);
  expect(fs.existsSync(lock)).toBe(false);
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
