'use strict';

const { parseBackupKeyOwnerConfig } = require('../lib/backup-key-owner-config');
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

function initializeRequest(number = 8200) {
  return { opId: uuid(number), expectedRevision: 0, type: 'INITIALIZE' };
}

async function attempt(value, req, password = 'wrong-password', request = initializeRequest()) {
  req.body = { request, password };
  return value.service.confirm(req, req.body);
}

test('configuration accepts only finite bounded actor/IP windows and exact canonical roots', () => {
  const value = fixture();
  const makeConfig = overrides => parseBackupKeyOwnerConfig({
    env: { BACKUP_KEY_MANAGEMENT_ENABLED: '1', BACKUP_KEY_MODEL_ID: uuid(8201),
      BACKUP_KEY_RECOVERY_DELIVERY_DIR: value.deliveryRoot, ...overrides },
    notesDir: value.notesDir, dataRoots: [value.notesDir, value.sourceRoot, value.stagingRoot]
  });
  expect(makeConfig({}).limits).toEqual({ actorAttempts: 40, ipAttempts: 120, windowMs: 900_000 });
  expect(makeConfig({ BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS: '24',
    BACKUP_KEY_CONFIRM_IP_ATTEMPTS: '48', BACKUP_KEY_CONFIRM_WINDOW_MS: '60000' }).limits)
    .toEqual({ actorAttempts: 24, ipAttempts: 48, windowMs: 60_000 });
  for (const env of [
    { BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS: '23' },
    { BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS: '121' },
    { BACKUP_KEY_CONFIRM_IP_ATTEMPTS: '47' },
    { BACKUP_KEY_CONFIRM_IP_ATTEMPTS: '361' },
    { BACKUP_KEY_CONFIRM_WINDOW_MS: '59999' },
    { BACKUP_KEY_CONFIRM_WINDOW_MS: '3600001' },
    { BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS: '49', BACKUP_KEY_CONFIRM_IP_ATTEMPTS: '48' },
    { BACKUP_KEY_CONFIRM_WINDOW_MS: '6e4' }
  ]) expect(makeConfig(env).state).toBe('not-configured');
  expect(parseBackupKeyOwnerConfig({ env: {}, notesDir: value.notesDir,
    dataRoots: [value.notesDir] }).state).toBe('disabled');
  expect(parseBackupKeyOwnerConfig({ env: { BACKUP_KEY_MANAGEMENT_ENABLED: 'true' },
    notesDir: value.notesDir, dataRoots: [value.notesDir] }).state).toBe('not-configured');
  expect(makeConfig({ BACKUP_KEY_RECOVERY_DELIVERY_DIR: value.notesDir }).state).toBe('not-configured');
  expect(makeConfig({ BACKUP_KEY_MODEL_ID: 'not-a-uuid' }).state).toBe('not-configured');
});

test('confirmation admission denies before password verification, isolates actor and IP, then expires under the injected clock', async () => {
  const value = fixture({ env: { BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS: '24',
    BACKUP_KEY_CONFIRM_IP_ATTEMPTS: '48', BACKUP_KEY_CONFIRM_WINDOW_MS: '60000' } });
  const request = initializeRequest(8210);
  const req = value.request();
  for (let index = 0; index < 24; index++) await expect(attempt(value, req, 'wrong-password', request))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');
  const denied = await attempt(value, req, 'fixture-owner-password', request).catch(error => error);
  expect(denied).toMatchObject({ code: 'BACKUP_KEY_CONFIRM_RATE_LIMITED', retryAfter: 60 });
  expect(value.state.verifyCalls).toBe(24);

  value.setActor({ userId: uuid(8211), sessionId: uuid(8212) });
  const secondActorReq = value.request({ ip: req.ip });
  for (let index = 0; index < 24; index++) await expect(attempt(value, secondActorReq, 'wrong-password', request))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');
  expect(value.state.verifyCalls).toBe(48);

  value.setActor({ userId: uuid(8213), sessionId: uuid(8214) });
  const thirdActorReq = value.request({ ip: req.ip });
  await expect(attempt(value, thirdActorReq, 'fixture-owner-password', request))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRM_RATE_LIMITED');
  expect(value.state.verifyCalls).toBe(48);

  value.setActor({ userId: uuid(8210), sessionId: uuid(8210) });
  value.state.now += 60_000;
  const expiredWindowReq = value.request({ ip: '192.0.2.11' });
  await expect(attempt(value, expiredWindowReq)).rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');
  expect(value.state.verifyCalls).toBe(49);
});

test('synchronous concurrent admissions enforce the actor window before asynchronous verification', async () => {
  const value = fixture({ env: { BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS: '24',
    BACKUP_KEY_CONFIRM_IP_ATTEMPTS: '48', BACKUP_KEY_CONFIRM_WINDOW_MS: '60000' } });
  const requests = Array.from({ length: 25 }, (_, index) => {
    const request = initializeRequest(8220 + index);
    return attempt(value, value.request(), 'fixture-owner-password', request);
  });
  const results = await Promise.allSettled(requests);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(24);
  expect(results.filter(result => result.status === 'rejected' &&
    result.reason.code === 'BACKUP_KEY_CONFIRM_RATE_LIMITED')).toHaveLength(1);
  expect(value.state.verifyCalls).toBe(24);
});

test('single-use grants bind the complete action, model, session and authority revision', async () => {
  const value = fixture();
  const req = value.request();
  const initialization = initializeRequest(8230);
  req.body = { request: initialization, password: 'fixture-owner-password' };
  const grant = await value.service.confirm(req, req.body);
  expect(Object.hasOwn(req.body, 'password')).toBe(false);

  const altered = { opId: initialization.opId, expectedRevision: 0, type: 'INITIALIZE', ignored: true };
  req.body = { request: altered, grant: grant.grant };
  await expect(value.service.operate(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_INVALID_INPUT');

  req.body = { request: initialization, grant: grant.grant };
  await value.service.operate(req, req.body);
  await expect(value.service.operate(req, { request: initialization, grant: grant.grant }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');

  const secondAction = { opId: uuid(8231), expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: uuid(8232) };
  req.body = { request: secondAction, password: 'fixture-owner-password' };
  const secondGrant = await value.service.confirm(req, req.body);
  value.setActor({ sessionId: uuid(8233) });
  await expect(value.service.operate(req, { request: secondAction, grant: secondGrant.grant }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');
  expect(value.service.status(req).revision).toBe(0);
});

test('password verification result and a fresh authorityRevision check are both mandatory', async () => {
  const value = fixture();
  const req = value.request();
  req.body = { request: initializeRequest(8240), password: 'fixture-owner-password' };
  value.state.nativeOverride = Object.freeze({ user: { id: uuid(1) },
    session: { id: value.state.actor.sessionId, userId: value.state.actor.userId },
    authorityRevision: value.state.actor.authorityRevision });
  await expect(value.service.confirm(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');
  expect(Object.hasOwn(req.body, 'password')).toBe(false);

  value.state.nativeOverride = Object.freeze({ user: null, session: null,
    authorityRevision: value.state.actor.authorityRevision });
  req.body = { request: initializeRequest(8242), password: 'fixture-owner-password' };
  await expect(value.service.confirm(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');
  value.state.nativeOverride = Object.freeze({ user: new Proxy({}, {}), session: new Proxy({}, {}),
    authorityRevision: value.state.actor.authorityRevision });
  req.body = { request: initializeRequest(8243), password: 'fixture-owner-password' };
  await expect(value.service.confirm(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');
  value.state.nativeOverride = Object.freeze({ user: 'not-an-object', session: 'not-an-object',
    authorityRevision: value.state.actor.authorityRevision });
  req.body = { request: initializeRequest(8246), password: 'fixture-owner-password' };
  await expect(value.service.confirm(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');
  const getterUser = {};
  Object.defineProperty(getterUser, 'id', { enumerable: true, get() { throw new Error('native user getter'); } });
  value.state.nativeOverride = Object.freeze({ user: getterUser,
    session: { id: value.state.actor.sessionId, userId: value.state.actor.userId },
    authorityRevision: value.state.actor.authorityRevision });
  req.body = { request: initializeRequest(8244), password: 'fixture-owner-password' };
  await expect(value.service.confirm(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');

  value.state.nativeOverride = null;
  value.state.verifyHook = () => value.setActor({ authorityRevision: value.state.actor.authorityRevision + 1 });
  req.body = { request: initializeRequest(8245), password: 'fixture-owner-password' };
  await expect(value.service.confirm(req, req.body)).rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');
  expect(value.state.verifyCalls).toBe(6);
  expect(Object.hasOwn(req.body, 'password')).toBe(false);
});

test('attempt buckets are capped at 1024 and expired grants cannot be consumed', async () => {
  const value = fixture({ env: { BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS: '24',
    BACKUP_KEY_CONFIRM_IP_ATTEMPTS: '48', BACKUP_KEY_CONFIRM_WINDOW_MS: '60000' } });
  const badAction = initializeRequest(8250);
  for (let index = 0; index < 1024; index++) {
    value.setActor({ userId: uuid(10_000 + index), sessionId: uuid(20_000 + index), authorityRevision: 0 });
    await expect(attempt(value, value.request({ ip: `192.0.2.${index + 1}` }), 'wrong-password', badAction))
      .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_FAILED');
  }
  value.setActor({ userId: uuid(30_000), sessionId: uuid(30_001), authorityRevision: 0 });
  await expect(attempt(value, value.request({ ip: '198.51.100.1' }), 'fixture-owner-password', badAction))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRM_RATE_LIMITED');
  expect(value.state.verifyCalls).toBe(1024);

  const other = fixture();
  const req = other.request();
  const action = initializeRequest(8251);
  req.body = { request: action, password: 'fixture-owner-password' };
  const grant = await other.service.confirm(req, req.body);
  other.state.now += 5 * 60 * 1000;
  await expect(other.service.operate(req, { request: action, grant: grant.grant }))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRMATION_REQUIRED');
});

test('a finite full setup confirmation journey fits the configured policy', async () => {
  const value = fixture({ env: { BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS: '24',
    BACKUP_KEY_CONFIRM_IP_ATTEMPTS: '48', BACKUP_KEY_CONFIRM_WINDOW_MS: '60000' } });
  const req = value.request();
  const action = initializeRequest(8260);
  req.body = { request: action, password: 'fixture-owner-password' };
  const confirmation = await value.service.confirm(req, req.body);
  req.body = { request: action, grant: confirmation.grant };
  const result = await value.service.operate(req, req.body);
  expect(result.state).toBe('ready');
  expect(value.state.verifyCalls).toBe(1);
});

test('expired unconsumed grants are pruned by expiry while the admitted IP window remains bounded', async () => {
  const value = fixture({ env: { BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS: '24',
    BACKUP_KEY_CONFIRM_IP_ATTEMPTS: '360', BACKUP_KEY_CONFIRM_WINDOW_MS: '900000' } });
  const request = initializeRequest(8270);
  for (let index = 0; index < 256; index++) {
    value.setActor({ userId: uuid(40_000 + index), sessionId: uuid(50_000 + index), authorityRevision: 0 });
    await expect(attempt(value, value.request(), 'fixture-owner-password', request)).resolves.toHaveProperty('grant');
  }
  value.setActor({ userId: uuid(40_256), sessionId: uuid(50_256), authorityRevision: 0 });
  await expect(attempt(value, value.request(), 'fixture-owner-password', request))
    .rejects.toHaveProperty('code', 'BACKUP_KEY_CONFIRM_CAPACITY');
  expect(value.state.verifyCalls).toBe(257);

  value.state.now += 5 * 60 * 1000 + 1;
  value.setActor({ userId: uuid(40_257), sessionId: uuid(50_257), authorityRevision: 0 });
  await expect(attempt(value, value.request(), 'fixture-owner-password', request)).resolves.toHaveProperty('grant');
  expect(value.state.verifyCalls).toBe(258);
});
