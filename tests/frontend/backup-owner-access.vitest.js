import { afterEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { currentRole, fetchAuthRole } from '../../public/app/features/auth/role.js';
import { createBackupKeyOwnerWorkflow } from '../../public/app/features/backup-restore/owner-workflow.js';
import { createSelectiveExportController } from '../../public/app/features/backup-restore/selective-export.js';
import {
  activeStatus, cleanupTestEnvironment, findButton, flush, html, installBrowserCrypto,
  ownerContextState, registerDisposer, response, waitForStatus
} from './backup-owner-test-fixtures.js';

afterEach(() => { cleanupTestEnvironment(); appState.auth = { role: null }; });

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function publishAuth(auth) {
  vi.stubGlobal('fetch', vi.fn(async () => response({ enabled: auth?.enabled, authenticated: auth?.authenticated,
    user: auth?.userId === undefined ? null : { id: auth.userId, role: auth.role } })));
  await fetchAuthRole();
}

async function mount({ state = ownerContextState(), fetch = vi.fn(async () => response(activeStatus())) } = {}) {
  installBrowserCrypto();
  document.body.innerHTML = `<div id="tab-settings" class="active">${html}</div><button id="outside">Other action</button>`;
  document.getElementById('data-protection-section').hidden = false;
  Object.assign(appState, state);
  await publishAuth(state.auth);
  const ctx = { state: appState };
  const ports = { document, window, currentRole, fetch, isExperimentalEnabled: () => true, onStatusChange: vi.fn() };
  const owner = createBackupKeyOwnerWorkflow(ctx, ports);
  const dispose = registerDisposer(owner.bind());
  return { ctx, ports, owner, dispose };
}

describe('C07 actual Owner access and surface activation', () => {
  it.each([
    ['Keeper', { auth: { enabled: true, authenticated: true, role: 'keeper', userId: 'keeper-account' } }],
    ['Demo role', { auth: { enabled: true, authenticated: true, role: 'demo', userId: 'demo-account' } }],
    ['Demo workspace', { demoModeActive: true }],
    ['unknown startup', { auth: { role: null }, backupAvailabilityKnown: false }],
    ['unavailable auth', { auth: undefined }],
    ['signed out', { auth: { enabled: true, authenticated: false, role: 'owner', userId: null } }],
    ['Local Auth off with legacy display Owner', { auth: { enabled: false, authenticated: false, role: 'owner', userId: null } }],
    ['no native account identity', { auth: { enabled: true, authenticated: true, role: 'owner', userId: '' } }],
    ['unknown role', { auth: { enabled: true, authenticated: true, role: 'corrupt-role', userId: 'account' } }],
    ['workspace not ready', { backupAvailabilityKnown: false }]
  ])('makes zero privileged requests for %s without hiding ordinary restore', async (_label, overrides) => {
    const h = await mount({ state: { ...ownerContextState(), ...overrides } });
    h.owner.sync();
    await h.owner.refresh();
    await flush();
    expect(h.ports.fetch).not.toHaveBeenCalled();
    expect(document.getElementById('backup-key-workflow').hidden).toBe(true);
    expect(document.getElementById('data-protection-live-controls').hidden).toBe(false);
    expect(document.getElementById('restore-archive-file').closest('[hidden]')).toBeNull();
    expect(h.owner.getManagedSelection()).toBeNull();
    expect(h.owner.getManagedRestoreSelections()).toEqual([]);
  });

  it('defers unknown startup and requests once when the native Owner and workspace are ready', async () => {
    const h = await mount({ state: { ...ownerContextState(), backupAvailabilityKnown: false, auth: { role: null } } });
    expect(h.ports.fetch).not.toHaveBeenCalled();
    h.ctx.state.backupAvailabilityKnown = true;
    await publishAuth(ownerContextState().auth);
    await waitForStatus('An active key is available');
    h.owner.sync();
    window.dispatchEvent(new Event('terrarium-app-shell-ready'));
    await flush();
    expect(h.ports.fetch).toHaveBeenCalledExactlyOnceWith('/api/backup/keys/status', expect.objectContaining({ cache: 'no-store' }));
  });

  it.each(['owner', 'OWNER', ' Owner ', 'admin', 'ADMIN', '  aDmIn\t', '', ' \t ', null, undefined])(
    'loads C07 status for a real authenticated legacy Owner role %j', async role => {
      const h = await mount({ state: { ...ownerContextState(), auth: { ...ownerContextState().auth, role } } });
      await waitForStatus('An active key is available');
      expect(h.ports.fetch).toHaveBeenCalledTimes(1);
      expect(document.getElementById('backup-key-workflow').hidden).toBe(false);
      expect(h.owner.getManagedSelection()).not.toBeNull();
    }
  );

  it('does not request status during Overview or unrelated settings, then loads on actual activation', async () => {
    const h = await mount({ state: { ...ownerContextState(), activeSettingsSubPage: 'residents-care' } });
    const tab = document.getElementById('tab-settings');
    tab.classList.remove('active');
    await flush();
    expect(h.ports.fetch).not.toHaveBeenCalled();
    h.ctx.state.activeSettingsSubPage = 'data-support';
    tab.classList.add('active');
    await waitForStatus('An active key is available');
    expect(h.ports.fetch).toHaveBeenCalledTimes(1);
  });

  it('aborts a status read on access loss, ignores its stale result, and can load after access returns', async () => {
    const pending = deferred();
    const fetch = vi.fn().mockImplementationOnce(() => pending.promise).mockResolvedValue(response(activeStatus(9)));
    const h = await mount({ fetch });
    const signal = fetch.mock.calls[0][1].signal;
    await publishAuth({ enabled: true, authenticated: true, role: 'keeper', userId: 'former-owner' });
    expect(signal.aborted).toBe(true);
    document.getElementById('outside').focus();
    pending.resolve(response(activeStatus()));
    await flush();
    expect(h.owner.status).toBeNull();
    expect(document.getElementById('backup-key-inventory').children).toHaveLength(0);
    expect(document.activeElement.id).toBe('outside');
    await publishAuth(ownerContextState().auth);
    await waitForStatus('An active key is available');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(h.owner.status.revision).toBe(9);
  });

  it('fences Owner A status after actual auth publication switches to Owner B', async () => {
    const old = deferred();
    const fetch = vi.fn().mockImplementationOnce(() => old.promise).mockResolvedValue(response(activeStatus(12)));
    const h = await mount({ fetch });
    const signal = fetch.mock.calls[0][1].signal;
    await publishAuth({ ...ownerContextState().auth, userId: 'native-owner-B' });
    expect(signal.aborted).toBe(true);
    await waitForStatus('An active key is available');
    document.getElementById('outside').focus();
    old.resolve(response(activeStatus(8)));
    await flush();
    expect(h.owner.status.revision).toBe(12);
    expect(document.activeElement.id).toBe('outside');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('clears unsubmitted password and acknowledgement on identical canonical session refresh', async () => {
    const h = await mount();
    await waitForStatus('An active key is available');
    findButton(document.getElementById('backup-key-actions'), 'Report active key lost').click();
    document.getElementById('backup-key-password').value = 'synthetic unsubmitted password';
    document.getElementById('backup-key-ack-check').checked = true;
    document.getElementById('outside').focus();
    await publishAuth(h.ctx.state.auth);
    expect(document.getElementById('backup-key-confirmation').hidden).toBe(true);
    expect(document.getElementById('backup-key-password').value).toBe('');
    expect(document.getElementById('backup-key-ack-check').checked).toBe(false);
    expect(document.activeElement.id).toBe('outside');
    expect(h.ports.fetch.mock.calls.some(([path]) => path.endsWith('/confirm'))).toBe(false);
    expect(h.ports.fetch.mock.calls.filter(([path]) => path.endsWith('/status'))).toHaveLength(2);
  });

  it('clears the current Owner state immediately when fetchAuthRole publishes unavailable metadata', async () => {
    const h = await mount();
    await waitForStatus('An active key is available');
    findButton(document.getElementById('backup-key-actions'), 'Create rotation candidate').click();
    document.getElementById('backup-key-password').value = 'synthetic unsubmitted password';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('synthetic auth failure')));
    await fetchAuthRole();
    expect(document.getElementById('backup-key-confirmation').hidden).toBe(true);
    expect(document.getElementById('backup-key-password').value).toBe('');
    expect(document.getElementById('backup-key-workflow').hidden).toBe(true);
    expect(h.owner.status).toBeNull();
    expect(h.ports.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['logout', 'Demo', 'account change', 'same Owner refresh', 'dispose'])('clears and aborts a pending confirmation on %s without replay or focus theft', async transition => {
    const confirmation = deferred();
    let statusReads = 0;
    const fetch = vi.fn(async path => path === '/api/backup/keys/status' ? response(activeStatus(8 + statusReads++)) : confirmation.promise);
    const h = await mount({ fetch });
    await waitForStatus('An active key is available');
    findButton(document.getElementById('backup-key-actions'), 'Create rotation candidate').click();
    const password = document.getElementById('backup-key-password');
    password.value = 'synthetic pending password';
    document.getElementById('backup-key-confirmation').dispatchEvent(new Event('submit', { cancelable: true }));
    const signal = fetch.mock.calls.find(([path]) => path.endsWith('/confirm'))[1].signal;
    if (transition === 'dispose') h.dispose();
    else {
      if (transition === 'logout') await publishAuth({ enabled: true, authenticated: false, role: 'owner', userId: null });
      if (transition === 'Demo') { h.ctx.state.demoModeActive = true; h.owner.sync(); }
      if (transition === 'account change') await publishAuth({ ...h.ctx.state.auth, userId: 'another-owner' });
      if (transition === 'same Owner refresh') await publishAuth(h.ctx.state.auth);
    }
    expect(signal.aborted).toBe(true);
    expect(password.value).toBe('');
    expect(document.getElementById('backup-key-confirmation').hidden).toBe(true);
    document.getElementById('outside').focus();
    confirmation.resolve(response({ grant: 'discarded-synthetic-grant', expiresAt: new Date(Date.now() + 300000).toISOString() }));
    await flush();
    expect(fetch.mock.calls.some(([path]) => path.endsWith('/operations'))).toBe(false);
    expect(document.activeElement.id).toBe('outside');
    if (['account change', 'same Owner refresh'].includes(transition)) expect(h.owner.getManagedSelection()?.expectedRevision).toBe(9);
    else expect(h.owner.getManagedSelection()).toBeNull();
  });

  it('does not restore focus or old status when a sent operation settles after access loss', async () => {
    const operation = deferred();
    const fetch = vi.fn(async path => {
      if (path.endsWith('/status')) return response(activeStatus());
      if (path.endsWith('/confirm')) return response({ grant: 'synthetic-grant', expiresAt: new Date(Date.now() + 300000).toISOString() });
      return operation.promise;
    });
    const h = await mount({ fetch });
    await waitForStatus('An active key is available');
    findButton(document.getElementById('backup-key-actions'), 'Create rotation candidate').click();
    document.getElementById('backup-key-password').value = 'synthetic password';
    document.getElementById('backup-key-confirmation').dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(fetch.mock.calls.some(([path]) => path.endsWith('/operations'))).toBe(true));
    await publishAuth({ enabled: true, authenticated: true, role: 'keeper', userId: 'former-owner' });
    document.getElementById('outside').focus();
    operation.resolve(response({ result: 'recorded' }));
    await flush();
    expect(document.activeElement.id).toBe('outside');
    expect(document.getElementById('backup-key-status').textContent).not.toContain('Owner-confirmed request was sent');
    expect(h.owner.status).toBeNull();
    expect(fetch.mock.calls.filter(([path]) => path.endsWith('/status'))).toHaveLength(1);
  });

  it('unsubscribes on dispose and never repaints from a late status read', async () => {
    const pending = deferred();
    const h = await mount({ fetch: vi.fn(() => pending.promise) });
    const signal = h.ports.fetch.mock.calls[0][1].signal;
    h.dispose();
    const status = document.getElementById('backup-key-status').textContent;
    pending.resolve(response(activeStatus()));
    await publishAuth(ownerContextState().auth);
    document.getElementById('tab-settings').classList.remove('active');
    window.dispatchEvent(new Event('terrarium-app-shell-ready'));
    h.owner.sync();
    await flush();
    expect(signal.aborted).toBe(true);
    expect(h.ports.fetch).toHaveBeenCalledTimes(1);
    expect(h.owner.status).toBeNull();
    expect(document.getElementById('backup-key-status').textContent).toBe(status);
  });

  it('preserves selected encryption intent when native Owner access disappears; it never sends plaintext', async () => {
    const h = await mount();
    await waitForStatus('An active key is available');
    const exportFetch = vi.fn();
    const exporter = createSelectiveExportController(h.ctx, { document, window, currentRole, fetch: exportFetch,
      isExperimentalEnabled: () => true,
      showToast: vi.fn(), isRestoreActive: () => false, syncRestore: vi.fn(), navigateProtectedProfile: vi.fn(),
      getManagedSelection: () => h.owner.getManagedSelection(), getManagedSelectionSummary: () => h.owner.getManagedSelectionSummary() });
    registerDisposer(exporter.bind());
    const plain = document.querySelector('[name="backup-encryption-mode"][value="plain"]');
    const managed = document.querySelector('[name="backup-encryption-mode"][value="managed-key"]');
    managed.checked = true;
    await publishAuth({ enabled: false, authenticated: false, role: 'owner', userId: null });
    exporter.sync();
    await exporter.start();
    expect(managed.checked).toBe(true);
    expect(managed.disabled).toBe(true);
    expect(plain.checked).toBe(false);
    expect(document.getElementById('btn-download-backup').disabled).toBe(true);
    expect(document.getElementById('backup-encryption-summary').textContent).toContain('will not fall back to plaintext');
    expect(exportFetch).not.toHaveBeenCalled();
  });
});
