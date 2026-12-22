import { afterEach, expect, it, vi } from 'vitest';
import { requestBuzzPush } from '../../public/app/features/buzz/api.js';
import { base64UrlToUint8Array, createPushController } from '../../public/app/features/buzz/push.js';
import { bindings, digest, key, pendingMutation, readyBrowser } from './buzz-push-fixture.js';

afterEach(() => { vi.useRealTimers(); localStorage.clear(); });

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

it.each(['BUZZ_PUSH_PENDING', 'BUZZ_PUSH_READ_ONLY'])('keeps both warnings and locks changes for delivery evidence: %s', async code => {
  const f = await failedRollback();
  await f.controller.sync();
  f.requestPush.mockRejectedValueOnce(Object.assign(new Error('lost'), { ticket: 'original' }))
    .mockRejectedValueOnce(new Error('settlement unavailable'));
  await f.controller.clearAll();
  expect(f.requestPush).toHaveBeenLastCalledWith('', { settle: 'original' });
  f.requestPush.mockClear();
  const evidence = delivery => Object.assign(new Error('restricted'), { delivery, code });
  const created = { [digest(f.fresh.endpoint)]: 10 };
  f.requestPush.mockRejectedValueOnce(evidence({ ...bindings(f.fresh), endpointCreatedAt: created }));
  expect(await f.controller.workerOwnsDelivery(11)).toBe(true);
  expect(f.controller.status()).toMatchObject({ on: code === 'BUZZ_PUSH_READ_ONLY', disabled: true, clearDisabled: true });
  f.requestPush.mockRejectedValueOnce(evidence(bindings()));
  expect(await f.controller.workerOwnsDelivery(11)).toBe(false);
  expect(f.controller.status().help).toContain('Alerts may still arrive');
  expect(f.controller.status().help).toContain('every browser');
  await f.controller.toggle();
  await f.controller.clearAll();
  expect(f.requestPush.mock.calls).toEqual([[''], ['']]);
  expect(f.controller.revision()).toBeUndefined();
  f.requestPush.mockRejectedValueOnce(Object.assign(new Error('refresh failed'), { writeRevision: 'fresh' }));
  await f.controller.sync();
  expect(f.controller.revision()).toBe('fresh');
  expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: false, showClear: true });
  expect(f.controller.status().help).toContain('Alerts may still arrive');
  expect(f.controller.status().help).toContain('every browser');
  await f.controller.toggle();
  expect(f.requestPush.mock.calls).toEqual([[''], [''], ['']]);
  f.requestPush.mockResolvedValueOnce(bindings());
  await f.controller.clearAll();
  expect(f.requestPush).toHaveBeenLastCalledWith('/subscriptions', { method: 'DELETE' });
  expect(f.controller.status()).toMatchObject({ help: '', on: false, disabled: false, showClear: false });
});

it.each(['changed key', 'changed endpoint', 'failed lookup', 'denied permission'])(
  'never grants delivery ownership on restricted status with %s', async reason => {
    const f = await readyBrowser('disable');
    const delivery = { ...bindings(f.old), endpointCreatedAt: { [digest(f.old.endpoint)]: 1 } };
    if (reason === 'changed key') delivery.publicKey = 'BAUG';
    if (reason === 'changed endpoint') f.manager.getSubscription = async () => f.fresh;
    if (reason === 'failed lookup') f.manager.getSubscription = async () => { throw new Error('unavailable'); };
    if (reason === 'denied permission') f.win.Notification.permission = 'denied';
    f.requestPush.mockClear().mockRejectedValue(Object.assign(new Error('legacy'), { code: 'BUZZ_PUSH_READ_ONLY', delivery }));
    expect(await f.controller.workerOwnsDelivery(2)).toBe(false);
    expect(f.controller.status()).toMatchObject({ on: false, disabled: true, clearDisabled: true });
    await f.controller.clearAll();
    expect(f.requestPush.mock.calls).toEqual([['']]);
  });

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
  const remaining = { ...bindings(f.fresh), writeRevision: 'after-removal' };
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
  expect(f.controller.revision()).toBe('after-removal');
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ accountId: f.state.id, ...bindings(), maxPerUser: 8 }) }))
    .mockResolvedValueOnce({ ok: true, json: async () => ({ accountId: f.state.id, ticket: 'remove-all' }) });
  const model = { account: f.state.id, win: f.win, ctx: { deps: { fetch } }, canWrite: () => true,
    lifetime: new AbortController(), choices: { all: { revision: f.controller.revision() } } };
  f.requestPush.mockImplementationOnce((...args) => requestBuzzPush(model, ...args));
  await f.controller.clearAll();
  expect(fetch.mock.calls[0][1].headers['X-Gaia-Buzz-Revision']).toBe('after-removal');
  expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(['POST', 'DELETE']);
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

it('bounds a stalled lock once per poll and discards a late result after account reset', async () => {
  vi.useFakeTimers();
  const f = await readyBrowser('disable');
  const wait = Promise.withResolvers();
  const locks = f.win.navigator.locks;
  const original = locks.request;
  locks.request = vi.fn((_key, options, work = options) => wait.promise.then(work));
  const poll = {}, at = Date.now();
  const first = f.controller.sync();
  const ownership = f.controller.workerOwnsDelivery(at, poll);
  await vi.advanceTimersByTimeAsync(3000);
  expect(await ownership).toBe(false);
  expect(await f.controller.workerOwnsDelivery(at + 1, poll)).toBe(false);
  expect(locks.request).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  f.controller.reset();
  f.state.id = 'next';
  locks.request = original;
  f.requestPush.mockResolvedValueOnce(bindings());
  await f.controller.sync();
  expect(f.controller.status().label).toBe('Off');
  f.requestPush.mockClear();
  wait.resolve();
  await first;
  expect(f.requestPush).not.toHaveBeenCalled();
  expect(f.controller.status().label).toBe('Off');
});

it('repeated status checks and a timed-out revocation leave no queued work or writes before a fresh confirmation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = await readyBrowser('clear');
  const available = f.win.navigator.locks.request;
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
  const [late] = waiting;
  expect(remove).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3001);
  await work;
  expect(waiting.size).toBe(0);
  expect(aborted).toHaveBeenCalledTimes(4);
  expect(late).toThrow('lock unavailable');
  expect(vi.getTimerCount()).toBe(0);
  expect(remove).not.toHaveBeenCalled();
  expect(f.controller.status()).toMatchObject({ showClear: true, clearDisabled: false,
    help: expect.stringContaining('could not remove') });
  f.win.navigator.locks.request = available;
  await f.controller.clearAll();
  expect(f.controller.status()).toMatchObject({ showClear: false, disabled: true,
    help: 'Gaia cannot enable Web Push until the signing key is available.' });
  expect(remove.mock.calls).toEqual([['/subscriptions', { method: 'DELETE' }]]);
});

it('admits confirmed removal during a second stalled cleanup in one replacement gesture', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = await readyBrowser('replacement');
  const retiring = Promise.withResolvers(), retired = Promise.withResolvers();
  const rollingBack = Promise.withResolvers(), finished = Promise.withResolvers();
  f.old.unsubscribe.mockImplementationOnce(() => { retiring.resolve(); return retired.promise; });
  f.fresh.unsubscribe.mockImplementationOnce(() => { rollingBack.resolve(); return finished.promise; });
  const work = f.controller.toggle();
  await retiring.promise;
  f.controller.invalidateStatus();
  f.requestPush.mockResolvedValueOnce({ ...bindings(), writeRevision: 'retire' });
  await vi.advanceTimersByTimeAsync(10001);
  expect(f.controller.revision()).toBe('retire');
  retired.resolve(true);
  await f.entered.promise;
  f.requestPush.mockRejectedValueOnce(new Error('status unavailable'));
  f.receipt.reject(Object.assign(new Error('lost'), { ticket: 'replacement' }));
  await rollingBack.promise;
  f.requestPush.mockResolvedValueOnce({ ...bindings(f.fresh), writeRevision: 'rollback' });
  await vi.advanceTimersByTimeAsync(10001);
  expect(f.controller.revision()).toBe('rollback');
  expect(f.controller.status()).toMatchObject({ showClear: true, clearDisabled: false });
  f.requestPush.mockResolvedValueOnce(bindings());
  await f.controller.clearAll();
  expect(f.requestPush).toHaveBeenLastCalledWith('/subscriptions', { method: 'DELETE' });
  expect(f.state.locked).toBe(true);
  finished.resolve(false);
  await work;
  expect(f.controller.status()).toMatchObject({ on: false, showClear: false, help: '' });
  expect(f.old.unsubscribe).toHaveBeenCalledOnce();
  expect(f.fresh.unsubscribe).toHaveBeenCalledOnce();
  expect(f.win.Notification.requestPermission).toHaveBeenCalledOnce();
  expect(f.state.locked).toBe(false);
});

async function stalledRollback() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = await pendingMutation('new');
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  f.fresh.unsubscribe.mockImplementationOnce(() => { started.resolve(); return held.promise; });
  f.requestPush.mockRejectedValueOnce(new Error('unavailable'));
  f.settle();
  f.receipt.resolve();
  await started.promise;
  f.requestPush.mockResolvedValueOnce({ ...bindings(f.fresh), writeRevision: 'cleanup' });
  await vi.advanceTimersByTimeAsync(10001);
  expect(f.controller.status().clearDisabled).toBe(false);
  expect(f.state.locked).toBe(true);
  return { ...f, held };
}

for (const interruption of ['suspend', 'account switch', 'early return']) {
  it.each([true, false])(`checks a stalled removal after ${interruption} under the original lock (saved: %s)`, async saved => {
    const f = await stalledRollback();
    const removal = Promise.withResolvers(), read = Promise.withResolvers();
    const lookup = vi.spyOn(f.manager, 'getSubscription');
    const lock = vi.spyOn(f.win.navigator.locks, 'request');
    f.requestPush.mockClear().mockReturnValueOnce(removal.promise).mockReturnValueOnce(read.promise);
    const clearing = f.controller.clearAll();
    f.controller.reset({ revoked: interruption !== 'suspend' });
    if (interruption === 'account switch') f.state.id = 'other';
    const early = interruption === 'early return' && f.controller.sync();
    removal.reject(Object.assign(new Error('lost'), { ticket: 'confirmed' }));
    await clearing;
    expect(f.controller.status().help.includes('every browser')).toBe(interruption !== 'account switch');
    if (interruption === 'account switch') {
      f.controller.reset();
      f.state.id = 'synthetic';
    }
    const reading = early || f.controller.sync();
    await new Promise(setImmediate);
    expect(f.requestPush.mock.calls).toEqual([['/subscriptions', { method: 'DELETE' }], ['', { settle: 'confirmed' }]]);
    const data = saved ? bindings() : bindings(f.fresh);
    read.resolve({ ...data, writeRevision: 'returned' });
    await reading;
    expect(lock).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(f.state.locked).toBe(true);
    expect(f.controller.status()).toMatchObject({ disabled: true, showClear: !saved, clearDisabled: saved,
      help: expect.stringContaining(saved ? 'Saved browsers removed' : 'could not confirm removal of every browser') });
    f.held.resolve(false);
    await f.work;
    expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(saved ? 1 : 2);
    expect(f.controller.status().help.includes('every browser')).toBe(!saved);
    expect(f.state.locked).toBe(false);
  });
}

it('keeps the cleanup lock until a returning account finishes its strict read', async () => {
  const f = await stalledRollback();
  const removal = Promise.withResolvers(), read = Promise.withResolvers();
  f.requestPush.mockReturnValueOnce(removal.promise).mockReturnValueOnce(read.promise);
  const clearing = f.controller.clearAll();
  f.controller.reset();
  f.state.authorized = false;
  removal.reject(Object.assign(new Error('lost'), { ticket: 'pending' }));
  await clearing;
  f.state.authorized = true;
  const returning = f.controller.sync();
  await new Promise(setImmediate);
  expect(f.requestPush).toHaveBeenLastCalledWith('', { settle: 'pending' });
  f.held.resolve(true);
  await new Promise(setImmediate);
  expect(f.state.locked).toBe(true);
  read.resolve({ ...bindings(), writeRevision: 'new' });
  await Promise.all([returning, f.work]);
  expect(f.state.locked).toBe(false);
  expect(f.controller.status()).toMatchObject({ help: '', on: false, showClear: false });
});

it.each(['empty', 'different endpoint'])('drops stale browser ownership after a cleanup read shows %s', async result => {
  const f = await stalledRollback();
  f.requestPush.mockRejectedValueOnce(Object.assign(new Error('lost'), { ticket: 'pending' }))
    .mockResolvedValueOnce({ ...bindings(f.fresh), writeRevision: 'unchanged' });
  await f.controller.clearAll();
  expect(f.requestPush).toHaveBeenLastCalledWith('', { settle: 'pending' });
  const lookup = vi.spyOn(f.manager, 'getSubscription');
  const data = result === 'empty' ? bindings() : bindings(f.old);
  f.requestPush.mockResolvedValueOnce({ ...data, writeRevision: 'updated' });
  await f.controller.sync();
  expect(lookup).not.toHaveBeenCalled();
  expect(f.controller.revision()).toBe('updated');
  f.held.resolve(true);
  await f.work;
  expect(f.controller.status()).toMatchObject({ on: false, showClear: result !== 'empty', disabled: false,
    help: result === 'empty' ? '' : expect.stringContaining('every browser') });
  expect(f.fresh.unsubscribe).toHaveBeenCalledOnce();
});

it('updates the switch after a withheld removal and a successful local retry', async () => {
  const f = await stalledRollback();
  f.requestPush.mockRejectedValueOnce(Object.assign(new Error('lost'), { ticket: 'pending' }))
    .mockResolvedValueOnce({ ...bindings(f.fresh), writeRevision: 'unchanged' });
  await f.controller.clearAll();
  expect(f.requestPush).toHaveBeenLastCalledWith('', { settle: 'pending' });
  f.held.resolve(false);
  await f.work;
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(2);
  expect(f.controller.status()).toMatchObject({ on: false, meta: '1 saved browser', showClear: true });
  expect(f.controller.status().help).toContain('stopped the unverified subscription');
  expect(f.controller.status().help).toContain('every browser');
});

it.each(['false', 'rejected', 'replacement'])('finishes local rollback after failed account removal: %s', async result => {
  const f = await stalledRollback();
  f.requestPush.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'BUZZ_PUSH_NOT_SENT' }));
  await f.controller.clearAll();
  if (result === 'replacement') f.manager.getSubscription = async () => f.old;
  if (result === 'rejected') f.held.reject(new Error('failed'));
  else f.held.resolve(false);
  await f.work;
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(result === 'replacement' ? 1 : 2);
  expect(f.old.unsubscribe).not.toHaveBeenCalled();
  expect(f.state.locked).toBe(false);
  expect(f.controller.status().help).toContain(result === 'replacement' ? 'Alerts may still arrive' : 'stopped the unverified subscription');
  expect(f.requestPush.mock.calls.filter(([path]) => path === '/subscriptions')).toHaveLength(1);
  f.once();
});

it.each(['resolve', 'reject'])('a stalled browser removal retains the lock but allows confirmed account removal: %s', async result => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = await pendingMutation('new');
  const held = Promise.withResolvers(), entered = Promise.withResolvers();
  f.fresh.unsubscribe.mockResolvedValueOnce(false).mockImplementationOnce(() => { entered.resolve(); return held.promise; });
  f.requestPush.mockRejectedValueOnce(new Error('status unavailable'));
  f.settle(); f.receipt.resolve();
  await entered.promise;
  f.requestPush.mockResolvedValueOnce({ ...bindings(f.fresh), writeRevision: 'cleanup' });
  await vi.advanceTimersByTimeAsync(10001);
  expect(f.state.locked).toBe(true);
  expect(f.controller.status()).toMatchObject({ on: false, showClear: true, clearDisabled: false,
    help: expect.stringContaining('Alerts may still arrive') });
  await f.controller.clearAll();
  expect(f.state.locked).toBe(true);
  expect(f.writes).toEqual(['/subscribe', '/subscriptions']);
  expect(f.controller.status()).toMatchObject({ on: false, showClear: false, disabled: true, clearDisabled: true,
    help: expect.stringContaining('Saved browsers removed') });
  await f.controller.clearAll();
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
