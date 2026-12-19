'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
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
  const pending = fs.readFileSync(publication.journalFile);
  expect(() => publication.publishSync({ terrariums: [] })).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(fs.readFileSync(publication.journalFile)).toEqual(pending);
  fs.unlinkSync(publication.journalFile);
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
  fs.unlinkSync(value.publication.journalFile);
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

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const registryTarget = { terrariums: [{ id: 'primary', name: 'Synthetic' }] };
const targetBytes = () => Buffer.from(JSON.stringify(registryTarget, null, 2));
const participantFor = preimage => ({
  jobId: '12345678-1234-4234-8234-123456789abc',
  archiveSha256: 'a'.repeat(64), mode: 'overwrite', lockToken: 'b'.repeat(48),
  planSha256: 'c'.repeat(64), repairSha256: 'd'.repeat(64),
  preimageSha256: preimage === null ? null : sha(preimage), targetSha256: sha(targetBytes())
});
const authority = () => ({ verifyAuthority: () => true, assertBeforeCommit: () => {}, sealReceipt: () => {} });

test('typed restore WAL seals after registry publication and ordinary recovery refuses it', () => {
  const value = setup();
  const preimage = Buffer.from('{"terrariums":[]}\n');
  fs.writeFileSync(value.registryFile, preimage);
  const participant = participantFor(preimage);
  const events = [];
  const params = { participant, verifyAuthority: () => true, assertBeforeCommit: () => { events.push('assert'); },
    sealReceipt: () => { events.push('receipt'); throw new Error('synthetic receipt failure'); } };
  expect(() => value.publication.publishRestoreSync(registryTarget, params)).toThrow('synthetic receipt failure');
  expect(events).toEqual(['assert', 'assert', 'assert', 'receipt']);
  expect(fs.readFileSync(value.registryFile)).toEqual(targetBytes());
  const wal = fs.readFileSync(value.publication.journalFile);
  expect(value.publication.readPendingRestorePublication()).toEqual(participant);
  expect(() => value.publication.recoverPendingPublication()).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(() => value.publication.publishSync({ terrariums: [] })).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(fs.readFileSync(value.publication.journalFile)).toEqual(wal);
  const writes = jest.spyOn(fs, 'writeFileSync');
  const receipt = jest.fn();
  value.publication.resumeRestoreSync(participant, { ...authority(), sealReceipt: receipt });
  expect(writes).not.toHaveBeenCalled();
  expect(receipt).toHaveBeenCalledWith(participant);
  expect(fs.existsSync(value.publication.journalFile)).toBe(false);
  expect(value.publication.readPendingRestorePublication()).toBeNull();
  expect(() => value.publication.resumeRestoreSync(participant, authority())).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  writes.mockRestore();
});

test('loss after durable WAL leaves the preimage and permits only explicitly authorized resume', () => {
  const value = setup();
  const preimage = Buffer.from('{"terrariums":[]}\n');
  fs.writeFileSync(value.registryFile, preimage);
  const participant = participantFor(preimage);
  let calls = 0;
  const lost = Object.assign(new Error('synthetic lost lock'), { code: 'RESTORE_BASELINE_LOCK_LOST' });
  expect(() => value.publication.publishRestoreSync(registryTarget, { participant, ...authority(),
    assertBeforeCommit: () => { if (++calls === 2) throw lost; }
  })).toThrow(lost);
  expect(fs.readFileSync(value.registryFile)).toEqual(preimage);
  const wal = fs.readFileSync(value.publication.journalFile);
  expect(() => value.publication.resumeRestoreSync(participant, authority())).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(fs.readFileSync(value.publication.journalFile)).toEqual(wal);
  value.publication.resumeRestoreSync(participant, { ...authority(), allowRegistryWrite: true });
  expect(fs.readFileSync(value.registryFile)).toEqual(targetBytes());
  expect(fs.existsSync(value.publication.journalFile)).toBe(false);
});

test('typed WAL rejects wrong authority, wrong participant and third state without mutation', () => {
  const value = setup();
  const participant = participantFor(null);
  expect(() => value.publication.publishRestoreSync(registryTarget, { participant, ...authority(), verifyAuthority: () => false }))
    .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(fs.existsSync(value.publication.journalFile)).toBe(false);
  expect(() => value.publication.publishRestoreSync(registryTarget, { participant, ...authority(),
    assertBeforeCommit: (() => { let count = 0; return () => { if (++count === 2) throw new Error('stop'); }; })()
  })).toThrow('stop');
  const wal = fs.readFileSync(value.publication.journalFile);
  expect(() => value.publication.resumeRestoreSync({ ...participant, planSha256: 'e'.repeat(64) }, { ...authority(), allowRegistryWrite: true }))
    .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  fs.writeFileSync(value.registryFile, 'synthetic third state');
  expect(() => value.publication.resumeRestoreSync(participant, { ...authority(), allowRegistryWrite: true }))
    .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(fs.readFileSync(value.registryFile, 'utf8')).toBe('synthetic third state');
  expect(fs.readFileSync(value.publication.journalFile)).toEqual(wal);
});

test('typed restore rejects equal hashes, malformed participants and unsafe synchronous results', () => {
  const value = setup();
  const participant = participantFor(null);
  for (const bad of [
    { ...participant, preimageSha256: participant.targetSha256 },
    { ...participant, extra: true }, { ...participant, lockToken: 'B'.repeat(48) },
    { ...participant, jobId: 'bad' }, { ...participant, archiveSha256: `${'a'.repeat(64)}\n` }
  ]) expect(() => value.publication.publishRestoreSync(registryTarget, { participant: bad, ...authority() }))
    .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(() => value.publication.publishRestoreSync(registryTarget, { participant, ...authority(), assertBeforeCommit: () => Promise.reject(new Error('synthetic')) }))
    .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  expect(fs.existsSync(value.publication.journalFile)).toBe(false);
});

test('typed journal accepts only exact shape, canonical base64 and matching target digest', () => {
  const value = setup();
  const participant = participantFor(null);
  const valid = { version: 2, registry: targetBytes().toString('base64'), restoreParticipant: participant };
  for (const invalid of [
    { ...valid, extra: true },
    { ...valid, registry: `${valid.registry}\n` },
    { ...valid, registry: Buffer.from('not json').toString('base64') },
    { ...valid, restoreParticipant: { ...participant, targetSha256: 'f'.repeat(64) } }
  ]) {
    fs.writeFileSync(value.publication.journalFile, JSON.stringify(invalid));
    expect(() => value.publication.readPendingRestorePublication()).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
    expect(() => value.publication.publishSync(registryTarget)).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  }
});

test('classifies valid journals without replay and preserves legacy observation', () => {
  const value = setup();
  expect(value.publication.readRegistryPublicationState()).toBeNull();
  const journal = JSON.stringify(validJournal(value.notesDir, value.registryFile));
  fs.writeFileSync(value.publication.journalFile, journal);
  expect(value.publication.readRegistryPublicationState()).toEqual({ kind: 'generic' });
  expect(value.publication.readPendingRestorePublication()).toBeNull();
  expect(fs.readFileSync(value.publication.journalFile, 'utf8')).toBe(journal);
  expect(fs.existsSync(value.registryFile)).toBe(false);
  const participant = participantFor(null);
  fs.writeFileSync(value.publication.journalFile, JSON.stringify({
    version: 2, registry: targetBytes().toString('base64'), restoreParticipant: participant
  }));
  expect(value.publication.readRegistryPublicationState()).toEqual({ kind: 'restore', participant });
  fs.writeFileSync(value.publication.journalFile, 'invalid');
  expect(() => value.publication.readRegistryPublicationState()).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
});

test.each(['initial', 'preimage', 'target'])('fresh lease prevents receipt after registry sync on %s path', kind => {
  const value = setup();
  const participant = participantFor(null);
  const lost = Object.assign(new Error('lease lost'), { code: 'RESTORE_BASELINE_LOCK_LOST' });
  let expired = false;
  let syncs = 0;
  const publication = createRegistryPublication({
    fs, path, registryFile: value.registryFile, notesDir: value.notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, durableWrite: value.durableWrite,
    directorySync: () => { if (++syncs === (kind === 'initial' ? 2 : 1)) expired = true; }
  });
  if (kind !== 'initial') {
    fs.writeFileSync(publication.journalFile, JSON.stringify({
      version: 2, registry: targetBytes().toString('base64'), restoreParticipant: participant
    }));
    if (kind === 'target') fs.writeFileSync(value.registryFile, targetBytes());
  }
  const sealReceipt = jest.fn();
  const options = { ...authority(), participant, sealReceipt, allowRegistryWrite: true,
    assertBeforeCommit: () => { if (expired) throw lost; } };
  expect(() => kind === 'initial' ? publication.publishRestoreSync(registryTarget, options) :
    publication.resumeRestoreSync(participant, options)).toThrow(lost);
  expect(sealReceipt).not.toHaveBeenCalled();
  expect(fs.readFileSync(value.registryFile)).toEqual(targetBytes());
  expect(fs.existsSync(publication.journalFile)).toBe(true);
});

test.each(['initial', 'preimage', 'target'])('fresh authority prevents unlink after sealing on %s path', kind => {
  const value = setup();
  const participant = participantFor(null);
  if (kind !== 'initial') {
    fs.writeFileSync(value.publication.journalFile, JSON.stringify({
      version: 2, registry: targetBytes().toString('base64'), restoreParticipant: participant
    }));
    if (kind === 'target') fs.writeFileSync(value.registryFile, targetBytes());
  }
  let sealed = false;
  const lost = new Error('authority lost after seal');
  const options = { ...authority(), participant, allowRegistryWrite: true,
    verifyAuthority: () => { if (sealed) throw lost; return true; },
    sealReceipt: () => { sealed = true; } };
  expect(() => kind === 'initial' ? value.publication.publishRestoreSync(registryTarget, options) :
    value.publication.resumeRestoreSync(participant, options)).toThrow(lost);
  expect(sealed).toBe(true);
  expect(fs.readFileSync(value.registryFile)).toEqual(targetBytes());
  expect(fs.existsSync(value.publication.journalFile)).toBe(true);
});

test('receipt-only verification settles uncertain unlink durability without writes', () => {
  const value = setup();
  const participant = participantFor(null);
  let syncs = 0;
  let sealed = false;
  const publication = createRegistryPublication({
    fs, path, registryFile: value.registryFile, notesDir: value.notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, durableWrite: value.durableWrite,
    directorySync: () => { if (++syncs === 3) throw new Error('unlink sync failed'); }
  });
  expect(() => publication.publishRestoreSync(registryTarget, { ...authority(), participant,
    sealReceipt: () => { sealed = true; } })).toThrow('unlink sync failed');
  expect(sealed).toBe(true);
  expect(fs.existsSync(publication.journalFile)).toBe(false);
  const write = jest.spyOn(fs, 'writeFileSync');
  const remove = jest.spyOn(fs, 'rmSync');
  expect(() => publication.verifyCompletedRestoreSync(participant, authority())).not.toThrow();
  expect(syncs).toBe(4);
  expect(write).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  write.mockRestore(); remove.mockRestore();
});

test('receipt-only verification refuses journals, unsafe targets, stale leases and post-sync changes', () => {
  const value = setup();
  const participant = participantFor(null);
  fs.writeFileSync(value.registryFile, targetBytes());
  fs.writeFileSync(value.publication.journalFile, JSON.stringify(validJournal(value.notesDir, value.registryFile)));
  expect(() => value.publication.verifyCompletedRestoreSync(participant, authority())).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  fs.rmSync(value.publication.journalFile);
  expect(() => value.publication.verifyCompletedRestoreSync(participant, { ...authority(), verifyAuthority: () => false }))
    .toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
  fs.rmSync(value.registryFile);
  const actual = path.join(value.root, 'actual');
  fs.writeFileSync(actual, targetBytes());
  fs.symlinkSync(actual, value.registryFile);
  expect(() => value.publication.verifyCompletedRestoreSync(participant, authority())).toThrow();
  fs.rmSync(value.registryFile);
  fs.writeFileSync(value.registryFile, targetBytes());
  const publication = createRegistryPublication({
    fs, path, registryFile: value.registryFile, notesDir: value.notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, durableWrite: value.durableWrite,
    directorySync: () => { fs.writeFileSync(value.publication.journalFile, '{}'); }
  });
  expect(() => publication.verifyCompletedRestoreSync(participant, authority())).toThrow(expect.objectContaining({ code: 'REGISTRY_PUBLICATION_PENDING' }));
});
