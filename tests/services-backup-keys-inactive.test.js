'use strict';

const { createBackupKeysService } = require('../lib/services/backup-keys');
const { makeBackupKeyOwnerFixture, uuid } = require('./helpers/backup-key-owner-fixtures');
const { makeRecoveryArtifact } = require('./helpers/backup-managed-owner-test-harness');
const realCrypto = require('node:crypto');
const { createStandaloneRecoveryConfirmation } = require('../lib/backup-key-owner-confirmation');

const fixtures = [];
const services = [];

function fixture(options) {
  const value = makeBackupKeyOwnerFixture(options);
  fixtures.push(value);
  return value;
}

function service(value, overrides = {}) {
  const result = createBackupKeysService({ ...value.serviceDependencies(), ...overrides });
  services.push(result);
  return result;
}

function fixedFs(calls) {
  return Object.fromEntries(['openSync', 'fstatSync', 'lstatSync', 'realpathSync', 'closeSync', 'mkdirSync']
    .map(name => [name, jest.fn(() => { calls.push(name); throw new Error('inactive filesystem accessed'); })]));
}

function getterCrypto(reads, calls) {
  const provider = {};
  for (const name of ['randomBytes', 'createHash', 'randomUUID']) {
    Object.defineProperty(provider, name, {
      enumerable: true,
      get() {
        reads.push(name);
        return jest.fn(() => { calls.push(name); throw new Error('inactive crypto accessed'); });
      }
    });
  }
  return provider;
}

async function confirmedOperate(value, req, action) {
  req.body = { request: action, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request: action, grant: confirmation.grant };
  return value.service.operate(req, req.body);
}

async function confirmedGrant(value, req, action) {
  req.body = { request: action, password: 'fixture-owner-password' };
  const result = await value.service.confirm(req, req.body);
  return result.grant;
}

async function prepareActiveKey(value, req, base = 8200) {
  await confirmedOperate(value, req, { opId: uuid(base), expectedRevision: 0, type: 'INITIALIZE' });
  await confirmedOperate(value, req, { opId: uuid(base + 1), expectedRevision: 0,
    type: 'CREATE_CANDIDATE', keyId: uuid(base + 2) });
  const exported = await confirmedOperate(value, req, { opId: uuid(base + 3), expectedRevision: 1,
    type: 'EXPORT_RECOVERY', keyId: uuid(base + 2), exportId: uuid(base + 4) });
  await confirmedOperate(value, req, { opId: uuid(base + 5), expectedRevision: 3,
    type: 'ACK_EXPORT', binding: exported.binding });
  await confirmedOperate(value, req, { opId: uuid(base + 6), expectedRevision: 4,
    type: 'ACTIVATE_CANDIDATE', keyId: uuid(base + 2) });
  return value.service.status(req);
}

afterEach(async () => {
  for (const value of services.splice(0)) value.close();
  for (const value of fixtures.splice(0)) await value.close();
});

test('standalone confirmation refuses new buckets at capacity', () => {
  const store = createStandaloneRecoveryConfirmation({ crypto: realCrypto, now: () => 1000 });
  for (let i = 0; i < 1024; i++) {
    expect(store.admit({ userId: uuid(100_000 + i), sessionId: uuid(200_000 + i), authorityRevision: 0 },
      `generated-ip-${i}`)).toBe(true);
  }
  expect(store.admit({ userId: uuid(300_000), sessionId: uuid(300_001), authorityRevision: 0 },
    'generated-extra-ip')).toBeNull();
  store.close();
});

test('disabled standalone recovery is owner-confirmed, single-use, bounded, and storage-free', async () => {
  const value = fixture({ enabled: false });
  const calls = [];
  const inactive = service(value, { Database: null, crypto: realCrypto, fs: fixedFs(calls) });
  const req = value.request();
  const material = realCrypto.randomBytes(32).toString('base64url');
  const artifact = makeRecoveryArtifact(material);
  const binding = { jobId: uuid(9901), sha256: 'b'.repeat(64), phase: 'preview' };
  const action = { opId: uuid(9902), expectedRevision: 0, type: 'RESTORE_MATERIAL',
    ...binding, sourceSha256: artifact.sha256 };
  const body = { request: action, password: 'fixture-owner-password' };
  const grant = await inactive.confirm(req, body);
  expect(body).not.toHaveProperty('password');
  req.body = { recoveryFile: artifact.text, keyConfirmation: { request: action, grant: grant.grant } };
  let retained;
  await inactive.withRestoreMaterial(req, binding, bytes => {
    retained = bytes;
    expect(bytes.toString()).toBe(material);
    expect(bytes).toHaveLength(43);
  });
  expect(retained.every(byte => byte === 0)).toBe(true);
  expect(req.body).toEqual({});
  req.body = { recoveryFile: artifact.text, keyConfirmation: { request: action, grant: grant.grant } };
  await expect(inactive.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');
  for (const request of [{ ...action, expectedRevision: 1 }, { opId: uuid(9903), expectedRevision: 0, type: 'INITIALIZE' }]) {
    await expect(inactive.confirm(req, { request, password: 'fixture-owner-password' }))
      .rejects.toHaveProperty('code', 'BACKUP_KEY_MANAGEMENT_DISABLED');
  }
  const absent = service(value, { Database: null, crypto: null });
  await expect(absent.confirm(req, { request: action, password: 'fixture-owner-password' }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_MANAGEMENT_DISABLED');
  req.body = { recoveryFile: artifact.text, keyConfirmation: { request: action, grant: grant.grant } };
  await expect(absent.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_MANAGEMENT_DISABLED');
  req.body = { recoveryFile: artifact.text, keyConfirmation: { request: {}, grant: grant.grant } };
  await expect(inactive.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_MANAGEMENT_DISABLED');
  const fresh = service(value, { Database: null, crypto: realCrypto });
  req.body = { recoveryFile: artifact.text, keyConfirmation: { request: action, grant: grant.grant } };
  await expect(fresh.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');
  const denied = value.request({ authDenied: true });
  await expect(inactive.confirm(denied, { request: action, password: 'fixture-owner-password' }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  value.state.live = false;
  await expect(inactive.confirm(req, { request: action, password: 'fixture-owner-password' }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  value.state.live = true;
  for (let i = 1; i < 40; i++) {
    await inactive.confirm(req, { request: action, password: 'fixture-owner-password' });
  }
  await expect(inactive.confirm(req, { request: action, password: 'fixture-owner-password' }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRM_RATE_LIMITED');
  expect(calls).toEqual([]);
});

test('disabled and not-configured services accept absent inactive providers without touching them', () => {
  const disabled = fixture({ enabled: false });
  const reads = [];
  const calls = [];
  const crypto = getterCrypto(reads, calls);
  const database = jest.fn(() => { calls.push('Database'); throw new Error('inactive database accessed'); });
  const fs = fixedFs(calls);
  const deps = disabled.serviceDependencies();
  const providers = [
    { Database: null, crypto: null },
    { Database: undefined, crypto: undefined },
    { Database: null, crypto },
    { Database: undefined, crypto },
    { Database: database, crypto: null },
    { Database: database, crypto: undefined }
  ];

  for (const pair of providers) {
    const verifyPassword = jest.fn();
    const inactive = service(disabled, { ...pair, fs, verifyPassword });
    expect(inactive.status(disabled.request())).toMatchObject({ enabled: false, state: 'disabled',
      revision: null, keys: [], exports: [], operations: [] });
    expect(inactive.close()).toBeUndefined();
    expect(verifyPassword).not.toHaveBeenCalled();
  }

  const notConfigured = fixture({ env: { BACKUP_KEY_MANAGEMENT_ENABLED: 'true' } });
  const unavailable = service(notConfigured, { Database: undefined, crypto: undefined, fs });
  expect(unavailable.status(notConfigured.request())).toMatchObject({ enabled: false,
    state: 'not-configured', modelId: null, revision: null, keys: [], exports: [], operations: [] });
  unavailable.close();

  expect(reads).toEqual([]);
  expect(calls).toEqual([]);
  expect(database).not.toHaveBeenCalled();
  expect(Object.values(fs).every(method => method.mock.calls.length === 0)).toBe(true);
});

test('disabled management refuses managed operations before effects and preserves legacy passphrase restore', async () => {
  const value = fixture({ enabled: false });
  const reads = [];
  const calls = [];
  const crypto = getterCrypto(reads, calls);
  const Database = jest.fn(() => { calls.push('Database'); throw new Error('inactive database accessed'); });
  const fs = fixedFs(calls);
  const verifyPassword = jest.fn();
  const inactive = service(value, { Database, crypto, fs, verifyPassword });
  const req = value.request();
  const binding = { jobId: '00000000-0000-4000-8000-000000008140', sha256: 'b'.repeat(64), phase: 'apply' };
  const selection = { mode: 'managed-key', modelId: '00000000-0000-4000-8000-000000008145',
    keyId: '00000000-0000-4000-8000-000000008141', fingerprint: 'a'.repeat(64), expectedRevision: 0 };
  const action = { opId: '00000000-0000-4000-8000-000000008142', expectedRevision: 0, type: 'INITIALIZE' };

  req.body = { request: action, password: 'fixture-only-password' };
  await expect(inactive.confirm(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_MANAGEMENT_DISABLED');
  expect(Object.hasOwn(req.body, 'password')).toBe(false);

  req.body = { request: action, grant: 'fixture-only-grant' };
  await expect(inactive.operate(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_MANAGEMENT_DISABLED');
  expect(Object.hasOwn(req.body, 'grant')).toBe(false);

  req.params = { exportId: '00000000-0000-4000-8000-000000008143' };
  req.body = { request: action, grant: 'fixture-only-grant' };
  await expect(inactive.download(req, req.body, () => { calls.push('download consumer'); }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_MANAGEMENT_DISABLED');
  expect(Object.hasOwn(req.body, 'grant')).toBe(false);

  expect(() => inactive.selectExport(req, selection)).toThrow('BACKUP_KEY_MANAGEMENT_DISABLED');
  await expect(inactive.withExportMaterial(null, selection, '00000000-0000-4000-8000-000000008144',
    () => { calls.push('export consumer'); })).rejects.toHaveProperty('code', 'BACKUP_KEY_MANAGEMENT_DISABLED');

  req.body = { managedKey: selection, keyConfirmation: { request: action, grant: 'fixture-only-grant' } };
  await expect(inactive.withRestoreMaterial(req, binding, () => { calls.push('managed consumer'); }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_MANAGEMENT_DISABLED');
  expect(Object.hasOwn(req.body, 'managedKey')).toBe(false);
  expect(Object.hasOwn(req.body, 'keyConfirmation')).toBe(false);

  req.body = { recoveryFile: 'fixture recovery text', keyConfirmation: { request: action, grant: 'fixture-only-grant' } };
  await expect(inactive.withRestoreMaterial(req, binding, () => { calls.push('recovery consumer'); }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_MANAGEMENT_DISABLED');
  expect(Object.hasOwn(req.body, 'recoveryFile')).toBe(false);
  expect(Object.hasOwn(req.body, 'keyConfirmation')).toBe(false);

  req.body = { passphrase: ' exact fixture passphrase ' };
  let retained;
  await expect(inactive.withRestoreMaterial(req, binding, bytes => {
    retained = bytes;
    expect(bytes.toString('utf8')).toBe(' exact fixture passphrase ');
  })).resolves.toBeUndefined();
  expect(Object.hasOwn(req.body, 'passphrase')).toBe(false);
  expect(retained.every(byte => byte === 0)).toBe(true);

  value.state.live = false;
  req.body = { passphrase: 'must not reach consumer' };
  await expect(inactive.withRestoreMaterial(req, binding, () => { calls.push('revoked consumer'); }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  expect(Object.hasOwn(req.body, 'passphrase')).toBe(false);
  value.state.live = true;

  const denied = value.request({ authDenied: true });
  expect(() => inactive.status(denied)).toThrow('BACKUP_KEY_OWNER_REQUIRED');
  expect(reads).toEqual([]);
  expect(calls).toEqual([]);
  expect(Database).not.toHaveBeenCalled();
  expect(verifyPassword).not.toHaveBeenCalled();
  expect(Object.values(fs).every(method => method.mock.calls.length === 0)).toBe(true);
  inactive.close();
});

test('not-configured operations strip credentials and do not touch inactive providers', async () => {
  const value = fixture({ env: { BACKUP_KEY_MANAGEMENT_ENABLED: 'true' } });
  const reads = [];
  const calls = [];
  const inactive = service(value, { Database: undefined, crypto: getterCrypto(reads, calls), fs: fixedFs(calls) });
  const req = value.request({ body: {
    request: { opId: '00000000-0000-4000-8000-000000008150', expectedRevision: 0, type: 'INITIALIZE' },
    password: 'fixture-only-password'
  } });
  await expect(inactive.confirm(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_NOT_CONFIGURED');
  expect(Object.hasOwn(req.body, 'password')).toBe(false);
  req.body = { recoveryFile: 'invalid', keyConfirmation: { request: {}, grant: 'x' } };
  await expect(inactive.withRestoreMaterial(req, { jobId: uuid(8150), sha256: 'b'.repeat(64), phase: 'preview' }, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_NOT_CONFIGURED');
  expect(reads).toEqual([]);
  expect(calls).toEqual([]);
});

test('inactive services still validate the branded configuration and core dependency ports', () => {
  const value = fixture({ enabled: false });
  const dependencies = value.serviceDependencies();
  const forgedConfig = Object.freeze({ ...dependencies.config });
  const accessor = { ...dependencies };
  let getterCalls = 0;
  Object.defineProperty(accessor, 'crypto', { enumerable: true, get() { getterCalls++; return null; } });

  const invalid = [
    null,
    [],
    { ...dependencies, unexpected: true },
    new Proxy(dependencies, {}),
    accessor,
    { ...dependencies, config: forgedConfig },
    { ...dependencies, fs: null },
    { ...dependencies, fs: new Proxy({}, {}) },
    { ...dependencies, now: null },
    { ...dependencies, now: new Proxy(() => 0, {}) },
    { ...dependencies, getOwner: null },
    { ...dependencies, getOwner: new Proxy(() => null, {}) },
    { ...dependencies, isOwnerLive: null },
    { ...dependencies, verifyPassword: null },
    { ...dependencies, verifyPassword: new Proxy(() => null, {}) }
  ];
  for (const dependenciesValue of invalid) {
    expect(() => createBackupKeysService(dependenciesValue)).toThrow('BACKUP_KEY_INVALID_CONFIGURATION');
  }
  expect(getterCalls).toBe(0);
});

test('enabled services continue to reject invalid database and crypto providers', () => {
  const value = fixture();
  const dependencies = value.serviceDependencies();
  const invalidProviders = [
    { Database: null },
    { Database: undefined },
    { Database: new Proxy(() => {}, {}) },
    { crypto: null },
    { crypto: undefined },
    { crypto: {} },
    { crypto: new Proxy({}, {}) },
    { crypto: Object.defineProperty({}, 'randomBytes', { enumerable: true,
      get() { throw new Error('crypto provider getter failure'); } }) }
  ];
  for (const providerOverride of invalidProviders) {
    expect(() => createBackupKeysService({ ...dependencies, ...providerOverride }))
      .toThrow('BACKUP_KEY_INVALID_CONFIGURATION');
  }
});

test('restore settlement options reject malformed records without reading accessors', async () => {
  const value = fixture({ enabled: false });
  const reads = [];
  const accessor = {};
  Object.defineProperty(accessor, 'readSettlement', { enumerable: true, get() { reads.push('reader'); } });
  const warningAccessor = { readSettlement() {} };
  Object.defineProperty(warningAccessor, 'onAccountingUncertain', {
    enumerable: true, get() { reads.push('warning'); }
  });
  const nonEnumerable = {};
  Object.defineProperty(nonEnumerable, 'readSettlement', { value() {}, enumerable: false });
  const badOptions = [null, 1, [], new Proxy({ readSettlement() {} }, {}), {},
    { readSettlement() {}, unexpected: true }, accessor, nonEnumerable,
    { readSettlement: 1 }, { readSettlement: new Proxy(() => {}, {}) }, warningAccessor,
    { readSettlement() {}, onAccountingUncertain: 'not a function' },
    { readSettlement() {}, onAccountingUncertain: new Proxy(() => {}, {}) }];
  const binding = { jobId: uuid(8150), sha256: 'b'.repeat(64), phase: 'apply' };
  for (const options of badOptions) {
    const req = value.request({ body: { passphrase: 'fixture passphrase' } });
    await expect(value.service.withRestoreMaterial(req, binding, () => {}, options))
      .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
    expect(Object.hasOwn(req.body, 'passphrase')).toBe(false);
  }

  const validReq = value.request({ body: { passphrase: 'fixture passphrase' } });
  await expect(value.service.withRestoreMaterial(validReq, binding, () => {}, {
    readSettlement() { return { quiescent: true, cleanupComplete: true }; },
    onAccountingUncertain() {}
  })).resolves.toBeUndefined();
  expect(reads).toEqual([]);
});

test('confirmation rejects malformed and stale native proof without leaking passwords', async () => {
  const value = fixture();
  const req = value.request();
  const action = { opId: uuid(8151), expectedRevision: 0, type: 'INITIALIZE' };
  const malformedBodies = [null, new Proxy({}, {}), {},
    { request: action, password: 1 }, { request: action, password: 'x'.repeat(1025) }];
  for (const body of malformedBodies) {
    await expect(value.service.confirm(req, body)).rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
    const retainedPassword = body && typeof body === 'object' && !Array.isArray(body) && Object.hasOwn(body, 'password');
    expect(Boolean(retainedPassword)).toBe(false);
  }

  const actor = value.state.actor;
  const invalidNativeResults = [
    undefined,
    new Proxy({}, {}),
    { user: 'not an object', session: 0, authorityRevision: actor.authorityRevision },
    Object.defineProperty({ session: { id: actor.sessionId, userId: actor.userId },
      authorityRevision: actor.authorityRevision }, 'user', { enumerable: true, get() { throw new Error('proof getter'); } }),
    { user: null, session: null, authorityRevision: actor.authorityRevision },
    { user: { id: actor.userId }, session: null, authorityRevision: actor.authorityRevision },
    { user: { id: actor.userId }, session: { id: actor.sessionId, userId: '00000000-0000-4000-8000-000000008152' },
      authorityRevision: actor.authorityRevision },
    { user: { id: '00000000-0000-4000-8000-000000008153' },
      session: { id: actor.sessionId, userId: actor.userId }, authorityRevision: actor.authorityRevision },
    { user: { id: actor.userId }, session: { id: '00000000-0000-4000-8000-000000008154', userId: actor.userId },
      authorityRevision: actor.authorityRevision },
    { user: { id: actor.userId }, session: { id: actor.sessionId, userId: actor.userId },
      authorityRevision: actor.authorityRevision + 1 }
  ];
  for (const result of invalidNativeResults) {
    value.state.nativeOverride = result;
    const body = { request: action, password: 'fixture-owner-password' };
    await expect(value.service.confirm(req, body)).rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');
    expect(Object.hasOwn(body, 'password')).toBe(false);
  }
  value.state.nativeOverride = null;
  value.state.verifyHook = () => { throw new Error('injected verifier failure'); };
  const throwingVerifierBody = { request: action, password: 'fixture-only-password' };
  await expect(value.service.confirm(req, throwingVerifierBody))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');
  expect(Object.hasOwn(throwingVerifierBody, 'password')).toBe(false);
  value.state.verifyHook = null;

  const validBody = { request: action };
  Object.defineProperty(validBody, 'password', { value: 'fixture-owner-password', configurable: false,
    enumerable: true, writable: false });
  await expect(value.service.confirm(req, validBody)).rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  expect(Object.hasOwn(validBody, 'password')).toBe(true);
});

test('confirmation rate limits and normalizes a failing step-up without invoking it again', async () => {
  const value = fixture({ env: { BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS: '24' } });
  value.state.rejectPassword = true;
  const req = value.request();
  const action = { opId: uuid(8155), expectedRevision: 0, type: 'INITIALIZE' };
  for (let index = 0; index < 24; index += 1) {
    const body = { request: action, password: 'fixture-only-password' };
    await expect(value.service.confirm(req, body)).rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');
    expect(Object.hasOwn(body, 'password')).toBe(false);
  }
  const finalBody = { request: action, password: 'fixture-only-password' };
  await expect(value.service.confirm(req, finalBody)).rejects.toMatchObject({
    code: 'BACKUP_KEY_CONFIRM_RATE_LIMITED', retryAfter: 900
  });
  expect(Object.hasOwn(finalBody, 'password')).toBe(false);
  expect(value.state.verifyCalls).toBe(24);

  const invalidIpBody = { request: action, password: 'fixture-only-password' };
  await expect(value.service.confirm(value.request({ ip: '' }), invalidIpBody))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRM_RATE_LIMITED');
  expect(Object.hasOwn(invalidIpBody, 'password')).toBe(false);
});

test('managed restore consumes validated settlement records and contains warning callback failures', async () => {
  const value = fixture();
  const req = value.request();
  const status = await prepareActiveKey(value, req, 8210);
  const key = status.keys[0];
  const selection = { mode: 'managed-key', modelId: value.config.modelId, keyId: key.keyId,
    fingerprint: key.fingerprint, expectedRevision: status.revision };
  const selectionHash = require('node:crypto').createHash('sha256')
    .update(JSON.stringify(selection), 'utf8').digest('hex');

  async function restore(opNumber, jobNumber, options, use) {
    const binding = { jobId: uuid(jobNumber), sha256: 'c'.repeat(64), phase: 'apply' };
    const action = { opId: uuid(opNumber), expectedRevision: status.revision, type: 'RESTORE_MATERIAL',
      jobId: binding.jobId, sha256: binding.sha256, phase: binding.phase, sourceSha256: selectionHash };
    req.body = { request: action, password: 'fixture-owner-password' };
    const confirmation = await value.service.confirm(req, req.body);
    req.body = { managedKey: selection, keyConfirmation: { request: action, grant: confirmation.grant } };
    return value.service.withRestoreMaterial(req, binding, use, options);
  }

  const readSettlement = jest.fn(() => ({ quiescent: true, cleanupComplete: true }));
  await expect(restore(8230, 8231, { readSettlement }, () => {})).resolves.toBeUndefined();
  expect(readSettlement).toHaveBeenCalledTimes(1);

  const callbackError = new Error('fixture consumer failure');
  const notify = jest.fn(() => { throw new Error('fixture warning callback failure'); });
  const uncertainReadSettlement = jest.fn(() => ({ quiescent: false, cleanupComplete: false }));
  await expect(restore(8232, 8233, { readSettlement: uncertainReadSettlement,
    onAccountingUncertain: notify }, () => { throw callbackError; })).rejects.toBe(callbackError);
  expect(uncertainReadSettlement).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith({ code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' });
});

test('malformed runtime restore source records are stripped before any consumer can run', async () => {
  const value = fixture({ enabled: false });
  const req = value.request();
  const binding = { jobId: uuid(8240), sha256: 'd'.repeat(64), phase: 'preview' };
  const invalidSources = [
    {},
    { passphrase: 'fixture passphrase', recoveryFile: 'fixture recovery text' },
    { passphrase: 'fixture passphrase', keyConfirmation: null },
    { passphrase: 'fixture passphrase', managedKey: {} },
    { passphrase: 'fixture passphrase', recoveryFile: 'fixture recovery text', managedKey: {} }
  ];
  for (const body of invalidSources) {
    req.body = body;
    await expect(value.service.withRestoreMaterial(req, binding, () => {}))
      .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
    expect(Object.hasOwn(req.body, 'passphrase')).toBe(false);
    expect(Object.hasOwn(req.body, 'managedKey')).toBe(false);
    expect(Object.hasOwn(req.body, 'recoveryFile')).toBe(false);
    expect(Object.hasOwn(req.body, 'keyConfirmation')).toBe(false);
  }

  req.body = { managedKey: { mode: 'managed-key', modelId: uuid(8241), keyId: uuid(8242),
    fingerprint: 'e'.repeat(64), expectedRevision: 0 } };
  await expect(value.service.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');
  expect(Object.hasOwn(req.body, 'managedKey')).toBe(false);
});

test('enabled operation envelopes and grants are validated before lifecycle storage access', async () => {
  const value = fixture();
  const req = value.request();
  const action = { opId: uuid(8250), expectedRevision: 0, type: 'INITIALIZE' };
  const malformed = { request: action, grant: 7 };
  await expect(value.service.operate(req, malformed)).rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  expect(Object.hasOwn(malformed, 'grant')).toBe(false);

  const unissuedGrant = { request: action, grant: 'A'.repeat(43) };
  await expect(value.service.operate(req, unissuedGrant))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');
  expect(Object.hasOwn(unissuedGrant, 'grant')).toBe(false);

  const closed = service(value, {});
  closed.close();
  const closedBody = { request: action, grant: 'fixture-only-grant' };
  await expect(closed.operate(req, closedBody)).rejects.toHaveProperty('code', 'C07C_CLOSED');
  expect(Object.hasOwn(closedBody, 'grant')).toBe(false);
});

test('managed restore rejects invalid callbacks and removes restore material on closed services', async () => {
  const value = fixture({ enabled: false });
  const req = value.request({ body: { passphrase: 'fixture passphrase' } });
  const binding = { jobId: uuid(8260), sha256: 'f'.repeat(64), phase: 'preview' };
  await expect(value.service.withRestoreMaterial(req, binding, null))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  expect(Object.hasOwn(req.body, 'passphrase')).toBe(false);

  const closed = service(value, { Database: undefined, crypto: undefined });
  closed.close();
  req.body = { passphrase: 'fixture passphrase' };
  await expect(closed.withRestoreMaterial(req, binding, () => {})).rejects.toHaveProperty('code', 'C07C_CLOSED');
  expect(Object.hasOwn(req.body, 'passphrase')).toBe(false);
});

test('download input, authority, revision and export-binding failures are rejected before material use', async () => {
  const value = fixture();
  const req = value.request();
  const status = await prepareActiveKey(value, req, 8270);
  const exported = status.exports[0];
  const binding = { modelId: exported.modelId, purpose: exported.purpose, keyId: exported.keyId,
    fingerprint: exported.fingerprint, keyGeneration: exported.keyGeneration, exportId: exported.exportId,
    exportGeneration: exported.exportGeneration, descriptorVersion: exported.descriptorVersion,
    descriptorSha256: exported.descriptorSha256 };
  let uses = 0;

  await expect(value.service.download(req, null, () => { uses++; }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');

  const wrongType = { request: { opId: uuid(8280), expectedRevision: status.revision, type: 'INITIALIZE' }, grant: 'A'.repeat(43) };
  await expect(value.service.download(req, wrongType, () => { uses++; }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  expect(Object.hasOwn(wrongType, 'grant')).toBe(false);

  const wrongParamsRequest = { opId: uuid(8281), expectedRevision: status.revision,
    type: 'DOWNLOAD_RECOVERY', binding };
  req.params = { exportId: uuid(8282) };
  const wrongParams = { request: wrongParamsRequest, grant: 'A'.repeat(43) };
  await expect(value.service.download(req, wrongParams, () => { uses++; }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  expect(Object.hasOwn(wrongParams, 'grant')).toBe(false);

  req.params = { exportId: binding.exportId };
  const invalidGrantRequest = { opId: uuid(8283), expectedRevision: status.revision,
    type: 'DOWNLOAD_RECOVERY', binding };
  const invalidGrant = { request: invalidGrantRequest, grant: 'A'.repeat(43) };
  await expect(value.service.download(req, invalidGrant, () => { uses++; }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');
  expect(Object.hasOwn(invalidGrant, 'grant')).toBe(false);

  const staleRequest = { opId: uuid(8284), expectedRevision: status.revision + 1,
    type: 'DOWNLOAD_RECOVERY', binding };
  const staleGrant = await confirmedGrant(value, req, staleRequest);
  await expect(value.service.download(req, { request: staleRequest, grant: staleGrant }, () => { uses++; }))
    .rejects.toHaveProperty('code', 'C07C_REVISION_MISMATCH');

  const mismatchedBinding = { ...binding, descriptorSha256: '9'.repeat(64) };
  const mismatchedRequest = { opId: uuid(8285), expectedRevision: status.revision,
    type: 'DOWNLOAD_RECOVERY', binding: mismatchedBinding };
  const mismatchedGrant = await confirmedGrant(value, req, mismatchedRequest);
  await expect(value.service.download(req, { request: mismatchedRequest, grant: mismatchedGrant }, () => { uses++; }))
    .rejects.toHaveProperty('code', 'C07C_INVALID_TRANSITION');

  const invalidCallbackGrant = await confirmedGrant(value, req, {
    opId: uuid(8286), expectedRevision: status.revision, type: 'DOWNLOAD_RECOVERY', binding
  });
  await expect(value.service.download(req, { request: { opId: uuid(8286), expectedRevision: status.revision,
    type: 'DOWNLOAD_RECOVERY', binding }, grant: invalidCallbackGrant }, null))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  expect(uses).toBe(0);

  const closed = service(value, {});
  closed.close();
  const closedBody = { request: invalidGrantRequest, grant: 'fixture-only-grant' };
  await expect(closed.download(req, closedBody, () => {})).rejects.toHaveProperty('code', 'C07C_CLOSED');
  expect(Object.hasOwn(closedBody, 'grant')).toBe(false);
});

test('export authority cannot be used with a stale revision', async () => {
  const value = fixture();
  const req = value.request();
  const status = await prepareActiveKey(value, req, 8290);
  const active = status.keys[0];
  const stale = { mode: 'managed-key', modelId: value.config.modelId, keyId: active.keyId,
    fingerprint: active.fingerprint, expectedRevision: status.revision + 1 };
  expect(() => value.service.selectExport(req, stale)).toThrow('C07C_REVISION_MISMATCH');

  const current = { ...stale, expectedRevision: status.revision };
  const selected = value.service.selectExport(req, current);
  await confirmedOperate(value, req, { opId: uuid(8301), expectedRevision: status.revision,
    type: 'REPORT_LOST', keyId: active.keyId });
  await expect(value.service.withExportMaterial(selected.authority, current, uuid(8300), () => {}))
    .rejects.toHaveProperty('code', 'C07C_REVISION_MISMATCH');
});

test('owner-port exceptions remain fail-closed and recovery status hides database faults', async () => {
  const disabled = fixture({ enabled: false });
  const throwingOwner = service(disabled, { getOwner() { throw new Error('injected owner-port fault'); } });
  expect(() => throwingOwner.status(disabled.request())).toThrow('BACKUP_KEY_OWNER_REQUIRED');
  for (const actor of [Object.create({ inherited: true }), { userId: uuid(8320), sessionId: uuid(8321) },
    { userId: uuid(8320), sessionId: uuid(8321), authorityRevision: 7, extra: true }]) {
    const invalidOwner = service(disabled, { getOwner: () => actor });
    expect(() => invalidOwner.status(disabled.request())).toThrow('BACKUP_KEY_OWNER_REQUIRED');
  }

  const toggle = { fail: false };
  const value = fixture({ DatabaseFactory(NativeDatabase) {
    return function ToggleDatabase(...args) {
      const database = new NativeDatabase(...args);
      const prepare = database.prepare.bind(database);
      database.prepare = (...prepareArgs) => {
        if (toggle.fail) throw new Error('injected database statement fault');
        return prepare(...prepareArgs);
      };
      return database;
    };
  } });
  const req = value.request();
  await confirmedOperate(value, req, { opId: uuid(8310), expectedRevision: 0, type: 'INITIALIZE' });
  toggle.fail = true;
  expect(value.service.status(req)).toMatchObject({ state: 'recovery-required', recoveryRequired: true });
  const action = { opId: uuid(8311), expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: uuid(8312) };
  const grant = await confirmedGrant(value, req, action);
  await expect(value.service.operate(req, { request: action, grant }))
    .rejects.toHaveProperty('code', 'C07C_UNSETTLED');
});

test('grant capacity is bounded even when fresh Owner identities exhaust admission buckets separately', async () => {
  const value = fixture();
  const actors = new Map();
  const serviceWithRotatingOwners = service(value, {
    getOwner(req) { return req.actor; },
    isOwnerLive() { return true; },
    verifyPassword({ sessionId }) {
      const actor = actors.get(sessionId);
      return actor && { user: { id: actor.userId },
        session: { id: actor.sessionId, userId: actor.userId }, authorityRevision: actor.authorityRevision };
    }
  });

  for (let index = 0; index < 256; index += 1) {
    const actor = { userId: uuid(30_000 + index), sessionId: uuid(40_000 + index), authorityRevision: 7 };
    actors.set(actor.sessionId, actor);
    const req = value.request({ actor, ip: `198.51.${Math.floor(index / 254)}.${(index % 254) + 1}` });
    const body = { request: { opId: uuid(50_000 + index), expectedRevision: 0, type: 'INITIALIZE' },
      password: 'fixture-owner-password' };
    await expect(serviceWithRotatingOwners.confirm(req, body)).resolves.toHaveProperty('grant');
  }

  const actor = { userId: uuid(60_000), sessionId: uuid(60_001), authorityRevision: 7 };
  actors.set(actor.sessionId, actor);
  const req = value.request({ actor, ip: '198.51.9.9' });
  const body = { request: { opId: uuid(60_002), expectedRevision: 0, type: 'INITIALIZE' },
    password: 'fixture-owner-password' };
  await expect(serviceWithRotatingOwners.confirm(req, body))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRM_CAPACITY');
  expect(Object.hasOwn(body, 'password')).toBe(false);
});
