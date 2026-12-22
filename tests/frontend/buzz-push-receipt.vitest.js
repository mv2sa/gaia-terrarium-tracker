import { afterEach, expect, it, vi } from 'vitest';
import { requestBuzzPush } from '../../public/app/features/buzz/api.js';
import { base64UrlToUint8Array } from '../../public/app/features/buzz/push.js';
import { bindings, digest, key, pendingMutation, readyBrowser } from './buzz-push-fixture.js';

afterEach(() => { vi.useRealTimers(); localStorage.clear(); });

it.each(['new', 'disable'])('does not prepare %s without an endpoint digest', async mode => {
  const f = await readyBrowser(mode);
  f.requestPush.mockClear();
  f.win.crypto = {};
  f.receipt.resolve();
  await f.controller.toggle();
  expect(f.requestPush).not.toHaveBeenCalled();
  expect(f.win.Notification.requestPermission).not.toHaveBeenCalled();
  expect(f.controller.status().help).toContain('cannot verify');
});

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
  it(`${mode} settles after the owner returns during an unlocked removal and ignores the earlier GET`, async () => {
    const f = await readyBrowser(mode);
    const locks = f.win.navigator.locks;
    const request = locks.request;
    locks.request = async () => { throw new Error('unavailable'); };
    f.requestPush.mockImplementationOnce(async () => { f.entered.resolve(); return f.receipt.promise; });
    const work = mode === 'clear' ? f.controller.clearAll() : f.controller.toggle();
    await f.entered.promise;
    f.controller.reset();
    f.state.id = 'next';
    f.controller.reset();
    f.state.id = 'synthetic';
    let last = Promise.resolve();
    locks.request = (...args) => {
      last = last.then(() => request(...args));
      return last;
    };
    const stale = Promise.withResolvers();
    f.requestPush.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(bindings(f.old));
    const first = f.controller.sync();
    await new Promise(setImmediate);
    f.receipt.reject(Object.assign(new Error('lost'), { ticket: 'original' }));
    await work;
    expect(f.state.locked).toBe(true);
    stale.resolve(bindings());
    await first;
    await last;
    expect(f.controller.status().on).toBe(true);
    expect(f.controller.status().help).toContain('could not confirm removal');
    expect(f.requestPush).toHaveBeenLastCalledWith('', { settle: 'original' });
    expect(f.requestPush.mock.calls.filter(([path]) => path)).toHaveLength(1);
  });

  it.each(['pending', 'offline', 'verified'])(`${mode} settles once on verified return under the lock: %s`, async result => {
    const f = await readyBrowser(mode);
    const action = mode === 'clear' ? f.controller.clearAll() : f.controller.toggle();
    await f.entered.promise;
    f.controller.reset();
    f.state.id = 'next';
    f.receipt.reject(Object.assign(new Error('lost'), { ticket: 'original' }));
    await action;
    const requests = [];
    const read = Promise.withResolvers();
    f.requestPush.mockImplementation(async (path, options) => {
      requests.push([f.state.id, f.state.locked, path, options]);
      if (options?.settle) return read.promise;
      return f.state.id === 'next' ? bindings() : bindings(f.old);
    });
    await f.controller.sync();
    expect(f.controller.status()).toMatchObject({ help: '', on: false, showClear: false });
    f.controller.reset();
    f.state.id = 'synthetic';
    f.state.authorized = false;
    await f.controller.sync();
    expect(requests).toEqual([['next', true, '', undefined]]);
    f.state.authorized = true;
    const first = f.controller.sync();
    expect(f.controller.sync()).toBe(first);
    expect(requests.at(-1)).toEqual(['synthetic', true, '', { settle: 'original' }]);
    if (result === 'verified') read.resolve(bindings(f.old));
    else read.reject(Object.assign(new Error(result), result === 'pending' ? { code: 'BUZZ_PUSH_PENDING', status: 409 } : {}));
    await first;
    expect(f.controller.status()).toMatchObject({ on: result === 'verified', disabled: result !== 'verified',
      clearDisabled: result === 'pending', showClear: true, help: expect.stringContaining('could not confirm removal') });
    await f.controller.sync();
    await f.controller.sync();
    expect(requests.slice(2)).toEqual(Array(2).fill(['synthetic', true, '', undefined]));
    expect(f.controller.status()).toMatchObject({ on: true, help: expect.stringContaining('could not confirm removal') });
    expect(f.win.Notification.requestPermission).not.toHaveBeenCalled();
    expect(f.old.unsubscribe).not.toHaveBeenCalled();
    expect(f.writes).toEqual([mode === 'clear' ? '/subscriptions' : '/unsubscribe']);
  });

  it(`${mode} discards a settlement read interrupted by another account change`, async () => {
    const f = await readyBrowser(mode);
    const action = mode === 'clear' ? f.controller.clearAll() : f.controller.toggle();
    await f.entered.promise;
    f.controller.reset();
    f.state.id = 'next';
    f.receipt.reject(Object.assign(new Error('lost'), { ticket: 'original' }));
    await action;
    f.controller.reset();
    f.state.id = 'synthetic';
    const reply = Promise.withResolvers();
    f.requestPush.mockReturnValueOnce(reply.promise);
    const reading = f.controller.sync();
    expect(f.requestPush).toHaveBeenLastCalledWith('', { settle: 'original' });
    f.controller.reset();
    f.state.id = 'next';
    reply.resolve(bindings());
    await reading;
    expect(f.controller.status()).toMatchObject({ unknown: true, on: false, help: '' });
    f.requestPush.mockResolvedValueOnce(bindings());
    await f.controller.sync();
    expect(f.requestPush).toHaveBeenLastCalledWith('');
    f.controller.reset();
    f.state.id = 'synthetic';
    f.requestPush.mockResolvedValueOnce(bindings(f.old));
    await f.controller.sync();
    expect(f.controller.status()).toMatchObject({ on: true, help: expect.stringContaining('could not confirm removal') });
    expect(f.writes).toHaveLength(1);
  });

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
    expect(f.requestPush.mock.calls.filter(([, options]) => options?.settle)).toHaveLength(0);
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
    expect(f.requestPush.mock.calls.filter(([, options]) => options?.settle))
      .toEqual(result === 'refused' ? [] : [['', { settle: 'synthetic' }]]);
    expect(f.old.unsubscribe).not.toHaveBeenCalled();
  });
}

it.each([
  ['older first', true], ['newer first', true], ['older first', false], ['newer first', false]
])('retains only the latest dispatched removal ticket (%s, second sent: %s)', async (order, sent) => {
  const f = await readyBrowser('disable');
  const locks = f.win.navigator.locks;
  const request = locks.request;
  locks.request = async () => { throw new Error('unavailable'); };
  const older = Promise.withResolvers(), newer = Promise.withResolvers();
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  f.requestPush.mockImplementationOnce(() => { first.resolve(); return older.promise; })
    .mockImplementationOnce(() => { second.resolve(); return newer.promise; });
  const disable = f.controller.toggle();
  await first.promise;
  f.controller.reset();
  const clear = f.controller.clearAll();
  await second.promise;
  f.controller.reset();
  f.state.id = 'next';
  const interrupt = async () => {
    older.reject(Object.assign(new Error('lost'), { ticket: 'older' }));
    await disable;
  };
  const finish = async () => {
    newer.reject(Object.assign(new Error('lost'), sent ? { ticket: 'newer' } : { code: 'BUZZ_PUSH_NOT_SENT' }));
    await clear;
  };
  if (order === 'older first') { await interrupt(); await finish(); }
  else { await finish(); await interrupt(); }
  expect(f.controller.status().help).toBe('');
  locks.request = request;
  f.controller.reset();
  f.state.id = 'synthetic';
  f.requestPush.mockResolvedValueOnce(bindings(f.old));
  await f.controller.sync();
  expect(f.requestPush).toHaveBeenLastCalledWith('', { settle: sent ? 'newer' : 'older' });
  expect(f.controller.status().help).toContain(sent ? 'every browser' : 'a browser');
  expect(f.requestPush.mock.calls.filter(([path]) => path).map(([path]) => path)).toEqual(['/unsubscribe', '/subscriptions']);
});

it.each([401, 403, 404])('does not restore an earlier ticket after denied preparation: %i', async status => {
  const f = await readyBrowser('clear');
  f.requestPush.mockRejectedValueOnce(Object.assign(new Error('lost'), { ticket: 'earlier' }))
    .mockRejectedValueOnce(new Error('settlement unavailable'));
  await f.controller.clearAll();
  const fetch = vi.fn(async () => ({ ok: false, status, json: async () => status === 404 ? { code: 'BUZZ_DISABLED' } : {} }));
  const model = { account: f.state.id, win: f.win, ctx: { deps: { fetch } }, canWrite: () => true, lifetime: new AbortController() };
  f.requestPush.mockImplementationOnce((...args) => requestBuzzPush(model, ...args));
  await f.controller.clearAll();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/buzz/push/intent']);
  expect(f.controller.status().clearDisabled).toBe(true);
  f.requestPush.mockClear().mockResolvedValueOnce(bindings(f.old));
  await f.controller.sync();
  expect(f.requestPush.mock.calls).toEqual([['']]);
  expect(f.controller.status().help).toContain('every browser');
});

it('clears a reused enrollment warning after the original account verifies its committed endpoint', async () => {
  const f = await pendingMutation('reused');
  f.controller.reset();
  f.settle();
  f.receipt.reject(Object.assign(new Error('lost'), { ticket: 'adoption' }));
  await f.work;
  expect(f.controller.status().help).toContain('confirm enrollment');
  await f.controller.sync();
  expect(f.requestPush).toHaveBeenLastCalledWith('', { settle: 'adoption' });
  expect(f.controller.status()).toMatchObject({ on: true, help: '' });
  expect(f.old.unsubscribe).not.toHaveBeenCalled();
  f.once();
});

it.each(['new', 'replacement', 'reused'])('checks the withheld %s ticket only for the returning account', async mode => {
  const f = await pendingMutation(mode);
  f.controller.reset();
  f.state.id = 'other';
  f.settle();
  f.receipt.reject(Object.assign(new Error('lost'), { ticket: 'original' }));
  await f.work;
  expect(f.controller.status().help).toBe('');
  f.state.id = 'synthetic';
  f.controller.reset();
  f.requestPush.mockResolvedValueOnce(bindings());
  await f.controller.sync();
  expect(f.requestPush).toHaveBeenLastCalledWith('', { settle: 'original' });
  expect(f.controller.status()).toMatchObject({ on: false, help: '' });
  expect(f.old.unsubscribe).toHaveBeenCalledTimes(Number(mode === 'replacement'));
  expect(f.fresh.unsubscribe).toHaveBeenCalledTimes(Number(mode !== 'reused'));
  f.once();
});

it.each([401, 403, 404])('retires the earlier ticket when an ordinary status poll is denied (%i)', async status => {
  const f = await readyBrowser('clear');
  const work = f.controller.clearAll();
  await f.entered.promise;
  f.requestPush.mockClear().mockRejectedValueOnce(new Error('temporary'))
    .mockRejectedValueOnce(Object.assign(new Error('denied'), { status, code: status === 404 ? 'BUZZ_DISABLED' : undefined }))
    .mockResolvedValueOnce(bindings(f.old));
  f.receipt.reject(Object.assign(new Error('lost'), { ticket: 'uncertain' }));
  await work;
  await f.controller.sync();
  expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: true, help: expect.stringContaining('every browser') });
  f.state.check = Promise.resolve();
  f.controller.invalidateStatus();
  await f.controller.sync();
  expect(f.requestPush.mock.calls).toEqual([['', { settle: 'uncertain' }], [''], ['']]);
  expect(f.controller.status()).toMatchObject({ on: true, help: expect.stringContaining('every browser') });
  expect(f.writes).toEqual(['/subscriptions']);
});

for (const stage of ['settlement', 'strict readback']) {
  it.each([401, 403, 404])(`requires an ordinary read after ${stage} denial (%i)`, async status => {
    const f = await readyBrowser('disable');
    const work = f.controller.toggle();
    await f.entered.promise;
    const denied = { ok: false, status, json: async () => status === 404 ? { code: 'BUZZ_DISABLED' } : {} };
    const fetch = vi.fn(async () => denied);
    if (stage === 'strict readback') fetch.mockResolvedValueOnce({ ok: true,
      json: async () => ({ accountId: f.state.id, settled: true }) });
    const model = { account: f.state.id, win: f.win, ctx: { deps: { fetch } }, canWrite: () => true, lifetime: new AbortController() };
    f.requestPush.mockImplementationOnce((...args) => requestBuzzPush(model, ...args));
    if (stage === 'strict readback') f.controller.reset();
    f.receipt.reject(Object.assign(new Error('lost'), { ticket: 'denied' }));
    await work;
    if (stage === 'strict readback') await f.controller.sync();
    expect(fetch.mock.calls[0][1].headers['X-Gaia-Buzz-Ticket']).toBe('denied');
    expect(fetch.mock.calls.at(-1)[1].headers['X-Gaia-Buzz-Delivery']).toBe(stage === 'strict readback' ? '0' : undefined);
    expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: true });
    f.state.check = Promise.resolve();
    f.controller.invalidateStatus();
    f.requestPush.mockClear().mockResolvedValueOnce(bindings(f.old));
    await f.controller.sync();
    expect(f.requestPush.mock.calls).toEqual([['']]);
    expect(f.controller.status()).toMatchObject({ on: true, help: expect.stringContaining('could not confirm removal') });
    expect(f.writes).toEqual(['/unsubscribe']);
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
  it.each(['BUZZ_PUSH_PENDING', 'BUZZ_PUSH_READ_ONLY'])(`${mode} blocks changes on a strict %s without display data`, async code => {
    const f = await readyBrowser(mode);
    f.requestPush.mockResolvedValueOnce({ ...bindings(...(mode === 'new' ? [] : [f.old])), writeRevision: 'earlier' });
    await f.controller.sync();
    expect(f.controller.revision()).toBe('earlier');
    const work = mode === 'clear' ? f.controller.clearAll() : f.controller.toggle();
    await f.entered.promise;
    f.requestPush.mockRejectedValueOnce(Object.assign(new Error('restricted'), { code }));
    f.receipt.reject(Object.assign(new Error('lost'), { ticket: 'interrupted' }));
    await work;
    expect(f.requestPush).toHaveBeenLastCalledWith('', { settle: 'interrupted' });
    expect(f.controller.status()).toMatchObject({ disabled: true, clearDisabled: true, showClear: true });
    expect(f.controller.revision()).toBeUndefined();
    f.requestPush.mockClear();
    await f.controller.clearAll();
    await f.controller.toggle();
    expect(f.requestPush).not.toHaveBeenCalled();
    expect(f.writes).toHaveLength(1);
  });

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
  await f.controller.toggle();
  expect(f.requestPush.mock.calls.filter(([path]) => path === '/subscriptions')).toEqual([['/subscriptions', { method: 'DELETE' }]]);
  expect(f.requestPush.mock.calls.filter(([path]) => path === '/subscribe')).toHaveLength(1);
  expect(f.controller.status()).toMatchObject({ on: false, disabled: true, showClear: false, help: expect.stringContaining('signing key') });
  expect(f.win.Notification.requestPermission).toHaveBeenCalledOnce();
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
