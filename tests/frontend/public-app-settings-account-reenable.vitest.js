import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lastLoadedFetchMock, loadApp } from './helpers/load-app.js';

let appState;

// A trimmed but structurally faithful copy of the real modal markup in
// public/html/14-tab-settings-data-protection-support-manage.html, plus the roster list container
// enhanceRoster() decorates.
const MODAL_HTML = `
  <div id="account-management-section"><h3>Account Management</h3></div>
  <div id="account-management-list" class="setup-check-list"></div>
  <div class="benchmark-modal account-reenable-modal" id="account-reenable-modal" hidden>
    <div class="benchmark-modal-card glass-card" id="account-reenable-card" role="dialog" aria-modal="true" aria-labelledby="account-reenable-title" tabindex="-1">
      <div class="benchmark-modal-header">
        <div>
          <h3 id="account-reenable-title">Restore access</h3>
          <p id="account-reenable-step-indicator" class="account-promotion-step-indicator" aria-hidden="true"></p>
        </div>
        <button type="button" class="btn-close" id="btn-account-reenable-close" aria-label="Close dialog">×</button>
      </div>
      <p id="account-reenable-announce" class="visually-hidden" role="status" aria-live="polite"></p>
      <div class="benchmark-modal-body">
        <p id="account-reenable-target-identity" class="account-promotion-identity"></p>
        <div id="account-reenable-step-reauth">
          <p class="section-desc">Confirm it's really you before restoring <strong id="account-reenable-reauth-target"></strong>'s access.</p>
          <p id="account-reenable-reauth-message" class="account-promotion-message" role="alert" hidden></p>
          <div class="form-group">
            <label for="account-reenable-password" class="form-label">Password</label>
            <input type="password" id="account-reenable-password" class="form-control" autocomplete="current-password">
          </div>
          <div class="account-promotion-reauth-actions">
            <button type="button" id="btn-account-reenable-password" class="btn secondary">Confirm with password</button>
            <button type="button" id="btn-account-reenable-passkey" class="btn secondary" hidden>Confirm with a passkey</button>
          </div>
        </div>
        <div id="account-reenable-step-review" hidden>
          <dl class="account-promotion-review">
            <div><dt>Account</dt><dd id="account-reenable-review-identity"></dd></div>
          </dl>
          <p id="account-reenable-review-message" class="account-promotion-message" role="alert" hidden></p>
        </div>
      </div>
      <div class="benchmark-modal-footer account-promotion-actions">
        <button type="button" id="btn-account-reenable-cancel" class="btn secondary">Cancel</button>
        <button type="button" id="btn-account-reenable-confirm" class="btn primary" hidden>Restore access</button>
      </div>
    </div>
  </div>
`;

const DISABLED_KEEPER = { id: 'keeper-1', username: 'keeperkim', role: 'keeper', disabled: true, removed: false };

let reenableModule;

async function boot(search = '') {
  const app = await loadApp(search);
  appState = (await import('../../public/app/app-state.js')).appState;
  document.body.innerHTML += MODAL_HTML;
  reenableModule = await import('../../public/app/features/settings/account-reenable.js');
  return app;
}

function el(id) { return document.getElementById(id); }

function mockRosterFetch(fetchMock, accounts, authorityRevision = 3) {
  fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts, authority_revision: authorityRevision }) });
}

async function openModalFor(fetchMock, account = DISABLED_KEEPER, authorityRevision = 3) {
  mockRosterFetch(fetchMock, [{ id: 'owner-1', role: 'owner', disabled: false }, account], authorityRevision);
  await reenableModule.openReenableModal({ account });
}

async function advanceToReview(fetchMock) {
  await openModalFor(fetchMock);
  fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision
  fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ grant: 'g1', expires_at: '2026-01-01T00:05:00.000Z' }) });
  el('account-reenable-password').value = 'hunter2';
  el('btn-account-reenable-password').click();
  await vi.waitFor(() => expect(el('account-reenable-step-review').hidden).toBe(false));
}

describe('Evergreen EV-03B account restore-access modal', () => {
  let originalToast;

  beforeEach(() => {
    originalToast = global.showToast;
  });

  afterEach(() => {
    global.showToast = originalToast;
    delete global.showToast;
    appState.auth = { enabled: false, authenticated: false, role: null, userId: null };
  });

  describe('opening', () => {
    it('re-fetches a fresh roster on open and shows exact identity and step 1 (no labels step)', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      expect(el('account-reenable-modal').hidden).toBe(false);
      expect(el('account-reenable-target-identity').textContent).toContain('keeperkim');
      expect(el('account-reenable-target-identity').textContent).toContain('Restore access');
      expect(el('account-reenable-reauth-target').textContent).toBe('keeperkim');
      expect(el('account-reenable-step-reauth').hidden).toBe(false);
      expect(el('account-reenable-step-review').hidden).toBe(true);
      expect(el('btn-account-reenable-confirm').hidden).toBe(true);
    });

    it('never opens and toasts instead when the target is no longer restorable', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      mockRosterFetch(fetchMock, [{ id: 'owner-1', role: 'owner', disabled: false }]); // keeper-1 gone

      await reenableModule.openReenableModal({ account: DISABLED_KEEPER });

      expect(el('account-reenable-modal').hidden).toBe(true);
      expect(global.showToast).toHaveBeenCalledWith('This account is no longer available to restore.', 'error');
    });

    it.each([
      ['already active', { ...DISABLED_KEEPER, disabled: false }],
      ['revocation_pending', { ...DISABLED_KEEPER, revocation_pending: true }],
      ['non-keeper role', { ...DISABLED_KEEPER, role: 'demo' }]
    ])('never opens for a %s target even if the click came from a stale row', async (_name, account) => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      mockRosterFetch(fetchMock, [account]);

      await reenableModule.openReenableModal({ account: DISABLED_KEEPER });

      expect(el('account-reenable-modal').hidden).toBe(true);
    });

    it('opens for a removed (remove-access tombstone) Keeper identically to an ordinary disabled one', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock, { ...DISABLED_KEEPER, removed: true });

      expect(el('account-reenable-modal').hidden).toBe(false);
    });
  });

  describe('roster decoration', () => {
    it('replaces the disabled-account placeholder hint with a Restore access button for an eligible Keeper', async () => {
      await boot('?terrarium=gaia');
      const list = document.createElement('div');
      list.innerHTML = `
        <div class="account-management-row" data-account-id="keeper-1">
          <div><strong>keeperkim</strong></div>
          <div class="setup-check-actions">
            <span class="account-management-hint account-management-restore-placeholder">Restoring access needs fresh confirmation.</span>
          </div>
        </div>
      `;
      document.body.appendChild(list);

      reenableModule.enhanceRoster(list, [DISABLED_KEEPER]);

      expect(list.querySelector('[data-account-id="keeper-1"] .account-management-restore-placeholder')).toBeNull();
      const btn = list.querySelector('[data-account-id="keeper-1"] .account-management-restore');
      expect(btn).not.toBeNull();
      expect(btn.textContent).toBe('Restore access');
    });

    it('leaves the placeholder untouched for a disabled Demo account (no restore path exists yet)', async () => {
      await boot('?terrarium=gaia');
      const list = document.createElement('div');
      list.innerHTML = `
        <div class="account-management-row" data-account-id="demo-1">
          <div><strong>demoguest</strong></div>
          <div class="setup-check-actions">
            <span class="account-management-hint account-management-restore-placeholder">Restoring access needs fresh confirmation.</span>
          </div>
        </div>
      `;
      document.body.appendChild(list);

      reenableModule.enhanceRoster(list, [{ id: 'demo-1', role: 'demo', disabled: true }]);

      expect(list.querySelector('[data-account-id="demo-1"] .account-management-restore')).toBeNull();
      expect(list.querySelector('[data-account-id="demo-1"] .account-management-restore-placeholder')).not.toBeNull();
    });

    it('never decorates an active (non-disabled) account', async () => {
      await boot('?terrarium=gaia');
      const list = document.createElement('div');
      list.innerHTML = `<div class="account-management-row" data-account-id="keeper-2"><div><strong>k2</strong></div><div class="setup-check-actions"></div></div>`;
      document.body.appendChild(list);

      reenableModule.enhanceRoster(list, [{ id: 'keeper-2', role: 'keeper', disabled: false }]);

      expect(list.querySelector('[data-account-id="keeper-2"] .account-management-restore')).toBeNull();
    });
  });

  describe('step 1: password re-auth', () => {
    it('requires a password before submitting', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      el('btn-account-reenable-password').click();
      await Promise.resolve();
      expect(el('account-reenable-reauth-message').hidden).toBe(false);
      expect(el('account-reenable-reauth-message').textContent).toContain('Enter your password');
    });

    it('sends the exact frozen reenable_keeper/keeper action binding and clears the password field', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ grant: 'g1', expires_at: '2026-01-01T00:05:00.000Z' }) });

      el('account-reenable-password').value = 'hunter2';
      el('btn-account-reenable-password').click();
      await vi.waitFor(() => expect(el('account-reenable-step-review').hidden).toBe(false));

      expect(el('account-reenable-password').value).toBe('');
      const call = fetchMock.mock.calls.find(([url]) => String(url).includes('/api/auth/reauth/password'));
      expect(JSON.parse(call[1].body)).toEqual({
        password: 'hunter2', target_id: 'keeper-1', action: 'reenable_keeper', final_role: 'keeper', authority_revision: 3
      });
    });

    it('shows a generic message and stays on step 1 on a 401', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({ code: 'REAUTH_FAILED' }) });

      el('account-reenable-password').value = 'wrong';
      el('btn-account-reenable-password').click();
      await vi.waitFor(() => expect(el('account-reenable-reauth-message').hidden).toBe(false));

      expect(el('account-reenable-step-review').hidden).toBe(true);
    });

    it('shows the passkey option only when capability reports it available', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      const originalIsSecureContext = window.isSecureContext;
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });

      // The capability check runs right when the modal opens (there is no labels step to advance
      // past first), so the fake capability response queues immediately after the roster fetch.
      mockRosterFetch(fetchMock, [{ id: 'owner-1', role: 'owner', disabled: false }, DISABLED_KEEPER]);
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ secureContextEligible: true, signinEnabled: true }) });
      await reenableModule.openReenableModal({ account: DISABLED_KEEPER });

      await vi.waitFor(() => expect(el('btn-account-reenable-passkey').hidden).toBe(false));
      Object.defineProperty(window, 'isSecureContext', { value: originalIsSecureContext, configurable: true });
    });
  });

  describe('step 2: review and confirm', () => {
    it('shows the exact target identity with one primary Restore access action', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);

      expect(el('account-reenable-review-identity').textContent).toBe('keeperkim');
      expect(el('btn-account-reenable-confirm').hidden).toBe(false);
      expect(el('btn-account-reenable-confirm').className).toMatch(/\bprimary\b/);
    });

    it('confirms with the exact frozen body (no labels), toasts, updates the roster, and closes', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-1' };
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({
        ok: true, status: 200, json: () => Promise.resolve({ user: { id: 'keeper-1', role: 'keeper' }, authority_revision: 4 })
      });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [], authority_revision: 4 }) });

      el('btn-account-reenable-confirm').click();
      await vi.waitFor(() => expect(global.showToast).toHaveBeenCalled());

      const call = fetchMock.mock.calls.find(([url]) => String(url).includes('/reenable'));
      expect(JSON.parse(call[1].body)).toEqual({ grant: 'g1', authority_revision: 3 });
      expect(global.showToast).toHaveBeenCalledWith('keeperkim\u2019s access was restored.', 'success');
      expect(el('account-reenable-modal').hidden).toBe(true);
    });

    it('on ACCOUNT_REENABLE_DENIED, reloads the roster and returns to re-auth', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: false, status: 403, json: () => Promise.resolve({ code: 'ACCOUNT_REENABLE_DENIED' }) });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [DISABLED_KEEPER], authority_revision: 9 }) });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [DISABLED_KEEPER], authority_revision: 9 }) });

      el('btn-account-reenable-confirm').click();
      await vi.waitFor(() => expect(el('account-reenable-step-reauth').hidden).toBe(false));

      expect(el('account-reenable-reauth-message').hidden).toBe(false);
      expect(el('account-reenable-step-review').hidden).toBe(true);
    });

    it('reconciles a NETWORK_ERROR as success when the reconciliation roster shows the target now active and an advanced revision', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-1' };
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockRejectedValueOnce(new Error('offline'));
      const restored = { accounts: [{ id: 'keeper-1', username: 'keeperkim', role: 'keeper', disabled: false, removed: false }], authority_revision: 4 };
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(restored) });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(restored) });

      el('btn-account-reenable-confirm').click();
      await vi.waitFor(() => expect(global.showToast).toHaveBeenCalled());

      expect(global.showToast).toHaveBeenCalledWith('keeperkim\u2019s access was restored.', 'success');
    });

    it('retains the grant/review step for a safe retry when reconciliation shows the target still disabled at the same revision', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockRejectedValueOnce(new Error('offline'));
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [DISABLED_KEEPER], authority_revision: 3 }) });

      el('btn-account-reenable-confirm').click();
      await vi.waitFor(() => expect(el('account-reenable-review-message').hidden).toBe(false));

      expect(el('account-reenable-review-message').textContent).toContain('has not been restored yet');
      expect(el('account-reenable-step-review').hidden).toBe(false);
      expect(global.showToast).not.toHaveBeenCalled();
    });
  });

  describe('focus restoration', () => {
    it('awaits a fresh roster render before closing and moves focus to the surviving row', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-1' };
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({
        ok: true, status: 200, json: () => Promise.resolve({ user: { id: 'keeper-1', role: 'keeper' }, authority_revision: 4 })
      });
      const restoredRoster = { accounts: [{ id: 'keeper-1', username: 'keeperkim', role: 'keeper', disabled: false, removed: false }], authority_revision: 4 };
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(restoredRoster) });

      el('btn-account-reenable-confirm').click();
      await vi.waitFor(() => expect(el('account-reenable-modal').hidden).toBe(true));

      const row = document.querySelector('.account-management-row[data-account-id="keeper-1"]');
      expect(row).not.toBeNull();
      expect(document.activeElement).toBe(row);
      expect(row.tabIndex).toBe(-1);
    });
  });

  describe('cancel, close, and keyboard behavior', () => {
    it('Cancel closes the modal, clears the password field, and restores focus without any discard prompt', async () => {
      await boot('?terrarium=gaia');
      const trigger = document.createElement('button');
      document.body.appendChild(trigger);
      trigger.focus();
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      el('account-reenable-password').value = 'leftover';
      el('btn-account-reenable-cancel').click();

      expect(el('account-reenable-modal').hidden).toBe(true);
      expect(el('account-reenable-password').value).toBe('');
      expect(document.activeElement).toBe(trigger);
    });

    it('Escape closes the modal', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(el('account-reenable-modal').hidden).toBe(true);
    });

    it('clicking the modal backdrop closes it', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      el('account-reenable-modal').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      expect(el('account-reenable-modal').hidden).toBe(true);
    });
  });

  describe('stale async operations cannot mutate a closed/reopened modal', () => {
    it('a confirm response that resolves after Cancel never toasts or reopens the modal', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      let resolveConfirm;
      fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveConfirm = resolve; }));

      el('btn-account-reenable-confirm').click();
      await vi.waitFor(() => expect(el('btn-account-reenable-confirm').disabled).toBe(true));

      el('btn-account-reenable-cancel').click();
      expect(el('account-reenable-modal').hidden).toBe(true);

      resolveConfirm({ ok: true, status: 200, json: () => Promise.resolve({ user: { id: 'keeper-1', role: 'keeper' }, authority_revision: 4 }) });
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

      expect(global.showToast).not.toHaveBeenCalled();
      expect(el('account-reenable-modal').hidden).toBe(true);
    });
  });
});
