'use strict';

const fs = require('fs');
const path = require('path');
const { createPrivateFixtureScratch } = require('./helpers/private-fixture-scratch');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { createAuthRuntimeOwnership } = require('../lib/auth-v2/runtime-ownership');
const { createOwnerAuthorityCoordinator } = require('../lib/owner-authority');
const { createLocalAuthService } = require('../lib/local-auth');
const { createMailer } = require('../lib/services/mailer');
const { createInvitationEmailDeliveryHook } = require('../lib/services/invitation-email');
const { createPasswordResetEmailHook } = require('../lib/services/password-reset-email');
const { createInvitationService } = require('../lib/services/invitations');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { createPasskeyAuthApi } = require('../lib/auth-v2/passkey-auth-api');
const { createMountAuthV2PreParser } = require('../lib/auth-v2/auth-v2-mount');

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
let scratch;
beforeEach(() => { scratch = createPrivateFixtureScratch('auth-shutdown-'); });
afterEach(() => { fs.rmSync(scratch, { recursive: true, force: true }); });
function latch() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const turn = () => new Promise(resolve => setImmediate(resolve));
const lifecycle = () => createRuntimeLifecycle({ timeoutMs: 1000, cancelReserveMs: 100 });
function owner(runtimeLifecycle) {
  return createOwnerAuthorityCoordinator({ runtimeLifecycle,
    repository: { load: jest.fn(() => ({ operations: [], continuityOutbox: [] })), save: jest.fn() }, credentialCleanup: jest.fn(), publishAudit: jest.fn() });
}
function local(runtimeLifecycle, extra = {}) {
  return createLocalAuthService({ notesDir: path.join(scratch, 'absent'), runtimeLifecycle, ...extra });
}

test.each(['owner', 'local'])('%s queue reserves queued work before shutdown and retains accepted descendants', async kind => {
  const runtimeLifecycle = lifecycle();
  const service = kind === 'owner' ? owner(runtimeLifecycle) : local(runtimeLifecycle);
  const enqueue = service.enqueue || service.enqueueAuthority;
  const first = latch(), second = latch(), calls = [];
  enqueue(async () => { await first.promise; calls.push('first'); });
  const queued = enqueue(async () => {
    calls.push('second');
    await runtimeLifecycle.run('accepted-continuation', () => second.promise);
    calls.push('durable-complete');
  });
  const stop = runtimeLifecycle.shutdown('test');
  expect(() => enqueue(jest.fn())).toThrow(expect.objectContaining({ code: 'RUNTIME_SHUTTING_DOWN' }));
  first.resolve(); await turn();
  expect(calls).toEqual(['first', 'second']);
  let settled = false; stop.then(() => { settled = true; });
  await turn(); expect(settled).toBe(false);
  second.resolve(); await queued;
  expect((await stop).status).toBe('drained');
  expect(calls).toEqual(['first', 'second', 'durable-complete']);
  expect(service.close()).toBe(service.close());
});

test('injected authority queue is retained by Local Auth even without a nested seam', async () => {
  const runtimeLifecycle = lifecycle(), gate = latch();
  const close = jest.fn();
  const service = local(runtimeLifecycle, { ownerAuthority: { enqueue: fn => fn(), close } });
  service.enqueueAuthority(() => gate.promise);
  const stop = runtimeLifecycle.shutdown(); await turn();
  expect(close).not.toHaveBeenCalled(); gate.resolve();
  expect((await stop).status).toBe('drained'); expect(close).toHaveBeenCalledTimes(1);
});

test('handled queue failure does not strand the next item or poison clean durable state', async () => {
  const runtimeLifecycle = lifecycle(), service = owner(runtimeLifecycle);
  const failure = service.enqueue(() => { throw new Error('durable failure'); });
  const next = service.enqueue(() => 'next');
  await expect(failure).rejects.toThrow('durable failure');
  expect(await next).toBe('next');
  expect(await runtimeLifecycle.shutdown()).toMatchObject({ status: 'drained', failures: [] });
});

test.each([
  ['invite', createInvitationEmailDeliveryHook], ['reset', createPasswordResetEmailHook]
])('%s mail reserves before dispatch and waits for delivery before transport close', async (_name, factory) => {
  const runtimeLifecycle = lifecycle(), delivery = latch(), callbacks = [];
  const transport = { sendMail: jest.fn(() => delivery.promise), close: jest.fn() };
  const mailer = createMailer({ env: {}, runtimeLifecycle, createTransport: () => transport, logger });
  const hook = factory({ mailer, runtimeLifecycle, appBaseUrl: 'https://example.invalid', logger,
    dispatch: fn => callbacks.push(fn) });
  expect(hook.request({ email: 'a@example.invalid', recipientEmail: 'a@example.invalid', token: 'fake',
    role: 'keeper', expiresAt: '2030-01-01' })).toEqual({ status: 'queued' });
  const stop = runtimeLifecycle.shutdown(); await turn();
  expect(transport.sendMail).not.toHaveBeenCalled(); expect(transport.close).not.toHaveBeenCalled();
  callbacks[0](); await turn();
  expect(transport.sendMail).toHaveBeenCalledTimes(1); expect(transport.close).not.toHaveBeenCalled();
  delivery.resolve(); expect((await stop).status).toBe('drained');
  expect(transport.close).toHaveBeenCalledTimes(1);
  await hook.close(); await mailer.close(); expect(transport.close).toHaveBeenCalledTimes(1);
});

test.each([false, true])('handled detached delivery failure is logged, not a cleanup failure (throw=%s)', async throws => {
  const runtimeLifecycle = lifecycle();
  const hook = createPasswordResetEmailHook({ runtimeLifecycle, logger, appBaseUrl: 'https://example.invalid',
    mailer: { sendEmail: async () => { if (throws) throw new Error('provider'); return { ok: false }; } } });
  hook.request({ email: 'a@example.invalid', token: 'fake' });
  expect((await runtimeLifecycle.shutdown()).status).toBe('drained');
  expect(logger.error).toHaveBeenCalled();
});

test.each(['invitation', 'sensor', 'passkey', 'probe'])('%s shutdown does not initialize dormant resources', async kind => {
  const runtimeLifecycle = lifecycle(), open = jest.fn(); let service;
  if (kind === 'invitation') service = createInvitationService({ authV2Enabled: true, runtimeLifecycle, Database: open });
  if (kind === 'sensor') service = createSensorAuthorityService({ config: { enabled: true }, openStore: open, runtimeLifecycle });
  if (kind === 'passkey') service = createPasskeyAuthApi({ runtimeLifecycle, importImpl: open });
  if (kind === 'probe') service = createMountAuthV2PreParser({ env: { AUTH_V2_ENABLED: '1' }, runtimeLifecycle,
    importImpl: open })({ use: jest.fn() });
  expect((await runtimeLifecycle.shutdown()).status).toBe('drained');
  await service.close(); expect(open).not.toHaveBeenCalled();
  if (service.open) expect(() => service.open()).toThrow('closing');
  if (service.ready) expect(() => service.ready()).toThrow('closing');
});

test.each(['invitation', 'sensor'])('%s closes only the initialized database and surfaces close failure', async kind => {
  const runtimeLifecycle = lifecycle();
  const db = { close: jest.fn(() => { throw new Error('close failed'); }) };
  const service = kind === 'invitation'
    ? createInvitationService({ runtimeLifecycle, db })
    : createSensorAuthorityService({ runtimeLifecycle, config: { enabled: true }, openStore: () => db });
  if (kind === 'sensor') expect(service.open()).toBe(db);
  expect((await runtimeLifecycle.shutdown()).status).toBe('failed');
  await expect(service.close()).rejects.toThrow('close failed'); expect(db.close).toHaveBeenCalledTimes(1);
});

test.each([false, true])('passkey initialization race closes acquired adapter after context settles (failure=%s)', async failure => {
  const runtimeLifecycle = lifecycle(), imported = latch(), context = latch(), operation = latch();
  const adapter = { $context: context.promise, close: jest.fn(), ensurePasskeyBridgeUser: () => operation.promise };
  const factory = jest.fn(() => adapter);
  const service = createPasskeyAuthApi({ runtimeLifecycle, logger, importImpl: () => imported.promise });
  const work = service.ensureBridgeUser({ ownerId: 'fake' });
  const observed = work.catch(error => error);
  const stop = runtimeLifecycle.shutdown();
  imported.resolve({ createAuthV2Adapter: factory }); await turn();
  expect(factory).toHaveBeenCalledTimes(1); expect(adapter.close).not.toHaveBeenCalled();
  if (failure) context.reject(new Error('init failed'));
  else { context.resolve(); await turn(); expect(adapter.close).not.toHaveBeenCalled(); operation.resolve('done'); }
  await observed;
  expect((await stop).status).toBe('drained');
  expect(adapter.close).toHaveBeenCalledTimes(1);
});

test('explicit passkey close waits for in-flight import without a lifecycle seam', async () => {
  const imported = latch(); const close = jest.fn();
  const service = createPasskeyAuthApi({ importImpl: () => imported.promise });
  const work = service.ready(); const stop = service.close(); await turn();
  imported.resolve({ createAuthV2Adapter: () => ({ close }) });
  await work; await stop; expect(close).toHaveBeenCalledTimes(1);
});

test('ownership fallback retains deferred work and dispatch/operation errors', async () => {
  const callbacks = [], resource = jest.fn();
  const ownership = createAuthRuntimeOwnership({ label: 'fake', closeResource: resource });
  const work = ownership.defer(fn => callbacks.push(fn), () => 'done');
  const stop = ownership.close(); expect(stop).toBe(ownership.close());
  expect(resource).not.toHaveBeenCalled(); callbacks[0](); expect(await work).toBe('done'); await stop;
  expect(resource).toHaveBeenCalledTimes(1);
  for (const dispatch of [fn => fn(), () => { throw new Error('dispatch'); }]) {
    const failed = createAuthRuntimeOwnership({ label: 'fake' });
    await expect(failed.defer(dispatch, () => { throw new Error('work'); })).rejects.toThrow();
    await expect(failed.close()).resolves.toBeUndefined();
  }
});

test('mailer closes safely without a transport close method and reports transport failure', async () => {
  const runtimeLifecycle = lifecycle();
  const mailer = createMailer({ env: {}, logger, runtimeLifecycle,
    createTransport: () => ({ sendMail: () => { throw new Error('failed'); } }) });
  expect(await mailer.sendEmail({ to: 'a@example.invalid', subject: 'test' })).toEqual({ ok: false, code: 'MAIL_SEND_FAILED' });
  expect((await runtimeLifecycle.shutdown()).status).toBe('drained');
});

test.each([false, true])('probe tracks initialization and staging until settlement (failure=%s)', async failure => {
  const runtimeLifecycle = lifecycle(), context = latch(), staging = latch();
  const adapter = { $context: context.promise, close: jest.fn() };
  let handler;
  const mount = createMountAuthV2PreParser({ env: { AUTH_V2_ENABLED: '1' }, runtimeLifecycle,
    notesDir: path.join(scratch, 'absent'), logger,
    importImpl: async () => ({ createAuthV2Adapter: () => adapter }), stageLegacyMigration: () => staging.promise });
  const service = mount({ use: fn => { handler = fn; } });
  const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
  const work = handler({ path: '/api/auth-v2/ok', method: 'GET' }, res, jest.fn());
  const stop = runtimeLifecycle.shutdown(); await turn();
  expect(adapter.close).not.toHaveBeenCalled();
  if (failure) context.reject(new Error('init failed'));
  else {
    context.resolve(); await turn(); expect(adapter.close).not.toHaveBeenCalled();
    staging.resolve({ status: 'AUTH_V2_LEGACY_MIGRATION_SKIPPED' });
  }
  await work; expect((await stop).status).toBe('drained');
  expect(adapter.close).toHaveBeenCalledTimes(1);
  if (!failure) await service.close();
});

test('passkey import failure has no acquired resource to close', async () => {
  const runtimeLifecycle = lifecycle();
  const service = createPasskeyAuthApi({ runtimeLifecycle, logger, importImpl: async () => { throw new Error('import'); } });
  await expect(service.ready()).rejects.toThrow('PASSKEY_AUTH_UNAVAILABLE');
  expect((await runtimeLifecycle.shutdown()).status).toBe('drained');
});

test('initialized legacy fake adapters without a close hook remain compatible', async () => {
  const runtimeLifecycle = lifecycle();
  const service = createPasskeyAuthApi({ runtimeLifecycle, importImpl: async () => ({ createAuthV2Adapter: () => ({}) }) });
  await service.ready(); expect((await runtimeLifecycle.shutdown()).status).toBe('drained');
});

test('ownership fallback records a synchronous operation failure', async () => {
  const service = createAuthRuntimeOwnership({ label: 'sync' });
  expect(() => service.run(() => { throw new Error('sync'); })).toThrow('sync');
  await expect(service.close()).resolves.toBeUndefined();
});

test('stalled mail is timed out, never cancelled by pretending its promise settled', async () => {
  jest.useFakeTimers();
  try {
    const runtimeLifecycle = lifecycle(), delivery = latch();
    const transport = { sendMail: () => delivery.promise, close: jest.fn() };
    const mailer = createMailer({ runtimeLifecycle, env: {}, logger, createTransport: () => transport });
    const work = mailer.sendEmail({ to: 'a@example.invalid', subject: 'test' });
    const stop = runtimeLifecycle.shutdown();
    jest.advanceTimersByTime(1000);
    expect((await stop).status).toBe('timed_out'); expect(transport.close).not.toHaveBeenCalled();
    delivery.resolve(); await work; await mailer.close(); expect(transport.close).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});

test('historical SMTP and passkey failures followed by successful requests close cleanly', async () => {
  const runtimeLifecycle = lifecycle();
  const transport = { sendMail: jest.fn().mockRejectedValueOnce(new Error('SMTP')).mockResolvedValueOnce({}), close: jest.fn() };
  const mailer = createMailer({ runtimeLifecycle, env: {}, logger, createTransport: () => transport });
  expect((await mailer.sendEmail({ to: 'a@example.invalid', subject: 'test' })).ok).toBe(false);
  expect((await mailer.sendEmail({ to: 'a@example.invalid', subject: 'test' })).ok).toBe(true);
  const adapter = { close: jest.fn(), ensurePasskeyBridgeUser: jest.fn().mockRejectedValueOnce(new Error('ceremony')).mockResolvedValueOnce('ok') };
  const passkey = createPasskeyAuthApi({ runtimeLifecycle, logger, importImpl: async () => ({ createAuthV2Adapter: () => adapter }) });
  await expect(passkey.ensureBridgeUser({})).rejects.toThrow('ceremony');
  expect(await passkey.ensureBridgeUser({})).toBe('ok');
  expect((await runtimeLifecycle.shutdown('test')).status).toBe('drained');
  expect(transport.close).toHaveBeenCalledTimes(1); expect(adapter.close).toHaveBeenCalledTimes(1);
});

test.each(['pending', 'audit', 'continuity', 'repaired', 'terminal'])('owner close inspects current durable %s state', async kind => {
  const runtimeLifecycle = lifecycle();
  const state = { operations: [], continuityOutbox: [] };
  const service = createOwnerAuthorityCoordinator({ runtimeLifecycle, repository: { load: () => state, save: jest.fn() },
    credentialCleanup: jest.fn(), publishAudit: jest.fn() });
  if (kind === 'continuity') state.continuityOutbox.push({ event_id: 'pending' });
  else state.operations.push({ phase: kind === 'pending' ? 'pending_committed' : 'complete',
    audit_events: [{ eventId: 'audit' }], audit_published_event_ids: kind === 'audit' ? [] : ['audit'] });
  if (kind === 'repaired') {
    await expect(service.enqueue(() => { throw new Error('request'); })).rejects.toThrow();
    state.operations = [];
  }
  expect((await runtimeLifecycle.shutdown('test')).status).toBe(['repaired', 'terminal'].includes(kind) ? 'drained' : 'failed');
});

test('Local Auth close detects a pending outbox even before readiness is requested', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { emptyState, saveState } = require('../lib/local-auth');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-pending-close-'));
  try {
    const runtimeLifecycle = lifecycle(), service = createLocalAuthService({ notesDir: root, runtimeLifecycle });
    saveState(service.filePath, { ...emptyState(), continuityOutbox: [{ version: 1,
      event_id: '00000000-0000-4000-8000-000000000001', timestamp: '2026-01-01T00:00:00.000Z',
      transition: 'owner_promoted', actor_label: 'Actor', subject_label: 'Subject' }] });
    expect((await runtimeLifecycle.shutdown('test')).status).toBe('failed');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('current close failure status remains unsuccessful despite settled successful work', async () => {
  const runtimeLifecycle = lifecycle();
  const ownership = createAuthRuntimeOwnership({ runtimeLifecycle, label: 'resource', closeResource: () => ({ status: 503 }) });
  expect(ownership.run(() => 'ok')).toBe('ok');
  expect((await runtimeLifecycle.shutdown('test')).status).toBe('failed');
});
