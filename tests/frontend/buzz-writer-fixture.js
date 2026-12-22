import { onTestFinished, vi } from 'vitest';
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
export function fixture(runtime = {}) {
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buzz-order-'));
  onTestFinished(() => fs.rmSync(notesDir, { recursive: true, force: true }));
  const clock = { now: 1 };
  const session = { id: 'original' };
  const service = createBuzzService({ fs, path, notesDir, featureEnabled: () => true, pushClock: () => clock.now,
    store: { snapshot: () => ({ monitoring: true }) }, acquire: {}, pushSender: {}, ...runtime });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = { session, user: { id: model.account } };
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
  let sub = null;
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
  const authorized = id => id === model.account;
  const model = { account: 'keeper', lifetime: new AbortController(), ctx: { deps: { fetch } }, win,
    canWrite: (id, operation) => authorized(id) && (operation !== '/subscribe' || win.Notification.permission === 'granted') };
  const controller = createPushController({ win, account: () => model.account, authorized,
    requestPush: (...args) => requestBuzzPush(model, ...args), repaint: vi.fn() });
  function enter(account, nextSession) {
    model.lifetime.abort();
    model.lifetime = new AbortController();
    model.choices = {};
    model.revision = undefined;
    controller.reset();
    model.account = account;
    session.id = nextSession;
  }
  return { model, controller, changes, pushManager, fetch, service, enter, clock, notesDir, session, keys };
}
