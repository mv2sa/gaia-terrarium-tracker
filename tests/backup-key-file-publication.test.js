'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { makeMaterialFixture, uuid } = require('./helpers/backup-key-material-fixtures');
const { getKeyAdapterFailure } = require('../lib/backup-key-material');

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

async function preparedBinding(adapter, identity, exportNumber = 201, context) {
  return adapter.describeRecovery({ modelId: identity.modelId, purpose: identity.purpose,
    keyId: identity.keyId, fingerprint: identity.fingerprint, keyGeneration: 1,
    exportId: uuid(exportNumber), exportGeneration: 1, descriptorVersion: 1 }, context);
}

function fileDigest(file) {
  const buffer = fs.readFileSync(file);
  try { return crypto.createHash('sha256').update(buffer).digest('hex'); }
  finally { buffer.fill(0); }
}

test('describes then create-only publishes a canonical recovery artifact with durable metadata only', async () => {
  const authorityCalls = [];
  const context = { operation: 'fixture recovery flow' };
  const fixture = makeFixture({ assertAuthority(ctx, action, binding) {
    authorityCalls.push({ sameContext: ctx === context, action, binding });
    return true;
  } });
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(120) }, context);
  const binding = await preparedBinding(fixture.adapter, identity, 201, context);
  const expectedPath = `${fixture.recoveryRoot}/${uuid(201)}.recovery.key`;
  const result = await fixture.adapter.publishRecovery(binding, context);
  const stat = fs.lstatSync(expectedPath);

  expect(result).toEqual({ binding, published: true, durable: true });
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result.binding)).toBe(true);
  expect(Object.keys(result)).toEqual(['binding', 'published', 'durable']);
  expect(stat.isFile()).toBe(true);
  expect(stat.uid).toBe(process.getuid());
  expect(stat.mode & 0o7777).toBe(0o600);
  expect(stat.nlink).toBe(1);
  expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([`${uuid(201)}.recovery.key`]);
  expect(JSON.stringify(result)).not.toContain('operation');
  expect(authorityCalls.map(call => call.action)).toEqual([
    'C07B_CREATE_KEY', 'C07B_DESCRIBE_RECOVERY', 'C07B_PUBLISH_RECOVERY'
  ]);
  expect(authorityCalls.every(call => call.sameContext)).toBe(true);
  expect(authorityCalls[1].binding).toEqual({ modelId: identity.modelId, purpose: identity.purpose,
    keyId: identity.keyId, fingerprint: identity.fingerprint, keyGeneration: 1,
    exportId: uuid(201), exportGeneration: 1, descriptorVersion: 1 });
  expect(authorityCalls[2].binding).toEqual(binding);
});

test('republication conflicts without replacement and returns trusted failure evidence', async () => {
  const fixture = makeFixture();
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(121) });
  const binding = await preparedBinding(fixture.adapter, identity, 202);
  await fixture.adapter.publishRecovery(binding);
  const target = `${fixture.recoveryRoot}/${uuid(202)}.recovery.key`;
  const before = fileDigest(target);
  const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
  expect(error.code).toBe('C07B_CONFLICT');
  expect(error.message).toBe('C07B_CONFLICT');
  expect(error.cause).toBeUndefined();
  expect(fileDigest(target)).toBe(before);
  expect(fs.lstatSync(target).nlink).toBe(1);
  expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: true });
});

test('existing symlink destinations are conflicts and are never followed, adopted, or removed', async () => {
  const fixture = makeFixture();
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(122) });
  const binding = await preparedBinding(fixture.adapter, identity, 203);
  const external = `${fixture.root}/foreign-file`;
  fs.writeFileSync(external, 'non-secret sentinel', { mode: 0o600, flag: 'wx' });
  const target = `${fixture.recoveryRoot}/${uuid(203)}.recovery.key`;
  fs.symlinkSync(external, target);
  const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
  expect(error.code).toBe('C07B_CONFLICT');
  expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(external, 'utf8')).toBe('non-secret sentinel');
  expect(fs.statSync(external).mode & 0o7777).toBe(0o600);
});

test('outer recovery export mismatch refuses before filesystem access and before material handout', async () => {
  let openCalls = 0;
  const injected = Object.create(fs);
  injected.openSync = (...args) => { openCalls++; return fs.openSync(...args); };
  const fixture = makeFixture({ fsImpl: injected });
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(123) });
  const binding = await preparedBinding(fixture.adapter, identity, 204);
  await fixture.adapter.publishRecovery(binding);
  openCalls = 0;
  let handedOut = false;
  const error = await fixture.adapter.withRecoveryMaterial({ exportId: uuid(205), expectedBinding: binding }, null,
    () => { handedOut = true; }).catch(value => value);
  expect(error.code).toBe('C07B_BINDING_MISMATCH');
  expect(openCalls).toBe(0);
  expect(handedOut).toBe(false);
});

test('well-formed changed descriptors fail before recovery material is given to a consumer', async () => {
  const fixture = makeFixture();
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(124) });
  const binding = await preparedBinding(fixture.adapter, identity, 206);
  await fixture.adapter.publishRecovery(binding);
  let calls = 0;
  const error = await fixture.adapter.withRecoveryMaterial({ exportId: binding.exportId,
    expectedBinding: { ...binding, descriptorSha256: 'f'.repeat(64) } }, null, () => { calls++; })
    .catch(value => value);
  expect(error.code).toBe('C07B_BINDING_MISMATCH');
  expect(calls).toBe(0);
});

test('a well-formed but changed publication digest is refused before recovery publication', async () => {
  const fixture = makeFixture();
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(129) });
  const binding = await preparedBinding(fixture.adapter, identity, 210);
  const changed = { ...binding, descriptorSha256: binding.descriptorSha256 === 'f'.repeat(64)
    ? 'e'.repeat(64) : 'f'.repeat(64) };
  const error = await fixture.adapter.publishRecovery(changed).catch(value => value);
  expect(error.code).toBe('C07B_BINDING_MISMATCH');
  expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
});

test('recovery borrowing rejects a non-function consumer before touching the artifact', async () => {
  let opens = 0;
  const port = Object.create(fs);
  port.openSync = (...args) => { opens++; return fs.openSync(...args); };
  const fixture = makeFixture({ fsImpl: port });
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(130) });
  const binding = await preparedBinding(fixture.adapter, identity, 211);
  await fixture.adapter.publishRecovery(binding);
  opens = 0;
  const error = await fixture.adapter.withRecoveryMaterial({ exportId: binding.exportId,
    expectedBinding: binding }, null, null).catch(value => value);
  expect(error.code).toBe('C07B_INVALID_INPUT');
  expect(opens).toBe(0);
});

test('missing recovery artifacts and recovery-consumer failures are fixed and wipe borrowed bytes', async () => {
  const fixture = makeFixture();
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(125) });
  const missingBinding = await preparedBinding(fixture.adapter, identity, 207);
  await expect(fixture.adapter.withRecoveryMaterial({ exportId: missingBinding.exportId,
    expectedBinding: missingBinding }, null, () => {})).rejects.toHaveProperty('code', 'C07B_KEY_UNAVAILABLE');

  const binding = await preparedBinding(fixture.adapter, identity, 208);
  await fixture.adapter.publishRecovery(binding);
  let retained;
  const error = await fixture.adapter.withRecoveryMaterial({ exportId: binding.exportId,
    expectedBinding: binding }, null, material => {
    retained = material;
    throw Object.assign(new Error('private consumer detail'), { code: 'C07B_UNSAFE_PATH' });
  }).catch(value => value);
  expect(error.code).toBe('C07B_CONSUMER_FAILED');
  expect(error.message).toBe('C07B_CONSUMER_FAILED');
  expect(error.cause).toBeUndefined();
  expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: true });
  expect(Uint8Array.prototype.every.call(retained, byte => byte === 0)).toBe(true);
});

test('root close uncertainty after reading recovery bytes wipes the owned result before refusal', async () => {
  const port = Object.create(fs);
  const fixture = makeFixture({ fsImpl: port });
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(126) });
  const binding = await preparedBinding(fixture.adapter, identity, 209);
  await fixture.adapter.publishRecovery(binding);
  const target = `${fixture.recoveryRoot}/${binding.exportId}.recovery.key`;
  const expectedLength = fs.statSync(target).size;
  const close = fs.closeSync;
  let fault = true;
  port.closeSync = fd => {
    const actual = fs.realpathSync(`/proc/self/fd/${fd}`);
    close(fd);
    if (fault && actual === fixture.recoveryRoot) {
      fault = false;
      throw Object.assign(new Error('real directory close with uncertain result'), { code: 'EIO' });
    }
  };
  const allocate = Buffer.alloc;
  let readback;
  const allocateSpy = jest.spyOn(Buffer, 'alloc').mockImplementation((size, ...args) => {
    const value = allocate(size, ...args);
    if (size === expectedLength) readback = value;
    return value;
  });
  let handouts = 0;
  const error = await fixture.adapter.withRecoveryMaterial({ exportId: binding.exportId,
    expectedBinding: binding }, null, () => { handouts++; }).catch(value => value);
  allocateSpy.mockRestore();
  expect(error.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(error)).toMatchObject({ published: false, durable: false,
    quiescent: false, cleanupComplete: true });
  expect(handouts).toBe(0);
  expect(readback).toBeDefined();
  expect(Uint8Array.prototype.every.call(readback, byte => byte === 0)).toBe(true);
});
