import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createPushController, base64UrlToUint8Array } from '../../public/app/features/buzz/push.js';

const publicKey = 'AQID';
function endpoint(id) {
  const url = `https://push.invalid/${id}`;
  return { endpoint: url, options: { applicationServerKey: base64UrlToUint8Array(publicKey).buffer },
    toJSON: () => ({ endpoint: url, keys: { auth: 'example', p256dh: 'example' } }), unsubscribe: vi.fn(async () => true) };
}

function setup(replacing) {
  const held = Promise.withResolvers();
  const old = replacing ? endpoint('old') : null;
  const fresh = endpoint('new');
  let local = old;
  const subscribe = vi.fn(async () => { local = await held.promise; return local; });
  const requestPermission = vi.fn(async () => 'granted');
  const registration = { active: {}, showNotification: vi.fn(), pushManager: { getSubscription: async () => local, subscribe } };
  const win = { localStorage, crypto, setTimeout, clearTimeout, isSecureContext: true, PushManager: {},
    Notification: { permission: 'granted', requestPermission }, navigator: {
      locks: { request: async (_, options, work = options) => work() },
      serviceWorker: { register: async () => registration, getRegistration: async () => registration }
    } };
  const state = { user: 'keeper', checking: null, ready: true, publicKey };
  const writes = [];
  const requestPush = vi.fn(async (path, options) => {
    if (path === '/subscribe') {
      writes.push(options.body.endpoint);
      if (options.body.reuse) throw Object.assign(new Error('Expired'), { status: 409, code: 'BUZZ_PUSH_EXPIRED' });
    }
    return { publicKey: state.publicKey, subscriptionCount: path ? 1 : 0,
      endpointHashes: path ? [createHash('sha256').update(fresh.endpoint).digest('hex')] : [] };
  });
  const controller = createPushController({ win, account: () => state.user, requestPush, repaint: vi.fn(),
    authorized: id => state.user === id && state.ready, admission: () => state.checking });
  return { controller, state, fresh, old, held, subscribe, requestPermission, writes };
}

for (const replacing of [false, true]) {
  const scenario = replacing ? 'expired endpoint replacement' : 'new subscription';
  it.each(['same account', 'account change', 'key change'])(`${scenario} during foreground recheck: %s`, async result => {
    const f = setup(replacing);
    await f.controller.sync();
    const work = f.controller.toggle();
    await vi.waitFor(() => expect(f.subscribe).toHaveBeenCalledOnce());
    const check = Promise.withResolvers();
    f.state.ready = false;
    f.state.checking = check.promise;
    f.held.resolve(f.fresh);
    await new Promise(setImmediate);
    const initial = replacing ? [f.old.endpoint] : [];
    expect(f.writes).toEqual(initial);
    expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
    if (result === 'account change') f.state.user = 'another';
    if (result === 'key change') f.state.publicKey = 'BAUG';
    f.state.ready = true;
    check.resolve();
    await work;
    const keep = result === 'same account';
    expect(f.controller.status().on).toBe(keep);
    expect(f.writes).toEqual(keep ? [...initial, f.fresh.endpoint] : initial);
    expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(Number(!keep));
    expect(f.subscribe).toHaveBeenCalledOnce();
    expect(f.requestPermission).toHaveBeenCalledOnce();
  });
}
