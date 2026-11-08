'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { createKeyLifecycleModel } = require('../lib/backup-key-lifecycle-model');
const {
  uuid, digest, createFixture, register, beginExport, currentBinding, publish, acknowledge
} = require('./helpers/backup-key-lifecycle-model-fixtures');

function badCommand() { return { type: 'REGISTER_CANDIDATE', expectedRevision: 0,
  keyId: uuid(101), fingerprint: digest(101) }; }

function expectInvalid(model, state, command) {
  const result = model.transition(state, command);
  expect(result).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  expect(Object.keys(result).sort()).toEqual(['code', 'ok']);
  return result;
}

function baseSnapshot(model, state) { return model.projectPublic(state).snapshot; }

test('accessors are rejected without invocation and hostile proxy traps are never inspected', () => {
  const fixture = createFixture();
  let getterCalls = 0;
  const initialOptions = {};
  Object.defineProperty(initialOptions, 'modelId', { enumerable: true, get() { getterCalls++; throw new Error('secret'); } });
  expect(fixture.model.initialState(initialOptions)).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });

  const command = badCommand();
  Object.defineProperty(command, 'toJSON', { enumerable: true, get() { getterCalls++; throw new Error('secret json'); } });
  expectInvalid(fixture.model, fixture.state, command);

  const snapshot = { ...baseSnapshot(fixture.model, fixture.state) };
  Object.defineProperty(snapshot, 'privateExtra', { enumerable: false, get() { getterCalls++; throw new Error('secret snapshot'); } });
  expect(fixture.model.restoreSnapshot(snapshot, { expectedModelId: fixture.modelId, expectedRevision: 0 }))
    .toEqual({ ok: false, code: 'C07_INVALID_INPUT' });

  let traps = 0;
  const hostile = new Proxy({}, {
    getPrototypeOf() { traps++; throw new Error('proxy prototype'); },
    ownKeys() { traps++; throw new Error('proxy keys'); },
    getOwnPropertyDescriptor() { traps++; throw new Error('proxy descriptor'); },
    get() { traps++; throw new Error('proxy get'); }
  });
  const revokedPair = Proxy.revocable({}, {});
  revokedPair.revoke();
  expectInvalid(fixture.model, fixture.state, hostile);
  expectInvalid(fixture.model, fixture.state, revokedPair.proxy);
  expect(fixture.model.initialState(hostile)).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  expect(fixture.model.restoreSnapshot(hostile, { expectedModelId: fixture.modelId, expectedRevision: 0 }))
    .toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  expect(traps).toBe(0);
  expect(getterCalls).toBe(0);
});

test('own data admission rejects symbols, inherited fields, non-enumerables, unexpected fields, and non-plain objects', () => {
  const fixture = createFixture();
  const symbol = Symbol('secret-field');
  const withSymbol = badCommand();
  withSymbol[symbol] = 'private';
  expectInvalid(fixture.model, fixture.state, withSymbol);
  const withHidden = badCommand();
  Object.defineProperty(withHidden, 'hidden', { value: 'private', enumerable: false });
  expectInvalid(fixture.model, fixture.state, withHidden);
  expectInvalid(fixture.model, fixture.state, { ...badCommand(), extra: 'private' });
  expectInvalid(fixture.model, fixture.state, { type: 'REGISTER_CANDIDATE', expectedRevision: 0,
    keyId: uuid(101), unexpected: 'private' });
  const inherited = Object.create({ expectedRevision: 0 });
  inherited.type = 'REGISTER_CANDIDATE';
  inherited.keyId = uuid(101);
  inherited.fingerprint = digest(101);
  expectInvalid(fixture.model, fixture.state, inherited);
  const dateCommand = new Date();
  expectInvalid(fixture.model, fixture.state, dateCommand);
  const nullPrototype = Object.assign(Object.create(null), badCommand());
  expect(fixture.model.transition(fixture.state, nullPrototype).ok).toBe(true);

  expect(() => createKeyLifecycleModel(
    Object.assign(Object.create(null), { assertAuthority() { return true; } })
  )).not.toThrow();
  expect(() => createKeyLifecycleModel({
    assertAuthority() { return true; }, other: 'private'
  })).toThrow(expect.objectContaining({ code: 'C07_INVALID_INPUT', message: 'C07_INVALID_INPUT' }));
  let proxyCalls = 0;
  const callbackProxy = new Proxy(() => true, { apply() { proxyCalls++; return true; } });
  expect(() => createKeyLifecycleModel({
    assertAuthority: callbackProxy
  })).toThrow(expect.objectContaining({ code: 'C07_INVALID_INPUT', message: 'C07_INVALID_INPUT' }));
  expect(proxyCalls).toBe(0);
});

test('arrays must be dense, plain, exact, bounded before item inspection, and reject nested accessors', () => {
  const fixture = createFixture();
  const base = baseSnapshot(fixture.model, fixture.state);
  const anchors = { expectedModelId: fixture.modelId, expectedRevision: 0 };
  const sparse = [];
  sparse.length = 1;
  expect(fixture.model.restoreSnapshot({ ...base, keys: sparse }, anchors))
    .toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  const extended = [];
  extended.extra = 'private';
  expect(fixture.model.restoreSnapshot({ ...base, exports: extended }, anchors))
    .toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  const sparseWithExtra = [];
  sparseWithExtra.length = 1;
  sparseWithExtra.extra = true;
  expect(fixture.model.restoreSnapshot({ ...base, keys: sparseWithExtra }, anchors))
    .toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  const inheritedArray = [];
  Object.setPrototypeOf(inheritedArray, Object.create(Array.prototype));
  expect(fixture.model.restoreSnapshot({ ...base, keys: inheritedArray }, anchors))
    .toEqual({ ok: false, code: 'C07_INVALID_INPUT' });

  let itemGetterCalls = 0;
  const overLimit = new Array(129);
  Object.defineProperty(overLimit, '0', { enumerable: true, get() { itemGetterCalls++; throw new Error('secret'); } });
  expect(fixture.model.restoreSnapshot({ ...base, keys: overLimit }, anchors))
    .toEqual({ ok: false, code: 'C07_LIMIT_EXCEEDED' });
  expect(itemGetterCalls).toBe(0);

  let nestedGetterCalls = 0;
  const badKey = { keyId: uuid(101), fingerprint: digest(101), generation: 1,
    role: 'pending', reason: null };
  Object.defineProperty(badKey, 'generation', { enumerable: true, get() { nestedGetterCalls++; return 1; } });
  expect(fixture.model.restoreSnapshot({ ...base, keys: [badKey] }, anchors))
    .toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  expect(nestedGetterCalls).toBe(0);
});

test('revoked and non-array proxies in either snapshot collection return frozen refusals without touching traps', () => {
  const fixture = createFixture();
  const anchors = { expectedModelId: fixture.modelId, expectedRevision: 0 };
  const original = baseSnapshot(fixture.model, fixture.state);
  const originalProjection = fixture.model.projectPublic(fixture.state).snapshot;
  function refuse(field, value) {
    const result = fixture.model.restoreSnapshot({ ...original, [field]: value }, anchors);
    expect(result).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.hasOwn(result, 'state')).toBe(false);
  }
  function revoke(target) {
    const pair = Proxy.revocable(target, {});
    pair.revoke();
    return pair.proxy;
  }

  const revokedArray = revoke([]);
  const revokedObject = revoke({});
  refuse('keys', revokedArray);
  refuse('exports', revokedArray);
  refuse('keys', revokedObject);
  refuse('exports', revokedObject);

  const trapCalls = { get: 0, getPrototypeOf: 0, ownKeys: 0, getOwnPropertyDescriptor: 0 };
  const proxy = new Proxy([], {
    get() { trapCalls.get++; throw new Error('proxy get trap'); },
    getPrototypeOf() { trapCalls.getPrototypeOf++; throw new Error('proxy prototype trap'); },
    ownKeys() { trapCalls.ownKeys++; throw new Error('proxy ownKeys trap'); },
    getOwnPropertyDescriptor() { trapCalls.getOwnPropertyDescriptor++; throw new Error('proxy descriptor trap'); }
  });
  refuse('keys', proxy);
  refuse('exports', proxy);
  expect(trapCalls).toEqual({ get: 0, getPrototypeOf: 0, ownKeys: 0, getOwnPropertyDescriptor: 0 });

  const nonArrays = [null, {}, Buffer.from([0x42, 0x57, 0x37]), new Uint8Array([0x42, 0x57, 0x37])];
  for (const field of ['keys', 'exports']) {
    for (const value of nonArrays) refuse(field, value);
  }
  const restored = fixture.model.restoreSnapshot(JSON.parse(JSON.stringify(original)), anchors);
  expect(restored.ok).toBe(true);
  expect(fixture.model.projectPublic(fixture.state).snapshot).toEqual(originalProjection);
  expect(Object.isFrozen(fixture.state)).toBe(true);
});

test('malformed scalar, identifier, binding, counter, and schema inputs have only fixed failures', () => {
  const fixture = createFixture();
  const invalidCommands = [
    { ...badCommand(), keyId: uuid(0xabc).toUpperCase() },
    { ...badCommand(), keyId: '00000000-0000-0000-0000-000000000000' },
    { ...badCommand(), fingerprint: 'A'.repeat(64) },
    { ...badCommand(), fingerprint: 'f'.repeat(63) },
    { ...badCommand(), keyId: { keyId: uuid(101) } },
    { ...badCommand(), expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ...badCommand(), expectedRevision: 0.5 },
    { type: 'BEGIN_EXPORT', expectedRevision: 0, keyId: uuid(101), exportId: uuid(1001),
      descriptorVersion: 0, descriptorSha256: digest(1001) },
    { type: 'BEGIN_EXPORT', expectedRevision: 0, keyId: uuid(101), exportId: uuid(1001),
      descriptorVersion: 1, descriptorSha256: 'not-a-digest' },
    { type: 'RETIRE', expectedRevision: 0, keyId: 'not-a-uuid' },
    { type: 'ENABLE_SCHEDULE', expectedRevision: NaN }
  ];
  for (const command of invalidCommands) expectInvalid(fixture.model, fixture.state, command);
  const malformedBinding = { modelId: fixture.modelId, purpose: 'Portable-Backup', keyId: uuid(101),
    fingerprint: digest(101), keyGeneration: 1, exportId: uuid(1001), exportGeneration: 1,
    descriptorVersion: 1, descriptorSha256: digest(1001) };
  expectInvalid(fixture.model, fixture.state, { type: 'ACK_EXPORT', expectedRevision: 0,
    binding: malformedBinding });
  const overlongPurposeBinding = { ...malformedBinding, purpose: 'p'.repeat(65) };
  expectInvalid(fixture.model, fixture.state, { type: 'ACK_EXPORT', expectedRevision: 0,
    binding: overlongPurposeBinding });
  const wrongBindingShape = { modelId: fixture.modelId, purpose: 'portable-backup', keyId: uuid(101),
    fingerprint: digest(101), keyGeneration: 1, exportId: uuid(1001), exportGeneration: 1,
    descriptorVersion: 1, extra: digest(1001) };
  expectInvalid(fixture.model, fixture.state, { type: 'ACK_EXPORT', expectedRevision: 0,
    binding: wrongBindingShape });
  expect(fixture.model.initialState({ modelId: uuid(1), nested: { path: '/secret' } }))
    .toEqual({ ok: false, code: 'C07_INVALID_INPUT' });

  const empty = baseSnapshot(fixture.model, fixture.state);
  expect(fixture.model.restoreSnapshot({ ...empty, schemaVersion: -1 }, {
    expectedModelId: fixture.modelId, expectedRevision: 0
  })).toEqual({ ok: false, code: 'C07_VERSION_UNSUPPORTED' });
  for (const schemaVersion of [NaN, Number.MAX_SAFE_INTEGER + 1, '1']) {
    expect(fixture.model.restoreSnapshot({ ...empty, schemaVersion }, {
      expectedModelId: fixture.modelId, expectedRevision: 0
    })).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  }
  const secretOutput = JSON.stringify(expectInvalid(fixture.model, fixture.state,
    { ...badCommand(), fingerprint: '/private/key-material' }));
  expect(secretOutput).not.toContain('/private');
  expect(secretOutput).not.toContain('key-material');
});

test('snapshot semantic validation refuses duplicate identity, malformed roles, orphan exports, and missing current ACK', () => {
  const fixture = createFixture();
  let state = register(fixture.model, fixture.state, 1);
  state = beginExport(fixture.model, state, 1, 1);
  state = publish(fixture.model, state, 1);
  state = acknowledge(fixture.model, state, 1);
  state = require('./helpers/backup-key-lifecycle-model-fixtures').activate(fixture.model, state, 1);
  const good = baseSnapshot(fixture.model, state);
  const anchors = { expectedModelId: fixture.modelId, expectedRevision: state.revision };
  const malformed = [
    { ...good, keys: [good.keys[0], { ...good.keys[0], generation: 2 }] },
    { ...good, keys: [{ ...good.keys[0], role: 'future' }] },
    { ...good, keys: [{ ...good.keys[0], reason: 'reported-lost' }] },
    { ...good, keys: [{ ...good.keys[0], role: 'retired', reason: 'not-a-reason' }] },
    { ...good, exports: [{ ...good.exports[0], keyId: uuid(999) }] },
    { ...good, exports: [{ ...good.exports[0], purpose: 'restic' }] },
    { ...good, exports: [{ ...good.exports[0], exportGeneration: 2 }] },
    { ...good, exports: [{ ...good.exports[0], status: 'pending' }] },
    { ...good, exports: [{ ...good.exports[0], extra: 'private' }] },
    { ...good, exports: [{ ...good.exports[0], status: 'unknown' }] },
    { ...good, keys: [{ ...good.keys[0], fingerprint: digest(999) }] },
    { ...good, keys: [{ ...good.keys[0], generation: 0 }] }
  ];
  for (const candidate of malformed) expect(fixture.model.restoreSnapshot(candidate, anchors))
    .toEqual({ ok: false, code: 'C07_INVALID_INPUT' });

  const duplicateExport = { ...good.exports[0], exportGeneration: 2 };
  expect(fixture.model.restoreSnapshot({ ...good, exports: [good.exports[0], duplicateExport] }, anchors))
    .toEqual({ ok: false, code: 'C07_INVALID_INPUT' });

  let two = register(fixture.model, fixture.state, 1);
  two = runRetirePending(fixture.model, two, 1);
  two = register(fixture.model, two, 2);
  const twoSnapshot = baseSnapshot(fixture.model, two);
  expect(fixture.model.restoreSnapshot({ ...twoSnapshot, keys: [twoSnapshot.keys[0],
    { ...twoSnapshot.keys[1], keyId: twoSnapshot.keys[0].keyId }] }, {
    expectedModelId: fixture.modelId, expectedRevision: two.revision
  })).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  expect(fixture.model.restoreSnapshot({ ...twoSnapshot, keys: [twoSnapshot.keys[0],
    { ...twoSnapshot.keys[1], fingerprint: twoSnapshot.keys[0].fingerprint }] }, {
    expectedModelId: fixture.modelId, expectedRevision: two.revision
  })).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });

  const roleInvalid = [
    [{ keyId: uuid(401), fingerprint: digest(401), generation: 1, role: 'active', reason: null },
      { keyId: uuid(402), fingerprint: digest(402), generation: 2, role: 'active', reason: null }],
    [{ keyId: uuid(411), fingerprint: digest(411), generation: 1, role: 'pending', reason: null },
      { keyId: uuid(412), fingerprint: digest(412), generation: 2, role: 'pending', reason: null }],
    [{ keyId: uuid(421), fingerprint: digest(421), generation: 1, role: 'pending', reason: null },
      { keyId: uuid(422), fingerprint: digest(422), generation: 2, role: 'retired', reason: 'reported-lost' }],
    [{ keyId: uuid(431), fingerprint: digest(431), generation: 1, role: 'active', reason: null },
      { keyId: uuid(432), fingerprint: digest(432), generation: 2, role: 'decrypt-only', reason: null }]
  ];
  for (const keys of roleInvalid) expect(fixture.model.restoreSnapshot({ ...baseSnapshot(fixture.model,
    fixture.state), keys }, { expectedModelId: fixture.modelId, expectedRevision: 0 }))
    .toEqual({ ok: false, code: 'C07_INVALID_INPUT' });

  function runRetirePending(model, value, number) {
    return model.transition(value, { type: 'CANCEL_CANDIDATE', expectedRevision: value.revision,
      keyId: uuid(100 + number) }).state;
  }
});

test('model operations are synchronous and call no filesystem, clock, randomness, or network APIs', () => {
  const fixture = createFixture();
  const calls = [];
  const targets = [
    [fs, 'readFileSync'], [fs, 'writeFileSync'], [fs, 'statSync'],
    [crypto, 'randomBytes'], [Date, 'now'], [http, 'request'], [https, 'request']
  ];
  const spies = targets.map(([target, name]) => jest.spyOn(target, name).mockImplementation(() => {
    calls.push(name);
    throw new Error('unexpected environmental effect');
  }));
  const fetchSpy = typeof global.fetch === 'function'
    ? jest.spyOn(global, 'fetch').mockImplementation(() => { calls.push('fetch'); throw new Error('unexpected fetch'); })
    : null;
  try {
    const state = register(fixture.model, fixture.state, 1);
    const pending = beginExport(fixture.model, state, 1, 1);
    const published = publish(fixture.model, pending, 1);
    const acked = acknowledge(fixture.model, published, 1);
    expect(fixture.model.projectPublic(acked).ok).toBe(true);
    const restored = fixture.model.restoreSnapshot(fixture.model.projectPublic(acked).snapshot, {
      expectedModelId: fixture.modelId, expectedRevision: acked.revision
    });
    expect(restored.ok).toBe(true);
    expect(calls).toEqual([]);
  } finally {
    fetchSpy?.mockRestore();
    for (const spy of spies) spy.mockRestore();
  }
});

test('requested authority bindings use explicit null unknown identity and never leak operation context', () => {
  const seen = [];
  const context = { token: 'secret context', path: '/private' };
  const fixture = createFixture((operationContext, action, binding) => {
    seen.push({ operationContext, action, binding });
    return true;
  });
  const lost = fixture.model.transition(fixture.state, { type: 'REPORT_LOST', expectedRevision: 0,
    keyId: uuid(999) }, context);
  expect(lost).toEqual({ ok: false, code: 'C07_INVALID_TRANSITION' });
  expect(seen[0]).toEqual({ operationContext: context, action: 'REPORT_LOST', binding: {
    modelId: fixture.modelId, purpose: 'portable-backup', keyId: uuid(999),
    fingerprint: null, keyGeneration: null
  } });

  const pending = register(fixture.model, fixture.state, 1, context);
  const unknownExport = fixture.model.transition(pending, { type: 'BEGIN_EXPORT', expectedRevision: 1,
    keyId: uuid(999), exportId: uuid(1001), descriptorVersion: 7, descriptorSha256: digest(1001) }, context);
  expect(unknownExport).toEqual({ ok: false, code: 'C07_INVALID_TRANSITION' });
  expect(seen[2].binding).toEqual({ modelId: fixture.modelId, purpose: 'portable-backup',
    keyId: uuid(999), fingerprint: null, keyGeneration: null, exportId: uuid(1001),
    exportGeneration: 1, descriptorVersion: 7, descriptorSha256: digest(1001) });
  expect(Object.isFrozen(seen[0].binding)).toBe(true);
  expect(Object.isFrozen(seen[2].binding)).toBe(true);
  expect(JSON.stringify(fixture.model.projectPublic(pending).snapshot)).not.toContain('secret context');
  expect(JSON.stringify(fixture.model.projectPublic(pending).snapshot)).not.toContain('/private');
});

test('thenable returns are refused without reading their then property or invoking it', () => {
  let thenReads = 0;
  let thenCalls = 0;
  const thenable = {};
  Object.defineProperty(thenable, 'then', { get() { thenReads++; throw new Error('private then'); } });
  const fixture = createFixture(() => thenable);
  const result = fixture.model.transition(fixture.state, badCommand());
  expect(result).toEqual({ ok: false, code: 'C07_AUTHORITY_REQUIRED' });
  const second = createFixture(() => ({ then() { thenCalls++; return true; } }));
  expect(second.model.transition(second.state, badCommand())).toEqual({ ok: false, code: 'C07_AUTHORITY_REQUIRED' });
  expect(thenReads).toBe(0);
  expect(thenCalls).toBe(0);
});

test('command inputs and public snapshots are detached, allowlisted, and mutation independent', () => {
  const fixture = createFixture();
  const input = badCommand();
  const result = fixture.model.transition(fixture.state, input);
  input.keyId = uuid(999);
  input.fingerprint = digest(999);
  expect(result.state.keys[0]).toEqual({ keyId: uuid(101), fingerprint: digest(101),
    generation: 1, role: 'pending', reason: null });
  const projection = fixture.model.projectPublic(result.state);
  expect(projection.snapshot).not.toBe(result.state);
  expect(projection.snapshot.keys).not.toBe(result.state.keys);
  expect(projection.snapshot.keys[0]).not.toBe(result.state.keys[0]);
  expect(Object.keys(projection.snapshot).sort()).toEqual(['exports', 'keys', 'modelId', 'purpose',
    'revision', 'runtimeEnabled', 'schemaVersion']);
  expect(Object.isFrozen(projection.snapshot.keys[0])).toBe(true);
  expect(fixture.model.projectPublic(result.state).snapshot).not.toBe(projection.snapshot);
});
