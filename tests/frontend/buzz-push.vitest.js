import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { bindBuzz, syncBuzz } from '../../public/app/features/buzz/index.js';
import { createPushController, base64UrlToUint8Array, uint8ArrayToBase64Url } from '../../public/app/features/buzz/push.js';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';

const reportHtml = readFileSync('public/html/06-tab-report.html', 'utf8');
const settingsHtml = readFileSync('public/html/09-tab-settings-shell-setup-dashboard.html', 'utf8');
const accountId = 'synthetic owner';
const at = Date.UTC(2026, 11, 15, 15, 0);
const byId = id => document.getElementById(id);
const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');

const VALID_PUBLIC_KEY = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 7)]).toString('base64url');
const OTHER_PUBLIC_KEY = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 9)]).toString('base64url');
const VALID_ENDPOINT = 'https://fcm.googleapis.com/fcm/send/browser-token-1';
const VALID_KEYS = {
  p256dh: Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 3)]).toString('base64url'),
  auth: Buffer.alloc(16, 5).toString('base64url')
};

function makeSubscription(endpoint = VALID_ENDPOINT, appKey = VALID_PUBLIC_KEY) {
  const unsubscribe = vi.fn(async () => true);
  return {
    endpoint,
    options: { applicationServerKey: base64UrlToUint8Array(appKey).buffer },
    toJSON: () => ({ endpoint, keys: { ...VALID_KEYS } }),
    unsubscribe
  };
}

let cleanups = [];
afterEach(() => {
  cleanups.forEach(fn => fn());
  cleanups = [];
  localStorage.clear();
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

function installPushBrowser({ secure = true, pushManagerSupport = true, permission = 'granted', existingSub = null } = {}) {
  let activeSub = existingSub;
  const showNotification = vi.fn(async () => {});
  const pushManager = {
    getSubscription: vi.fn(async () => activeSub),
    subscribe: vi.fn(async ({ applicationServerKey }) => {
      activeSub = makeSubscription(VALID_ENDPOINT, uint8ArrayToBase64Url(new Uint8Array(applicationServerKey)));
      return activeSub;
    })
  };
  const registration = {
    active: {},
    showNotification,
    getNotifications: vi.fn(async () => []),
    pushManager
  };
  const serviceWorker = new EventTarget();
  serviceWorker.register = vi.fn(async () => registration);
  serviceWorker.getRegistration = vi.fn(async () => registration);
  const notificationApi = {
    permission,
    requestPermission: vi.fn(async () => notificationApi.permission)
  };
  const patches = [
    [window, 'isSecureContext', secure],
    [window, 'Notification', notificationApi],
    [navigator, 'locks', { request: (_k, options, fn = options) => fn() }],
    [navigator, 'serviceWorker', serviceWorker]
  ];
  if (pushManagerSupport) {
    patches.push([window, 'PushManager', function MockPushManager() {}]);
  } else {
    const had = Object.getOwnPropertyDescriptor(window, 'PushManager');
    delete window.PushManager;
    cleanups.push(() => { if (had) Object.defineProperty(window, 'PushManager', had); });
  }
  for (const [target, name, value] of patches) {
    const original = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { value, configurable: true });
    cleanups.push(() => (original ? Object.defineProperty(target, name, original) : delete target[name]));
  }
  return {
    serviceWorker,
    registration,
    pushManager,
    notificationApi,
    showNotification,
    setSub: next => { activeSub = next; }
  };
}

function makeIntegratedFixture({ role = 'owner', monitoring = true, pushSubs = [], incidentStatus = 200, protocol = 'current' } = {}) {
  document.body.innerHTML = reportHtml + settingsHtml;
  const serverSubs = [...pushSubs];
  const snapshot = {
    accountId,
    timezone: 'America/Chicago',
    monitoring,
    everStarted: true,
    epoch: 'ep-1',
    coverage: 'available',
    checkedAt: at,
    episodes: [],
    waiting: [],
    mutes: []
  };
  const pushReply = (extra = {}) => ({
    writeProtocol: 1,
    accountId,
    timezone: 'America/Chicago',
    publicKey: VALID_PUBLIC_KEY,
    subscriptionCount: serverSubs.length,
    maxPerUser: 8,
    endpointHashes: serverSubs.map(ep => sha256(ep)),
    endpointCreatedAt: Object.fromEntries(serverSubs.map(ep => [sha256(ep), at - 60000])),
    monitoring: snapshot.monitoring,
    ...extra
  });
  const reply = (data, status = 200) => ({ ok: status >= 200 && status < 300, status,
    headers: { get: () => 'observed' }, json: async () => data });
  const fetchMock = vi.fn(async (url, options = {}) => {
    if (url === '/api/buzz') return reply(snapshot, incidentStatus);
    if (url === '/api/buzz/push') return reply(pushReply({ writeProtocol: protocol === 'legacy' ? undefined : 1, writePending: protocol === 'pending' }));
    if (url === '/api/buzz/push/intent') return reply({ accountId, ticket: 'synthetic', settled: true });
    if (url === '/api/buzz/push/subscribe?writeProtocol=1') {
      const body = JSON.parse(options.body);
      if (!serverSubs.includes(body.endpoint)) serverSubs.push(body.endpoint);
      return reply(pushReply({ subscribed: true }));
    }
    if (url === '/api/buzz/push/unsubscribe?writeProtocol=1') {
      const body = JSON.parse(options.body);
      const idx = serverSubs.indexOf(body.endpoint);
      if (idx >= 0) serverSubs.splice(idx, 1);
      return reply(pushReply({ subscribed: false }));
    }
    if (url === '/api/buzz/push/subscriptions?writeProtocol=1' && options.method === 'DELETE') {
      serverSubs.length = 0;
      return reply(pushReply({ subscribed: false }));
    }
    return reply(snapshot);
  });
  const openReports = vi.fn(async () => { byId('tab-reports').classList.add('active'); return true; });
  const ctx = {
    deps: { window, document, fetch: fetchMock, showConfirmDialog: vi.fn(async () => true) },
    state: {
      auth: { enabled: true, authenticated: true, role, userId: accountId },
      demoModeActive: false,
      terrariumsRegistry: [{ id: 'fern', name: 'Fern House' }],
      experimentalFeatures: { features: { monitoring_incidents: true }, authorityVerified: true }
    }
  };
  ctx.state.experimentalFeatures.identity = experimentalIdentityKey(ctx);
  const lifecycle = new AbortController();
  cleanups.push(() => lifecycle.abort());
  return {
    ctx,
    fetchMock,
    snapshot,
    serverSubs,
    openReports,
    bind: () => bindBuzz(ctx, { openReports }, { signal: lifecycle.signal })
  };
}

function pushFixture({ existingSub = null, digest = true } = {}) {
  const browser = installPushBrowser({ existingSub });
  const saved = { publicKey: VALID_PUBLIC_KEY, subscriptionCount: 1, endpointHashes: [sha256(VALID_ENDPOINT)] };
  const empty = { ...saved, subscriptionCount: 0, endpointHashes: [] };
  const request = vi.fn(async path => path === '/subscribe' || (!path && existingSub) ? saved : empty);
  const repaint = vi.fn();
  const scope = { id: accountId, access: true };
  const win = { isSecureContext: true, navigator, setTimeout, clearTimeout, Notification: browser.notificationApi, PushManager: window.PushManager,
    localStorage, crypto: digest ? window.crypto : {} };
  const controller = createPushController({ win, account: () => scope.id, authorized: id => !!id && scope.access && id === scope.id,
    requestPush: request, repaint, admission: () => scope.admission });
  async function verifyOff(target = controller) {
    request.mockResolvedValueOnce(empty);
    await target.sync();
    expect(target.status().label).toBe('Off');
    request.mockClear();
  }
  return { ...browser, controller, scope, request, repaint, saved, empty, win, verifyOff };
}

describe('push recovery and shared browser handoff', () => {
  it.each([['recheck', false], ['recheck', true], ['permission', false], ['suspend', false]])(
    'interrupts a held enrollment on %s (reused: %s)', async (reason, reused) => {
      const browser = installPushBrowser({ existingSub: reused ? makeSubscription() : null });
      const f = makeIntegratedFixture();
      const sent = Promise.withResolvers(), release = Promise.withResolvers();
      const fetch = f.fetchMock.getMockImplementation();
      f.fetchMock.mockImplementation(async (url, options) => {
        const response = await fetch(url, options);
        if (url.endsWith(reason === 'recheck' ? '/subscribe?writeProtocol=1' : '/intent')) {
          sent.resolve(options.signal);
          await release.promise;
        }
        return response;
      });
      await f.bind();
      await vi.waitFor(() => expect(byId('buzz-push-toggle').disabled).toBe(false));
      byId('buzz-push-toggle').click();
      const signal = await sent.promise;
      const sub = await browser.pushManager.getSubscription();
      if (reason === 'recheck') {
        f.ctx.state.experimentalFeatures.authorityVerified = false;
        await syncBuzz(f.ctx, { checking: true });
      } else if (reason === 'permission') browser.notificationApi.permission = 'denied';
      else for (const event of ['pagehide', 'pageshow']) window.dispatchEvent(new Event(event));
      release.resolve();
      await new Promise(setImmediate);
      expect(signal.aborted).toBe(reason !== 'permission');
      expect(sub.unsubscribe).toHaveBeenCalledTimes(Number(!reused && reason !== 'recheck'));
      if (reason === 'recheck') {
        await syncBuzz(f.ctx); // The check ended without verifying the account.
        await new Promise(setImmediate);
      }
      expect(sub.unsubscribe).toHaveBeenCalledTimes(Number(!reused));
      expect(f.fetchMock.mock.calls.filter(([url]) => url.endsWith('/subscribe?writeProtocol=1'))).toHaveLength(Number(reason === 'recheck'));
    });

  it.each(['registration', 'lookup'])('MS-55 admission: recheck during push %s repeats only the status read', async phase => {
    const f = pushFixture();
    await f.verifyOff();
    const check = Promise.withResolvers();
    const pause = async () => {
      f.scope.access = false;
      f.scope.admission = check.promise;
      return phase === 'registration' ? f.registration : null;
    };
    (phase === 'registration' ? f.serviceWorker.register : f.pushManager.getSubscription).mockImplementationOnce(pause);
    const enabling = f.controller.toggle();
    await vi.waitFor(() => expect(f.scope.access).toBe(false));
    f.scope.access = true;
    check.resolve();
    await enabling;
    expect(f.request.mock.calls.map(([path]) => path)).toEqual(['', '', '/subscribe']);
    expect(f.serviceWorker.register).toHaveBeenCalledOnce();
    expect(f.pushManager.subscribe).toHaveBeenCalledOnce();
    expect(f.notificationApi.requestPermission).toHaveBeenCalledOnce();
  });

  it.each(['disabled', 'Demo', 'different user', 'stale actor', 'expired'])(
    'MS-55 admission: discard an initial worker click after %s', async reason => {
      const { serviceWorker } = installPushBrowser();
      const f = makeIntegratedFixture();
      const state = f.ctx.state, decision = state.experimentalFeatures;
      Object.assign(decision, { authorityVerified: false, request: {}, features: { keeper_ai: null, blue_whale: null } });
      await f.bind();
      await syncBuzz(f.ctx, { checking: true });
      if (reason === 'stale actor') state.auth.userId = 'stale';
      serviceWorker.dispatchEvent(new MessageEvent('message', { origin: window.location.origin,
        data: { type: 'gaia-buzz-open', source: 'push' } }));
      expect(f.fetchMock).not.toHaveBeenCalled();
      if (reason === 'different user') state.auth.userId = 'other';
      if (reason === 'Demo') state.demoModeActive = true;
      if (reason === 'disabled') Object.assign(decision, { authorityVerified: true, request: null, features: { keeper_ai: false, blue_whale: false } });
      if (reason === 'expired') vi.useFakeTimers().setSystemTime(Date.now() + 600000);
      await syncBuzz(f.ctx, { checking: reason !== 'disabled' });
      state.demoModeActive = false;
      state.auth.userId = accountId;
      Object.assign(decision, { authorityVerified: true, request: null, features: { monitoring_incidents: true } });
      await syncBuzz(f.ctx);
      expect(f.openReports).not.toHaveBeenCalled();
      expect(byId('buzz-inbox').hidden).toBe(true);
    });

  for (const kind of ['delivery', 'push']) {
    it.each(['focus first', 'permission first', 'recheck completed', 'account changed'])(
      'MS-55 admission: ' + kind + ' consent, %s', async order => {
        const { notificationApi, pushManager, serviceWorker } = installPushBrowser();
        const f = makeIntegratedFixture();
        await f.bind();
        const toggle = byId(`buzz-${kind}-toggle`);
        await vi.waitFor(() => expect(toggle.disabled).toBe(false));
        const gate = Promise.withResolvers();
        const decision = f.ctx.state.experimentalFeatures;
        const path = kind === 'push' ? '/api/buzz/push' : '/api/buzz';
        const reads = () => f.fetchMock.mock.calls.filter(([url]) => url === path).length;
        const before = reads();
        if (order === 'focus first') notificationApi.requestPermission.mockReturnValueOnce(gate.promise);
        else {
          const reply = f.fetchMock.getMockImplementation();
          f.fetchMock.mockImplementationOnce(async (...args) => {
            await gate.promise;
            return reply(...args);
          });
        }
        toggle.click();
        const readBeforeFocus = Number(order !== 'focus first');
        await vi.waitFor(() => expect(reads()).toBe(before + readBeforeFocus));
        decision.authorityVerified = false;
        await syncBuzz(f.ctx, { checking: true });
        if (order !== 'recheck completed') {
          gate.resolve('granted');
          await new Promise(setImmediate);
        }
        expect(serviceWorker.register).not.toHaveBeenCalled();
        expect(f.serverSubs).toEqual([]);
        expect(localStorage.getItem('gaia.buzz.synthetic%20owner.grant')).toBeNull();
        if (order === 'account changed') f.ctx.state.auth.userId = 'other';
        decision.authorityVerified = true;
        await syncBuzz(f.ctx);
        gate.resolve('granted');
        if (order === 'account changed') {
          expect(toggle.checked).toBe(false);
        } else {
          await vi.waitFor(() => expect(toggle.checked && !toggle.disabled).toBe(true));
          expect(reads() - before).toBe((kind === 'push' ? 1 : 4) + readBeforeFocus);
        }
        expect(notificationApi.requestPermission).toHaveBeenCalledOnce();
        const subscribed = kind === 'push' && order !== 'account changed';
        expect(pushManager.subscribe).toHaveBeenCalledTimes(Number(subscribed));
        expect(f.fetchMock.mock.calls.filter(([url]) => url.endsWith('/subscribe?writeProtocol=1'))).toHaveLength(Number(subscribed));
        expect(serviceWorker.register).toHaveBeenCalledTimes(Number(order !== 'account changed'));
      });
  }

  it.each(['handoff', 'expired replacement', 'same endpoint'])('stops stale endpoint renewal on %s', async mode => {
    const old = makeSubscription();
    const fresh = makeSubscription(mode === 'same endpoint' ? VALID_ENDPOINT : 'https://web.push.apple.com/fresh');
    const f = pushFixture({ existingSub: old });
    await f.verifyOff();
    const expired = Object.assign(new Error('gone'), { status: 409, code: 'BUZZ_PUSH_EXPIRED' });
    f.request.mockResolvedValueOnce(f.empty).mockRejectedValue(expired);
    f.pushManager.subscribe.mockImplementationOnce(async () => { f.setSub(fresh); return fresh; });
    if (mode === 'handoff') old.unsubscribe.mockImplementationOnce(async () => { f.scope.id = 'next'; return true; });
    await f.controller.toggle();
    expect(old.unsubscribe).toHaveBeenCalledOnce();
    expect(f.pushManager.subscribe).toHaveBeenCalledTimes(mode === 'handoff' ? 0 : 1);
    expect(fresh.unsubscribe).toHaveBeenCalledTimes(mode === 'handoff' ? 0 : 1);
    expect(f.request.mock.calls.filter(([path]) => path === '/subscribe')).toHaveLength(mode === 'expired replacement' ? 2 : 1);
    expect(f.controller.status().on).toBe(false);
  });

  it('renews a browser-retained endpoint after successful pruning and retries only once', async () => {
    const stale = makeSubscription();
    const replacement = makeSubscription('https://web.push.apple.com/replacement');
    const f = pushFixture({ existingSub: stale });
    await f.verifyOff();
    const expired = Object.assign(new Error('gone'), { status: 409, code: 'BUZZ_PUSH_EXPIRED' });
    f.pushManager.subscribe.mockImplementationOnce(async () => { f.setSub(replacement); return replacement; });
    f.request.mockResolvedValueOnce(f.empty).mockRejectedValueOnce(expired)
      .mockResolvedValueOnce({ ...f.saved, endpointHashes: [sha256(replacement.endpoint)] });
    await f.controller.toggle();
    expect(stale.unsubscribe).toHaveBeenCalledOnce();
    expect(f.pushManager.subscribe).toHaveBeenCalledOnce();
    expect(f.request.mock.calls.map(([path]) => path)).toEqual(['', '/subscribe', '/subscribe']);
    expect(f.request.mock.calls[1][1].body).toEqual({ ...stale.toJSON(), reuse: true });
    expect(f.request).toHaveBeenLastCalledWith('/subscribe', { method: 'POST', body: replacement.toJSON(),
      endpointHash: sha256(replacement.endpoint), publicKey: VALID_PUBLIC_KEY });
    expect(f.controller.status().on).toBe(true);
    expect(f.notificationApi.requestPermission).toHaveBeenCalledOnce();
  });

  it('replaces a known-expired endpoint on explicit opt-in even if the VAPID key matches', async () => {
    const sub = makeSubscription();
    const f = pushFixture({ existingSub: sub });
    const expired = { ...f.empty, expiredEndpointHashes: [sha256(VALID_ENDPOINT)] };
    f.request.mockResolvedValueOnce(expired).mockResolvedValueOnce(expired);
    expect(await f.controller.workerOwnsDelivery(at)).toBe(false);
    expect(f.controller.status()).toMatchObject({ label: 'Off', showClear: true });
    const replacement = makeSubscription('https://web.push.apple.com/new');
    f.pushManager.subscribe.mockImplementationOnce(async () => { f.setSub(replacement); return replacement; });
    f.request.mockResolvedValueOnce({ ...f.saved, endpointHashes: [sha256(replacement.endpoint)] });
    await f.controller.toggle();
    expect(sub.unsubscribe).toHaveBeenCalledOnce();
    expect(f.request).toHaveBeenLastCalledWith('/subscribe', { method: 'POST', body: replacement.toJSON(),
      endpointHash: sha256(replacement.endpoint), publicKey: VALID_PUBLIC_KEY });
    expect(f.controller.status()).toMatchObject({ on: true, showClear: false });
  });

  it('requires a verifiable key for worker ownership and reuse', async () => {
    const old = makeSubscription();
    delete old.options.applicationServerKey;
    const f = pushFixture({ existingSub: old });
    f.saved.endpointCreatedAt = { [sha256(VALID_ENDPOINT)]: at - 1000 };
    expect(await f.controller.workerOwnsDelivery(at)).toBe(false);
    expect(f.controller.status().on).toBe(false);
    await f.controller.toggle();
    expect(old.unsubscribe).toHaveBeenCalledOnce();
    expect(f.pushManager.subscribe).toHaveBeenCalledOnce();
    expect(await f.controller.workerOwnsDelivery(at)).toBe(true);
  });

  it.each(['unsubscribe', 'clear', 'handoff', 'opening'])('orders %s after a pending registration in another tab', async mode => {
    const f = pushFixture({ existingSub: makeSubscription() });
    let tail = Promise.resolve();
    navigator.locks.request = (key, options, work = options) => {
      expect(key).toBe('gaia.buzz.subscription');
      tail = tail.then(work);
      return tail;
    };
    const tab = createPushController({ win: f.win, account: () => accountId, authorized: () => true,
      requestPush: f.request, repaint: f.repaint });
    await f.verifyOff(tab);
    await f.controller.sync();
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    f.request.mockClear().mockResolvedValueOnce(f.empty).mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    const registration = tab.toggle();
    await started.promise;
    const action = mode === 'opening' ? f.controller.workerOwnsDelivery(at) :
      mode === 'clear' ? f.controller.clearAll() : f.controller.toggle();
    if (mode === 'handoff') f.scope.access = false;
    await Promise.resolve();
    expect(f.request).toHaveBeenCalledTimes(2);
    f.saved.endpointCreatedAt = { [sha256(VALID_ENDPOINT)]: at + 1 };
    pending.resolve(f.saved);
    await registration;
    const result = await action;
    if (mode === 'opening') {
      expect(result).toBe(false);
      expect(await f.controller.workerOwnsDelivery(at + 2)).toBe(true);
    } else if (mode === 'handoff') expect(f.request).toHaveBeenCalledTimes(2);
    else {
      expect(f.request.mock.calls.at(-1)[0]).toBe(mode === 'clear' ? '/subscriptions' : '/unsubscribe');
      expect(f.controller.status().on).toBe(false);
    }
  });

  it('rejects stale VAPID ownership and stops replacement on handoff', async () => {
    const old = makeSubscription(VALID_ENDPOINT, OTHER_PUBLIC_KEY);
    const f = pushFixture({ existingSub: old });
    expect(await f.controller.workerOwnsDelivery()).toBe(false);
    old.unsubscribe.mockImplementationOnce(async () => { f.scope.access = false; return true; });
    await f.controller.toggle();
    expect(old.unsubscribe).toHaveBeenCalledOnce();
    expect(f.pushManager.subscribe).not.toHaveBeenCalled();
    expect(f.controller.status().on).toBe(false);
  });

  it('serializes rollback and adoption across accounts and rechecks queued consent', async () => {
    const f = pushFixture();
    const next = createPushController({ win: f.win, account: () => 'other', authorized: () => true,
      requestPush: f.request, repaint: f.repaint });
    const stale = createPushController({ win: f.win, account: () => accountId, authorized: () => true,
      requestPush: f.request, repaint: f.repaint });
    await f.verifyOff();
    await f.verifyOff(next);
    await f.verifyOff(stale);
    const saving = Promise.withResolvers();
    const started = Promise.withResolvers();
    let tail = Promise.resolve();
    navigator.locks.request = (key, options, fn = options) => {
      expect(key).toBe('gaia.buzz.subscription');
      const task = tail.then(fn);
      tail = task.catch(() => {});
      return task;
    };
    f.request.mockResolvedValueOnce(f.empty).mockImplementationOnce(() => { started.resolve(); return saving.promise; });
    const first = f.controller.toggle();
    await started.promise;
    const created = await f.pushManager.subscribe.mock.results[0].value;
    created.unsubscribe.mockImplementationOnce(async () => { f.setSub(null); return true; });
    f.controller.reset();
    const queued = stale.toggle();
    const adopting = next.toggle();
    await Promise.resolve();
    stale.reset();
    expect(f.request).toHaveBeenCalledTimes(2);
    saving.reject(new Error('save rejected'));
    await Promise.all([first, queued, adopting]);
    expect(created.unsubscribe).toHaveBeenCalledOnce();
    expect(f.pushManager.subscribe).toHaveBeenCalledTimes(2);
    expect(f.request).toHaveBeenCalledTimes(4);
    expect(next.status().on).toBe(true);
  });

  it('never treats a remote count as proof of endpoint ownership without hashing', async () => {
    const f = pushFixture({ existingSub: makeSubscription(), digest: false });
    await f.controller.sync();
    expect(f.controller.status().on).toBe(false);
    f.request.mockResolvedValueOnce(f.empty);
    await f.controller.sync();
    expect(f.controller.status().on).toBe(false);
  });

  it.each(['registration API', 'registration', 'subscription API'])('keeps remote status without a local %s', async missing => {
    const f = pushFixture({ existingSub: makeSubscription() });
    if (missing === 'registration API') delete f.serviceWorker.getRegistration;
    if (missing === 'registration') f.serviceWorker.getRegistration.mockResolvedValueOnce(null);
    if (missing === 'subscription API') delete f.pushManager.getSubscription;
    await f.controller.sync();
    expect(f.controller.status()).toMatchObject({ on: false, meta: '1 other browser subscribed' });
    expect(f.serviceWorker.register).not.toHaveBeenCalled();
    expect(f.notificationApi.requestPermission).not.toHaveBeenCalled();
  });

  it('skips signed-out and unauthorized requests and allows remote management over unsupported browsers', async () => {
    const f = pushFixture();
    f.scope.id = null;
    await f.controller.sync();
    f.scope.id = accountId;
    f.scope.access = false;
    await f.controller.sync();
    await f.controller.toggle();
    await f.controller.clearAll();
    expect(f.request).not.toHaveBeenCalled();
    f.scope.access = true;
    f.win.isSecureContext = false;
    f.win.navigator = {};
    f.request.mockResolvedValueOnce(f.saved);
    await f.controller.sync();
    await f.controller.toggle();
    expect(f.request.mock.calls).toEqual([['']]);
    expect(f.controller.status()).toMatchObject({ disabled: true, showClear: true, clearDisabled: false });
    await f.controller.clearAll();
    expect(f.request).toHaveBeenLastCalledWith('/subscriptions', { method: 'DELETE' });
    expect(f.controller.status().showClear).toBe(false);
    expect(f.notificationApi.requestPermission).not.toHaveBeenCalled();
  });

  it('matches the canonical endpoint and serializes a resume read behind revocation', async () => {
    const sub = makeSubscription('https://FCM.GOOGLEAPIS.COM:443/fcm/send/browser-token-1');
    const f = pushFixture({ existingSub: sub });
    let tail = Promise.resolve();
    navigator.locks.request = (name, options, work = options) => {
      expect(name).toBe('gaia.buzz.subscription');
      tail = tail.then(work);
      return tail;
    };
    await f.controller.sync();
    expect(f.controller.status().on).toBe(true);
    const started = Promise.withResolvers();
    const write = Promise.withResolvers();
    f.request.mockImplementationOnce(() => { started.resolve(); return write.promise; }).mockResolvedValueOnce(f.empty);
    const removal = f.controller.toggle();
    await started.promise;
    const refresh = f.controller.sync();
    expect(f.request).toHaveBeenCalledTimes(2);
    write.resolve(f.empty);
    await Promise.all([removal, refresh]);
    expect(f.request).toHaveBeenLastCalledWith('');
    expect(f.controller.status().on).toBe(false);
  });

  it('keeps polling and tab fallback available when the subscription lock is denied', async () => {
    const f = pushFixture({ existingSub: makeSubscription() });
    const request = navigator.locks.request;
    await f.controller.sync();
    expect(f.controller.status().on).toBe(true);
    navigator.locks.request = vi.fn().mockRejectedValue(new Error('lock denied'));
    await f.controller.sync();
    expect(f.controller.status().on).toBe(false);
    expect(await f.controller.workerOwnsDelivery(at)).toBe(false);
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.controller.status()).toMatchObject({ showClear: true, clearDisabled: false });
    await f.controller.clearAll();
    expect(f.request.mock.calls).toEqual([[''], ['/subscriptions', { method: 'DELETE' }]]);
    expect(f.controller.status()).toMatchObject({ on: false, showClear: false, help: '' });
    navigator.locks.request = request;
    f.request.mockResolvedValueOnce(f.empty);
    await f.controller.sync();
    expect(f.controller.status().label).toBe('Off');
  });

  it.each(['clear', 'unsubscribe'])('does not replay %s or check again after definite refusal', async mode => {
    const f = pushFixture({ existingSub: makeSubscription() });
    await f.controller.sync();
    f.request.mockClear().mockRejectedValueOnce(Object.assign(new Error('refused'), { status: 403, code: 'BUZZ_FORBIDDEN' }));
    if (mode === 'clear') await f.controller.clearAll();
    else await f.controller.toggle();
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.controller.status().help).toContain('could not');
  });

  it('rechecks the account on denied lock fallback and never removes the next account’s browsers', async () => {
    const f = pushFixture({ existingSub: makeSubscription() });
    const denied = Promise.withResolvers();
    navigator.locks.request = () => denied.promise;
    const removing = f.controller.clearAll();
    f.scope.id = 'other';
    denied.reject(new Error('lock denied'));
    await removing;
    expect(f.request).not.toHaveBeenCalled();
  });

  it('can opt out a verified endpoint when the lock request throws before entry', async () => {
    const existingSub = makeSubscription();
    const f = pushFixture({ existingSub });
    await f.controller.sync();
    navigator.locks.request = () => { throw new Error('denied'); };
    await f.controller.toggle();
    expect(f.request).toHaveBeenLastCalledWith('/unsubscribe', { method: 'POST', body: { endpoint: VALID_ENDPOINT }, endpointHash: sha256(VALID_ENDPOINT) });
    expect(existingSub.unsubscribe).not.toHaveBeenCalled();
    expect(f.controller.status().on).toBe(false);
  });

  it('discards a queued status read if the account changes before lock acquisition', async () => {
    const f = pushFixture();
    const lock = Promise.withResolvers();
    navigator.locks.request = (_name, options, work = options) => lock.promise.then(work);
    const queued = f.controller.sync();
    f.scope.id = 'other';
    f.controller.reset();
    lock.resolve();
    await queued;
    expect(f.request).not.toHaveBeenCalled();
    expect(f.repaint).not.toHaveBeenCalled();
  });

  it('reports unknown status instead of offering enrollment after a failed sync and recovers on retry', async () => {
    const f = pushFixture({ existingSub: makeSubscription() });
    await f.controller.sync();
    f.request.mockRejectedValueOnce(new Error('offline'));
    await f.controller.sync();
    expect(f.controller.status()).toMatchObject({ label: 'Unavailable', meta: 'Unavailable', disabled: true,
      showClear: true, clearDisabled: false, help: expect.stringContaining('could not verify') });
    await f.controller.toggle();
    expect(f.notificationApi.requestPermission).not.toHaveBeenCalled();
    await f.controller.sync();
    expect(f.controller.status()).toMatchObject({ on: true, disabled: false, help: '' });
    f.request.mockRejectedValueOnce(new Error('offline'));
    await f.controller.sync();
    await f.controller.clearAll();
    expect(f.request).toHaveBeenLastCalledWith('/subscriptions', { method: 'DELETE' });
    expect(f.controller.status()).toMatchObject({ label: 'Off', showClear: false, disabled: false });
  });

  it.each(['key', 'manager'])('stops before persistence without a usable %s', async missing => {
    const f = pushFixture();
    await f.verifyOff();
    if (missing === 'key') f.request.mockResolvedValueOnce({ ...f.empty, publicKey: null });
    else delete f.pushManager.subscribe;
    await f.controller.toggle();
    expect(f.request.mock.calls).toEqual([['']]);
    expect(f.controller.status()).toMatchObject({ on: false, disabled: missing === 'key' });
    if (missing === 'key') {
      expect(f.serviceWorker.register).not.toHaveBeenCalled();
      expect(f.controller.status().help).toContain('signing key');
      await f.controller.toggle();
      expect(f.notificationApi.requestPermission).toHaveBeenCalledOnce();
    }
    else expect(f.controller.status().help).toContain('could not enable');
  });

  it.each([true, false])('preserves a matching shared endpoint on save failure (existing: %s)', async reuse => {
    const shared = makeSubscription();
    const f = pushFixture({ existingSub: reuse ? shared : null });
    await f.verifyOff();
    f.request.mockResolvedValueOnce(f.empty).mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    await f.controller.toggle();
    expect(f.controller.status()).toMatchObject({ unknown: true, disabled: true, help: expect.stringContaining('could not verify') });
    expect(f.pushManager.subscribe).toHaveBeenCalledTimes(reuse ? 0 : 1);
    if (reuse) expect(shared.unsubscribe).not.toHaveBeenCalled();
    else expect((await f.pushManager.subscribe.mock.results[0].value).unsubscribe).toHaveBeenCalledOnce();
    f.setSub(reuse ? shared : null);
    await f.verifyOff();
    f.request.mockResolvedValueOnce(f.empty);
    await f.controller.toggle();
    expect(f.controller.status()).toMatchObject({ on: true, help: '' });
  });

  it.each(['endpoint', 'auth', 'p256dh'])('refuses a subscription missing %s and rolls back only a new endpoint', async missing => {
    const sub = makeSubscription();
    const json = sub.toJSON();
    delete (missing === 'endpoint' ? json : json.keys)[missing];
    sub.toJSON = () => json;
    const reuse = missing === 'auth';
    const f = pushFixture({ existingSub: reuse ? sub : null });
    await f.verifyOff();
    f.pushManager.subscribe.mockImplementationOnce(async () => { f.setSub(sub); return sub; });
    await f.controller.toggle();
    expect(f.request.mock.calls).toEqual([['']]);
    expect(sub.unsubscribe).toHaveBeenCalledTimes(reuse ? 0 : 1);
    expect(f.controller.status().help).toContain('could not enable');
  });

  it.each(['lookup', 'create', 'reuse'])('loses authority during %s without saving another account’s endpoint', async phase => {
    const sub = makeSubscription();
    const f = pushFixture({ existingSub: phase === 'reuse' ? sub : null });
    await f.verifyOff();
    const revoke = () => { f.scope.id = 'next'; };
    if (phase === 'lookup') f.pushManager.getSubscription.mockImplementationOnce(async () => { revoke(); return sub; });
    if (phase === 'create') f.pushManager.subscribe.mockImplementationOnce(async () => { f.setSub(sub); revoke(); return sub; });
    if (phase === 'reuse') {
      const json = sub.toJSON();
      sub.toJSON = () => { revoke(); return json; };
    }
    await f.controller.toggle();
    expect(f.request.mock.calls).toEqual([['']]);
    expect(sub.unsubscribe).toHaveBeenCalledTimes(phase === 'create' ? 1 : 0);
    expect(f.controller.status().on).toBe(false);
  });

  it('refreshes rather than revoking when a local subscription disappears', async () => {
    const f = pushFixture({ existingSub: makeSubscription() });
    await f.controller.sync();
    f.setSub(null);
    await f.controller.toggle();
    expect(f.request.mock.calls).toEqual([[''], ['']]);
    expect(f.controller.status()).toMatchObject({ on: false, meta: '1 other browser subscribed' });
  });

  it.each(['disable', 'clear'])('keeps saved state and allows retry after failed %s', async operation => {
    const sub = makeSubscription();
    const f = pushFixture({ existingSub: sub });
    await f.controller.sync();
    const run = operation === 'disable' ? f.controller.toggle : f.controller.clearAll;
    f.request.mockRejectedValueOnce(new Error('offline'));
    await run();
    expect(f.controller.status()).toMatchObject({ on: true, disabled: false, clearDisabled: false });
    expect(f.controller.status().help).toContain('could not confirm removal');
    await run();
    expect(f.controller.status()).toMatchObject({ on: false, help: '' });
    expect(sub.unsubscribe).not.toHaveBeenCalled();
  });

  it.each(['sync', 'sync error', 'subscribe', 'subscribe error', 'lookup', 'unsubscribe', 'refresh', 'clear', 'clear error'])(
    'ignores obsolete %s completion while the next account is busy', async operation => {
      const sub = makeSubscription();
      const f = pushFixture({ existingSub: sub });
      const gate = Promise.withResolvers();
      const started = Promise.withResolvers();
      const wait = () => { started.resolve(); return gate.promise; };
      const sync = operation.startsWith('sync');
      const subscribing = operation.startsWith('subscribe');
      if (subscribing) await f.verifyOff();
      if (!sync && !subscribing) await f.controller.sync();
      if (operation === 'refresh') f.setSub(null);
      if (subscribing) f.request.mockResolvedValueOnce(f.empty);
      if (operation === 'lookup') f.pushManager.getSubscription.mockImplementationOnce(wait);
      else f.request.mockImplementationOnce(wait);
      const run = sync ? f.controller.sync : operation.startsWith('clear') ? f.controller.clearAll : f.controller.toggle;
      const old = run();
      await started.promise;
      f.controller.reset();
      f.scope.id = 'second';
      await f.verifyOff();
      const permission = Promise.withResolvers();
      f.notificationApi.requestPermission.mockReturnValueOnce(permission.promise);
      const next = f.controller.toggle();
      f.repaint.mockClear();
      f.request.mockClear();
      await f.controller.toggle();
      await f.controller.clearAll();
      if (operation.endsWith('error')) gate.reject(new Error('offline'));
      else gate.resolve(operation === 'lookup' ? sub : f.saved);
      await old;
      expect(f.controller.status()).toMatchObject({ disabled: true, on: false, help: '', meta: '' });
      expect(f.request).not.toHaveBeenCalled();
      expect(f.repaint).not.toHaveBeenCalled();
      expect(sub.unsubscribe).not.toHaveBeenCalled();
      permission.resolve('default');
      await next;
    });
});

describe('closed-tab Web Push frontend controller and Settings/Inbox UI', () => {
  it('coalesces two tabs’ slow push checks and delivers a new opening once before the display deadline', async () => {
    vi.useFakeTimers();
    const env = installPushBrowser();
    const queues = new Map();
    let depth = 0, peak = 0, timeouts = 0;
    navigator.locks.request = (name, options, work = options) => {
      const subscription = name === 'gaia.buzz.subscription';
      if (subscription) peak = Math.max(peak, ++depth);
      const task = (queues.get(name) || Promise.resolve()).then(work).finally(() => {
        if (subscription) depth--;
      });
      queues.set(name, task.catch(() => {}));
      return task;
    };
    localStorage.setItem(`gaia.buzz.${encodeURIComponent(accountId)}.grant`, JSON.stringify('consent'));
    const tabs = [makeIntegratedFixture(), makeIntegratedFixture()];
    for (const tab of tabs) {
      const fetch = tab.fetchMock.getMockImplementation();
      tab.fetchMock.mockImplementation((url, options) => {
        if (url !== '/api/buzz/push') return fetch(url, options);
        return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => {
          timeouts++;
          reject(new Error('push timeout'));
        }, { once: true }));
      });
      await tab.bind();
    }
    await vi.advanceTimersByTimeAsync(180000);
    expect(timeouts).toBeGreaterThan(5);
    for (const tab of tabs) {
      tab.snapshot.checkedAt = at + 2000;
      tab.snapshot.episodes = [{ id: 'during-timeouts', kind: 'hub', source: 'Hub', rule: 'hub',
        revision: 1, affected: [], events: [], openedAt: at + 1000, alertEligible: true }];
    }
    await vi.advanceTimersByTimeAsync(15000 + 5000);
    expect(env.showNotification).toHaveBeenCalledOnce();
    expect(env.showNotification.mock.calls[0][1].data.id).toBe('during-timeouts');
    await vi.advanceTimersByTimeAsync(60000);
    expect(env.showNotification).toHaveBeenCalledOnce();
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('keeps removal accessible and delivers the next opening in the tab after expiry cleanup fails', async () => {
    const env = installPushBrowser({ existingSub: makeSubscription() });
    const f = makeIntegratedFixture({ role: 'keeper', pushSubs: [VALID_ENDPOINT] });
    const fetch = f.fetchMock.getMockImplementation();
    f.fetchMock.mockImplementation((url, options) => url === '/api/buzz/push' ? {
      ok: true, headers: { get: () => 'observed' }, json: async () => ({ accountId, publicKey: VALID_PUBLIC_KEY, maxPerUser: 8, subscriptionCount: 0, writeProtocol: 1,
        endpointHashes: [], endpointCreatedAt: {}, expiredEndpointHashes: [sha256(VALID_ENDPOINT)] })
    } : fetch(url, options));
    localStorage.setItem(`gaia.buzz.${encodeURIComponent(accountId)}.grant`, JSON.stringify('consent'));
    await f.bind();
    await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').disabled).toBe(false));
    expect(byId('buzz-settings-push-toggle').checked).toBe(false);
    expect(byId('buzz-settings-push-clear').hidden).toBe(false);
    f.snapshot.checkedAt += 1000;
    f.snapshot.episodes = [{ id: 'next', kind: 'probe', source: 'Canopy', rule: 'probe', revision: 1,
      affected: [], events: [], openedAt: f.snapshot.checkedAt, alertEligible: true }];
    env.serviceWorker.dispatchEvent(new MessageEvent('message', { origin: window.location.origin, data: { type: 'gaia-buzz-push' } }));
    await vi.waitFor(() => expect(env.showNotification).toHaveBeenCalledOnce());
    expect(env.showNotification.mock.calls[0][1].data.id).toBe('next');
    byId('buzz-settings-push-clear').click();
    await vi.waitFor(() => expect(f.serverSubs).toEqual([]));
  });

  it('keeps both switches unavailable until the existing subscription is verified', async () => {
    const env = installPushBrowser({ existingSub: makeSubscription() });
    const f = makeIntegratedFixture({ pushSubs: [VALID_ENDPOINT] });
    const status = Promise.withResolvers();
    const fetch = f.fetchMock.getMockImplementation();
    f.fetchMock.mockImplementation((url, options) => url === '/api/buzz/push' ? status.promise : fetch(url, options));
    await f.bind();
    expect(byId('buzz-monitoring-toggle').disabled).toBe(false);
    for (const prefix of ['buzz-push', 'buzz-settings-push']) {
      const toggle = byId(`${prefix}-toggle`);
      expect(toggle.disabled).toBe(true);
      expect(byId(`${prefix}-state`).textContent).toContain('Checking');
      expect(toggle.parentElement.querySelector('.switch-state').hidden).toBe(true);
      toggle.click();
    }
    expect(env.notificationApi.requestPermission).not.toHaveBeenCalled();
    status.resolve(await fetch('/api/buzz/push'));
    await vi.waitFor(() => expect(byId('buzz-push-toggle').checked).toBe(true));
    expect(byId('buzz-settings-push-toggle').disabled).toBe(false);
    byId('buzz-settings-push-toggle').click();
    await vi.waitFor(() => expect(f.serverSubs).toHaveLength(0));
    expect(env.pushManager.subscribe).not.toHaveBeenCalled();
  });

  it('disables personal controls during an incident mutation and accepts opt-out after it settles', async () => {
    const env = installPushBrowser({ existingSub: makeSubscription() });
    const f = makeIntegratedFixture({ pushSubs: [VALID_ENDPOINT] });
    await f.bind();
    await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').checked).toBe(true));
    const pause = Promise.withResolvers();
    f.fetchMock.mockReturnValueOnce(pause.promise);
    byId('buzz-monitoring-toggle').click();
    for (const prefix of ['buzz-push', 'buzz-settings-push', 'buzz-delivery', 'buzz-settings-delivery']) {
      const toggle = byId(`${prefix}-toggle`);
      expect(toggle.disabled).toBe(true);
      expect(toggle.getAttribute('aria-disabled')).toBe('true');
      toggle.click();
    }
    expect(byId('buzz-push-toggle').checked).toBe(true);
    expect(env.notificationApi.requestPermission).not.toHaveBeenCalled();
    expect(f.serverSubs).toEqual([VALID_ENDPOINT]);
    pause.resolve({ ok: true, json: async () => ({ ...f.snapshot, monitoring: false }) });
    await vi.waitFor(() => expect(byId('buzz-push-toggle').disabled).toBe(false));
    byId('buzz-push-toggle').click();
    await vi.waitFor(() => expect(f.serverSubs).toHaveLength(0));
    expect(byId('buzz-settings-push-toggle').checked).toBe(false);
  });

  it('keeps an already accepted opt-out valid when an incident write starts during endpoint lookup', async () => {
    const sub = makeSubscription();
    const env = installPushBrowser({ existingSub: sub });
    const f = makeIntegratedFixture({ pushSubs: [VALID_ENDPOINT] });
    await f.bind();
    await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').checked).toBe(true));
    const lookup = Promise.withResolvers();
    env.pushManager.getSubscription.mockReturnValueOnce(lookup.promise);
    byId('buzz-settings-push-toggle').click();
    const pause = Promise.withResolvers();
    f.fetchMock.mockReturnValueOnce(pause.promise);
    byId('buzz-monitoring-toggle').click();
    lookup.resolve(sub);
    await vi.waitFor(() => expect(f.serverSubs).toEqual([]));
    expect(byId('buzz-push-toggle').disabled).toBe(true);
    pause.resolve({ ok: true, json: async () => ({ ...f.snapshot, monitoring: false }) });
    await vi.waitFor(() => expect(byId('buzz-push-toggle').disabled).toBe(false));
    expect(byId('buzz-settings-push-toggle').checked).toBe(false);
  });

  it.each([['keeper', false], ['owner', false], ['keeper', true]])('lets an authorized %s revoke during a ledger outage (local: %s)', async (role, local) => {
    installPushBrowser({ pushManagerSupport: local, existingSub: local ? makeSubscription() : null });
    const f = makeIntegratedFixture({ role, incidentStatus: 503, pushSubs: [VALID_ENDPOINT] });
    await f.bind();
    const clear = byId('buzz-settings-push-clear');
    await vi.waitFor(() => expect(clear.hidden).toBe(false));
    expect(clear.closest('[hidden]')).toBeNull();
    expect(clear.disabled).toBe(false);
    expect(byId('buzz-settings-delivery-toggle').disabled).toBe(true);
    expect(byId('buzz-settings-push-toggle').disabled).toBe(true);
    clear.click();
    expect(clear.disabled).toBe(true);
    clear.click();
    await vi.waitFor(() => expect(clear.hidden).toBe(true));
    expect(f.serverSubs).toEqual([]);
    const writes = f.fetchMock.mock.calls.filter(([, options]) => options.method === 'DELETE');
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe('/api/buzz/push/subscriptions?writeProtocol=1');
    expect(writes[0][1].headers['X-Gaia-Buzz-Account']).toBe(encodeURIComponent(accountId));
  });

  it.each([401, 403])('keeps remote removal closed when monitoring rejects authority with %i', async incidentStatus => {
    installPushBrowser();
    const f = makeIntegratedFixture({ role: 'keeper', incidentStatus, pushSubs: [VALID_ENDPOINT] });
    await f.bind();
    expect(byId('buzz-personal-controls').hidden).toBe(true);
    byId('buzz-settings-push-clear').click();
    expect(f.fetchMock.mock.calls.some(([, options]) => options.method === 'DELETE')).toBe(false);
    expect(f.serverSubs).toEqual([VALID_ENDPOINT]);
  });

  it('updates Keeper controls on provider pruning with open-tab alerts off', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    installPushBrowser({ existingSub: makeSubscription() });
    const f = makeIntegratedFixture({ role: 'keeper', pushSubs: [VALID_ENDPOINT] });
    await f.bind();
    await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').checked).toBe(true));
    expect(byId('buzz-monitoring-controls').hidden).toBe(true);
    expect(byId('buzz-personal-controls').hidden).toBe(false);
    expect(byId('buzz-personal-controls').contains(byId('buzz-settings-delivery'))).toBe(true);
    expect(byId('buzz-settings-delivery-toggle').checked).toBe(false);
    f.serverSubs.length = 0;
    await vi.advanceTimersByTimeAsync(15000);
    await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').checked).toBe(false));
    expect(byId('buzz-push-toggle').checked).toBe(false);
  });
  it.each([['poll', 'current'], ['push', 'current'], ['poll', 'pending'], ['push', 'legacy']])(
    'elects one worker display with two tabs when %s arrives first with %s status', async (first, protocol) => {
    const env = installPushBrowser({ existingSub: makeSubscription() });
    const tabs = [makeIntegratedFixture({ pushSubs: [VALID_ENDPOINT], protocol }), makeIntegratedFixture({ pushSubs: [VALID_ENDPOINT], protocol })];
    const now = Date.now();
    localStorage.setItem(`gaia.buzz.${encodeURIComponent(accountId)}.grant`, JSON.stringify('consent'));
    for (const tab of tabs) {
      tab.snapshot.checkedAt = now - 10000;
      await tab.bind();
      tab.snapshot.checkedAt = now;
      tab.snapshot.episodes = [{ id: 'shared', rule: 'probe', kind: 'probe', source: 'Canopy', openedAt: now - 1000,
        revision: 1, affected: [], events: [], alertEligible: true }];
    }
    const message = data => env.serviceWorker.dispatchEvent(new MessageEvent('message', { origin: window.location.origin, data }));
    const listeners = {};
    const self = { registration: env.registration, addEventListener: (type, fn) => { listeners[type] = fn; },
      clients: { matchAll: async () => [{ url: 'https://gaia.test/', visibilityState: 'visible', postMessage: message }] } };
    runInNewContext(readFileSync('public/buzz-notifications.js', 'utf8'), { self, URL, Date });
    const push = () => new Promise(resolve => listeners.push({ waitUntil: resolve }));
    if (first === 'push') await push();
    else message({ type: 'gaia-buzz-push' });
    await vi.waitFor(() => expect(localStorage.getItem(`gaia.buzz.${encodeURIComponent(accountId)}.receipts`)).toContain('shared'));
    if (first === 'poll') await push();
    expect(env.showNotification).toHaveBeenCalledOnce();
    expect(env.showNotification.mock.calls[0][1].data.source).toBe('push');
  });

  it('alerts for a new incident despite a delayed push message after revocation and refreshes on resume', async () => {
    const env = installPushBrowser({ existingSub: makeSubscription() });
    const f = makeIntegratedFixture({ pushSubs: [VALID_ENDPOINT] });
    const now = Date.now();
    f.snapshot.checkedAt = now - 10000;
    localStorage.setItem(`gaia.buzz.${encodeURIComponent(accountId)}.grant`, JSON.stringify('consent'));
    await f.bind();
    const send = data => env.serviceWorker.dispatchEvent(new MessageEvent('message', { origin: window.location.origin, data }));
    await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').checked).toBe(true));
    byId('buzz-settings-push-toggle').click();
    await vi.waitFor(() => expect(f.serverSubs).toHaveLength(0));
    f.fetchMock.mockClear();
    send({ type: 'unknown' });
    window.dispatchEvent(new Event('pageshow'));
    expect(f.fetchMock).not.toHaveBeenCalled();
    f.snapshot.checkedAt = now;
    f.snapshot.episodes = [{ id: 'fresh', rule: 'probe', kind: 'probe', source: 'Canopy', openedAt: now - 1000,
      revision: 1, affected: [], events: [], alertEligible: true }];
    send({ type: 'gaia-buzz-push-displayed', at: now });
    await vi.waitFor(() => expect(localStorage.getItem(`gaia.buzz.${encodeURIComponent(accountId)}.receipts`)).toContain('fresh'));
    expect(env.showNotification).toHaveBeenCalledOnce();
    expect(env.showNotification.mock.calls[0][1].data.id).toBe('fresh');
    expect(byId('buzz-groups').textContent).toContain('Canopy');
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    expect(f.fetchMock.mock.calls.filter(([url]) => url === '/api/buzz/push')).toHaveLength(2);
  });

  it('does not open a push inbox after authorization changes during navigation', async () => {
    const env = installPushBrowser();
    const f = makeIntegratedFixture();
    await f.bind();
    f.openReports.mockImplementationOnce(async () => { f.ctx.state.auth.authenticated = false; return true; });
    env.serviceWorker.dispatchEvent(new MessageEvent('message', { origin: window.location.origin,
      data: { type: 'gaia-buzz-open', source: 'push' } }));
    await vi.waitFor(() => expect(f.openReports).toHaveBeenCalledOnce());
    expect(byId('buzz-inbox').hidden).toBe(true);
  });

  it('round-trips base64url VAPID keys cleanly', () => {
    const bytes = base64UrlToUint8Array(VALID_PUBLIC_KEY);
    expect(bytes.length).toBe(65);
    expect(bytes[0]).toBe(0x04);
    expect(uint8ArrayToBase64Url(bytes)).toBe(VALID_PUBLIC_KEY);
  });

  it('shows HTTPS and iOS Home Screen guidance when insecure or PushManager is absent', async () => {
    installPushBrowser({ secure: false });
    const f1 = makeIntegratedFixture();
    await f1.bind();
    expect(byId('buzz-settings-push-state').textContent).toBe('Unavailable');
    expect(byId('buzz-settings-push-help').textContent).toContain('HTTPS or localhost');
    expect(byId('buzz-settings-push-toggle').disabled).toBe(true);
    expect(byId('buzz-settings-push-toggle').checked).toBe(false);

    cleanups.forEach(fn => fn());
    cleanups = [];
    installPushBrowser({ secure: true, pushManagerSupport: false });
    const f2 = makeIntegratedFixture();
    await f2.bind();
    expect(byId('buzz-settings-push-state').textContent).toBe('Unavailable');
    expect(byId('buzz-settings-push-help').textContent).toContain('Home Screen');
    expect(byId('buzz-push-toggle').disabled).toBe(true);
    expect(byId('buzz-push-toggle').checked).toBe(false);
  });

  it('subscribes and unsubscribes cleanly in sync across Settings and Reports Inbox', async () => {
    const env = installPushBrowser();
    const f = makeIntegratedFixture();
    await f.bind();
    await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').disabled).toBe(false));
    expect(byId('buzz-settings-push-toggle').checked).toBe(false);
    expect(byId('buzz-push-toggle').checked).toBe(false);
    expect(byId('buzz-settings-push-state').hidden).toBe(true);

    // Enable from Settings native switch.
    byId('buzz-settings-push-toggle').click();
    await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').checked).toBe(true));
    expect(byId('buzz-push-toggle').checked).toBe(true);
    expect(byId('buzz-settings-push-state').hidden).toBe(true);
    expect(env.pushManager.subscribe).toHaveBeenCalledTimes(1);
    const subCall = f.fetchMock.mock.calls.find(([url]) => url === '/api/buzz/push/subscribe?writeProtocol=1');
    expect(subCall[1].headers['X-Gaia-Buzz-Account']).toBe(encodeURIComponent(accountId));
    expect(JSON.parse(subCall[1].body)).toEqual({ endpoint: VALID_ENDPOINT, keys: VALID_KEYS });

    // Disable from Reports Inbox disclosure native switch.
    byId('buzz-push-toggle').click();
    await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').checked).toBe(false));
    expect(byId('buzz-push-toggle').checked).toBe(false);
    expect(f.serverSubs).toEqual([]);
  });

  it('replaces mismatched VAPID key subscription and rolls back on server 409 limit', async () => {
    const oldSub = makeSubscription('https://fcm.googleapis.com/fcm/send/old-key', OTHER_PUBLIC_KEY);
    const env = installPushBrowser({ existingSub: oldSub });
    const f = makeIntegratedFixture();
    f.fetchMock.mockImplementation(async url => {
      if (url === '/api/buzz') return { ok: true, status: 200, json: async () => f.snapshot };
      if (url === '/api/buzz/push') {
        return {
          ok: true, status: 200, headers: { get: () => 'observed' },
          json: async () => ({
            accountId, timezone: 'America/Chicago', publicKey: VALID_PUBLIC_KEY,
            subscriptionCount: 8, maxPerUser: 8, endpointHashes: Array.from({ length: 8 }, (_, i) => sha256(`other-${i}`)), writeProtocol: 1
          })
        };
      }
      if (url === '/api/buzz/push/intent') return { ok: true, json: async () => ({ accountId, ticket: 'synthetic' }) };
      if (url === '/api/buzz/push/subscribe?writeProtocol=1') {
        return { ok: false, status: 409, json: async () => ({ code: 'BUZZ_PUSH_LIMIT' }) };
      }
      return { ok: true, status: 200, json: async () => f.snapshot };
    });

    await f.bind();
    await vi.waitFor(() => expect(byId('buzz-settings-push-state').textContent).toBe('8 other browsers subscribed'));
    expect(byId('buzz-settings-push-clear').hidden).toBe(false);

    byId('buzz-settings-push-toggle').click();
    await vi.waitFor(() => expect(byId('buzz-settings-push-help').textContent).toContain('limit reached'));
    expect(byId('buzz-settings-push-toggle').checked).toBe(false);
    expect(oldSub.unsubscribe).toHaveBeenCalledTimes(1);
    const createdSub = await env.pushManager.subscribe.mock.results[0].value;
    expect(createdSub.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('shows blocked state, paused note, multi-browser clear action, and handles cold push clicks with auth check', async () => {
    const existing = makeSubscription(VALID_ENDPOINT, VALID_PUBLIC_KEY);
    const env = installPushBrowser({ existingSub: existing });
    window.history.replaceState(null, '', '/?tab=tab-reports#buzz-inbox=1');
    const f = makeIntegratedFixture({
      monitoring: false,
      pushSubs: [VALID_ENDPOINT, 'https://web.push.apple.com/other-phone']
    });
    await f.bind();

    // Cold push click opened inbox after live auth check and stripped the hash.
    await vi.waitFor(() => expect(byId('buzz-inbox').hidden).toBe(false));
    expect(window.location.hash).toBe('');
    await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').checked).toBe(true));
    expect(byId('buzz-settings-push-state').textContent).toBe('Active on 2 browsers');
    expect(byId('buzz-settings-push-help').textContent).toContain('monitoring is paused');
    expect(byId('buzz-settings-push-clear').hidden).toBe(false);

    // Remove all browsers revokes server subscriptions without invalidating shared-browser PushSubscription.
    byId('buzz-settings-push-clear').click();
    await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').checked).toBe(false));
    expect(byId('buzz-settings-push-state').hidden).toBe(true);
    expect(existing.unsubscribe).not.toHaveBeenCalled();
    expect(byId('buzz-settings-push-clear').hidden).toBe(true);

    // Blocked permission shows browser-settings guidance.
    env.notificationApi.permission = 'denied';
    await syncBuzz(f.ctx);
    f.ctx.state.auth.userId = 'temp';
    await syncBuzz(f.ctx);
    f.ctx.state.auth.userId = accountId;
    await syncBuzz(f.ctx);
    expect(byId('buzz-settings-push-state').textContent).toBe('Blocked');
    expect(byId('buzz-settings-push-help').textContent).toContain('browser settings');
    expect(byId('buzz-settings-push-toggle').disabled).toBe(true);
  });

  it('cancels subscription if account switches mid-permission prompt and handles SW push messages', async () => {
    const env = installPushBrowser();
    let resolvePerm;
    env.notificationApi.requestPermission.mockReturnValueOnce(new Promise(resolve => { resolvePerm = resolve; }));
    let currentAccount = 'acct-1';
    const requestPush = vi.fn();
    const repaint = vi.fn();
    const controller = createPushController({
      win: window,
      account: () => currentAccount,
      authorized: id => id === currentAccount,
      requestPush,
      repaint
    });

    requestPush.mockResolvedValueOnce({ subscriptionCount: 0, endpointHashes: [] });
    await controller.sync();
    requestPush.mockClear();
    const enabling = controller.toggle();
    currentAccount = 'acct-2';
    resolvePerm('granted');
    await enabling;
    expect(requestPush).not.toHaveBeenCalled();
    expect(controller.status().on).toBe(false);

    // Live SW messages refresh inbox and suppress duplicate open-tab display.
    const f = makeIntegratedFixture();
    await f.bind();
    const beforeCalls = f.fetchMock.mock.calls.length;
    env.serviceWorker.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      data: { type: 'gaia-buzz-push' }
    }));
    await vi.waitFor(() => expect(f.fetchMock.mock.calls.length).toBeGreaterThan(beforeCalls));

    env.serviceWorker.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      data: { type: 'gaia-buzz-open', source: 'push' }
    }));
    await vi.waitFor(() => expect(byId('buzz-inbox').hidden).toBe(false));
  });

  it('keeps browser-level PushSubscription intact on account-scoped removal and aborts clearAll on account switch', async () => {
    const sharedSub = makeSubscription(VALID_ENDPOINT, VALID_PUBLIC_KEY);
    installPushBrowser({ existingSub: sharedSub });
    const f = makeIntegratedFixture({
      pushSubs: [VALID_ENDPOINT, 'https://web.push.apple.com/my-own-phone']
    });
    await f.bind();
    await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').checked).toBe(true));
    expect(byId('buzz-settings-push-state').textContent).toBe('Active on 2 browsers');

    // Single-browser unsubscribe removes only server record, leaving shared browser endpoint reusable.
    byId('buzz-push-toggle').click();
    await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').checked).toBe(false));
    expect(byId('buzz-settings-push-state').textContent).toBe('1 other browser subscribed');
    expect(sharedSub.unsubscribe).not.toHaveBeenCalled();

    // Remove all my browsers removes remaining server records and leaves shared browser untouched.
    byId('buzz-settings-push-clear').click();
    await vi.waitFor(() => expect(byId('buzz-settings-push-state').hidden).toBe(true));
    expect(f.serverSubs).toEqual([]);
    expect(sharedSub.unsubscribe).not.toHaveBeenCalled();

    // Account switch immediately before DELETE prevents revoking the new account.
    let currentAccount = 'acct-a';
    const requestPush = vi.fn();
    const controller = createPushController({
      win: window,
      account: () => currentAccount,
      authorized: id => id === currentAccount,
      requestPush,
      repaint: () => { currentAccount = 'acct-b'; }
    });
    await controller.clearAll();
    expect(requestPush).not.toHaveBeenCalled();
  });
});
