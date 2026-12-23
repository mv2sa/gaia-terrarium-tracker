import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { lastLoadedFetchMock, loadApp } from './helpers/load-app.js';
import { passkeyBrowser } from './helpers/passkey-browser.js';

const fragment = readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
const el = id => document.getElementById(id);
const response = data => ({ ok: true, json: async () => data });
const authenticate = vi.hoisted(() => vi.fn());
vi.mock('../../public/vendor/simplewebauthn-browser/index.js', () => ({ startAuthentication: authenticate }));

async function boot() {
  await loadApp();
  passkeyBrowser();
  document.body.insertAdjacentHTML('beforeend', fragment);
  const { appState } = await import('../../public/app/app-state.js');
  appState.auth = { role: 'owner', authenticated: true, enabled: true, userId: 'owner-a' };
  appState.activeTerrarium = 'demo-garden';
  appState.demoModeActive = false;
  return appState;
}

async function dialog(kind, action = 'demote_owner', self = false) {
  const state = await boot();
  authenticate.mockReset();
  const pending = Promise.withResolvers();
  const account = { id: 'subject', username: 'Example', role: kind === 'owner-action' ? 'owner' : 'keeper', disabled: kind === 'reenable' };
  const accounts = [{ id: 'owner-a', role: 'owner', username: 'Actor', disabled: false }, account];
  if (self) { accounts[0].id = 'other-owner'; account.id = 'owner-a'; }
  lastLoadedFetchMock.mockImplementation(async url => {
    if (url.startsWith('/api/auth/reauth/password')) return pending.promise;
    if (url.startsWith('/api/auth/accounts')) return response({ accounts, authority_revision: 3 });
    return response({ secureContextEligible: true, signinEnabled: false });
  });
  const { openReenableModal } = await import('../../public/app/features/settings/account-reenable.js');
  const { openAccountPromotionModal } = await import('../../public/app/features/settings/account-promotion.js');
  const { openOwnerActionModal } = await import('../../public/app/features/settings/account-owner-actions.js');
  const open = { reenable: openReenableModal, promotion: openAccountPromotionModal, 'owner-action': openOwnerActionModal }[kind];
  const input = name => el(`account-${kind}-${name}`);
  const button = name => el(`btn-account-${kind}-${name}`);
  const openTarget = () => open({ account, action });
  async function show() {
    await openTarget();
    if (kind !== 'reenable') {
      input('actor-label').value = 'First Owner';
      input('subject-label').value = 'Second account';
      button('continue').click();
    }
    await vi.waitFor(() => expect(input('password')).not.toBeNull());
  }
  return { pending, input, button, show, openTarget, state, accounts };
}

for (const kind of ['reenable', 'promotion', 'owner-action']) {
  it.each(['password', 'passkey'])(`${kind} admits only the first %s choice while checking authority`, async first => {
    const f = await dialog(kind);
    const held = Promise.withResolvers(), calls = [];
    const roster = response({ accounts: f.accounts, authority_revision: 3 });
    lastLoadedFetchMock.mockImplementation(async url => url.startsWith('/api/auth/accounts') ? roster
      : response({ secureContextEligible: true, signinEnabled: true }));
    await f.show();
    await vi.waitFor(() => expect(f.button('passkey').hidden).toBe(false));
    lastLoadedFetchMock.mockImplementation(async url => {
      calls.push(url);
      if (url.includes('/accounts')) return calls.length === 1 ? held.promise : roster;
      if (url.endsWith('/options')) return response({ options: {}, ceremonyHandle: 'example' });
      return response({ grant: 'one', expires_at: '2030-01-01T00:00:00Z' });
    });
    authenticate.mockResolvedValue({ id: 'synthetic' });
    f.input('password').value = 'fixture only';
    f.button(first).click();
    f.button('passkey').click();
    f.input('password').value = 'second choice';
    f.input('password').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await new Promise(setImmediate);
    expect(calls).toEqual(['/api/auth/accounts']);
    held.resolve(roster);
    await vi.waitFor(() => expect(f.input('step-review').hidden).toBe(false));
    expect(calls.slice(1)).toEqual(first === 'password' ? ['/api/auth/reauth/password']
      : ['/api/auth-v2/passkey/reauth/options', '/api/auth-v2/passkey/reauth/verify']);
    expect(authenticate).toHaveBeenCalledTimes(Number(first === 'passkey'));
    f.button('cancel').click();
  });

  it.each(['reopened', 'demo', 'owner'])(`${kind} drops a delayed roster after %s`, async reason => {
    const f = await dialog(kind);
    const old = Promise.withResolvers();
    lastLoadedFetchMock.mockReturnValueOnce(old.promise);
    const first = f.openTarget();
    if (reason === 'reopened') {
      await f.openTarget();
      f.button('cancel').click();
    } else if (reason === 'demo') f.state.demoModeActive = true;
    else f.state.auth = { ...f.state.auth, userId: 'another' };
    old.resolve(response({ accounts: f.accounts, authority_revision: 2 }));
    await first;
    expect(f.input('modal').hidden).toBe(true);
  });

  it.each(['options', 'ceremony', 'demo'])(`${kind} fences pending passkey %s`, async phase => {
    const f = await dialog(kind);
    const held = Promise.withResolvers();
    const options = response({ options: { challenge: 'example' }, ceremonyHandle: 'synthetic' });
    const verify = vi.fn();
    lastLoadedFetchMock.mockImplementation(async url => {
      if (url.startsWith('/api/auth/accounts')) return response({ accounts: f.accounts, authority_revision: 3 });
      if (url.includes('/reauth/options')) return phase === 'ceremony' ? options : held.promise;
      if (url.includes('/reauth/verify')) verify();
      return response({ secureContextEligible: true, signinEnabled: true });
    });
    authenticate.mockImplementation(() => held.promise);
    await f.show();
    f.button('passkey').click();
    await vi.waitFor(() => expect(lastLoadedFetchMock.mock.calls.some(([url]) => url.includes('/reauth/options'))).toBe(true));
    expect(authenticate).toHaveBeenCalledTimes(Number(phase === 'ceremony'));
    if (phase === 'demo') f.state.demoModeActive = true;
    else {
      f.button('cancel').click();
      await f.show();
    }
    held.resolve(phase === 'ceremony' ? { id: 'synthetic' } : options);
    await new Promise(setImmediate);
    expect(authenticate).toHaveBeenCalledTimes(Number(phase === 'ceremony'));
    expect(verify).not.toHaveBeenCalled();
    expect(f.input('step-review').hidden).toBe(true);
    f.button('cancel').click();
  });
}

for (const change of ['reenable', 'promotion', 'demote', 'remove', 'self', 'self removal signed out', 'self demotion signed out']) {
  it.each(['after', 'during'])(`${change} reconciles a dispatched change when the receipt arrives %s verification`, async timing => {
    const kind = ['reenable', 'promotion'].includes(change) ? change : 'owner-action';
    const self = change.startsWith('self');
    const signedOut = change.endsWith('signed out');
    const f = await dialog(kind, change.startsWith('demote') || change.includes('demotion') ? 'demote_owner' : 'remove_owner_access', self);
    const { initializeExperimentalFeatures } = await import('../../public/app/features/experimental-features.js');
    const { __configureSelfRedirectForTests } = await import('../../public/app/features/settings/account-owner-actions.js');
    const navigate = vi.fn();
    __configureSelfRedirectForTests({ navigate, delayMs: 0 });
    const { loadAccountRoster } = await import('../../public/app/features/settings/account-management.js');
    const lifecycle = new AbortController(), reply = Promise.withResolvers(), check = Promise.withResolvers();
    const identity = response({ enabled: true, authenticated: true, user: { id: 'owner-a', role: 'owner' } });
    let sent = 0, returned = false, committed = false;
    const verify = async path => {
      if (path === '/api/auth/status') return returned ? check.promise : identity;
      return response(path === '/api/demo/status' ? { provisioned: false } : { features: { keeper_ai: false, blue_whale: false } });
    };
    const ctx = { state: f.state, deps: { window, document, fetch: verify }, actions: { loadAccountRoster } };
    document.body.insertAdjacentHTML('beforeend', '<div id="tab-settings" class="active"></div>');
    window.sessionStorage.clear();
    lastLoadedFetchMock.mockImplementation(async (url, opts) => {
      if (url === '/api/auth/accounts') return response({ accounts: f.accounts.map(acc => ({ ...acc,
        username: committed ? 'Settled' : acc.username, revocation_pending: committed && change === 'remove' })), authority_revision: 3 });
      if (url.includes('/reauth/password')) return response({ grant: 'example', expires_at: '2030-01-01T00:00:00Z' });
      if (opts?.method === 'POST' || opts?.method === 'DELETE') { sent++; return reply.promise; }
      return response({});
    });
    try {
      await initializeExperimentalFeatures(ctx, { signal: lifecycle.signal });
      await f.show();
      f.input('password').value = 'synthetic';
      f.button('password').click();
      await vi.waitFor(() => expect(f.input('step-review').hidden).toBe(false));
      if (self) f.input('self-ack').click();
      f.button('confirm').click();
      await vi.waitFor(() => expect(sent).toBe(1));
      returned = true;
      window.dispatchEvent(new Event('focus'));
      const finishCheck = async () => {
        check.resolve(signedOut ? response({ enabled: true, authenticated: false }) : identity);
        await vi.waitFor(() => expect(f.state.experimentalFeatures.recordProbe).toBeNull());
      };
      if (timing === 'after') await finishCheck();
      committed = true;
      reply.resolve({ ...response({ user: f.accounts[1], authority_revision: 4, operation_id: 'pending-op', phase: 'pending_committed' }),
        status: kind === 'owner-action' ? 202 : 200 });
      await new Promise(setImmediate);
      if (timing === 'during') await finishCheck();
      await vi.waitFor(() => expect(self ? navigate.mock.calls.length === 1
        : el('account-management-list').textContent.includes('Settled')).toBe(true));
      expect(sent).toBe(1);
      expect(navigate).toHaveBeenCalledTimes(Number(self));
      expect(Boolean(sessionStorage.getItem('tt-owner-op:subject'))).toBe(kind === 'owner-action' && !self);
    } finally { lifecycle.abort(); window.sessionStorage.clear(); }
  });
}

for (const change of ['reenable', 'promotion', 'demote', 'remove']) {
  it.each(['request', 'body'])(`${change} releases a stalled %s after return without replay`, async phase => {
    const kind = ['reenable', 'promotion'].includes(change) ? change : 'owner-action';
    const f = await dialog(kind, change === 'remove' ? 'remove_owner_access' : 'demote_owner');
    const { initializeExperimentalFeatures } = await import('../../public/app/features/experimental-features.js');
    const { loadAccountRoster } = await import('../../public/app/features/settings/account-management.js');
    const lifecycle = new AbortController(), sent = Promise.withResolvers(), stalled = Promise.withResolvers();
    const verify = async url => response(url === '/api/auth/status'
      ? { enabled: true, authenticated: true, user: { id: 'owner-a', role: 'owner' } }
      : url === '/api/demo/status' ? { provisioned: false } : { features: { keeper_ai: false, blue_whale: false } });
    const ctx = { state: f.state, deps: { window, document, fetch: verify }, actions: { loadAccountRoster } };
    document.body.insertAdjacentHTML('beforeend', '<div id="tab-settings" class="active"></div>');
    const writes = [];
    let reads = 0;
    lastLoadedFetchMock.mockImplementation(async (url, opts) => {
      if (url === '/api/auth/accounts') { reads++; return response({ accounts: f.accounts, authority_revision: 3 }); }
      if (url.includes('/reauth/password')) return response({ grant: 'example', expires_at: '2030-01-01T00:00:00Z' });
      if (!opts?.method) return response({});
      writes.push(url);
      sent.resolve(opts.signal);
      return phase === 'request' ? stalled.promise : { ok: true, status: 200, json: () => stalled.promise };
    });
    try {
      await initializeExperimentalFeatures(ctx, { signal: lifecycle.signal });
      await f.show();
      f.input('password').value = 'synthetic';
      f.button('password').click();
      await vi.waitFor(() => expect(f.input('step-review').hidden).toBe(false));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      f.button('confirm').click();
      const signal = await sent.promise;
      window.dispatchEvent(new Event('focus'));
      await f.state.experimentalFeatures.recordProbe.result;
      const beforeTimeout = reads;
      await vi.advanceTimersByTimeAsync(15001);
      expect(signal?.aborted).toBe(true);
      expect(reads).toBeGreaterThan(beforeTimeout);
      await f.openTarget();
      expect(f.input('modal').hidden).toBe(false);
      f.button('cancel').click();
      stalled.resolve(response({}));
      await vi.advanceTimersByTimeAsync(1);
      expect(writes).toHaveLength(1);
    } finally { lifecycle.abort(); vi.useRealTimers(); }
  });
}

it.each(['reenable', 'promotion', 'demote', 'remove', 'self'])('a gateway timeout keeps %s uncertain through roster refresh', async change => {
  const self = change === 'self';
  const kind = ['reenable', 'promotion'].includes(change) ? change : 'owner-action';
  const f = await dialog(kind, change === 'demote' ? 'demote_owner' : 'remove_owner_access', self);
  const { __configureSelfRedirectForTests } = await import('../../public/app/features/settings/account-owner-actions.js');
  const { loadAccountRoster } = await import('../../public/app/features/settings/account-management.js');
  const { holdAccountScope } = await import('../../public/app/features/settings/account-workflow.js');
  const navigate = vi.fn(), sent = Promise.withResolvers(), reply = Promise.withResolvers();
  const checking = Promise.withResolvers(), readback = Promise.withResolvers();
  __configureSelfRedirectForTests({ navigate, delayMs: 0 });
  let writes = 0, reads = 0;
  lastLoadedFetchMock.mockImplementation(async (url, options) => {
    if (url === '/api/auth/accounts') {
      if (writes && ++reads === 1) { checking.resolve(); return readback.promise; }
      return response({ accounts: f.accounts, authority_revision: 3 });
    }
    if (url.includes('/reauth/password')) return response({ grant: 'example' });
    if (options?.method) { writes++; sent.resolve(); return reply.promise; }
    return response({});
  });
  await f.show();
  f.input('password').value = 'synthetic';
  f.button('password').click();
  await vi.waitFor(() => expect(f.input('step-review').hidden).toBe(false));
  if (self) f.input('self-ack').click();
  f.button('confirm').click();
  await sent.promise;
  if (self) holdAccountScope();
  reply.resolve({ ok: false, status: 504, json: async () => ({}) });
  await checking.promise;
  if (self) await loadAccountRoster();
  readback.resolve(self ? { ok: false, status: 401, json: async () => { throw new Error('unavailable'); } }
    : response({ accounts: f.accounts, authority_revision: 3 }));
  await new Promise(setImmediate);
  if (self) expect(navigate).toHaveBeenCalledOnce();
  else {
    expect(f.input('review-message').textContent).toContain('It may still finish');
    expect(f.button('confirm').disabled).toBe(true);
    f.button('cancel').click();
  }
  expect(writes).toBe(1);
});

it.each(['demote_owner', 'remove_owner_access'])('keeps the %s sign-out handler through an uncertain readback', async action => {
  const f = await dialog('owner-action', action, true);
  const { initializeExperimentalFeatures } = await import('../../public/app/features/experimental-features.js');
  const { __configureSelfRedirectForTests } = await import('../../public/app/features/settings/account-owner-actions.js');
  const navigate = vi.fn(), held = Promise.withResolvers(), reading = Promise.withResolvers();
  const life = new AbortController();
  __configureSelfRedirectForTests({ navigate, delayMs: 0 });
  let sent = 0;
  const verify = async path => response(path === '/api/auth/status'
    ? { enabled: true, authenticated: !sent, user: sent ? null : { id: 'owner-a', role: 'owner' } }
    : path === '/api/demo/status' ? { provisioned: false } : { features: { keeper_ai: false, blue_whale: false } });
  lastLoadedFetchMock.mockImplementation(async (url, options) => {
    if (url === '/api/auth/accounts') {
      if (sent) { reading.resolve(); return held.promise; }
      return response({ accounts: f.accounts, authority_revision: 3 });
    }
    if (url.includes('/reauth/password')) return response({ grant: 'example' });
    if (options?.method) { sent++; throw new Error('lost receipt'); }
    return response({});
  });
  try {
    await initializeExperimentalFeatures({ state: f.state, deps: { document, window, fetch: verify }, actions: {} }, { signal: life.signal });
    await f.show();
    f.input('password').value = 'fixture';
    f.button('password').click();
    await vi.waitFor(() => expect(f.input('step-review').hidden).toBe(false));
    f.input('self-ack').click();
    f.button('confirm').click();
    await reading.promise;
    window.dispatchEvent(new Event('focus'));
    await f.state.experimentalFeatures.recordProbe.result;
    held.resolve({ ok: false, status: 401 });
    await new Promise(setImmediate);
    expect(navigate).toHaveBeenCalledOnce();
    expect(sent).toBe(1);
  } finally { life.abort(); }
});

it.each([401, 403, 200])('keeps received denial status through a body timeout (%i)', async status => {
  await boot();
  const { accountRequest } = await import('../../public/app/features/settings/account-workflow.js');
  const { fetchAccountRoster } = await import('../../public/app/domain/owner-accounts.js');
  vi.useFakeTimers();
  try {
    lastLoadedFetchMock.mockResolvedValueOnce({ ok: status === 200, status, json: () => new Promise(() => {}) });
    const reading = fetchAccountRoster({ fetchImpl: accountRequest });
    await vi.advanceTimersByTimeAsync(15001);
    expect(await reading).toMatchObject({ ok: false, authLoss: status !== 200 });
    expect(lastLoadedFetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  } finally { vi.useRealTimers(); }
});

it.each([401, 403, 503, 200])('keeps non-JSON account responses generic and preserves denial (%i)', async status => {
  await boot();
  const { accountRequest } = await import('../../public/app/features/settings/account-workflow.js');
  const { fetchAccountRoster } = await import('../../public/app/domain/owner-accounts.js');
  lastLoadedFetchMock.mockResolvedValue({ ok: status === 200, status, json: async () => { throw new Error('private parser error'); } });
  expect(await fetchAccountRoster({ fetchImpl: accountRequest })).toMatchObject({ ok: false, authLoss: status === 401 || status === 403 });
  const { loadAccountRoster } = await import('../../public/app/features/settings/account-management.js');
  await loadAccountRoster();
  expect(el('account-management-fault-detail').textContent).not.toContain('private');
});

it.each(['prompt', 'verify', 'cancelled', 'rejected', 'check failed'])('focus during an owned %s waits for the same verified Owner', async phase => {
  const f = await dialog('reenable');
  const { initializeExperimentalFeatures } = await import('../../public/app/features/experimental-features.js');
  const life = new AbortController(), held = Promise.withResolvers(), status = Promise.withResolvers();
  const account = response({ enabled: true, authenticated: true, user: { id: 'owner-a', role: 'owner' } });
  let returning = false, verifies = 0;
  const probe = async url => url === '/api/auth/status' ? (returning ? status.promise : account)
    : response(url === '/api/demo/status' ? { provisioned: false } : { features: { keeper_ai: false, blue_whale: false } });
  const grant = response({ grant: 'confirmed' });
  lastLoadedFetchMock.mockImplementation(async url => {
    if (url.startsWith('/api/auth/accounts')) return response({ accounts: f.accounts, authority_revision: 3 });
    if (url.endsWith('/options')) return response({ options: {}, ceremonyHandle: 'synthetic' });
      if (url.endsWith('/verify')) { verifies++; return ['verify', 'rejected'].includes(phase) ? held.promise : grant; }
    return response({ secureContextEligible: true, signinEnabled: true });
  });
  const verifying = ['verify', 'rejected'].includes(phase);
  authenticate.mockImplementation(() => verifying ? { id: 'synthetic' } : held.promise);
  try {
    await initializeExperimentalFeatures({ state: f.state, deps: { document, window, fetch: probe }, actions: {} }, { signal: life.signal });
    await f.show();
    f.button('passkey').click();
    await vi.waitFor(() => expect(authenticate).toHaveBeenCalledOnce());
    f.input('password').focus();
    returning = true;
    window.dispatchEvent(new Event('focus'));
    if (['cancelled', 'rejected', 'check failed'].includes(phase)) held.reject(new Error('interrupted'));
    else held.resolve(phase === 'prompt' ? { id: 'synthetic' } : grant);
    await new Promise(setImmediate);
    expect(f.input('modal').hidden).toBe(false);
    expect(f.input('step-review').hidden).toBe(true);
    expect(verifies).toBe(Number(verifying));
    const failed = phase === 'check failed';
    const success = ['prompt', 'verify'].includes(phase);
    status.resolve(failed ? { ok: false } : account);
    await f.state.experimentalFeatures.recordProbe.result;
    await new Promise(setImmediate);
    expect(f.input('modal').hidden).toBe(failed);
    expect(f.input('step-review').hidden).toBe(!success);
    expect(verifies).toBe(Number(verifying || success));
    if (failed) expect(document.activeElement).toBe(el('account-management-section').querySelector('h3'));
    else {
      expect(f.button('password').disabled).toBe(false);
      expect(f.button('passkey').disabled).toBe(false);
    }
    f.button('cancel').click();
  } finally { life.abort(); }
});

it('a delayed first identity check resumes an active Overview on success', async () => {
  const state = await boot();
  const { initializeExperimentalFeatures } = await import('../../public/app/features/experimental-features.js');
  const life = new AbortController(), held = Promise.withResolvers(), startLiveMonitorMode = vi.fn();
  document.body.insertAdjacentHTML('beforeend', '<div id="tab-overview" class="active"></div>');
  const fetch = async path => path === '/api/auth/status' ? held.promise
    : response(path === '/api/demo/status' ? { provisioned: false } : { features: { keeper_ai: false, blue_whale: false } });
  try {
    const init = initializeExperimentalFeatures({ state, deps: { window, document, fetch, startLiveMonitorMode }, actions: {} }, { signal: life.signal });
    expect(state.experimentalFeatures.recordCheckRequired).toBe(true);
    expect(startLiveMonitorMode).not.toHaveBeenCalled();
    held.resolve(response({ enabled: true, authenticated: true, user: { role: 'owner', id: 'owner-a' } }));
    await init;
    expect(startLiveMonitorMode).toHaveBeenCalledOnce();
  } finally { life.abort(); }
});

it.each(['prompt', 'verify'])('registration waits through a transient focus during %s', async phase => {
  const state = await boot();
  const { initializeExperimentalFeatures } = await import('../../public/app/features/experimental-features.js');
  const { loadPasskeyCapability, enrollPasskeyFromSettings } = await import('../../public/app/features/settings/passkeys.js');
  const life = new AbortController(), started = Promise.withResolvers(), held = Promise.withResolvers(), check = Promise.withResolvers();
  const identity = response({ enabled: true, authenticated: true, user: { role: 'owner', id: 'owner-a' } });
  let returning = false, verifies = 0;
  const fetch = async path => path === '/api/auth/status' ? (returning ? check.promise : identity)
    : response(path === '/api/demo/status' ? { provisioned: false } : { features: { keeper_ai: false, blue_whale: false } });
  document.body.insertAdjacentHTML('beforeend', '<div id="tab-settings" class="active"></div>');
  const start = vi.fn(() => {
    if (phase === 'prompt') { started.resolve(); return held.promise; }
    return { id: 'sample' };
  });
  vi.stubGlobal('startRegistration', start);
  lastLoadedFetchMock.mockImplementation(async url => {
    if (url.endsWith('/options')) return response({ options: {}, ceremonyHandle: 'synthetic' });
    if (url.endsWith('/verify')) {
      verifies++;
      if (phase === 'verify') { started.resolve(); return held.promise; }
      return response({ verified: true });
    }
    return response({ registrationEnabled: true, secureContextEligible: true });
  });
  try {
    await initializeExperimentalFeatures({ state, deps: { window, document, fetch }, actions: { loadPasskeyCapability } }, { signal: life.signal });
    await vi.waitFor(() => expect(el('passkeys-section').hidden).toBe(false));
    const work = enrollPasskeyFromSettings();
    await started.promise;
    returning = true;
    window.dispatchEvent(new Event('focus'));
    held.resolve(phase === 'prompt' ? { id: 'synthetic' } : response({ verified: true }));
    await new Promise(setImmediate);
    expect(el('passkeys-section').hidden).toBe(true);
    expect(verifies).toBe(Number(phase === 'verify'));
    check.resolve(identity);
    await work;
    expect(start).toHaveBeenCalledOnce();
    expect(verifies).toBe(1);
    expect(el('passkeys-section').hidden).toBe(false);
    expect(el('btn-passkeys-enroll').disabled).toBe(false);
  } finally { life.abort(); vi.unstubAllGlobals(); }
});

it.each(['different Owner', 'Demo'])('discards a held operation receipt on verified scope loss: %s', async reason => {
  const state = await boot();
  const { beginAccountWorkflow, holdAccountScope, invalidateAccountScope, settleAccountReceipt } =
    await import('../../public/app/features/settings/account-workflow.js');
  const dismiss = vi.fn(), reconcile = vi.fn();
  const session = beginAccountWorkflow(dismiss);
  const finish = session.trackMutation();
  state.experimentalFeatures = { recordCheckRequired: true };
  holdAccountScope();
  expect(dismiss).toHaveBeenCalledOnce();
  expect(finish(reconcile)).toBe(false);
  expect(reconcile).not.toHaveBeenCalled();
  if (reason === 'Demo') state.demoModeActive = true;
  else state.auth = { ...state.auth, userId: 'other' };
  invalidateAccountScope();
  state.experimentalFeatures.recordCheckRequired = false;
  expect(settleAccountReceipt()).toBe(false);
  expect(reconcile).not.toHaveBeenCalled();
});

it.each(['before', 'after', 'timeout'])('Disable remains reserved when verification finishes %s the receipt', async timing => {
  const state = await boot();
  const { initializeExperimentalFeatures } = await import('../../public/app/features/experimental-features.js');
  const { loadAccountRoster, setupAccountManagementControls } = await import('../../public/app/features/settings/account-management.js');
  const life = new AbortController(), status = Promise.withResolvers(), reply = Promise.withResolvers();
  const account = response({ enabled: true, authenticated: true, user: { id: 'owner-a', role: 'owner' } });
  let writes = 0, disabled = false;
  const verify = async url => url === '/api/auth/status' ? (writes ? status.promise : account)
    : response(url === '/api/demo/status' ? { provisioned: false } : { features: { keeper_ai: false, blue_whale: false } });
  lastLoadedFetchMock.mockImplementation(async (_url, opts) => {
    if (opts?.method === 'PATCH') { writes++; return reply.promise; }
    return response({ accounts: [{ id: 'target', role: 'keeper', username: 'Example', disabled }] });
  });
  const ctx = { state, deps: { window, document, fetch: verify }, actions: { loadAccountRoster } };
  document.body.insertAdjacentHTML('beforeend', '<div id="tab-settings" class="active"></div>');
  vi.stubGlobal('showConfirmDialog', vi.fn(async () => true));
  try {
    setupAccountManagementControls();
    await initializeExperimentalFeatures(ctx, { signal: life.signal });
    await loadAccountRoster();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const toggle = () => document.querySelector('.account-management-toggle');
    toggle().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toBe(1);
    await loadAccountRoster();
    expect(toggle().disabled).toBe(true);
    toggle().click();
    window.dispatchEvent(new Event('focus'));
    const probe = state.experimentalFeatures.recordProbe.result;
    if (timing === 'before') { status.resolve(account); await probe; }
    disabled = timing !== 'timeout';
    if (disabled) reply.resolve(response({ disabled, user: { id: 'target' } }));
    else await vi.advanceTimersByTimeAsync(15001);
    await new Promise(setImmediate);
    status.resolve(account);
    await probe;
    await new Promise(setImmediate);
    expect(writes).toBe(1);
    expect(el('account-management-list').textContent).toContain(disabled ? 'Disabled' : 'Active');
    expect(el('account-change-notice').hidden).toBe(disabled);
  } finally { life.abort(); vi.useRealTimers(); vi.unstubAllGlobals(); }
});

it.each(['check', 'retry'])('a late pending-operation %s cannot update a removed row or leak its result', async method => {
  await boot();
  const { enhanceRoster } = await import('../../public/app/features/settings/account-owner-actions.js');
  const list = el('account-management-list');
  list.innerHTML = '<div data-account-id="pending"><div class="setup-check-actions"></div></div>';
  enhanceRoster(list, [{ id: 'pending', role: 'owner', revocation_pending: true }]);
  const held = Promise.withResolvers();
  const input = list.querySelector('.account-management-pending-op-input');
  input.value = 'fixture-op';
  lastLoadedFetchMock.mockResolvedValueOnce({ ok: true, status: 202, json: () => held.promise });
  const status = list.querySelector('.account-management-pending-status');
  const button = list.querySelector('.account-management-pending-' + method);
  button.click();
  const before = status.textContent;
  list.replaceChildren();
  held.resolve({ operation_id: 'fixture-op', phase: 'sqlite_cleaned' });
  await new Promise(setImmediate);
  expect(status.textContent).toBe(before);
  expect(sessionStorage.getItem('tt-owner-op:pending')).toBeNull();
  expect(lastLoadedFetchMock.mock.calls.filter(([url]) => url.includes('owner-operations'))).toHaveLength(1);
});

it.each(['reenable', 'promotion', 'owner-action'])('cancelled %s recheck can be reopened while a response is pending', async kind => {
  const { show, input, button, pending } = await dialog(kind);
  await show();
  input('password').value = 'fixture only';
  button('password').click();
  await vi.waitFor(() => expect(button('password').disabled).toBe(true));
  button('cancel').click();
  expect(input('modal').hidden).toBe(true);
  await show();
  pending.resolve(response({ grant: 'expired-on-cancel', expires_at: '2030-01-01T00:00:00Z' }));
  await new Promise(setImmediate);
  expect(input('password').value).toBe('');
  expect(input('step-review').hidden).toBe(true);
  expect(button('password').disabled).toBe(false);
  expect(button('password').textContent).toBe('Confirm with password');
  expect(button('passkey').disabled).toBe(false);
  expect(button('passkey').hidden).toBe(true);
  button('cancel').click();
});

for (const source of ['another Owner', 'Demo in another tab', 'Demo here']) {
  it.each(['options', 'roster'])(`${source} invalidates real account details and pending %s`, async phase => {
    const f = await dialog('reenable');
    const { loadAccountRoster } = await import('../../public/app/features/settings/account-management.js');
    const { initializeExperimentalFeatures } = await import('../../public/app/features/experimental-features.js');
    const { refreshDemoModeRibbon } = await import('../../public/app/features/backup-restore/index.js');
    const { enrollPasskeyFromSettings } = await import('../../public/app/features/settings/passkeys.js');
    const held = Promise.withResolvers(), lifecycle = new AbortController();
    const roster = response({ accounts: f.accounts, authority_revision: 3 });
    let changed = false;
    const read = async url => {
      if (url === '/api/auth/status') return response({ enabled: true, authenticated: true,
        user: { id: changed && source === 'another Owner' ? 'owner-b' : 'owner-a', role: 'owner' } });
      if (url === '/api/demo/status') return response({ provisioned: changed, terrariumId: 'demo-arcadia', generation: 'synthetic' });
      if (url === '/api/experimental-features') return response({ features: { keeper_ai: false, blue_whale: false } });
      if (url.startsWith('/api/auth/accounts')) return roster;
      if (url.includes('/reauth/options')) return held.promise;
      return response({ secureContextEligible: true, signinEnabled: true });
    };
    lastLoadedFetchMock.mockImplementation(read);
    try {
      const ctx = { state: f.state, deps: { window, document, fetch: read }, actions: {} };
      await initializeExperimentalFeatures(ctx, { signal: lifecycle.signal });
      await loadAccountRoster();
      const list = el('account-management-list');
      expect(list.textContent).toContain('Example');
      const started = Promise.withResolvers();
      lastLoadedFetchMock.mockImplementation(async url => {
        if (url.includes('/reauth/options') || (phase === 'roster' && url.startsWith('/api/auth/accounts'))) {
          started.resolve(url);
          return held.promise;
        }
        return read(url);
      });
      let opening;
      if (phase === 'options') {
        await f.show();
        f.button('passkey').click();
      } else opening = f.openTarget();
      expect(await started.promise).toContain(phase === 'roster' ? '/auth/accounts' : '/reauth/options');
      changed = true;
      if (source === 'Demo here') await refreshDemoModeRibbon({ enabled: true, authenticated: true });
      else window.dispatchEvent(new Event('focus'));
      await vi.waitFor(() => expect(source === 'Demo here' ? f.state.demoModeActive : f.state.experimentalFeatures.scopeChanged).toBe(true));
      held.resolve(phase === 'options' ? response({ options: {}, ceremonyHandle: 'example' }) : roster);
      await opening;
      await new Promise(setImmediate);
      expect(list.textContent).toBe('');
      expect(f.input('modal').hidden).toBe(true);
      expect(f.input('target-identity').textContent).toBe('');
      expect(authenticate).not.toHaveBeenCalled();
      lastLoadedFetchMock.mockClear();
      await loadAccountRoster();
      await f.openTarget();
      await enrollPasskeyFromSettings();
      expect(lastLoadedFetchMock).not.toHaveBeenCalled();
    } finally { lifecycle.abort(); }
  });
}

it.each(['startup', 'retry'])('Settings recovers skipped account reads after a delayed %s check', async phase => {
  const state = await boot();
  const { initializeExperimentalFeatures } = await import('../../public/app/features/experimental-features.js');
  const { loadAccountRoster } = await import('../../public/app/features/settings/account-management.js');
  const { loadPasskeyCapability } = await import('../../public/app/features/settings/passkeys.js');
  const held = Promise.withResolvers(), lifecycle = new AbortController();
  document.body.insertAdjacentHTML('beforeend', '<div id="tab-settings" class="active"></div>');
  const account = response({ enabled: true, authenticated: true, user: { role: 'owner', id: 'owner-a' } });
  let reads = 0;
  const verify = async url => {
    if (url === '/api/demo/status') return response({ provisioned: false });
    if (url === '/api/auth/status') {
      reads++;
      if (phase === 'startup' || reads === 3) return held.promise;
      return reads === 1 ? account : { ok: false };
    }
    return response({ features: { keeper_ai: false, blue_whale: false } });
  };
  lastLoadedFetchMock.mockImplementation(async url => url.startsWith('/api/auth/accounts')
    ? response({ accounts: [{ id: 'owner-a', role: 'owner', username: 'Verified' }] })
    : response({ registrationEnabled: true, secureContextEligible: true }));
  const ctx = { state, deps: { window, document, fetch: verify }, actions: { loadAccountRoster, loadPasskeyCapability } };
  try {
    const init = initializeExperimentalFeatures(ctx, { signal: lifecycle.signal });
    if (phase === 'retry') {
      await init;
      window.dispatchEvent(new Event('focus'));
      await state.experimentalFeatures.recordProbe.result;
    }
    await loadAccountRoster();
    await loadPasskeyCapability();
    const retry = el('btn-account-verification-retry');
    expect(el('account-verification').hidden).toBe(false);
    expect(retry.hidden).toBe(phase === 'startup');
    expect(el('account-verification-status').textContent).toMatch(phase === 'startup' ? /Checking/ : /verify/);
    lastLoadedFetchMock.mockClear();
    if (phase === 'retry') retry.click();
    expect(lastLoadedFetchMock).not.toHaveBeenCalled();
    held.resolve(account);
    await init;
    await vi.waitFor(() => expect(el('account-management-list').textContent).toContain('Verified'));
    expect(el('account-verification').hidden).toBe(true);
    await vi.waitFor(() => expect(el('passkeys-enroll-panel').hidden).toBe(false));
    expect(reads).toBe(phase === 'startup' ? 1 : 3);
    expect(lastLoadedFetchMock.mock.calls.map(([url]) => url).sort()).toEqual(['/api/auth-v2/passkey/capability', '/api/auth/accounts']);
  } finally { lifecycle.abort(); }
});

it('restores the passkey card when an account dialog supersedes enrollment for the same Owner', async () => {
  const f = await dialog('reenable');
  const { loadPasskeyCapability, enrollPasskeyFromSettings } = await import('../../public/app/features/settings/passkeys.js');
  lastLoadedFetchMock.mockResolvedValueOnce(response({ secureContextEligible: true, registrationEnabled: true }));
  await loadPasskeyCapability();
  const pending = Promise.withResolvers();
  lastLoadedFetchMock.mockReturnValueOnce(pending.promise);
  const work = enrollPasskeyFromSettings();
  await vi.waitFor(() => expect(lastLoadedFetchMock.mock.calls.some(([url]) => url.includes('/registration/options'))).toBe(true));
  await f.openTarget();
  f.button('cancel').click();
  pending.resolve(response({ options: {}, ceremonyHandle: 'old' }));
  await work;
  expect(el('passkeys-section').hidden).toBe(false);
  expect(el('btn-passkeys-enroll').disabled).toBe(false);
  expect(el('btn-passkeys-enroll').textContent).toContain('Enroll a passkey');
  expect(navigator.credentials.create).not.toHaveBeenCalled();
});

it('a secure browser without WebAuthn offers neither enrollment nor passkey confirmation', async () => {
  const f = await dialog('reenable');
  const { loadPasskeyCapability, enrollPasskeyFromSettings } = await import('../../public/app/features/settings/passkeys.js');
  Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: undefined });
  lastLoadedFetchMock.mockImplementation(async url => url.startsWith('/api/auth/accounts')
    ? response({ accounts: f.accounts, authority_revision: 3 })
    : response({ secureContextEligible: true, signinEnabled: true, registrationEnabled: true }));
  await loadPasskeyCapability();
  expect(el('passkeys-enroll-panel').hidden).toBe(true);
  await enrollPasskeyFromSettings();
  await f.openTarget();
  await new Promise(setImmediate);
  expect(f.button('passkey').hidden).toBe(true);
  expect(lastLoadedFetchMock.mock.calls.some(([url]) => url.includes('/registration/options'))).toBe(false);
  f.button('cancel').click();
});

it.each(['owner', 'demo'])('does not invoke enrollment after %s changes during options', async reason => {
  const state = await boot();
  const { enrollPasskeyFromSettings } = await import('../../public/app/features/settings/passkeys.js');
  const held = Promise.withResolvers();
  const start = vi.fn();
  vi.stubGlobal('startRegistration', start);
  try {
    lastLoadedFetchMock.mockReturnValueOnce(held.promise);
    const work = enrollPasskeyFromSettings();
    await vi.waitFor(() => expect(lastLoadedFetchMock).toHaveBeenCalledOnce());
    if (reason === 'demo') state.demoModeActive = true;
    else state.auth = { ...state.auth, userId: 'another' };
    held.resolve(response({ options: { challenge: 'example' }, ceremonyHandle: 'synthetic' }));
    await work;
    expect(start).not.toHaveBeenCalled();
    expect(lastLoadedFetchMock).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }
});

it.each([true, false])('cancels only the owned active authenticator (superseded: %s)', async superseded => {
  await boot();
  const { beginAccountWorkflow, invalidateAccountWorkflow } = await import('../../public/app/features/settings/account-workflow.js');
  const { WebAuthnAbortService } = await import('../../public/vendor/simplewebauthn-browser/helpers/webAuthnAbortService.js');
  const dismissed = vi.fn();
  const workflow = beginAccountWorkflow(dismissed);
  const finished = Promise.withResolvers();
  const work = workflow.ceremony(() => {
    WebAuthnAbortService.createNewAbortSignal();
    return finished.promise;
  });
  const signal = superseded ? WebAuthnAbortService.createNewAbortSignal() : WebAuthnAbortService.controller.signal;
  invalidateAccountWorkflow();
  expect(signal.aborted).toBe(!superseded);
  expect(dismissed).toHaveBeenCalledOnce();
  expect(workflow.current()).toBe(false);
  finished.resolve();
  await work;
  WebAuthnAbortService.cancelCeremony();
});

it('requires an authenticated Owner and discards a delayed capability check when the account changes', async () => {
  const state = await boot();
  const { loadPasskeyCapability } = await import('../../public/app/features/settings/passkeys.js');
  const pending = Promise.withResolvers();
  lastLoadedFetchMock.mockReturnValueOnce(pending.promise);
  const load = loadPasskeyCapability({ isSecureContext: true });
  await vi.waitFor(() => expect(lastLoadedFetchMock).toHaveBeenCalled());
  state.auth = { ...state.auth, userId: 'another-owner' };
  pending.resolve(response({ secureContextEligible: true, registrationEnabled: true }));
  await load;
  expect(el('passkeys-section').hidden).toBe(true);
  for (const auth of [{ role: 'owner' }, { role: 'owner', enabled: true, authenticated: false },
    { role: 'keeper', enabled: true, authenticated: true }, { role: 'demo', enabled: true, authenticated: true }]) {
    state.auth = auth;
    await loadPasskeyCapability({ isSecureContext: true });
    expect(el('passkeys-section').hidden).toBe(true);
  }
  expect(lastLoadedFetchMock).toHaveBeenCalledTimes(1);
});

it('shows accurate enrollment and sign-in guidance to an Owner only', async () => {
  const state = await boot();
  const { loadPasskeyCapability } = await import('../../public/app/features/settings/passkeys.js');
  const section = el('passkeys-section');
  const capability = { secureContextEligible: true, registrationEnabled: false, signinEnabled: false };
  const load = async () => {
    lastLoadedFetchMock.mockResolvedValueOnce(response(capability));
    await loadPasskeyCapability({ isSecureContext: true });
  };
  await load();
  expect(section.hidden).toBe(true);
  capability.registrationEnabled = true;
  await load();
  expect(section.hidden).toBe(false);
  expect(el('passkeys-description').textContent).toMatch(/sign-in is off/i);
  capability.signinEnabled = true;
  await load();
  expect(el('passkeys-description').textContent).toMatch(/sign in with a passkey/i);
  for (const role of ['demo', 'keeper']) {
    state.auth = { ...state.auth, role };
    await load();
    expect(section.hidden).toBe(true);
  }
});
