import { expect, it, onTestFinished, vi } from 'vitest';
import { createRequire } from 'node:module';
import { createECDH, randomBytes, webcrypto } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { requestBuzzPush } from '../../public/app/features/buzz/api.js';
import { createPushController } from '../../public/app/features/buzz/push.js';

const require = createRequire(import.meta.url);
const express = require('express');
const request = require('supertest');
const { createBuzzService } = require('../../lib/services/buzz');
const { createBuzzRouter } = require('../../routes/buzz');

// Exercise the actual controller, transport, Express router and single writer.
// Only the authenticated identity, browser and incident dependencies are synthetic.
function fixture(runtime = {}) {
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buzz-order-'));
  onTestFinished(() => fs.rmSync(notesDir, { recursive: true, force: true }));
  const account = 'keeper';
  const session = { id: 'original' };
  const clock = { now: 1 };
  const service = createBuzzService({ fs, path, notesDir, featureEnabled: () => true, pushClock: () => clock.now,
    store: { snapshot: () => ({ monitoring: true }) }, acquire: {}, pushSender: {}, ...runtime });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = { session, user: { id: account } };
    next();
  });
  app.use(createBuzzRouter({ service, authorizeBuzz: () => true, timezone: 'UTC' }));
  const changes = [];
  const fetch = vi.fn(async (url, { method, headers, body }) => {
    if (method !== 'GET' && !url.endsWith('/intent')) changes.push(url);
    const req = request(app)[method.toLowerCase()](url).set(headers);
    const res = await (body ? req.send(body) : req);
    return { ok: res.ok, status: res.status, headers: { get: name => res.headers[name.toLowerCase()] }, json: async () => res.body };
  });
  const keys = { p256dh: createECDH('prime256v1').generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') };
  const endpoint = 'https://WEB.push.apple.com/synthetic';
  let sub;
  const pushManager = {
    getSubscription: async () => sub,
    subscribe: vi.fn(async options => {
      sub = { endpoint, options, toJSON: () => ({ endpoint, keys }), unsubscribe: vi.fn(async () => true) };
      return sub;
    })
  };
  const register = async () => ({ active: true, pushManager, showNotification: vi.fn() });
  const win = { setTimeout, clearTimeout, crypto: webcrypto, isSecureContext: true, PushManager: {},
    Notification: { permission: 'granted', requestPermission: vi.fn(async () => 'granted') },
    navigator: { locks: { request: (_key, options, run = options) => run() }, serviceWorker: { register, getRegistration: register } } };
  const authorized = id => id === account;
  const model = { account, lifetime: new AbortController(), ctx: { deps: { fetch } }, win,
    canWrite: (id, operation) => authorized(id) && (operation !== '/subscribe' || win.Notification.permission === 'granted') };
  const controller = createPushController({ win, account: () => account, authorized,
    requestPush: (...args) => requestBuzzPush(model, ...args), repaint: vi.fn() });
  return { model, controller, changes, pushManager, fetch, service, clock, notesDir, session };
}

it.each(['disabled', 'unreadable'])('a failed pause preserves %s feature denial and retries separately', async reason => {
  let enabled = true, monitoring = true;
  const timers = new Set();
  const setMonitoring = vi.fn(value => { monitoring = value; }).mockImplementationOnce(() => {
    throw Object.assign(new Error('pause storage offline'), { code: 'BUZZ_UNAVAILABLE' });
  });
  const logger = { warn: vi.fn() };
  const { controller, changes, fetch, service } = fixture({
    logger, store: { snapshot: () => ({ monitoring }), setMonitoring },
    featureEnabled: () => {
      if (!enabled && reason === 'unreadable') throw new Error('flag unavailable');
      return enabled;
    },
    acquire: signal => new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })),
    setIntervalFn: fn => { timers.add(fn); return fn; }, clearIntervalFn: fn => timers.delete(fn)
  });
  onTestFinished(() => service.stop());
  service.start();
  await controller.sync();
  await controller.toggle();
  expect(controller.revision()).toEqual(expect.any(String));
  expect(timers.size).toBe(1);
  enabled = false;
  await controller.sync();
  const denied = await fetch.mock.results.at(-1).value;
  expect(denied.status).toBe(404);
  expect(await denied.json()).toEqual({ code: 'BUZZ_DISABLED' });
  expect(denied.headers.get('X-Gaia-Buzz-Revision')).toBeUndefined();
  expect(controller.revision()).toBeUndefined();
  expect(controller.status()).toMatchObject({ disabled: true, clearDisabled: true });
  expect(logger.warn).toHaveBeenCalledWith('[buzz] Could not persist the monitoring pause.');
  expect(setMonitoring).toHaveBeenCalledTimes(1);
  expect(timers.size).toBe(1);
  const [retry] = timers;
  retry();
  expect(setMonitoring.mock.calls).toEqual([[false], [false]]);
  expect(monitoring).toBe(false);
  expect(timers.size).toBe(0);
  service.withFlagMutation(true, () => { enabled = true; });
  await controller.clearAll();
  expect(changes).toEqual(['/api/buzz/push/subscribe?writeProtocol=1']);
  await controller.sync();
  expect(controller.status()).toMatchObject({ on: true, clearDisabled: false });
  await controller.clearAll();
  expect(changes).toEqual(['/api/buzz/push/subscribe?writeProtocol=1', '/api/buzz/push/subscriptions?writeProtocol=1']);
});

it.each(['unsubscribe', 'subscriptions'])('orders enrollment and %s through the real Buzz writer', async operation => {
  const { model, controller, changes, pushManager, fetch } = fixture();
  await controller.sync();
  expect(controller.status().on).toBe(false);
  await controller.toggle();
  await controller.sync();
  expect(controller.status().on).toBe(true);
  if (operation === 'unsubscribe') await controller.toggle();
  else await controller.clearAll();
  expect((await requestBuzzPush(model)).subscriptionCount).toBe(0);
  expect(controller.status().on).toBe(false);
  expect(changes).toEqual(['/api/buzz/push/subscribe?writeProtocol=1', `/api/buzz/push/${operation}?writeProtocol=1`]);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/intent'))).toHaveLength(2);
  expect(model.win.Notification.requestPermission).toHaveBeenCalledOnce();
  expect(pushManager.subscribe).toHaveBeenCalledOnce();
  expect((await pushManager.getSubscription()).unsubscribe).not.toHaveBeenCalled();
});

it.each([['subscribe', 'reset'], ['unsubscribe', 'reset'], ['subscribe', 'timeout'], ['unsubscribe', 'timeout'], ['subscribe', 'late timer']])(
  'does not prepare %s after %s during endpoint hashing', async (operation, reason) => {
    const { model, controller, pushManager, fetch } = fixture();
    await controller.sync();
    if (operation === 'unsubscribe') await controller.toggle();
    expect(controller.status().on).toBe(operation === 'unsubscribe');
    fetch.mockClear();
    const started = Promise.withResolvers(), digest = Promise.withResolvers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    Object.assign(model.win, { setTimeout, clearTimeout,
      crypto: { subtle: { digest: () => { started.resolve(); return digest.promise; } } } });
    const action = controller.toggle();
    await started.promise;
    if (reason === 'reset') controller.reset();
    if (reason === 'late timer') vi.setSystemTime(Date.now() + 3001);
    if (reason === 'timeout') {
      await vi.advanceTimersByTimeAsync(3000);
      await action;
    }
    digest.resolve(new ArrayBuffer(32));
    await action;
    expect(controller.status().disabled).toBe(reason === 'reset');
    expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(operation === 'subscribe' ? ['GET'] : []);
    expect((await pushManager.getSubscription()).unsubscribe).toHaveBeenCalledTimes(Number(operation === 'subscribe'));
  });

it.each(['pending', 'older server'])('keeps display with the worker for a verified committed binding during %s', async reason => {
  const { model, controller, service, changes, fetch } = fixture();
  await controller.sync();
  await controller.toggle();
  const status = service.pushStatus(model.account);
  const [created] = Object.values(status.endpointCreatedAt);
  if (reason === 'pending') service.pushIntent(model.account, 'other-device', 'subscriptions', null, {}, service.pushRevision(model.account, 'other-device'));
  else fetch.mockImplementation(async () => ({ ok: true, json: async () => ({ ...status, accountId: model.account }) }));
  controller.reset();
  expect(await controller.workerOwnsDelivery(created + 1)).toBe(true);
  expect(await controller.workerOwnsDelivery(created)).toBe(false);
  expect(controller.status()).toMatchObject({ on: reason === 'older server', disabled: true, clearDisabled: true });
  await controller.toggle();
  await controller.clearAll();
  expect(changes).toEqual(['/api/buzz/push/subscribe?writeProtocol=1']);
  expect(model.win.Notification.requestPermission).toHaveBeenCalledOnce();
  const result = await Promise.resolve().then(() => service.pushStatus(model.account)).catch(error => error);
  expect(result.code).toBe(reason === 'pending' ? 'BUZZ_PUSH_PENDING' : undefined);
});

it.each(['unreadable key', 'unavailable status', 'server upgrade'])('permits confirmed removal after a failed refresh: %s', async reason => {
  const { model, controller, service, changes, fetch, clock, notesDir } = fixture();
  await controller.sync();
  await controller.toggle();
  if (reason === 'server upgrade') {
    const legacy = { ...service.pushStatus(model.account), accountId: model.account };
    fetch.mockResolvedValueOnce({ ok: true, json: async () => legacy });
  } else service.pushIntent(model.account, 'other-device', 'subscriptions', null, {}, service.pushRevision(model.account, 'other-device'));
  await controller.sync();
  expect(controller.status()).toMatchObject({ disabled: true, clearDisabled: true });
  clock.now += 30000;
  if (reason !== 'unavailable status') fs.writeFileSync(path.join(notesDir, 'auth', 'buzz-push-vapid.json'), 'unreadable');
  else fetch.mockRejectedValueOnce(new Error('offline'));
  await controller.sync();
  expect(controller.status()).toMatchObject({ disabled: true, clearDisabled: false, showClear: true });
  expect(changes).toHaveLength(1);
  await controller.clearAll();
  expect(changes).toEqual(['/api/buzz/push/subscribe?writeProtocol=1', '/api/buzz/push/subscriptions?writeProtocol=1']);
  expect(JSON.parse(fs.readFileSync(path.join(notesDir, 'auth', 'buzz-push-subscriptions.json'))).subscriptions).toEqual([]);
  expect(controller.status().disabled).toBe(reason !== 'unavailable status');
  expect(model.win.Notification.requestPermission).toHaveBeenCalledOnce();
});

it('keeps the cleanup lock but permits one confirmed account removal after a hash timeout', async () => {
  const { model, controller, pushManager, fetch, changes } = fixture();
  await controller.sync();
  const started = Promise.withResolvers(), cleanup = Promise.withResolvers();
  const release = vi.fn();
  model.win.navigator.locks.request = (_name, options, run = options) => run().finally(release);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => vi.useRealTimers());
  Object.assign(model.win, { setTimeout, clearTimeout,
    crypto: { subtle: { digest: () => { started.resolve(); return new Promise(() => {}); } } } });
  const action = controller.toggle();
  await started.promise;
  const sub = await pushManager.getSubscription();
  sub.unsubscribe.mockReturnValueOnce(cleanup.promise);
  await vi.advanceTimersByTimeAsync(13000);
  await vi.waitFor(() => expect(controller.status()).toMatchObject({ disabled: true, showClear: true, clearDisabled: false }));
  expect(changes).toEqual([]);
  await Promise.all([controller.clearAll(), controller.clearAll()]);
  expect(changes).toEqual(['/api/buzz/push/subscriptions?writeProtocol=1']);
  expect(release).not.toHaveBeenCalled();
  cleanup.resolve(true);
  await action;
  expect(release).toHaveBeenCalledOnce();
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/intent'))).toHaveLength(1);
});

it.each([['pending', 'lookup'], ['pending', 'hash'], ['legacy', 'lookup'], ['legacy', 'hash']])(
  'preserves a fresh %s restriction through a failed %s', async (server, failure) => {
    const { model, controller, service, changes, fetch, pushManager } = fixture();
    await controller.sync();
    await controller.toggle();
    const status = { ...service.pushStatus(model.account), accountId: model.account };
    if (server === 'pending') service.pushIntent(model.account, 'other-device', 'subscriptions', null, {}, service.pushRevision(model.account, 'other-device'));
    else fetch.mockResolvedValueOnce({ ok: true, json: async () => status });
    if (failure === 'lookup') pushManager.getSubscription = async () => { throw new Error('lookup failed'); };
    else model.win.crypto = { subtle: { digest: async () => { throw new Error('digest failed'); } } };
    fetch.mockClear();
    await controller.sync();
    const { disabled, clearDisabled, showClear } = controller.status();
    const reads = fetch.mock.calls.length;
    if (server === 'legacy') fetch.mockImplementation(async () => ({ ok: false, status: 404, json: async () => ({}) }));
    await controller.clearAll();
    const requests = fetch.mock.calls.slice(reads).map(([url]) => url);
    expect({ disabled, clearDisabled, showClear, reads, requests }).toEqual({ disabled: true, clearDisabled: true,
      showClear: true, reads: 1, requests: [] });
    expect(changes).toEqual(['/api/buzz/push/subscribe?writeProtocol=1']);
  });

it.each(['unsubscribe', 'subscriptions'])('only the original session can settle a delayed %s without resending it', async operation => {
  const { model, controller, fetch, service, session, pushManager } = fixture();
  await controller.sync();
  await controller.toggle();
  const status = service.pushStatus(model.account);
  const endpoint = (await pushManager.getSubscription()).endpoint;
  const deliver = fetch.getMockImplementation();
  let delayed;
  fetch.mockClear().mockImplementation(async (url, options) => {
    if (!url.includes('?writeProtocol=')) return deliver(url, options);
    delayed = () => deliver(url, options);
    throw new Error('Reply interrupted');
  });
  const options = operation === 'subscriptions' ? { method: 'DELETE' } :
    { method: 'POST', body: { endpoint }, endpointHash: status.endpointHashes[0] };
  const failure = await requestBuzzPush(model, `/${operation}`, options).catch(error => error);
  expect(failure.ticket).toEqual(expect.any(String));
  await expect(requestBuzzPush(model)).rejects.toMatchObject({ code: 'BUZZ_PUSH_PENDING', delivery: { subscriptionCount: 1 } });
  session.id = 'fresh';
  await expect(requestBuzzPush(model, '', { settle: failure.ticket })).rejects.toMatchObject({ code: 'BUZZ_PUSH_PENDING' });
  expect(() => service.pushStatus(model.account)).toThrow('pending');
  session.id = 'original';
  expect(await requestBuzzPush(model, '', { settle: failure.ticket })).toMatchObject({ subscriptionCount: 1 });
  const late = await delayed();
  expect(late.status).toBe(409);
  expect(await late.json()).toEqual({ code: 'BUZZ_PUSH_STALE' });
  expect(service.pushStatus(model.account)).toEqual(status);
  expect(fetch.mock.calls.filter(([url]) => url.includes('?writeProtocol='))).toHaveLength(1);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/intent')).map(([, opts]) => JSON.parse(opts.body).operation))
    .toEqual([operation, 'settle', 'settle']);
});

it.each([false, true])('keeps replacement on the original gesture through a cleanup refresh (new opt-out: %s)', async revoke => {
  const { model, controller, service, pushManager, fetch, changes } = fixture();
  const { publicKey } = service.pushStatus(model.account);
  const options = { applicationServerKey: Buffer.from(publicKey, 'base64url') };
  const old = await pushManager.subscribe(options);
  const endpoint = 'https://web.push.apple.com/replacement';
  const replacement = { endpoint, options, toJSON: () => ({ ...old.toJSON(), endpoint }), unsubscribe: vi.fn(async () => true) };
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  old.unsubscribe.mockImplementationOnce(() => { started.resolve(); return held.promise; });
  pushManager.subscribe.mockResolvedValueOnce(replacement);
  await controller.sync();
  const revision = controller.revision();
  model.choices = { browser: { revision } };
  const job = controller.toggle();
  await started.promise;
  if (revoke) {
    const id = model.account, session = 'newer-device';
    const { ticket } = service.pushIntent(id, session, 'subscriptions', null, {}, service.pushRevision(id, session));
    service.consumePushIntent(id, session, 'subscriptions', ticket);
    service.revokeUserPush(id);
  }
  await requestBuzzPush(model);
  expect(model.revision === revision).toBe(!revoke);
  held.resolve(true);
  await job;
  const preparations = fetch.mock.calls.filter(([url]) => url.endsWith('/intent')).map(([, opts]) => opts);
  expect(preparations.map(opts => opts.headers['X-Gaia-Buzz-Revision'])).toEqual([revision, revision]);
  expect(preparations.map(opts => JSON.parse(opts.body).reuse)).toEqual([true, undefined]);
  expect(service.pushStatus(model.account).subscriptionCount).toBe(Number(!revoke));
  expect(changes).toHaveLength(Number(!revoke));
  expect(replacement.unsubscribe).toHaveBeenCalledTimes(Number(revoke));
  expect(model.win.Notification.requestPermission).toHaveBeenCalledOnce();
});
