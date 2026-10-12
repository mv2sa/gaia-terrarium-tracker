'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createResidentlessPublication, emptyAuthority } = require('../lib/residentless-creation');

const roots = [];
function setup(overrides = {}) {
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'residentless-')); roots.push(notesDir);
  let registry = { default_terrarium: null, terrariums: [{ id: 'existing', name: 'Existing', aliases: ['old'] }] };
  const deps = {
    fs, path, notesDir,
    writeFileAtomic: (file, value) => fs.writeFileSync(file, value),
    loadRegistry: jest.fn(() => JSON.parse(JSON.stringify(registry))),
    saveRegistry: jest.fn(next => { registry = JSON.parse(JSON.stringify(next)); }),
    ...overrides
  };
  return { notesDir, deps, publication: createResidentlessPublication(deps), registry: () => registry };
}
function command(publication, id = 'plant-tank') {
  const terrarium = { id, name: 'Plant Tank', aliases: ['plants'], has_camera: true };
  return { id, terrarium, baseline: emptyAuthority('Etc/UTC'), registry: { default_terrarium: id, terrariums: [{ id: 'existing', name: 'Existing', aliases: ['old'] }, terrarium] } };
}
afterAll(() => roots.forEach(root => fs.rmSync(root, { recursive: true, force: true })));

test('publishes validated artifacts before merging the registry and preserves aliases', async () => {
  const env = setup(); const input = command(env.publication); const order = [];
  env.deps.saveRegistry.mockImplementation(next => {
    order.push('registry');
    expect(fs.existsSync(path.join(env.notesDir, input.id, 'enclosure_baseline.json'))).toBe(true);
    expect(fs.existsSync(path.join(env.notesDir, input.id, 'terrarium.json'))).toBe(true);
    env.registry = next;
  });
  await env.publication.publish(input);
  expect(order).toEqual(['registry']);
  const stored = JSON.parse(fs.readFileSync(path.join(env.notesDir, input.id, 'enclosure_baseline.json')));
  expect(stored).toMatchObject({ bioactive: false, primary_resident_id: null, resident: null, residents: [], periods: [] });
  expect(JSON.parse(fs.readFileSync(path.join(env.notesDir, input.id, 'terrarium.json')))).toEqual(input.terrarium);
  expect(env.deps.saveRegistry.mock.calls[0][0]).toMatchObject({ default_terrarium: input.id, terrariums: [expect.objectContaining({ aliases: ['old'] }), expect.objectContaining({ aliases: ['plants'] })] });
  expect(fs.existsSync(env.publication.pendingPath(input.id))).toBe(false);
});

test('recovery reconstructs missing artifacts and merges against the current registry', async () => {
  const env = setup(); const input = command(env.publication); const dir = path.join(env.notesDir, input.id); fs.mkdirSync(dir);
  fs.writeFileSync(env.publication.pendingPath(input.id), JSON.stringify({ version: 2, ...input }));
  await env.publication.recover();
  expect(fs.existsSync(path.join(dir, 'enclosure_baseline.json'))).toBe(true);
  expect(env.deps.saveRegistry).toHaveBeenCalledWith(expect.objectContaining({ terrariums: [expect.objectContaining({ id: 'existing' }), expect.objectContaining({ id: input.id })] }));
  expect(await env.publication.recover()).toEqual([]);
});

test.each([undefined, true, false])('pending creation recovery preserves its original Bioactive semantics: %p', async flag => {
  const { contextEpoch } = require('../lib/occupancy-authority');
  const env = setup(); const input = command(env.publication);
  if (flag === undefined) delete input.baseline.bioactive;
  else input.baseline.bioactive = flag;
  input.baseline.context_epoch = contextEpoch(input.baseline);
  const dir = path.join(env.notesDir, input.id); fs.mkdirSync(dir);
  fs.writeFileSync(env.publication.pendingPath(input.id), JSON.stringify({ version: 2, ...input }));
  await env.publication.recover();
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'enclosure_baseline.json')))).toEqual(input.baseline);
  expect(fs.readFileSync(path.join(dir, 'enclosure_baseline.txt'), 'utf8')).toBe('# Habitat baseline\n\nNo active residents.\n');
});

test('recovery refuses artifact and registry conflicts', async () => {
  const env = setup(); const input = command(env.publication); const dir = path.join(env.notesDir, input.id); fs.mkdirSync(dir);
  fs.writeFileSync(env.publication.pendingPath(input.id), JSON.stringify({ version: 2, ...input }));
  fs.writeFileSync(path.join(dir, 'terrarium.json'), JSON.stringify({ id: input.id, name: 'Other' }));
  await expect(env.publication.recover()).rejects.toThrow('manifest conflict');
  fs.rmSync(dir, { recursive: true }); fs.mkdirSync(dir);
  fs.writeFileSync(env.publication.pendingPath(input.id), JSON.stringify({ version: 2, ...input }));
  env.deps.loadRegistry.mockReturnValue({ default_terrarium: 'existing', terrariums: [{ id: input.id, name: 'Conflict' }] });
  await expect(env.publication.recover()).rejects.toThrow('registry conflict');
});

test('validates ids, manifests, registry intent, authority, and existing directories', async () => {
  const env = setup(); const input = command(env.publication);
  await expect(env.publication.publish({ ...input, id: '../escape' })).rejects.toThrow('Invalid resident-less terrarium id');
  await expect(env.publication.publish({ ...input, terrarium: { ...input.terrarium, resident: 'Nope' } })).rejects.toThrow('contains identity');
  await expect(env.publication.publish({ ...input, registry: { terrariums: [] } })).rejects.toThrow('Invalid resident-less registry');
  await expect(env.publication.publish({ ...input, baseline: {} })).rejects.toThrow('Invalid resident-less authority');
  fs.mkdirSync(path.join(env.notesDir, input.id));
  await expect(env.publication.publish(input)).rejects.toThrow('target directory already exists');
});

test('retains a durable marker on a late failure and converges on retry', async () => {
  let fail = true; const base = setup();
  base.deps.saveRegistry.mockImplementation(() => { if (fail) throw new Error('registry failed'); });
  const publication = createResidentlessPublication(base.deps); const input = command(publication);
  await expect(publication.publish(input)).rejects.toThrow('registry failed');
  expect(fs.existsSync(publication.pendingPath(input.id))).toBe(true);
  fail = false;
  await expect(publication.publish(input)).resolves.toBeUndefined();
  expect(fs.existsSync(publication.pendingPath(input.id))).toBe(false);
});

test('covers fallback writing, existing identical publication, non-default merge, and absent recovery root', async () => {
  const env = setup(); const input = command(env.publication);
  const fallbackFs = Object.create(fs); fallbackFs.openSync = undefined; fallbackFs.fsyncSync = undefined;
  const fallbackWrite = jest.fn((file, value) => fs.writeFileSync(file, value));
  const fallback = createResidentlessPublication({ ...env.deps, fs: fallbackFs, writeFileAtomic: fallbackWrite });
  expect(await fallback.recover()).toEqual([]);
  await fallback.publish({ ...input, registry: { ...input.registry, default_terrarium: 'existing' } });
  expect(fallbackWrite).toHaveBeenCalled();
  fs.writeFileSync(fallback.pendingPath(input.id), JSON.stringify({ version: 2, ...input }));
  await expect(fallback.recover()).resolves.toEqual([input.id]);
  const absent = setup(); fs.rmSync(absent.notesDir, { recursive: true, force: true });
  expect(await absent.publication.recover()).toEqual([]);
});

test('covers invalid timezone, malformed artifacts, Markdown conflict, and invalid current registry', async () => {
  expect(() => emptyAuthority('bad/timezone')).toThrow('Invalid resident-less authority');
  const env = setup(); const input = command(env.publication); const dir = path.join(env.notesDir, input.id); fs.mkdirSync(dir);
  const marker = { version: 2, ...input }; fs.writeFileSync(env.publication.pendingPath(input.id), JSON.stringify(marker));
  fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), '{bad');
  await expect(env.publication.recover()).rejects.toThrow('Invalid resident-less baseline');
  fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), JSON.stringify(input.baseline));
  fs.writeFileSync(path.join(dir, 'enclosure_baseline.txt'), 'wrong');
  await expect(env.publication.recover()).rejects.toThrow('Markdown conflict');
  fs.rmSync(path.join(dir, 'enclosure_baseline.txt')); env.deps.loadRegistry.mockReturnValue(null);
  await expect(env.publication.recover()).rejects.toThrow('Invalid current resident-less registry');
});

test('covers malformed markers, marker conflicts, ordinary-directory skips, and early cleanup', async () => {
  const env = setup(); const input = command(env.publication); fs.mkdirSync(path.join(env.notesDir, 'ordinary'));
  expect(await env.publication.recover()).toEqual([]);
  const dir = path.join(env.notesDir, input.id); fs.mkdirSync(dir); fs.writeFileSync(env.publication.pendingPath(input.id), JSON.stringify({ version: 2, ...input, id: 'other' }));
  await expect(env.publication.recover()).rejects.toThrow('Invalid pending resident-less creation');
  await expect(env.publication.publish(input)).rejects.toThrow('pending marker conflict');

  const cleanup = setup(); const cleanupInput = command(cleanup.publication, 'cleanup');
  const brokenFs = Object.create(fs); brokenFs.openSync = undefined; brokenFs.fsyncSync = undefined;
  const failing = createResidentlessPublication({ ...cleanup.deps, fs: brokenFs, writeFileAtomic: () => { throw new Error('marker failed'); } });
  await expect(failing.publish(cleanupInput)).rejects.toThrow('marker failed');
  expect(fs.existsSync(path.join(cleanup.notesDir, cleanupInput.id))).toBe(false);
});

test('rejects malformed manifest shapes and skips registry save for an identical current entry', async () => {
  const env = setup(); const input = command(env.publication);
  for (const terrarium of [null, { id: input.id, name: '' }, { id: 'other', name: 'Plant' }]) {
    await expect(env.publication.publish({ ...input, terrarium })).rejects.toThrow('Invalid resident-less manifest');
  }
  const dir = path.join(env.notesDir, input.id); fs.mkdirSync(dir);
  fs.writeFileSync(env.publication.pendingPath(input.id), JSON.stringify({ version: 2, ...input }));
  env.deps.loadRegistry.mockReturnValue({ default_terrarium: input.id, terrariums: [input.terrarium] });
  await env.publication.recover();
  expect(env.deps.saveRegistry).not.toHaveBeenCalled();
});

test('awaits the durable registry mutator before removing the pending marker', async () => {
  const env = setup(); let release;
  const mutateRegistryDurably = jest.fn(mutator => new Promise(resolve => {
    release = () => resolve(mutator({ default_terrarium: null, terrariums: [{ id: 'existing', name: 'Existing', aliases: ['old'] }] }));
  }));
  const publication = createResidentlessPublication({ ...env.deps, mutateRegistryDurably });
  const input = command(publication); const pending = publication.publish(input);
  await Promise.resolve();
  expect(fs.existsSync(publication.pendingPath(input.id))).toBe(true);
  release(); await pending;
  expect(mutateRegistryDurably).toHaveBeenCalled();
  expect(fs.existsSync(publication.pendingPath(input.id))).toBe(false);
});

test('durable registry rejection retains the marker for startup recovery', async () => {
  const env = setup();
  const publication = createResidentlessPublication({ ...env.deps, mutateRegistryDurably: jest.fn(async () => { throw new Error('durability failed'); }) });
  const input = command(publication);
  await expect(publication.publish(input)).rejects.toThrow('durability failed');
  expect(fs.existsSync(publication.pendingPath(input.id))).toBe(true);
});
