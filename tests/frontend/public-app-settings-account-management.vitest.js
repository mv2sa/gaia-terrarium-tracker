import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lastLoadedFetchMock, loadApp } from './helpers/load-app.js';

let appState;

const CARD_HTML = `
  <div id="account-management-section">
    <div id="account-management-fault" hidden>
      <span id="account-management-fault-detail"></span>
      <button type="button" id="btn-account-management-retry" class="btn secondary small">Retry</button>
    </div>
    <div class="setup-check-row info" id="account-management-loading">
      <div><strong>Loading accounts...</strong></div>
    </div>
    <p id="account-management-empty" hidden>No other accounts yet.</p>
    <div id="account-management-list" class="setup-check-list" hidden></div>
  </div>
`;

// Factories (not shared constants) -- the module mutates roster objects in place on a successful
// PATCH, so every test needs its own fresh copies to avoid state leaking across test cases.
function ownerOnlyRoster() {
  return [
    { id: 'u-owner', username: 'gardener', role: 'admin', disabled: false }
  ];
}

function fullRoster() {
  return [
    { id: 'u-owner', username: 'gardener', role: 'admin', disabled: false },
    { id: 'u-keeper', username: 'keeperkim', email: 'kim@example.com', role: 'keeper', disabled: false },
    { id: 'u-demo', username: 'demoguest', role: 'demo', disabled: true }
  ];
}

let accountManagementModule;

async function boot(search = '') {
  const app = await loadApp(search);
  // Load appState after loadApp so we reference the same instance that the freshly loaded
  // app.js graph and its feature modules will see (loadApp calls vi.resetModules()).
  appState = (await import('../../public/app/app-state.js')).appState;
  document.body.innerHTML += CARD_HTML;
  accountManagementModule = await import('../../public/app/features/settings/account-management.js');
  // These real enhancers share imports. Resolve them before exercising roster mutations so
  // Vitest's reset module graph cannot expose partially initialized concurrent lazy imports.
  await import('../../public/app/features/settings/account-promotion.js');
  await import('../../public/app/features/settings/account-owner-actions.js');
  await import('../../public/app/features/settings/account-reenable.js');
  return app;
}

function enableLocalAuthOwner() {
  appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'u-owner' };
}

describe('settings account management card', () => {
  let originalConfirm;
  let originalToast;

  beforeEach(() => {
    originalConfirm = global.showConfirmDialog;
    originalToast = global.showToast;
  });

  afterEach(() => {
    global.showConfirmDialog = originalConfirm;
    global.showToast = originalToast;
    delete global.showConfirmDialog;
    delete global.showToast;
    appState.auth = { enabled: false, authenticated: false, role: null };
  });

  it('renders the roster with role badges and active/disabled status', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: fullRoster() }) });

    await accountManagementModule.loadAccountRoster();

    expect(document.getElementById('account-management-loading').hidden).toBe(true);
    const list = document.getElementById('account-management-list');
    expect(list.hidden).toBe(false);
    expect(list.innerHTML).toContain('gardener');
    expect(list.innerHTML).toContain('keeperkim');
    expect(list.innerHTML).toContain('kim@example.com');
    expect(list.innerHTML).toContain('demoguest');
    expect(list.innerHTML).toContain('Owner');
    expect(list.innerHTML).toContain('Keeper');
    expect(list.innerHTML).toContain('Demo');
    expect(list.innerHTML).toContain('Active');
    expect(list.innerHTML).toContain('Disabled');
    // Empty state hidden because non-Owner accounts exist.
    expect(document.getElementById('account-management-empty').hidden).toBe(true);
  });

  it('shows a friendly empty state when only the Owner account exists', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: ownerOnlyRoster() }) });

    await accountManagementModule.loadAccountRoster();

    expect(document.getElementById('account-management-empty').hidden).toBe(false);
    // The Owner row itself still renders -- "empty" means no *other* accounts, not no accounts.
    expect(document.getElementById('account-management-list').innerHTML).toContain('gardener');
  });

  it('renders active Owner rows without a legacy disable control (Demote/Remove access are added by the lazy owner-actions enhancer)', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: fullRoster() }) });

    await accountManagementModule.loadAccountRoster();

    const ownerRow = document.querySelector('[data-account-id="u-owner"]');
    expect(ownerRow.querySelector('.account-management-toggle')).toBeNull();
    // fullRoster() has exactly one active Owner, so the real lazy-loaded
    // account-owner-actions.js enhancer decorates it with a sole-active-Owner hint rather than
    // Demote/Remove controls -- proving the full integration end to end.
    await vi.waitFor(() => expect(ownerRow.textContent).toContain('Only active Owner'));
    expect(ownerRow.querySelector('.account-management-demote')).toBeNull();

    const keeperRow = document.querySelector('[data-account-id="u-keeper"]');
    expect(keeperRow.querySelector('.account-management-toggle')).not.toBeNull();
  });

  it('never fetches the roster for a non-Owner session (defense in depth)', async () => {
    await boot('?terrarium=gaia');
    appState.auth = { enabled: true, authenticated: true, role: 'keeper' };
    const fetchMock = lastLoadedFetchMock;

    await accountManagementModule.loadAccountRoster();

    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/auth/accounts'))).toBe(false);
  });

  it('never fetches the roster when Local Auth is disabled and hides the loading placeholder', async () => {
    await boot('?terrarium=gaia');
    appState.auth = { enabled: false, authenticated: false, role: 'owner' };
    const fetchMock = lastLoadedFetchMock;

    await accountManagementModule.loadAccountRoster();

    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/auth/accounts'))).toBe(false);
    expect(document.getElementById('account-management-loading').hidden).toBe(true);
    expect(document.getElementById('account-management-fault').hidden).toBe(true);
  });

  it('never fetches the roster when Local Auth state is unknown and hides the loading placeholder', async () => {
    await boot('?terrarium=gaia');
    appState.auth = { role: 'owner' };
    const fetchMock = lastLoadedFetchMock;

    await accountManagementModule.loadAccountRoster();

    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/auth/accounts'))).toBe(false);
    expect(document.getElementById('account-management-loading').hidden).toBe(true);
    expect(document.getElementById('account-management-fault').hidden).toBe(true);
  });

  it('never fetches the roster in demo mode even for an authenticated Owner (issue #325)', async () => {
    await boot('?terrarium=gaia');
    appState.auth = { enabled: true, authenticated: true, role: 'owner' };
    appState.demoModeActive = true;
    const fetchMock = lastLoadedFetchMock;

    await accountManagementModule.loadAccountRoster();

    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/auth/accounts'))).toBe(false);
    expect(document.getElementById('account-management-loading').hidden).toBe(true);
    expect(document.getElementById('account-management-fault').hidden).toBe(true);
  });

  it('loads the roster for an authenticated Owner of a registered real demo-* enclosure', async () => {
    await boot('?terrarium=gaia');
    appState.auth = { enabled: true, authenticated: true, role: 'owner' };
    appState.demoModeActive = false;
    appState.activeTerrarium = 'demo-garden';
    appState.terrariumsRegistry = [{ id: 'demo-garden', name: 'Garden' }];
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ accounts: fullRoster() }) });

    expect(await accountManagementModule.loadAccountRoster()).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/auth/accounts');
    expect(document.getElementById('account-management-list').textContent).toContain('keeperkim');
  });

  it('ignores a delayed roster after entry into Demo and clears the previous account details', async () => {
    await boot();
    enableLocalAuthOwner();
    const pending = Promise.withResolvers();
    lastLoadedFetchMock.mockReturnValueOnce(pending.promise);
    const load = accountManagementModule.loadAccountRoster();
    appState.demoModeActive = true;
    await accountManagementModule.loadAccountRoster();
    pending.resolve({ ok: true, json: async () => ({ accounts: fullRoster() }) });
    await load;
    expect(document.getElementById('account-management-list').textContent).toBe('');
  });

  it('keeps a pending disable confirmation bound to the original Owner', async () => {
    await boot();
    enableLocalAuthOwner();
    const pending = Promise.withResolvers();
    global.showConfirmDialog = vi.fn(() => pending.promise);
    accountManagementModule.setupAccountManagementControls();
    lastLoadedFetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ accounts: fullRoster() }) });
    await accountManagementModule.loadAccountRoster();
    document.querySelector('.account-management-toggle').click();
    expect(global.showConfirmDialog).toHaveBeenCalledOnce();
    appState.auth = { ...appState.auth, userId: 'next-owner' };
    pending.resolve(true);
    await pending.promise;
    expect(lastLoadedFetchMock.mock.calls.some(([, opts]) => opts?.method === 'PATCH')).toBe(false);
  });

  it('shows saved alert cleanup separately from a completed account disable', async () => {
    await boot();
    enableLocalAuthOwner();
    const data = fullRoster();
    data[1].disabled = true;
    data[1].pushCleanupPending = true;
    lastLoadedFetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ accounts: data }) });
    await accountManagementModule.loadAccountRoster();
    const row = document.querySelector('[data-account-id="u-keeper"]');
    expect(row.textContent).toContain('Disabled');
    expect(row.textContent).toContain('Alert cleanup pending');
    expect(document.querySelector('[data-account-id="u-owner"]').textContent).not.toContain('Alert cleanup pending');
  });

  it('a typed auth-readiness refusal leaves Disable available without an uncertain result', async () => {
    await boot();
    enableLocalAuthOwner();
    global.showConfirmDialog = vi.fn().mockResolvedValue(true);
    global.showToast = vi.fn();
    lastLoadedFetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ accounts: fullRoster() }) })
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ code: 'AUTH_RECOVERY_REQUIRED' }) });
    accountManagementModule.setupAccountManagementControls();
    await accountManagementModule.loadAccountRoster();
    const toggle = document.querySelector('.account-management-toggle');
    toggle.click();
    await vi.waitFor(() => expect(global.showToast).toHaveBeenCalledWith(expect.stringMatching(/temporarily unavailable/i), 'error'));
    expect(toggle.isConnected).toBe(true);
    expect(toggle.disabled).toBe(false);
    expect(document.getElementById('account-management-fault').hidden).toBe(true);
  });

  it('restores a replacement Disable button after a definitive refusal', async () => {
    await boot();
    enableLocalAuthOwner();
    const receipt = Promise.withResolvers();
    global.showConfirmDialog = vi.fn().mockResolvedValue(true);
    global.showToast = vi.fn();
    lastLoadedFetchMock.mockImplementation(async (_url, options) => options?.method === 'PATCH' ? receipt.promise
      : { ok: true, json: async () => ({ accounts: fullRoster() }) });
    accountManagementModule.setupAccountManagementControls();
    await accountManagementModule.loadAccountRoster();
    const toggle = () => document.querySelector('.account-management-toggle');
    const first = toggle();
    first.click();
    await vi.waitFor(() => expect(lastLoadedFetchMock).toHaveBeenCalledTimes(2));
    await accountManagementModule.loadAccountRoster();
    expect(toggle()).not.toBe(first);
    expect(toggle().disabled).toBe(true);
    receipt.resolve({ ok: false, status: 403, json: async () => ({}) });
    await vi.waitFor(() => expect(toggle()?.disabled).toBe(false));
    expect(global.showToast).toHaveBeenCalledWith(expect.stringContaining('permission'), 'error');
    expect(lastLoadedFetchMock.mock.calls.filter(([, opts]) => opts?.method === 'PATCH')).toHaveLength(1);
  });

  it.each(['confirmed', 'offline'])('reconciles a disable reply after another roster read: %s', async outcome => {
    await boot();
    enableLocalAuthOwner();
    const receipt = Promise.withResolvers();
    global.showConfirmDialog = vi.fn().mockResolvedValue(true);
    const roster = fullRoster();
    const view = () => ({ ok: true, json: async () => ({ accounts: structuredClone(roster) }) });
    lastLoadedFetchMock.mockImplementation(async (_url, opts) => opts?.method === 'PATCH' ? receipt.promise : view());
    accountManagementModule.setupAccountManagementControls();
    await accountManagementModule.loadAccountRoster();
    document.querySelector('.account-management-toggle').click();
    await vi.waitFor(() => expect(lastLoadedFetchMock).toHaveBeenCalledTimes(2));
    await accountManagementModule.loadAccountRoster();
    roster[1].disabled = true;
    if (outcome === 'confirmed') receipt.resolve({ ok: true, json: async () => ({ disabled: true, user: roster[1] }) });
    else receipt.reject(new Error('offline'));
    await new Promise(setImmediate);
    expect(lastLoadedFetchMock).toHaveBeenCalledTimes(outcome === 'confirmed' ? 4 : 3);
    expect(document.getElementById('account-management-fault').hidden).toBe(outcome === 'confirmed');
    expect(document.querySelector('.account-management-toggle')).toBeNull();
  });

  it.each(['verified', 'failed'])('a foreground check closes disable and requires a new choice after %s status', async mode => {
    await boot();
    enableLocalAuthOwner();
    const { initializeExperimentalFeatures } = await import('../../public/app/features/experimental-features.js');
    const { enrollPasskeyFromSettings } = await import('../../public/app/features/settings/passkeys.js');
    const status = Promise.withResolvers(), confirm = Promise.withResolvers(), lifecycle = new AbortController();
    const answer = body => ({ ok: true, json: async () => body });
    const account = answer({ enabled: true, authenticated: true, user: { role: 'owner', id: 'u-owner' } });
    let returning = false;
    const check = async path => {
      if (path === '/api/auth/status') return returning ? status.promise : account;
      if (path === '/api/demo/status') return answer({ provisioned: false });
      return answer({ features: { keeper_ai: false, blue_whale: false } });
    };
    try {
      await initializeExperimentalFeatures({ state: appState, deps: { window, document, fetch: check }, actions: {} }, { signal: lifecycle.signal });
      lastLoadedFetchMock.mockResolvedValue(answer({ accounts: fullRoster() }));
      global.showConfirmDialog = vi.fn(() => confirm.promise);
      accountManagementModule.setupAccountManagementControls();
      await accountManagementModule.loadAccountRoster();
      const btn = document.querySelector('.account-management-toggle');
      btn.click();
      returning = true;
      window.dispatchEvent(new Event('focus'));
      expect(global.showConfirmDialog.mock.calls[0][0].signal?.aborted).toBe(true);
      confirm.resolve(true);
      await accountManagementModule.loadAccountRoster();
      await enrollPasskeyFromSettings();
      expect(lastLoadedFetchMock).toHaveBeenCalledOnce();
      status.resolve(mode === 'verified' ? account : { ok: false });
      await vi.waitFor(() => expect(appState.experimentalFeatures.recordProbe).toBeNull());
      await accountManagementModule.loadAccountRoster();
      expect(lastLoadedFetchMock).toHaveBeenCalledTimes(mode === 'verified' ? 2 : 1);
      expect(lastLoadedFetchMock.mock.calls.some(([, opts]) => opts?.method === 'PATCH')).toBe(false);
    } finally { lifecycle.abort(); }
  });

  it('shows a fault banner with a retry control when the roster fails to load', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, json: () => Promise.resolve({ error: 'Forbidden' }) });

    await accountManagementModule.loadAccountRoster();

    const fault = document.getElementById('account-management-fault');
    expect(fault.hidden).toBe(false);
    expect(document.getElementById('account-management-fault-detail').textContent).toBe('Forbidden');
    expect(document.getElementById('account-management-list').hidden).toBe(true);
  });

  it('shows a fault banner on a network error and retries via the retry button', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockRejectedValueOnce(new Error('network down'));

    await accountManagementModule.loadAccountRoster();

    expect(document.getElementById('account-management-fault-detail').textContent).toBe('network down');

    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: fullRoster() }) });
    accountManagementModule.setupAccountManagementControls();
    document.getElementById('btn-account-management-retry').click();

    await vi.waitFor(() => expect(document.getElementById('account-management-list').hidden).toBe(false));
  });

  it('requires confirmation before disabling, then PATCHes {disabled:true} and shows a Restoring-access hint (never a legacy Enable toggle)', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: fullRoster() }) });
    await accountManagementModule.loadAccountRoster();

    global.showConfirmDialog = vi.fn().mockResolvedValue(true);
    global.showToast = vi.fn();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ user: { id: 'u-keeper' }, disabled: true })
    });
    accountManagementModule.setupAccountManagementControls();

    const btn = document.querySelector('[data-account-id="u-keeper"] .account-management-toggle');
    expect(btn.textContent).toBe('Disable');
    btn.click();

    await vi.waitFor(() => expect(global.showToast).toHaveBeenCalled());
    expect(global.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Disable this account?',
      message: expect.stringContaining('fresh confirmation'),
      variant: 'danger'
    }));
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/accounts/u-keeper', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ disabled: true })
    }));
    expect(global.showToast).toHaveBeenCalledWith(expect.stringContaining('disabled'), 'success');
    const updatedRow = document.querySelector('[data-account-id="u-keeper"]');
    // Never a legacy Enable toggle. The account is now genuinely an eligible disabled Keeper, so
    // account-reenable.js's lazy enhancer replaces the transient placeholder hint with the real
    // Restore access control once it loads (proven directly in
    // tests/frontend/public-app-settings-account-reenable.vitest.js's roster-decoration suite).
    expect(updatedRow.querySelector('.account-management-toggle')).toBeNull();
    await vi.waitFor(() => expect(updatedRow.querySelector('.account-management-restore')).not.toBeNull());
    expect(updatedRow.innerHTML).toContain('Disabled');
  });

  it('does not PATCH when disable confirmation is dismissed', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: fullRoster() }) });
    await accountManagementModule.loadAccountRoster();

    global.showConfirmDialog = vi.fn().mockResolvedValue(false);
    global.showToast = vi.fn();
    accountManagementModule.setupAccountManagementControls();

    document.querySelector('[data-account-id="u-keeper"] .account-management-toggle').click();

    await vi.waitFor(() => expect(global.showConfirmDialog).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(1); // only the initial roster load
    expect(global.showToast).not.toHaveBeenCalled();
  });

  it('a disabled Demo account explains the lack of a restore path', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: fullRoster() }) });

    const reenableModule = await import('../../public/app/features/settings/account-reenable.js');
    const enhanceSpy = vi.spyOn(reenableModule, 'enhanceRoster');

    await accountManagementModule.loadAccountRoster();
    await vi.waitFor(() => expect(enhanceSpy).toHaveBeenCalled());

    const demoRow = document.querySelector('[data-account-id="u-demo"]');
    expect(demoRow.querySelector('.account-management-toggle')).toBeNull();
    // account-reenable.js's enhancer only ever replaces this hint for an eligible Keeper -- a
    // disabled Demo account's placeholder must still be there once that lazy module has run.
    expect(demoRow.querySelector('.account-management-restore')).toBeNull();
    expect(demoRow.querySelector('.account-management-restore-placeholder')).not.toBeNull();
    expect(demoRow.textContent).toContain('cannot be restored');
  });

  it('shows the "Access removal pending" badge and no Demote/Remove/Disable control for a pending Owner row', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    const roster = [
      { id: 'u-owner', username: 'gardener', role: 'admin', disabled: false },
      { id: 'u-owner-2', username: 'secondowner', role: 'owner', disabled: false, removed: false, revocation_pending: true }
    ];
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: roster }) });
    await accountManagementModule.loadAccountRoster();

    const pendingRow = document.querySelector('[data-account-id="u-owner-2"]');
    expect(pendingRow.querySelector('.setup-check-badge.warning').textContent).toBe('Access removal pending');
    expect(pendingRow.querySelector('.account-management-toggle')).toBeNull();
    expect(pendingRow.classList.contains('account-management-row-pending')).toBe(true);
  });

  it('shows Demote to Keeper / Remove access controls for an active Owner when another active Owner also exists', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    const roster = [
      { id: 'u-owner', username: 'gardener', role: 'admin', disabled: false },
      { id: 'u-owner-2', username: 'secondowner', role: 'owner', disabled: false }
    ];
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: roster }) });
    await accountManagementModule.loadAccountRoster();

    await vi.waitFor(() => expect(document.querySelector('[data-account-id="u-owner"] .account-management-demote')).not.toBeNull());
    expect(document.querySelector('[data-account-id="u-owner"] .account-management-remove')).not.toBeNull();
    expect(document.querySelector('[data-account-id="u-owner-2"] .account-management-demote')).not.toBeNull();
    expect(document.getElementById('account-management-empty').hidden).toBe(true);
  });

  it('shows a specific toast and leaves the row unchanged on 400 CANNOT_DISABLE_OWNER', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: fullRoster() }) });
    await accountManagementModule.loadAccountRoster();

    global.showConfirmDialog = vi.fn().mockResolvedValue(true);
    global.showToast = vi.fn();
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: () => Promise.resolve({ code: 'CANNOT_DISABLE_OWNER' }) });
    accountManagementModule.setupAccountManagementControls();

    document.querySelector('[data-account-id="u-keeper"] .account-management-toggle').click();

    await vi.waitFor(() => expect(global.showToast).toHaveBeenCalled());
    expect(global.showToast).toHaveBeenCalledWith("Owner accounts can't be disabled.", 'error');
    const btn = document.querySelector('[data-account-id="u-keeper"] .account-management-toggle');
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('Disable');
  });

  it('shows a specific toast on 404 ACCOUNT_NOT_FOUND', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: fullRoster() }) });
    await accountManagementModule.loadAccountRoster();

    global.showConfirmDialog = vi.fn().mockResolvedValue(true);
    global.showToast = vi.fn();
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, json: () => Promise.resolve({ code: 'ACCOUNT_NOT_FOUND' }) });
    accountManagementModule.setupAccountManagementControls();

    document.querySelector('[data-account-id="u-keeper"] .account-management-toggle').click();

    await vi.waitFor(() => expect(global.showToast).toHaveBeenCalled());
    expect(global.showToast).toHaveBeenCalledWith(
      'That account no longer exists. Refresh the list and try again.',
      'error'
    );
  });

  it('shows a permission toast on a 403 with no JSON code', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: fullRoster() }) });
    await accountManagementModule.loadAccountRoster();

    global.showConfirmDialog = vi.fn().mockResolvedValue(true);
    global.showToast = vi.fn();
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, json: () => Promise.resolve({}) });
    accountManagementModule.setupAccountManagementControls();

    document.querySelector('[data-account-id="u-keeper"] .account-management-toggle').click();

    await vi.waitFor(() => expect(global.showToast).toHaveBeenCalled());
    expect(global.showToast).toHaveBeenCalledWith("You don't have permission to manage accounts.", 'error');
  });

  it.each(['offline', 'wrong account'])('offers a read-only recheck after an uncertain disable (%s)', async failure => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: fullRoster() }) });
    await accountManagementModule.loadAccountRoster();

    global.showConfirmDialog = vi.fn().mockResolvedValue(true);
    global.showToast = vi.fn();
    if (failure === 'offline') fetchMock.mockRejectedValueOnce(new Error('network down'));
    else fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ user: { id: 'other' }, disabled: true }) });
    accountManagementModule.setupAccountManagementControls();

    const btn = document.querySelector('[data-account-id="u-keeper"] .account-management-toggle');
    btn.click();

    await vi.waitFor(() => expect(global.showToast).toHaveBeenCalledWith(expect.stringContaining('Reload accounts'), 'error'));
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('Disable');
    const retry = document.getElementById('btn-account-management-retry');
    expect(document.activeElement).toBe(retry);
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ accounts: fullRoster() }) });
    retry.click();
    await vi.waitFor(() => expect(document.getElementById('account-management-list').hidden).toBe(false));
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === 'PATCH')).toHaveLength(1);
  });

  it('lazy-loads the promotion module and enhances the roster when an eligible/labeled account is present', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: fullRoster() }) });

    const promotionModule = await import('../../public/app/features/settings/account-promotion.js');
    const enhanceSpy = vi.spyOn(promotionModule, 'enhanceRoster');

    await accountManagementModule.loadAccountRoster();
    await vi.waitFor(() => expect(enhanceSpy).toHaveBeenCalled());

    const [list, accounts] = enhanceSpy.mock.calls[0];
    expect(list).toBe(document.getElementById('account-management-list'));
    expect(accounts).toEqual(fullRoster());
  });

  it('never renders a Promote to Owner control for Demo, disabled, or Owner rows, only for an active enabled Keeper', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: fullRoster() }) });

    await accountManagementModule.loadAccountRoster();
    // Let the lazy-loaded enhancer's real module apply (not stubbed here -- this proves the full
    // integration end to end without duplicating account-promotion.js's own unit tests).
    await vi.waitFor(() => {
      expect(document.querySelector('[data-account-id="u-keeper"] .account-management-promote')).not.toBeNull();
    });

    expect(document.querySelector('[data-account-id="u-owner"] .account-management-promote')).toBeNull();
    expect(document.querySelector('[data-account-id="u-demo"] .account-management-promote')).toBeNull();
  });

  it('never renders a Promote to Owner control for a disabled Keeper', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    const roster = fullRoster();
    roster[1].disabled = true; // the Keeper row
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: roster }) });

    await accountManagementModule.loadAccountRoster();
    await vi.waitFor(() => {
      // The (eventually-visible) Restore access control proves the roster finished rendering,
      // including the lazy account-reenable.js enhancer.
      expect(document.querySelector('[data-account-id="u-keeper"] .account-management-restore')).not.toBeNull();
    });

    expect(document.querySelector('[data-account-id="u-keeper"] .account-management-promote')).toBeNull();
  });

  it('renders the explicit continuity display_label as its own line, never substituting username/email', async () => {
    await boot('?terrarium=gaia');
    enableLocalAuthOwner();
    const fetchMock = lastLoadedFetchMock;
    const roster = fullRoster();
    roster[1].display_label = 'Second keeper';
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: roster }) });

    await accountManagementModule.loadAccountRoster();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-account-id="u-keeper"] .account-management-continuity')).not.toBeNull();
    });

    const continuityEl = document.querySelector('[data-account-id="u-keeper"] .account-management-continuity');
    expect(continuityEl.textContent).toBe('Second keeper');
    // No display_label on the Owner row -- no continuity paragraph should appear at all.
    expect(document.querySelector('[data-account-id="u-owner"] .account-management-continuity')).toBeNull();
  });
});
