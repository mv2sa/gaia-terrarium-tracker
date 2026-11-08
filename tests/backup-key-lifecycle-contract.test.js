'use strict';

const contract = require('../lib/backup-key-lifecycle-contract');
const {
  LIMITS, readRecord, parseRequest, parseLease, parseStatusQuery, parseOutcome, parseHead,
  parseOperation, makeReceipt, lifecycleError, getLifecycleFailure
} = contract;
const {
  PURPOSE, uuid, digest, createFixture, register, beginExport, currentBinding,
  publish, acknowledge, activate, makeActiveModel
} = require('./helpers/backup-key-lifecycle-model-fixtures');

const MODEL_ID = uuid(1);
const KEY_ID = uuid(101);
const EXPORT_ID = uuid(1001);
const OP_ID = uuid(9001);

function errorCode(code) { return `C07C_${code}`; }

function expectLifecycleError(action, code) {
  expect(action).toThrow(expect.objectContaining({ code: errorCode(code), message: errorCode(code) }));
}

function request(type, fields = {}, opId = OP_ID, expectedRevision = 0) {
  return { opId, expectedRevision, type, ...fields };
}

function binding(overrides = {}) {
  return { modelId: MODEL_ID, purpose: PURPOSE, keyId: KEY_ID, fingerprint: digest(101),
    keyGeneration: 1, exportId: EXPORT_ID, exportGeneration: 1, descriptorVersion: 1,
    descriptorSha256: digest(1001), ...overrides };
}

function snapshotFor(model, state) { return model.projectPublic(state).snapshot; }

function head(snapshot, overrides = {}) {
  return { schemaVersion: 1, modelId: snapshot.modelId, storeRevision: 0,
    modelRevision: snapshot.revision, snapshot, ...overrides };
}

function operation(requestValue, phase = 'INTENT', overrides = {}) {
  return { opId: requestValue.opId, request: requestValue, phase,
    baseRevision: requestValue.expectedRevision, binding: null, outcome: null,
    terminalResult: null, ...overrides };
}

function publicationOutcome(published, durable, quiescent, cleanupComplete) {
  return { published, durable, quiescent, cleanupComplete };
}

function makePublishedFixture() {
  const fixture = createFixture();
  let state = register(fixture.model, fixture.state, 1);
  const exportRequestRevision = state.revision;
  state = beginExport(fixture.model, state, 1, 1);
  const pending = state;
  state = publish(fixture.model, state, 1);
  return { ...fixture, state, pending, exportRequestRevision,
    snapshot: snapshotFor(fixture.model, state), binding: currentBinding(state, EXPORT_ID) };
}

function makeMaximumSnapshot() {
  const keys = [];
  for (let index = 0; index < 128; index++) keys.push({ keyId: uuid(2000 + index),
    fingerprint: digest(2000 + index), generation: index + 1, role: 'retired', reason: 'cancelled-pending' });
  const exports = [];
  for (let index = 0; index < 512; index++) {
    const key = keys[index % keys.length];
    exports.push({ modelId: MODEL_ID, purpose: PURPOSE, keyId: key.keyId, fingerprint: key.fingerprint,
      keyGeneration: key.generation, exportId: uuid(10000 + index), exportGeneration: index + 1,
      descriptorVersion: Number.MAX_SAFE_INTEGER, descriptorSha256: digest(10000 + index), status: 'acknowledged' });
  }
  return { schemaVersion: 1, modelId: MODEL_ID, purpose: PURPOSE,
    revision: Number.MAX_SAFE_INTEGER, runtimeEnabled: false, keys, exports };
}

function activeFixture() {
  const active = makeActiveModel();
  return { ...active, snapshot: snapshotFor(active.model, active.state) };
}

function rotatedFixture() {
  const active = makeActiveModel();
  let state = register(active.model, active.state, 2);
  state = beginExport(active.model, state, 2, 2);
  state = publish(active.model, state, 2);
  state = acknowledge(active.model, state, 2);
  state = activate(active.model, state, 2);
  return { ...active, state, snapshot: snapshotFor(active.model, state) };
}

test('readRecord admits only bounded own enumerable data records and returns a detached null-prototype shell', () => {
  const nested = { sentinel: 'private nested value' };
  const input = Object.assign(Object.create(null), { value: 7, nested });
  const copy = readRecord(input, ['value'], ['nested']);
  expect(Object.getPrototypeOf(copy)).toBe(null);
  expect(copy).not.toBe(input);
  expect(copy.nested).toBe(nested);
  expect(copy.value).toBe(7);
  copy.value = 8;
  expect(input.value).toBe(7);
  expect(() => readRecord({ value: 1 }, ['value'])).not.toThrow();

  let getters = 0;
  const accessor = { value: 1 };
  Object.defineProperty(accessor, 'private', { enumerable: true, get() { getters++; throw new Error('secret'); } });
  const hidden = { value: 1 };
  Object.defineProperty(hidden, 'private', { value: 'secret', enumerable: false });
  const symbol = { value: 1, [Symbol('private')]: 'secret' };
  const inherited = Object.create({ value: 1 });
  const many = { value: 1, extra: 2, other: 3 };
  const invalidRecords = [null, undefined, 1, 'text', () => {}, [], Buffer.from([1]), new Date(),
    Object.create({}), accessor, hidden, symbol, inherited, many, {}, { extra: 1 }];
  for (const invalid of invalidRecords) expectLifecycleError(
    () => readRecord(invalid, ['value']), 'INVALID_INPUT');
  expectLifecycleError(() => readRecord(accessor, ['value'], ['private']), 'INVALID_INPUT');
  expectLifecycleError(() => readRecord(hidden, ['value'], ['private']), 'INVALID_INPUT');
  expect(getters).toBe(0);
});

test('revoked and active hostile proxies are rejected before any proxy trap is invoked', () => {
  let traps = 0;
  const hostile = new Proxy({}, {
    get() { traps++; throw new Error('proxy get secret'); },
    getPrototypeOf() { traps++; throw new Error('proxy proto secret'); },
    ownKeys() { traps++; throw new Error('proxy keys secret'); },
    getOwnPropertyDescriptor() { traps++; throw new Error('proxy descriptor secret'); }
  });
  const revokedPair = Proxy.revocable({}, {});
  revokedPair.revoke();
  expectLifecycleError(() => readRecord(hostile, ['value']), 'INVALID_INPUT');
  expectLifecycleError(() => readRecord(revokedPair.proxy, ['value']), 'INVALID_INPUT');
  expect(traps).toBe(0);
});

test('all six public and two internal requests canonicalize in fixed order with no caller retention', () => {
  const sources = [
    request('CREATE_CANDIDATE', { keyId: KEY_ID }),
    request('EXPORT_RECOVERY', { keyId: KEY_ID, exportId: EXPORT_ID }),
    request('ACK_EXPORT', { binding: binding() }),
    request('ACTIVATE_CANDIDATE', { keyId: KEY_ID }),
    request('CANCEL_CANDIDATE', { keyId: KEY_ID }),
    request('REPORT_LOST', { keyId: KEY_ID }),
    request('LEASE_ENCRYPT', { keyId: KEY_ID }),
    request('LEASE_DECRYPT', { keyId: KEY_ID })
  ];
  const parsed = sources.map(parseRequest);
  expect(parsed.map(value => value.type)).toEqual(sources.map(value => value.type));
  for (const result of parsed) {
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.keys(result)).toEqual(result.type === 'EXPORT_RECOVERY'
      ? ['opId', 'expectedRevision', 'type', 'keyId', 'exportId']
      : result.type === 'ACK_EXPORT' ? ['opId', 'expectedRevision', 'type', 'binding']
        : ['opId', 'expectedRevision', 'type', 'keyId']);
  }
  expect(Object.keys(parsed[2].binding)).toEqual([
    'modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration', 'exportId', 'exportGeneration',
    'descriptorVersion', 'descriptorSha256'
  ]);
  expect(Object.isFrozen(parsed[2].binding)).toBe(true);
  sources[2].binding.fingerprint = digest(999);
  sources[0].keyId = uuid(999);
  expect(parsed[2].binding.fingerprint).toBe(digest(101));
  expect(parsed[0].keyId).toBe(KEY_ID);
  expect(JSON.stringify(parsed)).not.toContain('private');
});

test('parseRequest rejects unsupported policy, malformed scalars, extras, and altered binding scalars', () => {
  const badRequests = [
    request('RETIRE', { keyId: KEY_ID }), request('REVOKE', { keyId: KEY_ID }),
    request('DESTROY', { keyId: KEY_ID }), request('ENABLE_SCHEDULE'), request('unknown', { keyId: KEY_ID }),
    request('CREATE_CANDIDATE', { keyId: '00000000-0000-0000-0000-000000000000' }),
    request('CREATE_CANDIDATE', { keyId: KEY_ID }, 'BAD-ID'),
    request('CREATE_CANDIDATE', { keyId: KEY_ID }, OP_ID, Number.MAX_SAFE_INTEGER + 1),
    request('CREATE_CANDIDATE', { keyId: KEY_ID }, OP_ID, -1),
    { ...request('CREATE_CANDIDATE', { keyId: KEY_ID }), secret: 'do-not-retain' },
    request('EXPORT_RECOVERY', { keyId: KEY_ID, exportId: 'bad-export' }),
    request('CREATE_CANDIDATE', { keyId: KEY_ID, fingerprint: digest(1) })
  ];
  for (const value of badRequests) expectLifecycleError(() => parseRequest(value), 'INVALID_INPUT');

  const invalidBindings = [
    { modelId: 'bad', purpose: PURPOSE }, { modelId: MODEL_ID, purpose: 'restic' },
    { keyId: 'bad' }, { fingerprint: 'A'.repeat(64) }, { keyGeneration: 0 },
    { keyGeneration: Number.MAX_SAFE_INTEGER + 1 }, { exportId: 'bad' }, { exportGeneration: 0 },
    { descriptorVersion: 0 }, { descriptorSha256: 'not-a-digest' }
  ];
  for (const change of invalidBindings) expectLifecycleError(() => parseRequest(
    request('ACK_EXPORT', { binding: binding(change) })), 'INVALID_INPUT');
});

test('nested request admission rejects proxies, accessors, symbols, and unexpected properties without invocation', () => {
  const valid = request('ACK_EXPORT', { binding: binding() });
  let getterCalls = 0;
  const accessorBinding = binding();
  Object.defineProperty(accessorBinding, 'descriptorSha256', {
    enumerable: true, get() { getterCalls++; throw new Error('secret digest'); }
  });
  const withSymbol = request('CREATE_CANDIDATE', { keyId: KEY_ID });
  withSymbol[Symbol('secret')] = 'sentinel';
  const hidden = request('CREATE_CANDIDATE', { keyId: KEY_ID });
  Object.defineProperty(hidden, 'hidden', { value: 'secret', enumerable: false });
  let traps = 0;
  const proxy = new Proxy(binding(), { get() { traps++; throw new Error('binding proxy'); } });
  const revokedPair = Proxy.revocable(binding(), {});
  revokedPair.revoke();
  expectLifecycleError(() => parseRequest({ ...valid, binding: accessorBinding }), 'INVALID_INPUT');
  expectLifecycleError(() => parseRequest({ ...valid, binding: proxy }), 'INVALID_INPUT');
  expectLifecycleError(() => parseRequest({ ...valid, binding: revokedPair.proxy }), 'INVALID_INPUT');
  expectLifecycleError(() => parseRequest(withSymbol), 'INVALID_INPUT');
  expectLifecycleError(() => parseRequest(hidden), 'INVALID_INPUT');
  expect(getterCalls).toBe(0);
  expect(traps).toBe(0);
});

test('lease and status-query admission is exact, immutable, and omits usage from canonical requests', () => {
  const encrypt = parseLease({ opId: OP_ID, expectedRevision: 5, keyId: KEY_ID, usage: 'encrypt' });
  const decrypt = parseLease({ opId: OP_ID, expectedRevision: 5, keyId: KEY_ID, usage: 'decrypt' });
  expect(encrypt).toEqual({ opId: OP_ID, expectedRevision: 5, type: 'LEASE_ENCRYPT', keyId: KEY_ID });
  expect(decrypt).toEqual({ opId: OP_ID, expectedRevision: 5, type: 'LEASE_DECRYPT', keyId: KEY_ID });
  expect(Object.keys(encrypt)).toEqual(['opId', 'expectedRevision', 'type', 'keyId']);
  expect(Object.isFrozen(encrypt)).toBe(true);
  for (const value of [null, { opId: OP_ID, expectedRevision: 0, keyId: KEY_ID, usage: 'other' },
    { opId: OP_ID, expectedRevision: 0, keyId: KEY_ID, usage: 'encrypt', extra: 'secret' },
    { opId: OP_ID, expectedRevision: Number.MAX_SAFE_INTEGER + 1, keyId: KEY_ID, usage: 'decrypt' }]) {
    expectLifecycleError(() => parseLease(value), 'INVALID_INPUT');
  }
  expect(parseStatusQuery({})).toEqual({});
  expect(parseStatusQuery({ opId: OP_ID })).toEqual({ opId: OP_ID });
  expect(Object.isFrozen(parseStatusQuery({}))).toBe(true);
  expectLifecycleError(() => parseStatusQuery({ opId: 'bad' }), 'INVALID_INPUT');
  expectLifecycleError(() => parseStatusQuery({ opId: OP_ID, extra: true }), 'INVALID_INPUT');
});

test('publication outcomes admit only the exact four evidence scalars and enforce durable publication', () => {
  for (const published of [true, false, null]) {
    const result = parseOutcome(publicationOutcome(published, false, true, true));
    expect(Object.keys(result)).toEqual(['published', 'durable', 'quiescent', 'cleanupComplete']);
    expect(Object.isFrozen(result)).toBe(true);
    expect(result.published).toBe(published);
  }
  expect(parseOutcome(publicationOutcome(true, true, true, true)).durable).toBe(true);
  const bad = [publicationOutcome(false, true, true, true), publicationOutcome(null, true, true, true),
    publicationOutcome('false', false, true, true), publicationOutcome(false, false, 1, true),
    publicationOutcome(false, false, true, 'yes'), { ...publicationOutcome(false, false, true, true), secret: 'x' }];
  for (const value of bad) expectLifecycleError(() => parseOutcome(value), 'INVALID_INPUT');
  let traps = 0;
  const hostile = new Proxy({}, { ownKeys() { traps++; throw new Error('outcome proxy'); } });
  expectLifecycleError(() => parseOutcome(hostile), 'INVALID_INPUT');
  expect(traps).toBe(0);
});

test('private lifecycle errors use only fixed codes and failure lookup never inspects unbranded errors', () => {
  const suffixes = ['INVALID_INPUT', 'AUTHORITY_REQUIRED', 'NOT_INITIALIZED', 'CONFLICT',
    'REVISION_MISMATCH', 'RECOVERY_REQUIRED', 'INVALID_TRANSITION', 'LIMIT_EXCEEDED', 'UNSAFE_PATH',
    'STORE_UNAVAILABLE', 'STORE_CORRUPT', 'PROVIDER_REFUSED', 'CLOSED', 'UNSETTLED'];
  for (const suffix of suffixes) {
    const error = lifecycleError(suffix);
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe(errorCode(suffix));
    expect(error.message).toBe(errorCode(suffix));
    expect(getLifecycleFailure(error)).toEqual({ code: errorCode(suffix) });
    expect(Object.isFrozen(getLifecycleFailure(error))).toBe(true);
    expect(Object.hasOwn(error, 'cause')).toBe(false);
  }
  expect(lifecycleError('C07C_CONFLICT').code).toBe(errorCode('CONFLICT'));
  expect(lifecycleError('untrusted secret').message).toBe(errorCode('INVALID_INPUT'));
  let reads = 0;
  const unbranded = new Proxy(new Error('private error'), {
    get() { reads++; throw new Error('must not inspect'); },
    ownKeys() { reads++; throw new Error('must not inspect'); }
  });
  expect(getLifecycleFailure(unbranded)).toBeUndefined();
  const accessorError = new Error('private');
  Object.defineProperty(accessorError, 'code', { get() { reads++; throw new Error('must not inspect'); } });
  expect(getLifecycleFailure(accessorError)).toBeUndefined();
  expect(getLifecycleFailure('primitive')).toBeUndefined();
  expect(reads).toBe(0);
  const branded = lifecycleError('CONFLICT');
  branded.code = 'secret';
  branded.message = 'secret';
  expect(getLifecycleFailure(branded)).toEqual({ code: errorCode('CONFLICT') });
});

test('head admission validates version, configured model, safe revisions, snapshot coherence, and deep detachment', () => {
  const fixture = createFixture();
  const sourceSnapshot = JSON.parse(JSON.stringify(snapshotFor(fixture.model, fixture.state)));
  const sourceHead = head(sourceSnapshot, { storeRevision: 3 });
  const parsed = parseHead(sourceHead, MODEL_ID);
  expect(Object.keys(parsed)).toEqual(['schemaVersion', 'modelId', 'storeRevision', 'modelRevision', 'snapshot']);
  expect(Object.isFrozen(parsed)).toBe(true);
  expect(Object.isFrozen(parsed.snapshot)).toBe(true);
  expect(Object.isFrozen(parsed.snapshot.keys)).toBe(true);
  expect(parsed.snapshot).not.toBe(sourceSnapshot);
  sourceSnapshot.modelId = uuid(2);
  expect(parsed.snapshot.modelId).toBe(MODEL_ID);

  const active = activeFixture();
  const activeParsed = parseHead(head(active.snapshot, { storeRevision: 20 }), MODEL_ID);
  expect(Object.isFrozen(activeParsed.snapshot.keys[0])).toBe(true);
  expect(Object.isFrozen(activeParsed.snapshot.exports[0])).toBe(true);
  expect(activeParsed.snapshot.keys).not.toBe(active.snapshot.keys);
  expect(activeParsed.snapshot.exports).not.toBe(active.snapshot.exports);
});

test('head rejects malformed, foreign, inconsistent, hostile, and over-model snapshot inputs as store corruption', () => {
  const fixture = createFixture();
  const base = snapshotFor(fixture.model, fixture.state);
  const invalidHeads = [
    head(base, { schemaVersion: 2 }), head(base, { modelId: uuid(2) }),
    head(base, { modelId: 'bad' }), head(base, { storeRevision: -1 }),
    head(base, { storeRevision: Number.MAX_SAFE_INTEGER + 1 }),
    head(base, { modelRevision: Number.MAX_SAFE_INTEGER + 1 }),
    head({ ...base, schemaVersion: 2 }), head({ ...base, modelId: uuid(2) }),
    head({ ...base, modelId: uuid(2) }, { modelId: MODEL_ID }),
    head({ ...base, revision: 1 }, { modelRevision: 0 }), head({ ...base, runtimeEnabled: true }),
    head({ ...base, keys: new Array(129) }), head({ ...base, exports: new Array(513) }),
    { ...head(base), extra: 'secret' },
    { ...head(base), [Symbol('secret')]: true },
    Object.assign(Object.create({ foreign: true }), head(base))
  ];
  for (const value of invalidHeads) expectLifecycleError(() => parseHead(value, MODEL_ID), 'STORE_CORRUPT');
  expectLifecycleError(() => parseHead(head(base), uuid(2)), 'STORE_CORRUPT');
  expectLifecycleError(() => parseHead(head(base), 'bad'), 'STORE_CORRUPT');

  let getterCalls = 0;
  const access = head(base);
  Object.defineProperty(access, 'snapshot', { enumerable: true, get() { getterCalls++; throw new Error('secret'); } });
  const nested = { ...base };
  Object.defineProperty(nested, 'revision', { enumerable: true, get() { getterCalls++; throw new Error('secret'); } });
  let traps = 0;
  const proxy = new Proxy({}, { ownKeys() { traps++; throw new Error('proxy head'); } });
  const revokedPair = Proxy.revocable({ ...base }, {});
  revokedPair.revoke();
  const nestedHead = { schemaVersion: 1, modelId: MODEL_ID, storeRevision: 0, modelRevision: 0, snapshot: nested };
  const revokedHead = { schemaVersion: 1, modelId: MODEL_ID, storeRevision: 0, modelRevision: 0,
    snapshot: revokedPair.proxy };
  expectLifecycleError(() => parseHead(access, MODEL_ID), 'STORE_CORRUPT');
  expectLifecycleError(() => parseHead(nestedHead, MODEL_ID), 'STORE_CORRUPT');
  expectLifecycleError(() => parseHead(proxy, MODEL_ID), 'STORE_CORRUPT');
  expectLifecycleError(() => parseHead(revokedHead, MODEL_ID), 'STORE_CORRUPT');
  expect(getterCalls).toBe(0);
  expect(traps).toBe(0);
});

test('the accepted model maximum is below the 1 MiB snapshot ceiling without weakening model bounds', () => {
  const maximum = makeMaximumSnapshot();
  const parsed = parseHead(head(maximum, { storeRevision: Number.MAX_SAFE_INTEGER }), MODEL_ID);
  expect(parsed.snapshot.keys).toHaveLength(128);
  expect(parsed.snapshot.exports).toHaveLength(512);
  const serializedBytes = Buffer.byteLength(JSON.stringify(parsed.snapshot), 'utf8');
  expect(serializedBytes).toBeLessThan(LIMITS.snapshotBytes);
  const maximumRequest = parseRequest(request('ACK_EXPORT', { binding: binding({
    keyGeneration: Number.MAX_SAFE_INTEGER, exportGeneration: Number.MAX_SAFE_INTEGER,
    descriptorVersion: Number.MAX_SAFE_INTEGER
  }) }, uuid(9999), Number.MAX_SAFE_INTEGER));
  expect(Buffer.byteLength(JSON.stringify(maximumRequest), 'utf8')).toBeLessThan(LIMITS.recordBytes);
  const receiptSnapshot = makeMaximumSnapshot();
  receiptSnapshot.exports[0].status = 'published';
  const maximumReceipt = makeReceipt(request('EXPORT_RECOVERY', { keyId: uuid(2000),
    exportId: uuid(10000) }, uuid(9998), Number.MAX_SAFE_INTEGER), receiptSnapshot, 'C07C_DONE');
  expect(Buffer.byteLength(JSON.stringify(maximumReceipt), 'utf8')).toBeLessThan(LIMITS.recordBytes);
  expect(LIMITS).toEqual({ snapshotBytes: 1048576, recordBytes: 8192, operations: 4096 });
  expect(Object.isFrozen(LIMITS)).toBe(true);
});

test('makeReceipt derives exact success and refusal receipts from validated snapshot targets', () => {
  const fixture = createFixture();
  const candidateState = register(fixture.model, fixture.state, 1);
  const candidateSnapshot = snapshotFor(fixture.model, candidateState);
  const createRequest = request('CREATE_CANDIDATE', { keyId: uuid(101) });
  const created = makeReceipt(createRequest, candidateSnapshot, 'C07C_DONE');
  expect(created).toEqual({ opId: OP_ID, type: 'CREATE_CANDIDATE', code: 'C07C_DONE',
    modelRevision: candidateSnapshot.revision, identity: { modelId: MODEL_ID, purpose: PURPOSE,
      keyId: uuid(101), fingerprint: digest(101) }, binding: null });
  expect(Object.isFrozen(created)).toBe(true);
  expect(Object.isFrozen(created.identity)).toBe(true);

  const published = makePublishedFixture();
  const exportRequest = request('EXPORT_RECOVERY', { keyId: uuid(101), exportId: EXPORT_ID },
    uuid(9002), published.exportRequestRevision);
  const exported = makeReceipt(exportRequest, published.snapshot, 'C07C_DONE');
  expect(exported.binding).toEqual(published.binding);
  expect(exported.identity).toBeNull();
  expect(Object.isFrozen(exported.binding)).toBe(true);

  const active = activeFixture();
  const lease = request('LEASE_ENCRYPT', { keyId: uuid(101) }, uuid(9003), active.state.revision);
  expect(makeReceipt(lease, active.snapshot, 'C07C_DONE').identity).toEqual({ modelId: MODEL_ID,
    purpose: PURPOSE, keyId: uuid(101), fingerprint: digest(101) });
  const refused = makeReceipt(request('CREATE_CANDIDATE', { keyId: uuid(999) }),
    snapshotFor(fixture.model, fixture.state), 'C07C_PROVIDER_REFUSED');
  expect(refused).toEqual({ opId: OP_ID, type: 'CREATE_CANDIDATE', code: 'C07C_PROVIDER_REFUSED',
    modelRevision: 0, identity: null, binding: null });
});

test('makeReceipt checks export, ACK, activation, cancellation, loss, and role-specific lease domains', () => {
  const published = makePublishedFixture();
  const exportRequest = request('EXPORT_RECOVERY', { keyId: uuid(101), exportId: EXPORT_ID },
    uuid(9101), published.exportRequestRevision);
  const wrongExport = request('EXPORT_RECOVERY', { keyId: uuid(101), exportId: uuid(900) });
  expectLifecycleError(() => makeReceipt(wrongExport, published.snapshot, 'C07C_DONE'), 'INVALID_TRANSITION');
  const ackedState = acknowledge(published.model, published.state, 1);
  const ackSnapshot = snapshotFor(published.model, ackedState);
  const ackRequest = request('ACK_EXPORT', { binding: published.binding }, uuid(9102), published.state.revision);
  expect(makeReceipt(ackRequest, ackSnapshot, 'C07C_DONE')).toMatchObject({ identity: null, binding: null });

  const active = activeFixture();
  const rotated = rotatedFixture();
  const decryptOnlyLease = request('LEASE_DECRYPT', { keyId: uuid(101) }, uuid(9103), rotated.state.revision);
  expect(makeReceipt(decryptOnlyLease, rotated.snapshot, 'C07C_DONE').identity.keyId).toBe(uuid(101));
  expectLifecycleError(() => makeReceipt(request('LEASE_ENCRYPT', { keyId: uuid(101) }, uuid(9104),
    rotated.state.revision), rotated.snapshot, 'C07C_DONE'), 'INVALID_TRANSITION');
  expectLifecycleError(() => makeReceipt(request('LEASE_DECRYPT', { keyId: uuid(999) }, uuid(9105),
    active.state.revision), active.snapshot, 'C07C_DONE'), 'INVALID_TRANSITION');
  expect(makeReceipt(request('ACTIVATE_CANDIDATE', { keyId: uuid(101) }, uuid(9106),
    active.state.revision), active.snapshot, 'C07C_DONE')).toMatchObject({ identity: null, binding: null });

  let cancelledState = register(active.model, active.state, 2);
  cancelledState = active.model.transition(cancelledState, { type: 'CANCEL_CANDIDATE',
    expectedRevision: cancelledState.revision, keyId: uuid(102) }).state;
  expect(makeReceipt(request('CANCEL_CANDIDATE', { keyId: uuid(102) }, uuid(9107), 6),
    snapshotFor(active.model, cancelledState), 'C07C_DONE')).toMatchObject({ identity: null, binding: null });
  const lostState = active.model.transition(active.state, { type: 'REPORT_LOST',
    expectedRevision: active.state.revision, keyId: uuid(101) }).state;
  expect(makeReceipt(request('REPORT_LOST', { keyId: uuid(101) }, uuid(9108), active.state.revision),
    snapshotFor(active.model, lostState), 'C07C_DONE')).toMatchObject({ identity: null, binding: null });
});

test('receipt input failures are fixed, reject malformed snapshots, and do not retain caller objects', () => {
  const fixture = createFixture();
  const candidateState = register(fixture.model, fixture.state, 1);
  const source = snapshotFor(fixture.model, candidateState);
  const copy = JSON.parse(JSON.stringify(source));
  const receipt = makeReceipt(request('CREATE_CANDIDATE', { keyId: uuid(101) }), copy, 'C07C_DONE');
  copy.keys[0].fingerprint = digest(999);
  expect(receipt.identity.fingerprint).toBe(digest(101));
  expect(JSON.stringify(receipt)).not.toContain('secret');
  expectLifecycleError(() => makeReceipt(request('CREATE_CANDIDATE', { keyId: uuid(101) }),
    source, 'C07C_UNKNOWN'), 'INVALID_INPUT');
  expectLifecycleError(() => makeReceipt(request('CREATE_CANDIDATE', { keyId: uuid(101) }),
    { ...source, extra: 'secret' }, 'C07C_DONE'), 'INVALID_INPUT');
  let traps = 0;
  const proxy = new Proxy({}, { get() { traps++; throw new Error('snapshot proxy'); } });
  expectLifecycleError(() => makeReceipt(request('CREATE_CANDIDATE', { keyId: uuid(101) }),
    proxy, 'C07C_DONE'), 'INVALID_INPUT');
  expect(traps).toBe(0);
});

test('operation admission accepts each durable phase and freezes every nested canonical record', () => {
  const empty = createFixture();
  const createRequest = request('CREATE_CANDIDATE', { keyId: KEY_ID });
  const intent = parseOperation(operation(createRequest), MODEL_ID);
  expect(intent.phase).toBe('INTENT');
  expect(Object.isFrozen(intent)).toBe(true);
  expect(Object.isFrozen(intent.request)).toBe(true);

  const published = makePublishedFixture();
  const exportRequest = request('EXPORT_RECOVERY', { keyId: uuid(101), exportId: EXPORT_ID },
    uuid(9201), published.exportRequestRevision);
  const bound = parseOperation(operation(exportRequest, 'EXPORT_BOUND', { binding: published.binding }), MODEL_ID);
  expect(Object.isFrozen(bound.binding)).toBe(true);
  const exportResult = makeReceipt(exportRequest, published.snapshot, 'C07C_DONE');
  const doneExport = parseOperation(operation(exportRequest, 'DONE', { binding: published.binding,
    terminalResult: exportResult }), MODEL_ID);
  expect(Object.isFrozen(doneExport.terminalResult.binding)).toBe(true);
  const refusalExport = makeReceipt(exportRequest, published.snapshot, 'C07C_PROVIDER_REFUSED');
  const cleanExport = parseOperation(operation(exportRequest, 'CLEAN_FAILURE', {
    binding: published.binding, outcome: publicationOutcome(false, false, true, true),
    terminalResult: refusalExport
  }), MODEL_ID);
  expect(cleanExport.binding).toEqual(published.binding);
  const heldExport = parseOperation(operation(exportRequest, 'HOLD', {
    binding: published.binding, outcome: publicationOutcome(null, false, true, true)
  }), MODEL_ID);
  expect(heldExport.binding).toEqual(published.binding);

  const candidateState = register(empty.model, empty.state, 1);
  const candidateSnapshot = snapshotFor(empty.model, candidateState);
  const created = makeReceipt(createRequest, candidateSnapshot, 'C07C_DONE');
  expect(parseOperation(operation(createRequest, 'DONE', { terminalResult: created }), MODEL_ID).phase).toBe('DONE');
  const safelyPublished = publicationOutcome(true, true, true, true);
  expect(parseOperation(operation(createRequest, 'DONE', { outcome: safelyPublished,
    terminalResult: created }), MODEL_ID).outcome.published).toBe(true);
  expectLifecycleError(() => parseOperation(operation(createRequest, 'DONE', {
    outcome: publicationOutcome(null, false, true, true), terminalResult: created
  }), MODEL_ID), 'STORE_CORRUPT');
  const refusal = makeReceipt(createRequest, snapshotFor(empty.model, empty.state), 'C07C_PROVIDER_REFUSED');
  const clean = parseOperation(operation(createRequest, 'CLEAN_FAILURE', {
    outcome: publicationOutcome(false, false, true, true), terminalResult: refusal
  }), MODEL_ID);
  expect(Object.isFrozen(clean.outcome)).toBe(true);
  const hold = parseOperation(operation(createRequest, 'HOLD', {
    outcome: publicationOutcome(null, false, true, true)
  }), MODEL_ID);
  expect(hold.terminalResult).toBeNull();
  const active = activeFixture();
  const activateRequest = request('ACTIVATE_CANDIDATE', { keyId: uuid(101) },
    uuid(9202), active.state.revision);
  const activateReceipt = makeReceipt(activateRequest, active.snapshot, 'C07C_DONE');
  expect(parseOperation(operation(activateRequest, 'DONE', { terminalResult: activateReceipt }),
    MODEL_ID).terminalResult.identity).toBeNull();
  const leaseRequest = request('LEASE_DECRYPT', { keyId: uuid(101) }, uuid(9203), active.state.revision);
  const leaseReceipt = makeReceipt(leaseRequest, active.snapshot, 'C07C_DONE');
  expect(parseOperation(operation(leaseRequest, 'DONE', { terminalResult: leaseReceipt }),
    MODEL_ID).terminalResult.identity.keyId).toBe(uuid(101));
});

test('operation phase nullability, evidence classification, identity binding, and revision fences are strict', () => {
  const createRequest = request('CREATE_CANDIDATE', { keyId: KEY_ID });
  const invalidOperations = [
    operation(createRequest, 'INTENT', { outcome: publicationOutcome(false, false, true, true) }),
    operation(createRequest, 'INTENT', { terminalResult: {} }),
    operation(createRequest, 'EXPORT_BOUND', { binding: binding() }),
    operation(createRequest, 'DONE'), operation(createRequest, 'DONE', {
      terminalResult: { opId: OP_ID, type: createRequest.type, code: 'C07C_PROVIDER_REFUSED',
        modelRevision: 0, identity: null, binding: null }
    }),
    operation(createRequest, 'CLEAN_FAILURE', { outcome: publicationOutcome(false, false, true, true) }),
    operation(createRequest, 'CLEAN_FAILURE', { outcome: publicationOutcome(false, true, true, true),
      terminalResult: { opId: OP_ID, type: createRequest.type, code: 'C07C_PROVIDER_REFUSED',
        modelRevision: 0, identity: null, binding: null } }),
    operation(createRequest, 'HOLD', { outcome: publicationOutcome(false, false, true, true) }),
    operation(createRequest, 'HOLD', { outcome: publicationOutcome(true, true, true, true) }),
    operation(createRequest, 'HOLD', { outcome: publicationOutcome(null, false, true, true),
      terminalResult: { opId: OP_ID, type: createRequest.type, code: 'C07C_PROVIDER_REFUSED',
        modelRevision: 0, identity: null, binding: null } }),
    operation(createRequest, 'UNKNOWN'),
    { ...operation(createRequest), opId: uuid(99) },
    { ...operation(createRequest), baseRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ...operation(createRequest), baseRevision: 1 },
    { ...operation(createRequest), secret: 'sentinel' }
  ];
  for (const value of invalidOperations) expectLifecycleError(
    () => parseOperation(value, MODEL_ID), 'STORE_CORRUPT');

  const published = makePublishedFixture();
  const exportRequest = request('EXPORT_RECOVERY', { keyId: uuid(101), exportId: EXPORT_ID },
    uuid(9301), published.exportRequestRevision);
  const result = makeReceipt(exportRequest, published.snapshot, 'C07C_DONE');
  for (const field of ['modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration', 'exportId',
    'exportGeneration', 'descriptorVersion', 'descriptorSha256']) {
    const changed = { ...result, binding: { ...result.binding } };
    changed.binding[field] = field === 'purpose' ? 'restic' :
      ['fingerprint', 'descriptorSha256'].includes(field) ? digest(999) :
        ['keyGeneration', 'exportGeneration', 'descriptorVersion'].includes(field)
          ? published.binding[field] + 1 : uuid(999);
    const invalid = operation(exportRequest, 'DONE', { binding: published.binding, terminalResult: changed });
    expectLifecycleError(() => parseOperation(invalid, MODEL_ID), 'STORE_CORRUPT');
  }
});

test('operation terminal classifications reject malformed receipts and enforce phase-specific exports', () => {
  const createRequest = request('CREATE_CANDIDATE', { keyId: KEY_ID });
  const validIdentity = { modelId: MODEL_ID, purpose: PURPOSE, keyId: KEY_ID, fingerprint: digest(101) };
  const terminal = { opId: OP_ID, type: 'CREATE_CANDIDATE', code: 'C07C_DONE', modelRevision: 1,
    identity: validIdentity, binding: null };
  const invalidTerminals = [
    { ...terminal, opId: uuid(2) }, { ...terminal, type: 'REPORT_LOST' },
    { ...terminal, code: 'C07C_UNKNOWN' }, { ...terminal, modelRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ...terminal, identity: null },
    { ...terminal, identity: { ...validIdentity, keyId: uuid(102) } },
    { ...terminal, identity: { ...validIdentity, fingerprint: 'bad' } }
  ];
  for (const result of invalidTerminals) expectLifecycleError(() => parseOperation(
    operation(createRequest, 'DONE', { terminalResult: result }), MODEL_ID), 'STORE_CORRUPT');

  const activateRequest = request('ACTIVATE_CANDIDATE', { keyId: KEY_ID });
  expectLifecycleError(() => parseOperation(operation(activateRequest, 'DONE', {
    terminalResult: { ...terminal, type: 'ACTIVATE_CANDIDATE', identity: validIdentity }
  }), MODEL_ID), 'STORE_CORRUPT');
  const refusalWithIdentity = { ...terminal, code: 'C07C_PROVIDER_REFUSED' };
  expectLifecycleError(() => parseOperation(operation(createRequest, 'CLEAN_FAILURE', {
    outcome: publicationOutcome(false, false, true, true), terminalResult: refusalWithIdentity
  }), MODEL_ID), 'STORE_CORRUPT');

  const ackRequest = request('ACK_EXPORT', { binding: binding({ modelId: uuid(2) }) });
  expectLifecycleError(() => parseOperation(operation(ackRequest), MODEL_ID), 'STORE_CORRUPT');
  const published = makePublishedFixture();
  const exportRequest = request('EXPORT_RECOVERY', { keyId: uuid(101), exportId: EXPORT_ID },
    uuid(9401), published.exportRequestRevision);
  expectLifecycleError(() => parseOperation(operation(exportRequest, 'EXPORT_BOUND'), MODEL_ID), 'STORE_CORRUPT');
  expectLifecycleError(() => parseOperation(operation(exportRequest, 'EXPORT_BOUND', {
    binding: published.binding, outcome: publicationOutcome(false, false, true, true)
  }), MODEL_ID), 'STORE_CORRUPT');
});

test('receipt domain rejects unpublished export, unacknowledged ACK, and impossible key roles', () => {
  const published = makePublishedFixture();
  const exportRequest = request('EXPORT_RECOVERY', { keyId: uuid(101), exportId: EXPORT_ID },
    uuid(9501), published.exportRequestRevision);
  const pendingSnapshot = snapshotFor(published.model, published.pending);
  expectLifecycleError(() => makeReceipt(exportRequest, pendingSnapshot, 'C07C_DONE'), 'INVALID_TRANSITION');
  const ackRequest = request('ACK_EXPORT', { binding: published.binding }, uuid(9502), published.state.revision);
  expectLifecycleError(() => makeReceipt(ackRequest, published.snapshot, 'C07C_DONE'), 'INVALID_TRANSITION');

  const active = activeFixture();
  expectLifecycleError(() => makeReceipt(request('CREATE_CANDIDATE', { keyId: uuid(999) }),
    active.snapshot, 'C07C_DONE'), 'INVALID_TRANSITION');
  expectLifecycleError(() => makeReceipt(request('CREATE_CANDIDATE', { keyId: uuid(101) }),
    active.snapshot, 'C07C_DONE'), 'INVALID_TRANSITION');
  const pendingState = register(active.model, active.state, 2);
  const pendingSnapshotForCandidate = snapshotFor(active.model, pendingState);
  expectLifecycleError(() => makeReceipt(request('ACTIVATE_CANDIDATE', { keyId: uuid(102) },
    uuid(9503), pendingState.revision), pendingSnapshotForCandidate, 'C07C_DONE'), 'INVALID_TRANSITION');
  expectLifecycleError(() => makeReceipt(request('CANCEL_CANDIDATE', { keyId: uuid(101) },
    uuid(9504), active.state.revision), active.snapshot, 'C07C_DONE'), 'INVALID_TRANSITION');
  expectLifecycleError(() => makeReceipt(request('REPORT_LOST', { keyId: uuid(101) },
    uuid(9505), active.state.revision), active.snapshot, 'C07C_DONE'), 'INVALID_TRANSITION');
  expectLifecycleError(() => makeReceipt(request('REPORT_LOST', { keyId: uuid(999) }),
    active.snapshot, 'C07C_DONE'), 'INVALID_TRANSITION');
});

test('operation nested admission rejects hostile records and cross-model identities without touching traps', () => {
  const createRequest = request('CREATE_CANDIDATE', { keyId: KEY_ID });
  const invalidIdentity = { opId: OP_ID, type: 'CREATE_CANDIDATE', code: 'C07C_DONE', modelRevision: 1,
    identity: { modelId: uuid(2), purpose: PURPOSE, keyId: KEY_ID, fingerprint: digest(101) }, binding: null };
  expectLifecycleError(() => parseOperation(operation(createRequest, 'DONE', {
    terminalResult: invalidIdentity
  }), MODEL_ID), 'STORE_CORRUPT');
  let getterCalls = 0;
  const hostileRequest = {};
  Object.defineProperty(hostileRequest, 'opId', { enumerable: true, get() { getterCalls++; throw new Error('secret'); } });
  const accessorOperation = operation(createRequest);
  Object.defineProperty(accessorOperation, 'phase', { enumerable: true, get() { getterCalls++; throw new Error('secret'); } });
  let traps = 0;
  const proxyOperation = new Proxy(operation(createRequest), {
    getPrototypeOf() { traps++; throw new Error('operation proxy'); }
  });
  const nestedProxy = new Proxy(createRequest, { ownKeys() { traps++; throw new Error('request proxy'); } });
  const hostileOperation = { opId: OP_ID, request: hostileRequest, phase: 'INTENT',
    baseRevision: 0, binding: null, outcome: null, terminalResult: null };
  expectLifecycleError(() => parseOperation(accessorOperation, MODEL_ID), 'STORE_CORRUPT');
  expectLifecycleError(() => parseOperation(proxyOperation, MODEL_ID), 'STORE_CORRUPT');
  expectLifecycleError(() => parseOperation(operation(nestedProxy), MODEL_ID), 'STORE_CORRUPT');
  expectLifecycleError(() => parseOperation(hostileOperation, MODEL_ID), 'STORE_CORRUPT');
  expect(getterCalls).toBe(0);
  expect(traps).toBe(0);
});

test('exports are frozen and expose only the specified shared contract names', () => {
  expect(Object.keys(contract)).toEqual(['readRecord', 'parseRequest', 'parseLease', 'parseStatusQuery',
    'parseOutcome', 'parseHead', 'parseOperation', 'makeReceipt', 'lifecycleError',
    'getLifecycleFailure', 'LIMITS']);
  expect(Object.isFrozen(contract)).toBe(true);
});
