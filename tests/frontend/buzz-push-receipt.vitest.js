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

for (const mode of ['new', 'reused']) {
  it.each(['gone', 'different endpoint', 'different key'])('refuses a '+mode+' receipt after the subscription changed: %s', async change => {
    const f = await readyBrowser(mode);
    const work = f.controller.toggle();
    await f.entered.promise;
    const initial = await f.manager.getSubscription();
    const replacement = { ...initial, unsubscribe: vi.fn(),
      endpoint: change === 'different endpoint' ? 'https://push.invalid/next' : initial.endpoint,
      options: { applicationServerKey: base64UrlToUint8Array(change === 'different key' ? 'BAUG' : key).buffer } };
    f.manager.getSubscription = async () => change === 'gone' ? null : replacement;
    f.receipt.resolve();
    await work;
    expect(f.controller.status()).toMatchObject({ on: false, disabled: true });
    expect(f.writes).toEqual(['/subscribe']);
    expect(initial.unsubscribe).not.toHaveBeenCalled();
    expect(replacement.unsubscribe).not.toHaveBeenCalled();
  });
}

it.each(['direct', 'lost'])('does not accept another saved endpoint for the attempted endpoint after a %s reply', async reply => {
  const f = await readyBrowser('new');
  const work = f.controller.toggle();
  await f.entered.promise;
  f.manager.getSubscription = async () => f.old;
  f.requestPush.mockResolvedValue({ publicKey: key, subscriptionCount: 2,
    endpointHashes: [digest(f.fresh.endpoint), digest(f.old.endpoint)] });
  if (reply === 'lost') f.receipt.reject(new Error('lost'));
  else f.receipt.resolve();
  await work;
  expect(f.controller.status().on).toBe(false);
  expect(f.writes).toEqual(['/subscribe']);
  expect(f.old.unsubscribe).not.toHaveBeenCalled();
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
});

it.each(['before refusal', 'during rollback'])('never removes a replacement that appeared %s', async phase => {
  const f = await readyBrowser('new');
  const work = f.controller.toggle();
  await f.entered.promise;
  const replace = () => { f.manager.getSubscription = async () => f.old; };
  if (phase === 'before refusal') replace();
  else f.fresh.unsubscribe.mockImplementationOnce(async () => { replace(); return false; });
  f.receipt.reject(Object.assign(new Error('refused'), { code: 'BUZZ_PUSH_LIMIT', status: 409 }));
  await work;
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(phase === 'before refusal' ? 0 : 1);
  expect(f.old.unsubscribe).not.toHaveBeenCalled();
  expect(await f.manager.getSubscription()).toBe(f.old);
  expect(f.writes).toEqual(['/subscribe']);
});

it('matches an equivalent current subscription by canonical URL and key, independently of object identity', async () => {
  const f = await readyBrowser('new');
  const work = f.controller.toggle();
  await f.entered.promise;
  f.manager.getSubscription = async () => ({ ...f.fresh, endpoint: 'https://PUSH.invalid:443/fresh' });
  f.receipt.resolve();
  await work;
  expect(f.controller.status().on).toBe(true);
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
  expect(f.writes).toEqual(['/subscribe']);
});

it.each(['reject', 'stall'])('an empty account settles a lost removal without a browser lookup that could %s', async mode => {
  const f = await pendingMutation('clear');
  f.manager.getSubscription = vi.fn(() => mode === 'stall' ? new Promise(() => {}) : Promise.reject(new Error('unavailable')));
  f.receipt.reject(new DOMException('Checking account', 'AbortError'));
  f.settle();
  await new Promise(setImmediate);
  expect(f.manager.getSubscription).not.toHaveBeenCalled();
  await f.work;
  expect(f.state.locked).toBe(false);
  expect(f.controller.status()).toMatchObject({ label: 'Off', on: false, disabled: false, showClear: false });
  await f.controller.sync();
  expect(f.manager.getSubscription).not.toHaveBeenCalled();
  expect(f.controller.status().on).toBe(false);
  f.once();
});

it.each(['reject', 'timeout'])('recovers an obsolete initial browser lookup after %s without repeating consent', async failure => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = await readyBrowser('new');
  const lookup = Promise.withResolvers(), started = Promise.withResolvers();
  f.manager.getSubscription = vi.fn(f.manager.getSubscription).mockImplementationOnce(() => {
    started.resolve();
    return lookup.promise;
  });
  f.receipt.resolve();
  const work = f.controller.toggle();
  await started.promise;
  f.state.check = Promise.resolve();
  if (failure === 'timeout') await vi.advanceTimersByTimeAsync(3001);
  else lookup.reject(new Error('obsolete'));
  await work;
  expect(f.controller.status().on).toBe(true);
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
  expect(f.manager.subscribe).toHaveBeenCalledOnce();
  expect(f.win.Notification.requestPermission).toHaveBeenCalledOnce();
  expect(f.writes).toEqual(['/subscribe']);
});

it.each(['same account', 'key changed', 'denied'])('rechecks a replacement lookup before retiring the old subscription: %s', async mode => {
  const f = await readyBrowser('replacement');
  const lookup = Promise.withResolvers(), started = Promise.withResolvers(), check = Promise.withResolvers();
  f.manager.getSubscription = vi.fn(f.manager.getSubscription).mockResolvedValueOnce(f.old).mockImplementationOnce(() => {
    started.resolve();
    return lookup.promise;
  });
  f.receipt.resolve();
  const work = f.controller.toggle();
  await started.promise;
  f.state.authorized = false;
  f.state.check = check.promise;
  lookup.resolve(f.old);
  await new Promise(setImmediate);
  expect(f.old.unsubscribe).not.toHaveBeenCalled();
  if (mode === 'key changed') f.state.key = 'BAUG';
  f.state.authorized = mode !== 'denied';
  check.resolve();
  await work;
  const keep = mode === 'same account';
  expect(f.controller.status().on).toBe(keep);
  expect(f.old.unsubscribe).toHaveBeenCalledTimes(Number(keep));
  expect(f.writes).toEqual(keep ? ['/subscribe', '/subscribe'] : ['/subscribe']);
  expect(f.win.Notification.requestPermission).toHaveBeenCalledOnce();
});

it.each(['reject', 'timeout'])('verifies a committed enrollment after one current browser lookup fails: %s', async failure => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = await readyBrowser('new');
  const work = f.controller.toggle();
  await f.entered.promise;
  const lookup = Promise.withResolvers(), started = Promise.withResolvers();
  f.manager.getSubscription = vi.fn(f.manager.getSubscription).mockImplementationOnce(() => {
    started.resolve();
    return lookup.promise;
  });
  f.receipt.resolve();
  await started.promise;
  if (failure === 'timeout') await vi.advanceTimersByTimeAsync(3001);
  else lookup.reject(new Error('Temporary failure'));
  await work;
  expect(f.controller.status()).toMatchObject({ on: true, disabled: false, help: '' });
  expect(f.requestPush.mock.calls.map(([path]) => path)).toEqual(['', '', '/subscribe', '']);
  expect(f.manager.getSubscription).toHaveBeenCalledTimes(2);
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
  expect(f.state.locked).toBe(false);
});

it.each(['reject', 'timeout'])('verifies the same account after an obsolete receipt lookup fails: %s', async failure => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = await readyBrowser('new');
  const work = f.controller.toggle();
  await f.entered.promise;
  const lookup = Promise.withResolvers(), started = Promise.withResolvers();
  f.manager.getSubscription = vi.fn(f.manager.getSubscription).mockImplementationOnce(() => {
    started.resolve();
    return lookup.promise;
  });
  f.receipt.resolve();
  await started.promise;
  const check = Promise.withResolvers();
  f.state.authorized = false;
  f.state.check = check.promise;
  f.controller.invalidateStatus();
  expect(f.state.locked).toBe(true);
  f.state.authorized = true;
  check.resolve();
  if (failure === 'timeout') await vi.advanceTimersByTimeAsync(3001);
  else lookup.reject(new Error('Obsolete browser read'));
  await work;
  expect(f.controller.status()).toMatchObject({ on: true, disabled: false, help: '' });
  expect(f.requestPush.mock.calls.map(([path]) => path)).toEqual(['', '', '/subscribe', '']);
  expect(f.manager.getSubscription).toHaveBeenCalledTimes(2);
  expect(f.manager.subscribe).toHaveBeenCalledOnce();
  expect(f.win.Notification.requestPermission).toHaveBeenCalledOnce();
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
  expect(f.state.locked).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('releases the lock if browser verification hangs, without a late rollback or repeating enrollment', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = await readyBrowser('new');
  const work = f.controller.toggle();
  await f.entered.promise;
  const lookup = Promise.withResolvers();
  f.manager.getSubscription = () => lookup.promise;
  f.receipt.resolve();
  await vi.advanceTimersByTimeAsync(10000);
  expect(f.state.locked).toBe(false);
  await work;
  expect(f.controller.status()).toMatchObject({ on: false, disabled: true, showClear: true, clearDisabled: false });
  lookup.resolve(f.fresh);
  await new Promise(setImmediate);
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
  expect(f.writes).toEqual(['/subscribe']);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['reused', 'new', 'replacement'])('supports %s enrollment and removal with storage blocked', async mode => {
  const f = await readyBrowser(mode);
  if (mode === 'new') delete f.win.localStorage;
  else Object.defineProperty(f.win, 'localStorage', { get() { throw new Error('blocked'); } });
  f.fresh.unsubscribe.mockResolvedValue(false);
  f.receipt.resolve();
  await f.controller.toggle();
  expect(f.writes).toEqual(mode === 'replacement' ? ['/subscribe', '/subscribe'] : ['/subscribe']);
  expect(f.controller.status()).toMatchObject({ on: true, disabled: false });
  expect(f.old.unsubscribe).toHaveBeenCalledTimes(Number(mode === 'replacement'));
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
  expect(localStorage.length).toBe(0);
  await f.controller.clearAll();
  expect(f.requestPush).toHaveBeenLastCalledWith('/subscriptions', { method: 'DELETE' });
  expect(f.controller.status()).toMatchObject({ on: false, disabled: false });
});

it.each(['missing lookup', 'unknown lookup', 'failed removal'])('does not mistake a retained endpoint for a new one after %s', async mode => {
  const f = await readyBrowser('reused');
  f.old.options.applicationServerKey = base64UrlToUint8Array('BAUG').buffer;
  if (mode === 'missing lookup') delete f.manager.getSubscription;
  if (mode === 'unknown lookup') f.manager.getSubscription = async () => undefined;
  f.old.unsubscribe.mockResolvedValue(false);
  f.receipt.resolve();
  await f.controller.toggle();
  expect(f.old.unsubscribe).toHaveBeenCalledTimes(mode === 'failed removal' ? 2 : 0);
  expect(f.manager.subscribe).not.toHaveBeenCalled();
  expect(f.writes).toEqual([]);
  expect(f.controller.status().help).toContain('could not enable');
});

async function failedRollback() {
  const f = await pendingMutation('new');
  f.fresh.unsubscribe.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(false);
  f.requestPush.mockRejectedValueOnce(new Error('status unavailable'));
  f.settle();
  f.receipt.resolve();
  await f.work;
  expect(f.controller.status()).toMatchObject({ disabled: true, on: false, showClear: true, clearDisabled: false,
    help: expect.stringContaining('Alerts may still arrive') });
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(2);
  expect(f.state.locked).toBe(false);
  return f;
}

function bindings(...subscriptions) {
  return { publicKey: key, subscriptionCount: subscriptions.length, endpointHashes: subscriptions.map(sub => digest(sub.endpoint)) };
}

async function interruptedEnrollments({ switchAccount = false, firstRemoved = true, secondRemoved = true } = {}) {
  const f = await readyBrowser('new');
  let local = null;
  f.manager.getSubscription = async () => local;
  async function interrupt(sub, removed, previous) {
    f.manager.subscribe.mockImplementationOnce(async () => { local = sub; return sub; });
    sub.unsubscribe.mockImplementation(async () => {
      if (removed) local = null;
      return removed;
    });
    f.requestPush.mockResolvedValueOnce(previous)
      .mockRejectedValueOnce(Object.assign(new Error('lost reply'), { ticket: 'synthetic' }))
      .mockRejectedValueOnce(new Error('offline'));
    await f.controller.toggle();
    expect(sub.unsubscribe).toHaveBeenCalledTimes(removed ? 1 : 2);
  }
  await interrupt(f.fresh, firstRemoved, bindings());
  // A browser can replace its own local subscription between attempts.
  local = null;
  if (switchAccount) {
    f.controller.reset();
    f.state.id = 'other';
  }
  const previous = switchAccount ? bindings() : bindings(f.fresh);
  f.requestPush.mockResolvedValueOnce(previous);
  await f.controller.sync();
  expect(f.controller.status().help === '').toBe(switchAccount);
  await interrupt(f.old, secondRemoved, previous);
  expect(f.requestPush.mock.calls.filter(([path]) => path)).toHaveLength(2);
  return f;
}

it.each([true, false])('keeps the first interrupted enrollment after the second disappears (first stopped: %s)', async firstRemoved => {
  const f = await interruptedEnrollments({ firstRemoved, secondRemoved: !firstRemoved });
  f.requestPush.mockResolvedValueOnce(bindings(f.fresh, f.old));
  await f.controller.sync();
  expect(f.controller.status().help).toContain('Alerts may still arrive');
  f.requestPush.mockResolvedValueOnce(bindings(f.fresh));
  await f.controller.sync();
  expect(f.controller.status().help).toContain(firstRemoved ? 'A saved entry may remain' : 'Alerts may still arrive');
  expect(f.controller.status().showClear).toBe(true);
  f.requestPush.mockResolvedValueOnce(bindings());
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ help: '', showClear: false });
});

it('keeps both stopped enrollment notices until the respective saved entry disappears', async () => {
  const f = await interruptedEnrollments();
  f.requestPush.mockResolvedValueOnce(bindings(f.fresh));
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ meta: '1 saved browser', help: expect.stringContaining('A saved entry may remain') });
  f.requestPush.mockResolvedValueOnce(bindings(f.old));
  await f.controller.sync();
  expect(f.controller.status().help).toBe('');
});

it.each([true, false])('only clears the explicitly re-enrolled endpoint (other browser stopped: %s)', async secondRemoved => {
  const f = await interruptedEnrollments({ firstRemoved: !secondRemoved, secondRemoved });
  f.manager.getSubscription = async () => null;
  f.requestPush.mockResolvedValue(bindings(f.fresh, f.old));
  await f.controller.sync();
  f.manager.getSubscription = async () => f.fresh;
  await f.controller.toggle();
  expect(f.requestPush.mock.calls.filter(([path]) => path === '/subscribe')).toHaveLength(3);
  const remaining = secondRemoved ? 'A saved entry may remain from an earlier enrollment.' : 'Alerts may still arrive';
  expect(f.controller.status()).toMatchObject({ on: true, help: expect.stringContaining(remaining) });
  expect(f.controller.status().help).not.toContain('Turn on Web Push again');
  f.requestPush.mockResolvedValueOnce(bindings(f.fresh));
  await f.controller.sync();
  expect(f.controller.status().help).toBe('');
});

it('cannot lose or reveal a previous account’s rollback notice across a second interrupted enrollment', async () => {
  const f = await interruptedEnrollments({ switchAccount: true, secondRemoved: false });
  expect(f.controller.status().help).toContain('Alerts may still arrive');
  f.controller.reset();
  f.state.id = 'synthetic';
  f.requestPush.mockResolvedValueOnce(bindings(f.fresh));
  await f.controller.sync();
  expect(f.controller.status().help).toContain('A saved entry may remain');
  expect(f.controller.status().help).not.toContain('Alerts may still arrive');
  f.controller.reset();
  f.state.id = 'other';
  f.requestPush.mockResolvedValueOnce(bindings(f.old));
  await f.controller.sync();
  expect(f.controller.status().help).toContain('Alerts may still arrive');
});

it('preserves an unconfirmed account-wide removal after a confirmed single-browser opt-out', async () => {
  const f = await readyBrowser('clear');
  const both = bindings(f.old, f.fresh);
  f.requestPush.mockResolvedValueOnce(both);
  await f.controller.sync();
  f.requestPush.mockRejectedValueOnce(Object.assign(new Error('lost'), { ticket: 'test' })).mockResolvedValueOnce(both);
  await f.controller.clearAll();
  expect(f.controller.status().help).toContain('every browser');
  f.requestPush.mockResolvedValueOnce(bindings(f.fresh));
  await f.controller.toggle();
  expect(f.controller.status()).toMatchObject({ on: false, showClear: true, help: expect.stringContaining('every browser') });
  f.requestPush.mockResolvedValueOnce(bindings());
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ showClear: false, help: '' });
  expect(f.requestPush.mock.calls.filter(([path]) => path).map(([path]) => path)).toEqual(['/subscriptions', '/unsubscribe']);
});

it.each(['clear', 'disable'])('enrolling a different endpoint preserves the earlier %s warning', async mode => {
  const f = await readyBrowser(mode);
  f.requestPush.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(bindings(f.old));
  await (mode === 'clear' ? f.controller.clearAll() : f.controller.toggle());
  const before = f.controller.status().help;
  expect(before).toContain('could not confirm removal');
  f.manager.getSubscription = async () => f.fresh;
  f.requestPush.mockResolvedValueOnce(bindings(f.old));
  await f.controller.sync();
  expect(f.controller.status().on).toBe(false);
  f.requestPush.mockResolvedValueOnce(bindings(f.old)).mockResolvedValueOnce(bindings(f.old, f.fresh));
  await f.controller.toggle();
  expect(f.controller.status()).toMatchObject({ on: true, showClear: true, help: before });
  f.requestPush.mockResolvedValueOnce(bindings(f.fresh));
  await f.controller.sync();
  expect(f.controller.status().help).toBe(mode === 'clear' ? before : '');
  f.requestPush.mockResolvedValueOnce(bindings());
  await f.controller.sync();
  expect(f.controller.status().help).toBe('');
});

it.each(['receipt', 'readback', 'poll'])('uses verified absence from %s while local browser state is unavailable', async source => {
  const f = await readyBrowser('disable');
  const remaining = bindings(f.fresh);
  const unavailable = async () => { throw new Error('browser unavailable'); };
  f.requestPush.mockImplementationOnce(async () => {
    if (source !== 'poll') f.manager.getSubscription = unavailable;
    if (source === 'readback') throw new Error('lost reply');
    return source === 'poll' ? bindings(f.old, f.fresh) : remaining;
  }).mockResolvedValue(remaining);
  await f.controller.toggle();
  if (source === 'poll') {
    f.manager.getSubscription = unavailable;
    await f.controller.sync();
  }
  expect(f.requestPush.mock.calls.filter(([path]) => path === '/unsubscribe')).toHaveLength(1);
  expect(f.controller.status()).toMatchObject({ disabled: true, unknown: true, help: expect.stringContaining('could not verify') });
  expect(f.controller.status().help).not.toContain('could not confirm removal');
});

it('preserves both individual warnings until each endpoint is absent from the account', async () => {
  const f = await readyBrowser('disable');
  f.requestPush.mockResolvedValue(bindings(f.old, f.fresh));
  await f.controller.toggle();
  f.manager.getSubscription = async () => f.fresh;
  await f.controller.sync();
  await f.controller.toggle();
  f.requestPush.mockResolvedValueOnce(bindings(f.old));
  await f.controller.sync();
  expect(f.controller.status().help).toContain('could not confirm removal');
  f.requestPush.mockResolvedValueOnce(bindings(f.fresh));
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ help: '', on: true, showClear: false });
});

it('a lost enrollment verified absent alongside another browser does not create a delivery warning', async () => {
  const f = await readyBrowser('new');
  const work = f.controller.toggle();
  await f.entered.promise;
  f.manager.getSubscription = async () => { throw new Error('browser unavailable'); };
  f.requestPush.mockResolvedValueOnce(bindings(f.old));
  f.receipt.reject(new Error('Lost reply'));
  await work;
  expect(f.controller.status().help).toContain('was not enrolled');
  expect(f.controller.status().help).not.toContain('Alerts may still arrive');
  expect(f.writes).toEqual(['/subscribe']);
});

it.each(['clear', 'disable'])('retains an affected endpoint warning after an uncommitted %s until it disappears', async mode => {
  const f = await failedRollback();
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ on: true, help: expect.stringContaining('Alerts may still arrive') });
  const original = digest(f.fresh.endpoint);
  const changed = { publicKey: key, subscriptionCount: 1, endpointHashes: [original] };
  f.requestPush.mockImplementationOnce(async () => {
    f.manager.getSubscription = async () => f.old;
    throw Object.assign(new Error('lost'), { ticket: 'synthetic' });
  }).mockResolvedValueOnce(changed);
  await (mode === 'clear' ? f.controller.clearAll() : f.controller.toggle());
  expect(f.requestPush).toHaveBeenLastCalledWith('', { settle: 'synthetic' });
  expect(f.controller.status()).toMatchObject({ on: false, showClear: true, help: expect.stringContaining('Alerts may still arrive') });
  expect(f.controller.status().help).toContain('could not confirm removal');
  f.controller.invalidateStatus();
  f.requestPush.mockResolvedValueOnce(changed);
  await f.controller.sync();
  expect(f.controller.status().help).toContain('Alerts may still arrive');
  f.state.saved = false;
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ on: false, showClear: false, help: '' });
  expect(f.requestPush.mock.calls.filter(([path]) => path)).toHaveLength(2);
});

it('clears only the affected alert warning when another browser remains', async () => {
  const f = await failedRollback();
  f.requestPush.mockResolvedValue({ publicKey: key, subscriptionCount: 1, endpointHashes: [digest(f.old.endpoint)] });
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ showClear: true, on: false, help: '', meta: '1 other browser subscribed' });
});

it.each(['clear', 'disable'])('reads back a committed %s after losing the response under the same decision', async mode => {
  const f = await readyBrowser(mode);
  const action = mode === 'clear' ? f.controller.clearAll() : f.controller.toggle();
  await f.entered.promise;
  f.receipt.reject(Object.assign(new Error('lost'), { ticket: 'synthetic' }));
  await action;
  expect(f.requestPush).toHaveBeenLastCalledWith('', { settle: 'synthetic' });
  expect(f.writes).toEqual([mode === 'clear' ? '/subscriptions' : '/unsubscribe']);
  expect(f.controller.status()).toMatchObject({ label: 'Off', on: false, help: '', disabled: false, showClear: false });
});

it('a definite refusal does not invent a delivery warning if local cleanup fails', async () => {
  const f = await readyBrowser('new');
  f.fresh.unsubscribe.mockResolvedValue(false);
  const work = f.controller.toggle();
  await f.entered.promise;
  f.state.saved = false;
  f.receipt.reject(Object.assign(new Error('refused'), { code: 'BUZZ_PUSH_LIMIT', status: 409 }));
  await work;
  expect(f.controller.status()).toMatchObject({ help: expect.stringContaining('limit reached'), showClear: false });
  expect(f.controller.status().help).not.toContain('Alerts may still arrive');
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(2);
  expect(f.writes).toEqual(['/subscribe']);
});

it('does not claim possible delivery when a lost enrollment is verified absent before rollback', async () => {
  const f = await readyBrowser('new');
  f.fresh.unsubscribe.mockResolvedValue(false);
  const work = f.controller.toggle();
  await f.entered.promise;
  f.state.saved = false;
  f.receipt.reject(Object.assign(new Error('lost'), { ticket: 'synthetic' }));
  await work;
  expect(f.controller.status()).toMatchObject({ on: false, disabled: false, showClear: false });
  expect(f.controller.status().help).not.toContain('Alerts may still arrive');
  expect(f.writes).toEqual(['/subscribe']);
});

it('repeated status checks and one revocation leave no queued work behind a stalled browser removal', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = await readyBrowser('clear');
  const waiting = new Set();
  const aborted = vi.fn();
  f.win.navigator.locks.request = (_, { signal }, work) => new Promise((resolve, reject) => {
    waiting.add(work);
    signal.addEventListener('abort', () => {
      waiting.delete(work);
      aborted();
      reject(signal.reason);
    }, { once: true });
  });
  const remove = vi.fn(async () => ({ publicKey: null, subscriptionCount: 0, endpointHashes: [] }));
  f.requestPush.mockImplementation(remove);
  for (let i = 0; i < 3; i++) {
    const read = f.controller.sync();
    expect(waiting.size).toBe(1);
    await vi.advanceTimersByTimeAsync(3001);
    await read;
    expect(waiting.size).toBe(0);
  }
  expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: false, showClear: true });
  const work = f.controller.clearAll();
  await vi.advanceTimersByTimeAsync(3001);
  await work;
  expect(f.controller.status()).toMatchObject({ showClear: false, help: '' });
  expect(waiting.size).toBe(0);
  expect(aborted).toHaveBeenCalledTimes(4);
  expect(remove.mock.calls).toEqual([['/subscriptions', { method: 'DELETE' }]]);
});

it.each(['resolve', 'reject'])('a stalled browser removal retains the lock but allows confirmed account removal: %s', async result => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = await pendingMutation('new');
  const held = Promise.withResolvers(), entered = Promise.withResolvers();
  f.fresh.unsubscribe.mockResolvedValueOnce(false).mockImplementationOnce(() => { entered.resolve(); return held.promise; });
  f.requestPush.mockRejectedValueOnce(new Error('status unavailable'));
  f.settle(); f.receipt.resolve();
  await entered.promise;
  await vi.advanceTimersByTimeAsync(10001);
  expect(f.state.locked).toBe(true);
  expect(f.controller.status()).toMatchObject({ on: false, showClear: true, clearDisabled: false,
    help: expect.stringContaining('Alerts may still arrive') });
  await f.controller.clearAll();
  expect(f.state.locked).toBe(true);
  expect(f.writes).toEqual(['/subscribe', '/subscriptions']);
  expect(f.controller.status()).toMatchObject({ on: false, showClear: false, help: '' });
  if (result === 'resolve') held.resolve(true);
  else held.reject(new Error('still unavailable'));
  await f.work;
  expect(f.controller.status()).toMatchObject({ on: false, showClear: false, help: '' });
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(2);
  expect(f.state.locked).toBe(false);
  expect(f.writes).toHaveLength(2);
});

it('preserves a successful pre-update transfer that takes the lock without using origin storage', async () => {
  const f = await failedRollback();
  const hash = digest(f.fresh.endpoint);
  const requestPush = vi.fn(async path => {
    if (path) f.state.saved = false;
    return { publicKey: key, subscriptionCount: Number(!f.state.saved), endpointHashes: f.state.saved ? [] : [hash] };
  });
  // The 44ba5600 client reuses a matching key, without a shared ownership marker.
  await f.win.navigator.locks.request('gaia.buzz.subscription', async () => {
    const meta = await requestPush('');
    const sub = await f.manager.getSubscription();
    expect(new Uint8Array(sub.options.applicationServerKey)).toEqual(base64UrlToUint8Array(meta.publicKey));
    const saved = await requestPush('/subscribe', { method: 'POST', body: { ...sub.toJSON(), reuse: true } });
    expect(saved.endpointHashes).toEqual([hash]);
  });
  expect(requestPush).toHaveBeenLastCalledWith('/subscribe', { method: 'POST', body: { ...f.fresh.toJSON(), reuse: true } });
  f.state.authorized = false;
  f.controller.reset();
  await f.controller.sync();
  f.state.authorized = true;
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ on: false, disabled: false });
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(2);
  expect(await f.manager.getSubscription()).toBe(f.fresh);
  f.once();
});

it.each([
  ['success'], ['lost receipt'], ['unknown server outcome', 503, 'BUZZ_UNAVAILABLE'],
  ['unrecognized conflict', 409, 'BUZZ_CONFLICT'], ['ambiguous account switch', 403],
  ['unverified expiry', 503, 'BUZZ_PUSH_EXPIRED'],
  ['mismatched response', 503, 'BUZZ_PUSH_LIMIT'], ['browser limit', 409, 'BUZZ_PUSH_LIMIT', true],
  ['permission refused', 403, 'BUZZ_FORBIDDEN', true], ['invalid request', 400, 'BUZZ_INVALID', true],
  ['monitoring disabled', 404, 'BUZZ_DISABLED', true]
])('settles same-endpoint adoption by another tab after %s', async (outcome, status, code, refused = false) => {
  const f = await failedRollback();
  const empty = { publicKey: key, subscriptionCount: 0, endpointHashes: [] };
  const saved = { publicKey: key, subscriptionCount: 1, endpointHashes: [digest(f.fresh.endpoint)] };
  const post = vi.fn(async path => {
    if (!path) return f.state.saved ? empty : saved;
    if (!status) f.state.saved = false;
    if (outcome === 'lost receipt') throw new Error('reply lost after transfer');
    if (status) throw Object.assign(new Error('enrollment failed'), { status, code });
    return saved;
  });
  const other = createPushController({ win: f.win, requestPush: post, account: () => 'next', authorized: () => true, repaint: vi.fn() });
  await other.sync();
  await other.toggle();
  expect(other.status().on).toBe(!status);
  expect(post.mock.calls.filter(([path]) => !path)).toHaveLength(outcome === 'success' || refused ? 2 : 3);
  expect(post.mock.calls.filter(([path]) => path)).toEqual([['/subscribe', expect.objectContaining({
    method: 'POST', body: expect.objectContaining({ endpoint: f.fresh.endpoint, reuse: true }) })]]);
  f.state.authorized = false;
  f.controller.reset();
  await new Promise(setImmediate);
  await f.controller.sync();
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(2);
  f.state.authorized = true;
  await f.controller.sync();
  expect(f.controller.status().on).toBe(Boolean(status));
  if (refused) await f.controller.clearAll();
  expect(f.writes).toEqual(refused ? ['/subscribe', '/subscriptions'] : ['/subscribe']);
  expect(f.controller.status().on).toBe(Boolean(status) && !refused);
  expect(f.manager.subscribe).toHaveBeenCalledOnce();
  expect(localStorage.length).toBe(0);
  expect(f.writes.filter(path => path === '/subscribe')).toHaveLength(1);
  expect(f.win.Notification.requestPermission).toHaveBeenCalledTimes(2);
});

it.each(['same endpoint', 'different endpoint'])('keeps the verified replacement and its delivery timestamp after key rotation: %s', async mode => {
  const f = await failedRollback();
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
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(2);
  f.once(1);
});

it.each(['reject', 'false'])('finishes one retry for %s before releasing the original lock', async failure => {
  const f = await pendingMutation('new');
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  if (failure === 'reject') f.fresh.unsubscribe.mockRejectedValueOnce(new Error('retry'));
  else f.fresh.unsubscribe.mockResolvedValueOnce(false);
  f.fresh.unsubscribe.mockImplementationOnce(() => { started.resolve(); return finish.promise; });
  f.check.resolve();
  f.receipt.resolve();
  await started.promise;
  expect(f.state.locked).toBe(true);
  finish.resolve(true);
  await f.work;
  expect(f.state.locked).toBe(false);
  f.controller.reset();
  await f.controller.sync();
  await f.controller.sync();
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(2);
  f.once();
});

it.each(['missing', 'blocked'])('allows removal and renewed opt-in after denial with %s storage', async mode => {
  const f = await failedRollback();
  if (mode === 'missing') localStorage.clear();
  else Object.defineProperty(f.win, 'localStorage', { get() { throw new Error('blocked'); } });
  f.controller.reset();
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ on: true, disabled: false, showClear: true, clearDisabled: false });
  await f.controller.clearAll();
  await f.controller.sync();
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(2);
  expect(f.writes).toEqual(['/subscribe', '/subscriptions']);
  expect(f.controller.status()).toMatchObject({ on: false, disabled: false, help: '' });
});

it.each(['key rotated', 'old read failed'])('a completed account check cannot settle enrollment with its previous status: %s', async mode => {
  const f = await failedRollback();
  let tail = Promise.resolve();
  const lock = f.win.navigator.locks.request;
  f.win.navigator.locks.request = (...args) => {
    const job = tail.then(() => lock(...args));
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
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(2);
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

for (const mode of ['disable', 'clear']) {
  it.each(['uncommitted', 'committed', 'refused'])(`${mode} receipt after an account switch: %s`, async result => {
    const f = await readyBrowser(mode);
    const work = mode === 'disable' ? f.controller.toggle() : f.controller.clearAll();
    await f.entered.promise;
    f.controller.reset();
    f.state.id = 'next';
    const failure = result === 'refused' ? { code: 'BUZZ_FORBIDDEN', status: 403 } : { ticket: 'synthetic' };
    f.receipt.reject(Object.assign(new Error('interrupted'), failure));
    await work;
    expect(f.controller.status().help).toBe('');
    f.requestPush.mockResolvedValueOnce(bindings(f.old));
    await f.controller.sync();
    expect(f.controller.status().help).toBe('');
    f.controller.reset();
    f.state.id = 'synthetic';
    f.requestPush.mockResolvedValueOnce(result === 'committed' ? bindings() : bindings(f.old));
    await f.controller.sync();
    const help = f.controller.status().help;
    expect(help.includes('could not confirm removal')).toBe(result === 'uncommitted');
    expect(help.includes('every browser')).toBe(result === 'uncommitted' && mode === 'clear');
    f.requestPush.mockResolvedValueOnce(bindings());
    await f.controller.sync();
    expect(f.controller.status().help).toBe('');
    expect(f.writes).toEqual([mode === 'clear' ? '/subscriptions' : '/unsubscribe']);
    expect(f.requestPush.mock.calls.filter(([, options]) => options?.settle)).toHaveLength(0);
  });
}

it.each([['disable', true], ['clear', true], ['disable', false], ['clear', false]])(
  'verifies an aborted %s reply after recheck without repeating the write (committed: %s)', async (mode, committed) => {
    const f = await pendingMutation(mode);
    f.state.saved = !committed;
    f.receipt.reject(new DOMException('Checking account', 'AbortError'));
    await new Promise(setImmediate);
    expect(f.state.locked).toBe(true);
    f.settle();
    await f.work;
    expect(f.controller.status()).toMatchObject({ disabled: false, on: !committed, help: committed ? '' : expect.stringContaining('still') });
    expect(f.old.unsubscribe).not.toHaveBeenCalled();
    f.once();
  });

for (const mode of ['new', 'disable', 'clear']) {
  it.each(['success', 'transient', 'timeout'])(`${mode} reconciles a held receipt: %s`, async result => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = await pendingMutation(mode);
    const hash = vi.fn(crypto.subtle.digest.bind(crypto.subtle));
    f.win.crypto = { subtle: { digest: hash } };
    f.receipt.resolve();
    await new Promise(setImmediate);
    expect(hash).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    expect(f.state.locked).toBe(true);
    expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: true });
    if (result === 'timeout') await vi.advanceTimersByTimeAsync(30001);
    if (result === 'transient') f.requestPush.mockRejectedValueOnce(new Error('unavailable'));
    f.settle();
    await f.work;
    expect(f.controller.status().disabled).toBe(result !== 'success');
    expect(f.controller.status().clearDisabled).toBe(false);
    await f.controller.sync();
    expect(f.controller.status()).toMatchObject({ disabled: false, on: mode === 'new' && result === 'success' });
    expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(Number(mode === 'new' && result !== 'success'));
    expect(f.old.unsubscribe).not.toHaveBeenCalled();
    f.once();
  });
}

it.each([true, false])('preserves only a verified transient return before receipt (revoked: %s)', async revoked => {
  const f = await pendingMutation('new');
  f.controller.reset({ revoked });
  f.settle();
  f.receipt.resolve();
  await f.work;
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(Number(revoked));
  expect(f.controller.status()).toMatchObject({ disabled: true, on: false });
  f.once();
});

it.each(['denied', 'changed account', 'rotated key', 'refused read'])('never retires again after a failed status read: %s', async outcome => {
  const f = await pendingMutation('new');
  f.requestPush.mockRejectedValueOnce(new Error('temporary'));
  f.settle();
  f.receipt.resolve();
  await f.work;
  expect(f.fresh.unsubscribe).toHaveBeenCalledOnce();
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

it('requires an explicit new gesture after unverifiable enrollment and a successful rollback', async () => {
  const f = await pendingMutation('new');
  f.requestPush.mockRejectedValueOnce(new Error('temporary'));
  f.settle();
  f.receipt.resolve();
  await f.work;
  await f.controller.toggle();
  expect(f.controller.status()).toMatchObject({ unknown: true, disabled: true, clearDisabled: false, showClear: true });
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ on: false, disabled: false, meta: '1 saved browser',
    help: expect.stringContaining('Turn on Web Push again') });
  expect(f.fresh.unsubscribe).toHaveBeenCalledOnce();
  f.once();
  await f.controller.toggle();
  expect(f.controller.status()).toMatchObject({ on: true, disabled: false, help: '' });
  expect(f.writes).toEqual(['/subscribe', '/subscribe']);
  expect(f.win.Notification.requestPermission).toHaveBeenCalledTimes(2);
  expect(f.manager.subscribe).toHaveBeenCalledTimes(2);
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
  expect(f.fresh.unsubscribe).toHaveBeenCalledOnce();
});

it.each(['lost receipt', 'completed during status', 'obsolete rejection'])('preserves a currently verified binding after %s', async mode => {
  const f = await pendingMutation('new');
  if (mode === 'lost receipt') f.receipt.reject(new Error('reply lost'));
  else {
    f.requestPush.mockImplementationOnce(() => {
      f.state.check = Promise.resolve();
      if (mode === 'obsolete rejection') throw new Error('obsolete read');
      return { publicKey: 'BAUG', endpointHashes: [] };
    });
    f.receipt.resolve();
  }
  f.settle();
  await f.work;
  expect(f.controller.status()).toMatchObject({ on: true, disabled: false });
  expect(f.fresh.unsubscribe).not.toHaveBeenCalled();
  expect(f.requestPush.mock.calls.filter(([path]) => !path)).toHaveLength(mode === 'lost receipt' ? 3 : 4);
  f.once();
});
