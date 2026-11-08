'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { createFixtureKeyAdapter, getKeyAdapterFailure } = require('../lib/backup-key-material');
const { fixtureFs, makeMaterialFixture, uuid } = require('./helpers/backup-key-material-fixtures');

const fixtures = [];
function makeFixture(options) {
  const fixture = makeMaterialFixture(options);
  fixtures.push(fixture);
  return fixture;
}
afterEach(() => {
  jest.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) fixture.close();
});

function fixedErrorCode(promise, code) { return expect(promise).rejects.toHaveProperty('code', code); }

test('creates a protected generated key with the exact C06-compatible passphrase bytes and frozen public identity', async () => {
  const authorityCalls = [];
  const context = { token: 'borrowed fixture context' };
  const fixture = makeFixture({ assertAuthority(operationContext, action, binding) {
    authorityCalls.push({ sameContext: operationContext === context, action, binding });
    return true;
  } });
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(101) }, context);
  const keyPath = `${fixture.protectedRoot}/${uuid(101)}.key`;
  const stat = fs.lstatSync(keyPath);
  expect(Object.keys(identity)).toEqual(['modelId', 'purpose', 'keyId', 'fingerprint']);
  expect(identity).toEqual({ modelId: fixture.options.modelId, purpose: 'portable-backup',
    keyId: uuid(101), fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(Object.isFrozen(identity)).toBe(true);
  expect(stat.isFile()).toBe(true);
  expect(stat.uid).toBe(process.getuid());
  expect(stat.mode & 0o7777).toBe(0o600);
  expect(stat.nlink).toBe(1);
  expect(JSON.stringify(identity)).not.toContain('material');
  expect(authorityCalls.map(call => call.action)).toEqual(['C07B_CREATE_KEY']);
  expect(authorityCalls[0].sameContext).toBe(true);
  expect(authorityCalls[0].binding).toEqual({ modelId: fixture.options.modelId,
    purpose: 'portable-backup', keyId: uuid(101) });
  expect(Object.isFrozen(authorityCalls[0].binding)).toBe(true);

  let retainedView;
  let verified = false;
  const borrowed = await fixture.adapter.withKeyMaterial(identity, context, async material => {
    retainedView = material;
    const spelling = material.toString('utf8');
    verified = material.length === 43 && /^[A-Za-z0-9_-]{43}$/.test(spelling) &&
      crypto.createHash('sha256').update(material).digest('hex') === identity.fingerprint;
    return { ignored: 'consumer result' };
  });
  expect(borrowed).toBeUndefined();
  expect(verified).toBe(true);
  expect(Uint8Array.prototype.every.call(retainedView, byte => byte === 0)).toBe(true);
  expect(authorityCalls.map(call => call.action)).toEqual(['C07B_CREATE_KEY', 'C07B_BORROW_KEY']);
  expect(authorityCalls[1].sameContext).toBe(true);
  expect(authorityCalls[1].binding).toEqual(identity);
  expect(Object.isFrozen(authorityCalls[1].binding)).toBe(true);
});

test('configuration rejects a same-sized record that substitutes an unknown field before filesystem access', () => {
  const fixture = makeFixture();
  const { modelId, ...knownFields } = fixture.options;
  let error;
  try { createFixtureKeyAdapter({ ...knownFields, unexpected: modelId }); }
  catch (value) { error = value; }
  expect(error.code).toBe('C07B_INVALID_INPUT');
  expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
});

test('configuration rejects nested recovery and data roots before touching the filesystem', () => {
  const fixture = makeFixture();
  const port = fixtureFs();
  let ioCalls = 0;
  for (const method of ['openSync', 'fstatSync', 'lstatSync', 'realpathSync', 'mkdirSync']) {
    port[method] = () => { ioCalls++; throw new Error('invalid prospective roots must not touch I/O'); };
  }
  const invalidOptions = [
    { ...fixture.options, recoveryRoot: path.join(fixture.notesDir, 'nested-recovery'), fsImpl: port },
    { ...fixture.options, dataRoots: [fixture.notesDir, path.join(fixture.protectedRoot, 'nested-source')], fsImpl: port }
  ];
  for (const options of invalidOptions) {
    let error;
    try { createFixtureKeyAdapter(options); }
    catch (value) { error = value; }
    expect(error.code).toBe('C07B_INVALID_INPUT');
  }
  expect(ioCalls).toBe(0);
  expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
  expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
});

test('generated key commands reject a malformed key ID before authority or filesystem access', async () => {
  let authorityCalls = 0;
  const fixture = makeFixture({ assertAuthority() { authorityCalls++; return true; } });
  const error = await fixture.adapter.createGeneratedKey({ keyId: 'not-a-uuid' }).catch(value => value);
  expect(error.code).toBe('C07B_INVALID_INPUT');
  expect(authorityCalls).toBe(0);
  expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
});

test('an existing key ID conflicts before the secure random source can generate a replacement', async () => {
  const fixture = makeFixture();
  await fixture.adapter.createGeneratedKey({ keyId: uuid(102) });
  const randomSpy = jest.spyOn(crypto, 'randomBytes').mockImplementation(() => {
    throw new Error('random source must not be reached for a collision');
  });
  await fixedErrorCode(fixture.adapter.createGeneratedKey({ keyId: uuid(102) }), 'C07B_CONFLICT');
  expect(randomSpy).not.toHaveBeenCalled();
  const stat = fs.lstatSync(`${fixture.protectedRoot}/${uuid(102)}.key`);
  expect(stat.isFile()).toBe(true);
  expect(stat.nlink).toBe(1);
});

test('secure RNG failure is fixed and occurs after authority without leaving key files', async () => {
  let calls = 0;
  const fixture = makeFixture({ assertAuthority() { calls++; return true; } });
  const randomSpy = jest.spyOn(crypto, 'randomBytes').mockImplementation(() => {
    throw new Error('secret RNG detail');
  });
  const error = await fixture.adapter.createGeneratedKey({ keyId: uuid(125) }).catch(value => value);
  expect(error.code).toBe('C07B_IO_FAILED');
  expect(error.message).toBe('C07B_IO_FAILED');
  expect(error.cause).toBeUndefined();
  expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: true });
  expect(calls).toBe(1);
  expect(randomSpy).toHaveBeenCalledTimes(1);
  expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
});

test('unexpected internal hashing faults are fixed and leave no metadata file or raw error', async () => {
  const fixture = makeFixture();
  jest.spyOn(crypto, 'createHash').mockImplementation(() => { throw new Error('private digest implementation'); });
  const error = await fixture.adapter.createGeneratedKey({ keyId: uuid(128) }).catch(value => value);
  expect(error.code).toBe('C07B_IO_FAILED');
  expect(error.message).toBe('C07B_IO_FAILED');
  expect(error.cause).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain('private digest');
  expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
});

test('consumer failures are projected without caller codes and owned material is wiped after settlement', async () => {
  const fixture = makeFixture();
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(103) });
  const retained = [];
  const consumerFailure = new Error('secret consumer path and material');
  consumerFailure.code = 'C07B_UNSAFE_PATH';
  const error = await fixture.adapter.withKeyMaterial(identity, undefined, material => {
    retained.push(material);
    throw consumerFailure;
  }).catch(value => value);
  expect(error.code).toBe('C07B_CONSUMER_FAILED');
  expect(error.message).toBe('C07B_CONSUMER_FAILED');
  expect(error.cause).toBeUndefined();
  expect(JSON.stringify(error)).not.toContain('secret consumer');
  expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: true });
  expect(Uint8Array.prototype.every.call(retained[0], byte => byte === 0)).toBe(true);
});

test('root close uncertainty prevents material handout and wipes the decoded result before rejection', async () => {
  const port = Object.create(fs);
  const open = fs.openSync, close = fs.closeSync;
  const tracked = new Set();
  let recoveryRoot;
  let failRecoveryClose = false;
  port.openSync = (pathname, ...args) => {
    const fd = open(pathname, ...args);
    tracked.add(fd);
    return fd;
  };
  port.closeSync = fd => {
    const actual = fs.realpathSync(`/proc/self/fd/${fd}`);
    tracked.delete(fd);
    close(fd);
    if (failRecoveryClose && actual === recoveryRoot) {
      failRecoveryClose = false;
      throw Object.assign(new Error('real close with unreported outcome'), { code: 'EIO' });
    }
  };
  const fixture = makeFixture({ fsImpl: port });
  recoveryRoot = fixture.recoveryRoot;
  let capturedPassphrase;
  const actualCodec = require('../lib/backup-recovery-artifact');
  jest.doMock('../lib/backup-recovery-artifact', () => ({
    ...actualCodec,
    decodeProtectedCandidate(...args) {
      const handle = actualCodec.decodeProtectedCandidate(...args);
      capturedPassphrase = handle.material;
      return handle;
    }
  }));
  try {
    let isolatedModule;
    jest.isolateModules(() => { isolatedModule = require('../lib/backup-key-material'); });
    jest.dontMock('../lib/backup-recovery-artifact');
    const adapter = isolatedModule.createFixtureKeyAdapter({ ...fixture.options, fsImpl: port });
    const identity = await adapter.createGeneratedKey({ keyId: uuid(127) });
    failRecoveryClose = true;
    let consumerCalls = 0;
    const error = await adapter.withKeyMaterial(identity, null, () => { consumerCalls++; })
      .catch(value => value);
    expect(error.code).toBe('C07B_UNSETTLED');
    expect(isolatedModule.getKeyAdapterFailure(error)).toMatchObject({
      published: false, quiescent: false, cleanupComplete: true
    });
    expect(consumerCalls).toBe(0);
    expect(Uint8Array.prototype.every.call(capturedPassphrase, byte => byte === 0)).toBe(true);
    expect(tracked.size).toBe(0);
  } finally {
    jest.dontMock('../lib/backup-recovery-artifact');
  }
});

test('one awaited material lease excludes concurrent operations and ignores the consumer return value', async () => {
  const fixture = makeFixture();
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(104) });
  let signalStarted;
  let releaseConsumer;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const gate = new Promise(resolve => { releaseConsumer = resolve; });
  let materialView;
  const first = fixture.adapter.withKeyMaterial(identity, null, async material => {
    materialView = material;
    signalStarted();
    await gate;
    return 'ignored value';
  });
  await started;
  await fixedErrorCode(fixture.adapter.createGeneratedKey({ keyId: uuid(105) }), 'C07B_BUSY');
  releaseConsumer();
  await expect(first).resolves.toBeUndefined();
  expect(Uint8Array.prototype.every.call(materialView, byte => byte === 0)).toBe(true);
});

test('authority is synchronous, exact-true, and does not leak thrown errors or inspect returned thenables', async () => {
  const returnCases = [() => false, () => 1, () => Promise.resolve(true), () => null];
  for (const assertAuthority of returnCases) {
    const fixture = makeFixture({ assertAuthority });
    await fixedErrorCode(fixture.adapter.createGeneratedKey({ keyId: uuid(106) }), 'C07B_AUTHORITY_REQUIRED');
    expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
    fixture.close();
    fixtures.splice(fixtures.indexOf(fixture), 1);
  }
  let thenReads = 0;
  const thenable = {};
  Object.defineProperty(thenable, 'then', { get() { thenReads++; throw new Error('secret then getter'); } });
  const getterFixture = makeFixture({ assertAuthority: () => thenable });
  const denied = await getterFixture.adapter.createGeneratedKey({ keyId: uuid(107) }).catch(error => error);
  expect(denied.code).toBe('C07B_AUTHORITY_REQUIRED');
  expect(denied.message).toBe('C07B_AUTHORITY_REQUIRED');
  expect(thenReads).toBe(0);
  const thrownFixture = makeFixture({ assertAuthority() { throw new Error('secret authority path'); } });
  const thrown = await thrownFixture.adapter.createGeneratedKey({ keyId: uuid(108) }).catch(error => error);
  expect(thrown.code).toBe('C07B_AUTHORITY_REQUIRED');
  expect(thrown.cause).toBeUndefined();
  expect(JSON.stringify(thrown)).not.toContain('secret authority');
});

test('well-formed wrong identities fail after authority but before material reads; missing identity never falls back', async () => {
  const seen = [];
  const fixture = makeFixture({ assertAuthority(_context, action, binding) {
    seen.push({ action, binding });
    return true;
  } });
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(109) });
  const wrongModel = { ...identity, modelId: uuid(2) };
  await fixedErrorCode(fixture.adapter.withKeyMaterial(wrongModel, undefined, () => {}), 'C07B_BINDING_MISMATCH');
  await fixedErrorCode(fixture.adapter.withKeyMaterial({ ...identity, keyId: uuid(110) }, undefined, () => {}),
    'C07B_KEY_UNAVAILABLE');
  expect(seen.map(call => call.action)).toEqual(['C07B_CREATE_KEY', 'C07B_BORROW_KEY', 'C07B_BORROW_KEY']);
});

test('all public method structures are exact, and wrong-but-well-formed formats refuse without material handout', async () => {
  const fixture = makeFixture();
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(114) });
  const extras = { ...identity, extra: true };
  await fixedErrorCode(fixture.adapter.withKeyMaterial(extras, null, () => {}), 'C07B_INVALID_INPUT');
  await fixedErrorCode(fixture.adapter.withKeyMaterial(identity, null, {}), 'C07B_INVALID_INPUT');
  await fixedErrorCode(fixture.adapter.describeRecovery({ ...identity, keyGeneration: 1,
    exportId: uuid(220), exportGeneration: 1, descriptorVersion: 0 }), 'C07B_INVALID_INPUT');
  await fixedErrorCode(fixture.adapter.describeRecovery({ ...identity, purpose: 'restic', keyGeneration: 1,
    exportId: uuid(220), exportGeneration: 1, descriptorVersion: 1 }), 'C07B_BINDING_MISMATCH');
  await fixedErrorCode(fixture.adapter.describeRecovery({ ...identity, keyGeneration: 1,
    exportId: uuid(220), exportGeneration: 1, descriptorVersion: 2 }), 'C07B_BINDING_MISMATCH');
  const binding = await fixture.adapter.describeRecovery({ ...identity, keyGeneration: 1,
    exportId: uuid(220), exportGeneration: 1, descriptorVersion: 1 });
  await fixedErrorCode(fixture.adapter.publishRecovery({ ...binding, descriptorVersion: 2 }), 'C07B_BINDING_MISMATCH');
  let handedOut = false;
  await fixedErrorCode(fixture.adapter.withRecoveryMaterial({ exportId: uuid(221), expectedBinding: binding }, null,
    () => { handedOut = true; }), 'C07B_BINDING_MISMATCH');
  await fixedErrorCode(fixture.adapter.withRecoveryMaterial({ exportId: binding.exportId, expectedBinding: binding,
    extra: 'private' }, null, () => { handedOut = true; }), 'C07B_INVALID_INPUT');
  expect(handedOut).toBe(false);
  expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
});

test('missing protected material and malformed byte reads fail fixed and do not leave a lease active', async () => {
  let zeroReads = false;
  const port = Object.create(fs);
  port.readSync = (...args) => zeroReads ? 0 : fs.readSync(...args);
  const fixture = makeFixture({ fsImpl: port });
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(115) });
  fs.unlinkSync(`${fixture.protectedRoot}/${identity.keyId}.key`);
  await fixedErrorCode(fixture.adapter.withKeyMaterial(identity, null, () => {}), 'C07B_KEY_UNAVAILABLE');
  const secondIdentity = await fixture.adapter.createGeneratedKey({ keyId: uuid(116) });
  zeroReads = true;
  const failedRead = await fixture.adapter.withKeyMaterial(secondIdentity, null, () => {})
    .catch(value => value);
  expect(failedRead.code).toBe('C07B_IO_FAILED');
  expect(getKeyAdapterFailure(failedRead)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: true });
  zeroReads = false;
  let handouts = 0;
  await fixture.adapter.withKeyMaterial(secondIdentity, null, () => { handouts++; });
  expect(handouts).toBe(1);
});

test('private roots and files fail closed on replacement, insecure modes, symlinks, and hardlinks', async () => {
  const fixture = makeFixture();
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(111) });
  const keyPath = `${fixture.protectedRoot}/${uuid(111)}.key`;
  fs.chmodSync(keyPath, 0o644);
  await fixedErrorCode(fixture.adapter.withKeyMaterial(identity, null, () => {}), 'C07B_UNSAFE_PATH');
  expect(fs.statSync(keyPath).mode & 0o7777).toBe(0o644);
  fs.chmodSync(keyPath, 0o600);
  const hardlink = `${fixture.protectedRoot}/foreign-hardlink`;
  fs.linkSync(keyPath, hardlink);
  await fixedErrorCode(fixture.adapter.withKeyMaterial(identity, null, () => {}), 'C07B_UNSAFE_PATH');
  expect(fs.lstatSync(keyPath).nlink).toBe(2);
  fs.unlinkSync(hardlink);

  const second = makeFixture();
  await second.adapter.createGeneratedKey({ keyId: uuid(112) });
  const oldRoot = `${second.protectedRoot}-old`;
  fs.renameSync(second.protectedRoot, oldRoot);
  fs.mkdirSync(second.protectedRoot, { mode: 0o700 });
  fs.chmodSync(second.protectedRoot, 0o700);
  await fixedErrorCode(second.adapter.createGeneratedKey({ keyId: uuid(112) }), 'C07B_UNSAFE_PATH');
});

test('precreated roots must be private, nonsymlinked, and physically disjoint from source roots', async () => {
  const insecure = makeFixture();
  fs.chmodSync(insecure.protectedRoot, 0o755);
  await fixedErrorCode(insecure.adapter.createGeneratedKey({ keyId: uuid(117) }), 'C07B_UNSAFE_PATH');
  fs.chmodSync(insecure.protectedRoot, 0o700);

  const symlinked = makeFixture();
  const alternate = `${symlinked.root}/alternate-protected`;
  fs.mkdirSync(alternate, { mode: 0o700 });
  fs.chmodSync(alternate, 0o700);
  fs.rmdirSync(symlinked.protectedRoot);
  fs.symlinkSync(alternate, symlinked.protectedRoot);
  await fixedErrorCode(symlinked.adapter.createGeneratedKey({ keyId: uuid(118) }), 'C07B_UNSAFE_PATH');
  expect(fs.readdirSync(alternate)).toEqual([]);

  const sourceAlias = path.join(symlinked.root, 'extra-source');
  const port = Object.create(fs);
  const realpath = fs.realpathSync, fstat = fs.fstatSync;
  let notesPath;
  let recoveryPath;
  port.fstatSync = fd => {
    const stat = fstat(fd);
    if (realpath(`/proc/self/fd/${fd}`) === recoveryPath) stat.ino = fs.statSync(notesPath).ino;
    return stat;
  };
  const aliasFixture = makeFixture({ fsImpl: port, extraDataRoots: [sourceAlias] });
  notesPath = aliasFixture.notesDir;
  recoveryPath = aliasFixture.recoveryRoot;
  await fixedErrorCode(aliasFixture.adapter.createGeneratedKey({ keyId: uuid(119) }), 'C07B_UNSAFE_PATH');
  expect(fs.readdirSync(aliasFixture.protectedRoot)).toEqual([]);

  const protectedPort = Object.create(fs);
  let protectedSource;
  let protectedRoot;
  protectedPort.fstatSync = fd => {
    const stat = fs.fstatSync(fd);
    if (fs.realpathSync(`/proc/self/fd/${fd}`) === protectedSource) {
      stat.ino = fs.statSync(protectedRoot).ino;
      stat.dev = fs.statSync(protectedRoot).dev;
    }
    return stat;
  };
  const protectedAlias = makeFixture({ fsImpl: protectedPort, extraDataRootNames: ['extra-source'] });
  protectedSource = path.join(protectedAlias.root, 'extra-source');
  protectedRoot = protectedAlias.protectedRoot;
  await fixedErrorCode(protectedAlias.adapter.createGeneratedKey({ keyId: uuid(126) }), 'C07B_UNSAFE_PATH');
  expect(fs.readdirSync(protectedAlias.protectedRoot)).toEqual([]);
});

test.each(['protected root', 'auth ancestor'])('recovery alias of the %s refuses before RNG, material read, or temp creation', async targetKind => {
  const fixture = makeFixture();
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(131) });
  const aliasPort = Object.create(fs);
  const realpath = fs.realpathSync;
  let protectedFileOpens = 0;
  aliasPort.openSync = (pathname, ...args) => {
    if (pathname.endsWith(`${identity.keyId}.key`)) protectedFileOpens++;
    return fs.openSync(pathname, ...args);
  };
  aliasPort.fstatSync = fd => {
    const stat = fs.fstatSync(fd);
    if (realpath(`/proc/self/fd/${fd}`) === fixture.recoveryRoot) {
      const aliasPath = targetKind === 'protected root' ? fixture.protectedRoot : fixture.authDir;
      const target = fs.statSync(aliasPath);
      stat.dev = target.dev;
      stat.ino = target.ino;
    }
    return stat;
  };
  const aliasAdapter = createFixtureKeyAdapter({ ...fixture.options, fsImpl: aliasPort });
  const randomSpy = jest.spyOn(crypto, 'randomBytes');
  await fixedErrorCode(aliasAdapter.createGeneratedKey({ keyId: uuid(132) }), 'C07B_UNSAFE_PATH');
  expect(randomSpy).not.toHaveBeenCalled();
  expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
  const descriptionError = await aliasAdapter.describeRecovery({ modelId: identity.modelId,
    purpose: identity.purpose, keyId: identity.keyId, fingerprint: identity.fingerprint,
    keyGeneration: 1, exportId: uuid(133), exportGeneration: 1, descriptorVersion: 1 })
    .catch(value => value);
  expect(descriptionError.code).toBe('C07B_UNSAFE_PATH');
  expect(protectedFileOpens).toBe(0);
  expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
});

test('additional explicit source roots are copied and accepted when actually disjoint', async () => {
  const fixture = makeFixture({ extraDataRootNames: ['additional-source'] });
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(120) });
  expect(identity.keyId).toBe(uuid(120));
});

test.each([
  ['current owner private', process.getuid(), 0o700, true],
  ['root-owned public read', 0, 0o755, true],
  ['root-owned sticky shared', 0, 0o1777, true],
  ['current owner nonsticky group writable', process.getuid(), 0o770, false],
  ['current owner nonsticky world writable', process.getuid(), 0o777, false],
  ['foreign owner private', process.getuid() + 1, 0o700, false],
  ['foreign owner sticky', process.getuid() + 1, 0o1777, false]
])('directory ancestry admits %s according to owner/mode/sticky policy', async (_label, uid, permissions, allowed) => {
  const port = Object.create(fs);
  let notesPath;
  const realpath = fs.realpathSync, fstat = fs.fstatSync, lstat = fs.lstatSync;
  const alter = stat => {
    stat.uid = uid;
    stat.mode = (stat.mode & ~0o7777) | permissions;
    return stat;
  };
  port.fstatSync = fd => {
    const stat = fstat(fd);
    return realpath(`/proc/self/fd/${fd}`) === notesPath ? alter(stat) : stat;
  };
  port.lstatSync = pathname => {
    const stat = lstat(pathname);
    return pathname === notesPath ? alter(stat) : stat;
  };
  const fixture = makeFixture({ fsImpl: port });
  notesPath = fixture.notesDir;
  if (allowed) {
    const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(127) });
    expect(identity.keyId).toBe(uuid(127));
  } else {
    await fixedErrorCode(fixture.adapter.createGeneratedKey({ keyId: uuid(127) }), 'C07B_UNSAFE_PATH');
    expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
  }
});

test('factory validation is eager, exact, copied, and rejects hostile configuration without invoking getters', async () => {
  const fixture = makeFixture();
  const roots = [...fixture.dataRoots];
  const adapter = createFixtureKeyAdapter({ ...fixture.options, dataRoots: roots });
  roots.push('/outside/late-change');
  const identity = await adapter.createGeneratedKey({ keyId: uuid(113) });
  expect(identity.keyId).toBe(uuid(113));

  let getterCalls = 0;
  const accessor = { ...fixture.options };
  Object.defineProperty(accessor, 'notesDir', { enumerable: true, get() { getterCalls++; throw new Error('secret path'); } });
  expect(() => createFixtureKeyAdapter(accessor)).toThrow(expect.objectContaining({
    code: 'C07B_INVALID_INPUT', message: 'C07B_INVALID_INPUT'
  }));
  const revokedArray = Proxy.revocable([], {});
  revokedArray.revoke();
  expect(() => createFixtureKeyAdapter({ ...fixture.options, dataRoots: revokedArray.proxy }))
    .toThrow(expect.objectContaining({ code: 'C07B_INVALID_INPUT', message: 'C07B_INVALID_INPUT' }));
  const invalidConfigurations = [
    {}, { ...fixture.options, modelId: 7 }, { ...fixture.options, notesDir: 'relative/path' },
    { ...fixture.options, dataRoots: {} },
    { ...fixture.options, protectedRoot: fixture.notesDir },
    { ...fixture.options, recoveryRoot: fixture.notesDir },
    { ...fixture.options, dataRoots: [] }, { ...fixture.options, dataRoots: [fixture.notesDir, fixture.notesDir] },
    { ...fixture.options, dataRoots: [fixture.root] },
    { ...fixture.options, dataRoots: [fixture.protectedRoot, fixture.notesDir] },
    { ...fixture.options, dataRoots: new Array(65).fill(fixture.notesDir) },
    { ...fixture.options, assertAuthority: true }, { ...fixture.options, fsImpl: null },
    { ...fixture.options, fsImpl: new Proxy({}, {}) }
  ];
  for (const invalid of invalidConfigurations) expect(() => createFixtureKeyAdapter(invalid)).toThrow(
    expect.objectContaining({ code: 'C07B_INVALID_INPUT', message: 'C07B_INVALID_INPUT' }));
  const extendedRoots = [...fixture.dataRoots];
  extendedRoots.extra = fixture.notesDir;
  expect(() => createFixtureKeyAdapter({ ...fixture.options, dataRoots: extendedRoots })).toThrow(
    expect.objectContaining({ code: 'C07B_INVALID_INPUT', message: 'C07B_INVALID_INPUT' }));
  const sparseRoots = [];
  sparseRoots.length = 1;
  expect(() => createFixtureKeyAdapter({ ...fixture.options, dataRoots: sparseRoots })).toThrow(
    expect.objectContaining({ code: 'C07B_INVALID_INPUT', message: 'C07B_INVALID_INPUT' }));
  const sparseRootsWithExtra = [];
  sparseRootsWithExtra.length = 1;
  sparseRootsWithExtra.extra = true;
  expect(() => createFixtureKeyAdapter({ ...fixture.options, dataRoots: sparseRootsWithExtra })).toThrow(
    expect.objectContaining({ code: 'C07B_INVALID_INPUT', message: 'C07B_INVALID_INPUT' }));
  expect(() => createFixtureKeyAdapter({ ...fixture.options, dataRoots: [null] })).toThrow(
    expect.objectContaining({ code: 'C07B_INVALID_INPUT', message: 'C07B_INVALID_INPUT' }));
  const inheritedRoots = [...fixture.dataRoots];
  Object.setPrototypeOf(inheritedRoots, Object.create(Array.prototype));
  expect(() => createFixtureKeyAdapter({ ...fixture.options, dataRoots: inheritedRoots })).toThrow(
    expect.objectContaining({ code: 'C07B_INVALID_INPUT', message: 'C07B_INVALID_INPUT' }));
  const symbolOption = { ...fixture.options, [Symbol('private')]: true };
  expect(() => createFixtureKeyAdapter(symbolOption)).toThrow(
    expect.objectContaining({ code: 'C07B_INVALID_INPUT', message: 'C07B_INVALID_INPUT' }));
  expect(() => createFixtureKeyAdapter(Object.create({ ...fixture.options }))).toThrow(
    expect.objectContaining({ code: 'C07B_INVALID_INPUT', message: 'C07B_INVALID_INPUT' }));
  let proxyTraps = 0;
  const optionsProxy = new Proxy(fixture.options, {
    ownKeys() { proxyTraps++; throw new Error('hostile options'); },
    getPrototypeOf() { proxyTraps++; throw new Error('hostile prototype'); }
  });
  expect(() => createFixtureKeyAdapter(optionsProxy)).toThrow(
    expect.objectContaining({ code: 'C07B_INVALID_INPUT', message: 'C07B_INVALID_INPUT' }));
  expect(proxyTraps).toBe(0);
  expect(getterCalls).toBe(0);
  expect(getKeyAdapterFailure(new Error('forged'))).toBeUndefined();
  expect(getKeyAdapterFailure({ code: 'C07B_IO_FAILED', cleanup: { cleanupComplete: false } })).toBeUndefined();
});

test('adapter import and factory construction do not access filesystem, RNG, clock, or network', () => {
  const fixture = makeFixture();
  const calls = [];
  const targets = [[fs, 'openSync'], [fs, 'statSync'], [fs, 'mkdirSync'],
    [crypto, 'randomBytes'], [Date, 'now']];
  const spies = targets.map(([target, key]) => jest.spyOn(target, key).mockImplementation(() => {
    calls.push(key);
    throw new Error('unexpected environmental access');
  }));
  try {
    const freshPath = require.resolve('../lib/backup-key-material');
    const prior = require.cache[freshPath];
    delete require.cache[freshPath];
    const fresh = require(freshPath);
    const adapter = fresh.createFixtureKeyAdapter(fixture.options);
    expect(Object.keys(adapter)).toEqual(['createGeneratedKey', 'withKeyMaterial', 'describeRecovery',
      'publishRecovery', 'withRecoveryMaterial']);
    expect(Object.isFrozen(adapter)).toBe(true);
    expect(calls).toEqual([]);
    require.cache[freshPath] = prior;
  } finally { for (const spy of spies) spy.mockRestore(); }
});
