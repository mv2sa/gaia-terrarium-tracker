import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createPushController } from '../../public/app/features/buzz/push.js';

const endpoint = 'https://WEB.push.apple.com/synthetic';
const digest = createHash('sha256').update(new URL(endpoint).href).digest();
const hash = digest.toString('hex');
const saved = { publicKey: 'AQID', subscriptionCount: 1, endpointHashes: [hash], endpointCreatedAt: { [hash]: 100 } };
const empty = { ...saved, subscriptionCount: 0, endpointHashes: [], endpointCreatedAt: {} };
const modes = ['current', 'pending', 'legacy'];
const localChecks = ['verified', 'no subscription', 'lookup failed', 'lookup timeout', 'no digest', 'digest failed', 'digest timeout'];

// Pending and read-only results are injected here. The deployed HTTP client
// still sends the existing requests and supplies ordinary status on success.
function fixture(mode = 'current', check = 'verified') {
  vi.useFakeTimers();
  const scope = { id: 'keeper', mode, check, data: saved };
  const sub = { endpoint, options: { applicationServerKey: new Uint8Array([1, 2, 3]) },
    toJSON: () => ({ endpoint, keys: { auth: 'test', p256dh: 'fixture' } }), unsubscribe: vi.fn(async () => true) };
  const held = Promise.withResolvers();
  const manager = {
    getSubscription: vi.fn(async () => {
      if (scope.check === 'lookup timeout') return held.promise;
      if (scope.check === 'lookup failed') throw new Error('lookup unavailable');
      return scope.check === 'no subscription' ? null : sub;
    }),
    subscribe: vi.fn(async () => { scope.check = 'verified'; return sub; })
  };
  const registration = { active: true, pushManager: manager, showNotification: vi.fn() };
  const locks = { request: vi.fn(async (_key, _options, work) => work()) };
  const win = { setTimeout, clearTimeout, isSecureContext: true, PushManager: {},
    Notification: { permission: 'granted', requestPermission: vi.fn(async () => 'granted') },
    navigator: { locks, serviceWorker: { getRegistration: async () => registration, register: async () => registration } },
    crypto: { subtle: { digest: vi.fn(async () => {
      if (scope.check === 'digest timeout') return held.promise;
      if (scope.check === 'digest failed') throw new Error('digest unavailable');
      return digest;
    }) } }
  };
  if (check === 'no digest') delete win.crypto.subtle;
  const requestPush = vi.fn(async path => {
    if (path) return path === '/subscribe' ? saved : empty;
    if (scope.mode === 'failed') throw new Error('status unavailable');
    if (scope.mode === 'current') return scope.data;
    const code = scope.mode === 'pending' ? 'BUZZ_PUSH_PENDING' : 'BUZZ_PUSH_READ_ONLY';
    throw Object.assign(new Error('delivery only'), { code, delivery: scope.data });
  });
  const controller = createPushController({ win, requestPush, account: () => scope.id,
    authorized: id => id === scope.id, repaint: vi.fn() });
  return { controller, win, locks, manager, scope, requestPush, held, sub };
}

afterEach(() => vi.useRealTimers());

it.each(modes.flatMap(mode => localChecks.map(check => [mode, check])))(
  'keeps %s write access distinct from browser ownership: %s', async (mode, check) => {
    const f = fixture(mode, check);
    const read = f.controller.sync();
    await vi.advanceTimersByTimeAsync(3000);
    const verified = check === 'verified';
    const restricted = mode !== 'current';
    expect(await read).toBe(verified ? 100 : undefined);
    expect(f.controller.status()).toMatchObject({
      on: verified && mode !== 'pending', clearDisabled: restricted,
      disabled: restricted || check === 'no digest' || check.endsWith('failed') || check.endsWith('timeout')
    });
    if (restricted) {
      await f.controller.toggle();
      await f.controller.clearAll();
    }
    if (check === 'no digest') await f.controller.toggle();
    f.held.resolve(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.requestPush.mock.calls).toEqual([['']]);
    expect(f.win.Notification.requestPermission).not.toHaveBeenCalled();
    expect(f.sub.unsubscribe).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

it.each(modes)('requires verified ownership before the opening with %s status', async mode => {
  const f = fixture(mode);
  const poll = {};
  expect(await f.controller.workerOwnsDelivery(100, poll)).toBe(false);
  expect(await f.controller.workerOwnsDelivery(101, poll)).toBe(true);
  expect(f.requestPush).toHaveBeenCalledOnce();
  f.win.Notification.permission = 'denied';
  expect(await f.controller.workerOwnsDelivery(101, poll)).toBe(false);
  expect(await f.controller.workerOwnsDelivery(101)).toBe(false);
  expect(f.controller.status().clearDisabled).toBe(mode !== 'current');
});

it.each(['pending', 'legacy'])('applies %s restrictions before a held lookup and through lock denial', async mode => {
  const f = fixture('current', 'no subscription');
  await f.controller.sync();
  expect(f.controller.status().disabled).toBe(false);
  Object.assign(f.scope, { mode, check: 'lookup timeout' });
  const read = f.controller.sync();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: true });
  await f.controller.toggle();
  await f.controller.clearAll();
  await vi.advanceTimersByTimeAsync(3000);
  await read;
  f.locks.request.mockRejectedValueOnce(new Error('denied'));
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: true });
  expect(f.requestPush.mock.calls).toEqual([[''], ['']]);
  f.held.resolve(f.sub);
  Object.assign(f.scope, { mode: 'current', check: 'verified' });
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ on: true, disabled: false, clearDisabled: false });
});

it.each(modes)('permits only confirmed removal after a failed server refresh following %s', async mode => {
  const f = fixture(mode, 'digest failed');
  await f.controller.sync();
  f.scope.mode = 'failed';
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: false, showClear: true });
  await f.controller.toggle();
  expect(f.requestPush.mock.calls).toEqual([[''], ['']]);
  f.requestPush.mockResolvedValueOnce({ ...empty, publicKey: null });
  await f.controller.clearAll();
  expect(f.controller.status()).toMatchObject({ on: false, disabled: true, showClear: false });
  await f.controller.toggle();
  expect(f.win.Notification.requestPermission).not.toHaveBeenCalled();
  expect(f.requestPush.mock.calls.slice(2)).toEqual([['/subscriptions', { method: 'DELETE' }]]);
});

it.each(['lookup timeout', 'digest timeout'])('keeps a reset authoritative through a late %s', async check => {
  const f = fixture('legacy', check);
  const old = f.controller.sync();
  await vi.advanceTimersByTimeAsync(0);
  f.controller.reset();
  Object.assign(f.scope, { id: 'next', check: 'verified', mode: 'current', data: empty });
  await f.controller.sync();
  f.held.resolve(check === 'lookup timeout' ? f.sub : digest);
  await old;
  expect(f.controller.status()).toMatchObject({ disabled: false, on: false, showClear: false });
  expect(f.requestPush.mock.calls).toEqual([[''], ['']]);
});

it.each(['account', 'permission', 'deadline'])('rolls back a new subscription on %s change during hashing', async reason => {
  const f = fixture('current', 'no subscription');
  f.scope.data = empty;
  await f.controller.sync();
  f.win.crypto.subtle.digest.mockReturnValueOnce(f.held.promise);
  const action = f.controller.toggle();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.manager.subscribe).toHaveBeenCalledOnce();
  if (reason === 'account') f.scope.id = 'next';
  if (reason === 'permission') f.win.Notification.permission = 'denied';
  if (reason === 'deadline') vi.setSystemTime(Date.now() + 3001);
  f.held.resolve(digest);
  await action;
  expect(f.sub.unsubscribe).toHaveBeenCalledOnce();
  expect(f.requestPush.mock.calls).toEqual([[''], ['']]);
});

it.each(['key', 'endpoint'])('refuses to send a browser subscription with a mismatched %s', async mismatch => {
  const f = fixture('current', 'no subscription');
  f.scope.data = empty;
  await f.controller.sync();
  if (mismatch === 'key') f.sub.options.applicationServerKey = new Uint8Array([4]);
  else f.sub.endpoint += '-changed';
  await f.controller.toggle();
  expect(f.sub.unsubscribe).toHaveBeenCalledOnce();
  expect(f.requestPush.mock.calls).toEqual([[''], ['']]);
});

it('does not revoke a different endpoint discovered after the switch was rendered', async () => {
  const f = fixture();
  await f.controller.sync();
  expect(f.controller.status().on).toBe(true);
  f.sub.endpoint += '-replacement';
  f.win.crypto.subtle.digest.mockResolvedValueOnce(new Uint8Array(32));
  await f.controller.toggle();
  expect(f.requestPush.mock.calls).toEqual([['']]);
  expect(f.sub.unsubscribe).not.toHaveBeenCalled();
  expect(f.controller.status().help).toContain('could not disable');
});

it.each(['read', 'enable', 'disable', 'confirmed removal'])('cancels a queued %s without leaving a late callback', async action => {
  const f = fixture('current', action === 'enable' ? 'no subscription' : 'verified');
  await f.controller.sync();
  f.requestPush.mockClear();
  let late;
  f.locks.request.mockImplementationOnce((_name, { signal }, work) => new Promise((_, reject) => {
    late = work;
    signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
  }));
  const { sync, toggle, clearAll } = f.controller;
  const run = { read: sync, enable: toggle, disable: toggle, 'confirmed removal': clearAll }[action]();
  await vi.advanceTimersByTimeAsync(3000);
  await run;
  expect(late).toThrow('lock unavailable');
  expect(f.requestPush).not.toHaveBeenCalled();
  expect(f.manager.subscribe).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['enable', 'disable', 'confirmed removal'])('rejects a late %s lock callback before its overdue timer runs', async action => {
  const f = fixture('current', action === 'enable' ? 'no subscription' : 'verified');
  await f.controller.sync();
  f.requestPush.mockClear();
  const entered = Promise.withResolvers(), grant = Promise.withResolvers();
  f.locks.request.mockImplementationOnce(async (_key, _options, work) => {
    entered.resolve();
    await grant.promise;
    return work();
  });
  const job = action === 'confirmed removal' ? f.controller.clearAll() : f.controller.toggle();
  await entered.promise;
  vi.setSystemTime(Date.now() + 3001);
  grant.resolve();
  await job;
  expect(f.requestPush).not.toHaveBeenCalled();
  expect(f.manager.subscribe).not.toHaveBeenCalled();
  expect(f.controller.status().help).toContain('could not');
  expect(vi.getTimerCount()).toBe(0);
});

it('never lets removal overtake another tab waiting for browser enrollment before its POST', async () => {
  const f = fixture('current', 'no subscription');
  const other = createPushController({ win: f.win, requestPush: f.requestPush, account: () => f.scope.id,
    authorized: id => id === f.scope.id, repaint: vi.fn() });
  await f.controller.sync();
  await other.sync();
  expect(other.status().showClear).toBe(true);
  const created = Promise.withResolvers();
  f.manager.subscribe.mockReturnValueOnce(created.promise);
  let owner = false;
  f.locks.request.mockImplementation(async (_name, { signal }, work) => {
    if (owner) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    owner = true;
    try { return await work(); } finally { owner = false; }
  });
  f.requestPush.mockClear();
  const enrollment = f.controller.toggle();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.manager.subscribe).toHaveBeenCalledOnce();
  const removal = other.clearAll();
  await vi.advanceTimersByTimeAsync(3001);
  await removal;
  expect(f.requestPush.mock.calls).toEqual([['']]);
  expect(other.status().help).toContain('could not remove');
  f.scope.check = 'verified';
  created.resolve(f.sub);
  await enrollment;
  expect(f.requestPush.mock.calls.map(([path]) => path)).toEqual(['', '/subscribe']);
  await other.clearAll();
  expect(f.requestPush.mock.calls.map(([path]) => path)).toEqual(['', '/subscribe', '/subscriptions']);
  expect(owner).toBe(false);
});

it('holds the browser lock through stalled cleanup while allowing a separate account removal', async () => {
  const f = fixture('current', 'no subscription');
  await f.controller.sync();
  const cleanup = Promise.withResolvers();
  const released = vi.fn();
  f.locks.request.mockImplementationOnce((_name, _options, work) => work().finally(released));
  f.win.crypto.subtle.digest.mockReturnValueOnce(f.held.promise);
  f.sub.unsubscribe.mockReturnValueOnce(cleanup.promise);
  const action = f.controller.toggle();
  await vi.advanceTimersByTimeAsync(13000);
  expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: false, showClear: true });
  expect(f.requestPush.mock.calls).toEqual([[''], ['']]);
  await Promise.all([f.controller.clearAll(), f.controller.clearAll()]);
  expect(released).not.toHaveBeenCalled();
  expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: true, showClear: false });
  await f.controller.clearAll();
  cleanup.resolve(true);
  await action;
  expect(released).toHaveBeenCalledOnce();
  expect(f.requestPush.mock.calls.slice(2)).toEqual([['/subscriptions', { method: 'DELETE' }]]);
  expect(f.controller.status()).toMatchObject({ disabled: false, on: false, showClear: false });
});

it('keeps confirmed removal available without hashing or a permission prompt', async () => {
  const f = fixture('current', 'no digest');
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ disabled: true, showClear: true, clearDisabled: false,
    help: expect.stringContaining('cannot verify') });
  await f.controller.toggle();
  expect(f.win.Notification.requestPermission).not.toHaveBeenCalled();
  expect(f.manager.subscribe).not.toHaveBeenCalled();
  await f.controller.clearAll();
  expect(f.requestPush.mock.calls).toEqual([[''], ['/subscriptions', { method: 'DELETE' }]]);
});

it.each(['pending', 'legacy'].flatMap(mode => ['preflight', 'subscribe', 'unsubscribe', 'subscriptions'].map(path => [mode, path])))(
  'keeps a fresh %s restriction when %s fails without another sync', async (mode, path) => {
    const f = fixture('current', path === 'unsubscribe' ? 'verified' : 'no subscription');
    await f.controller.sync();
    expect(f.controller.status().disabled).toBe(false);
    const cleanup = Promise.withResolvers();
    f.sub.unsubscribe.mockReturnValueOnce(cleanup.promise);
    if (path === 'subscribe') f.requestPush.mockResolvedValueOnce(saved);
    const code = mode === 'pending' ? 'BUZZ_PUSH_PENDING' : 'BUZZ_PUSH_READ_ONLY';
    f.requestPush.mockRejectedValueOnce(Object.assign(new Error('restricted'), { code, delivery: saved }));
    const action = path === 'subscriptions' ? f.controller.clearAll() : f.controller.toggle();
    await vi.advanceTimersByTimeAsync(10000);
    expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: true });
    await f.controller.clearAll();
    cleanup.resolve(true);
    await action;
    expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: true });
    await f.controller.toggle();
    await f.controller.clearAll();
    expect(f.requestPush.mock.calls.map(([url]) => url)).toEqual(['', ...(path === 'subscribe' ? [''] : []), path === 'preflight' ? '' : `/${path}`]);
    await f.controller.sync();
    expect(f.controller.status().disabled).toBe(false);
  });

it.each(['success', 'failure'])('holds the cleanup lock through fallback removal %s before another tab enrolls', async result => {
  const f = fixture('current', 'no subscription');
  const other = createPushController({ win: f.win, requestPush: f.requestPush, account: () => f.scope.id,
    authorized: id => id === f.scope.id, repaint: vi.fn() });
  await f.controller.sync();
  await other.sync();
  const cleanup = Promise.withResolvers(), removal = Promise.withResolvers();
  let tail = Promise.resolve();
  const release = vi.fn();
  f.locks.request.mockImplementation((_key, _options, work) => {
    const next = tail.then(work).finally(release);
    tail = next.catch(() => {});
    return next;
  });
  // Offline during preparation: neither interrupted change reached the writer.
  const offline = () => Object.assign(new Error('offline'), { code: 'BUZZ_PUSH_NOT_SENT' });
  f.requestPush.mockClear().mockResolvedValueOnce(saved).mockRejectedValueOnce(offline())
    .mockReturnValueOnce(removal.promise);
  f.sub.unsubscribe.mockReturnValueOnce(cleanup.promise);
  const initial = f.controller.toggle();
  await vi.advanceTimersByTimeAsync(10000);
  const clearing = f.controller.clearAll();
  const later = other.toggle();
  cleanup.resolve(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(release).not.toHaveBeenCalled();
  expect(f.requestPush.mock.calls.map(([url]) => url)).toEqual(['', '/subscribe', '/subscriptions']);
  if (result === 'success') removal.resolve(empty);
  else removal.reject(offline());
  await Promise.all([initial, clearing, later]);
  expect(release).toHaveBeenCalledTimes(2);
  expect(f.requestPush.mock.calls.map(([url]) => url)).toEqual(['', '/subscribe', '/subscriptions', '', '/subscribe']);
  expect(other.status().on).toBe(true);
});

it.each(['subscribe', 'subscriptions'])('ignores an obsolete %s restriction after an account switch', async path => {
  const f = fixture('current', 'no subscription');
  await f.controller.sync();
  const reply = Promise.withResolvers();
  if (path === 'subscribe') f.requestPush.mockResolvedValueOnce(saved);
  f.requestPush.mockReturnValueOnce(reply.promise);
  const action = path === 'subscribe' ? f.controller.toggle() : f.controller.clearAll();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.requestPush.mock.calls.at(-1)[0]).toBe(`/${path}`);
  f.controller.reset();
  f.scope.id = 'other';
  await f.controller.sync();
  reply.reject(Object.assign(new Error('old'), { code: 'BUZZ_PUSH_PENDING', delivery: saved }));
  await action;
  expect(f.controller.status()).toMatchObject({ disabled: false, clearDisabled: false });
});
