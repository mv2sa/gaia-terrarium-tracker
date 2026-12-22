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
function fixture() {
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buzz-order-'));
  onTestFinished(() => fs.rmSync(notesDir, { recursive: true, force: true }));
  const account = 'keeper';
  const clock = { now: 1 };
  const service = createBuzzService({ fs, path, notesDir, featureEnabled: () => true, pushClock: () => clock.now,
    store: { snapshot: () => ({ monitoring: true }) }, acquire: {}, pushSender: {} });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = { session: { id: 'original' }, user: { id: account } };
    next();
  });
  app.use(createBuzzRouter({ service, authorizeBuzz: () => true, timezone: 'UTC' }));
  const changes = [];
  const fetch = vi.fn(async (url, { method, headers, body }) => {
    if (method !== 'GET' && !url.endsWith('/intent')) changes.push(url);
    const req = request(app)[method.toLowerCase()](url).set(headers);
    const res = await (body ? req.send(body) : req);
    return { ok: res.ok, status: res.status, json: async () => res.body };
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
    navigator: { locks: { request: (_key, run) => run() }, serviceWorker: { register, getRegistration: register } } };
  const authorized = id => id === account;
  const model = { account, lifetime: new AbortController(), ctx: { deps: { fetch } }, win, canWrite: authorized };
  const controller = createPushController({ win, account: () => account, authorized,
    requestPush: (...args) => requestBuzzPush(model, ...args), repaint: vi.fn() });
  return { model, controller, changes, pushManager, fetch, service, clock, notesDir };
}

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
  if (reason === 'pending') service.pushIntent(model.account, 'other-device', 'subscriptions');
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
  } else service.pushIntent(model.account, 'other-device', 'subscriptions');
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
  model.win.navigator.locks.request = (_name, run) => run().finally(release);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => vi.useRealTimers());
  Object.assign(model.win, { setTimeout, clearTimeout,
    crypto: { subtle: { digest: () => { started.resolve(); return new Promise(() => {}); } } } });
  const action = controller.toggle();
  await started.promise;
  const sub = await pushManager.getSubscription();
  sub.unsubscribe.mockReturnValueOnce(cleanup.promise);
  await vi.advanceTimersByTimeAsync(13000);
  expect(controller.status()).toMatchObject({ disabled: true, showClear: true, clearDisabled: false });
  expect(changes).toEqual([]);
  await Promise.all([controller.clearAll(), controller.clearAll()]);
  expect(changes).toEqual(['/api/buzz/push/subscriptions?writeProtocol=1']);
  expect(release).not.toHaveBeenCalled();
  cleanup.resolve(true);
  await action;
  expect(release).toHaveBeenCalledOnce();
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/intent'))).toHaveLength(1);
});
