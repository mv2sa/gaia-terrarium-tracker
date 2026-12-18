'use strict';

const { createBuzzService } = require('../lib/services/buzz');
const { createBuzzPushSender } = require('../lib/buzz-push-sender');
const { generateVapidKeypair, validateVapidRecord } = require('../lib/buzz-push-vapid');
const { at, buzzFixture, canopy } = require('./helpers/buzz-store');
const { hashEndpoint } = require('../lib/buzz-push-validation');

test('restore fences camera and delivery evidence but still notifies on a live second hub timeout', async () => {
  const data = buzzFixture();
  let minute = 0, tick;
  const observe = jest.spyOn(data.store, 'observe');
  const delivered = [];
  const service = createBuzzService({
    store: data.store, featureEnabled: () => true, restoreBlocked: () => minute >= 5,
    readPushEligibleUsers: () => ({ verified: true, eligibleIds: new Set(['keeper']) }),
    acquire: async () => ({ status: minute ? 'timeout' : 'ok', at: at(minute), hub: 'hub-A', endpoint: 'endpoint-A',
      probes: minute ? [] : [canopy(0, { sequence: 1 })],
      delivery: { status: 'ok', assignments: [] }, cameras: { status: 'ok', timezone: 'Etc/UTC', cameras: [] } }),
    pushStore: { ensureVapidKeypair: () => ({}), pruneIneligibleUsers: () => 0, hasActiveSubscription: () => true,
      listSubscriptions: () => [{ id: 'device', userId: 'keeper', createdAt: at(0) }] },
    pushSender: { sendBatch: async (items, _keys, { canSend }) => {
      delivered.push(...items.filter(canSend).map(item => item.id));
      return { goneIds: [] };
    } }, logger: { warn: jest.fn() },
    setIntervalFn: fn => { tick = fn; return 1; }, clearIntervalFn: jest.fn()
  });
  const check = async value => { minute = value; data.setClock(at(value)); await tick(); };
  try {
    service.setMonitoring(true);
    service.start();
    await new Promise(resolve => setImmediate(resolve));
    await check(5);
    expect(delivered).toEqual([]);
    await check(10);
    expect(observe.mock.calls.at(-1)[0]).toMatchObject({
      delivery: { status: 'maintenance', reason: 'restore_in_progress', assignments: [] },
      cameras: { status: 'partial', reason: 'restore_in_progress', cameras: [] }
    });
    expect(service.snapshot().episodes).toMatchObject([{ kind: 'hub', alertEligible: true }]);
    expect(delivered).toEqual(['device']);
    await check(15);
    expect(delivered).toEqual(['device']);
  } finally { service.stop(); data.close(); }
});

function fixture({ devices = 1, holdFirst = false, restoreBlocked, kinds = {}, holdAt = 1,
  expiredStatus, pruneByHashes, pruneIneligibleUsers = () => 0 } = {}) {
  const now = Date.UTC(2026, 11, 18);
  const vapid = validateVapidRecord(generateVapidKeypair(now));
  const subscriptions = Array.from({ length: devices }, (_, index) => ({
    id: `device-${index}`, endpoint: `https://web.push.apple.com/device-${index}`, userId: 'keeper', createdAt: now - 1
  }));
  const episodes = [];
  const expiredEndpoint = expiredStatus && subscriptions[0].endpoint;
  const snapshot = () => ({ monitoring: true, coverage: 'available', episodes, mutes: [] });
  const first = Promise.withResolvers();
  const release = Promise.withResolvers();
  const dispatches = [];
  const queue = new Map();
  const logger = { warn: jest.fn(), info: jest.fn() };
  const attempts = [];
  const held = Promise.withResolvers();
  let tick, active = 0, peak = 0, calls = 0;
  const sender = createBuzzPushSender({
    now: () => now, concurrency: 2,
    resolveHost: async () => [{ address: '142.250.185.78', family: 4 }],
    fetchImpl: async (url, init) => {
      active++;
      peak = Math.max(peak, active);
      const sequence = ++calls;
      attempts.push(url);
      if (sequence === 1) first.resolve();
      if (holdFirst && sequence === holdAt) {
        held.resolve(init.signal);
        await release.promise;
        if (init.signal.aborted) { active--; throw new Error('aborted'); }
      }
      if (url === expiredEndpoint) {
        active--;
        return { status: expiredStatus };
      }
      // An offline provider replaces a queued message only for matching nonempty Topics.
      const topic = Object.entries(init.headers).find(([name]) => name.toLowerCase() === 'topic')?.[1];
      queue.set(`${url}:${topic || sequence}`, { url, topic, body: init.body });
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return { status: 201 };
    }
  });
  let incoming = [];
  const service = createBuzzService({
    featureEnabled: () => true,
    restoreBlocked,
    readPushEligibleUsers: () => ({ verified: true, eligibleIds: new Set(['keeper']) }),
    store: { snapshot, interrupt: jest.fn(), observe: () => {
      for (const id of incoming) episodes.push({ id, rule: id, kind: kinds[id] || 'probe', alertEligible: true,
        openedAt: now, reviewedAt: null, recoveredAt: null, retiredAt: null });
      return snapshot();
    } },
    acquire: async () => ({}), pushSender: sender, logger,
    pushStore: { ensureVapidKeypair: () => vapid, pruneIneligibleUsers, pruneByHashes,
      listSubscriptions: signal => subscriptions.map(sub => ({ ...sub, endpointHash: hashEndpoint(sub.endpoint), deliverySignal: AbortSignal.any([signal]) })),
      hasActiveSubscription: () => true },
    setIntervalFn: fn => { tick = fn; return 1; }, clearIntervalFn: jest.fn(),
    runtimeLifecycle: { registerProducer: jest.fn(), isAccepting: () => true, run: (name, work) => {
      const task = work();
      if (name === 'buzz-push') dispatches.push(task);
      return task;
    } }
  });
  return { service, episodes, subscriptions, queue, attempts, logger, first, held, release, dispatches, peak: () => peak, calls: () => calls,
    start: ids => { incoming = ids; service.start(); },
    check: ids => { incoming = ids; return tick(); } };
}

test.each([404, 410])('failed %i cleanup preserves simultaneous and queued alerts for healthy devices', async expiredStatus => {
  const pruneByHashes = jest.fn().mockImplementationOnce(() => { throw new Error('private storage failure'); }).mockReturnValue(1);
  const f = fixture({ devices: 2, expiredStatus, pruneByHashes, holdFirst: true });
  f.start(['one', 'two', 'reviewed']);
  await f.held.promise;
  await f.check(['queued']);
  f.episodes[2].reviewedAt = Date.now();
  f.release.resolve();
  await f.dispatches[0];
  expect(f.dispatches).toHaveLength(2);
  await f.dispatches[1];
  const [expired, healthy] = f.subscriptions;
  expect(f.attempts.filter(url => url === healthy.endpoint)).toHaveLength(3);
  expect(f.attempts.filter(url => url === expired.endpoint)).toHaveLength(1);
  const hash = hashEndpoint(expired.endpoint);
  expect(pruneByHashes.mock.calls).toEqual([[[hash]], [[hash]]]);
  expect(f.logger.warn.mock.calls).toEqual([['[buzz-push] Expired subscription cleanup deferred.']]);
  f.service.stop();
});

test('repeated expiry cleanup failures do not retry dead devices or suppress a replacement', async () => {
  const pruneByHashes = jest.fn(() => { throw new Error('private storage failure'); });
  const f = fixture({ devices: 1, expiredStatus: 410, pruneByHashes });
  f.start(['first', 'second']);
  await f.first.promise;
  await f.dispatches[0];
  await f.check(['third']);
  await f.dispatches[1];
  expect(f.calls()).toBe(1);
  expect(f.logger.warn).toHaveBeenCalledTimes(1);
  f.subscriptions[0] = { ...f.subscriptions[0], id: 'replacement', endpoint: 'https://web.push.apple.com/new' };
  await f.check(['fourth']);
  await f.dispatches[2];
  expect(f.attempts).toEqual(['https://web.push.apple.com/device-0', 'https://web.push.apple.com/new']);
  expect(f.queue.size).toBe(1);
  expect(pruneByHashes).toHaveBeenCalledTimes(2);
  expect(f.logger.warn).toHaveBeenCalledTimes(1);
  f.service.stop();
});

test('failed account cleanup still requires live authorization and delivers to eligible browsers', async () => {
  const f = fixture({ devices: 2, pruneIneligibleUsers: () => { throw new Error('storage failure'); } });
  f.subscriptions[0].userId = 'disabled';
  f.start(['one', 'two']);
  await new Promise(resolve => setImmediate(resolve));
  await f.dispatches[0];
  expect(f.attempts).toEqual([f.subscriptions[1].endpoint, f.subscriptions[1].endpoint]);
  f.service.stop();
});

test.each([true, false])('only live Pi openings pass a restore fence (active at acquisition: %s)', async active => {
  let blocked = active;
  const f = fixture({ holdFirst: true, restoreBlocked: () => blocked,
    kinds: { video: 'camera', history: 'history_delivery', gateway: 'hub' } });
  f.start(['sensor', 'video', 'history', 'gateway']);
  await f.first.promise;
  blocked = true;
  f.release.resolve();
  await f.dispatches[0];
  expect(f.calls()).toBe(2);
  f.service.stop();
});

test('restore mutation keeps one pending hub alert and the rest of the live batch without replaying completed sends', async () => {
  const f = fixture({ holdFirst: true, holdAt: 2, kinds: {
    queuedHub: 'hub', queuedVideo: 'camera', queuedHistory: 'history_delivery', video: 'camera', history: 'history_delivery'
  } });
  f.start(['done', 'sending', 'video', 'remaining', 'history']);
  const sending = await f.held.promise;
  await f.check(['queuedHub', 'queuedVideo', 'queuedHistory', 'reviewed']);
  f.service.notifyRestoreMutation();
  expect(sending.aborted).toBe(false);
  f.episodes.at(-1).reviewedAt = Date.now();
  f.release.resolve();
  await f.dispatches[0];
  expect(f.dispatches).toHaveLength(2);
  await f.dispatches[1];
  expect(f.queue.size).toBe(4);
  expect(f.calls()).toBe(4);
  await f.check([]);
  expect(f.dispatches).toHaveLength(2);
  f.service.stop();
});

test.each(['camera', 'history_delivery'])('restore aborts an in-flight %s send but drains the queued hub once', async kind => {
  const f = fixture({ holdFirst: true, kinds: { first: kind, queuedHub: 'hub', fresh: kind } });
  f.start(['first']);
  const sending = await f.held.promise;
  await f.check(['queuedHub']);
  f.service.notifyRestoreMutation();
  expect(sending.aborted).toBe(true);
  f.release.resolve();
  await f.dispatches[0];
  await f.dispatches[1];
  expect(f.calls()).toBe(2);
  expect(f.queue.size).toBe(1);
  await f.check(['fresh']);
  await f.dispatches[2];
  expect(f.queue.size).toBe(2);
  f.service.stop();
});

test('simultaneous independent openings each reach every device without multiplying the worker limit', async () => {
  const f = fixture({ devices: 5 });
  f.start(['canopy', 'soil']);
  await f.first.promise;
  await f.dispatches[0];
  expect(f.calls()).toBe(10);
  expect(f.peak()).toBeLessThanOrEqual(2);
  for (const sub of f.subscriptions) {
    expect([...f.queue.values()].filter(item => item.url === sub.endpoint)).toHaveLength(2);
  }
  await f.check([]);
  expect(f.dispatches).toHaveLength(1);
  f.service.stop();
});

test('successive offline deliveries retain both payloadless requests without a replacement topic', async () => {
  const f = fixture();
  f.start(['canopy']);
  await f.first.promise;
  await f.dispatches[0];
  await f.check(['soil']);
  await f.dispatches[1];
  expect(f.calls()).toBe(2);
  expect(f.queue.size).toBe(2);
  for (const item of f.queue.values()) {
    expect(item.topic).toBeUndefined();
    expect(item.body).toBeUndefined();
  }
  f.service.stop();
});

test('pending checks keep distinct openings and revalidate only the target of each send', async () => {
  const f = fixture({ holdFirst: true });
  f.start(['first', 'reviewed']);
  await f.first.promise;
  await f.check(['second']);
  await f.check(['third']);
  f.episodes[1].reviewedAt = Date.now();
  f.release.resolve();
  await f.dispatches[0];
  await f.dispatches[1];
  expect(f.queue.size).toBe(3);
  f.service.stop();
});

test('stopping during the first send discards simultaneous and pending openings', async () => {
  const f = fixture({ holdFirst: true });
  f.start(['first', 'second']);
  await f.first.promise;
  await f.check(['third']);
  f.service.stop();
  f.release.resolve();
  await f.dispatches[0];
  expect(f.calls()).toBe(1);
  expect(f.dispatches).toHaveLength(1);
});
