'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRegistryPublication } = require('../lib/registry-publication');
const tempRoots = [];

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-publication-'));
  const notesDir = path.join(root, 'notes');
  const registryFile = path.join(root, 'terrariums.json');
  fs.mkdirSync(notesDir, { recursive: true });
  const durableWrite = (_fs, file, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const publication = createRegistryPublication({
    fs, path, registryFile, notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    durableWrite, directorySync: () => {}
  });
  return { root, notesDir, registryFile, publication, durableWrite };
}

afterEach(() => {
  while (tempRoots.length) fs.rmSync(tempRoots.pop(), { recursive: true, force: true });
});

function setup() {
  const value = fixture();
  tempRoots.push(value.root);
  return value;
}

function validJournal(notesDir, registryFile, overrides = {}) {
  const id = 'primary';
  const manifest = Buffer.from(JSON.stringify({ id, name: 'Primary' })).toString('base64');
  const registry = Buffer.from(JSON.stringify({ terrariums: [{ id }] })).toString('base64');
  return {
    version: 1, registry,
    manifests: [{ path: path.join(notesDir, id, 'terrarium.json'), bytes: manifest }],
    ...overrides
  };
}

test('publishes manifests transactionally and recovers an interrupted publication idempotently', () => {
  const { publication, notesDir, registryFile } = setup();
  const registry = { terrariums: [{ id: 'primary', name: 'Primary' }] };
  publication.publishSync(registry, (_registry, add) => add(registry.terrariums[0]));
  expect(JSON.parse(fs.readFileSync(registryFile))).toEqual(registry);
  expect(fs.existsSync(path.join(notesDir, 'primary', 'terrarium.json'))).toBe(true);

  const journal = validJournal(notesDir, registryFile);
  fs.writeFileSync(publication.journalFile, JSON.stringify(journal));
  expect(publication.recoverPendingPublication()).toBe(true);
  expect(publication.recoverPendingPublication()).toBe(false);
  expect(fs.existsSync(publication.journalFile)).toBe(false);
});

test.each([
  ['version', { version: 2 }],
  ['registry base64', { registry: 'not-json' }],
  ['manifest base64', { manifests: [{ path: path.join('notes', 'primary', 'terrarium.json'), bytes: Buffer.from('not-json').toString('base64') }] }],
  ['manifest identity', { manifests: [{ path: 'primary/terrarium.json', bytes: Buffer.from('{"id":"other"}').toString('base64') }] }],
  ['manifest array', { manifests: [{ path: 'primary/terrarium.json', bytes: Buffer.from('[]').toString('base64') }] }],
  ['manifest scalar', { manifests: [{ path: 'primary/terrarium.json', bytes: Buffer.from('null').toString('base64') }] }],
  ['manifest path', { manifests: [{ path: path.join('notes', 'primary', 'wrong.json'), bytes: Buffer.from('{"id":"primary"}').toString('base64') }] }],
  ['duplicate manifests', { manifests: (() => { const item = validJournal('/notes').manifests[0]; return [item, item]; })() }],
  ['invalid registry shape', { registry: Buffer.from(JSON.stringify({ terrariums: [{ id: 'same' }, { id: 'same' }] })).toString('base64') }]
])('rejects invalid journal %s', (_label, overrides) => {
  const { publication, notesDir, registryFile } = setup();
  fs.writeFileSync(publication.journalFile, JSON.stringify(validJournal(notesDir, registryFile, overrides)));
  expect(() => publication.recoverPendingPublication()).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING', retryable: true }));
});

test('wraps direct journal read failures other than a missing journal', () => {
  const value = setup();
  const readFailure = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const injectedFs = { ...fs, readFileSync: () => { throw readFailure; } };
  const publication = createRegistryPublication({
    fs: injectedFs, path, registryFile: value.registryFile, notesDir: value.notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, durableWrite: value.durableWrite, directorySync: () => {}
  });
  expect(() => publication.recoverPendingPublication()).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING', cause: readFailure }));
});

test('the async publish wrapper uses the synchronous transactional publisher', async () => {
  const { publication } = setup();
  await expect(publication.publish({ terrariums: [{ id: 'primary' }] })).resolves.toBeUndefined();
});

test('distinguishes journal write failure from a failure after the journal is durable', () => {
  const first = setup();
  const writeFailure = createRegistryPublication({
    fs, path, registryFile: first.registryFile, notesDir: first.notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    durableWrite: () => { throw new Error('journal disk full'); }, directorySync: () => {}
  });
  expect(() => writeFailure.publishSync({ terrariums: [{ id: 'primary' }] })).toThrow('journal disk full');

  const second = setup();
  let calls = 0;
  const afterJournal = createRegistryPublication({
    fs, path, registryFile: second.registryFile, notesDir: second.notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    durableWrite: (_fs, file, content) => {
      if (++calls > 1) throw new Error('registry disk full');
      fs.writeFileSync(file, content);
    }, directorySync: () => {}
  });
  expect(() => afterJournal.publishSync({ terrariums: [{ id: 'primary' }] })).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(fs.existsSync(afterJournal.journalFile)).toBe(true);

  const directoryFailure = setup();
  let syncCalls = 0;
  const afterDurableJournal = createRegistryPublication({
    fs, path, registryFile: directoryFailure.registryFile, notesDir: directoryFailure.notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    durableWrite: directoryFailure.durableWrite, directorySync: () => { if (++syncCalls > 1) throw new Error('directory sync failed'); }
  });
  expect(() => afterDurableJournal.publishSync({ terrariums: [{ id: 'primary' }] }))
    .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
});

test('preserves an already-pending publication error from applyJournal', () => {
  const value = setup();
  let writes = 0;
  const publication = createRegistryPublication({
    fs, path, registryFile: value.registryFile, notesDir: value.notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    durableWrite: (_fs, file, content) => {
      if (++writes === 2) throw Object.assign(new Error('already pending'), { code: 'REGISTRY_PUBLICATION_PENDING' });
      fs.writeFileSync(file, content);
    }, directorySync: () => {}
  });
  expect(() => publication.publishSync({ terrariums: [{ id: 'primary' }] })).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING', cause: expect.objectContaining({ message: 'already pending' }) }));
});

test('rejects invalid snapshots and publication targets before writing', () => {
  const { publication } = setup();
  expect(() => publication.publishSync(null)).toThrow('Invalid registry snapshot');
  expect(() => publication.publishSync({ terrariums: [{ id: 'same' }, { id: 'same' }] })).toThrow('Invalid registry snapshot');
  expect(() => publication.publishSync({ terrariums: [{ id: '../escape' }] })).toThrow('Invalid registry snapshot');
  expect(() => publication.publishSync({ terrariums: [{ id: 'primary' }] }, (_r, add) => add({ id: '../escape' }))).toThrow('Invalid registry manifest target');
});

test('validates decoded manifest identity and exercises multi-manifest collection paths', () => {
  const { publication, notesDir, registryFile } = setup();
  const manifestPath = path.join(notesDir, 'primary', 'terrarium.json');
  for (const bytes of [Buffer.from('{bad'), Buffer.from('{"id":"other"}'), Buffer.from('[]')]) {
    fs.writeFileSync(publication.journalFile, JSON.stringify(validJournal(notesDir, registryFile, {
      manifests: [{ path: manifestPath, bytes: bytes.toString('base64') }]
    })));
    expect(() => publication.recoverPendingPublication()).toThrow(expect.objectContaining({
      code: 'REGISTRY_PUBLICATION_PENDING', cause: expect.anything()
    }));
  }
  expect(() => publication.publishSync({ terrariums: [{ id: 'primary' }] }, (_registry, add) => {
    add({ id: 'primary' });
    add({ id: 'secondary' });
  })).not.toThrow();
});

test('wraps non-pending apply failures after a durable journal', () => {
  const value = setup();
  let calls = 0;
  const publication = createRegistryPublication({
    fs, path, registryFile: value.registryFile, notesDir: value.notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    durableWrite: (_fs, file, content) => {
      if (++calls === 2) throw new Error('apply failed');
      fs.writeFileSync(file, content);
    }, directorySync: () => {}
  });
  expect(() => publication.publishSync({ terrariums: [{ id: 'primary' }] }))
    .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING', cause: expect.objectContaining({ message: 'apply failed' }) }));
});

test('covers journal path validation, registry validation short circuits, and pending passthrough', () => {
  const value = setup();
  const insideWrongShape = path.join(value.notesDir, 'primary', 'nested', 'terrarium.json');
  fs.writeFileSync(value.publication.journalFile, JSON.stringify(validJournal(value.notesDir, value.registryFile, {
    manifests: [{ path: insideWrongShape, bytes: Buffer.from('{"id":"primary"}').toString('base64') }]
  })));
  expect(() => value.publication.recoverPendingPublication()).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  const pending = createRegistryPublication({
    fs, path, registryFile: value.registryFile, notesDir: value.notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    durableWrite: (_fs, file, content) => {
      if (file === value.registryFile) throw Object.assign(new Error('pending'), { code: 'REGISTRY_PUBLICATION_PENDING' });
      fs.writeFileSync(file, content);
    }, directorySync: () => {}
  });
  expect(() => pending.publishSync({ terrariums: [{ id: 'primary' }] })).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(value.publication.recoverPendingPublication()).toBe(true);
});
