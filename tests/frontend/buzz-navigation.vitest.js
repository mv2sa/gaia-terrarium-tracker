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

it.each([true, false])('hides a previous On=%s in both panels until the same account is verified again', async wasOn => {
  vi.stubGlobal('PushManager', {});
  vi.stubGlobal('crypto', webcrypto);
  const endpoint = 'https://push.invalid/existing';
  const manager = { getSubscription: async () => ({ endpoint, options: { applicationServerKey: Uint8Array.of(1, 2, 3).buffer } }) };
  const status = Promise.withResolvers();
  let saved = wasOn;
  const fetch = vi.fn(async () => {
    if (saved !== wasOn) await status.promise;
    return { ok: true, json: async () => ({ accountId: 'keeper', publicKey: 'AQID', subscriptionCount: Number(saved),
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
      if (path.endsWith('/intent')) return { ok: true, json: async () => ({ accountId: 'keeper', ticket: 'synthetic', settled: true }) };
      if (path.endsWith('/subscribe')) { saved = true; submitted.resolve(); await receipt.promise; }
      return { ok: true, json: async () => ({ accountId: 'keeper', publicKey, endpointHashes: saved ? [hash] : [],
        subscriptionCount: Number(saved), maxPerUser: 8, writeProtocol: 1 }) };
    });
    const f = await setup({ push: { manager, locks, fetch } });
    await tick();
    byId('buzz-push-toggle').click();
    await submitted.promise;
    expect(saved).toBe(true);
    await f.recheck(false);
    const subscription = fetch.mock.calls.find(([path]) => path.endsWith('/subscribe'));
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
    expect(fetch.mock.calls.filter(([path]) => path.endsWith('/subscribe'))).toHaveLength(1);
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
