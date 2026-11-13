'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const requestHttp = require('supertest');
const NativeDatabase = require('better-sqlite3');
const { createBackupKeysService } = require('../lib/services/backup-keys');
const { createBackupKeysRouter } = require('../routes/backup-keys');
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

function makeFaultingDatabase(NativeDatabase, state) {
  function FaultingDatabase(...args) {
    const database = new NativeDatabase(...args);
    const prepare = database.prepare.bind(database);
    database.prepare = sql => {
      const statement = prepare(sql);
      if (!sql.startsWith('UPDATE lifecycle_operations SET')) return statement;
      return new Proxy(statement, {
        get(target, key) {
          if (key === 'run') return (...values) => {
            if (state.failNextLeaseAccounting) {
              state.failNextLeaseAccounting = false;
              throw new Error('injected final lease accounting fault');
            }
            return target.run(...values);
          };
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    };
    return database;
  }
  return FaultingDatabase;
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

test('construction and Owner status are dormant; explicit initialize creates only the fixed private roots', async () => {
  const value = fixture();
  const req = value.request();
  expect(value.service.status(req)).toMatchObject({ enabled: true, state: 'not-initialized', revision: null,
    keys: [], exports: [], operations: [], recoveryRequired: false });
  expect(() => value.service.selectExport(req, { mode: 'managed-key', modelId: value.config.modelId,
    keyId: uuid(8100), fingerprint: 'a'.repeat(64), expectedRevision: 0 }))
    .toThrow('C07C_NOT_INITIALIZED');
  expect(fs.existsSync(`${value.authDir}/backup-keys`)).toBe(false);
  expect(fs.existsSync(`${value.authDir}/backup-lifecycle`)).toBe(false);
  expect(fs.existsSync(value.deliveryRoot)).toBe(false);

  const initialized = await confirmedOperate(value, req, { opId: uuid(8110), expectedRevision: 0, type: 'INITIALIZE' });
  expect(initialized).toMatchObject({ enabled: true, state: 'ready', revision: 0, recoveryRequired: false });
  for (const directory of [`${value.authDir}/backup-keys`, `${value.authDir}/backup-lifecycle`, value.deliveryRoot]) {
    const stat = fs.lstatSync(directory);
    expect(stat.isDirectory()).toBe(true);
    expect(stat.uid).toBe(process.getuid());
    expect(stat.mode & 0o7777).toBe(0o700);
  }
  expect(value.service.status(req).revision).toBe(0);
  const repeated = await confirmedOperate(value, req, { opId: uuid(8111), expectedRevision: 0, type: 'INITIALIZE' });
  expect(repeated).toMatchObject({ state: 'ready', revision: 0 });
  const descriptorsBefore = fs.readdirSync('/proc/self/fd').length;
  for (let index = 0; index < 20; index++) expect(value.service.status(req).revision).toBe(0);
  const descriptorsAfter = fs.readdirSync('/proc/self/fd').length;
  expect(descriptorsAfter).toBeLessThanOrEqual(descriptorsBefore + 1);
});

test('invalid enabled configuration remains not-configured and creates no filesystem children', async () => {
  const value = fixture({ env: { BACKUP_KEY_MANAGEMENT_ENABLED: 'true' } });
  const req = value.request();
  expect(value.config.state).toBe('not-configured');
  expect(value.service.status(req)).toMatchObject({ enabled: false, state: 'not-configured', modelId: null,
    revision: null, keys: [], exports: [], operations: [] });
  req.body = { request: { opId: uuid(8109), expectedRevision: 0, type: 'INITIALIZE' },
    password: 'must-be-removed' };
  await expect(value.service.confirm(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_NOT_CONFIGURED');
  expect(Object.hasOwn(req.body, 'password')).toBe(false);
  expect(fs.existsSync(`${value.authDir}/backup-keys`)).toBe(false);
  expect(fs.existsSync(value.deliveryRoot)).toBe(false);
});

test('public lifecycle flow creates, publishes, acknowledges and activates a key; status and download expose only safe metadata', async () => {
  const value = fixture();
  const req = value.request();
  const { exported } = await prepareActiveKey(value, req);
  const status = value.service.status(req);
  expect(status).toMatchObject({ state: 'ready', revision: 5, recoveryRequired: false });
  expect(status.keys.map(key => key.role)).toEqual(['active']);
  expect(status.exports[0]).toMatchObject({ status: 'acknowledged', descriptorVersion: 1 });
  expect(status.operations).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'CREATE_CANDIDATE', phase: 'DONE', code: 'C07C_DONE' }),
    expect.objectContaining({ type: 'EXPORT_RECOVERY', phase: 'DONE', binding: exported.binding })
  ]));
  expect(JSON.stringify(status)).not.toContain('fixture-owner-password');
  expect(JSON.stringify(status)).not.toContain('material');

  const active = status.keys[0];
  const selection = { mode: 'managed-key', modelId: value.config.modelId, keyId: active.keyId,
    fingerprint: active.fingerprint, expectedRevision: status.revision };
  const selected = value.service.selectExport(req, selection);
  let retainedMaterial;
  await expect(value.service.withExportMaterial(selected.authority, selected.selection, uuid(8120), bytes => {
    retainedMaterial = bytes;
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect(bytes.length).toBe(43);
    return 'must-not-escape';
  })).resolves.toBeUndefined();
  expect(retainedMaterial.every(byte => byte === 0)).toBe(true);
  await expect(value.service.withExportMaterial(selected.authority, selected.selection, uuid(8121), () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_AUTHORITY_REQUIRED');

  const artifactPath = value.artifactPath(exported.binding.exportId);
  const expectedBytes = fs.readFileSync(artifactPath);
  const downloadRequest = { opId: uuid(8122), expectedRevision: status.revision,
    type: 'DOWNLOAD_RECOVERY', binding: exported.binding };
  req.params = { exportId: exported.binding.exportId };
  req.body = { request: downloadRequest, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  expect(Object.hasOwn(req.body, 'password')).toBe(false);
  req.body = { request: downloadRequest, grant: confirmation.grant };
  let downloaded;
  await expect(value.service.download(req, req.body, async bytes => {
    expect(bytes.equals(expectedBytes)).toBe(true);
    downloaded = bytes;
  })).resolves.toBeUndefined();
  expect(Object.hasOwn(req.body, 'grant')).toBe(false);
  expect(downloaded.every(byte => byte === 0)).toBe(true);
  expectedBytes.fill(0);

  fs.writeFileSync(artifactPath, 'invalid canonical recovery fixture', { mode: 0o600, flag: 'w' });
  const corruptDownloadRequest = { opId: uuid(8127), expectedRevision: status.revision,
    type: 'DOWNLOAD_RECOVERY', binding: exported.binding };
  req.body = { request: corruptDownloadRequest, password: 'fixture-owner-password' };
  const corruptConfirmation = await value.service.confirm(req, req.body);
  req.body = { request: corruptDownloadRequest, grant: corruptConfirmation.grant };
  let corruptUseCount = 0;
  await expect(value.service.download(req, req.body, () => { corruptUseCount++; }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_UNAVAILABLE');
  expect(corruptUseCount).toBe(0);
  expect(fs.readFileSync(artifactPath, 'utf8')).toBe('invalid canonical recovery fixture');

  const staleDownloadRequest = { opId: uuid(8125), expectedRevision: status.revision,
    type: 'DOWNLOAD_RECOVERY', binding: exported.binding };
  req.body = { request: staleDownloadRequest, password: 'fixture-owner-password' };
  const staleDownloadConfirmation = await value.service.confirm(req, req.body);
  req.body = { request: staleDownloadRequest, grant: staleDownloadConfirmation.grant };
  let liveChecks = 0;
  value.state.liveCheckHook = () => ++liveChecks < 5;
  let staleDownloadUse = 0;
  await expect(value.service.download(req, req.body, () => { staleDownloadUse++; }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  expect(staleDownloadUse).toBe(0);
  value.state.liveCheckHook = null;

  const unavailableRequest = { opId: uuid(8123), expectedRevision: status.revision,
    type: 'DOWNLOAD_RECOVERY', binding: exported.binding };
  req.body = { request: unavailableRequest, password: 'fixture-owner-password' };
  const unavailableConfirmation = await value.service.confirm(req, req.body);
  req.body = { request: unavailableRequest, grant: unavailableConfirmation.grant };
  fs.unlinkSync(artifactPath);
  let useCount = 0;
  await expect(value.service.download(req, req.body, () => { useCount++; }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_MATERIAL_UNAVAILABLE');
  expect(useCount).toBe(0);
  expect(fs.existsSync(artifactPath)).toBe(false);

  const sentinelPath = `${value.root}/foreign-sentinel`;
  fs.writeFileSync(sentinelPath, 'generated non-secret sentinel', { mode: 0o600, flag: 'wx' });
  fs.symlinkSync(sentinelPath, artifactPath);
  const unsafeDownloadRequest = { opId: uuid(8126), expectedRevision: status.revision,
    type: 'DOWNLOAD_RECOVERY', binding: exported.binding };
  req.body = { request: unsafeDownloadRequest, password: 'fixture-owner-password' };
  const unsafeConfirmation = await value.service.confirm(req, req.body);
  req.body = { request: unsafeDownloadRequest, grant: unsafeConfirmation.grant };
  await expect(value.service.download(req, req.body, () => { useCount++; }))
    .rejects.toHaveProperty('code', 'C07B_UNSAFE_PATH');
  expect(useCount).toBe(0);
  expect(fs.readFileSync(sentinelPath, 'utf8')).toBe('generated non-secret sentinel');
  fs.unlinkSync(artifactPath);
  fs.unlinkSync(sentinelPath);

  const unavailableStoreRequest = { opId: uuid(8124), expectedRevision: status.revision,
    type: 'DOWNLOAD_RECOVERY', binding: exported.binding };
  req.body = { request: unavailableStoreRequest, password: 'fixture-owner-password' };
  const unavailableStoreConfirmation = await value.service.confirm(req, req.body);
  req.body = { request: unavailableStoreRequest, grant: unavailableStoreConfirmation.grant };
  const lifecyclePath = `${value.authDir}/backup-lifecycle/lifecycle.sqlite`;
  fs.renameSync(lifecyclePath, `${lifecyclePath}.moved`);
  await expect(value.service.download(req, req.body, () => { useCount++; }))
    .rejects.toHaveProperty('code', 'C07C_UNSAFE_PATH');
  expect(useCount).toBe(0);
  expect(fs.existsSync(lifecyclePath)).toBe(false);
});

test('export selection is detached and rejects stale, unknown, non-active and malformed keys', async () => {
  const value = fixture();
  const req = value.request();
  await prepareActiveKey(value, req);
  const status = value.service.status(req);
  const key = status.keys[0];
  const selection = managedSelection(value.config, status.revision, key);
  expect(value.service.selectExport(req, selection).selection).toEqual(selection);
  expect(() => value.service.selectExport(req, { ...selection, expectedRevision: status.revision + 1 }))
    .toThrow('C07C_REVISION_MISMATCH');
  expect(() => value.service.selectExport(req, { ...selection, keyId: uuid(8290) }))
    .toThrow('C07C_INVALID_TRANSITION');
  expect(() => value.service.selectExport(req, { ...selection, modelId: uuid(8291) }))
    .toThrow('C07C_INVALID_INPUT');
  expect(() => value.service.selectExport(req, { ...selection, fingerprint: 'not-a-digest' }))
    .toThrow('BACKUP_KEY_INVALID_INPUT');
});

test('managed export authority is one-job, current-owner, exact-selection and requires a valid fresh lease ID', async () => {
  const value = fixture();
  const req = value.request();
  await prepareActiveKey(value, req);
  const status = value.service.status(req);
  const selection = managedSelection(value.config, status.revision, status.keys[0]);
  const selected = value.service.selectExport(req, selection);
  await expect(value.service.withExportMaterial({}, selection, uuid(8292), () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_AUTHORITY_REQUIRED');
  await expect(value.service.withExportMaterial(selected.authority, selection, 'invalid', () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_AUTHORITY_REQUIRED');
  const altered = { ...selection, fingerprint: 'f'.repeat(64) };
  await expect(value.service.withExportMaterial(selected.authority, altered, uuid(8293), () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_AUTHORITY_REQUIRED');
  value.state.liveCheckHook = () => false;
  await expect(value.service.withExportMaterial(selected.authority, selection, uuid(8294), () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  value.state.liveCheckHook = null;
  let contextChecks = 0;
  value.state.liveCheckHook = () => ++contextChecks < 4;
  await expect(value.service.withExportMaterial(selected.authority, selection, uuid(8297), () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  expect(contextChecks).toBe(4);
  value.state.liveCheckHook = null;

  const randomFail = Object.create(crypto);
  randomFail.randomUUID = () => { throw new Error('random UUID unavailable'); };
  const invalidUuid = fixture({ crypto: Object.assign(Object.create(crypto), { randomUUID: () => 'not-a-uuid' }) });
  const invalidReq = invalidUuid.request();
  await prepareActiveKey(invalidUuid, invalidReq);
  const invalidStatus = invalidUuid.service.status(invalidReq);
  const invalidSelection = managedSelection(invalidUuid.config, invalidStatus.revision, invalidStatus.keys[0]);
  const invalidAuthority = invalidUuid.service.selectExport(invalidReq, invalidSelection);
  await expect(invalidUuid.service.withExportMaterial(invalidAuthority.authority, invalidSelection,
    uuid(8295), () => {})).rejects.toHaveProperty('code', 'BACKUP_KEY_UNAVAILABLE');
  const failing = fixture({ crypto: randomFail });
  const failingReq = failing.request();
  await prepareActiveKey(failing, failingReq);
  const failingStatus = failing.service.status(failingReq);
  const failingSelection = managedSelection(failing.config, failingStatus.revision, failingStatus.keys[0]);
  const failingAuthority = failing.service.selectExport(failingReq, failingSelection);
  await expect(failing.service.withExportMaterial(failingAuthority.authority, failingSelection,
    uuid(8296), () => {})).rejects.toHaveProperty('code', 'BACKUP_KEY_UNAVAILABLE');

  const replayCrypto = Object.create(crypto);
  replayCrypto.randomUUID = () => uuid(8298);
  const replay = fixture({ crypto: replayCrypto });
  const replayReq = replay.request();
  await prepareActiveKey(replay, replayReq);
  const replayStatus = replay.service.status(replayReq);
  const replaySelection = managedSelection(replay.config, replayStatus.revision, replayStatus.keys[0]);
  const firstAuthority = replay.service.selectExport(replayReq, replaySelection);
  await expect(replay.service.withExportMaterial(firstAuthority.authority, replaySelection, uuid(8299), () => {}))
    .resolves.toBeUndefined();
  const secondAuthority = replay.service.selectExport(replayReq, replaySelection);
  await expect(replay.service.withExportMaterial(secondAuthority.authority, replaySelection, uuid(8300), () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_MATERIAL_UNAVAILABLE');

  const unavailable = fixture();
  const unavailableReq = unavailable.request();
  await prepareActiveKey(unavailable, unavailableReq);
  const unavailableStatus = unavailable.service.status(unavailableReq);
  const unavailableSelection = managedSelection(unavailable.config, unavailableStatus.revision,
    unavailableStatus.keys[0]);
  const unavailableAuthority = unavailable.service.selectExport(unavailableReq, unavailableSelection);
  fs.renameSync(unavailable.deliveryRoot, `${unavailable.deliveryRoot}.moved`);
  await expect(unavailable.service.withExportMaterial(unavailableAuthority.authority,
    unavailableSelection, uuid(8297), () => {})).rejects.toHaveProperty('code', 'C07C_RECOVERY_REQUIRED');
});

test('same-revision persisted key-role drift cannot authorize managed encryption or decryption', async () => {
  const value = fixture();
  const req = value.request();
  await prepareActiveKey(value, req);
  const status = value.service.status(req);
  const selection = managedSelection(value.config, status.revision, status.keys[0]);
  const selected = value.service.selectExport(req, selection);
  const database = new NativeDatabase(`${value.authDir}/backup-lifecycle/lifecycle.sqlite`);
  const row = database.prepare('SELECT snapshot_json FROM lifecycle_head WHERE singleton = 1').get();
  const snapshot = JSON.parse(row.snapshot_json);
  snapshot.keys[0].role = 'decrypt-only';
  database.prepare('UPDATE lifecycle_head SET snapshot_json = ? WHERE singleton = 1')
    .run(JSON.stringify(snapshot));
  database.close();
  await expect(value.service.withExportMaterial(selected.authority, selection, uuid(8310), () => {}))
    .rejects.toHaveProperty('code', 'C07C_INVALID_TRANSITION');

  const changedDatabase = new NativeDatabase(`${value.authDir}/backup-lifecycle/lifecycle.sqlite`);
  const updatedRow = changedDatabase.prepare('SELECT snapshot_json FROM lifecycle_head WHERE singleton = 1').get();
  const updatedSnapshot = JSON.parse(updatedRow.snapshot_json);
  updatedSnapshot.keys[0].role = 'retired';
  updatedSnapshot.keys[0].reason = 'reported-lost';
  changedDatabase.prepare('UPDATE lifecycle_head SET snapshot_json = ? WHERE singleton = 1')
    .run(JSON.stringify(updatedSnapshot));
  changedDatabase.close();
  const restoreBinding = { jobId: uuid(8311), sha256: 'a'.repeat(64), phase: 'preview' };
  const restoreRequest = restoreAction(restoreBinding, status.revision,
    crypto.createHash('sha256').update(JSON.stringify(selection), 'utf8').digest('hex'), 8312);
  req.body = { managedKey: selection, keyConfirmation: { request: restoreRequest, grant: 'opaque' } };
  await expect(value.service.withRestoreMaterial(req,
    restoreBinding, () => {}))
    .rejects.toHaveProperty('code', 'C07C_INVALID_TRANSITION');
  expect(Object.hasOwn(req.body, 'managedKey')).toBe(false);
});

test('recovery-file restore is canonical, request-local, model-independent and wipes its borrowed bytes', async () => {
  const original = fixture();
  const req = original.request();
  const { exported } = await prepareActiveKey(original, req);
  const artifactBytes = fs.readFileSync(original.artifactPath(exported.binding.exportId));
  const recoveryText = artifactBytes.toString('utf8');
  const sourceSha256 = crypto.createHash('sha256').update(artifactBytes).digest('hex');
  artifactBytes.fill(0);

  const fresh = fixture({ modelId: uuid(8130) });
  const freshReq = fresh.request();
  const binding = { jobId: uuid(8131), sha256: 'a'.repeat(64), phase: 'preview' };
  const request = restoreAction(binding, 0, sourceSha256, 8132);
  freshReq.body = { recoveryFile: recoveryText, keyConfirmation: null, requestMarker: 'retained' };
  const confirmed = await fresh.service.confirm(freshReq,
    { request, password: 'fixture-owner-password' });
  freshReq.body.keyConfirmation = { request, grant: confirmed.grant };
  let retainedMaterial;
  await expect(fresh.service.withRestoreMaterial(freshReq, binding, bytes => {
    retainedMaterial = bytes;
    expect(bytes.toString('utf8')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    return 'private-consumer-result';
  })).resolves.toBeUndefined();
  expect(Object.hasOwn(freshReq.body, 'recoveryFile')).toBe(false);
  expect(Object.hasOwn(freshReq.body, 'keyConfirmation')).toBe(false);
  expect(freshReq.body.requestMarker).toBe('retained');
  expect(retainedMaterial.every(byte => byte === 0)).toBe(true);
  expect(fs.existsSync(`${fresh.authDir}/backup-lifecycle/lifecycle.sqlite`)).toBe(false);
  expect(fresh.service.status(freshReq).state).toBe('not-initialized');

  freshReq.body = { recoveryFile: '\ud800', keyConfirmation: { request: {}, grant: 'opaque' } };
  await expect(fresh.service.withRestoreMaterial(freshReq, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');

  const staleBinding = { jobId: uuid(8133), sha256: '9'.repeat(64), phase: 'apply' };
  const staleRequest = restoreAction(staleBinding, 0, sourceSha256, 8134);
  freshReq.body = { request: staleRequest, password: 'fixture-owner-password' };
  const staleConfirmation = await fresh.service.confirm(freshReq, freshReq.body);
  freshReq.body = { recoveryFile: recoveryText,
    keyConfirmation: { request: staleRequest, grant: staleConfirmation.grant } };
  let liveChecks = 0;
  fresh.state.liveCheckHook = () => ++liveChecks < 3;
  let staleUseCount = 0;
  await expect(fresh.service.withRestoreMaterial(freshReq, staleBinding, () => { staleUseCount++; }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  expect(staleUseCount).toBe(0);
  expect(Object.hasOwn(freshReq.body, 'recoveryFile')).toBe(false);
});

test('malformed uploaded recovery is rejected after exact step-up without creating lifecycle state', async () => {
  const value = fixture();
  const req = value.request();
  const binding = { jobId: uuid(8135), sha256: '8'.repeat(64), phase: 'preview' };
  const recoveryText = '{"not":"a recovery artifact"}\n';
  const sourceSha256 = crypto.createHash('sha256').update(recoveryText, 'utf8').digest('hex');
  const request = restoreAction(binding, 0, sourceSha256, 8136);
  req.body = { request, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { recoveryFile: recoveryText, keyConfirmation: { request, grant: confirmation.grant } };
  let useCount = 0;
  await expect(value.service.withRestoreMaterial(req, binding, () => { useCount++; }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_RECOVERY_FILE_INVALID');
  expect(useCount).toBe(0);
  expect(Object.hasOwn(req.body, 'recoveryFile')).toBe(false);
  expect(Object.hasOwn(req.body, 'keyConfirmation')).toBe(false);
  expect(fs.existsSync(`${value.authDir}/backup-lifecycle`)).toBe(false);
});

test('managed restore binds the exact Owner grant to key/revision/job/hash/phase, awaits use and wipes material', async () => {
  const value = fixture();
  const req = value.request();
  await prepareActiveKey(value, req);
  const status = value.service.status(req);
  const selection = managedSelection(value.config, status.revision, status.keys[0]);
  const selectionSha = crypto.createHash('sha256')
    .update(JSON.stringify(selection), 'utf8').digest('hex');
  const binding = { jobId: uuid(8160), sha256: 'c'.repeat(64), phase: 'preview' };
  const request = restoreAction(binding, status.revision, selectionSha, 8161);
  req.body = { request, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { managedKey: selection, keyConfirmation: { request, grant: confirmation.grant } };
  let retained;
  await expect(value.service.withRestoreMaterial(req, binding, async bytes => {
    retained = bytes;
    expect(bytes.length).toBe(43);
    await Promise.resolve();
    return 'must-not-escape';
  })).resolves.toBeUndefined();
  expect(Object.hasOwn(req.body, 'managedKey')).toBe(false);
  expect(Object.hasOwn(req.body, 'keyConfirmation')).toBe(false);
  expect(retained.every(byte => byte === 0)).toBe(true);

  req.body = { managedKey: selection, keyConfirmation: 'malformed-confirmation' };
  await expect(value.service.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');

  const invalidGrantRequest = restoreAction(binding, status.revision, selectionSha, 8164);
  req.body = { managedKey: selection,
    keyConfirmation: { request: invalidGrantRequest, grant: 'not-a-real-grant' } };
  await expect(value.service.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');

  const foreignSelection = { ...selection, modelId: uuid(8166) };
  req.body = { managedKey: foreignSelection, keyConfirmation: { request: {}, grant: 'opaque' } };
  await expect(value.service.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'C07C_INVALID_INPUT');
  const staleSelection = { ...selection, expectedRevision: status.revision + 1 };
  req.body = { managedKey: staleSelection, keyConfirmation: { request: {}, grant: 'opaque' } };
  await expect(value.service.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'C07C_REVISION_MISMATCH');

  const staleContextRequest = restoreAction(binding, status.revision, selectionSha, 8165);
  req.body = { request: staleContextRequest, password: 'fixture-owner-password' };
  const staleContextConfirmation = await value.service.confirm(req, req.body);
  req.body = { managedKey: selection, keyConfirmation: {
    request: staleContextRequest, grant: staleContextConfirmation.grant
  } };
  let contextChecks = 0;
  value.state.liveCheckHook = () => ++contextChecks < 5;
  await expect(value.service.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  expect(contextChecks).toBe(5);
  value.state.liveCheckHook = null;

  const wrongBinding = { jobId: binding.jobId, sha256: 'd'.repeat(64), phase: 'preview' };
  const wrongRequest = restoreAction(wrongBinding, status.revision, selectionSha, 8162);
  req.body = { request: wrongRequest, password: 'fixture-owner-password' };
  const wrongConfirmation = await value.service.confirm(req, req.body);
  req.body = { managedKey: selection, keyConfirmation: { request: wrongRequest, grant: wrongConfirmation.grant } };
  await expect(value.service.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');

  const replayRequest = restoreAction(binding, status.revision, selectionSha, 8161);
  req.body = { request: replayRequest, password: 'fixture-owner-password' };
  const replayConfirmation = await value.service.confirm(req, req.body);
  req.body = { managedKey: selection, keyConfirmation: { request: replayRequest, grant: replayConfirmation.grant } };
  await expect(value.service.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_MATERIAL_UNAVAILABLE');

  const callbackError = Object.assign(new Error('caller restore classification'), { code: 'CALLER_APPLY_FAILED' });
  const failingRequest = restoreAction(binding, status.revision, selectionSha, 8163);
  req.body = { request: failingRequest, password: 'fixture-owner-password' };
  const failingConfirmation = await value.service.confirm(req, req.body);
  req.body = { managedKey: selection, keyConfirmation: { request: failingRequest, grant: failingConfirmation.grant } };
  await expect(value.service.withRestoreMaterial(req, binding, () => { throw callbackError; }))
    .rejects.toBe(callbackError);
});

test('managed restore reports accounting-only uncertainty after successful consumer use and retains its lifecycle fence', async () => {
  const value = fixture({ DatabaseFactory: makeFaultingDatabase });
  const req = value.request();
  await prepareActiveKey(value, req);
  const status = value.service.status(req);
  const selection = managedSelection(value.config, status.revision, status.keys[0]);
  const selectionSha = crypto.createHash('sha256').update(JSON.stringify(selection), 'utf8').digest('hex');
  const binding = { jobId: uuid(8170), sha256: 'e'.repeat(64), phase: 'apply' };
  const request = restoreAction(binding, status.revision, selectionSha, 8171);
  req.body = { request, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { managedKey: selection, keyConfirmation: { request, grant: confirmation.grant } };
  let applied = false;
  await expect(value.service.withRestoreMaterial(req, binding, () => {
    applied = true;
    value.state.failNextLeaseAccounting = true;
  })).rejects.toHaveProperty('code', 'BACKUP_KEY_ACCOUNTING_UNCERTAIN');
  expect(applied).toBe(true);

  expect(() => value.service.close()).not.toThrow();
  const restarted = value.createService();
  const statusAfterRestart = restarted.status(req);
  expect(statusAfterRestart.state).toBe('recovery-required');
  expect(statusAfterRestart.operations).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'LEASE_DECRYPT', phase: 'INTENT', code: null })
  ]));
  try { restarted.close(); } catch (_) { /* retain generated fault evidence until fixture cleanup */ }
});

test('legacy passphrase restore stays available when key management is disabled and preserves callback errors', async () => {
  const value = fixture({ enabled: false });
  const req = value.request({ body: { passphrase: ' exact fixture passphrase ' } });
  const binding = { jobId: uuid(8140), sha256: 'b'.repeat(64), phase: 'apply' };
  let retained;
  await expect(value.service.withRestoreMaterial(req, binding, bytes => {
    retained = bytes;
    expect(bytes.toString('utf8')).toBe(' exact fixture passphrase ');
    return 'not serialized';
  })).resolves.toBeUndefined();
  expect(Object.hasOwn(req.body, 'passphrase')).toBe(false);
  expect(retained.every(byte => byte === 0)).toBe(true);

  const callbackError = Object.assign(new Error('caller classification'), { code: 'CALLER_RESTORE_FAILED' });
  req.body = { passphrase: 'another secret' };
  await expect(value.service.withRestoreMaterial(req, binding, () => { throw callbackError; }))
    .rejects.toBe(callbackError);
  expect(Object.hasOwn(req.body, 'passphrase')).toBe(false);

  req.body = { passphrase: 'stale-session secret' };
  let liveChecks = 0;
  value.state.liveCheckHook = () => ++liveChecks < 2;
  let useCount = 0;
  await expect(value.service.withRestoreMaterial(req, binding, () => { useCount++; }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_OWNER_REQUIRED');
  expect(useCount).toBe(0);
  expect(Object.hasOwn(req.body, 'passphrase')).toBe(false);
  value.state.liveCheckHook = null;

  req.body = { passphrase: 'x'.repeat(1025) };
  await expect(value.service.withRestoreMaterial(req, binding, () => {}))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');
  expect(Object.hasOwn(req.body, 'passphrase')).toBe(false);

  req.body = { request: { opId: uuid(8141), expectedRevision: 0, type: 'INITIALIZE' },
    password: 'should-be-removed' };
  await expect(value.service.confirm(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_MANAGEMENT_DISABLED');
  expect(Object.hasOwn(req.body, 'password')).toBe(false);
});
