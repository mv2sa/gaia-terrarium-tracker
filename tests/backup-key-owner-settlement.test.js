'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { createBackupKeyOwnerRoots } = require('../lib/backup-key-owner-roots');
const {
  createBackupKeyOwnerMaterial,
  getBackupKeyOwnerMaterialFailure
} = require('../lib/backup-key-owner-material');
const { createOwnerKeyAdapter } = require('../lib/backup-key-material');
const { createBackupKeyOwnerAuthority } = require('../lib/backup-key-owner-authority');
const { makeBackupKeyOwnerFixture, uuid } = require('./helpers/backup-key-owner-fixtures');

const fixtures = [];

function fixture(options) {
  const value = makeBackupKeyOwnerFixture(options);
  fixtures.push(value);
  return value;
}

afterEach(async () => {
  for (const value of fixtures.splice(0)) await value.close();
});

async function confirmedOperate(value, req, request) {
  req.body = { request, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request, grant: confirmation.grant };
  return value.service.operate(req, req.body);
}

async function prepareActiveKey(value, base) {
  const req = value.request();
  await confirmedOperate(value, req, { opId: uuid(base), expectedRevision: 0, type: 'INITIALIZE' });
  const keyId = uuid(base + 1);
  await confirmedOperate(value, req, { opId: uuid(base + 2), expectedRevision: 0,
    type: 'CREATE_CANDIDATE', keyId });
  const exported = await confirmedOperate(value, req, { opId: uuid(base + 3), expectedRevision: 1,
    type: 'EXPORT_RECOVERY', keyId, exportId: uuid(base + 4) });
  await confirmedOperate(value, req, { opId: uuid(base + 5), expectedRevision: 3,
    type: 'ACK_EXPORT', binding: exported.binding });
  await confirmedOperate(value, req, { opId: uuid(base + 6), expectedRevision: 4,
    type: 'ACTIVATE_CANDIDATE', keyId });
  return { req, exported };
}

async function managedRestore(value, base) {
  const { req } = await prepareActiveKey(value, base);
  const status = value.service.status(req);
  const key = status.keys[0];
  const selection = { mode: 'managed-key', modelId: value.config.modelId,
    keyId: key.keyId, fingerprint: key.fingerprint, expectedRevision: status.revision };
  const sourceSha256 = crypto.createHash('sha256')
    .update(JSON.stringify(selection), 'utf8').digest('hex');
  const binding = { jobId: uuid(base + 7), sha256: 'c'.repeat(64), phase: 'apply' };
  const request = { opId: uuid(base + 8), expectedRevision: status.revision,
    type: 'RESTORE_MATERIAL', jobId: binding.jobId, sha256: binding.sha256,
    phase: binding.phase, sourceSha256 };
  req.body = { request, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { managedKey: selection, keyConfirmation: { request, grant: confirmation.grant } };
  return { req, binding, selection, request };
}

function leaseOperation(status, opId) {
  return status.operations.find(operation => operation.opId === opId);
}

function assertHeldAfterRestart(value, req, opId) {
  value.service.close();
  const restarted = value.createService();
  try {
    const status = restarted.status(req);
    expect(status.state).toBe('recovery-required');
    expect(status.recoveryRequired).toBe(true);
    expect(leaseOperation(status, opId)).toMatchObject({ type: 'LEASE_DECRYPT', phase: 'HOLD' });
  } finally { restarted.close(); }
}

test('managed restore trusts only exact synchronous closure reports and persists HOLD through restart', async () => {
  let getterCalls = 0;
  const accessorReport = {};
  Object.defineProperties(accessorReport, {
    quiescent: { enumerable: true, value: true },
    cleanupComplete: { enumerable: true, get() { getterCalls++; throw new Error('report getter'); } }
  });
  const scenarios = [
    { name: 'safe', expectedPhase: 'DONE', report: () => ({ quiescent: true, cleanupComplete: true }) },
    { name: 'quiescence false', expectedPhase: 'HOLD', report: () => ({ quiescent: false, cleanupComplete: true }) },
    { name: 'cleanup incomplete', expectedPhase: 'HOLD', report: () => ({ quiescent: true, cleanupComplete: false }) },
    { name: 'missing', expectedPhase: 'HOLD', report: () => undefined },
    { name: 'extra field', expectedPhase: 'HOLD', report: () => ({
      quiescent: true, cleanupComplete: true, extra: true
    }) },
    { name: 'accessor field', expectedPhase: 'HOLD', report: () => accessorReport },
    { name: 'proxy report', expectedPhase: 'HOLD', report: () => new Proxy({
      quiescent: true, cleanupComplete: true
    }, {}) },
    { name: 'wrong field type', expectedPhase: 'HOLD', report: () => ({
      quiescent: 1, cleanupComplete: true
    }) },
    { name: 'async report', expectedPhase: 'HOLD', report: async () => ({
      quiescent: true, cleanupComplete: true
    }) },
    { name: 'throwing report with misleading fields', expectedPhase: 'HOLD', report: () => {
      throw Object.assign(new Error('untrusted reader failure'), {
        code: 'C07B_UNSETTLED', quiescent: true, cleanupComplete: true
      });
    } }
  ];

  for (const [index, scenario] of scenarios.entries()) {
    const base = 9000 + index * 20;
    const value = fixture();
    const { req, binding, request } = await managedRestore(value, base);
    const order = [];
    let retained;
    const run = value.service.withRestoreMaterial(req, binding, async bytes => {
      order.push('consumer');
      retained = bytes;
      await Promise.resolve();
      return 'discarded consumer value';
    }, { readSettlement() { order.push('reader'); return scenario.report(); } });

    if (scenario.expectedPhase === 'DONE') await expect(run).resolves.toBeUndefined();
    else await expect(run).rejects.toHaveProperty('code', 'BACKUP_KEY_ACCOUNTING_UNCERTAIN');
    expect(order).toEqual(['consumer', 'reader']);
    expect(retained.every(byte => byte === 0)).toBe(true);
    expect(Object.hasOwn(req.body, 'managedKey')).toBe(false);
    expect(Object.hasOwn(req.body, 'keyConfirmation')).toBe(false);
    const status = value.service.status(req);
    expect(leaseOperation(status, request.opId)?.phase).toBe(scenario.expectedPhase);
    if (scenario.expectedPhase === 'HOLD') assertHeldAfterRestart(value, req, request.opId);
  }
  expect(getterCalls).toBe(0);
});

test('unsafe closure preserves the exact consumer error and sends one fixed warning even if notification throws', async () => {
  const value = fixture();
  const { req, binding, request } = await managedRestore(value, 9300);
  const consumerError = Object.assign(new Error('caller restore failure'), {
    code: 'C07B_UNSETTLED', quiescent: true, cleanupComplete: true
  });
  const warnings = [];
  let retained;
  await expect(value.service.withRestoreMaterial(req, binding, bytes => {
    retained = bytes;
    throw consumerError;
  }, {
    readSettlement: () => ({ quiescent: false, cleanupComplete: true }),
    onAccountingUncertain(warning) {
      warnings.push(warning);
      throw new Error('notification failure');
    }
  })).rejects.toBe(consumerError);

  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toEqual({ code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' });
  expect(Reflect.ownKeys(warnings[0])).toEqual(['code']);
  expect(retained.every(byte => byte === 0)).toBe(true);
  expect(leaseOperation(value.service.status(req), request.opId)?.phase).toBe('HOLD');
  assertHeldAfterRestart(value, req, request.opId);
});

test('safe managed consumer failure keeps the legacy CLEAN_FAILURE classification without warning', async () => {
  const value = fixture();
  const { req, binding, request } = await managedRestore(value, 9400);
  const consumerError = Object.assign(new Error('ordinary restore failure'), { code: 'CALLER_APPLY_FAILED' });
  const warning = jest.fn();
  await expect(value.service.withRestoreMaterial(req, binding, () => { throw consumerError; }, {
    readSettlement: () => ({ quiescent: true, cleanupComplete: true }),
    onAccountingUncertain: warning
  })).rejects.toBe(consumerError);
  expect(warning).not.toHaveBeenCalled();
  const status = value.service.status(req);
  expect(status.recoveryRequired).toBe(false);
  expect(leaseOperation(status, request.opId)?.phase).toBe('CLEAN_FAILURE');
});

test('invalid settlement option ports refuse before Owner, store, or material effects and strip secrets', async () => {
  const value = fixture();
  const req = value.request();
  const binding = { jobId: uuid(9500), sha256: 'd'.repeat(64), phase: 'preview' };
  let getterCalls = 0;
  const readerGetter = {};
  Object.defineProperty(readerGetter, 'readSettlement', { enumerable: true,
    get() { getterCalls++; throw new Error('option getter'); } });
  const callbackGetter = { readSettlement() {} };
  Object.defineProperty(callbackGetter, 'onAccountingUncertain', { enumerable: true,
    get() { getterCalls++; throw new Error('warning getter'); } });
  const hiddenReader = {};
  Object.defineProperty(hiddenReader, 'readSettlement', { enumerable: false, value() {} });
  const symbolOption = { readSettlement() {}, [Symbol('extra')]: true };
  const proxyReader = new Proxy(function readSettlement() {}, {});
  const cases = [null, [], {}, new Proxy({ readSettlement() {} }, {}), Object.create({}),
    { onAccountingUncertain() {} }, readerGetter, hiddenReader, { readSettlement: 'not callable' },
    { readSettlement: proxyReader }, { readSettlement() {}, extra: true }, symbolOption,
    { readSettlement() {}, onAccountingUncertain: null },
    { readSettlement() {}, onAccountingUncertain: {} }, callbackGetter];
  let useCount = 0;
  for (const options of cases) {
    req.body = { passphrase: 'fixture secret' };
    await expect(value.service.withRestoreMaterial(req, binding, () => { useCount++; }, options))
      .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
    expect(Object.hasOwn(req.body, 'passphrase')).toBe(false);
  }
  expect(getterCalls).toBe(0);
  expect(useCount).toBe(0);
  expect(value.state.verifyCalls).toBe(0);
  expect(fs.existsSync(`${value.authDir}/backup-keys`)).toBe(false);
  expect(fs.existsSync(`${value.authDir}/backup-lifecycle`)).toBe(false);
  expect(fs.existsSync(value.deliveryRoot)).toBe(false);
});

test('new settlement lookup ports are validated by the public Owner material factories without changing their option records', () => {
  const value = fixture();
  const roots = createBackupKeyOwnerRoots({ config: value.config, fsImpl: fs, uid: process.getuid() });
  const assertAuthority = () => true;
  const ownerMaterial = { roots, fsImpl: fs, crypto, assertAuthority };
  const ownerAdapter = { roots, fsImpl: fs, assertAuthority };
  const proxyLookup = new Proxy(() => undefined, {});
  expect(() => createBackupKeyOwnerMaterial(ownerMaterial, {})).toThrow('C07B_INVALID_INPUT');
  expect(() => createBackupKeyOwnerMaterial(ownerMaterial, proxyLookup)).toThrow('C07B_INVALID_INPUT');
  expect(() => createOwnerKeyAdapter(ownerAdapter, crypto, {})).toThrow('C07B_INVALID_INPUT');
  expect(() => createOwnerKeyAdapter(ownerAdapter, crypto, proxyLookup)).toThrow('C07B_INVALID_INPUT');
  expect(fs.existsSync(`${value.authDir}/backup-keys`)).toBe(false);
  expect(fs.existsSync(value.deliveryRoot)).toBe(false);
});

test('public Owner material lookup treats unknown contexts as legacy but opted lookup failures as unsafe', async () => {
  const value = fixture();
  const roots = createBackupKeyOwnerRoots({ config: value.config, fsImpl: fs, uid: process.getuid() });
  roots.initialize();
  const owner = Object.freeze({ userId: uuid(9800), sessionId: uuid(9801), authorityRevision: 3 });
  const req = {};
  const authority = createBackupKeyOwnerAuthority({ modelId: value.config.modelId,
    getOwner: () => owner, isOwnerLive: () => true });
  const baseOptions = { roots, fsImpl: fs, crypto, assertAuthority: authority.assertAuthority };

  const untracked = createBackupKeyOwnerMaterial(baseOptions, () => undefined);
  const legacyKeyId = uuid(9802);
  const legacyCreateContext = authority.mint(req, owner, { kind: 'operation', request: {
    type: 'CREATE_CANDIDATE', keyId: legacyKeyId
  } });
  const legacyIdentity = await untracked.createGeneratedKey({ keyId: legacyKeyId }, legacyCreateContext);
  const legacyBorrowContext = authority.mint(req, owner, { kind: 'operation',
    request: { type: 'LEASE_DECRYPT' }, materialIdentity: legacyIdentity });
  let retainedLegacy;
  await expect(untracked.withKeyMaterial(legacyIdentity, legacyBorrowContext, bytes => {
    retainedLegacy = bytes;
    return 'discarded';
  })).resolves.toBeUndefined();
  expect(retainedLegacy.every(byte => byte === 0)).toBe(true);

  for (const [index, lookup] of [
    () => { throw Object.assign(new Error('lookup failure'), { code: 'C07B_IO_FAILED' }); },
    () => ({ readSettlement: 'not callable', onAccountingUncertain: null })
  ].entries()) {
    const material = createBackupKeyOwnerMaterial(baseOptions, lookup);
    const keyId = uuid(9810 + index);
    const createContext = authority.mint(req, owner, { kind: 'operation', request: {
      type: 'CREATE_CANDIDATE', keyId
    } });
    const identity = await material.createGeneratedKey({ keyId }, createContext);
    const borrowContext = authority.mint(req, owner, { kind: 'operation',
      request: { type: 'LEASE_DECRYPT' }, materialIdentity: identity });
    let retained;
    let failure;
    try { await material.withKeyMaterial(identity, borrowContext, bytes => { retained = bytes; }); }
    catch (error) { failure = error; }
    expect(failure.code).toBe('C07B_UNSETTLED');
    expect(getBackupKeyOwnerMaterialFailure(failure)).toEqual({ published: false, durable: false,
      quiescent: false, cleanupComplete: false });
    expect(retained.every(byte => byte === 0)).toBe(true);
  }
});

test('recovery-file and legacy passphrase restores ignore managed settlement and need no lifecycle store', async () => {
  const source = fixture();
  const { exported } = await prepareActiveKey(source, 9600);
  const recoveryText = fs.readFileSync(source.artifactPath(exported.binding.exportId), 'utf8');
  const target = fixture({ modelId: uuid(9700) });
  const req = target.request();
  const binding = { jobId: uuid(9701), sha256: 'e'.repeat(64), phase: 'preview' };
  const bytes = Buffer.from(recoveryText, 'utf8');
  const sourceSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  bytes.fill(0);
  const request = { opId: uuid(9702), expectedRevision: 0, type: 'RESTORE_MATERIAL',
    jobId: binding.jobId, sha256: binding.sha256, phase: binding.phase, sourceSha256 };
  req.body = { request, password: 'fixture-owner-password' };
  const confirmation = await target.service.confirm(req, req.body);
  req.body = { recoveryFile: recoveryText,
    keyConfirmation: { request, grant: confirmation.grant } };
  let retainedRecovery;
  const readSettlement = jest.fn(() => ({ quiescent: false, cleanupComplete: false }));
  const warning = jest.fn();
  await expect(target.service.withRestoreMaterial(req, binding, material => {
    retainedRecovery = material;
    return 'discarded recovery result';
  }, { readSettlement, onAccountingUncertain: warning })).resolves.toBeUndefined();
  expect(retainedRecovery.every(byte => byte === 0)).toBe(true);
  expect(readSettlement).not.toHaveBeenCalled();
  expect(warning).not.toHaveBeenCalled();
  expect(fs.existsSync(`${target.authDir}/backup-lifecycle`)).toBe(false);

  req.body = { passphrase: 'legacy fixture passphrase' };
  let retainedPassphrase;
  await expect(target.service.withRestoreMaterial(req, binding, material => {
    retainedPassphrase = material;
    return 'discarded passphrase result';
  }, { readSettlement, onAccountingUncertain: warning })).resolves.toBeUndefined();
  expect(retainedPassphrase.every(byte => byte === 0)).toBe(true);
  expect(readSettlement).not.toHaveBeenCalled();
  expect(warning).not.toHaveBeenCalled();
  expect(fs.existsSync(`${target.authDir}/backup-lifecycle`)).toBe(false);
});
