import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lastLoadedFetchMock, loadApp } from './helpers/load-app.js';
import { passkeyBrowser } from './helpers/passkey-browser.js';

vi.mock('../../public/vendor/simplewebauthn-browser/index.js', () => ({
  startAuthentication: vi.fn(async () => ({ id: 'test-credential', type: 'public-key' }))
}));

let appState;
let idleReturn;
let stopDraftTracking;
let unloadGuard;
let uninstallUnloadGuard;

// A trimmed but structurally faithful copy of the real modal markup in
// public/html/14-tab-settings-data-protection-support-manage.html, plus the roster list container
// enhanceRoster() decorates.
const MODAL_HTML = `
  <div id="account-management-section"><h3>Account Management</h3></div>
  <div id="account-management-list" class="setup-check-list"></div>
  <div class="benchmark-modal account-owner-action-modal" id="account-owner-action-modal" data-draft-policy="fields" data-draft-owner="settings" data-draft-surface="account" hidden>
    <div class="benchmark-modal-card glass-card" id="account-owner-action-card" role="dialog" aria-modal="true" aria-labelledby="account-owner-action-title" aria-describedby="account-owner-action-target-identity" tabindex="-1">
      <div class="benchmark-modal-header">
        <div>
          <h3 id="account-owner-action-title">Demote to Keeper</h3>
          <p id="account-owner-action-step-indicator" class="account-promotion-step-indicator" aria-hidden="true"></p>
        </div>
        <button type="button" class="btn-close" id="btn-account-owner-action-close" aria-label="Close dialog">×</button>
      </div>
      <p id="account-owner-action-announce" class="visually-hidden" role="status" aria-live="polite"></p>
      <div class="benchmark-modal-body">
        <p id="account-owner-action-target-identity" class="account-promotion-identity"></p>
        <p id="account-owner-action-self-warning" class="account-promotion-message" role="alert" hidden></p>
        <div id="account-owner-action-step-labels">
          <div class="form-group">
            <label for="account-owner-action-actor-label" class="form-label">Your display label</label>
            <input type="text" id="account-owner-action-actor-label" class="form-control" maxlength="160" autocomplete="off">
          </div>
          <div class="form-group">
            <label for="account-owner-action-subject-label" class="form-label">This account's display label</label>
            <input type="text" id="account-owner-action-subject-label" class="form-control" maxlength="160" autocomplete="off">
          </div>
        </div>
        <div id="account-owner-action-step-reauth" hidden>
          <p id="account-owner-action-reauth-intro" class="section-desc">Confirm it's really you before changing <strong id="account-owner-action-reauth-target"></strong>'s access.</p>
          <p id="account-owner-action-reauth-message" class="account-promotion-message" role="alert" hidden></p>
          <template id="account-owner-action-password-template">
            <div class="form-group">
              <label for="account-owner-action-password" class="form-label">Password</label>
              <input type="password" id="account-owner-action-password" class="form-control" autocomplete="current-password" data-draft-policy="ignore">
            </div>
          </template>
          <div class="account-promotion-reauth-actions">
            <button type="button" id="btn-account-owner-action-password" class="btn secondary">Confirm with password</button>
            <button type="button" id="btn-account-owner-action-passkey" class="btn secondary" hidden>Confirm with a passkey</button>
          </div>
        </div>
        <div id="account-owner-action-step-review" hidden>
          <dl class="account-promotion-review">
            <div><dt>Account</dt><dd id="account-owner-action-review-identity"></dd></div>
            <div><dt>Your label</dt><dd id="account-owner-action-review-actor-label"></dd></div>
            <div><dt>Their label</dt><dd id="account-owner-action-review-subject-label"></dd></div>
            <div><dt>Role change</dt><dd id="account-owner-action-review-role-change">Owner &rarr; Keeper</dd></div>
          </dl>
          <p id="account-owner-action-review-explanation" class="section-desc"></p>
          <div id="account-owner-action-self-ack-row" hidden>
            <label class="form-check"><input type="checkbox" id="account-owner-action-self-ack" data-draft-policy="ignore">I understand this ends my own Owner access and signs me out.</label>
          </div>
          <p id="account-owner-action-review-message" class="account-promotion-message" role="alert" hidden></p>
        </div>
      </div>
      <div class="benchmark-modal-footer account-promotion-actions">
        <button type="button" id="btn-account-owner-action-cancel" class="btn secondary">Cancel</button>
        <button type="button" id="btn-account-owner-action-continue" class="btn primary">Continue</button>
        <button type="button" id="btn-account-owner-action-confirm" class="btn danger" hidden>Confirm</button>
      </div>
    </div>
  </div>
`;

const OWNER_A = { id: 'owner-a', username: 'owneralice', role: 'owner', disabled: false };
const OWNER_B = { id: 'owner-b', username: 'ownerbob', role: 'owner', disabled: false };

let ownerActionsModule;

async function boot(search = '') {
  const app = await loadApp(search);
  passkeyBrowser();
  idleReturn = await import('../../public/app/core/idle-return.js');
  unloadGuard = await import('../../public/app/core/unload-guard.js');
  appState = (await import('../../public/app/app-state.js')).appState;
  appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
  document.body.innerHTML += MODAL_HTML;
  ownerActionsModule = await import('../../public/app/features/settings/account-owner-actions.js');
  return app;
}

function bindDraftTracker() {
  stopDraftTracking?.();
  stopDraftTracking = idleReturn.bindIdleReturn({ state: appState, deps: {} }, {
    reload: vi.fn(), rendered: field => !field.closest('[hidden]')
  });
}

function el(id) { return document.getElementById(id); }

function mockRosterFetch(fetchMock, accounts, authorityRevision = 3) {
  fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts, authority_revision: authorityRevision }) });
}

async function openModalFor(fetchMock, { account = OWNER_B, others = [OWNER_A], authorityRevision = 3 } = {}) {
  mockRosterFetch(fetchMock, [...others, account], authorityRevision);
  await ownerActionsModule.openOwnerActionModal({ account, action: 'demote_owner' });
}

async function advanceToReauth(fetchMock, opts) {
  await openModalFor(fetchMock, opts);
  fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision + passkey capability
  if (opts?.passkeyAvailable) fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ secureContextEligible: true, signinEnabled: true }) });
  if (opts?.draftLabels) el('account-owner-action-actor-label').dispatchEvent(new window.Event('focusin', { bubbles: true }));
  el('account-owner-action-actor-label').value = 'Household Owner';
  if (opts?.draftLabels) el('account-owner-action-actor-label').dispatchEvent(new window.Event('input', { bubbles: true }));
  el('account-owner-action-subject-label').value = 'Second Owner';
  el('btn-account-owner-action-continue').click();
  await vi.waitFor(() => expect(el('account-owner-action-step-reauth').hidden).toBe(false));
}

async function advanceToReview(fetchMock, opts) {
  await advanceToReauth(fetchMock, opts);
  fetchMock.mockResolvedValueOnce({ ok: false });
  fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ grant: 'g1', expires_at: '2026-01-01T00:05:00.000Z' }) });
  el('account-owner-action-password').value = 'hunter2';
  el('btn-account-owner-action-password').click();
  await vi.waitFor(() => expect(el('account-owner-action-step-review').hidden).toBe(false));
}

describe('Evergreen EV-03B account owner-action (Demote/Remove access) modal', () => {
  let originalToast;

  beforeEach(() => {
    originalToast = global.showToast;
    window.sessionStorage?.clear();
  });

  afterEach(() => {
    uninstallUnloadGuard?.();
    uninstallUnloadGuard = null;
    stopDraftTracking?.();
    stopDraftTracking = null;
    idleReturn?.releaseFieldDrafts(document);
    global.showToast = originalToast;
    delete global.showToast;
    appState.auth = { enabled: false, authenticated: false, role: null, userId: null };
    window.sessionStorage?.clear();
  });

  describe('explicit credential lifecycle (#969)', () => {
    it('mounts the same accessible password group only in re-auth and recreates a blank Enter-enabled field', async () => {
      await boot('?terrarium=gaia');
      bindDraftTracker();
      const fetchMock = lastLoadedFetchMock;
      expect(el('account-owner-action-password')).toBeNull();
      await openModalFor(fetchMock);
      expect(el('account-owner-action-password')).toBeNull();
      await advanceToReauth(fetchMock);
      const first = el('account-owner-action-password');
      expect(first.parentElement.outerHTML).toBe(el('account-owner-action-password-template').content.querySelector('.form-group').outerHTML);
      expect(first.labels[0].textContent).toBe('Password');
      expect(el('account-owner-action-card').getAttribute('aria-describedby')).toBe('account-owner-action-target-identity');
      first.focus();
      first.value = '  autofilled password\t ';
      first.dispatchEvent(new window.Event('input', { bubbles: true }));
      expect(idleReturn.hasUnsavedDrafts()).toBe(false);
      ownerActionsModule.closeOwnerActionModal();
      expect(first.value).toBe('');
      expect(first.isConnected).toBe(false);
      expect(el('account-owner-action-password')).toBeNull();
      const closedLabel = el('account-owner-action-actor-label');
      closedLabel.dispatchEvent(new window.Event('focusin', { bubbles: true }));
      closedLabel.value = 'closed control cannot start a draft';
      closedLabel.dispatchEvent(new window.Event('input', { bubbles: true }));
      expect(idleReturn.hasUnsavedDrafts()).toBe(false);

      await advanceToReauth(fetchMock);
      const second = el('account-owner-action-password');
      expect(second).not.toBe(first);
      expect(second.value).toBe('');
      await vi.waitFor(() => expect(document.activeElement).toBe(second));
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ grant: 'fresh-grant', expires_at: '2026-01-01T00:05:00.000Z' }) });
      second.value = ' \tbyte-exact password\t ';
      second.dispatchEvent(new window.Event('input', { bubbles: true }));
      second.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      expect(second.value).toBe('');
      await vi.waitFor(() => expect(el('account-owner-action-step-review').hidden).toBe(false));
      expect(second.isConnected).toBe(false);
      expect(el('account-owner-action-password')).toBeNull();
      const request = fetchMock.mock.calls.find(([url]) => String(url).includes('/reauth/password'));
      expect(JSON.parse(request[1].body).password).toBe(' \tbyte-exact password\t ');
      expect(idleReturn.hasUnsavedDrafts()).toBe(false);
    });

    it('recovers an expired grant with fresh blank re-auth while keeping genuine continuity label drafts protected', async () => {
      await boot('?terrarium=gaia');
      bindDraftTracker();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock, { draftLabels: true });
      expect(el('account-owner-action-password')).toBeNull();
      expect(idleReturn.hasUnsavedDrafts()).toBe(true);
      expect(idleReturn.draftDetails()).toMatchObject({ owner: 'settings', surface: 'account', fieldRole: 'text' });
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: () => Promise.resolve({ code: 'GRANT_EXPIRED' }) });
      mockRosterFetch(fetchMock, [OWNER_A, OWNER_B]);
      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => expect(el('account-owner-action-step-reauth').hidden).toBe(false));
      const password = el('account-owner-action-password');
      expect(password.value).toBe('');
      await vi.waitFor(() => expect(document.activeElement).toBe(password));
      expect(el('account-owner-action-actor-label').value).toBe('Household Owner');
      expect(el('account-owner-action-subject-label').value).toBe('Second Owner');
      expect(idleReturn.hasUnsavedDrafts()).toBe(true);
      ownerActionsModule.closeOwnerActionModal();
      expect(idleReturn.hasUnsavedDrafts()).toBe(false);
    });

    it('wipes/removes an unused autofilled password when passkey confirmation advances to review', async () => {
      await boot('?terrarium=gaia');
      bindDraftTracker();
      const fetchMock = lastLoadedFetchMock;
      const secure = window.isSecureContext;
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      try {
        await advanceToReauth(fetchMock, { passkeyAvailable: true });
        await vi.waitFor(() => expect(el('btn-account-owner-action-passkey').hidden).toBe(false));
        const password = el('account-owner-action-password');
        password.focus();
        password.value = 'unused autofill';
        password.dispatchEvent(new window.Event('input', { bubbles: true }));
        fetchMock.mockResolvedValueOnce({ ok: false });
        fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ options: { challenge: 'test' }, ceremonyHandle: 'h1' }) });
        fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ grant: 'passkey-grant', expires_at: '2026-01-01T00:05:00.000Z' }) });
        el('btn-account-owner-action-passkey').click();
        await vi.waitFor(() => expect(el('account-owner-action-step-review').hidden).toBe(false));
        expect(password.value).toBe('');
        expect(password.isConnected).toBe(false);
        expect(el('account-owner-action-password')).toBeNull();
        expect(idleReturn.hasUnsavedDrafts()).toBe(false);
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/reauth/password'))).toBe(false);
      } finally {
        Object.defineProperty(window, 'isSecureContext', { value: secure, configurable: true });
      }
    });

    it('holds the independent account guard through deferred response body and roster reconciliation with zero field drafts', async () => {
      await boot('?terrarium=gaia');
      bindDraftTracker();
      uninstallUnloadGuard = unloadGuard.installUnloadGuard(window);
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      idleReturn.releaseFieldDrafts(document);
      expect(idleReturn.hasUnsavedDrafts()).toBe(false);
      fetchMock.mockResolvedValueOnce({ ok: false });
      let resolveBody;
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: () => new Promise(resolve => { resolveBody = resolve; }) });
      el('btn-account-owner-action-confirm').click();
      expect(unloadGuard.blockingReasons()).toContain('account-operation');
      await vi.waitFor(() => expect(resolveBody).toBeTypeOf('function'));
      expect(idleReturn.hasUnsavedDrafts()).toBe(false);
      const blocked = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(blocked);
      expect(blocked.defaultPrevented).toBe(true);
      let resolveRoster;
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
      fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveRoster = resolve; }));
      resolveBody({ operation_id: 'op-body', phase: 'complete' });
      await vi.waitFor(() => expect(resolveRoster).toBeTypeOf('function'));
      expect(idleReturn.hasUnsavedDrafts()).toBe(false);
      expect(unloadGuard.blockingReasons()).toContain('account-operation');
      expect(el('btn-account-owner-action-close').disabled).toBe(true);
      ownerActionsModule.closeOwnerActionModal();
      expect(el('account-owner-action-modal').hidden).toBe(false);
      resolveRoster({ ok: true, json: () => Promise.resolve({ accounts: [OWNER_A, { ...OWNER_B, role: 'keeper' }], authority_revision: 4 }) });
      await vi.waitFor(() => expect(el('account-owner-action-modal').hidden).toBe(true));
      expect(unloadGuard.blockingReasons()).not.toContain('account-operation');
      expect(idleReturn.hasUnsavedDrafts()).toBe(false);
    });
  });

  describe('opening', () => {
    it('re-fetches a fresh roster on open and shows exact identity/role-change copy', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      expect(el('account-owner-action-modal').hidden).toBe(false);
      expect(el('account-owner-action-target-identity').textContent).toContain('ownerbob');
      expect(el('account-owner-action-target-identity').textContent).toContain('Owner \u2192 Keeper');
      expect(el('account-owner-action-title').textContent).toBe('Demote to Keeper');
      expect(el('account-owner-action-self-warning').hidden).toBe(true);
    });

    it('shows the self-warning banner when acting on your own account', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock, { account: OWNER_A, others: [OWNER_B] });

      expect(el('account-owner-action-self-warning').hidden).toBe(false);
      expect(el('account-owner-action-self-warning').textContent).toContain('signs you out');
    });

    it('never shows the modal and toasts instead when the target is no longer an eligible active Owner', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      mockRosterFetch(fetchMock, [OWNER_A]); // owner-b gone

      await ownerActionsModule.openOwnerActionModal({ account: OWNER_B, action: 'demote_owner' });

      expect(el('account-owner-action-modal').hidden).toBe(true);
      expect(global.showToast).toHaveBeenCalledWith('This account is no longer available for this change.', 'error');
    });

    it('never opens when the target would be the sole active Owner', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      mockRosterFetch(fetchMock, [OWNER_B]); // only one active Owner now

      await ownerActionsModule.openOwnerActionModal({ account: OWNER_B, action: 'demote_owner' });

      expect(el('account-owner-action-modal').hidden).toBe(true);
      expect(global.showToast).toHaveBeenCalledWith('This account is no longer available for this change.', 'error');
    });

    it.each([
      ['disabled', { ...OWNER_B, disabled: true }],
      ['removed', { ...OWNER_B, removed: true }],
      ['revocation_pending', { ...OWNER_B, revocation_pending: true }]
    ])('never opens for a %s target even if the click came from a stale row', async (_name, account) => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      mockRosterFetch(fetchMock, [OWNER_A, account]);

      await ownerActionsModule.openOwnerActionModal({ account: OWNER_B, action: 'demote_owner' });

      expect(el('account-owner-action-modal').hidden).toBe(true);
    });
  });

  describe('roster decoration: eligibility, sole-Owner suppression, pending panel', () => {
    it('adds Demote/Remove buttons only for active Owners when 2+ Owners exist', async () => {
      await boot('?terrarium=gaia');
      const list = document.createElement('div');
      list.innerHTML = `
        <div class="account-management-row" data-account-id="owner-a"><div><strong>a</strong></div><div class="setup-check-actions"></div></div>
        <div class="account-management-row" data-account-id="owner-b"><div><strong>b</strong></div><div class="setup-check-actions"></div></div>
      `;
      document.body.appendChild(list);

      ownerActionsModule.enhanceRoster(list, [OWNER_A, OWNER_B]);

      expect(list.querySelector('[data-account-id="owner-a"] .account-management-demote')).not.toBeNull();
      expect(list.querySelector('[data-account-id="owner-a"] .account-management-remove')).not.toBeNull();
      expect(list.querySelector('[data-account-id="owner-b"] .account-management-demote')).not.toBeNull();
    });

    it('shows a sole-active-Owner hint instead of Demote/Remove when only one active Owner remains', async () => {
      await boot('?terrarium=gaia');
      const list = document.createElement('div');
      list.innerHTML = `<div class="account-management-row" data-account-id="owner-a"><div><strong>a</strong></div><div class="setup-check-actions"></div></div>`;
      document.body.appendChild(list);

      ownerActionsModule.enhanceRoster(list, [OWNER_A]);

      expect(list.querySelector('[data-account-id="owner-a"] .account-management-demote')).toBeNull();
      expect(list.textContent).toContain('Only active Owner');
    });

    it('never decorates a keeper/demo row', async () => {
      await boot('?terrarium=gaia');
      const list = document.createElement('div');
      list.innerHTML = `<div class="account-management-row" data-account-id="k1"><div><strong>k</strong></div><div class="setup-check-actions"></div></div>`;
      document.body.appendChild(list);

      ownerActionsModule.enhanceRoster(list, [OWNER_A, OWNER_B, { id: 'k1', role: 'keeper', disabled: false }]);

      expect(list.querySelector('[data-account-id="k1"] .account-management-demote')).toBeNull();
    });

    it('renders a pending panel with Check status / Retry for a revocation_pending Owner row', async () => {
      await boot('?terrarium=gaia');
      const list = document.createElement('div');
      list.innerHTML = `<div class="account-management-row" data-account-id="owner-p"><div><strong>p</strong></div><div class="setup-check-actions"></div></div>`;
      document.body.appendChild(list);

      ownerActionsModule.enhanceRoster(list, [OWNER_A, OWNER_B, { id: 'owner-p', role: 'owner', disabled: false, removed: false, revocation_pending: true }]);

      const panel = list.querySelector('[data-account-id="owner-p"] .account-management-pending-panel');
      expect(panel).not.toBeNull();
      expect(panel.querySelector('.account-management-pending-op-input')).not.toBeNull();
      expect(panel.querySelector('.account-management-pending-check')).not.toBeNull();
      expect(panel.querySelector('.account-management-pending-retry')).not.toBeNull();
    });

    it('pre-fills the operation id and shows the remembered phase when this browser started the pending operation', async () => {
      await boot('?terrarium=gaia');
      window.sessionStorage.setItem('tt-owner-op:owner-p', JSON.stringify({ operationId: 'op-42', phase: 'sqlite_cleaned' }));
      const list = document.createElement('div');
      list.innerHTML = `<div class="account-management-row" data-account-id="owner-p"><div><strong>p</strong></div><div class="setup-check-actions"></div></div>`;
      document.body.appendChild(list);

      ownerActionsModule.enhanceRoster(list, [OWNER_A, OWNER_B, { id: 'owner-p', role: 'owner', disabled: false, removed: false, revocation_pending: true }]);

      const panel = list.querySelector('[data-account-id="owner-p"] .account-management-pending-panel');
      expect(panel.querySelector('.account-management-pending-op-input').value).toBe('op-42');
      expect(panel.querySelector('.account-management-pending-status').hidden).toBe(false);
    });

    it('Check status reports a denial inline without crashing when no operation id is entered', async () => {
      await boot('?terrarium=gaia');
      const list = document.createElement('div');
      list.innerHTML = `<div class="account-management-row" data-account-id="owner-p"><div><strong>p</strong></div><div class="setup-check-actions"></div></div>`;
      document.body.appendChild(list);
      ownerActionsModule.enhanceRoster(list, [OWNER_A, OWNER_B, { id: 'owner-p', role: 'owner', disabled: false, removed: false, revocation_pending: true }]);

      list.querySelector('.account-management-pending-check').click();
      await Promise.resolve();

      expect(list.querySelector('.account-management-pending-status').textContent).toContain('Enter an operation ID');
    });

    it('Check status then Retry drive a fake pending operation through to completion and refresh the roster', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
      const fetchMock = lastLoadedFetchMock;
      const list = document.createElement('div');
      list.id = 'account-management-list';
      list.innerHTML = `<div class="account-management-row" data-account-id="owner-p"><div><strong>p</strong></div><div class="setup-check-actions"></div></div>`;
      document.body.appendChild(list);
      ownerActionsModule.enhanceRoster(list, [OWNER_A, OWNER_B, { id: 'owner-p', role: 'owner', disabled: false, removed: false, revocation_pending: true }]);

      const panel = list.querySelector('[data-account-id="owner-p"] .account-management-pending-panel');
      panel.querySelector('.account-management-pending-op-input').value = 'op-9';
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ operation_id: 'op-9', phase: 'sqlite_cleaned' }) });
      panel.querySelector('.account-management-pending-check').click();
      await vi.waitFor(() => expect(panel.querySelector('.account-management-pending-status').textContent).toContain('Revoking'));

      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ operation_id: 'op-9', phase: 'complete' }) });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [], authority_revision: 9 }) }); // loadAccountRoster refresh
      panel.querySelector('.account-management-pending-retry').click();
      await vi.waitFor(() => expect(panel.querySelector('.account-management-pending-status').textContent).toBe('Complete.'));

      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/auth/accounts') && !String(url).includes('owner-operations'))).toBe(true);
    });
  });

  describe('step 1: continuity labels', () => {
    it('requires both labels before continuing', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      el('btn-account-owner-action-continue').click();
      await Promise.resolve();

      expect(el('account-owner-action-actor-label').getAttribute('aria-invalid')).toBe('true');
      expect(el('account-owner-action-step-reauth').hidden).toBe(true);
    });

    it('advances to step 2 with no default/preselected re-auth method', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await advanceToReauth(fetchMock);

      expect(el('account-owner-action-step-labels').hidden).toBe(true);
      expect(el('account-owner-action-reauth-target').textContent).toBe('ownerbob');
      expect(el('btn-account-owner-action-password').className).not.toMatch(/\bprimary\b/);
    });
  });

  describe('step 2: password re-auth', () => {
    it('sends the exact frozen action/final_role body and clears the password input', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await advanceToReauth(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ grant: 'g1', expires_at: '2026-01-01T00:05:00.000Z' }) });

      const passwordInput = el('account-owner-action-password');
      passwordInput.value = 'hunter2';
      el('btn-account-owner-action-password').click();
      expect(passwordInput.value).toBe('');
      await vi.waitFor(() => expect(el('account-owner-action-step-review').hidden).toBe(false));

      expect(el('account-owner-action-password')).toBeNull();
      expect(passwordInput.isConnected).toBe(false);
      const call = fetchMock.mock.calls.find(([url]) => String(url).includes('/api/auth/reauth/password'));
      expect(JSON.parse(call[1].body)).toEqual({
        password: 'hunter2', target_id: 'owner-b', action: 'demote_owner', final_role: 'keeper', authority_revision: 3
      });
    });

    it('shows a generic message and stays on step 2 on a 401', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await advanceToReauth(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({ code: 'REAUTH_FAILED' }) });

      el('account-owner-action-password').value = 'wrong';
      el('btn-account-owner-action-password').click();
      await vi.waitFor(() => expect(el('account-owner-action-reauth-message').hidden).toBe(false));

      expect(el('account-owner-action-step-review').hidden).toBe(true);
    });
  });

  describe('step 3: review and confirm (non-self)', () => {
    it('shows role change/explanation copy and no self-ack gate', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);

      expect(el('account-owner-action-review-role-change').textContent).toBe('Owner \u2192 Keeper');
      expect(el('account-owner-action-self-ack-row').hidden).toBe(true);
      expect(el('btn-account-owner-action-confirm').disabled).toBe(false);
      expect(el('btn-account-owner-action-confirm').textContent).toBe('Confirm demotion');
    });

    it('confirms with the exact frozen body, toasts, and closes on a 200 complete', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ operation_id: 'op-1', phase: 'complete' }) });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [], authority_revision: 4 }) });

      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => expect(global.showToast).toHaveBeenCalled());

      const call = fetchMock.mock.calls.find(([url]) => String(url).includes('/demote'));
      expect(JSON.parse(call[1].body)).toEqual({
        grant: 'g1', authority_revision: 3, actor_label: 'Household Owner', subject_label: 'Second Owner'
      });
      expect(global.showToast).toHaveBeenCalledWith('ownerbob was demoted to Keeper.', 'success');
      expect(el('account-owner-action-modal').hidden).toBe(true);
    });

    it('resets Confirm control state on a fresh modal session after a previous successful action in the same mounted modal', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      const OWNER_C = { id: 'owner-c', username: 'ownercharlie', role: 'owner', disabled: false };

      // First demote flow for OWNER_B
      await advanceToReview(fetchMock, { account: OWNER_B, others: [OWNER_C] });
      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision
      fetchMock.mockResolvedValueOnce({
        ok: true, status: 200, json: () => Promise.resolve({ operation_id: 'op-1', phase: 'complete' })
      });
      fetchMock.mockResolvedValueOnce({
        ok: true, json: () => Promise.resolve({ accounts: [OWNER_A, { ...OWNER_B, role: 'keeper' }, OWNER_C], authority_revision: 4 })
      }); // post-success loadAccountRoster

      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => expect(el('account-owner-action-modal').hidden).toBe(true));

      // Re-use the SAME mounted modal for second eligible account OWNER_C
      mockRosterFetch(fetchMock, [OWNER_A, OWNER_C], 4);
      await ownerActionsModule.openOwnerActionModal({ account: OWNER_C, action: 'demote_owner' });
      expect(el('account-owner-action-modal').hidden).toBe(false);

      // Advance through step 1 (labels)
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: false });
      el('account-owner-action-actor-label').value = 'Household Owner';
      el('account-owner-action-subject-label').value = 'Second Owner';
      el('btn-account-owner-action-continue').click();
      await vi.waitFor(() => expect(el('account-owner-action-step-reauth').hidden).toBe(false));

      // Advance through step 2 (password re-auth)
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ grant: 'g2', expires_at: '2026-01-01T00:05:00.000Z' }) });
      el('account-owner-action-password').value = 'hunter2';
      el('btn-account-owner-action-password').click();
      await vi.waitFor(() => expect(el('account-owner-action-step-review').hidden).toBe(false));

      // Confirm button must be enabled with normal text
      const confirmBtn = el('btn-account-owner-action-confirm');
      expect(confirmBtn.disabled).toBe(false);
      expect(confirmBtn.textContent).toBe('Confirm demotion');
    });

    it('a 202 pending response toasts the pending copy and still closes, remembering the operation id', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: true, status: 202, json: () => Promise.resolve({ operation_id: 'op-2', phase: 'pending_committed' }) });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [], authority_revision: 4 }) });

      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => expect(global.showToast).toHaveBeenCalled());

      expect(global.showToast).toHaveBeenCalledWith(expect.stringContaining('finishing in the background'), 'success');
      expect(JSON.parse(window.sessionStorage.getItem('tt-owner-op:owner-b'))).toEqual({ operationId: 'op-2', phase: 'pending_committed' });
    });

    it('on FINAL_OWNER_REQUIRED, reloads the roster and returns to re-auth with the specific copy', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: false, status: 403, json: () => Promise.resolve({ code: 'FINAL_OWNER_REQUIRED' }) });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [OWNER_A, OWNER_B], authority_revision: 9 }) });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [OWNER_A, OWNER_B], authority_revision: 9 }) });

      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => expect(el('account-owner-action-step-reauth').hidden).toBe(false));

      expect(el('account-owner-action-reauth-message').textContent).toContain('Another active Owner must remain');
    });

    it('reconciles a NETWORK_ERROR as committed (pending) when the reconciliation roster shows revocation_pending and an advanced revision', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockRejectedValueOnce(new Error('offline'));
      fetchMock.mockResolvedValueOnce({
        ok: true, json: () => Promise.resolve({
          accounts: [OWNER_A, { ...OWNER_B, revocation_pending: true }], authority_revision: 4
        })
      });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [], authority_revision: 4 }) });

      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => expect(global.showToast).toHaveBeenCalled());

      expect(global.showToast).toHaveBeenCalledWith(expect.stringContaining('finishing in the background'), 'success');
    });

    it('discards the grant on an uncertain outcome when reconciliation shows the target unchanged at the same revision', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockRejectedValueOnce(new Error('offline'));
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [OWNER_A, OWNER_B], authority_revision: 3 }) });

      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => expect(el('account-owner-action-review-message').hidden).toBe(false));

      expect(el('account-owner-action-review-message').textContent).toContain('It may still finish');
      expect(el('btn-account-owner-action-confirm').disabled).toBe(true);
      expect(el('account-owner-action-step-review').hidden).toBe(false);
      expect(global.showToast).not.toHaveBeenCalled();
    });

    it('a non-self NETWORK_ERROR whose reconciliation roster read itself returns 401 stays on the generic retry message, never redirects to /login', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
      global.showToast = vi.fn();
      const navigate = vi.fn();
      ownerActionsModule.__configureSelfRedirectForTests({ navigate, delayMs: 0 });
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockRejectedValueOnce(new Error('offline'));
      fetchMock.mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({ code: 'AUTH_REQUIRED' }) });

      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => expect(el('account-owner-action-review-message').hidden).toBe(false));

      expect(el('account-owner-action-review-message').textContent).toContain('Could not confirm whether that went through');
      expect(el('account-owner-action-step-review').hidden).toBe(false);
      expect(navigate).not.toHaveBeenCalled();
      ownerActionsModule.__configureSelfRedirectForTests({});
    });
  });

  describe('self demote/remove: explicit warning, ack gate, and login redirect', () => {
    it('requires the acknowledgement checkbox before Confirm is enabled', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock, { account: OWNER_A, others: [OWNER_B] });

      expect(el('account-owner-action-self-ack-row').hidden).toBe(false);
      expect(el('btn-account-owner-action-confirm').disabled).toBe(true);

      el('account-owner-action-self-ack').checked = true;
      el('account-owner-action-self-ack').dispatchEvent(new window.Event('change', { bubbles: true }));
      expect(el('btn-account-owner-action-confirm').disabled).toBe(false);
    });

    it('on success, shows truthful copy and navigates to /login after a short delay, never rendering a false success', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
      global.showToast = vi.fn();
      const navigate = vi.fn();
      ownerActionsModule.__configureSelfRedirectForTests({ navigate, delayMs: 0 });
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock, { account: OWNER_A, others: [OWNER_B] });
      el('account-owner-action-self-ack').checked = true;
      el('account-owner-action-self-ack').dispatchEvent(new window.Event('change', { bubbles: true }));

      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ operation_id: 'op-self', phase: 'complete' }) });

      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => expect(el('account-owner-action-review-message').hidden).toBe(false));

      expect(el('account-owner-action-review-message').textContent).toContain('Signing you out');
      expect(el('btn-account-owner-action-confirm').hidden).toBe(true);
      expect(el('btn-account-owner-action-cancel').hidden).toBe(true);
      // Never shows a generic success toast in the about-to-be-revoked session.
      expect(global.showToast).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith());
      ownerActionsModule.__configureSelfRedirectForTests({});
    });

    it('a self pending (202) response shows pending-specific copy before redirecting', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
      const navigate = vi.fn();
      ownerActionsModule.__configureSelfRedirectForTests({ navigate, delayMs: 0 });
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock, { account: OWNER_A, others: [OWNER_B] });
      el('account-owner-action-self-ack').checked = true;
      el('account-owner-action-self-ack').dispatchEvent(new window.Event('change', { bubbles: true }));

      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: true, status: 202, json: () => Promise.resolve({ operation_id: 'op-self2', phase: 'pending_committed' }) });

      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => expect(el('account-owner-action-review-message').hidden).toBe(false));

      expect(el('account-owner-action-review-message').textContent).toContain('finishing in the background');
      await vi.waitFor(() => expect(navigate).toHaveBeenCalled());
      ownerActionsModule.__configureSelfRedirectForTests({});
    });

    it('a self NETWORK_ERROR whose roster reconciliation read shows real committed-pending evidence redirects with the true pending copy', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
      global.showToast = vi.fn();
      const navigate = vi.fn();
      ownerActionsModule.__configureSelfRedirectForTests({ navigate, delayMs: 0 });
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock, { account: OWNER_A, others: [OWNER_B] });
      el('account-owner-action-self-ack').checked = true;
      el('account-owner-action-self-ack').dispatchEvent(new window.Event('change', { bubbles: true }));

      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision
      fetchMock.mockRejectedValueOnce(new Error('offline')); // the confirm request's own response is lost
      // Real, attributable commit evidence: the roster read itself SUCCEEDS and shows owner-a
      // already revocation_pending at an advanced authority revision.
      fetchMock.mockResolvedValueOnce({
        ok: true, json: () => Promise.resolve({
          accounts: [{ ...OWNER_A, revocation_pending: true }, OWNER_B], authority_revision: 4
        })
      });

      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => expect(el('account-owner-action-review-message').hidden).toBe(false));

      const message = el('account-owner-action-review-message').textContent;
      expect(message).toContain('finishing in the background');
      expect(message).toContain('Signing you out');
      expect(global.showToast).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith());
      ownerActionsModule.__configureSelfRedirectForTests({});
    });

    // Ora-9's release blocker: the earlier implementation treated the roster reconciliation read's
    // own auth loss (401/403) as proof the mutation committed. It is not -- countless unrelated
    // causes (an unrelated session expiry, a blocked cookie, a second tab signing out) produce the
    // identical response with no mutation ever attempted, and this test's own DELETE never reaches
    // the server (it fails as a plain network error, exactly like a Playwright-aborted request).
    // The fix must show a neutral "signed out, status unknown" state -- never the pending/complete
    // copy the real-evidence test above uses -- while still redirecting a keeper who has no session
    // left to sign back in.
    it('a self NETWORK_ERROR whose roster reconciliation read ITSELF fails 401 (no positive commit evidence) shows neutral signed-out copy, never claiming the change happened', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
      global.showToast = vi.fn();
      const navigate = vi.fn();
      ownerActionsModule.__configureSelfRedirectForTests({ navigate, delayMs: 0 });
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock, { account: OWNER_A, others: [OWNER_B] });
      el('account-owner-action-self-ack').checked = true;
      el('account-owner-action-self-ack').dispatchEvent(new window.Event('change', { bubbles: true }));

      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision
      fetchMock.mockRejectedValueOnce(new Error('offline')); // the confirm request's own response is lost
      // No positive commit evidence: the roster reconciliation read ITSELF fails unauthenticated.
      // This is NOT proof the demote/remove-access mutation ever reached the server.
      fetchMock.mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({ code: 'AUTH_REQUIRED' }) });

      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => expect(el('account-owner-action-review-message').hidden).toBe(false));

      const message = el('account-owner-action-review-message').textContent;
      expect(message).toContain('signed out');
      expect(message).toContain('current status');
      // Never the pending/complete claim the real-evidence test above shows for the exact same
      // action -- these two outcomes must read as distinct, truthful states.
      expect(message).not.toContain('finishing in the background');
      expect(message).not.toContain('demoted');
      expect(message).not.toContain('removed');
      expect(message).not.toMatch(/op-|operation/i);
      expect(el('btn-account-owner-action-confirm').hidden).toBe(true);
      expect(el('btn-account-owner-action-cancel').hidden).toBe(true);
      expect(global.showToast).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith());
      ownerActionsModule.__configureSelfRedirectForTests({});
    });
  });


  describe('cancel, close, and keyboard behavior', () => {
    it('Cancel closes the modal, clears the password field, and restores focus', async () => {
      await boot('?terrarium=gaia');
      const trigger = document.createElement('button');
      document.body.appendChild(trigger);
      trigger.focus();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReauth(fetchMock);

      const password = el('account-owner-action-password');
      password.value = 'leftover';
      el('btn-account-owner-action-cancel').click();

      expect(el('account-owner-action-modal').hidden).toBe(true);
      expect(password.value).toBe('');
      expect(el('account-owner-action-password')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });

    it('Escape closes the modal', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(el('account-owner-action-modal').hidden).toBe(true);
    });
  });

  describe('stale async operations cannot mutate a closed/reopened modal', () => {
    it('keeps the dialog open and drafts protected until the owner transition settles', async () => {
      await boot('?terrarium=gaia');
      bindDraftTracker();
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock, { draftLabels: true });
      expect(idleReturn.hasUnsavedDrafts()).toBe(true);

      fetchMock.mockResolvedValueOnce({ ok: false });
      let resolveConfirm;
      fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveConfirm = resolve; }));

      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => {
        expect(el('btn-account-owner-action-confirm').disabled).toBe(true);
        expect(resolveConfirm).toBeTypeOf('function');
      });

      expect(el('btn-account-owner-action-close').disabled).toBe(true);
      expect(el('btn-account-owner-action-cancel').disabled).toBe(true);
      el('btn-account-owner-action-cancel').click();
      expect(el('account-owner-action-modal').hidden).toBe(false);
      ownerActionsModule.closeOwnerActionModal();
      expect(el('account-owner-action-modal').hidden).toBe(false);
      expect(idleReturn.hasUnsavedDrafts()).toBe(true);

      resolveConfirm({ ok: true, status: 200, json: () => Promise.resolve({ operation_id: 'op-1', phase: 'complete' }) });
      await vi.waitFor(() => expect(el('account-owner-action-modal').hidden).toBe(true));

      expect(global.showToast).toHaveBeenCalled();
      expect(idleReturn.hasUnsavedDrafts()).toBe(false);
    });

    it('rejects confirmation re-entry synchronously while authority read is deferred and blocks beforeunload through reconciliation', async () => {
      await boot('?terrarium=gaia');
      bindDraftTracker();
      uninstallUnloadGuard = unloadGuard.installUnloadGuard(window);
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      idleReturn.releaseFieldDrafts(document);
      expect(idleReturn.hasUnsavedDrafts()).toBe(false);

      let resolveSync;
      fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveSync = resolve; }));

      expect(unloadGuard.blockingReasons()).not.toContain('account-operation');
      const confirmBtn = el('btn-account-owner-action-confirm');
      confirmBtn.click();

      // Synchronously disabled and unload guard acquired before first await
      expect(confirmBtn.disabled).toBe(true);
      expect(el('btn-account-owner-action-close').disabled).toBe(true);
      expect(el('btn-account-owner-action-cancel').disabled).toBe(true);
      expect(unloadGuard.blockingReasons()).toContain('account-operation');
      const blockedEvent = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(blockedEvent);
      expect(blockedEvent.defaultPrevented).toBe(true);

      const callsBefore = fetchMock.mock.calls.length;
      confirmBtn.click();
      ownerActionsModule.closeOwnerActionModal();
      expect(fetchMock.mock.calls.length).toBe(callsBefore);
      expect(el('account-owner-action-modal').hidden).toBe(false);

      let resolveConfirm;
      fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveConfirm = resolve; }));
      resolveSync({ ok: true, json: () => Promise.resolve({ accounts: [OWNER_A, OWNER_B], authority_revision: 3 }) });

      await vi.waitFor(() => expect(resolveConfirm).toBeTypeOf('function'));
      expect(unloadGuard.blockingReasons()).toContain('account-operation');

      let resolveReconcile;
      fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveReconcile = resolve; }));
      resolveConfirm(Promise.reject(new Error('offline')));

      await vi.waitFor(() => expect(resolveReconcile).toBeTypeOf('function'));
      // Native unload guard held through deferred reconciliation
      expect(unloadGuard.blockingReasons()).toContain('account-operation');
      expect(idleReturn.hasUnsavedDrafts()).toBe(false);
      const blockedEvent2 = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(blockedEvent2);
      expect(blockedEvent2.defaultPrevented).toBe(true);

      const updatedRoster = {
        accounts: [OWNER_A, { ...OWNER_B, role: 'keeper' }],
        authority_revision: 4
      };
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(updatedRoster) }); // post-success roster refresh
      resolveReconcile({ ok: true, json: () => Promise.resolve(updatedRoster) });

      await vi.waitFor(() => expect(el('account-owner-action-modal').hidden).toBe(true));
      // Released once safe reconciliation completes
      expect(unloadGuard.blockingReasons()).not.toContain('account-operation');
      const cleanEvent = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(cleanEvent);
      expect(cleanEvent.defaultPrevented).toBe(false);
    });

    it('blocks native beforeunload through deferred transition with no field drafts present', async () => {
      await boot('?terrarium=gaia');
      bindDraftTracker();
      uninstallUnloadGuard = unloadGuard.installUnloadGuard(window);
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);

      idleReturn.releaseFieldDrafts(document);
      expect(idleReturn.hasUnsavedDrafts()).toBe(false);

      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision
      let resolveConfirm;
      fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveConfirm = resolve; }));

      el('btn-account-owner-action-confirm').click();
      await vi.waitFor(() => expect(resolveConfirm).toBeTypeOf('function'));

      expect(idleReturn.hasUnsavedDrafts()).toBe(false);
      expect(unloadGuard.blockingReasons()).toContain('account-operation');
      const blockedEvent = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(blockedEvent);
      expect(blockedEvent.defaultPrevented).toBe(true);

      // An unchanged roster cannot rule out a delayed commit.
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [OWNER_A, OWNER_B], authority_revision: 3 }) });
      resolveConfirm(Promise.reject(new Error('offline')));

      await vi.waitFor(() => expect(el('account-owner-action-review-message').hidden).toBe(false));
      expect(unloadGuard.blockingReasons()).not.toContain('account-operation');
      expect(el('btn-account-owner-action-confirm').disabled).toBe(true);
      expect(el('account-owner-action-review-message').textContent).toContain('It may still finish');
    });
  });

  describe('unreachable generic draft lifecycle on explicit dismissal (#969)', () => {
    it('releases transient owner-action labels on close without weakening unrelated drafts', async () => {
      await boot('?terrarium=gaia');
      bindDraftTracker();
      const fetchMock = lastLoadedFetchMock;
      const outside = document.createElement('input');
      outside.dataset.draftPolicy = 'fields';
      outside.dataset.draftOwner = 'backup-restore';
      outside.dataset.draftSurface = 'backup-restore';
      document.body.appendChild(outside);
      outside.focus();
      outside.value = 'unrelated work';
      outside.dispatchEvent(new window.Event('input', { bubbles: true }));

      await openModalFor(fetchMock);
      const actor = el('account-owner-action-actor-label');
      actor.focus();
      actor.value = 'temporary owner label';
      actor.dispatchEvent(new window.Event('input', { bubbles: true }));
      expect(idleReturn.hasUnsavedDrafts()).toBe(true);

      el('btn-account-owner-action-cancel').click();
      expect(el('account-owner-action-modal').hidden).toBe(true);
      expect(idleReturn.hasUnsavedDrafts()).toBe(true);

      idleReturn.releaseFieldDrafts(outside);
      outside.remove();
      expect(idleReturn.hasUnsavedDrafts()).toBe(false);
    });
  });
});
