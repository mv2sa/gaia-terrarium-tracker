import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserAlerts, notificationReceipt } from '../../public/app/features/buzz/notifications.js';

const accountId = 'synthetic-account';
const opening = { id: 'new-episode', rule: 'source', openedAt: 20, reviewAt: null, alertEligible: true };
const empty = { accountId, epoch: 'epoch-one', monitoring: true, checkedAt: 10, episodes: [], mutes: [] };
const active = { ...empty, checkedAt: 20, episodes: [opening] };
const defer = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function browser(workerOwnsDelivery) {
  let lock = Promise.resolve();
  const showNotification = vi.fn(async () => {});
  const registration = { active: {}, showNotification };
  const register = vi.fn(async () => registration);
  const win = { isSecureContext: true, Notification: { permission: 'granted', requestPermission: vi.fn(async () => win.Notification.permission) },
    localStorage, crypto, setTimeout, clearTimeout,
    navigator: { serviceWorker: { register }, locks: { request: vi.fn((name, work) => { lock = lock.then(work, work); return lock; }) } } };
  const fresh = vi.fn(async () => active);
  const make = () => {
    const scope = { account: accountId, access: true };
    const alerts = createBrowserAlerts({ win, fresh, workerOwnsDelivery, account: () => scope.account, admission: () => scope.admission,
      authorized: id => scope.access && id === scope.account, repaint: vi.fn() });
    return { alerts, scope };
  };
  return { ...make(), make, win, fresh, register, registration, showNotification };
}

afterEach(() => { localStorage.clear(); vi.useRealTimers(); });

describe('browser notification consent and display', () => {
  it.each(['stalled', 'repeated', 'authorized', 'revoked'])('MS-55 admission: %s recheck during final grant verification', async result => {
    vi.useFakeTimers();
    const f = browser(), check = defer();
    f.fresh.mockResolvedValueOnce(active).mockImplementationOnce(async () => {
      f.scope.access = false;
      f.scope.admission = check.promise;
      return active;
    });
    if (result === 'repeated') f.fresh.mockImplementationOnce(async () => {
      f.scope.admission = Promise.resolve();
      return active;
    });
    const enabling = f.alerts.toggle();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.fresh).toHaveBeenCalledTimes(2);
    expect(localStorage.length).toBe(0);
    if (result === 'stalled') await vi.advanceTimersByTimeAsync(30001);
    f.scope.access = result !== 'revoked';
    check.resolve();
    await enabling;
    expect(f.fresh).toHaveBeenCalledTimes(['authorized', 'repeated'].includes(result) ? 3 : 2);
    expect(f.alerts.status().on).toBe(result === 'authorized');
    expect(f.win.Notification.requestPermission).toHaveBeenCalledOnce();
    expect(f.register).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0); // jsdom dispatches storage events asynchronously.
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['cancel', 'revoke', 'tab'])('rechecks consent after worker ownership lookup: %s', async mode => {
    const f = browser(async () => {
      if (mode === 'cancel') f.alerts.cancelDelivery();
      if (mode === 'revoke') f.win.Notification.permission = 'denied';
      return false;
    });
    await f.alerts.toggle();
    await f.alerts.observe(empty);
    await f.alerts.observe(active);
    expect(f.showNotification).toHaveBeenCalledTimes(mode === 'tab' ? 1 : 0);
    expect(notificationReceipt(f.win, accountId, opening.id)).toBe(mode === 'tab');
  });

  it.each(['missing', 'redundant', 'timeout'])('cleans up a %s worker without granting consent', async kind => {
    vi.useFakeTimers();
    const f = browser();
    const worker = Object.assign(new EventTarget(), { state: 'installed' });
    const remove = vi.spyOn(worker, 'removeEventListener');
    f.registration.active = null;
    if (kind !== 'missing') f.registration.waiting = worker;
    const enabling = f.alerts.toggle();
    await vi.advanceTimersByTimeAsync(0);
    if (kind === 'redundant') {
      worker.state = 'redundant';
      worker.dispatchEvent(new Event('statechange'));
    }
    if (kind === 'timeout') await vi.advanceTimersByTimeAsync(8000);
    await enabling;
    if (kind === 'missing') expect(remove).not.toHaveBeenCalled();
    else expect(remove).toHaveBeenCalledWith('statechange', expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
    expect(f.alerts.status()).toMatchObject({ on: false, disabled: false, help: expect.stringContaining('could not enable') });
    expect(localStorage.length).toBe(0);
    f.registration.active = {};
    await f.alerts.toggle();
    expect(f.alerts.status().on).toBe(true);
  });

  it('requires matching account verification after activation and ignores obsolete registration failures', async () => {
    const f = browser();
    f.fresh.mockResolvedValueOnce(active).mockResolvedValueOnce({ ...active, accountId: 'other' });
    await f.alerts.toggle();
    expect(f.register).toHaveBeenCalledOnce();
    expect(localStorage.length).toBe(0);
    f.register.mockImplementationOnce(async () => { f.alerts.reset(); throw new Error('late'); });
    await f.alerts.toggle();
    expect(f.alerts.status()).toMatchObject({ on: false, help: '' });
  });

  it.each(['resolve', 'reject'])('discards worker %s after delivery is cancelled', async outcome => {
    const f = browser();
    await f.alerts.toggle();
    await f.alerts.observe(empty);
    f.fresh.mockClear();
    f.register.mockImplementationOnce(async () => {
      f.alerts.reset();
      if (outcome === 'reject') throw new Error('late');
      return f.registration;
    });
    await f.alerts.observe(active);
    expect(f.fresh).not.toHaveBeenCalled();
    expect(f.showNotification).not.toHaveBeenCalled();
    expect(notificationReceipt(f.win, accountId, opening.id)).toBe(false);
    expect(f.alerts.status().help).toBe('');
  });

  it('ignores stale observations and older same-epoch snapshots', async () => {
    const f = browser();
    await f.alerts.toggle();
    const stale = f.alerts.observation();
    f.alerts.reset();
    await f.alerts.observe(empty);
    await f.alerts.observe(active, stale);
    await f.alerts.observe({ ...empty, checkedAt: 5 });
    await f.alerts.observe({ ...empty, checkedAt: 15, episodes: [{ ...opening, openedAt: 8 }] });
    expect(f.showNotification).not.toHaveBeenCalled();
    const next = { ...active, episodes: [{ ...opening, id: 'fresh' }] };
    f.fresh.mockResolvedValue(next);
    await f.alerts.observe(next);
    expect(f.showNotification).toHaveBeenCalledOnce();
  });

  it('requests permission only on the explicit gesture, waits for a working worker, and never replays an existing opening', async () => {
    const f = browser();
    await f.alerts.observe(empty);
    expect(f.win.Notification.requestPermission).not.toHaveBeenCalled();
    expect(f.register).not.toHaveBeenCalled();
    const worker = Object.assign(new EventTarget(), { state: 'installing' });
    f.registration.active = null;
    f.registration.installing = worker;
    const enabling = f.alerts.toggle();
    expect(f.win.Notification.requestPermission).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(f.register).toHaveBeenCalledTimes(1));
    expect(f.alerts.status().disabled).toBe(true);
    worker.state = 'activated';
    worker.dispatchEvent(new Event('statechange'));
    await enabling;
    expect(f.alerts.status().on).toBe(true);
    expect(f.register).toHaveBeenCalledWith('/buzz-notifications.js', { scope: '/buzz-notifications/' });
    await f.alerts.observe(active);
    await f.alerts.observe(active);
    expect(f.showNotification).not.toHaveBeenCalled();
    await f.alerts.toggle();
    expect(f.alerts.status().on).toBe(false);
    expect(f.win.Notification.requestPermission).toHaveBeenCalledTimes(1);
  });

  it('claims a fresh opening once across tabs and exposes only generic content outside Gaia', async () => {
    const f = browser(), second = f.make();
    await f.alerts.toggle();
    f.fresh.mockClear();
    await Promise.all([f.alerts.observe(empty), second.alerts.observe(empty)]);
    await Promise.all([f.alerts.observe(active), second.alerts.observe(active)]);
    expect(f.showNotification).toHaveBeenCalledExactlyOnceWith('Gaia · Monitoring incident', {
      body: 'A monitoring source needs review. Open Gaia for details.', tag: 'gaia-buzz-new-episode', data: { id: 'new-episode' }
    });
    expect(f.fresh).toHaveBeenCalledTimes(1);
    expect(notificationReceipt(f.win, accountId, 'new-episode')).toBe(true);
    expect(notificationReceipt(f.win, 'new-account', 'new-episode')).toBe(false);
    expect(second.alerts.changed({ key: 'unrelated' })).toBe(false);
    expect(second.alerts.changed({ key: null })).toBe(true);
  });

  it.each([
    ['mute', { ...active, mutes: [{ rule: opening.rule }] }],
    ['already reviewed', { ...active, episodes: [{ ...opening, reviewedAt: 21 }] }],
    ['recovered', { ...active, episodes: [{ ...opening, recoveredAt: 21 }] }],
    ['grouped probe', { ...active, episodes: [{ ...opening, grouped: true }] }],
    ['unmuted original', { ...active, episodes: [{ ...opening, alertEligible: false }] }],
    ['lost grant', { ...active, epoch: 'another-epoch' }],
    ['retention', { ...active, episodes: [] }],
    ['pause', { ...active, monitoring: false }],
    ['account changed', { ...active, accountId: 'someone-else' }]
  ])('rechecks %s immediately before display', async (_label, latest) => {
    const f = browser();
    await f.alerts.toggle(); await f.alerts.observe(empty);
    f.fresh.mockResolvedValueOnce(latest);
    await f.alerts.observe(active);
    expect(f.showNotification).not.toHaveBeenCalled();
    expect(notificationReceipt(f.win, accountId, opening.id)).toBe(false);
  });

  it.each(['opt-out', 'permission revoked', 'account changed', 'suspended', 'lock delayed'])('cancels a queued candidate on %s', async kind => {
    const f = browser(), gate = defer();
    await f.alerts.toggle(); await f.alerts.observe(empty);
    f.fresh.mockClear();
    f.fresh.mockReturnValueOnce(gate.promise);
    const pending = f.alerts.observe(active);
    await vi.waitFor(() => expect(f.fresh).toHaveBeenCalled());
    if (kind === 'opt-out') await f.make().alerts.toggle();
    if (kind === 'permission revoked') f.win.Notification.permission = 'denied';
    if (kind === 'account changed') f.scope.account = 'someone-else';
    if (kind === 'suspended') f.alerts.reset();
    if (kind === 'lock delayed') {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(Date.now() + 46000));
    }
    gate.resolve(active); await pending;
    expect(f.showNotification).not.toHaveBeenCalled();
  });

  it('starts with a new baseline after suspension, stale system clocks, server restarts and re-enabling', async () => {
    const f = browser();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(10000));
    await f.alerts.toggle(); await f.alerts.observe(empty);
    vi.setSystemTime(new Date(100000));
    await f.alerts.observe(active);
    await f.alerts.observe({ ...empty, epoch: 'new' });
    await f.alerts.observe({ ...active, epoch: 'newer' });
    f.alerts.reset(); await f.alerts.observe(empty);
    vi.setSystemTime(new Date(300));
    await f.alerts.observe(active);
    await f.alerts.toggle(); await f.alerts.observe(empty);
    await f.alerts.toggle(); await f.alerts.observe(active);
    expect(f.showNotification).not.toHaveBeenCalled();
  });

  it('delivers once through ten one-minute background polls and stays quiet on return from suspension', async () => {
    const f = browser();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(10_000);
    await f.alerts.toggle(); await f.alerts.observe(empty);
    for (let minute = 1; minute <= 10; minute++) {
      vi.setSystemTime(10_000 + minute * 60_000);
      await f.alerts.observe(minute < 5 ? empty : active);
    }
    expect(f.showNotification).toHaveBeenCalledTimes(1);
    const next = { ...active, checkedAt: 30, episodes: [{ ...opening, id: 'during-suspension', openedAt: 30 }] };
    f.fresh.mockResolvedValue(next);
    vi.setSystemTime(Date.now() + 15 * 60_000);
    await f.alerts.observe(next);
    expect(f.showNotification).toHaveBeenCalledTimes(1);
  });

  it.each(['account changed', 'experiment hidden'])('rechecks the server after the permission prompt when %s', async reason => {
    const f = browser(), permission = defer();
    f.win.Notification.requestPermission.mockReturnValueOnce(permission.promise);
    const enabling = f.alerts.toggle();
    expect(f.fresh).not.toHaveBeenCalled();
    if (reason === 'account changed') f.fresh.mockResolvedValue({ ...active, accountId: 'another-account' });
    else f.fresh.mockRejectedValue(new Error('Buzz is disabled'));
    permission.resolve('granted'); await enabling;
    expect(f.register).not.toHaveBeenCalled();
    expect(f.alerts.status().on).toBe(false);
    expect(localStorage.length).toBe(0);
  });

  it('does not store consent if access changes during worker registration', async () => {
    const f = browser(), registration = defer();
    f.register.mockReturnValueOnce(registration.promise);
    const enabling = f.alerts.toggle();
    await vi.waitFor(() => expect(f.register).toHaveBeenCalled());
    f.fresh.mockRejectedValueOnce(new Error('No longer authorized'));
    registration.resolve(f.registration); await enabling;
    expect(localStorage.length).toBe(0);
    expect(f.alerts.status().on).toBe(false);
  });

  it('reports permission, transport and registration failures while preserving the in-app queue', async () => {
    const f = browser();
    f.win.isSecureContext = false;
    expect(f.alerts.status().help).toContain('HTTPS');
    f.win.isSecureContext = true;
    const locks = f.win.navigator.locks;
    delete f.win.navigator.locks;
    expect(f.alerts.status().help).toContain('Home Screen');
    f.win.navigator.locks = locks;
    f.win.Notification.permission = 'denied';
    await f.alerts.toggle();
    expect(f.alerts.status().label).toBe('Blocked');
    expect(f.win.Notification.requestPermission).not.toHaveBeenCalled();
    f.win.Notification.permission = 'default';
    await f.alerts.toggle();
    expect(f.alerts.status().on).toBe(false);
    f.win.Notification.permission = 'granted';
    f.register.mockResolvedValueOnce({});
    await f.alerts.toggle();
    expect(f.alerts.status().help).toContain('could not enable');
    await f.alerts.toggle(); await f.alerts.observe(empty);
    f.showNotification.mockRejectedValueOnce(new Error('display unavailable'));
    await f.alerts.observe(active);
    expect(f.alerts.status().help).toContain('could not display');
    f.win.Notification.permission = 'denied';
    expect(f.alerts.status().label).toBe('Blocked');
    f.win.Notification.permission = 'granted';
    expect(f.alerts.status().on).toBe(false);
    f.win.localStorage = { getItem: () => { throw new Error('blocked'); } };
    expect(f.alerts.status().disabled).toBe(true);
    expect(notificationReceipt(f.win, accountId, opening.id)).toBe(false);
  });

  it('drops an unsettled permission grant when the feature or its account changes', async () => {
    const f = browser(), permission = defer();
    f.win.Notification.requestPermission.mockReturnValueOnce(permission.promise);
    const enabling = f.alerts.toggle();
    f.alerts.reset();
    permission.resolve('granted'); await enabling;
    expect(f.register).not.toHaveBeenCalled();
    expect(f.alerts.status().on).toBe(false);
    const registration = defer();
    f.register.mockReturnValueOnce(registration.promise);
    const another = f.alerts.toggle(); await Promise.resolve();
    f.scope.account = 'new-account';
    registration.resolve(f.registration); await another;
    expect(f.alerts.status().on).toBe(false);
  });

  it.each([2000, 500, 600000])('does not suppress an unrelated opening for a visible push from %i ms ago', async age => {
    const f = browser();
    const now = Date.now();
    const latest = { ...active, checkedAt: now, episodes: [{ ...opening, openedAt: now - 1000 }] };
    f.fresh.mockResolvedValue(latest);
    await f.alerts.toggle();
    await f.alerts.observe({ ...empty, checkedAt: now - 5000 });
    f.registration.getNotifications = async () => [{ data: { source: 'push', displayedAt: now - age } }];
    await f.alerts.observe(latest);
    expect(f.showNotification).toHaveBeenCalledOnce();
    expect(f.showNotification.mock.calls[0][1].data.id).toBe(opening.id);
  });

  it('keeps simultaneous tab alerts distinct across tabs when the worker does not own delivery', async () => {
    const f = browser(async () => false);
    const second = f.make();
    const snapshot = { ...active, episodes: [opening, { ...opening, id: 'other', rule: 'other-source' }] };
    f.fresh.mockResolvedValue(snapshot);
    await f.alerts.toggle();
    await Promise.all([f.alerts.observe(empty), second.alerts.observe(empty)]);
    await Promise.all([f.alerts.observe(snapshot), second.alerts.observe(snapshot)]);
    expect(f.showNotification.mock.calls.map(([, options]) => options.tag)).toEqual(['gaia-buzz-new-episode', 'gaia-buzz-other']);
  });

  it('claims the receipt without a second display only for verified worker ownership', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.UTC(2026, 11, 15, 16, 0, 0);
    vi.setSystemTime(now);
    const recentOpening = { ...opening, id: 'recent-ep', openedAt: now - 5_000 };
    const recentEmpty = { ...empty, checkedAt: now - 10_000 };
    const recentActive = { ...empty, checkedAt: now, episodes: [recentOpening] };

    const owns = vi.fn(async () => true);
    const f = browser(owns);
    f.fresh.mockResolvedValue(recentActive);
    await f.alerts.toggle();
    await f.alerts.observe(recentEmpty);
    await f.alerts.observe(recentActive);
    expect(owns).toHaveBeenCalledWith(recentOpening.openedAt, expect.any(Object));
    expect(f.showNotification).not.toHaveBeenCalled();
    expect(notificationReceipt(f.win, accountId, 'recent-ep')).toBe(true);
  });

  it('handles payloadless push events, coordinates with visible/hidden tabs, and routes clicks safely', async () => {
    const listeners = {};
    const clients = { matchAll: vi.fn(), openWindow: vi.fn() };
    const registration = { showNotification: vi.fn(async () => {}) };
    const self = { clients, registration, addEventListener: vi.fn((name, fn) => { listeners[name] = fn; }) };
    runInNewContext(readFileSync('public/buzz-notifications.js', 'utf8'), { self, URL, encodeURIComponent, Date });
    expect(self.addEventListener.mock.calls.map(([name]) => name)).toEqual(['push', 'notificationclick']);

    const firePush = async () => {
      let pending;
      listeners.push({ waitUntil: task => { pending = task; } });
      await pending;
    };
    const trigger = async data => {
      let pending;
      listeners.notificationclick({ notification: { close: vi.fn(), data }, waitUntil: task => { pending = task; } });
      await pending;
    };

    // Closed-tab pushes remain separate even when the prior notification is still visible.
    clients.matchAll.mockResolvedValueOnce([]);
    await firePush();
    expect(registration.showNotification).toHaveBeenCalledExactlyOnceWith('Gaia · Monitoring incident', {
      body: 'A monitoring source needs review. Open Gaia for details.',
      data: { source: 'push', displayedAt: expect.any(Number) }
    });

    // A visible tab cannot guarantee display, especially without an open-tab grant.
    const visibleTab = { url: 'https://gaia.test/?tab=tab-overview', visibilityState: 'visible', postMessage: vi.fn(), focus: vi.fn() };
    clients.matchAll.mockResolvedValueOnce([visibleTab]);
    await firePush();
    expect(registration.showNotification).toHaveBeenCalledTimes(2);
    for (const [, options] of registration.showNotification.mock.calls) {
      expect(options).not.toHaveProperty('tag');
      expect(options).not.toHaveProperty('renotify');
    }
    expect(visibleTab.postMessage).toHaveBeenCalledWith({ type: 'gaia-buzz-push-displayed', at: expect.any(Number) });

    // Push with only a hidden background Gaia tab -> displays ONE push alert and informs background tab.
    const hiddenTab = { url: 'https://gaia.test/?tab=tab-reports', visibilityState: 'hidden', postMessage: vi.fn(), focus: vi.fn() };
    clients.matchAll.mockResolvedValueOnce([hiddenTab]);
    await firePush();
    expect(registration.showNotification).toHaveBeenCalledTimes(3);
    expect(hiddenTab.postMessage).toHaveBeenCalledWith({ type: 'gaia-buzz-push-displayed', at: expect.any(Number) });

    // Notification clicks: empty data ignored; episode ID focuses or opens episode; push source opens inbox.
    await trigger({ id: null });
    expect(clients.matchAll).toHaveBeenCalledTimes(3);

    const app = { url: 'https://gaia.test/?tab=tab-overview', focus: vi.fn(), postMessage: vi.fn() };
    clients.matchAll.mockResolvedValueOnce([app]);
    await trigger({ id: opening.id });
    expect(app.focus).toHaveBeenCalled();
    expect(app.postMessage).toHaveBeenCalledWith({ type: 'gaia-buzz-open', id: opening.id });

    clients.matchAll.mockResolvedValueOnce([{ url: 'https://gaia.test/style-guide' }]);
    await trigger({ id: 'opaque#id' });
    expect(clients.openWindow).toHaveBeenCalledWith('/?tab=tab-reports#buzz=opaque%23id');

    clients.matchAll.mockResolvedValueOnce([app]);
    await trigger({ source: 'push' });
    expect(app.postMessage).toHaveBeenCalledWith({ type: 'gaia-buzz-open', source: 'push' });

    clients.matchAll.mockResolvedValueOnce([]);
    await trigger({ source: 'push' });
    expect(clients.openWindow).toHaveBeenCalledWith('/?tab=tab-reports#buzz-inbox=1');
  });
});
