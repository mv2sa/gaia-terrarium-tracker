import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { base64UrlToUint8Array, createPushController } from '../../public/app/features/buzz/push.js';

const key = 'AQID';
const digest = value => createHash('sha256').update(value).digest('hex');
afterEach(() => vi.useRealTimers());

async function pendingMutation(mode) {
  const entered = Promise.withResolvers(), receipt = Promise.withResolvers(), check = Promise.withResolvers();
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
  const win = { navigator: { serviceWorker: { register: async () => registration, getRegistration: async () => registration },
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
  const controller = createPushController({ win, requestPush, account: () => state.id, admission: () => state.check,
    authorized: id => id === state.id && state.authorized, repaint: vi.fn() });
  await controller.sync();
  const work = mode === 'clear' ? controller.clearAll() : controller.toggle();
  await entered.promise;
  state.authorized = false;
  state.check = check.promise;
  const settle = () => { state.authorized = true; check.resolve(); };
  const once = () => {
    const enable = !['disable', 'clear'].includes(mode);
    expect(win.Notification.requestPermission).toHaveBeenCalledTimes(Number(enable));
    expect(manager.subscribe).toHaveBeenCalledTimes(Number(enable && mode !== 'reused'));
    expect(writes).toEqual(mode === 'replacement' ? ['/subscribe', '/subscribe']
      : [mode === 'clear' ? '/subscriptions' : mode === 'disable' ? '/unsubscribe' : '/subscribe']);
  };
  return { state, receipt, settle, check, work, controller, once, requestPush, old, fresh };
}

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
    expect(f.controller.status().clearDisabled).toBe(result !== 'success');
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

it('preserves a valid opt-in when the reconciliation read fails and blocks another gesture until retry', async () => {
  const f = await pendingMutation('new');
  f.requestPush.mockRejectedValueOnce(new Error('temporary'));
  f.settle();
  f.receipt.resolve();
  await f.work;
  await f.controller.toggle();
  await f.controller.clearAll();
  expect(f.controller.status()).toMatchObject({ unknown: true, disabled: true, clearDisabled: true });
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ on: true, disabled: false });
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
  f.once();
});
