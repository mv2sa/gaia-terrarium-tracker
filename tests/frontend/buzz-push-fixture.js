import { createHash } from 'node:crypto';
import { expect, vi } from 'vitest';
import { base64UrlToUint8Array, createPushController } from '../../public/app/features/buzz/push.js';

const key = 'AQID';
const digest = value => createHash('sha256').update(value).digest('hex');

async function readyBrowser(mode) {
  const entered = Promise.withResolvers(), receipt = Promise.withResolvers();
  const state = { id: 'synthetic', key, authorized: true, saved: ['disable', 'clear'].includes(mode), locked: false };
  const endpoint = name => {
    const url = 'https://push.invalid/' + name;
    return { endpoint: url, options: { applicationServerKey: base64UrlToUint8Array(key).buffer },
      toJSON: () => ({ endpoint: url, keys: { auth: 'synthetic', p256dh: 'example' } }),
      unsubscribe: vi.fn(async () => { expect(state.locked).toBe(true); local = null; return true; }) };
  };
  const fresh = endpoint('fresh'), old = endpoint('existing');
  let local = mode === 'new' ? null : old;
  const manager = { getSubscription: async () => local, subscribe: vi.fn(async () => { local = fresh; return fresh; }) };
  const registration = { active: {}, pushManager: manager, showNotification: vi.fn() };
  const win = { localStorage, navigator: { serviceWorker: { register: async () => registration, getRegistration: async () => registration },
    locks: { request: async (_, options, work = options) => {
      expect(state.locked).toBe(false);
      state.locked = true;
      try { return await work(); } finally { state.locked = false; }
    } } }, isSecureContext: true, crypto, PushManager: {}, setTimeout, clearTimeout,
    Notification: { permission: 'granted', requestPermission: vi.fn(async () => 'granted') } };
  const writes = [];
  let savedEndpoint = local?.endpoint;
  const status = () => ({ publicKey: state.key, subscriptionCount: Number(state.saved),
    endpointHashes: state.saved ? [digest(savedEndpoint)] : [] });
  const requestPush = vi.fn(async (path, options) => {
    expect(state.locked).toBe(true);
    if (!path) return status();
    writes.push(path);
    if (mode === 'replacement' && options.body?.reuse) throw Object.assign(new Error(), { status: 409, code: 'BUZZ_PUSH_EXPIRED' });
    state.saved = path === '/subscribe';
    if (state.saved) savedEndpoint = options.body.endpoint;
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

function bindings(...subscriptions) {
  return { publicKey: key, subscriptionCount: subscriptions.length, endpointHashes: subscriptions.map(sub => digest(sub.endpoint)) };
}

export { bindings, digest, key, pendingMutation, readyBrowser };
