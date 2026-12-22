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

for (const operation of ['subscribe', 'unsubscribe', 'subscriptions']) {
  it.each([false, true])(`settles an interrupted ${operation} immediately in the same session (applied: %s)`, async applied => {
    const { controller, model, service, fetch, pushManager, clock } = fixture();
    const enrolling = operation === 'subscribe';
    await controller.sync();
    if (!enrolling) await controller.toggle();
    model.choices = { [operation === 'subscriptions' ? 'all' : 'browser']: { revision: controller.revision() } };
    const target = `/api/buzz/push/${operation}?writeProtocol=1`;
    const route = fetch.getMockImplementation();
    let locked = false, packet, pending, response;
    model.win.navigator.locks.request = async (_key, _options, work) => {
      locked = true;
      try { return await work(); } finally { locked = false; }
    };
    const underLock = [];
    fetch.mockClear().mockImplementation(async (url, options) => {
      underLock.push(locked);
      if (url !== target) return route(url, options);
      packet = options;
      try { service.pushStatus(model.account); } catch (error) { pending = error.code; }
      if (applied) response = await route(url, options);
      throw new Error('No response');
    });
    if (operation === 'subscriptions') await controller.clearAll();
    else await controller.toggle();

    // No reset, external sync, poll or clock advance has intervened.
    expect(pending).toBe('BUZZ_PUSH_PENDING');
    expect(clock.now).toBe(1);
    expect(locked).toBe(false);
    expect(underLock.every(Boolean)).toBe(true);
    const requests = fetch.mock.calls.map(([url, options]) => url.endsWith('/intent') ? JSON.parse(options.body).operation : options.method);
    expect(requests).toEqual([...(enrolling ? ['GET'] : []), operation, packet.method, 'settle', 'GET']);
    const ticket = packet.headers['X-Gaia-Buzz-Ticket'];
    expect(ticket).toEqual(expect.any(String));
    expect(fetch.mock.calls.at(-2)[1].headers['X-Gaia-Buzz-Ticket']).toBe(ticket);
    expect(fetch.mock.calls.at(-1)[1].headers['X-Gaia-Buzz-Delivery']).toBe('0');
    const on = enrolling === applied;
    expect(controller.status()).toMatchObject({ on, disabled: false });
    expect(service.pushStatus(model.account).subscriptionCount).toBe(Number(on));
    expect(controller.status().help.includes('could not confirm removal')).toBe(!enrolling && !applied);
    // Deliver each packet exactly once, either before the loss or after settlement.
    if (!applied) response = await route(target, packet);
    expect(response.status).toBe(applied ? 200 : 409);
    expect(await response.json()).toEqual(applied ? expect.objectContaining({ accountId: model.account,
      subscriptionCount: Number(on) }) : { code: 'BUZZ_PUSH_STALE' });
    await controller.sync();
    expect(fetch.mock.calls.slice(requests.length).map(([, opts]) => opts.method)).toEqual(['GET']);
    expect(service.pushStatus(model.account).subscriptionCount).toBe(Number(on));
    expect(model.win.Notification.requestPermission).toHaveBeenCalledOnce();
    expect(pushManager.subscribe).toHaveBeenCalledOnce();
    expect((await pushManager.getSubscription()).unsubscribe).toHaveBeenCalledTimes(Number(enrolling && !applied));
  });
}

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

for (const protocol of ['pending', 'legacy']) {
  it.each(['lookup', 'digest', 'digest timeout'])(`preserves fresh ${protocol} restrictions across a local %s failure`, async phase => {
    const { controller, model, pushManager, service, changes, fetch, clock } = fixture();
    await controller.sync();
    await controller.toggle();
    const status = service.pushStatus(model.account);
    if (protocol === 'pending') service.pushIntent(model.account, 'other-device', 'subscriptions', null, {}, service.pushRevision(model.account, 'other-device'));
    else fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ...status, accountId: model.account }) });

    const started = Promise.withResolvers(), local = Promise.withResolvers();
    const hold = () => { started.resolve(); return local.promise; };
    if (phase === 'lookup') pushManager.getSubscription = hold;
    else model.win.crypto = { subtle: { digest: hold } };
    if (phase === 'digest timeout') {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      Object.assign(model.win, { setTimeout, clearTimeout });
    }
    fetch.mockClear();
    const read = controller.sync();
    await started.promise;
    const during = controller.status();
    if (phase === 'digest timeout') await vi.advanceTimersByTimeAsync(3001);
    else local.reject(new Error('browser unavailable'));
    await read;
    expect(controller.status()).toMatchObject({ on: false, disabled: true, clearDisabled: true });
    expect(during).toMatchObject({ on: false, disabled: true, clearDisabled: true });
    await controller.clearAll();
    await controller.toggle();
    const locks = model.win.navigator.locks;
    const request = locks.request;
    locks.request = async () => { throw new Error('no browser lock'); };
    controller.invalidateStatus();
    await controller.sync();
    await controller.clearAll();
    expect(controller.status().clearDisabled).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(changes).toHaveLength(1);

    locks.request = request;
    clock.now += 30000;
    fetch.mockRejectedValueOnce(new Error('server unavailable'));
    await controller.sync();
    expect(controller.status()).toMatchObject({ on: false, disabled: true, clearDisabled: false, showClear: true });
    await controller.clearAll();
    expect(changes).toEqual(['/api/buzz/push/subscribe?writeProtocol=1', '/api/buzz/push/subscriptions?writeProtocol=1']);
    expect(service.pushStatus(model.account).subscriptionCount).toBe(0);
  });
}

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

it.each(['timer', 'overdue grant'])('a queued removal leaves enrollment before POST undisturbed: %s', async timing => {
  const { model, controller, changes, pushManager, fetch, service, keys } = fixture();
  const { win, account } = model;
  await controller.sync();
  service.subscribePush(account, { endpoint: 'https://web.push.apple.com/other-device', keys });
  const other = createPushController({ win, account: () => account, authorized: id => id === account,
    requestPush: (...args) => requestBuzzPush(model, ...args), repaint: vi.fn() });
  await other.sync();
  expect(other.status()).toMatchObject({ showClear: true, clearDisabled: false });

  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const create = pushManager.subscribe.getMockImplementation();
  pushManager.subscribe.mockImplementationOnce(async options => {
    entered.resolve();
    await release.promise;
    return create(options);
  });
  let held = false, late, grant;
  const waiting = new Set();
  win.navigator.locks.request = async (_name, { signal }, work) => {
    if (held) {
      late = work;
      waiting.add(work);
      try {
        await new Promise((resolve, reject) => {
          grant = resolve;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        return work();
      } finally { waiting.delete(work); }
    }
    held = true;
    try { return await work(); } finally { held = false; }
  };
  const enrollment = controller.toggle();
  await entered.promise;
  fetch.mockClear();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => vi.useRealTimers());
  Object.assign(win, { setTimeout, clearTimeout });
  const removal = other.clearAll();
  expect(waiting.size).toBe(1);
  expect(fetch).not.toHaveBeenCalled();
  if (timing === 'timer') await vi.advanceTimersByTimeAsync(3001);
  else { vi.setSystemTime(Date.now() + 3001); grant(); }
  await removal;
  expect(other.status().help).toContain('could not remove');
  expect(waiting.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
  expect(late).toThrow('lock unavailable');
  expect(fetch).not.toHaveBeenCalled();
  expect(held).toBe(true);
  expect(service.pushStatus(account).subscriptionCount).toBe(1);

  vi.useRealTimers();
  Object.assign(win, { setTimeout, clearTimeout });
  release.resolve();
  await enrollment;
  expect(held).toBe(false);
  expect(changes).toEqual(['/api/buzz/push/subscribe?writeProtocol=1']);
  expect(service.pushStatus(account).subscriptionCount).toBe(2);
  await other.clearAll();
  expect(changes).toEqual(['/api/buzz/push/subscribe?writeProtocol=1', '/api/buzz/push/subscriptions?writeProtocol=1']);
  expect(service.pushStatus(account).subscriptionCount).toBe(0);
});

it('permits one confirmed removal when access to the lock API is denied', async () => {
  const { model, controller, changes, service } = fixture();
  await controller.sync();
  await controller.toggle();
  model.win.navigator.locks.request = async () => { throw new DOMException('denied', 'NotAllowedError'); };
  await controller.clearAll();
  expect(changes).toEqual(['/api/buzz/push/subscribe?writeProtocol=1', '/api/buzz/push/subscriptions?writeProtocol=1']);
  expect(service.pushStatus(model.account).subscriptionCount).toBe(0);
});

it.each(['removed', 'not applied', 'readback failed'])(
  'holds the lock through lost-ticket readback of a direct removal: %s', async result => {
    const { model, controller, pushManager, fetch, service } = fixture();
    const { win, account } = model;
    const other = createPushController({ win, account: () => account, authorized: id => id === account,
      requestPush: (...args) => requestBuzzPush(model, ...args), repaint: vi.fn() });
    await controller.sync();
    await other.sync();
    const cleaning = Promise.withResolvers(), cleaned = Promise.withResolvers();
    const sent = Promise.withResolvers(), lost = Promise.withResolvers();
    const reading = Promise.withResolvers(), finish = Promise.withResolvers();
    const create = pushManager.subscribe.getMockImplementation(), get = pushManager.getSubscription;
    let retired;
    pushManager.getSubscription = async () => {
      const sub = await get();
      return sub === retired ? null : sub;
    };
    pushManager.subscribe.mockImplementationOnce(async options => {
      const sub = await create(options);
      sub.unsubscribe.mockImplementationOnce(async () => {
        cleaning.resolve();
        await cleaned.promise;
        retired = sub;
        return true;
      });
      return sub;
    });
    const release = vi.fn();
    let tail = Promise.resolve();
    win.navigator.locks.request = (_key, _options, work) => {
      const job = tail.then(work).finally(release);
      tail = job.catch(() => {});
      return job;
    };
    const route = fetch.getMockImplementation();
    const writes = [], settlements = [];
    let verify = '';
    fetch.mockClear().mockImplementation(async (url, options) => {
      const ticket = options.headers['X-Gaia-Buzz-Ticket'];
      if (url.endsWith('/intent') && JSON.parse(options.body).operation === 'settle') {
        settlements.push(ticket);
        verify = settlements.length === 1 ? 'enroll' : 'remove';
      }
      if (url.endsWith('?writeProtocol=1')) {
        writes.push(ticket);
        if (writes.length === 1) {
          await route(url, options);
          throw new Error('lost enrollment reply');
        }
        if (writes.length === 2) {
          if (result !== 'not applied') await route(url, options);
          sent.resolve();
          await lost.promise;
          throw new Error('lost removal reply');
        }
      }
      if (options.method === 'GET' && verify) {
        const stage = verify;
        verify = '';
        if (stage === 'enroll') throw new Error('enrollment status unavailable');
        reading.resolve();
        await finish.promise;
        if (result === 'readback failed') throw new Error('removal status unavailable');
      }
      return route(url, options);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    onTestFinished(() => vi.useRealTimers());
    Object.assign(win, { setTimeout, clearTimeout });
    const enrollment = controller.toggle();
    await cleaning.promise;
    await vi.advanceTimersByTimeAsync(10000);
    await vi.waitFor(() => expect(controller.status()).toMatchObject({ disabled: true, clearDisabled: false, showClear: true }));
    model.choices = { all: { revision: controller.revision() } };
    const removal = controller.clearAll();
    await sent.promise;
    const next = other.toggle();
    cleaned.resolve();
    await new Promise(setImmediate);
    expect(release).not.toHaveBeenCalled();
    expect(writes).toHaveLength(2);
    lost.resolve();
    await reading.promise;
    expect(settlements).toEqual(writes);
    expect(release).not.toHaveBeenCalled();
    expect(pushManager.subscribe).toHaveBeenCalledOnce();
    finish.resolve();
    await Promise.all([enrollment, removal, next]);
    expect(release).toHaveBeenCalledTimes(2);
    expect(writes).toHaveLength(3);
    expect(new Set(writes).size).toBe(3);
    expect(fetch.mock.calls.filter(([, options]) => options.method === 'DELETE')).toHaveLength(1);
    expect(controller.status().help.includes('could not confirm removal')).toBe(result !== 'removed');
    expect(other.status().on).toBe(true);
    expect(service.pushStatus(account).subscriptionCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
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

for (const operation of ['unsubscribe', 'subscriptions']) {
  it.each(['original', 'fresh'])(`${operation} returns with a pending ticket in the %s session`, async session => {
    const { model, controller, fetch, enter, clock, pushManager, service } = fixture();
    await controller.sync();
    await controller.toggle();
    expect(controller.status().on).toBe(true);
    const revision = model.revision;
    expect(revision).toEqual(expect.any(String));
    fetch.mockClear();
    const route = fetch.getMockImplementation();
    const dispatched = Promise.withResolvers(), lost = Promise.withResolvers();
    const target = `/api/buzz/push/${operation}?writeProtocol=1`;
    fetch.mockImplementation(async (url, options) => {
      if (url !== target) return route(url, options);
      dispatched.resolve(options);
      return lost.promise;
    });
    const action = operation === 'unsubscribe' ? controller.toggle() : controller.clearAll();
    const change = await dispatched.promise;
    expect(() => service.pushStatus(model.account)).toThrow(expect.objectContaining({ code: 'BUZZ_PUSH_PENDING' }));
    await expect(requestBuzzPush(model)).rejects.toMatchObject({ code: 'BUZZ_PUSH_PENDING', delivery: { subscriptionCount: 1 } });
    enter('other', 'second');
    lost.reject(new Error('Interrupted before reaching the writer'));
    await action;
    await controller.sync();
    expect(controller.status()).toMatchObject({ on: false, showClear: false, help: '' });
    expect(fetch.mock.calls.at(-1)[1].headers).toEqual({ 'X-Gaia-Buzz-Account': 'other', 'X-Gaia-Buzz-Delivery': '1' });
    enter('keeper', session);
    await controller.sync();
    expect(controller.status()).toMatchObject({ on: session === 'original', disabled: session !== 'original', clearDisabled: session !== 'original',
      help: expect.stringContaining('could not confirm removal') });
    if (session === 'fresh') {
      // The failed settlement had no display evidence. A subsequent ordinary
      // GET can establish a current pending binding but cannot retire it.
      await controller.sync();
      expect(controller.status()).toMatchObject({ disabled: true, clearDisabled: true });
      await controller.clearAll();
      clock.now += 29999;
      expect(() => service.pushStatus(model.account)).toThrow(expect.objectContaining({ code: 'BUZZ_PUSH_PENDING' }));
      await expect(requestBuzzPush(model)).rejects.toMatchObject({ code: 'BUZZ_PUSH_PENDING', delivery: { subscriptionCount: 1 } });
      clock.now += 1;
    } else {
      expect(fetch.mock.calls.at(-1)[1].headers['X-Gaia-Buzz-Delivery']).toBe('0');
      expect(service.pushStatus(model.account).subscriptionCount).toBe(1);
    }
    await controller.sync();
    expect(controller.status()).toMatchObject({ on: true, help: expect.stringContaining('could not confirm removal') });
    const intents = fetch.mock.calls.filter(([url]) => url.endsWith('/intent')).map(([, options]) => options);
    expect(intents.map(options => JSON.parse(options.body).operation)).toEqual([operation, 'settle']);
    expect(intents[0].headers['X-Gaia-Buzz-Revision']).toBe(revision);
    expect(JSON.parse(intents[0].body)).not.toHaveProperty('endpoint');
    expect(fetch.mock.calls.filter(([, options]) => options.headers['X-Gaia-Buzz-Revision'])).toHaveLength(1);
    expect(intents[1].headers).toMatchObject({ 'X-Gaia-Buzz-Account': 'keeper',
      'X-Gaia-Buzz-Ticket': change.headers['X-Gaia-Buzz-Ticket'] });
    expect(fetch.mock.calls.filter(([url]) => url === target)).toHaveLength(1);
    expect((await pushManager.getSubscription()).unsubscribe).not.toHaveBeenCalled();
    // The original packet arrives only now, after settlement or expiry.
    enter('keeper', 'original');
    const delayed = await route(target, change);
    expect(delayed.status).toBe(409);
    expect(await delayed.json()).toMatchObject({ code: 'BUZZ_PUSH_STALE' });
    expect((await requestBuzzPush(model)).subscriptionCount).toBe(1);
  });
}

it.each(['subscribe', 'unsubscribe', 'subscriptions'].flatMap(operation => [401, 403].map(status => [operation, status])))(
  'does not settle a denied %s ticket or reuse a refused revision after HTTP %i', async (operation, status) => {
    const { model, controller, fetch, service, clock } = fixture();
    await controller.sync();
    if (operation !== 'subscribe') await controller.toggle();
    const revision = controller.revision();
    model.choices = { browser: { revision }, all: { revision } };
    const send = fetch.getMockImplementation();
    fetch.mockClear().mockImplementation(async (url, options) => {
      if (url.endsWith('?writeProtocol=1')) {
        // Denied at the boundary after a real preparation, before consumption.
        return { ok: false, status, headers: { get: () => 'denied' }, json: async () => ({}) };
      }
      return send(url, options);
    });
    if (operation === 'subscriptions') await controller.clearAll();
    else await controller.toggle();
    expect(controller.revision()).toBeUndefined();
    expect(model.revision).toBeUndefined();
    expect(model.choices).toEqual({ browser: {}, all: {} });
    expect(controller.status()).toMatchObject({ disabled: true, clearDisabled: true });
    await controller.clearAll();
    await controller.toggle();
    expect(fetch.mock.calls.at(-1)[0]).toBe(`/api/buzz/push/${operation}?writeProtocol=1`);
    expect(controller.status().help).toContain(operation === 'subscribe' ? 'stopped the unverified subscription' : 'could not confirm removal');
    await controller.sync();
    expect(() => service.pushStatus(model.account)).toThrow('pending');
    expect(fetch.mock.calls.at(-1)[1].headers['X-Gaia-Buzz-Delivery']).toBe('1');
    expect(controller.status()).toMatchObject({ disabled: true, clearDisabled: true });
    clock.now += 30000;
    await controller.sync();
    expect(controller.status()).toMatchObject({ disabled: false, on: operation !== 'subscribe' });
    expect(controller.revision()).not.toBe('denied');
    expect(controller.revision()).toEqual(expect.any(String));
    expect(fetch.mock.calls.filter(([url]) => url.includes('?writeProtocol='))).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/intent')).map(([, opts]) => JSON.parse(opts.body).operation))
      .toEqual([operation]);
  });

it.each(['unsubscribe', 'subscriptions'])('settlement preserves both scope pins until %s preparation', async operation => {
  const { model, controller, fetch, service, pushManager } = fixture();
  await controller.sync();
  await controller.toggle();
  const { revision, account } = model;
  const { endpoint } = await pushManager.getSubscription();
  const [endpointHash] = service.pushStatus(account).endpointHashes;
  model.choices = { browser: { revision }, all: { revision } };
  const prior = service.pushIntent(account, 'original', 'subscriptions', null, {}, revision);
  fetch.mockClear();
  await requestBuzzPush(model, '', { settle: prior.ticket });
  expect(model.revision).not.toBe(revision);
  expect(model.choices).toEqual({ browser: { revision }, all: { revision } });
  const options = operation === 'subscriptions' ? { method: 'DELETE' } : { method: 'POST', body: { endpoint }, endpointHash };
  await expect(requestBuzzPush(model, `/${operation}`, options)).rejects.toMatchObject({ code: 'BUZZ_PUSH_NOT_SENT' });
  expect(model.choices).toEqual(operation === 'subscriptions' ? { browser: { revision } } : { all: { revision } });
  expect(fetch.mock.calls.map(([, opts]) => opts.headers['X-Gaia-Buzz-Revision'])).toEqual([undefined, undefined, revision]);
  expect(service.pushStatus(account).subscriptionCount).toBe(1);
});

it('a newer enrollment on an owned endpoint fences the earlier account-wide confirmation after a poll', async () => {
  const { model, controller, fetch, service, pushManager, keys } = fixture();
  await controller.sync();
  await controller.toggle();
  const { revision, account } = model;
  model.choices = { all: { revision } };
  const { endpoint } = await pushManager.getSubscription();
  const status = service.pushStatus(account);
  const target = { endpoint, endpointHash: status.endpointHashes[0], publicKey: status.publicKey, keys };
  const next = service.pushIntent('other', 'second', 'subscribe', null, target, service.pushRevision('other', 'second'));
  fetch.mockClear();
  await controller.sync();
  expect(model.revision).not.toBe(revision);
  await controller.clearAll();
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/buzz/push', '/api/buzz/push/intent']);
  expect(fetch.mock.calls.at(-1)[1].headers['X-Gaia-Buzz-Revision']).toBe(revision);
  expect(service.pushStatus(account)).toEqual(status);
  expect(() => service.pushStatus('other')).toThrow('pending');
  expect(service.pushIntent('other', 'second', 'settle', next.ticket)).toEqual({ settled: true });
});

it.each(['unsubscribe', 'subscriptions'])('keeps a newer ticket pending between %s settlement and strict readback', async operation => {
  const { model, controller, fetch, service } = fixture();
  await controller.sync();
  await controller.toggle();
  const [created] = Object.values(service.pushStatus(model.account).endpointCreatedAt);
  const route = fetch.getMockImplementation();
  let newer, strict;
  fetch.mockClear().mockImplementation(async (url, options) => {
    if (url.includes('?writeProtocol=')) throw new Error('Reply interrupted');
    if (options.method === 'GET' && !newer) {
      newer = service.pushIntent(model.account, 'another-device', 'subscriptions', null, {}, service.pushRevision(model.account, 'another-device'));
      strict = await route(url, options);
      return strict;
    }
    return route(url, options);
  });
  if (operation === 'unsubscribe') await controller.toggle();
  else await controller.clearAll();
  expect(fetch.mock.calls.at(-1)[1].headers['X-Gaia-Buzz-Delivery']).toBe('0');
  expect(strict.status).toBe(409);
  expect(await strict.json()).toMatchObject({ code: 'BUZZ_PUSH_PENDING' });
  expect(controller.revision()).toBeUndefined();
  expect(controller.status()).toMatchObject({ disabled: true, clearDisabled: true });
  expect(controller.status()).toMatchObject({ on: false, unknown: true, help: expect.stringContaining('could not confirm removal') });
  expect(await controller.workerOwnsDelivery(created + 1)).toBe(true);
  expect(fetch.mock.calls.at(-1)[1].headers['X-Gaia-Buzz-Delivery']).toBe('1');
  expect(controller.status()).toMatchObject({ disabled: true, clearDisabled: true, help: expect.stringContaining('could not confirm removal') });
  await controller.clearAll();
  expect(fetch.mock.calls.filter(([url]) => url.includes('?writeProtocol='))).toHaveLength(1);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/intent')).map(([, opts]) => JSON.parse(opts.body).operation))
    .toEqual([operation, 'settle']);
  expect(() => service.pushStatus(model.account)).toThrow('pending');
  expect(service.pushIntent(model.account, 'another-device', 'settle', newer.ticket)).toEqual({ settled: true });
  expect(service.pushStatus(model.account).subscriptionCount).toBe(1);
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

for (const refresh of ['cleanup refresh', 'stalled cleanup timer']) {
  it.each([false, true])(`keeps replacement on the original gesture through a ${refresh} (new opt-out: %s)`, async revoke => {
    const { model, controller, service, pushManager, fetch, changes } = fixture();
    const { publicKey } = service.pushStatus(model.account);
    const options = { applicationServerKey: Buffer.from(publicKey, 'base64url') };
    const old = await pushManager.subscribe(options);
    const endpoint = 'https://web.push.apple.com/replacement';
    const replacement = { endpoint, options, toJSON: () => ({ ...old.toJSON(), endpoint }), unsubscribe: vi.fn(async () => true) };
    const held = Promise.withResolvers(), started = Promise.withResolvers();
    old.unsubscribe.mockImplementationOnce(() => { started.resolve(); return held.promise; });
    pushManager.subscribe.mockImplementationOnce(async () => {
      // Recovery verifies the browser's current endpoint before keeping or removing it.
      pushManager.getSubscription = async () => replacement;
      return replacement;
    });
    await controller.sync();
    const revision = controller.revision();
    model.choices = { browser: { revision } };
    if (refresh === 'stalled cleanup timer') {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      Object.assign(model.win, { setTimeout, clearTimeout });
    }
    const job = controller.toggle();
    await started.promise;
    if (revoke) {
      const id = model.account, session = 'newer-device';
      const { ticket } = service.pushIntent(id, session, 'subscriptions', null, {}, service.pushRevision(id, session));
      service.consumePushIntent(id, session, 'subscriptions', ticket);
      service.revokeUserPush(id);
    }
    const stalled = refresh === 'stalled cleanup timer';
    if (stalled) await vi.advanceTimersByTimeAsync(10000);
    else await requestBuzzPush(model);
    await vi.waitFor(() => expect(controller.status().clearDisabled).toBe(!stalled));
    expect(controller.revision()).toBe(stalled ? model.revision : revision);
    const refreshed = model.revision, pinned = model.choices.browser, early = changes.slice();
    held.resolve(true);
    await job;
    const preparations = fetch.mock.calls.filter(([url]) => url.endsWith('/intent')).map(([, opts]) => opts);
    expect(refreshed === revision).toBe(!revoke);
    expect(pinned).toEqual({ revision });
    expect(early).toEqual([]);
    expect(preparations.map(opts => opts.headers['X-Gaia-Buzz-Revision'])).toEqual([revision, revision]);
    expect(preparations.map(opts => JSON.parse(opts.body).reuse)).toEqual([true, undefined]);
    expect(preparations.map(opts => JSON.parse(opts.body).keys)).toEqual([old.toJSON().keys, replacement.toJSON().keys]);
    expect(service.pushStatus(model.account).subscriptionCount).toBe(Number(!revoke));
    expect(changes).toHaveLength(Number(!revoke));
    expect(replacement.unsubscribe).toHaveBeenCalledTimes(Number(revoke));
    expect(model.win.Notification.requestPermission).toHaveBeenCalledOnce();
    expect(old.unsubscribe).toHaveBeenCalledOnce();
    expect(controller.status().on).toBe(!revoke);
  });
}
