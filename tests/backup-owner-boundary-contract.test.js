'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { createBackupKeysService } = require('../lib/services/backup-keys');
const { makeBackupKeyOwnerFixture, uuid } = require('./helpers/backup-key-owner-fixtures');

const fixtures = [];
const additionalServices = [];
const INITIALIZE = Object.freeze({ opId: uuid(95001), expectedRevision: 0, type: 'INITIALIZE' });
const RESTORE = Object.freeze({ jobId: uuid(95002), sha256: 'a'.repeat(64), phase: 'preview' });

function fixture(options) {
  const value = makeBackupKeyOwnerFixture(options);
  fixtures.push(value);
  return value;
}

function withPorts(value, overrides) {
  const service = createBackupKeysService({ ...value.serviceDependencies(), ...overrides });
  additionalServices.push(service);
  return service;
}

async function confirmed(service, req, action) {
  const result = await service.confirm(req, { request: action, password: 'fixture-owner-password' });
  return service.operate(req, { request: action, grant: result.grant });
}

async function activeKey(value, service = value.service) {
  const req = value.request();
  await confirmed(service, req, INITIALIZE);
  await confirmed(service, req, { opId: uuid(95003), expectedRevision: 0,
    type: 'CREATE_CANDIDATE', keyId: uuid(95004) });
  const published = await confirmed(service, req, { opId: uuid(95005), expectedRevision: 1,
    type: 'EXPORT_RECOVERY', keyId: uuid(95004), exportId: uuid(95006) });
  await confirmed(service, req, { opId: uuid(95007), expectedRevision: 3,
    type: 'ACK_EXPORT', binding: published.binding });
  await confirmed(service, req, { opId: uuid(95008), expectedRevision: 4,
    type: 'ACTIVATE_CANDIDATE', keyId: uuid(95004) });
  const status = service.status(req);
  return { req, published, selection: { mode: 'managed-key', modelId: status.modelId,
    keyId: status.keys[0].keyId, fingerprint: status.keys[0].fingerprint,
    expectedRevision: status.revision } };
}

afterEach(async () => {
  for (const service of additionalServices.splice(0)) await service.close();
  for (const value of fixtures.splice(0)) await value.close();
});

test('Owner resolution errors and non-data actor records fail before verification or storage effects', async () => {
  const value = fixture();
  const actors = [null, [], Object.create({}), { userId: uuid(1), sessionId: uuid(2), authorityRevision: -1 },
    { userId: uuid(1), sessionId: uuid(2), authorityRevision: 0, extra: true },
    { userId: uuid(1), sessionId: uuid(2), authorityRevision: 0, [Symbol('extra')]: true }];
  const accessor = { userId: uuid(1), sessionId: uuid(2) };
  let getterCalls = 0;
  Object.defineProperty(accessor, 'authorityRevision', { enumerable: true, get() { getterCalls++; return 0; } });
  actors.push(accessor, new Proxy({}, {}));
  for (const actor of actors) {
    const service = withPorts(value, { getOwner: () => actor });
    expect(() => service.status(value.request())).toThrow('BACKUP_KEY_OWNER_REQUIRED');
  }
  const throwing = withPorts(value, { getOwner: () => { throw new Error('injected authority read failure'); } });
  await expect(throwing.confirm(value.request(), { request: INITIALIZE, password: 'fixture-owner-password' }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  expect(getterCalls).toBe(0);
  expect(value.state.verifyCalls).toBe(0);
  expect(fs.existsSync(`${value.authDir}/backup-keys`)).toBe(false);
});

test('confirmation envelope and verifier failures stay fixed and consume no provider work', async () => {
  const value = fixture();
  const invalidBodies = [null, [], new Proxy({}, {}), Object.create({ password: 'inherited' }),
    { request: INITIALIZE, password: 1 }, { request: INITIALIZE, password: 'x'.repeat(1025) },
    { request: INITIALIZE, password: 'fixture-owner-password', extra: true },
    { request: { ...INITIALIZE, type: 'LEASE_ENCRYPT', keyId: uuid(1) }, password: 'fixture-owner-password' }];
  const accessor = { request: INITIALIZE };
  let getterCalls = 0;
  Object.defineProperty(accessor, 'password', { enumerable: true, get() { getterCalls++; return 'unused'; } });
  invalidBodies.push(accessor);
  for (const body of invalidBodies) {
    await expect(value.service.confirm(value.request(), body)).rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  }
  expect(getterCalls).toBe(0);
  expect(value.state.verifyCalls).toBe(0);
  const failingVerifier = withPorts(value, { verifyPassword: () => { throw new Error('injected verifier failure'); } });
  await expect(failingVerifier.confirm(value.request(), { request: INITIALIZE, password: 'fixture-owner-password' }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');
  expect(fs.existsSync(value.deliveryRoot)).toBe(false);
});

test('non-configurable credential fields are cleared when writable and refused safely when immutable', async () => {
  const value = fixture();
  const body = { request: INITIALIZE };
  Object.defineProperty(body, 'password', { value: 'fixture-owner-password', enumerable: true,
    configurable: false, writable: true });
  const result = await value.service.confirm(value.request(), body);
  expect(typeof result.grant).toBe('string');
  expect(body.password === undefined).toBe(true);
  const frozen = Object.freeze({ request: INITIALIZE, password: 'fixture-owner-password' });
  const before = value.state.verifyCalls;
  await expect(value.service.confirm(value.request(), frozen)).rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  expect(value.state.verifyCalls).toBe(before);
  const badGrant = { request: INITIALIZE };
  Object.defineProperty(badGrant, 'grant', { value: 'invalid-grant', enumerable: true,
    configurable: false, writable: true });
  await expect(value.service.operate(value.request(), badGrant)).rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');
  expect(badGrant.grant === undefined).toBe(true);
  expect(fs.existsSync(`${value.authDir}/backup-lifecycle`)).toBe(false);
});

test('closed asynchronous APIs clear their mutable credentials without calling consumers', async () => {
  const value = fixture();
  value.service.close();
  const req = value.request();
  let consumers = 0;
  const operationBody = { request: INITIALIZE, grant: 'discarded-credential' };
  await expect(value.service.operate(req, operationBody)).rejects.toHaveProperty('code', 'C07C_CLOSED');
  expect(Object.hasOwn(operationBody, 'grant')).toBe(false);
  const downloadBody = { request: INITIALIZE, grant: 'discarded-credential' };
  await expect(value.service.download(req, downloadBody, () => { consumers++; })).rejects.toHaveProperty('code', 'C07C_CLOSED');
  expect(Object.hasOwn(downloadBody, 'grant')).toBe(false);
  req.body = { passphrase: 'discarded-material', recoveryFile: 'discarded-file', keyConfirmation: {} };
  await expect(value.service.withRestoreMaterial(req, RESTORE, () => { consumers++; }))
    .rejects.toHaveProperty('code', 'C07C_CLOSED');
  expect(Object.keys(req.body)).toEqual([]);
  expect(consumers).toBe(0);
});

test('operation-only and delivery-only entry points reject the other supported action domains', async () => {
  const value = fixture();
  const req = value.request();
  const request = { opId: uuid(95020), expectedRevision: 0, type: 'RESTORE_MATERIAL',
    ...RESTORE, sourceSha256: 'b'.repeat(64) };
  const issued = await value.service.confirm(req, { request, password: 'fixture-owner-password' });
  await expect(value.service.operate(req, { request, grant: issued.grant }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  await expect(value.service.operate(req, { request: INITIALIZE, grant: 7 }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  await expect(value.service.download(req, { request: INITIALIZE, grant: 'bad' }, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  await expect(value.service.download(req, { request: INITIALIZE, grant: 'bad' }, null))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  await expect(value.service.download(req, null, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  expect(fs.existsSync(value.deliveryRoot)).toBe(false);
});

test('request-local restore rejects invalid sources, bindings and confirmation structures before use', async () => {
  const value = fixture();
  let consumers = 0;
  const use = () => { consumers++; };
  for (const passphrase of [1, 'x'.repeat(1025)]) {
    const req = value.request({ body: { passphrase } });
    await expect(value.service.withRestoreMaterial(req, RESTORE, use)).rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
    expect(Object.hasOwn(req.body, 'passphrase')).toBe(false);
  }
  const wrongPhase = value.request({ body: { passphrase: 'generated-material' } });
  await expect(value.service.withRestoreMaterial(wrongPhase, { ...RESTORE, phase: 'other' }, use))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  const noConsumer = value.request({ body: { passphrase: 'generated-material' } });
  await expect(value.service.withRestoreMaterial(noConsumer, RESTORE, null))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  for (const recoveryFile of [1, 'x'.repeat(8193)]) {
    const req = value.request({ body: { recoveryFile, keyConfirmation: {} } });
    await expect(value.service.withRestoreMaterial(req, RESTORE, use)).rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  }
  expect(consumers).toBe(0);
});

test('fresh managed selections reject pre-lease state changes and malformed lease consumer functions', async () => {
  const value = fixture();
  const { req, selection } = await activeKey(value);
  const selected = value.service.selectExport(req, selection);
  await expect(value.service.withExportMaterial(selected.authority, selection, uuid(95030), null))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_AUTHORITY_REQUIRED');
  await confirmed(value.service, req, { opId: uuid(95031), expectedRevision: 5,
    type: 'REPORT_LOST', keyId: selection.keyId });
  let consumers = 0;
  await expect(value.service.withExportMaterial(selected.authority, selection, uuid(95032), () => { consumers++; }))
    .rejects.toHaveProperty('code', 'C07C_REVISION_MISMATCH');
  expect(consumers).toBe(0);
});

test('fresh-authorized download rejects altered binding, revision, URL and expired grants without delivering bytes', async () => {
  const value = fixture();
  const { req, published } = await activeKey(value);
  let consumers = 0;
  const use = () => { consumers++; };
  const download = { opId: uuid(95040), expectedRevision: 5, type: 'DOWNLOAD_RECOVERY', binding: published.binding };
  req.params.exportId = published.binding.exportId;
  await expect(value.service.download(req, { request: download, grant: 'bad' }, use))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');
  const altered = { ...download, opId: uuid(95041), binding: { ...published.binding, descriptorSha256: 'f'.repeat(64) } };
  const alteredGrant = await value.service.confirm(req, { request: altered, password: 'fixture-owner-password' });
  await expect(value.service.download(req, { request: altered, grant: alteredGrant.grant }, use))
    .rejects.toHaveProperty('code', 'C07C_INVALID_TRANSITION');
  const stale = { ...download, opId: uuid(95042), expectedRevision: 4 };
  const staleGrant = await value.service.confirm(req, { request: stale, password: 'fixture-owner-password' });
  await expect(value.service.download(req, { request: stale, grant: staleGrant.grant }, use))
    .rejects.toHaveProperty('code', 'C07C_REVISION_MISMATCH');
  req.params.exportId = uuid(95043);
  await expect(value.service.download(req, { request: download, grant: 'bad' }, use))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  expect(consumers).toBe(0);
});

test('corrupt or unavailable lifecycle state is never reinitialized by mutation or delivery', async () => {
  const value = fixture();
  const req = value.request();
  await confirmed(value.service, req, INITIALIZE);
  value.service.close();
  fs.unlinkSync(`${value.authDir}/backup-lifecycle/lifecycle.sqlite`);
  const reopened = withPorts(value, {});
  expect(reopened.status(req)).toMatchObject({ state: 'recovery-required', recoveryRequired: true });
  const action = { opId: uuid(95050), expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: uuid(95051) };
  const issued = await reopened.confirm(req, { request: action, password: 'fixture-owner-password' });
  await expect(reopened.operate(req, { request: action, grant: issued.grant }))
    .rejects.toHaveProperty('code', 'C07C_NOT_INITIALIZED');
  expect(fs.existsSync(`${value.authDir}/backup-lifecycle/lifecycle.sqlite`)).toBe(false);
  expect(fs.readdirSync(`${value.authDir}/backup-keys`)).toEqual([]);
});

test('failed random grant generation is a fixed refusal, never a partial grant or initialized store', async () => {
  const value = fixture();
  const failingCrypto = { ...crypto, randomBytes: () => { throw new Error('injected entropy failure'); } };
  const service = withPorts(value, { crypto: failingCrypto });
  await expect(service.confirm(value.request(), { request: INITIALIZE, password: 'fixture-owner-password' }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRM_UNAVAILABLE');
  expect(value.state.verifyCalls).toBe(1);
  expect(fs.existsSync(value.deliveryRoot)).toBe(false);
});
