import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';
import { bindBuzz, syncBuzz } from '../../public/app/features/buzz/index.js';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';
import { APP_SHELL_READY_EVENT } from '../../public/app/core/loading-splash.js';
import { init as initTabs, openMonitoringReports, switchTab } from '../../public/app/features/core/tab-url-controller.js';
import * as settings from '../../public/app/features/settings/state.js';
import { init as initBaseline } from '../../public/app/features/settings/baseline.js';
import { appState, createInitialAppState } from '../../public/app/app-state.js';

const report = readFileSync('public/html/06-tab-report.html', 'utf8');
const byId = id => document.getElementById(id);
const receipts = 'gaia.buzz.keeper.receipts';
const tick = () => vi.advanceTimersByTimeAsync(0);
let lifecycle;

afterEach(() => {
  lifecycle.abort();
  appState.settingsDiscardConfirmInFlight = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.className = '';
  document.body.replaceChildren();
  history.replaceState(null, '', '/');
});

async function setup({ boot = false, push } = {}) {
  vi.useFakeTimers();
  lifecycle = new AbortController();
  const confirm = Promise.withResolvers();
  const dialog = vi.fn(() => confirm.promise);
  const showNotification = vi.fn(async () => {});
  const registration = { active: {}, showNotification, pushManager: push?.manager };
  const worker = Object.assign(new EventTarget(), { register: async () => registration, getRegistration: async () => registration });
  vi.stubGlobal('navigator', { serviceWorker: worker, locks: push?.locks || { request: (_, options, run = options) => run() } });
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('Notification', { permission: 'granted', requestPermission: vi.fn(async () => 'granted') });
  localStorage.setItem('gaia.buzz.keeper.grant', JSON.stringify('synthetic'));
  localStorage.setItem(receipts, JSON.stringify([{ id: 'second', at: Date.now() }]));
  document.body.innerHTML = `${boot ? '<section id="app-loading-splash"></section>' : ''}
    <button class="tab-btn active" data-tab="tab-settings">Settings</button>
    <button class="tab-btn" data-tab="tab-reports">Reports</button>
    <button class="tab-btn" data-tab="tab-overview">Overview</button>
    <section class="tab-pane active" id="tab-settings"><form id="config-form"><input id="draft"></form></section>
    <section class="tab-pane" id="tab-overview"></section>${report}`;
  if (boot) history.replaceState(null, '', '/?tab=tab-settings#buzz-inbox=1');
  if (push) {
    const template = document.createElement('template');
    template.innerHTML = readFileSync('public/html/09-tab-settings-shell-setup-dashboard.html', 'utf8');
    byId('tab-settings').append(template.content.querySelector('#buzz-monitoring-controls'));
  }
  const incident = (id, openedAt) => ({ id, openedAt, kind: 'hub', source: 'Hub', rule: id, affected: [],
    revision: 1, events: [{ at: openedAt, text: 'Timeout' }], alertEligible: true });
  const snapshot = { accountId: 'keeper', timezone: 'UTC', epoch: 'run', monitoring: true, coverage: 'available',
    checkedAt: 10, episodes: [incident('first', 5), incident('second', 8)], mutes: [] };
  const reads = vi.fn(async () => ({ ok: true, json: async () => structuredClone(snapshot) }));
  const state = createInitialAppState();
  state.auth = { authenticated: true, enabled: true, userId: 'keeper', role: 'owner' };
  const ctx = { state, deps: { window, document, showConfirmDialog: dialog, confirmDiscardSettingsChanges: settings.confirmDiscardSettingsChanges,
    fetch: (path, options) => path === '/api/buzz' ? reads() : push ? push.fetch(path, options) : { ok: true, json: async () => ({
      accountId: 'keeper', publicKey: null, endpointHashes: [], subscriptionCount: 0, maxPerUser: 8, writeProtocol: 1
    }) } } };
  const decision = state.experimentalFeatures = { identity: experimentalIdentityKey(ctx), authorityVerified: true,
    features: { keeper_ai: false, blue_whale: false, monitoring_incidents: true } };
  settings.init(ctx);
  initTabs(ctx);
  settings.markSettingsFormClean('systemEngine');
  byId('draft').value = 'unsaved';
  const openReports = vi.fn(openMonitoringReports);
  await bindBuzz(ctx, { openReports }, { signal: lifecycle.signal });
  const click = (data = { source: 'push' }) => worker.dispatchEvent(new MessageEvent('message', {
    origin: location.origin, data: { type: 'gaia-buzz-open', ...data }
  }));
  function recheck(ready) {
    decision.authorityVerified = ready;
    return syncBuzz(ctx, { checking: !ready });
  }
  return { click, confirm, dialog, openReports, recheck, reads, snapshot, showNotification, incident, state, decision, ctx };
}

it.each(['subscribe', 'unsubscribe', 'subscriptions'])('retires %s preparation across freeze and resume', async operation => {
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('crypto', webcrypto);
  const endpoint = 'https://web.push.apple.com/synthetic';
  const hash = createHash('sha256').update(endpoint).digest('hex');
  const sub = { endpoint, options: { applicationServerKey: new Uint8Array([1, 2, 3]) },
    toJSON: () => ({ endpoint, keys: { auth: 'fixture', p256dh: 'fixture' } }), unsubscribe: vi.fn(async () => true) };
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let local = operation === 'subscribe' ? null : sub;
  const manager = { getSubscription: async () => local, subscribe: vi.fn(async () => { local = sub; return sub; }) };
  const hashes = operation === 'subscribe' ? [] : operation === 'unsubscribe' ? [hash] : [hash, 'd'.repeat(64)];
  let reads = 0;
  const fetch = vi.fn(async (path, options) => {
    if (path.endsWith('/intent')) {
      started.resolve(options);
      await gate.promise;
      return { ok: true, json: async () => ({ accountId: 'keeper', ticket: 'stale' }) };
    }
    const revision = `view-${++reads}`;
    return { ok: true, headers: { get: () => revision }, json: async () => ({ accountId: 'keeper', writeProtocol: 1,
      publicKey: 'AQID', endpointHashes: hashes, subscriptionCount: hashes.length, maxPerUser: 8 }) };
  });
  const f = await setup({ push: { manager, fetch } });
  window.Notification.requestPermission.mockResolvedValue('granted');
  await vi.waitFor(() => expect(byId('buzz-push-toggle').disabled).toBe(false));
  const original = `view-${reads}`;
  byId(operation === 'subscriptions' ? 'buzz-push-clear' : 'buzz-push-toggle').click();
  f.confirm.resolve(true);
  const prepared = await started.promise;
  expect(JSON.parse(prepared.body).operation).toBe(operation);
  expect(prepared.headers['X-Gaia-Buzz-Revision']).toBe(original);
  document.dispatchEvent(new Event('freeze'));
  document.dispatchEvent(new Event('resume'));
  gate.resolve();
  await tick();
  expect(prepared.signal.aborted).toBe(true);
  expect(fetch.mock.calls.filter(([, options]) => options.method !== 'GET')).toHaveLength(1);
  expect(manager.subscribe).toHaveBeenCalledTimes(Number(operation === 'subscribe'));
  expect(sub.unsubscribe).toHaveBeenCalledTimes(Number(operation === 'subscribe'));
});

function pushStatusReply(revision, hashes = ['d'.repeat(64)]) {
  return { ok: true, headers: { get: () => revision }, json: async () => ({ accountId: 'keeper', writeProtocol: 1,
    publicKey: 'AQID', endpointHashes: hashes, subscriptionCount: hashes.length, maxPerUser: 8 }) };
}

it('waits for a verified revision before offering removal after an initial status failure', async () => {
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('crypto', webcrypto);
  const fetch = vi.fn(async () => pushStatusReply('new-binding')).mockRejectedValueOnce(new Error('offline'));
  const f = await setup({ push: { manager: { getSubscription: async () => null }, fetch } });
  await tick();
  const clear = byId('buzz-push-clear');
  expect(clear.disabled).toBe(true);
  expect(byId('buzz-push-toggle').disabled).toBe(true);
  expect(byId('buzz-settings-push-clear').disabled).toBe(true);
  expect(byId('buzz-settings-push-toggle').disabled).toBe(true);
  clear.click();
  expect(f.dialog).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(15000);
  expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(['GET', 'GET']);
  expect(clear.disabled).toBe(false);
  clear.click();
  f.confirm.resolve(true);
  await tick();
  expect(f.dialog).toHaveBeenCalledOnce();
  expect(fetch.mock.calls.at(-1)[1].headers['X-Gaia-Buzz-Revision']).toBe('new-binding');
});

it('retains the displayed account observation for confirmed opt-out after a failed poll only in that lifetime', async () => {
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('crypto', webcrypto);
  const fetch = vi.fn(async url => url.endsWith('/intent')
    ? { ok: true, json: async () => ({ accountId: 'keeper', ticket: 'current' }) }
    : pushStatusReply('cleared', [])).mockResolvedValueOnce(pushStatusReply('verified')).mockRejectedValueOnce(new Error('offline'));
  const f = await setup({ push: { manager: { getSubscription: async () => null }, fetch } });
  await tick();
  await vi.advanceTimersByTimeAsync(15000);
  const clear = byId('buzz-push-clear');
  expect(clear.disabled).toBe(false);
  expect(byId('buzz-push-toggle').disabled).toBe(true);
  clear.click();
  f.confirm.resolve(true);
  await tick();
  expect(fetch.mock.calls[2][1].headers['X-Gaia-Buzz-Revision']).toBe('verified');
  expect(fetch.mock.calls.map(([, opts]) => opts.method)).toEqual(['GET', 'GET', 'POST', 'DELETE']);
  fetch.mockRejectedValueOnce(new Error('offline'));
  document.dispatchEvent(new Event('freeze'));
  document.dispatchEvent(new Event('resume'));
  await tick();
  expect(clear.disabled).toBe(true);
  clear.click();
  expect(f.dialog).toHaveBeenCalledOnce();
});

it.each([401, 403, 404])('does not carry an old observation through an account or feature refusal (%i)', async status => {
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('crypto', webcrypto);
  const denied = { ok: false, status, headers: { get: () => 'denied' },
    json: async () => ({ code: status === 404 ? 'BUZZ_DISABLED' : 'BUZZ_FORBIDDEN' }) };
  const fetch = vi.fn().mockResolvedValueOnce(pushStatusReply('verified'))
    .mockResolvedValueOnce(denied).mockResolvedValueOnce(pushStatusReply('fresh'));
  const f = await setup({ push: { manager: { getSubscription: async () => null }, fetch } });
  await tick();
  expect(byId('buzz-push-clear').disabled).toBe(false);
  await vi.advanceTimersByTimeAsync(15000);
  expect(byId('buzz-push-clear').disabled).toBe(true);
  byId('buzz-push-clear').click();
  expect(f.dialog).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(15000);
  expect(byId('buzz-push-clear').disabled).toBe(false);
  expect(fetch.mock.calls.map(([, opts]) => opts.method)).toEqual(['GET', 'GET', 'GET']);
  fetch.mockResolvedValueOnce(denied);
  await vi.advanceTimersByTimeAsync(15000);
  fetch.mockRejectedValueOnce(new Error('offline'));
  await vi.advanceTimersByTimeAsync(15000);
  expect(byId('buzz-settings-push-clear').disabled).toBe(true);
  expect(byId('buzz-push-toggle').disabled).toBe(true);
  byId('buzz-settings-push-clear').click();
  expect(f.dialog).not.toHaveBeenCalled();
});

it.each(['preparation', 'change'])('requires fresh status after Monitoring is disabled during %s', async phase => {
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('crypto', webcrypto);
  const fetch = vi.fn(async url => {
    if (url.endsWith('/push')) return pushStatusReply('verified');
    if (phase === 'change' && url.endsWith('/intent')) return { ok: true, json: async () => ({ accountId: 'keeper', ticket: 'first' }) };
    return { ok: false, status: 404, headers: { get: () => 'denied' }, json: async () => ({ code: 'BUZZ_DISABLED' }) };
  });
  const f = await setup({ push: { manager: { getSubscription: async () => null }, fetch } });
  await tick();
  const clear = byId('buzz-push-clear');
  clear.click();
  f.confirm.resolve(true);
  await tick();
  expect(clear.disabled).toBe(true);
  expect(byId('buzz-push-toggle').disabled).toBe(true);
  clear.click();
  expect(f.dialog).toHaveBeenCalledOnce();
  expect(fetch.mock.calls.filter(([, opts]) => opts.method === 'DELETE')).toHaveLength(Number(phase === 'change'));
  await vi.advanceTimersByTimeAsync(15000);
  expect(clear.disabled).toBe(false);
});

it('does not revive a pre-disable confirmation after a fresh re-enable poll', async () => {
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('crypto', webcrypto);
  const fetch = vi.fn().mockResolvedValueOnce(pushStatusReply('original'))
    .mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ code: 'BUZZ_DISABLED' }) })
    .mockResolvedValueOnce(pushStatusReply('new'))
    .mockResolvedValueOnce({ ok: true, json: async () => ({ accountId: 'keeper', ticket: 'confirmed' }) })
    .mockResolvedValueOnce(pushStatusReply('cleared', []));
  const f = await setup({ push: { manager: { getSubscription: async () => null }, fetch } });
  await tick();
  byId('buzz-push-clear').click();
  await vi.advanceTimersByTimeAsync(30000);
  f.confirm.resolve(true);
  await tick();
  expect(fetch.mock.calls.map(([, opts]) => opts.method)).toEqual(['GET', 'GET', 'GET']);
  expect(f.dialog).toHaveBeenCalledOnce();
  const clear = byId('buzz-push-clear');
  expect(clear.disabled).toBe(false);
  const fresh = Promise.withResolvers();
  f.dialog.mockReturnValueOnce(fresh.promise);
  clear.click();
  expect(f.dialog).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledTimes(3);
  fresh.resolve(true);
  await tick();
  expect(fetch.mock.calls[3][1].headers['X-Gaia-Buzz-Revision']).toBe('new');
  expect(fetch.mock.calls.slice(3).map(([, opts]) => opts.method)).toEqual(['POST', 'DELETE']);
  expect(clear.hidden).toBe(true);
});

it.each(['pending', 'legacy'])('does not restore a revision from before a %s restriction on a failed refresh', async mode => {
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('crypto', webcrypto);
  const restricted = pushStatusReply('delivery-only');
  const status = await restricted.json();
  restricted.json = async () => ({ ...status, writePending: mode === 'pending', writeProtocol: mode === 'legacy' ? undefined : 1 });
  const fetch = vi.fn().mockResolvedValueOnce(pushStatusReply('original')).mockResolvedValueOnce(restricted)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ok: false, status: 503, headers: { get: () => 'fresh' }, json: async () => ({}) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ accountId: 'keeper', ticket: 'new' }) })
    .mockResolvedValueOnce(pushStatusReply('cleared', []));
  const f = await setup({ push: { manager: { getSubscription: async () => null }, fetch } });
  await tick();
  const clear = byId('buzz-settings-push-clear');
  expect(clear.disabled).toBe(false);
  for (let poll = 0; poll < 2; poll++) {
    await vi.advanceTimersByTimeAsync(15000);
    expect(clear.disabled).toBe(true);
    expect(byId('buzz-push-clear').disabled).toBe(true);
    clear.click();
    expect(f.dialog).not.toHaveBeenCalled();
  }
  await vi.advanceTimersByTimeAsync(15000);
  expect(clear.disabled).toBe(false);
  expect(byId('buzz-settings-push-toggle').disabled).toBe(true);
  clear.click();
  f.confirm.resolve(true);
  await tick();
  expect(fetch.mock.calls.at(-2)[1].headers['X-Gaia-Buzz-Revision']).toBe('fresh');
  expect(fetch.mock.calls.map(([, opts]) => opts.method)).toEqual(['GET', 'GET', 'GET', 'GET', 'POST', 'DELETE']);
});

it('cancelling a separate removal does not repin the older enrollment during stalled cleanup', async () => {
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('crypto', webcrypto);
  const cleanup = Promise.withResolvers();
  const endpoint = 'https://web.push.apple.com/original';
  let local = { endpoint, options: { applicationServerKey: new Uint8Array([4]) }, unsubscribe: () => cleanup.promise };
  const manager = {
    getSubscription: async () => local,
    subscribe: async options => {
      const replacement = 'https://web.push.apple.com/replacement';
      local = { endpoint: replacement, options, unsubscribe: async () => true,
        toJSON: () => ({ endpoint: replacement, keys: { auth: 'fixture', p256dh: 'fixture' } }) };
      return local;
    }
  };
  const fetch = vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ code: 'BUZZ_PUSH_STALE' }) }))
    .mockResolvedValueOnce(pushStatusReply('before')).mockResolvedValueOnce(pushStatusReply('after-opt-out'))
    .mockResolvedValueOnce(pushStatusReply('cleanup-check'));
  const f = await setup({ push: { manager, fetch } });
  window.Notification.requestPermission.mockResolvedValue('granted');
  await vi.waitFor(() => expect(byId('buzz-push-toggle').disabled).toBe(false));
  byId('buzz-push-toggle').click();
  await vi.advanceTimersByTimeAsync(10000);
  byId('buzz-push-clear').click();
  expect(f.dialog).toHaveBeenCalledOnce();
  f.confirm.resolve(false);
  await tick();
  cleanup.resolve(true);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
  const [url, intent] = fetch.mock.calls.at(-1);
  expect(url).toBe('/api/buzz/push/intent');
  expect(intent.headers['X-Gaia-Buzz-Revision']).toBe('before');
  expect(JSON.parse(intent.body).operation).toBe('subscribe');
});

it('pins the displayed revision while a newer poll is still checking browser ownership', async () => {
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('crypto', webcrypto);
  const lookup = Promise.withResolvers();
  const manager = { getSubscription: vi.fn().mockResolvedValueOnce(null).mockReturnValueOnce(lookup.promise) };
  const fetch = vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ code: 'BUZZ_PUSH_STALE' }) }))
    .mockResolvedValueOnce(pushStatusReply('one')).mockResolvedValueOnce(pushStatusReply('two', ['d'.repeat(64), 'e'.repeat(64)]));
  const f = await setup({ push: { manager, fetch } });
  await tick();
  await vi.advanceTimersByTimeAsync(15000);
  expect(manager.getSubscription).toHaveBeenCalledTimes(2);
  expect(byId('buzz-push-state').textContent).toContain('1 other browser');
  byId('buzz-push-clear').click();
  expect(f.dialog).toHaveBeenCalledOnce();
  lookup.resolve(null);
  await tick();
  expect(byId('buzz-push-state').textContent).toContain('2 other browsers');
  f.confirm.resolve(true);
  await tick();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch.mock.calls[2][1].headers['X-Gaia-Buzz-Revision']).toBe('one');
});

it('can confirm account removal after the first verified server read but failed local lookup', async () => {
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('crypto', webcrypto);
  const manager = { getSubscription: async () => { throw new Error('browser unavailable'); } };
  const fetch = vi.fn(async url => url.endsWith('/intent')
    ? { ok: true, json: async () => ({ accountId: 'keeper', ticket: 'confirmed' }) }
    : pushStatusReply('cleared', [])).mockResolvedValueOnce(pushStatusReply('verified-account'));
  const f = await setup({ push: { manager, fetch } });
  await tick();
  const clear = byId('buzz-push-clear');
  expect(clear.disabled).toBe(false);
  expect(byId('buzz-push-toggle').disabled).toBe(true);
  clear.click();
  f.confirm.resolve(true);
  await tick();
  expect(fetch.mock.calls[1][1].headers['X-Gaia-Buzz-Revision']).toBe('verified-account');
  expect(fetch.mock.calls.map(([, opts]) => opts.method)).toEqual(['GET', 'POST', 'DELETE']);
  expect(clear.hidden).toBe(true);
});

it.each(['incident', 'feature'].flatMap(source => [true, false].map(late => [source, late])))(
  'retires the ticket on definitive %s denial, including late replies: %s', async (source, late) => {
    vi.stubGlobal('PushManager', {});
    vi.stubGlobal('crypto', webcrypto);
    const reply = Promise.withResolvers();
    const fetch = vi.fn(async () => pushStatusReply('verified'))
      .mockResolvedValueOnce(pushStatusReply('initial'))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ accountId: 'keeper', ticket: 'issued' }) })
      .mockReturnValueOnce(reply.promise);
    const f = await setup({ push: { fetch, manager: { getSubscription: async () => null } } });
    await tick();
    byId('buzz-push-clear').click();
    f.confirm.resolve(true);
    await tick();
    expect(fetch.mock.calls.at(-1)[1].method).toBe('DELETE');
    if (!late) {
      fetch.mockRejectedValueOnce(new Error('offline'));
      reply.reject(new Error('lost'));
    }
    await tick();
    if (source === 'feature') {
      f.decision.features.monitoring_incidents = false;
      await syncBuzz(f.ctx);
    } else {
      f.reads.mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({}) });
      f.click();
      await tick();
    }
    if (late) reply.reject(new Error('lost'));
    await tick();
    fetch.mockClear();
    f.decision.features.monitoring_incidents = true;
    await syncBuzz(f.ctx);
    await tick();
    expect(fetch.mock.calls.map(([, o]) => o.method)).toEqual(['GET']);
    expect(byId('buzz-push-help').textContent).toContain('every browser');
  });

it.each(['before rollback', 'during cleanup'].flatMap(phase =>
  ['status', 'stamped error', 'offline then status'].map(outcome => [phase, outcome])))(
  'refreshes the account after suspension %s without reentering the lock: %s', async (phase, outcome) => {
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('crypto', webcrypto);
  const cleanup = Promise.withResolvers(), resumed = Promise.withResolvers();
  const interrupted = Promise.withResolvers();
  const endpoint = 'https://web.push.apple.com/stalled';
  let local = null, returning = false;
  const manager = { getSubscription: vi.fn(async () => local), subscribe: async options => {
    local = { endpoint, options, toJSON: () => ({ endpoint, keys: { auth: 'fixture', p256dh: 'fixture' } }),
      unsubscribe: () => cleanup.promise };
    return local;
  } };
  const fetch = vi.fn(async (url, options) => {
    if (url.endsWith('/intent')) return { ok: true, json: async () => ({ accountId: 'keeper', ticket: 'admitted', settled: true }) };
    if (options.method === 'DELETE') return pushStatusReply('cleared', []);
    if (options.method === 'POST') return interrupted.promise;
    if (returning) return resumed.promise;
    if (options.headers['X-Gaia-Buzz-Delivery'] === '0') throw new Error('receipt unavailable');
    return pushStatusReply('before');
  });
  const f = await setup({ push: { manager, fetch } });
  window.Notification.requestPermission.mockResolvedValue('granted');
  await tick();
  let held = false;
  navigator.locks.request = vi.fn(async (_key, _options, work) => {
    if (held) throw new Error('already locked');
    held = true;
    try { return await work(); } finally { held = false; }
  });
  byId('buzz-push-toggle').click();
  await vi.waitFor(() => expect(fetch.mock.calls.at(-1)[0]).toContain('/subscribe?'));
  const clear = byId('buzz-push-clear');
  const late = phase === 'before rollback';
  if (!late) {
    interrupted.reject(new Error('interrupted'));
    await vi.advanceTimersByTimeAsync(10000);
  }
  expect(clear.disabled).toBe(late);
  if (!late) clear.click();
  expect(f.dialog).toHaveBeenCalledTimes(Number(!late));
  const before = fetch.mock.calls.length;
  const lookups = manager.getSubscription.mock.calls.length;
  returning = true;
  document.dispatchEvent(new Event('freeze'));
  document.dispatchEvent(new Event('resume'));
  f.confirm.resolve(true);
  await tick();
  if (late) {
    interrupted.reject(new Error('interrupted'));
    await vi.advanceTimersByTimeAsync(10000);
  }
  expect(clear.disabled).toBe(true);
  expect(fetch.mock.calls.at(-1)[1].method).toBe('GET');
  const offline = outcome === 'offline then status';
  if (offline) resumed.reject(new Error('offline'));
  else if (outcome === 'stamped error') {
    resumed.resolve({ ok: false, status: 503, headers: { get: () => 'fresh' }, json: async () => ({ code: 'BUZZ_UNAVAILABLE' }) });
  } else resumed.resolve(pushStatusReply('fresh'));
  await tick();
  expect(clear.disabled).toBe(offline);
  if (offline) clear.click();
  expect(f.dialog).toHaveBeenCalledTimes(Number(!late));
  if (offline) {
    fetch.mockResolvedValueOnce(pushStatusReply('fresh'));
    await vi.advanceTimersByTimeAsync(15000);
  }
  expect(clear.disabled).toBe(false);
  expect(held).toBe(true);
  // An early resume attempted a status read before rollback was known to
  // be stalled. Only the rollback itself needs one more ownership lookup.
  expect(navigator.locks.request).toHaveBeenCalledTimes(late ? 2 : 1);
  expect(manager.getSubscription).toHaveBeenCalledTimes(lookups + Number(late));
  const refreshes = fetch.mock.calls.slice(before).map(([, opts]) => opts.method);
  expect(refreshes).toEqual([...(late ? ['POST'] : []), 'GET', ...(offline ? ['GET'] : [])]);
  expect(fetch.mock.calls.filter(([, opts]) => opts.method === 'DELETE')).toHaveLength(0);
  clear.click();
  await tick();
  expect(f.dialog).toHaveBeenCalledTimes(late ? 1 : 2);
  expect(fetch.mock.calls.at(-2)[1].headers['X-Gaia-Buzz-Revision']).toBe('fresh');
  expect(fetch.mock.calls.filter(([, opts]) => opts.method === 'DELETE')).toHaveLength(1);
  expect(clear.hidden).toBe(true);
  expect(held).toBe(true);
  cleanup.resolve(true);
  await tick();
  expect(held).toBe(false);
});

it.each(['permission recheck', 'confirmation poll'])('keeps the pinned revision across a %s', async phase => {
  vi.stubGlobal('PushManager', {});
  vi.stubGlobal('crypto', webcrypto);
  const enroll = phase === 'permission recheck';
  const permission = Promise.withResolvers();
  const endpoint = 'https://web.push.apple.com/synthetic';
  let local = null, reads = 0;
  const sub = { endpoint, options: { applicationServerKey: Uint8Array.of(1, 2, 3) },
    toJSON: () => ({ endpoint, keys: { auth: 'fixture', p256dh: 'fixture' } }),
    unsubscribe: vi.fn(async () => { local = null; return true; }) };
  const manager = { getSubscription: async () => local, subscribe: vi.fn(async () => { local = sub; return sub; }) };
  const fetch = vi.fn(async (path, options) => {
    if (options.method !== 'GET') return { ok: false, status: 409, json: async () => ({ code: 'BUZZ_PUSH_STALE' }) };
    const stamp = `view-${++reads}`;
    return { ok: true, headers: { get: name => name === 'X-Gaia-Buzz-Revision' ? stamp : null },
      json: async () => ({ accountId: 'keeper', writeProtocol: 1, publicKey: 'AQID',
        endpointHashes: ['a'.repeat(64)], subscriptionCount: 1, maxPerUser: 8 }) };
  });
  const f = await setup({ push: { manager, fetch } });
  window.Notification.requestPermission.mockReturnValueOnce(permission.promise);
  const button = byId(enroll ? 'buzz-push-toggle' : 'buzz-push-clear');
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  const clicked = reads;
  button.click();
  if (enroll) {
    await f.recheck(false);
    await f.recheck(true);
    permission.resolve('granted');
  } else {
    await vi.advanceTimersByTimeAsync(15000);
    f.confirm.resolve(true);
  }
  await vi.waitFor(() => expect(fetch.mock.calls.some(([path]) => path.endsWith('/intent'))).toBe(true));
  await vi.waitFor(() => expect(sub.unsubscribe).toHaveBeenCalledTimes(Number(enroll)));
  // The focus check invalidated the old display. The next ordinary poll
  // can restore the control without retrying the rejected change.
  if (enroll) await vi.advanceTimersByTimeAsync(15000);
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  expect(reads).toBeGreaterThan(clicked);
  const changes = fetch.mock.calls.filter(([, options]) => options.method !== 'GET');
  expect(changes.map(([path]) => path)).toEqual(['/api/buzz/push/intent']);
  expect(changes[0][1].headers['X-Gaia-Buzz-Revision']).toBe(`view-${clicked}`);
  expect(JSON.parse(changes[0][1].body).operation).toBe(enroll ? 'subscribe' : 'subscriptions');
  expect(sub.unsubscribe).toHaveBeenCalledTimes(Number(enroll));
});

it.each([true, false])('hides a previous On=%s in both panels until the same account is verified again', async wasOn => {
  vi.stubGlobal('PushManager', {});
  vi.stubGlobal('crypto', webcrypto);
  const endpoint = 'https://push.invalid/existing';
  const manager = { getSubscription: async () => ({ endpoint, options: { applicationServerKey: Uint8Array.of(1, 2, 3).buffer } }) };
  const status = Promise.withResolvers();
  let saved = wasOn;
  const fetch = vi.fn(async () => {
    if (saved !== wasOn) await status.promise;
    return { ok: true, headers: { get: () => 'observed' }, json: async () => ({ accountId: 'keeper', publicKey: 'AQID', subscriptionCount: Number(saved),
      maxPerUser: 8, writeProtocol: 1, endpointHashes: saved ? [createHash('sha256').update(endpoint).digest('hex')] : [] }) };
  });
  const f = await setup({ push: { manager, fetch } });
  const controls = ['buzz-push', 'buzz-settings-push'];
  await vi.waitFor(() => expect(byId('buzz-push-toggle').disabled).toBe(false));
  for (const prefix of controls) expect(byId(`${prefix}-toggle`).checked).toBe(wasOn);
  await f.recheck(false);
  saved = !wasOn;
  await f.recheck(true);
  expect(byId('buzz-monitoring-toggle').disabled).toBe(false);
  for (const prefix of controls) {
    const toggle = byId(`${prefix}-toggle`);
    expect(toggle.disabled).toBe(true);
    expect(toggle.checked).toBe(false);
    expect(byId(`${prefix}-state`).textContent).toContain('Checking');
    expect(toggle.parentElement.querySelector('.switch-state').hidden).toBe(true);
    toggle.click();
  }
  expect(window.Notification.requestPermission).not.toHaveBeenCalled();
  expect(fetch.mock.calls.some(([, opts]) => opts?.method === 'POST')).toBe(false);
  status.resolve();
  await vi.waitFor(() => expect(byId('buzz-settings-push-toggle').disabled).toBe(false));
  for (const prefix of controls) expect(byId(`${prefix}-toggle`).checked).toBe(!wasOn);
});

it.each(['disabled', 'changed account', 'rotated key', 'reused', 'same account', 'denial before receipt', 'newer endpoint', 'unverified', 'returned before receipt'])(
  'reconciles an interrupted push enrollment through syncBuzz: %s', async mode => {
    vi.stubGlobal('PushManager', {});
    vi.stubGlobal('crypto', webcrypto);
    const receipt = Promise.withResolvers(), submitted = Promise.withResolvers();
    const endpoint = 'https://push.invalid/synthetic';
    const hash = createHash('sha256').update(endpoint).digest('hex');
    let locked = false, saved = false, publicKey = 'AQID';
    const sub = { endpoint, options: { applicationServerKey: Uint8Array.of(1, 2, 3).buffer },
      toJSON: () => ({ endpoint, keys: { p256dh: 'synthetic', auth: 'test' } }),
      unsubscribe: vi.fn(async () => { local = null; return locked; }) };
    let local = mode === 'reused' ? sub : null;
    const newer = { ...sub, endpoint: 'https://push.invalid/newer', unsubscribe: vi.fn() };
    const manager = { getSubscription: async () => local, subscribe: vi.fn(async () => { local = sub; return sub; }) };
    let queue = Promise.resolve();
    const locks = { request: (_, options, run = options) => {
      const work = queue.then(async () => { locked = true; try { return await run(); } finally { locked = false; } });
      queue = work.catch(() => {});
      return work;
    } };
    const fetch = vi.fn(async path => {
      if (path.endsWith('/intent')) return { ok: true, headers: { get: () => 'observed' }, json: async () => ({ accountId: 'keeper', ticket: 'synthetic', settled: true }) };
      if (path.endsWith('/subscribe?writeProtocol=1')) { saved = true; submitted.resolve(); await receipt.promise; }
      return { ok: true, headers: { get: () => 'observed' }, json: async () => ({ accountId: 'keeper', publicKey, endpointHashes: saved ? [hash] : [],
        subscriptionCount: Number(saved), maxPerUser: 8, writeProtocol: 1 }) };
    });
    const f = await setup({ push: { manager, locks, fetch } });
    await tick();
    byId('buzz-push-toggle').click();
    await submitted.promise;
    expect(saved).toBe(true);
    await f.recheck(false);
    const subscription = fetch.mock.calls.find(([path]) => path.endsWith('/subscribe?writeProtocol=1'));
    expect(subscription[1].signal.aborted).toBe(true);
    const interrupted = ['unverified', 'returned before receipt', 'newer endpoint'].includes(mode);
    if (interrupted) await syncBuzz(f.ctx);
    if (!['denial before receipt', 'returned before receipt'].includes(mode)) { receipt.resolve(); await tick(); }
    const rolledBack = ['unverified', 'newer endpoint'].includes(mode);
    expect(sub.unsubscribe).toHaveBeenCalledTimes(Number(rolledBack));
    if (interrupted) await f.recheck(false);
    if (mode === 'newer endpoint') local = newer;
    if (mode === 'changed account') f.state.auth.userId = 'different';
    else if (mode === 'rotated key') publicKey = 'BAUG';
    else if (!['same account', 'unverified', 'returned before receipt'].includes(mode)) f.decision.features.monitoring_incidents = false;
    await f.recheck(true);
    receipt.resolve();
    await tick();
    await queue;
    await tick();
    const keep = ['same account', 'returned before receipt'].includes(mode);
    expect(byId('buzz-push-toggle').checked).toBe(keep);
    expect(byId('buzz-push-help').textContent.includes('Turn on Web Push again')).toBe(['unverified', 'rotated key'].includes(mode));
    if (mode === 'same account') {
      f.decision.features.monitoring_incidents = false;
      await syncBuzz(f.ctx);
    }
    await tick();
    const retire = !keep && mode !== 'reused';
    expect(sub.unsubscribe).toHaveBeenCalledTimes(Number(retire));
    expect(await Promise.all(sub.unsubscribe.mock.results.map(result => result.value))).toEqual(retire ? [true] : []);
    expect(newer.unsubscribe).not.toHaveBeenCalled();
    expect(manager.subscribe).toHaveBeenCalledTimes(Number(mode !== 'reused'));
    expect(fetch.mock.calls.filter(([path]) => path.endsWith('/subscribe?writeProtocol=1'))).toHaveLength(1);
  });

it('does not start routing on the ten-second splash failsafe before real startup', async () => {
  const f = await setup({ boot: true });
  await vi.advanceTimersByTimeAsync(10000);
  byId('app-loading-splash').dataset.state = 'failed';
  document.body.classList.add('app-shell-ready');
  await tick();
  expect(f.dialog).not.toHaveBeenCalled();
  window.dispatchEvent(new Event(APP_SHELL_READY_EVENT));
  await tick();
  expect(f.dialog).toHaveBeenCalledOnce();
  f.confirm.resolve(true);
  await tick();
  expect(document.activeElement).toBe(byId('buzz-heading'));
});

it('resumes polling after an expired click even if shell startup never completes', async () => {
  const f = await setup({ boot: true });
  byId('app-loading-splash').dataset.state = 'failed';
  document.body.classList.add('app-shell-ready');
  await vi.advanceTimersByTimeAsync(59999);
  expect(f.reads).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(15001);
  expect(f.reads).toHaveBeenCalledTimes(2);
  window.dispatchEvent(new Event(APP_SHELL_READY_EVENT));
  await tick();
  expect(f.dialog).not.toHaveBeenCalled();
  expect(f.openReports).not.toHaveBeenCalled();
  expect(byId('buzz-inbox').hidden).toBe(true);
});

it('polls and observes new open-tab alerts while a single discard prompt is held', async () => {
  const f = await setup();
  f.click();
  await tick();
  const before = f.reads.mock.calls.length;
  f.snapshot.episodes.push(f.incident('later', 12));
  f.snapshot.checkedAt = 15;
  await vi.advanceTimersByTimeAsync(15000);
  expect(f.reads.mock.calls.length).toBeGreaterThan(before);
  expect(f.showNotification).toHaveBeenCalledOnce();
  expect(f.openReports).toHaveBeenCalledOnce();
  f.confirm.resolve(false);
  await tick();
  expect(settings.isSettingsFormDirty('systemEngine')).toBe(true);
});

it.each(['second click', 'recheck', 'both', 'confirmed during recheck', 'second read pending'])(
  'shares one confirmation and consumes the latest verified intent: %s', async mode => {
    const f = await setup();
    const late = Promise.withResolvers();
    f.click(mode === 'recheck' ? { id: 'second' } : undefined);
    await tick();
    expect(f.dialog).toHaveBeenCalledOnce();
    if (mode !== 'second click' && mode !== 'second read pending') await f.recheck(false);
    if (mode === 'second read pending') f.reads.mockReturnValueOnce(late.promise);
    if (mode !== 'recheck') f.click({ id: 'second' });
    if (mode === 'recheck' || mode === 'both') await f.recheck(true);
    await tick();
    f.confirm.resolve(true);
    await tick();
    if (mode === 'confirmed during recheck') await f.recheck(true);
    late.resolve({ ok: true, json: async () => f.snapshot });
    await tick();
    expect(f.openReports).toHaveBeenCalledOnce();
    expect(settings.isSettingsFormDirty('systemEngine')).toBe(false);
    expect(byId('buzz-inbox').hidden).toBe(false);
    expect(byId('buzz-detail').querySelector('[data-buzz-action="review"]').dataset.buzzValue).toBe('second');
    expect(document.activeElement).toBe(byId('buzz-detail-heading'));
  });

it.each(['expired', 'lost receipt', 'missing episode', 'changed user', 'feature off', 'changed tab', 'changed enclosure', 'new visit', 'cancelled'])(
  'protects the draft and current tab after notification confirmation: %s', async mode => {
    const f = await setup();
    f.click({ id: 'second' });
    await tick();
    expect(f.dialog).toHaveBeenCalledOnce();
    if (mode === 'expired') vi.setSystemTime(Date.now() + 60000);
    if (mode === 'lost receipt') localStorage.removeItem(receipts);
    if (mode === 'missing episode') {
      f.snapshot.episodes.pop();
      await vi.advanceTimersByTimeAsync(15000);
    }
    if (mode === 'changed user') f.state.auth.userId = 'other';
    if (mode === 'changed enclosure') f.state.activeTerrarium = 'second-enclosure';
    if (mode === 'new visit') f.state.evidenceEpoch = (f.state.evidenceEpoch || 0) + 1;
    if (mode === 'feature off') delete f.decision.features.monitoring_incidents;
    if (mode === 'changed tab') switchTab('tab-overview');
    await syncBuzz(f.ctx);
    f.confirm.resolve(mode !== 'cancelled');
    await tick();
    expect(settings.isSettingsFormDirty('systemEngine')).toBe(true);
    expect(document.querySelector('.tab-btn.active').dataset.tab).toBe(mode === 'changed tab' ? 'tab-overview' : 'tab-settings');
    expect(byId('buzz-inbox').hidden).toBe(true);
  });

it('does not spend an earlier discard decision on edits made during readmission', async () => {
  const f = await setup();
  f.click();
  await tick();
  await f.recheck(false);
  f.confirm.resolve(true);
  await tick();
  byId('draft').value = 'newer draft';
  byId('draft').dispatchEvent(new Event('input', { bubbles: true }));
  await f.recheck(true);
  await tick();
  expect(f.dialog).toHaveBeenCalledOnce();
  expect(settings.isSettingsFormDirty('systemEngine')).toBe(true);
  expect(document.querySelector('.tab-btn.active').dataset.tab).toBe('tab-settings');
});

it.each(['new section', 'more rows', 'pending write', 'changed value'])('protects edits made without an input event during readmission: %s', async mode => {
  const f = await setup();
  initBaseline(f.ctx);
  const form = document.createElement('form');
  form.id = 'baseline-form';
  form.innerHTML = '<table id="table-main-lights"><tbody></tbody></table><button type="button" data-schedule-add="table-main-lights">Add Timer</button>';
  byId('tab-settings').append(form);
  settings.markSettingsFormClean('enclosureBaseline');
  const add = form.querySelector('button');
  if (mode === 'more rows') add.click();
  f.click();
  await tick();
  expect(f.dialog).toHaveBeenCalledOnce();
  await f.recheck(false);
  f.confirm.resolve(true);
  await tick();
  if (mode === 'pending write') appState.pendingSettingsWrites.set(appState.activeTerrarium, 1);
  else if (mode === 'changed value') byId('draft').value = 'later';
  else add.click();
  try {
    const rows = { 'new section': 1, 'more rows': 2 }[mode] || 0;
    expect(form.querySelectorAll('tr')).toHaveLength(rows);
    expect(settings.isSettingsFormDirty('enclosureBaseline')).toBe(rows > 0);
    await f.recheck(true);
    await tick();
    expect(settings.isSettingsFormDirty('systemEngine')).toBe(true);
    expect(document.querySelector('.tab-btn.active').dataset.tab).toBe('tab-settings');
    expect(byId('buzz-inbox').hidden).toBe(true);
  } finally { appState.pendingSettingsWrites.delete(appState.activeTerrarium); }
});

it.each(['same', 'removed', 'user moved', 'changed account'])('restores only matching incident focus: %s', async mode => {
  const f = await setup();
  f.confirm.resolve(true);
  f.click({ id: 'second' });
  await tick();
  const review = () => byId('buzz-detail').querySelector('[data-buzz-action="review"]');
  review().focus();
  await f.recheck(false);
  expect(byId('buzz-detail').textContent).toBe('');
  const outside = document.querySelector('[data-tab="tab-overview"]');
  if (mode === 'user moved') outside.focus();
  if (mode === 'removed') f.snapshot.episodes.pop();
  if (mode === 'changed account') f.state.auth.userId = 'other';
  await f.recheck(true);
  expect(document.activeElement === review()).toBe(mode === 'same');
  expect(document.activeElement === outside).toBe(mode === 'user moved');
});
