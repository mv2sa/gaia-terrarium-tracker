'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const requestHttp = require('supertest');
const { createBackupKeysService } = require('../../lib/services/backup-keys');
const { createBackupKeysRouter } = require('../../routes/backup-keys');
const { makeBackupKeyOwnerFixture, uuid } = require('./backup-key-owner-fixtures');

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
  const confirmed = await value.service.confirm(req, req.body);
  expect(Object.hasOwn(req.body, 'password')).toBe(false);
  req.body = { request, grant: confirmed.grant };
  const result = await value.service.operate(req, req.body);
  expect(Object.hasOwn(req.body, 'grant')).toBe(false);
  return result;
}

async function prepareActiveKey(value, req) {
  const initial = await confirmedOperate(value, req, { opId: uuid(8100), expectedRevision: 0, type: 'INITIALIZE' });
  expect(initial.state).toBe('ready');
  const created = await confirmedOperate(value, req, { opId: uuid(8101), expectedRevision: 0,
    type: 'CREATE_CANDIDATE', keyId: uuid(8102) });
  expect(created.code).toBe('C07C_DONE');
  const exported = await confirmedOperate(value, req, { opId: uuid(8103), expectedRevision: 1,
    type: 'EXPORT_RECOVERY', keyId: uuid(8102), exportId: uuid(8104) });
  expect(exported.binding).toMatchObject({ modelId: value.config.modelId, keyId: uuid(8102), exportId: uuid(8104) });
  const acknowledged = await confirmedOperate(value, req, { opId: uuid(8105), expectedRevision: 3,
    type: 'ACK_EXPORT', binding: exported.binding });
  expect(acknowledged.modelRevision).toBe(4);
  const activated = await confirmedOperate(value, req, { opId: uuid(8106), expectedRevision: 4,
    type: 'ACTIVATE_CANDIDATE', keyId: uuid(8102) });
  expect(activated.modelRevision).toBe(5);
  return { exported, activated };
}

function restoreAction(binding, revision, sourceSha256, opNumber) {
  return { opId: uuid(opNumber), expectedRevision: revision, type: 'RESTORE_MATERIAL',
    jobId: binding.jobId, sha256: binding.sha256, phase: binding.phase, sourceSha256 };
}

function managedSelection(config, revision, key) {
  return { mode: 'managed-key', modelId: config.modelId, keyId: key.keyId,
    fingerprint: key.fingerprint, expectedRevision: revision };
}

function httpClient(service) {
  const app = express();
  app.use(express.json());
  app.use(createBackupKeysRouter({ service }));
  return requestHttp(app);
}

async function httpOperate(client, action) {
  const confirmation = await client.post('/api/backup/keys/confirm')
    .send({ request: action, password: 'fixture-owner-password' }).expect(200);
  return client.post('/api/backup/keys/operations')
    .send({ request: action, grant: confirmation.body.grant }).expect(200);
}

test('cancel and loss transitions authorize only the selected current key and keep retired identities truthful', async () => {
  const value = fixture();
  const req = value.request();
  await confirmedOperate(value, req, { opId: uuid(8180), expectedRevision: 0, type: 'INITIALIZE' });
  await confirmedOperate(value, req, { opId: uuid(8181), expectedRevision: 0,
    type: 'CREATE_CANDIDATE', keyId: uuid(8182) });
  const cancelled = await confirmedOperate(value, req, { opId: uuid(8183), expectedRevision: 1,
    type: 'CANCEL_CANDIDATE', keyId: uuid(8182) });
  expect(cancelled.modelRevision).toBe(2);
  expect(value.service.status(req).keys[0]).toMatchObject({ role: 'retired', reason: 'cancelled-pending' });

  await confirmedOperate(value, req, { opId: uuid(8184), expectedRevision: 2,
    type: 'CREATE_CANDIDATE', keyId: uuid(8185) });
  const exported = await confirmedOperate(value, req, { opId: uuid(8186), expectedRevision: 3,
    type: 'EXPORT_RECOVERY', keyId: uuid(8185), exportId: uuid(8187) });
  const ack = await confirmedOperate(value, req, { opId: uuid(8188), expectedRevision: 5,
    type: 'ACK_EXPORT', binding: exported.binding });
  expect(ack.modelRevision).toBe(6);
  await confirmedOperate(value, req, { opId: uuid(8189), expectedRevision: 6,
    type: 'ACTIVATE_CANDIDATE', keyId: uuid(8185) });
  const lost = await confirmedOperate(value, req, { opId: uuid(8190), expectedRevision: 7,
    type: 'REPORT_LOST', keyId: uuid(8185) });
  expect(lost.modelRevision).toBe(8);
  expect(value.service.status(req).keys.map(key => key.role)).toEqual(['retired', 'retired']);
});

test('export operation context does not invent a derived binding for a missing key', async () => {
  const value = fixture();
  const req = value.request();
  await confirmedOperate(value, req, { opId: uuid(8186), expectedRevision: 0, type: 'INITIALIZE' });
  const request = { opId: uuid(8187), expectedRevision: 0, type: 'EXPORT_RECOVERY',
    keyId: uuid(8188), exportId: uuid(8189) };
  req.body = { request, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request, grant: confirmation.grant };
  await expect(value.service.operate(req, req.body)).rejects.toHaveProperty('code', 'C07C_INVALID_TRANSITION');
  expect(value.service.status(req).revision).toBe(0);
  expect(fs.readdirSync(`${value.authDir}/backup-keys`)).toEqual([]);
});

test('key generation refusal remains a durable clean lifecycle outcome without leaking provider details', async () => {
  let rejectGeneration = false;
  const cryptoImpl = Object.create(crypto);
  cryptoImpl.randomBytes = size => {
    if (rejectGeneration && size === 32) return Buffer.alloc(31);
    return crypto.randomBytes(size);
  };
  const value = fixture({ crypto: cryptoImpl });
  const req = value.request();
  await confirmedOperate(value, req, { opId: uuid(8191), expectedRevision: 0, type: 'INITIALIZE' });
  const createRequest = { opId: uuid(8192), expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: uuid(8193) };
  req.body = { request: createRequest, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  rejectGeneration = true;
  req.body = { request: createRequest, grant: confirmation.grant };
  await expect(value.service.operate(req, req.body)).rejects.toHaveProperty('code', 'C07C_PROVIDER_REFUSED');
  const failed = value.service.status(req);
  expect(failed.state).toBe('ready');
  expect(failed.operations).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'CREATE_CANDIDATE', phase: 'CLEAN_FAILURE', code: 'C07C_PROVIDER_REFUSED' })
  ]));
  expect(fs.readdirSync(`${value.authDir}/backup-keys`)).toEqual([]);
});

test('uncertain protected-key directory closure persists a HOLD and retains published evidence', async () => {
  let publishedRootClosePending = false;
  let closeFailureUsed = false;
  const value = fixture({ fsFactory({ fs: baseFs, authDir }) {
    const protectedRoot = `${authDir}/backup-keys`;
    const injected = Object.create(baseFs);
    for (const name of ['openSync', 'fstatSync', 'lstatSync', 'realpathSync', 'closeSync', 'readdirSync', 'fsyncSync']) {
      injected[name] = (...args) => baseFs[name](...args);
    }
    injected.fsyncSync = fd => {
      const location = baseFs.realpathSync(`/proc/self/fd/${fd}`);
      const result = baseFs.fsyncSync(fd);
      if (location === protectedRoot) publishedRootClosePending = true;
      return result;
    };
    injected.closeSync = fd => {
      let location = '';
      try { location = baseFs.realpathSync(`/proc/self/fd/${fd}`); } catch (_) {}
      baseFs.closeSync(fd);
      if (publishedRootClosePending && !closeFailureUsed && location === protectedRoot) {
        closeFailureUsed = true;
        throw new Error('injected protected root close uncertainty');
      }
    };
    return injected;
  } });
  const req = value.request();
  await confirmedOperate(value, req, { opId: uuid(8191), expectedRevision: 0, type: 'INITIALIZE' });
  const request = { opId: uuid(8192), expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: uuid(8193) };
  req.body = { request, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request, grant: confirmation.grant };
  await expect(value.service.operate(req, req.body)).rejects.toHaveProperty('code', 'C07C_RECOVERY_REQUIRED');
  const status = value.service.status(req);
  expect(status.state).toBe('recovery-required');
  expect(status.operations).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'CREATE_CANDIDATE', phase: 'HOLD', code: 'C07C_RECOVERY_REQUIRED' })
  ]));
  expect(fs.lstatSync(`${value.authDir}/backup-keys/${request.keyId}.key`).mode & 0o7777).toBe(0o600);
});

test('fresh HTTP Owner grants replay a durable historical export after restart without re-publication', async () => {
  const value = fixture();
  const client = httpClient(value.service);
  const init = await httpOperate(client, { opId: uuid(8196), expectedRevision: 0, type: 'INITIALIZE' });
  expect(init.body.state).toBe('ready');
  await httpOperate(client, { opId: uuid(8197), expectedRevision: 0,
    type: 'CREATE_CANDIDATE', keyId: uuid(8198) });
  const exportRequest = { opId: uuid(8199), expectedRevision: 1, type: 'EXPORT_RECOVERY',
    keyId: uuid(8198), exportId: uuid(8200) };
  const exported = await httpOperate(client, exportRequest);
  const binding = exported.body.binding;
  await httpOperate(client, { opId: uuid(8201), expectedRevision: 3,
    type: 'ACK_EXPORT', binding });
  await httpOperate(client, { opId: uuid(8202), expectedRevision: 4,
    type: 'ACTIVATE_CANDIDATE', keyId: uuid(8198) });
  const artifactPath = value.artifactPath(binding.exportId);
  const before = fs.lstatSync(artifactPath);
  expect(before.isFile()).toBe(true);

  expect(value.service.close()).toBeUndefined();
  const restartedService = createBackupKeysService(value.serviceDependencies());
  const restartedClient = httpClient(restartedService);
  const replay = await httpOperate(restartedClient, exportRequest);
  expect(replay.body).toEqual(exported.body);
  const after = fs.lstatSync(artifactPath);
  expect(after.ino).toBe(before.ino);
  expect(after.nlink).toBe(1);

  const altered = { ...exportRequest, exportId: uuid(8203) };
  const alteredGrant = await restartedClient.post('/api/backup/keys/confirm')
    .send({ request: altered, password: 'fixture-owner-password' }).expect(200);
  await restartedClient.post('/api/backup/keys/operations')
    .send({ request: altered, grant: alteredGrant.body.grant }).expect(409);
  expect(fs.lstatSync(artifactPath).ino).toBe(before.ino);
  expect(fs.readdirSync(value.deliveryRoot)).toEqual([`${binding.exportId}.recovery.key`]);
  expect(restartedService.close()).toBeUndefined();
});

test('export and delivery consumer errors remain caller-owned; neither is serialized or auto-acknowledged', async () => {
  const value = fixture();
  const req = value.request();
  const { exported } = await prepareActiveKey(value, req);
  const status = value.service.status(req);
  const selection = managedSelection(value.config, status.revision, status.keys[0]);
  const selected = value.service.selectExport(req, selection);
  const exportError = Object.assign(new Error('archive consumer classification'), { code: 'ARCHIVE_WRITE_FAILED' });
  await expect(value.service.withExportMaterial(selected.authority, selected.selection, uuid(8194), () => {
    throw exportError;
  })).rejects.toBe(exportError);

  const downloadRequest = { opId: uuid(8195), expectedRevision: status.revision,
    type: 'DOWNLOAD_RECOVERY', binding: exported.binding };
  req.params = { exportId: exported.binding.exportId };
  req.body = { request: downloadRequest, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request: downloadRequest, grant: confirmation.grant };
  const deliveryError = Object.assign(new Error('delivery completion classification'), { code: 'CLIENT_GONE' });
  await expect(value.service.download(req, req.body, () => { throw deliveryError; })).rejects.toBe(deliveryError);
  expect(value.service.status(req).exports[0].status).toBe('acknowledged');
  expect(value.service.status(req).operations.some(operation => operation.type === 'ACK_EXPORT')).toBe(true);
});

test('close refuses an active verifier, then clears its issued grants and prevents later verification', async () => {
  const value = fixture();
  const dependencies = value.serviceDependencies();
  let markStarted;
  let releaseVerification;
  const started = new Promise(resolve => { markStarted = resolve; });
  const gate = new Promise(resolve => { releaseVerification = resolve; });
  dependencies.verifyPassword = async () => {
    markStarted();
    await gate;
    return { user: { id: value.state.actor.userId },
      session: { id: value.state.actor.sessionId, userId: value.state.actor.userId },
      authorityRevision: value.state.actor.authorityRevision };
  };
  const service = createBackupKeysService(dependencies);
  const req = value.request({ body: { request: { opId: uuid(8215), expectedRevision: 0, type: 'INITIALIZE' },
    password: 'fixture-owner-password' } });
  const pending = service.confirm(req, req.body);
  await started;
  expect(Object.hasOwn(req.body, 'password')).toBe(false);
  expect(() => service.close()).toThrow('C07C_UNSETTLED');
  releaseVerification();
  const confirmed = await pending;
  expect(confirmed.grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(service.close()).toBeUndefined();
  const calls = value.state.verifyCalls;
  req.body = { request: { opId: uuid(8216), expectedRevision: 0, type: 'INITIALIZE' },
    password: 'fixture-owner-password' };
  await expect(service.confirm(req, req.body)).rejects.toHaveProperty('code', 'C07C_CLOSED');
  expect(Object.hasOwn(req.body, 'password')).toBe(false);
  expect(value.state.verifyCalls).toBe(calls);
  expect(service.close()).toBeUndefined();
});

test('close cannot zero an active request-local material consumer or finish download before HTTP completion', async () => {
  const passphraseFixture = fixture({ enabled: false });
  const passphraseReq = passphraseFixture.request({ body: { passphrase: 'held secret bytes' } });
  const restoreBinding = { jobId: uuid(8220), sha256: '9'.repeat(64), phase: 'apply' };
  let restoreStarted;
  let releaseRestore;
  const restoreEntered = new Promise(resolve => { restoreStarted = resolve; });
  const restoreGate = new Promise(resolve => { releaseRestore = resolve; });
  let restoreBuffer;
  const restorePending = passphraseFixture.service.withRestoreMaterial(passphraseReq, restoreBinding, bytes => {
    restoreBuffer = bytes;
    restoreStarted();
    return restoreGate;
  });
  await restoreEntered;
  expect(() => passphraseFixture.service.close()).toThrow('C07C_UNSETTLED');
  expect(restoreBuffer.toString('utf8')).toBe('held secret bytes');
  releaseRestore();
  await expect(restorePending).resolves.toBeUndefined();
  expect(restoreBuffer.every(byte => byte === 0)).toBe(true);
  expect(passphraseFixture.service.close()).toBeUndefined();

  const value = fixture();
  const req = value.request();
  const { exported } = await prepareActiveKey(value, req);
  const current = value.service.status(req);
  const downloadRequest = { opId: uuid(8221), expectedRevision: current.revision,
    type: 'DOWNLOAD_RECOVERY', binding: exported.binding };
  const app = express();
  let endReached;
  let releaseEnd;
  let pendingEnd;
  let artifactBuffer;
  const reached = new Promise(resolve => { endReached = resolve; });
  const endGate = new Promise(resolve => { releaseEnd = resolve; });
  app.use(express.json());
  app.use((httpReq, res, next) => {
    const originalEnd = res.end.bind(res);
    res.end = function delayedEnd(chunk, ...args) {
      if (httpReq.path.endsWith('/download')) {
        artifactBuffer = chunk;
        pendingEnd = () => originalEnd(chunk, ...args);
        endReached();
        endGate.then(() => pendingEnd());
        return res;
      }
      return originalEnd(chunk, ...args);
    };
    return next();
  });
  app.use(createBackupKeysRouter({ service: value.service }));
  const client = requestHttp(app);
  const confirmation = await client.post('/api/backup/keys/confirm')
    .send({ request: downloadRequest, password: 'fixture-owner-password' }).expect(200);
  const responsePending = client.post(`/api/backup/keys/exports/${exported.binding.exportId}/download`)
    .send({ request: downloadRequest, grant: confirmation.body.grant }).then(response => response);
  await reached;
  expect(Buffer.isBuffer(artifactBuffer)).toBe(true);
  expect(artifactBuffer.every(byte => byte !== 0)).toBe(true);
  expect(() => value.service.close()).toThrow('C07C_UNSETTLED');
  releaseEnd();
  const response = await responsePending;
  expect(response.status).toBe(200);
  expect(response.headers['content-disposition']).toContain('backup-recovery-key.json');
  expect(artifactBuffer.every(byte => byte === 0)).toBe(true);
  expect(value.service.close()).toBeUndefined();
});

test('recovery download wipes copied artifact bytes when the material root cannot close after reading', async () => {
  const value = fixture({ fsFactory({ fs: baseFs, deliveryRoot, state }) {
    const injected = Object.create(baseFs);
    for (const name of ['openSync', 'fstatSync', 'lstatSync', 'realpathSync', 'closeSync', 'readdirSync', 'fsyncSync']) {
      injected[name] = (...args) => baseFs[name](...args);
    }
    injected.readSync = (fd, ...args) => {
      const location = baseFs.realpathSync(`/proc/self/fd/${fd}`);
      const result = baseFs.readSync(fd, ...args);
      if (state.captureRecoveryRead && location.endsWith('.recovery.key')) state.recoveryBytesRead = true;
      return result;
    };
    injected.closeSync = fd => {
      let location = '';
      try { location = baseFs.realpathSync(`/proc/self/fd/${fd}`); } catch (_) {}
      baseFs.closeSync(fd);
      if (state.recoveryBytesRead && !state.recoveryRootCloseFailed && location === deliveryRoot) {
        state.recoveryRootCloseFailed = true;
        throw new Error('injected recovery root close failure');
      }
    };
    return injected;
  } });
  const req = value.request();
  const { exported } = await prepareActiveKey(value, req);
  const current = value.service.status(req);
  const downloadRequest = { opId: uuid(8222), expectedRevision: current.revision,
    type: 'DOWNLOAD_RECOVERY', binding: exported.binding };
  req.params = { exportId: exported.binding.exportId };
  req.body = { request: downloadRequest, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request: downloadRequest, grant: confirmation.grant };
  const length = fs.statSync(value.artifactPath(exported.binding.exportId)).size;
  const originalAlloc = Buffer.alloc;
  let retainedCopy;
  const allocation = jest.spyOn(Buffer, 'alloc').mockImplementation((size, ...args) => {
    const bytes = originalAlloc(size, ...args);
    if (size === length) retainedCopy = bytes;
    return bytes;
  });
  value.state.captureRecoveryRead = true;
  let useCount = 0;
  try {
    await expect(value.service.download(req, req.body, () => { useCount++; }))
      .rejects.toHaveProperty('code', 'BACKUP_KEY_UNAVAILABLE');
  } finally { allocation.mockRestore(); }
  expect(value.state.recoveryBytesRead).toBe(true);
  expect(value.state.recoveryRootCloseFailed).toBe(true);
  expect(useCount).toBe(0);
  expect(retainedCopy.every(byte => byte === 0)).toBe(true);
});

test('invalid roots, missing identity and closed services fail without adopting or recreating state', async () => {
  const value = fixture();
  const req = value.request();
  expect(() => value.service.status(value.request({ authDenied: true }))).toThrow('BACKUP_KEY_OWNER_REQUIRED');
  const confirmationRequest = { opId: uuid(8150), expectedRevision: 0, type: 'INITIALIZE' };
  req.body = { request: confirmationRequest, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request: confirmationRequest, grant: confirmation.grant };
  await value.service.operate(req, req.body);

  fs.renameSync(value.deliveryRoot, `${value.deliveryRoot}.moved`);
  expect(value.service.status(req).state).toBe('recovery-required');
  expect(fs.existsSync(value.deliveryRoot)).toBe(false);
  expect(value.service.close()).toBeUndefined();
  expect(() => value.service.status(req)).toThrow('C07C_CLOSED');
});

test('ordinary operations before explicit initialization refuse without opening or quarantining storage', async () => {
  const value = fixture();
  const req = value.request();
  const request = { opId: uuid(8275), expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: uuid(8276) };
  req.body = { request, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request, grant: confirmation.grant };
  await expect(value.service.operate(req, req.body)).rejects.toHaveProperty('code', 'C07C_NOT_INITIALIZED');
  expect(value.service.status(req).state).toBe('not-initialized');
  expect(fs.existsSync(`${value.authDir}/backup-lifecycle`)).toBe(false);
});

test('ordinary operations refuse partially initialized storage before composing lifecycle state', async () => {
  const value = fixture();
  fs.mkdirSync(`${value.authDir}/backup-keys`, { mode: 0o700 });
  const req = value.request();
  const request = { opId: uuid(8276), expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: uuid(8277) };
  req.body = { request, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request, grant: confirmation.grant };
  await expect(value.service.operate(req, req.body)).rejects.toHaveProperty('code', 'C07C_RECOVERY_REQUIRED');
  expect(fs.existsSync(`${value.authDir}/backup-lifecycle`)).toBe(false);
});

test('Owner session revision is re-resolved after grant consumption and before lifecycle mutation', async () => {
  const value = fixture();
  const req = value.request();
  await confirmedOperate(value, req, { opId: uuid(8274), expectedRevision: 0, type: 'INITIALIZE' });
  const createRequest = { opId: uuid(8275), expectedRevision: 0,
    type: 'CREATE_CANDIDATE', keyId: uuid(8276) };
  req.body = { request: createRequest, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request: createRequest, grant: confirmation.grant };
  let liveChecks = 0;
  value.state.liveCheckHook = () => ++liveChecks < 3;
  await expect(value.service.operate(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  expect(liveChecks).toBe(3);
  value.state.liveCheckHook = null;
  expect(value.service.status(value.request()).revision).toBe(0);
  expect(fs.readdirSync(`${value.authDir}/backup-keys`)).toEqual([]);
});

test('Owner session revision is re-resolved after status and before operation context minting', async () => {
  const value = fixture();
  const req = value.request();
  await confirmedOperate(value, req, { opId: uuid(8278), expectedRevision: 0, type: 'INITIALIZE' });
  const request = { opId: uuid(8279), expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: uuid(8280) };
  req.body = { request, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request, grant: confirmation.grant };
  let liveChecks = 0;
  value.state.liveCheckHook = () => ++liveChecks < 6;
  await expect(value.service.operate(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  expect(liveChecks).toBe(6);
  value.state.liveCheckHook = null;
  expect(value.service.status(req).revision).toBe(0);
});

test('absent configured source roots stay dormant while production material validates present roots on each access', async () => {
  const value = fixture({ includeMissingDataRoot: true });
  const missingSource = value.optionalSourceRoot;
  const req = value.request();
  expect(value.service.status(req).state).toBe('not-initialized');
  await confirmedOperate(value, req, { opId: uuid(8280), expectedRevision: 0, type: 'INITIALIZE' });
  expect(fs.existsSync(missingSource)).toBe(false);
  await confirmedOperate(value, req, { opId: uuid(8281), expectedRevision: 0,
    type: 'CREATE_CANDIDATE', keyId: uuid(8282) });
  expect(fs.existsSync(missingSource)).toBe(false);
  fs.symlinkSync(`${value.authDir}/backup-keys`, missingSource);
  expect(value.service.status(req).state).toBe('recovery-required');
});

test('partial initialization and a missing lifecycle database stay recovery-required without repair', async () => {
  const partial = fixture();
  fs.mkdirSync(`${partial.authDir}/backup-keys`, { mode: 0o700 });
  const partialReq = partial.request();
  expect(partial.service.status(partialReq).state).toBe('recovery-required');
  await expect(confirmedOperate(partial, partialReq, { opId: uuid(8278), expectedRevision: 0,
    type: 'INITIALIZE' })).rejects.toHaveProperty('code', 'C07C_RECOVERY_REQUIRED');
  expect(fs.existsSync(`${partial.authDir}/backup-lifecycle`)).toBe(false);

  const missing = fixture();
  const req = missing.request();
  await confirmedOperate(missing, req, { opId: uuid(8279), expectedRevision: 0, type: 'INITIALIZE' });
  const lifecyclePath = `${missing.authDir}/backup-lifecycle/lifecycle.sqlite`;
  fs.renameSync(lifecyclePath, `${lifecyclePath}.moved`);
  expect(missing.service.status(req).state).toBe('recovery-required');
  expect(fs.existsSync(lifecyclePath)).toBe(false);
  const repeatedInit = { opId: uuid(8285), expectedRevision: 0, type: 'INITIALIZE' };
  req.body = { request: repeatedInit, password: 'fixture-owner-password' };
  const repeatedGrant = await missing.service.confirm(req, req.body);
  req.body = { request: repeatedInit, grant: repeatedGrant.grant };
  await expect(missing.service.operate(req, req.body)).rejects.toHaveProperty('code', 'C07C_UNSETTLED');
  expect(fs.existsSync(lifecyclePath)).toBe(false);
});

test('database initialization failure is fixed and leaves startup/status unable to auto-recreate it', async () => {
  const value = fixture({ DatabaseFactory: () => function BrokenDatabase() {
    throw new Error('private database constructor detail');
  } });
  const req = value.request();
  req.body = { request: { opId: uuid(8286), expectedRevision: 0, type: 'INITIALIZE' },
    password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request: { opId: uuid(8286), expectedRevision: 0, type: 'INITIALIZE' },
    grant: confirmation.grant };
  await expect(value.service.operate(req, req.body)).rejects.toHaveProperty('code', 'C07C_STORE_UNAVAILABLE');
  expect(fs.existsSync(`${value.authDir}/backup-keys`)).toBe(true);
  expect(value.service.status(req).state).toBe('recovery-required');
  expect(JSON.stringify(value.service.status(req))).not.toContain('private database constructor detail');
});

test('Owner recheck before database initialization leaves created roots recovery-required without a store write', async () => {
  const value = fixture();
  const req = value.request();
  const request = { opId: uuid(8287), expectedRevision: 0, type: 'INITIALIZE' };
  req.body = { request, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request, grant: confirmation.grant };
  let liveChecks = 0;
  value.state.liveCheckHook = () => ++liveChecks < 4;
  await expect(value.service.operate(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  expect(liveChecks).toBe(4);
  expect(fs.lstatSync(`${value.authDir}/backup-keys`).mode & 0o7777).toBe(0o700);
  expect(fs.lstatSync(value.deliveryRoot).mode & 0o7777).toBe(0o700);
  expect(fs.existsSync(`${value.authDir}/backup-lifecycle/lifecycle.sqlite`)).toBe(false);
  value.state.liveCheckHook = null;
  expect(value.service.status(req).state).toBe('recovery-required');
});

test('root-creation conflict is returned as a fixed code and leaves all unexpected children untouched', async () => {
  const failingFs = Object.create(fs);
  failingFs.mkdirSync = () => { throw Object.assign(new Error('private root location'), { code: 'EEXIST' }); };
  const value = fixture({ fs: failingFs });
  const req = value.request();
  req.body = { request: { opId: uuid(8283), expectedRevision: 0, type: 'INITIALIZE' },
    password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request: { opId: uuid(8283), expectedRevision: 0, type: 'INITIALIZE' },
    grant: confirmation.grant };
  await expect(value.service.operate(req, req.body)).rejects.toHaveProperty('code', 'C07B_CONFLICT');
  expect(fs.existsSync(`${value.authDir}/backup-keys`)).toBe(false);
  expect(fs.existsSync(value.deliveryRoot)).toBe(false);

  const unknownFs = Object.create(fs);
  unknownFs.mkdirSync = () => { throw Object.assign(new Error('private root detail'), { code: 'C07B_PRIVATE_DETAIL' }); };
  const unknown = fixture({ fs: unknownFs });
  const unknownReq = unknown.request();
  await expect(confirmedOperate(unknown, unknownReq, { opId: uuid(8284), expectedRevision: 0,
    type: 'INITIALIZE' })).rejects.toHaveProperty('code', 'BACKUP_KEY_UNAVAILABLE');
});

test('status re-resolves the exact Owner authorityRevision at the coordinator boundary', async () => {
  const value = fixture();
  const req = value.request();
  await confirmedOperate(value, req, { opId: uuid(8277), expectedRevision: 0, type: 'INITIALIZE' });
  let liveChecks = 0;
  value.state.liveCheckHook = () => ++liveChecks < 3;
  expect(() => value.service.status(req)).toThrow('BACKUP_KEY_OWNER_REQUIRED');
  expect(liveChecks).toBe(3);

  const mintFailure = fixture();
  const mintReq = mintFailure.request();
  await confirmedOperate(mintFailure, mintReq, { opId: uuid(8287), expectedRevision: 0, type: 'INITIALIZE' });
  let mintChecks = 0;
  mintFailure.state.liveCheckHook = () => ++mintChecks < 2;
  expect(() => mintFailure.service.status(mintReq)).toThrow('BACKUP_KEY_OWNER_REQUIRED');
  expect(mintChecks).toBe(2);
});

test('service factory rejects malformed dependencies and request authority without executing accessors', () => {
  const value = fixture();
  const dependencies = value.serviceDependencies();
  for (const invalid of [null, [], { ...dependencies, unexpected: true }, new Proxy(dependencies, {})]) {
    expect(() => createBackupKeysService(invalid)).toThrow('BACKUP_KEY_INVALID_CONFIGURATION');
  }
  const accessor = { ...dependencies };
  Object.defineProperty(accessor, 'fs', { enumerable: true, get() { throw new Error('fs getter executed'); } });
  expect(() => createBackupKeysService(accessor)).toThrow('BACKUP_KEY_INVALID_CONFIGURATION');
  expect(() => createBackupKeysService({ ...dependencies, crypto: {} }))
    .toThrow('BACKUP_KEY_INVALID_CONFIGURATION');
  expect(() => createBackupKeysService({ ...dependencies, verifyPassword: new Proxy(() => null, {}) }))
    .toThrow('BACKUP_KEY_INVALID_CONFIGURATION');

  for (const owner of [null, new Proxy(value.state.actor, {}),
    { ...value.state.actor, userId: 'invalid' }, { ...value.state.actor, authorityRevision: -1 }]) {
    const invalidAuthority = createBackupKeysService({ ...dependencies, getOwner: () => owner });
    expect(() => invalidAuthority.status(value.request())).toThrow('BACKUP_KEY_OWNER_REQUIRED');
    invalidAuthority.close();
  }
  const accessorActor = {};
  Object.defineProperties(accessorActor, { userId: { enumerable: true, get() { throw new Error('id getter'); } },
    sessionId: { enumerable: true, value: value.state.actor.sessionId },
    authorityRevision: { enumerable: true, value: value.state.actor.authorityRevision } });
  const accessorService = createBackupKeysService({ ...dependencies, getOwner: () => accessorActor });
  expect(() => accessorService.status(value.request())).toThrow('BACKUP_KEY_OWNER_REQUIRED');
  accessorService.close();
});

test('Owner and disabled-operation failures erase request credentials before returning', async () => {
  const enabled = fixture();
  const action = { opId: uuid(8271), expectedRevision: 0, type: 'INITIALIZE' };
  const deniedReq = enabled.request({ authDenied: true,
    body: { request: action, password: 'owner password' } });
  await expect(enabled.service.confirm(deniedReq, deniedReq.body))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  expect(Object.hasOwn(deniedReq.body, 'password')).toBe(false);
  deniedReq.body = { request: action, grant: 'opaque' };
  await expect(enabled.service.operate(deniedReq, deniedReq.body))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  expect(Object.hasOwn(deniedReq.body, 'grant')).toBe(false);

  const invalidOperationReq = enabled.request();
  const downloadRequest = { opId: uuid(8273), expectedRevision: 0, type: 'DOWNLOAD_RECOVERY',
    binding: { modelId: enabled.config.modelId, purpose: 'portable-backup', keyId: uuid(8274),
      fingerprint: 'a'.repeat(64), keyGeneration: 1, exportId: uuid(8275), exportGeneration: 1,
      descriptorVersion: 1, descriptorSha256: 'b'.repeat(64) } };
  invalidOperationReq.body = { request: downloadRequest, password: 'fixture-owner-password' };
  const downloadGrant = await enabled.service.confirm(invalidOperationReq, invalidOperationReq.body);
  invalidOperationReq.body = { request: downloadRequest, grant: downloadGrant.grant };
  await expect(enabled.service.operate(invalidOperationReq, invalidOperationReq.body))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  expect(Object.hasOwn(invalidOperationReq.body, 'grant')).toBe(false);

  const disabled = fixture({ enabled: false });
  const disabledReq = disabled.request({ body: { request: action, grant: 'opaque' } });
  await expect(disabled.service.operate(disabledReq, disabledReq.body))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_MANAGEMENT_DISABLED');
  expect(Object.hasOwn(disabledReq.body, 'grant')).toBe(false);
});

test('confirmation and operation envelopes erase writable credential properties even when non-configurable', async () => {
  const value = fixture();
  const req = value.request();
  const action = { opId: uuid(8272), expectedRevision: 0, type: 'INITIALIZE' };
  const confirmationBody = { request: action };
  Object.defineProperty(confirmationBody, 'password', { value: 'fixture-owner-password',
    enumerable: true, configurable: false, writable: true });
  const confirmation = await value.service.confirm(req, confirmationBody);
  expect(confirmationBody.password).toBeUndefined();

  const operationBody = { request: action };
  Object.defineProperty(operationBody, 'grant', { value: confirmation.grant,
    enumerable: true, configurable: false, writable: true });
  await expect(value.service.operate(req, operationBody)).resolves.toMatchObject({ state: 'ready' });
  expect(operationBody.grant).toBeUndefined();
});

test('restore rejects zero, mixed, malformed and oversized sources after stripping request-local fields', async () => {
  const value = fixture({ enabled: false });
  const binding = { jobId: uuid(8270), sha256: '1'.repeat(64), phase: 'preview' };
  const req = value.request({ body: { unrelated: 'safe' } });
  await expect(value.service.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');

  req.body = { passphrase: 'fixture', managedKey: {} };
  await expect(value.service.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  expect(Object.hasOwn(req.body, 'passphrase')).toBe(false);
  expect(Object.hasOwn(req.body, 'managedKey')).toBe(false);

  req.body = { passphrase: 'fixture', keyConfirmation: {} };
  await expect(value.service.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');

  const enabled = fixture();
  const missingConfirmationReq = enabled.request({ body: { recoveryFile: 'incomplete artifact' } });
  await expect(enabled.service.withRestoreMaterial(missingConfirmationReq, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');
  expect(Object.hasOwn(missingConfirmationReq.body, 'recoveryFile')).toBe(false);

  const enabledReq = enabled.request({ body: { recoveryFile: 'x'.repeat(8193),
    keyConfirmation: { request: {}, grant: 'token' } } });
  await expect(enabled.service.withRestoreMaterial(enabledReq, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  expect(Object.hasOwn(enabledReq.body, 'recoveryFile')).toBe(false);
  expect(Object.hasOwn(enabledReq.body, 'keyConfirmation')).toBe(false);

  const frozenBody = {};
  Object.defineProperty(frozenBody, 'passphrase', { value: 'cannot-strip', enumerable: true,
    configurable: false, writable: false });
  req.body = frozenBody;
  await expect(value.service.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
});
