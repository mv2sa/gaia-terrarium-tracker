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
  const service = createBuzzService({ fs, path, notesDir, featureEnabled: () => true,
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
  return { model, controller, changes, pushManager, fetch };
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
  expect(changes).toEqual(['/api/buzz/push/subscribe', `/api/buzz/push/${operation}`]);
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
