import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { base64UrlToUint8Array, createPushController } from '../../public/app/features/buzz/push.js';

const key = 'AQID';
const digest = value => createHash('sha256').update(value).digest('hex');
afterEach(() => { vi.useRealTimers(); localStorage.clear(); });

async function readyBrowser(mode) {
  const entered = Promise.withResolvers(), receipt = Promise.withResolvers();
  const state = { id: 'synthetic', key, authorized: true, saved: ['disable', 'clear'].includes(mode), locked: false };
  const endpoint = name => {
    const url = 'https://push.invalid/' + name;
    return { endpoint: url, options: { applicationServerKey: base64UrlToUint8Array(key).buffer },
      toJSON: () => ({ endpoint: url, keys: { auth: 'synthetic', p256dh: 'example' } }),
      unsubscribe: vi.fn(async () => { expect(state.locked).toBe(true); return true; }) };
  };
  const fresh = endpoint('fresh'), old = endpoint('existing');
  let local = mode === 'new' ? null : old;
  const manager = { getSubscription: async () => local, subscribe: vi.fn(async () => { local = fresh; return fresh; }) };
  const registration = { active: {}, pushManager: manager, showNotification: vi.fn() };
  const win = { localStorage, navigator: { serviceWorker: { register: async () => registration, getRegistration: async () => registration },
    locks: { request: async (_, work) => {
      expect(state.locked).toBe(false);
      state.locked = true;
      try { return await work(); } finally { state.locked = false; }
    } } }, isSecureContext: true, crypto, PushManager: {}, setTimeout, clearTimeout,
    Notification: { permission: 'granted', requestPermission: vi.fn(async () => 'granted') } };
  const writes = [];
  const status = () => ({ publicKey: state.key, subscriptionCount: Number(state.saved),
    endpointHashes: state.saved ? [digest(local.endpoint)] : [] });
  const requestPush = vi.fn(async (path, options) => {
    expect(state.locked).toBe(true);
    if (!path) return status();
    writes.push(path);
    if (mode === 'replacement' && options.body.reuse) throw Object.assign(new Error(), { code: 'BUZZ_PUSH_EXPIRED' });
    state.saved = path === '/subscribe';
    const result = status();
    entered.resolve();
    await receipt.promise;
    return result;
  });
  const repaint = vi.fn();
  const controller = createPushController({ win, requestPush, account: () => state.id, admission: () => state.check,
    authorized: id => id === state.id && state.authorized, repaint });
  await controller.sync();
  return { state, receipt, entered, controller, requestPush, old, fresh, win, manager, writes, repaint };
}

async function pendingMutation(mode) {
  const f = await readyBrowser(mode);
  const { controller, state, entered, win, manager, writes } = f;
  const check = Promise.withResolvers();
  const work = mode === 'clear' ? controller.clearAll() : controller.toggle();
  await entered.promise;
  state.authorized = false;
  state.check = check.promise;
  const settle = () => { state.authorized = true; check.resolve(); };
  const once = (otherGestures = 0) => {
    const enable = !['disable', 'clear'].includes(mode);
    expect(win.Notification.requestPermission).toHaveBeenCalledTimes(Number(enable) + otherGestures);
    expect(manager.subscribe).toHaveBeenCalledTimes(Number(enable && mode !== 'reused'));
    expect(writes).toEqual(mode === 'replacement' ? ['/subscribe', '/subscribe']
      : [mode === 'clear' ? '/subscriptions' : mode === 'disable' ? '/unsubscribe' : '/subscribe']);
  };
  return { ...f, settle, check, work, once };
}

it.each(['reused', 'new'])('refuses %s enrollment without shared storage and keeps revocation available', async mode => {
  const f = await readyBrowser(mode);
  f.win.localStorage = { setItem() { throw new Error('blocked'); } };
  f.receipt.resolve();
  await f.controller.toggle();
  expect(f.writes).toEqual([]);
  expect(f.controller.status().help).toMatch(/storage/i);
  expect(f.old.unsubscribe).not.toHaveBeenCalled();
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(Number(mode === 'new'));
  await f.controller.clearAll();
  expect(f.requestPush).toHaveBeenLastCalledWith('/subscriptions', { method: 'DELETE' });
});

async function uncertainEnrollment() {
  const f = await pendingMutation('new');
  f.requestPush.mockRejectedValueOnce(new Error('status unavailable'));
  f.settle();
  f.receipt.resolve();
  await f.work;
  expect(f.controller.status().disabled).toBe(true);
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
  return f;
}

it.each([
  ['success'], ['lost receipt'], ['unknown server outcome', 503, 'BUZZ_UNAVAILABLE'],
  ['unrecognized conflict', 409, 'BUZZ_CONFLICT'], ['ambiguous account switch', 403],
  ['mismatched response', 503, 'BUZZ_PUSH_LIMIT'], ['browser limit', 409, 'BUZZ_PUSH_LIMIT', true],
  ['permission refused', 403, 'BUZZ_FORBIDDEN', true], ['invalid request', 400, 'BUZZ_INVALID', true],
  ['monitoring disabled', 404, 'BUZZ_DISABLED', true]
])('settles same-endpoint adoption by another tab after %s', async (outcome, status, code, refused = false) => {
  const f = await uncertainEnrollment();
  const prior = localStorage.getItem('gaia.buzz.enrollment');
  const empty = { publicKey: key, subscriptionCount: 0, endpointHashes: [] };
  const saved = { publicKey: key, subscriptionCount: 1, endpointHashes: [digest(f.fresh.endpoint)] };
  const post = vi.fn(async path => {
    if (!path) return empty;
    if (outcome === 'lost receipt') throw new Error('reply lost after transfer');
    if (status) throw Object.assign(new Error('enrollment failed'), { status, code });
    return saved;
  });
  const other = createPushController({ win: f.win, requestPush: post, account: () => 'next', authorized: () => true, repaint: vi.fn() });
  await other.sync();
  await other.toggle();
  expect(post.mock.calls.filter(([path]) => path)).toEqual([['/subscribe', expect.objectContaining({
    method: 'POST', body: expect.objectContaining({ endpoint: f.fresh.endpoint, reuse: true }) })]]);
  f.state.authorized = false;
  f.controller.reset();
  await new Promise(setImmediate);
  await f.controller.sync();
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(Number(refused));
  expect(localStorage.getItem('gaia.buzz.enrollment') === prior).toBe(refused);
  expect(f.manager.subscribe).toHaveBeenCalledOnce();
  expect(localStorage.length).toBe(1);
  expect(localStorage.getItem(localStorage.key(0))).toMatch(/^[a-f0-9-]{36}$/);
  f.once(1);
});

it.each(['same endpoint', 'different endpoint'])('keeps the verified replacement and its delivery timestamp after key rotation: %s', async mode => {
  const f = await uncertainEnrollment();
  const replacement = { ...f.fresh, endpoint: mode === 'same endpoint' ? f.fresh.endpoint : 'https://push.invalid/replacement',
    options: { applicationServerKey: base64UrlToUint8Array('BAUG').buffer }, unsubscribe: vi.fn(async () => true) };
  replacement.toJSON = () => ({ ...f.fresh.toJSON(), endpoint: replacement.endpoint });
  f.manager.getSubscription = async () => replacement;
  const hash = digest(replacement.endpoint);
  const saved = { publicKey: 'BAUG', subscriptionCount: 1, endpointHashes: [hash], endpointCreatedAt: { [hash]: 42 } };
  const post = vi.fn(async path => path ? saved : { publicKey: 'BAUG', subscriptionCount: 0, endpointHashes: [] });
  const other = createPushController({ win: f.win, requestPush: post, account: () => f.state.id, authorized: () => true, repaint: vi.fn() });
  await other.sync();
  await other.toggle();
  expect(other.status().on).toBe(true);
  expect(post.mock.calls.filter(([path]) => path === '/subscribe')).toHaveLength(1);
  f.requestPush.mockResolvedValue(saved);
  expect(await f.controller.sync()).toBe(42);
  expect(f.controller.status()).toMatchObject({ on: true, disabled: false });
  expect(await f.controller.workerOwnsDelivery(43)).toBe(true);
  expect(replacement.unsubscribe).not.toHaveBeenCalled();
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
  f.once(1);
});

it.each(['lock', 'lookup', 'missing manager', 'storage', 'missing marker', 'unsubscribe', 'false'])('retries a denied retirement after failed %s without re-enrollment', async failure => {
  const f = await uncertainEnrollment();
  const lock = f.win.navigator.locks.request;
  if (failure === 'lock') f.win.navigator.locks.request = async () => { throw new Error('busy'); };
  if (failure === 'lookup') f.manager.getSubscription = vi.fn(f.manager.getSubscription).mockRejectedValueOnce(new Error('lookup'));
  if (failure === 'missing manager') {
    const worker = f.win.navigator.serviceWorker;
    worker.getRegistration = vi.fn(worker.getRegistration).mockResolvedValueOnce({});
  }
  if (failure === 'storage') f.win.localStorage = { getItem: () => { throw new Error('unavailable'); } };
  if (failure === 'missing marker') f.win.localStorage = { getItem: () => null };
  if (failure === 'unsubscribe') f.fresh.unsubscribe.mockRejectedValueOnce(new Error('retry'));
  if (failure === 'false') f.fresh.unsubscribe.mockResolvedValueOnce(false);
  f.state.authorized = false;
  f.controller.reset();
  await new Promise(setImmediate);
  const first = Number(failure === 'unsubscribe' || failure === 'false');
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(first);
  f.win.navigator.locks.request = lock;
  f.win.localStorage = localStorage;
  await f.controller.sync();
  await f.controller.sync();
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(first + 1);
  f.once();
});

it('keeps a denied retirement pending even after access returns with the same application key', async () => {
  const f = await uncertainEnrollment();
  f.fresh.unsubscribe.mockRejectedValueOnce(new Error('unavailable'));
  f.controller.reset();
  await new Promise(setImmediate);
  expect(f.fresh.unsubscribe).toHaveBeenCalledOnce();
  f.fresh.unsubscribe.mockImplementationOnce(async () => { f.state.saved = false; return true; });
  await f.controller.sync();
  await f.controller.sync();
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(2);
  expect(f.controller.status()).toMatchObject({ on: false, disabled: false });
  f.once();
});

it.each(['key rotated', 'old read failed'])('a completed account check cannot settle enrollment with its previous status: %s', async mode => {
  const f = await uncertainEnrollment();
  let tail = Promise.resolve();
  const lock = f.win.navigator.locks.request;
  f.win.navigator.locks.request = (name, work) => {
    const job = tail.then(() => lock(name, work));
    tail = job.catch(() => {});
    return job;
  };
  const release = Promise.withResolvers(), started = Promise.withResolvers();
  f.requestPush.mockClear();
  f.repaint.mockClear();
  f.manager.getSubscription = vi.fn(f.manager.getSubscription).mockImplementationOnce(() => { started.resolve(); return release.promise; });
  const old = f.controller.sync();
  await started.promise;
  f.state.check = Promise.resolve();
  f.state.key = 'BAUG';
  const resumed = f.controller.sync();
  const simultaneous = f.controller.sync();
  if (mode === 'old read failed') release.reject(new Error('obsolete lookup'));
  else release.resolve(f.fresh);
  await Promise.all([old, resumed, simultaneous]);
  expect(f.requestPush.mock.calls).toEqual([[''], ['']]);
  expect(f.repaint).toHaveBeenCalledOnce();
  expect(f.fresh.unsubscribe).toHaveBeenCalledOnce();
  expect(f.controller.status()).toMatchObject({ on: false, disabled: false });
  f.once();
});

for (const mode of ['new', 'replacement', 'reused']) {
  it.each(['same account', 'denied', 'changed account', 'rotated key', 'already rechecked'])(
    `${mode} push POST receipt outlasting authority: %s`, async result => {
      const f = await pendingMutation(mode);
      if (result === 'already rechecked') f.settle();
      f.receipt.resolve();
      await new Promise(setImmediate);
      if (result === 'changed account') f.state.id = 'next';
      if (result === 'rotated key') f.state.key = 'BAUG';
      if (result === 'denied') f.check.resolve();
      else f.settle();
      await f.work;
      const keep = ['same account', 'already rechecked'].includes(result);
      expect(f.controller.status().on).toBe(keep);
      expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(Number(!keep && mode !== 'reused'));
      expect(f.old.unsubscribe).toHaveBeenCalledTimes(Number(mode === 'replacement'));
      expect(f.requestPush.mock.calls.filter(([path]) => !path).length).toBeGreaterThanOrEqual(keep ? 3 : 2);
      f.once();
    });
}

for (const mode of ['new', 'disable', 'clear']) {
  it.each(['success', 'transient', 'timeout'])(`${mode} reconciles a held receipt: %s`, async result => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = await pendingMutation(mode);
    f.receipt.resolve();
    await new Promise(setImmediate);
    expect(f.state.locked).toBe(true);
    expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: true });
    if (result === 'timeout') await vi.advanceTimersByTimeAsync(30001);
    if (result === 'transient') f.requestPush.mockRejectedValueOnce(new Error('unavailable'));
    f.settle();
    await f.work;
    expect(f.controller.status().disabled).toBe(result !== 'success');
    expect(f.controller.status().clearDisabled).toBe(false);
    await f.controller.sync();
    expect(f.controller.status()).toMatchObject({ disabled: false, on: mode === 'new' });
    expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
    expect(f.old.unsubscribe).not.toHaveBeenCalled();
    f.once();
  });
}

it.each([true, false])('distinguishes definitive revocation from transient authority loss (revoked: %s)', async revoked => {
  const f = await pendingMutation('new');
  f.controller.reset({ revoked });
  f.check.resolve();
  f.receipt.resolve();
  await f.work;
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(Number(revoked));
  expect(f.controller.status()).toMatchObject({ disabled: true, on: false });
  f.once();
});

it.each(['denied', 'changed account', 'rotated key', 'refused read'])('retires only unresolved new enrollments after a failed status read: %s', async outcome => {
  const f = await pendingMutation('new');
  f.requestPush.mockRejectedValueOnce(new Error('temporary'));
  f.settle();
  f.receipt.resolve();
  await f.work;
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
  if (outcome === 'changed account') f.state.id = 'new account';
  if (outcome === 'rotated key') f.state.key = 'BAUG';
  if (outcome === 'refused read') f.requestPush.mockRejectedValueOnce(Object.assign(new Error(), { status: 403 }));
  if (outcome === 'denied') f.controller.reset();
  else await f.controller.sync();
  await new Promise(setImmediate);
  expect(f.fresh.unsubscribe).toHaveBeenCalledOnce();
  expect(f.controller.status().on).toBe(false);
  expect(f.old.unsubscribe).not.toHaveBeenCalled();
  f.once();
});

it('preserves a valid opt-in when the reconciliation read fails and blocks enrollment until retry', async () => {
  const f = await pendingMutation('new');
  f.requestPush.mockRejectedValueOnce(new Error('temporary'));
  f.settle();
  f.receipt.resolve();
  await f.work;
  await f.controller.toggle();
  expect(f.controller.status()).toMatchObject({ unknown: true, disabled: true, clearDisabled: false, showClear: true });
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ on: true, disabled: false });
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
  f.once();
});

it('allows verified removal of all browsers when status stays unavailable after enrollment', async () => {
  const f = await pendingMutation('new');
  f.requestPush.mockRejectedValueOnce(new Error('status unavailable'));
  f.settle();
  f.receipt.resolve();
  await f.work;
  f.requestPush.mockRejectedValueOnce(new Error('status still unavailable'));
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ unknown: true, disabled: true, showClear: true, clearDisabled: false });
  f.requestPush.mockResolvedValueOnce({ publicKey: null, subscriptionCount: 0, endpointHashes: [] });
  await f.controller.clearAll();
  expect(f.requestPush.mock.calls.filter(([path]) => path === '/subscriptions')).toEqual([['/subscriptions', { method: 'DELETE' }]]);
  expect(f.requestPush.mock.calls.filter(([path]) => path === '/subscribe')).toHaveLength(1);
  expect(f.controller.status()).toMatchObject({ on: false, disabled: false, showClear: false });
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
});
