import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lastLoadedFetchMock, loadApp } from './helpers/load-app.js';
import { passkeyBrowser } from './helpers/passkey-browser.js';

const CARD_HTML = `
  <div id="passkeys-section">
    <div id="passkeys-demo-unavailable" hidden></div>
    <div id="passkeys-live-controls">
      <div class="setup-check-row info" id="passkeys-loading">
        <div><strong>Checking passkey availability...</strong></div>
      </div>
      <div id="passkeys-empty-container" hidden></div>
      <div id="passkeys-enroll-panel" hidden>
        <button type="button" id="btn-passkeys-enroll" class="btn primary small" hidden>Enroll a passkey</button>
        <p id="passkeys-enroll-result" hidden></p>
      </div>
    </div>
  </div>
`;

let passkeysModule;

async function boot(search = '') {
  const app = await loadApp(search);
  passkeyBrowser();
  const { appState } = await import('../../public/app/app-state.js');
  appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-a' };
  document.body.innerHTML += CARD_HTML;
  passkeysModule = await import('../../public/app/features/settings/passkeys.js');
  return app;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function overlappingCapabilityStubs() {
  const older = deferred();
  const newer = deferred();
  const olderFetch = vi.fn(() => older.promise);
  const newerFetch = vi.fn(() => newer.promise);
  const importDomain = vi.fn()
    .mockImplementationOnce(() => Promise.resolve({ fetchPasskeyCapability: olderFetch }))
    .mockImplementationOnce(() => Promise.resolve({ fetchPasskeyCapability: newerFetch }));
  return { older, newer, olderFetch, newerFetch, importDomain };
}

describe('settings passkeys enrollment card', () => {
  let originalToast;
  let originalStartRegistration;

  beforeEach(() => {
    originalToast = global.showToast;
    originalStartRegistration = global.startRegistration;
  });

  afterEach(() => {
    global.showToast = originalToast;
    global.startRegistration = originalStartRegistration;
    delete global.showToast;
    delete global.startRegistration;
  });

  it('synchronously hides the server-rendered visible section on init', async () => {
    await boot('?terrarium=gaia');
    const section = document.getElementById('passkeys-section');
    expect(section.hidden).toBe(false);

    passkeysModule.init({});

    expect(section.hidden).toBe(true);
  });

  it('hides the entire section when the capability endpoint 404s (Auth v2 feature off)', async () => {
    await boot('?terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, json: () => Promise.resolve({}) });

    await passkeysModule.loadPasskeyCapability();

    expect(document.getElementById('passkeys-section').hidden).toBe(true);
  });

  it('hides the entire section when the capability request errors on the network', async () => {
    await boot('?terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockRejectedValueOnce(new Error('network down'));

    await passkeysModule.loadPasskeyCapability();

    expect(document.getElementById('passkeys-section').hidden).toBe(true);
  });

  it('shows a renderEmptyState ineligible message and hides the enroll panel when secureContextEligible is false', async () => {
    await boot('?terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({
        secureContextEligible: false,
        registrationEnabled: true,
        code: 'PASSKEY_REQUIRES_SECURE_CONTEXT',
        message: 'Passkeys require HTTPS or a localhost origin. Sign in with your password.'
      })
    });

    await passkeysModule.loadPasskeyCapability();

    expect(document.getElementById('passkeys-section').hidden).toBe(false);
    expect(document.getElementById('passkeys-enroll-panel').hidden).toBe(true);
    const emptyContainer = document.getElementById('passkeys-empty-container');
    expect(emptyContainer.hidden).toBe(false);
    expect(emptyContainer.innerHTML).toContain('Passkeys require HTTPS or a localhost origin');
    expect(emptyContainer.innerHTML).toContain('empty-state');
  });

  it('shows the enroll panel when the origin is secure-context eligible', async () => {
    await boot('?terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ secureContextEligible: true, registrationEnabled: true, code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE', message: 'eligible' })
    });

    await passkeysModule.loadPasskeyCapability({ isSecureContext: true });

    expect(document.getElementById('passkeys-section').hidden).toBe(false);
    expect(document.getElementById('passkeys-loading').hidden).toBe(true);
    expect(document.getElementById('passkeys-empty-container').hidden).toBe(true);
    const panel = document.getElementById('passkeys-enroll-panel');
    expect(panel.hidden).toBe(false);
    expect(document.getElementById('btn-passkeys-enroll').hidden).toBe(false);
  });

  it('shows the client-insecure-context empty state and hides the enroll panel when the server reports eligible but window.isSecureContext is false', async () => {
    // This is the exact live-testing bug: the server's secureContextEligible reflects its
    // configured BETTER_AUTH_BASE_URL (loopback), not the keeper's actual LAN/Tailscale HTTP
    // origin, so the client must independently gate on window.isSecureContext.
    await boot('?terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ secureContextEligible: true, registrationEnabled: true, code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE', message: 'eligible' })
    });

    await passkeysModule.loadPasskeyCapability({ isSecureContext: false });

    expect(document.getElementById('passkeys-section').hidden).toBe(false);
    expect(document.getElementById('passkeys-enroll-panel').hidden).toBe(true);
    const emptyContainer = document.getElementById('passkeys-empty-container');
    expect(emptyContainer.hidden).toBe(false);
    expect(emptyContainer.innerHTML).toContain('Passkeys need a secure connection');
    expect(emptyContainer.innerHTML).toContain('use https:// or a localhost address');
  });

  it('defaults isSecureContext to window.isSecureContext when not injected', async () => {
    await boot('?terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ secureContextEligible: true, registrationEnabled: true, code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE', message: 'eligible' })
    });
    const originalIsSecureContext = window.isSecureContext;
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });

    try {
      await passkeysModule.loadPasskeyCapability();
      expect(document.getElementById('passkeys-enroll-panel').hidden).toBe(true);
      expect(document.getElementById('passkeys-empty-container').hidden).toBe(false);
    } finally {
      Object.defineProperty(window, 'isSecureContext', { value: originalIsSecureContext, configurable: true });
    }
  });

  it('completes a successful enrollment ceremony, shows success copy, and toasts without over-promising sign-in', async () => {
    await boot('?terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ options: { challenge: 'c' }, ceremonyHandle: 'h1' }) })
      .mockResolvedValueOnce({ ok: true, status: 201, json: () => Promise.resolve({ registered: true }) });
    global.startRegistration = vi.fn().mockResolvedValue({ id: 'cred-1' });
    global.showToast = vi.fn();

    await passkeysModule.enrollPasskeyFromSettings();

    expect(global.startRegistration).toHaveBeenCalledWith({ optionsJSON: { challenge: 'c' } });
    const resultEl = document.getElementById('passkeys-enroll-result');
    expect(resultEl.hidden).toBe(false);
    expect(resultEl.textContent).toContain('Passkey enrolled on this device');
    expect(resultEl.textContent).toContain('Your password still works');
    expect(resultEl.classList.contains('ok')).toBe(true);
    expect(global.showToast).toHaveBeenCalledWith(
      'Passkey enrolled. Your password still works.',
      'success'
    );
    const btn = document.getElementById('btn-passkeys-enroll');
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toContain('Enroll a passkey');
  });

  it('keeps the injected result local when visible and falls back to the toast when hidden', async () => {
    await boot('?terrarium=gaia');
    const panel = document.getElementById('passkeys-enroll-panel');
    const result = document.getElementById('passkeys-enroll-result');
    result.setAttribute('role', 'status');
    global.startRegistration = vi.fn().mockResolvedValue({ id: 'synthetic' });
    for (const hidden of [false, true]) {
      panel.hidden = hidden;
      lastLoadedFetchMock
        .mockResolvedValueOnce({ ok: true, json: async () => ({ options: { challenge: 'c' }, ceremonyHandle: 'h1' }) })
        .mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ registered: true }) });
      await passkeysModule.enrollPasskeyFromSettings();
      expect(result.textContent).toContain('Passkey enrolled on this device');
      const toast = document.querySelector('.toast.success');
      expect.soft(toast.getAttribute('role')).toBe(hidden ? 'status' : null);
      toast.remove();
    }
  });

  it('surfaces a sanitized failure and re-enables the button when the ceremony/verify fails', async () => {
    await boot('?terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ options: {}, ceremonyHandle: 'h1' }) })
      .mockResolvedValueOnce({ ok: false, status: 400, json: () => Promise.resolve({ code: 'VERIFY_FAILED' }) });
    global.startRegistration = vi.fn().mockResolvedValue({ id: 'cred-1' });
    global.showToast = vi.fn();

    await passkeysModule.enrollPasskeyFromSettings();

    const resultEl = document.getElementById('passkeys-enroll-result');
    expect(resultEl.hidden).toBe(false);
    expect(resultEl.classList.contains('error')).toBe(true);
    expect(resultEl.textContent).toContain('could not finish passkey enrollment');
    expect(global.showToast).toHaveBeenCalledWith(expect.stringContaining('could not finish passkey enrollment'), 'error');
    expect(document.getElementById('btn-passkeys-enroll').disabled).toBe(false);
  });

  it('surfaces a canceled-ceremony message distinctly when the user dismisses the WebAuthn prompt', async () => {
    await boot('?terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ options: {}, ceremonyHandle: 'h1' }) });
    const cancelError = new Error('The user aborted a request.');
    cancelError.name = 'NotAllowedError';
    global.startRegistration = vi.fn().mockRejectedValue(cancelError);
    global.showToast = vi.fn();

    await passkeysModule.enrollPasskeyFromSettings();

    const resultEl = document.getElementById('passkeys-enroll-result');
    expect(resultEl.textContent).toContain('canceled or timed out');
    expect(global.showToast).toHaveBeenCalledWith(expect.stringContaining('canceled or timed out'), 'error');
    // Only the options POST happened -- verify must never be attempted after a canceled ceremony.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('wires the enroll button click to the ceremony on setup', async () => {
    await boot('?terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;
    document.getElementById('btn-passkeys-enroll').hidden = false;
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ options: {}, ceremonyHandle: 'h1' }) })
      .mockResolvedValueOnce({ ok: true, status: 201, json: () => Promise.resolve({ registered: true }) });
    global.startRegistration = vi.fn().mockResolvedValue({ id: 'cred-1' });
    global.showToast = vi.fn();

    passkeysModule.setupPasskeysControls();
    document.getElementById('btn-passkeys-enroll').click();

    await vi.waitFor(() => expect(global.showToast).toHaveBeenCalled());
    expect(document.getElementById('passkeys-enroll-result').classList.contains('ok')).toBe(true);
  });

  it('hides the whole section when registration is disabled on the server (would only 503)', async () => {
    await boot('?terrarium=gaia');
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ secureContextEligible: true, registrationEnabled: false, code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE', message: 'eligible' })
    });

    await passkeysModule.loadPasskeyCapability();

    expect(document.getElementById('passkeys-section').hidden).toBe(true);
    expect(document.getElementById('passkeys-enroll-panel').hidden).toBe(true);
  });

  it('hides the section (no stuck loading state) when the ceremony chunk fails to load', async () => {
    await boot('?terrarium=gaia');
    const importDomain = vi.fn().mockRejectedValue(new Error('chunk load failed /secret/path'));

    await passkeysModule.loadPasskeyCapability({ importDomain });

    expect(importDomain).toHaveBeenCalled();
    expect(document.getElementById('passkeys-section').hidden).toBe(true);
  });

  it('keeps #passkeys-section hidden throughout pending capability load and remains hidden after an unavailable result', async () => {
    await boot('?terrarium=gaia');
    const section = document.getElementById('passkeys-section');
    section.hidden = false;
    expect(section.hidden).toBe(false);

    const fetchMock = lastLoadedFetchMock;
    let resolveFetch;
    const pendingFetch = new Promise((resolve) => {
      resolveFetch = resolve;
    });
    fetchMock.mockImplementationOnce(() => pendingFetch);

    const capabilityPromise = passkeysModule.loadPasskeyCapability();

    // Section must be hidden synchronously immediately upon calling loadPasskeyCapability
    expect(section.hidden).toBe(true);

    // Resolve with an unavailable capability payload
    resolveFetch({
      ok: true,
      json: () => Promise.resolve({ available: false })
    });

    await capabilityPromise;

    // Section remains hidden after unavailable result
    expect(section.hidden).toBe(true);
  });

  it('a superseded domain import never starts a second capability request', async () => {
    await boot();
    const held = deferred(), fetchPasskeyCapability = vi.fn(async () => ({ available: false }));
    const older = passkeysModule.loadPasskeyCapability({ importDomain: () => held.promise });
    await passkeysModule.loadPasskeyCapability({ importDomain: async () => ({ fetchPasskeyCapability }) });
    held.resolve({ fetchPasskeyCapability });
    await older;
    expect(fetchPasskeyCapability).toHaveBeenCalledOnce();
  });

  it('keeps #passkeys-section hidden throughout pending domain import and remains hidden after import failure', async () => {
    await boot('?terrarium=gaia');
    const section = document.getElementById('passkeys-section');
    section.hidden = false;
    expect(section.hidden).toBe(false);

    let rejectImport;
    const pendingImport = new Promise((_, reject) => {
      rejectImport = reject;
    });
    const importDomain = vi.fn().mockImplementation(() => pendingImport);

    const capabilityPromise = passkeysModule.loadPasskeyCapability({ importDomain });

    // Section must be hidden synchronously immediately upon calling loadPasskeyCapability
    expect(section.hidden).toBe(true);

    rejectImport(new Error('chunk load failed'));

    await capabilityPromise;

    // Section remains hidden after chunk load failure
    expect(section.hidden).toBe(true);
  });

  it('stale older eligible result cannot reveal the section while a newer invocation is pending, and the newer unavailable result keeps it hidden', async () => {
    await boot('?terrarium=gaia');
    const section = document.getElementById('passkeys-section');
    section.hidden = false;
    expect(section.hidden).toBe(false);

    const { older, newer, olderFetch, newerFetch, importDomain } = overlappingCapabilityStubs();

    const olderPromise = passkeysModule.loadPasskeyCapability({ importDomain, isSecureContext: true });
    await vi.waitFor(() => expect(olderFetch).toHaveBeenCalledOnce());
    const newerPromise = passkeysModule.loadPasskeyCapability({ importDomain, isSecureContext: true });

    // Both invocations synchronously hide the section when they start.
    expect(section.hidden).toBe(true);

    await vi.waitFor(() => {
      expect(olderFetch).toHaveBeenCalled();
      expect(newerFetch).toHaveBeenCalled();
    });

    // Stale older eligible result must not reveal while the newer invocation is unresolved.
    older.resolve({ available: true, secureContextEligible: true, registrationEnabled: true, code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE', message: 'eligible' });
    await olderPromise;
    expect(section.hidden).toBe(true);

    // Newer unavailable result keeps the section hidden.
    newer.resolve({ available: false });
    await newerPromise;
    expect(section.hidden).toBe(true);
  });

  it('stale older unavailable result cannot hide the section after a newer eligible result reveals it', async () => {
    await boot('?terrarium=gaia');
    const section = document.getElementById('passkeys-section');
    section.hidden = false;
    expect(section.hidden).toBe(false);

    const { older, newer, olderFetch, newerFetch, importDomain } = overlappingCapabilityStubs();

    const olderPromise = passkeysModule.loadPasskeyCapability({ importDomain, isSecureContext: true });
    await vi.waitFor(() => expect(olderFetch).toHaveBeenCalledOnce());
    const newerPromise = passkeysModule.loadPasskeyCapability({ importDomain, isSecureContext: true });
    expect(section.hidden).toBe(true);

    await vi.waitFor(() => {
      expect(olderFetch).toHaveBeenCalled();
      expect(newerFetch).toHaveBeenCalled();
    });

    // Newer eligible result reveals the section and the enroll panel.
    newer.resolve({ available: true, secureContextEligible: true, registrationEnabled: true, code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE', message: 'eligible' });
    await newerPromise;
    expect(section.hidden).toBe(false);
    expect(document.getElementById('passkeys-enroll-panel').hidden).toBe(false);

    // Stale older unavailable result must not hide the revealed section.
    older.resolve({ available: false });
    await olderPromise;
    expect(section.hidden).toBe(false);
    expect(document.getElementById('passkeys-enroll-panel').hidden).toBe(false);
  });

  it('stale older network error cannot hide the section after a newer eligible result reveals it', async () => {
    await boot('?terrarium=gaia');
    const section = document.getElementById('passkeys-section');
    section.hidden = false;
    expect(section.hidden).toBe(false);

    const { older, newer, olderFetch, newerFetch, importDomain } = overlappingCapabilityStubs();

    const olderPromise = passkeysModule.loadPasskeyCapability({ importDomain, isSecureContext: true });
    await vi.waitFor(() => expect(olderFetch).toHaveBeenCalledOnce());
    const newerPromise = passkeysModule.loadPasskeyCapability({ importDomain, isSecureContext: true });
    expect(section.hidden).toBe(true);

    await vi.waitFor(() => {
      expect(olderFetch).toHaveBeenCalled();
      expect(newerFetch).toHaveBeenCalled();
    });

    newer.resolve({ available: true, secureContextEligible: true, registrationEnabled: true, code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE', message: 'eligible' });
    await newerPromise;
    expect(section.hidden).toBe(false);

    // Stale older error (chunk/network failure path) must not hide the revealed section.
    older.reject(new Error('network down'));
    await olderPromise;
    expect(section.hidden).toBe(false);
    expect(document.getElementById('passkeys-enroll-panel').hidden).toBe(false);
  });

  it('stale older eligible result cannot overwrite a newer ineligible explanation', async () => {
    await boot('?terrarium=gaia');
    const section = document.getElementById('passkeys-section');
    section.hidden = false;
    expect(section.hidden).toBe(false);

    const { older, newer, olderFetch, newerFetch, importDomain } = overlappingCapabilityStubs();

    const olderPromise = passkeysModule.loadPasskeyCapability({ importDomain, isSecureContext: true });
    await vi.waitFor(() => expect(olderFetch).toHaveBeenCalledOnce());
    const newerPromise = passkeysModule.loadPasskeyCapability({ importDomain, isSecureContext: true });
    expect(section.hidden).toBe(true);

    await vi.waitFor(() => {
      expect(olderFetch).toHaveBeenCalled();
      expect(newerFetch).toHaveBeenCalled();
    });

    // Newer ineligible result reveals the section with an ineligible explanation.
    newer.resolve({ available: true, secureContextEligible: false, registrationEnabled: true, code: 'PASSKEY_REQUIRES_SECURE_CONTEXT', message: 'Newer ineligible explanation' });
    await newerPromise;
    expect(section.hidden).toBe(false);
    expect(document.getElementById('passkeys-enroll-panel').hidden).toBe(true);
    const emptyContainer = document.getElementById('passkeys-empty-container');
    expect(emptyContainer.hidden).toBe(false);
    expect(emptyContainer.innerHTML).toContain('Newer ineligible explanation');

    // Stale older eligible result must not replace the newer ineligible explanation.
    older.resolve({ available: true, secureContextEligible: true, registrationEnabled: true, code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE', message: 'eligible' });
    await olderPromise;
    expect(section.hidden).toBe(false);
    expect(document.getElementById('passkeys-enroll-panel').hidden).toBe(true);
    expect(emptyContainer.hidden).toBe(false);
    expect(emptyContainer.innerHTML).toContain('Newer ineligible explanation');
  });

  it('re-enables the button with a sanitized message when the ceremony chunk fails to load', async () => {
    await boot('?terrarium=gaia');
    global.showToast = vi.fn();
    const importDomain = vi.fn().mockRejectedValue(new Error('chunk load failed /secret/path'));

    await passkeysModule.enrollPasskeyFromSettings({ importDomain });

    const resultEl = document.getElementById('passkeys-enroll-result');
    expect(resultEl.classList.contains('error')).toBe(true);
    expect(resultEl.textContent).not.toContain('/secret/path');
    expect(global.showToast).toHaveBeenCalledWith(expect.not.stringContaining('/secret/path'), 'error');
    const btn = document.getElementById('btn-passkeys-enroll');
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toContain('Enroll a passkey');
  });
});
