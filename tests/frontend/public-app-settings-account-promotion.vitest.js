import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lastLoadedFetchMock, loadApp } from './helpers/load-app.js';

let appState;

// A trimmed but structurally faithful copy of the real modal markup in
// public/html/14-tab-settings-data-protection-support-manage.html, plus the roster list container
// enhanceRoster() decorates.
const MODAL_HTML = `
  <div id="account-management-list" class="setup-check-list"></div>
  <div class="benchmark-modal account-promotion-modal" id="account-promotion-modal" hidden>
    <div class="benchmark-modal-card glass-card" id="account-promotion-card" role="dialog" aria-modal="true" aria-labelledby="account-promotion-title" tabindex="-1">
      <div class="benchmark-modal-header">
        <div>
          <h3 id="account-promotion-title">Promote to Owner</h3>
          <p id="account-promotion-step-indicator" class="account-promotion-step-indicator" aria-hidden="true"></p>
        </div>
        <button type="button" class="btn-close" id="btn-account-promotion-close" aria-label="Close promotion dialog">×</button>
      </div>
      <p id="account-promotion-announce" class="visually-hidden" role="status" aria-live="polite"></p>
      <div class="benchmark-modal-body">
        <p id="account-promotion-target-identity" class="account-promotion-identity"></p>
        <div id="account-promotion-step-labels">
          <div class="form-group">
            <label for="account-promotion-actor-label" class="form-label">Your display label</label>
            <input type="text" id="account-promotion-actor-label" class="form-control" maxlength="160" autocomplete="off">
          </div>
          <div class="form-group">
            <label for="account-promotion-subject-label" class="form-label">New Owner's display label</label>
            <input type="text" id="account-promotion-subject-label" class="form-control" maxlength="160" autocomplete="off">
          </div>
        </div>
        <div id="account-promotion-step-reauth" hidden>
          <p class="section-desc">Confirm it's really you before promoting <strong id="account-promotion-reauth-target"></strong> to Owner.</p>
          <p id="account-promotion-reauth-message" class="account-promotion-message" role="alert" hidden></p>
          <div class="form-group">
            <label for="account-promotion-password" class="form-label">Password</label>
            <input type="password" id="account-promotion-password" class="form-control" autocomplete="current-password">
          </div>
          <div class="account-promotion-reauth-actions">
            <button type="button" id="btn-account-promotion-password" class="btn secondary">Confirm with password</button>
            <button type="button" id="btn-account-promotion-passkey" class="btn secondary" hidden>Confirm with a passkey</button>
          </div>
        </div>
        <div id="account-promotion-step-review" hidden>
          <dl class="account-promotion-review">
            <div><dt>Account</dt><dd id="account-promotion-review-identity"></dd></div>
            <div><dt>Your label</dt><dd id="account-promotion-review-actor-label"></dd></div>
            <div><dt>New Owner label</dt><dd id="account-promotion-review-subject-label"></dd></div>
          </dl>
          <p id="account-promotion-review-message" class="account-promotion-message" role="alert" hidden></p>
        </div>
      </div>
      <div class="benchmark-modal-footer account-promotion-actions">
        <button type="button" id="btn-account-promotion-cancel" class="btn secondary">Cancel</button>
        <button type="button" id="btn-account-promotion-continue" class="btn primary">Continue</button>
        <button type="button" id="btn-account-promotion-confirm" class="btn primary" hidden>Confirm promotion</button>
      </div>
    </div>
  </div>
`;

const KEEPER = { id: 'keeper-1', username: 'keeperkim', role: 'keeper', disabled: false };

let promotionModule;

async function boot(search = '') {
  const app = await loadApp(search);
  appState = (await import('../../public/app/app-state.js')).appState;
  document.body.innerHTML += MODAL_HTML;
  promotionModule = await import('../../public/app/features/settings/account-promotion.js');
  return app;
}

function el(id) { return document.getElementById(id); }

function mockRosterFetch(fetchMock, accounts, authorityRevision = 3) {
  fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts, authority_revision: authorityRevision }) });
}

async function openModalFor(fetchMock, account = KEEPER, authorityRevision = 3) {
  mockRosterFetch(fetchMock, [{ id: 'owner-1', role: 'owner', disabled: false }, account], authorityRevision);
  await promotionModule.openAccountPromotionModal({ account });
}

async function advanceToReauth(fetchMock) {
  await openModalFor(fetchMock);
  fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision + passkey capability (both fall through harmlessly)
  el('account-promotion-actor-label').value = 'Primary keeper';
  el('account-promotion-subject-label').value = 'Second keeper';
  el('btn-account-promotion-continue').click();
  await vi.waitFor(() => expect(el('account-promotion-step-reauth').hidden).toBe(false));
}

async function advanceToReview(fetchMock) {
  await advanceToReauth(fetchMock);
  fetchMock.mockResolvedValueOnce({ ok: false });
  fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ grant: 'g1', expires_at: '2026-01-01T00:05:00.000Z' }) });
  el('account-promotion-password').value = 'hunter2';
  el('btn-account-promotion-password').click();
  await vi.waitFor(() => expect(el('account-promotion-step-review').hidden).toBe(false));
}

describe('Evergreen EV-03A account promotion modal', () => {
  let originalToast;

  beforeEach(() => {
    originalToast = global.showToast;
  });

  afterEach(() => {
    global.showToast = originalToast;
    delete global.showToast;
    appState.auth = { enabled: false, authenticated: false, role: null };
  });

  describe('opening', () => {
    it('re-fetches a fresh roster on open and shows the exact target identity and step 1', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      expect(el('account-promotion-modal').hidden).toBe(false);
      expect(el('account-promotion-target-identity').textContent).toContain('keeperkim');
      expect(el('account-promotion-target-identity').textContent).toContain('Keeper');
      expect(el('account-promotion-target-identity').textContent).toContain('Owner');
      expect(el('account-promotion-step-labels').hidden).toBe(false);
      expect(el('account-promotion-step-reauth').hidden).toBe(true);
      expect(el('account-promotion-step-review').hidden).toBe(true);
      // One primary CTA for this state: Continue only.
      expect(el('btn-account-promotion-continue').hidden).toBe(false);
      expect(el('btn-account-promotion-confirm').hidden).toBe(true);
    });

    it('never shows the modal and toasts instead when the target is no longer an eligible active Keeper', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      mockRosterFetch(fetchMock, [{ id: 'owner-1', role: 'owner', disabled: false }]); // keeper-1 gone

      await promotionModule.openAccountPromotionModal({ account: KEEPER });

      expect(el('account-promotion-modal').hidden).toBe(true);
      expect(global.showToast).toHaveBeenCalledWith('This account is no longer available to promote.', 'error');
    });

    it('never opens for a disabled or demoted-back target even if the click came from a stale row', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      mockRosterFetch(fetchMock, [{ ...KEEPER, disabled: true }]);

      await promotionModule.openAccountPromotionModal({ account: KEEPER });

      expect(el('account-promotion-modal').hidden).toBe(true);
    });

    it.each([
      ['removed', { ...KEEPER, removed: true }],
      ['revocation_pending', { ...KEEPER, revocation_pending: true }]
    ])('never opens for a %s target even if the click came from a stale row', async (_name, account) => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      mockRosterFetch(fetchMock, [account]);

      await promotionModule.openAccountPromotionModal({ account: KEEPER });

      expect(el('account-promotion-modal').hidden).toBe(true);
      expect(global.showToast).toHaveBeenCalledWith('This account is no longer available to promote.', 'error');
    });

    it('never opens for Demo', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      const demo = { id: 'demo-1', username: 'demoguest', role: 'demo', disabled: false };
      mockRosterFetch(fetchMock, [demo]);

      await promotionModule.openAccountPromotionModal({ account: demo });

      expect(el('account-promotion-modal').hidden).toBe(true);
    });
  });

  describe('step 1: continuity labels', () => {
    it('requires both labels before continuing, marking invalid fields via the shared Redline contract', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      el('btn-account-promotion-continue').click();
      await Promise.resolve();

      expect(el('account-promotion-actor-label').getAttribute('aria-invalid')).toBe('true');
      expect(el('account-promotion-actor-label').classList.contains('field-invalid')).toBe(true);
      expect(el('account-promotion-subject-label').getAttribute('aria-invalid')).toBe('true');
      expect(el('account-promotion-step-reauth').hidden).toBe(true); // did not advance
    });

    it('rejects a label over 120 UTF-8 bytes', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      el('account-promotion-actor-label').value = 'é'.repeat(61);
      el('account-promotion-subject-label').value = 'Second keeper';
      el('btn-account-promotion-continue').click();
      await Promise.resolve();

      expect(el('account-promotion-actor-label').getAttribute('aria-invalid')).toBe('true');
      expect(el('account-promotion-step-reauth').hidden).toBe(true);
    });

    it('clears field indication live once corrected', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      el('btn-account-promotion-continue').click();
      await Promise.resolve();
      expect(el('account-promotion-actor-label').getAttribute('aria-invalid')).toBe('true');

      el('account-promotion-actor-label').value = 'Primary keeper';
      el('account-promotion-actor-label').dispatchEvent(new window.Event('input', { bubbles: true }));
      expect(el('account-promotion-actor-label').getAttribute('aria-invalid')).toBeNull();
    });

    it('advances to step 2 with valid labels, showing no default/preselected re-auth method', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision's own fresh-read call
      fetchMock.mockResolvedValueOnce({ ok: false, status: 404, json: () => Promise.resolve({}) }); // passkey capability off

      el('account-promotion-actor-label').value = 'Primary keeper';
      el('account-promotion-subject-label').value = 'Second keeper';
      el('btn-account-promotion-continue').click();
      await vi.waitFor(() => expect(el('account-promotion-step-reauth').hidden).toBe(false));

      expect(el('account-promotion-step-labels').hidden).toBe(true);
      expect(el('account-promotion-reauth-target').textContent).toBe('keeperkim');
      expect(el('btn-account-promotion-continue').hidden).toBe(true);
      expect(el('btn-account-promotion-confirm').hidden).toBe(true);
      // Neither password nor passkey option is a `.primary` CTA -- an equal, non-preselected choice.
      expect(el('btn-account-promotion-password').className).not.toMatch(/\bprimary\b/);
      expect(el('btn-account-promotion-passkey').hidden).toBe(true); // capability off in this test
    });

    it('shows the passkey option only when capability reports it available', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision's own fresh-read call
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ secureContextEligible: true, signinEnabled: true })
      });
      const originalIsSecureContext = window.isSecureContext;
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });

      el('account-promotion-actor-label').value = 'Primary keeper';
      el('account-promotion-subject-label').value = 'Second keeper';
      el('btn-account-promotion-continue').click();

      await vi.waitFor(() => expect(el('btn-account-promotion-passkey').hidden).toBe(false));
      Object.defineProperty(window, 'isSecureContext', { value: originalIsSecureContext, configurable: true });
    });
  });

  describe('step 2: password re-auth', () => {
    it('requires a password before submitting', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await advanceToReauth(fetchMock);

      el('btn-account-promotion-password').click();
      await Promise.resolve();
      expect(el('account-promotion-reauth-message').hidden).toBe(false);
      expect(el('account-promotion-reauth-message').textContent).toContain('Enter your password');
    });

    it('sends the exact frozen request body, clears the password input immediately, and never leaks the grant into the DOM', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await advanceToReauth(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision's own fresh-read call
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ grant: 'super-secret-grant', expires_at: '2026-01-01T00:05:00.000Z' }) });

      el('account-promotion-password').value = 'hunter2';
      el('btn-account-promotion-password').click();
      await vi.waitFor(() => expect(el('account-promotion-step-review').hidden).toBe(false));

      expect(el('account-promotion-password').value).toBe('');
      const promoteCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/api/auth/reauth/password'));
      expect(JSON.parse(promoteCall[1].body)).toEqual({
        password: 'hunter2', target_id: 'keeper-1', action: 'promote_owner', final_role: 'owner', authority_revision: 3
      });
      expect(document.body.innerHTML).not.toContain('super-secret-grant');
    });

    it('shows a generic message and stays on step 2 on a 401', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await advanceToReauth(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({ code: 'REAUTH_FAILED' }) });

      el('account-promotion-password').value = 'wrong-password';
      el('btn-account-promotion-password').click();
      await vi.waitFor(() => expect(el('account-promotion-reauth-message').hidden).toBe(false));

      expect(el('account-promotion-step-review').hidden).toBe(true);
      expect(el('btn-account-promotion-password').disabled).toBe(false);
    });
  });

  describe('step 3: review and confirm', () => {
    it('shows target, both labels, and preserves credentials copy with one primary Confirm action', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);

      expect(el('account-promotion-review-identity').textContent).toBe('keeperkim');
      expect(el('account-promotion-review-actor-label').textContent).toBe('Primary keeper');
      expect(el('account-promotion-review-subject-label').textContent).toBe('Second keeper');
      expect(el('btn-account-promotion-confirm').hidden).toBe(false);
      expect(el('btn-account-promotion-continue').hidden).toBe(true);
      expect(el('btn-account-promotion-confirm').className).toMatch(/\bprimary\b/);
    });

    it('confirms with the exact frozen request body, updates the roster, toasts, and closes', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision fresh-read before confirm
      fetchMock.mockResolvedValueOnce({
        ok: true, json: () => Promise.resolve({ user: { id: 'keeper-1', role: 'owner' }, authority_revision: 4 })
      });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [], authority_revision: 4 }) }); // post-success loadAccountRoster refresh

      el('btn-account-promotion-confirm').click();
      await vi.waitFor(() => expect(global.showToast).toHaveBeenCalled());

      const confirmCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/promote'));
      expect(JSON.parse(confirmCall[1].body)).toEqual({
        grant: 'g1', authority_revision: 3, actor_label: 'Primary keeper', subject_label: 'Second keeper'
      });
      expect(global.showToast).toHaveBeenCalledWith('keeperkim is now an Owner.', 'success');
      expect(el('account-promotion-modal').hidden).toBe(true);
    });

    it('on a network error where the reconciliation roster read also fails, keeps the grant and shows an inline retry message without leaving the review step', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision fresh-read before confirm
      fetchMock.mockRejectedValueOnce(new Error('offline')); // confirmPromotion's own request is lost
      fetchMock.mockResolvedValueOnce({ ok: false }); // handleConfirmNetworkError's own reconciliation read also fails

      el('btn-account-promotion-confirm').click();
      await vi.waitFor(() => expect(el('account-promotion-review-message').hidden).toBe(false));

      expect(el('account-promotion-review-message').textContent).toContain('Could not confirm whether that went through');
      expect(el('account-promotion-step-review').hidden).toBe(false);
      expect(global.showToast).not.toHaveBeenCalled();
      expect(el('btn-account-promotion-confirm').disabled).toBe(false);
    });

    it('reconciles a NETWORK_ERROR as committed success when the reconciliation roster shows the target now Owner with the matching label and an advanced revision', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner' };
      document.body.insertAdjacentHTML('beforeend', '<div id="account-management-section"><h3>Account Management</h3></div>');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision fresh-read before confirm
      fetchMock.mockRejectedValueOnce(new Error('offline')); // confirmPromotion's own response is lost after commit
      const promotedRoster = {
        accounts: [{ id: 'keeper-1', username: 'keeperkim', role: 'owner', display_label: 'Second keeper', disabled: false }],
        authority_revision: 4
      };
      // handleConfirmNetworkError's own reconciliation read: the target committed on the server.
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(promotedRoster) });
      // loadAccountRoster's own refresh before closing (account-management.js's real render pipeline).
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(promotedRoster) });

      el('btn-account-promotion-confirm').click();
      await vi.waitFor(() => expect(global.showToast).toHaveBeenCalled());
      await vi.waitFor(() => expect(el('account-promotion-modal').hidden).toBe(true));

      expect(global.showToast).toHaveBeenCalledWith('keeperkim is now an Owner.', 'success');
      const row = document.querySelector('.account-management-row[data-account-id="keeper-1"]');
      expect(row).not.toBeNull();
      expect(row.querySelector('.account-management-promote')).toBeNull();
      expect(document.activeElement).toBe(row);
      // enhanceRoster's own decoration is a fire-and-forget dynamic import inside
      // account-management.js's render step, so the continuity label may land a tick later.
      await vi.waitFor(() => expect(row.querySelector('.account-management-continuity')?.textContent).toBe('Second keeper'));
    });

    it('retains the grant and review step for a safe retry when the reconciliation roster shows the target still an active Keeper at the same revision', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision fresh-read before confirm
      fetchMock.mockRejectedValueOnce(new Error('offline')); // confirmPromotion's own request is lost
      // handleConfirmNetworkError's own reconciliation read: nothing committed -- still Keeper, same revision.
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [KEEPER], authority_revision: 3 }) });

      el('btn-account-promotion-confirm').click();
      await vi.waitFor(() => expect(el('account-promotion-review-message').hidden).toBe(false));

      expect(el('account-promotion-review-message').textContent).toContain('has not been promoted yet');
      expect(el('account-promotion-step-review').hidden).toBe(false);
      expect(el('account-promotion-review-identity').textContent).toBe('keeperkim'); // labels/grant preserved for retry
      expect(global.showToast).not.toHaveBeenCalled();
      expect(el('btn-account-promotion-confirm').disabled).toBe(false);
    });

    it('falls back to a fresh re-auth/closed state (not silent retry) when a NETWORK_ERROR leaves an unexplained, ineligible state', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockRejectedValueOnce(new Error('offline'));
      // handleConfirmNetworkError's own reconciliation read: the target is now disabled -- neither a
      // committed promotion nor a safe-to-retry active Keeper.
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [{ ...KEEPER, disabled: true }], authority_revision: 3 }) });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [], authority_revision: 3 }) }); // loadAccountRoster refresh

      el('btn-account-promotion-confirm').click();
      await vi.waitFor(() => expect(el('account-promotion-modal').hidden).toBe(true));

      expect(global.showToast).toHaveBeenCalledWith('This account is no longer available to promote.', 'error');
    });

    it('on a 403 PROMOTION_DENIED, reloads the roster and returns to re-auth rather than retrying silently', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision fresh-read before confirm
      fetchMock.mockResolvedValueOnce({ ok: false, status: 403, json: () => Promise.resolve({ code: 'PROMOTION_DENIED' }) });
      // handlePromotionDenied's own fresh roster read: the target is still eligible at a new revision.
      fetchMock.mockResolvedValueOnce({
        ok: true, json: () => Promise.resolve({ accounts: [KEEPER], authority_revision: 9 })
      });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [KEEPER], authority_revision: 9 }) }); // loadAccountRoster refresh

      el('btn-account-promotion-confirm').click();
      await vi.waitFor(() => expect(el('account-promotion-step-reauth').hidden).toBe(false));

      expect(el('account-promotion-reauth-message').hidden).toBe(false);
      expect(el('account-promotion-step-review').hidden).toBe(true);
    });

    it('closes with a toast when a denial reveals the target is no longer eligible', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: false, status: 403, json: () => Promise.resolve({ code: 'PROMOTION_DENIED' }) });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [{ ...KEEPER, disabled: true }], authority_revision: 9 }) });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [], authority_revision: 9 }) });

      el('btn-account-promotion-confirm').click();
      await vi.waitFor(() => expect(el('account-promotion-modal').hidden).toBe(true));

      expect(global.showToast).toHaveBeenCalledWith('This account is no longer available to promote.', 'error');
    });
  });

  describe('eligibility is checked consistently everywhere (roster decoration, open, denial reconciliation)', () => {
    it('roster decoration renders no Promote control for a removed or revocation_pending Keeper', async () => {
      await boot('?terrarium=gaia');
      const list = document.createElement('div');
      list.innerHTML = `
        <div class="account-management-row" data-account-id="removed-1"><div><strong>removedguy</strong></div><div class="setup-check-actions"><span class="setup-check-badge info">Keeper</span></div></div>
        <div class="account-management-row" data-account-id="pending-1"><div><strong>pendingguy</strong></div><div class="setup-check-actions"><span class="setup-check-badge info">Keeper</span></div></div>
        <div class="account-management-row" data-account-id="active-1"><div><strong>activeguy</strong></div><div class="setup-check-actions"><span class="setup-check-badge info">Keeper</span></div></div>
      `;
      document.body.appendChild(list);

      promotionModule.enhanceRoster(list, [
        { id: 'removed-1', role: 'keeper', disabled: false, removed: true },
        { id: 'pending-1', role: 'keeper', disabled: false, revocation_pending: true },
        { id: 'active-1', role: 'keeper', disabled: false }
      ]);

      expect(list.querySelector('[data-account-id="removed-1"] .account-management-promote')).toBeNull();
      expect(list.querySelector('[data-account-id="pending-1"] .account-management-promote')).toBeNull();
      expect(list.querySelector('[data-account-id="active-1"] .account-management-promote')).not.toBeNull();
    });

    it('denial reconciliation closes (does not continue back to re-auth) when the target became removed or revocation_pending', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision fresh-read before confirm
      fetchMock.mockResolvedValueOnce({ ok: false, status: 403, json: () => Promise.resolve({ code: 'PROMOTION_DENIED' }) });
      // handlePromotionDenied's own fresh roster read: the target became revocation_pending elsewhere.
      fetchMock.mockResolvedValueOnce({
        ok: true, json: () => Promise.resolve({ accounts: [{ ...KEEPER, revocation_pending: true }], authority_revision: 9 })
      });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [], authority_revision: 9 }) }); // loadAccountRoster refresh

      el('btn-account-promotion-confirm').click();
      await vi.waitFor(() => expect(el('account-promotion-modal').hidden).toBe(true));

      expect(global.showToast).toHaveBeenCalledWith('This account is no longer available to promote.', 'error');
      // Never bounced back to the re-auth step -- a removed/pending target must not "continue".
      expect(el('account-promotion-reauth-message').hidden).toBe(true);
    });
  });

  describe('ordinary success: roster/focus after render', () => {
    it('awaits a fresh roster render (row shows Owner, no Promote control) before closing and moving focus to the surviving row', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner' };
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision fresh-read before confirm
      fetchMock.mockResolvedValueOnce({
        ok: true, json: () => Promise.resolve({ user: { id: 'keeper-1', role: 'owner', display_label: 'Second keeper' }, authority_revision: 4 })
      });
      const promotedRoster = {
        accounts: [{ id: 'keeper-1', username: 'keeperkim', role: 'owner', display_label: 'Second keeper', disabled: false }],
        authority_revision: 4
      };
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(promotedRoster) }); // post-success loadAccountRoster refresh

      el('btn-account-promotion-confirm').click();
      await vi.waitFor(() => expect(el('account-promotion-modal').hidden).toBe(true));

      const row = document.querySelector('.account-management-row[data-account-id="keeper-1"]');
      expect(row).not.toBeNull();
      expect(row.querySelector('.setup-check-badge').textContent).toBe('Owner');
      expect(row.querySelector('.account-management-promote')).toBeNull();
      // Focus lands on the surviving row -- never the detached Promote button that opened the dialog.
      expect(document.activeElement).toBe(row);
      expect(row.tabIndex).toBe(-1);
    });

    it('falls back to the Account Management heading when the target row cannot be found after refresh', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner' };
      document.body.insertAdjacentHTML('beforeend', `
        <div id="account-management-section">
          <h3>Account Management</h3>
        </div>
      `);
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({
        ok: true, json: () => Promise.resolve({ user: { id: 'keeper-1', role: 'owner' }, authority_revision: 4 })
      });
      // The refreshed roster no longer includes this account at all (an edge case, but the UI must
      // never leave focus stranded on a detached control).
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ accounts: [], authority_revision: 4 }) });

      el('btn-account-promotion-confirm').click();
      await vi.waitFor(() => expect(el('account-promotion-modal').hidden).toBe(true));

      expect(document.activeElement).toBe(document.querySelector('#account-management-section h3'));
    });

    it('falls back to the visible heading when the post-success roster refresh fails', async () => {
      await boot('?terrarium=gaia');
      appState.auth = { enabled: true, authenticated: true, role: 'owner' };
      document.body.insertAdjacentHTML('beforeend', '<div id="account-management-section"><h3>Account Management</h3></div>');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      const heading = document.querySelector('#account-management-section h3');
      heading.tabIndex = -1;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false });
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ user: { ...KEEPER, role: 'owner' }, authority_revision: 4 }) });
      fetchMock.mockResolvedValueOnce({ ok: false, json: () => Promise.resolve({ error: 'refresh failed' }) });

      document.getElementById('btn-account-promotion-confirm').click();

      await vi.waitFor(() => expect(document.getElementById('account-promotion-modal').hidden).toBe(true));
      expect(document.getElementById('account-management-list').hidden).toBe(true);
      expect(document.activeElement).toBe(heading);
    });
  });

  describe('stale async operations cannot mutate a closed/reopened modal', () => {
    it('a confirm response that resolves after Cancel never toasts, reloads the roster, or reopens the modal', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision fresh-read before confirm
      let resolveConfirm;
      fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveConfirm = resolve; }));

      el('btn-account-promotion-confirm').click();
      await vi.waitFor(() => expect(el('btn-account-promotion-confirm').disabled).toBe(true));

      // The keeper cancels while the confirm request is still in flight.
      el('btn-account-promotion-cancel').click();
      expect(el('account-promotion-modal').hidden).toBe(true);

      // The stale response now arrives as a genuine success -- it must be ignored entirely.
      resolveConfirm({ ok: true, json: () => Promise.resolve({ user: { id: 'keeper-1', role: 'owner' }, authority_revision: 4 }) });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(global.showToast).not.toHaveBeenCalled();
      expect(el('account-promotion-modal').hidden).toBe(true);
    });

    it('a NETWORK_ERROR reconciliation that resolves after the modal reopens for a different account never mutates the new session', async () => {
      await boot('?terrarium=gaia');
      global.showToast = vi.fn();
      const fetchMock = lastLoadedFetchMock;
      await advanceToReview(fetchMock);
      fetchMock.mockResolvedValueOnce({ ok: false }); // syncAuthorityRevision fresh-read before confirm
      fetchMock.mockRejectedValueOnce(new Error('offline')); // confirmPromotion's own request is lost
      let resolveReconciliation;
      fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveReconciliation = resolve; }));

      el('btn-account-promotion-confirm').click();
      await vi.waitFor(() => expect(resolveReconciliation).toBeTypeOf('function'));

      // The keeper cancels, then reopens the dialog for a second, different Keeper before the
      // first session's ambiguous-outcome reconciliation ever resolves.
      el('btn-account-promotion-cancel').click();
      const secondKeeper = { id: 'keeper-2', username: 'secondkeeper', role: 'keeper', disabled: false };
      await openModalFor(fetchMock, secondKeeper);
      expect(el('account-promotion-target-identity').textContent).toContain('secondkeeper');

      // The first session's stale reconciliation now resolves as if IT committed successfully.
      resolveReconciliation({
        ok: true, json: () => Promise.resolve({
          accounts: [{ id: 'keeper-1', username: 'keeperkim', role: 'owner', display_label: 'Second keeper', disabled: false }],
          authority_revision: 4
        })
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // The second session's own dialog (still on step 1 for secondkeeper) must be untouched.
      expect(global.showToast).not.toHaveBeenCalled();
      expect(el('account-promotion-modal').hidden).toBe(false);
      expect(el('account-promotion-target-identity').textContent).toContain('secondkeeper');
      expect(el('account-promotion-step-labels').hidden).toBe(false);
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

      el('account-promotion-password').value = 'leftover';
      el('btn-account-promotion-cancel').click();

      expect(el('account-promotion-modal').hidden).toBe(true);
      expect(el('account-promotion-password').value).toBe('');
      expect(document.activeElement).toBe(trigger);
    });

    it('the close (x) button closes the modal identically to Cancel', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      el('btn-account-promotion-close').click();
      expect(el('account-promotion-modal').hidden).toBe(true);
    });

    it('Escape closes the modal', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(el('account-promotion-modal').hidden).toBe(true);
    });

    it('clicking the modal backdrop closes it', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      el('account-promotion-modal').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      expect(el('account-promotion-modal').hidden).toBe(true);
    });

    it('Tab wraps focus at the end of the focusable set back to the first element', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      await openModalFor(fetchMock);

      const card = el('account-promotion-card');
      const focusable = Array.from(card.querySelectorAll('button:not([hidden]), input:not([hidden])'));
      focusable[focusable.length - 1].focus();
      const event = new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    });
  });
});
