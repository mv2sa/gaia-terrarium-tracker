import { beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import {
  initializeExperimentalFeatures,
  syncExperimentalIdentity,
} from '../../public/app/features/experimental-features.js';
import { experimentalFeaturesEnabled } from '../../public/app/core/experimental-access.js';

function response(payload, ok = true) {
  return { ok, json: () => Promise.resolve(payload) };
}

function fixture(role = 'owner') {
  document.body.innerHTML = `
    <section id="experimental-features-section">
      <input id="experimental-features-enabled" type="checkbox" />
      <p id="experimental-features-status"></p>
      <button id="experimental-features-retry" hidden>Retry</button>
    </section>
    <section id="data-protection-section" hidden><div id="experimental-backup-regular-controls"></div><div id="protected-restore-panel" hidden></div></section>
    <section id="keeper-ai-settings-section" hidden></section>
    <section id="keeper-review" hidden></section>
    <div class="legacy-profile-export-section" hidden></div>
  `;
  appState.auth = { role };
  appState.demoModeActive = false;
  const fetch = vi.fn();
  const syncExperimentalBackupAvailability = vi.fn();
  const ctx = {
    state: { auth: appState.auth, demoModeActive: false },
    deps: { document, window, fetch, experimentalWorkStatus: () => ({ active: false }) },
    actions: { syncExperimentalBackupAvailability }
  };
  return { ctx, fetch, syncExperimentalBackupAvailability };
}

describe('installation-wide experimental feature reveal gate', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    appState.auth = { role: 'owner' };
    appState.demoModeActive = false;
  });

  it('fails closed without requesting any gated surface when the persisted setting is off', async () => {
    const { ctx, fetch, syncExperimentalBackupAvailability } = fixture();
    fetch.mockResolvedValue(response({ enabled: false }));

    await initializeExperimentalFeatures(ctx);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('/api/experimental-features', expect.objectContaining({ cache: 'no-store' }));
    expect(ctx.state.experimentalFeatures.status).toBe('off');
    expect(experimentalFeaturesEnabled(ctx)).toBe(false);
    expect(document.getElementById('data-protection-section').hidden).toBe(true);
    expect(document.getElementById('keeper-ai-settings-section').hidden).toBe(true);
    expect(document.getElementById('keeper-review').hidden).toBe(true);
    expect(syncExperimentalBackupAvailability).toHaveBeenCalledWith(false);
  });

  it('fails closed when the state bag is missing instead of treating a narrow context as an opt-in', async () => {
    const { ctx, fetch } = fixture();
    delete ctx.state.experimentalFeatures;
    expect(experimentalFeaturesEnabled(ctx)).toBe(false);
    expect(document.getElementById('data-protection-section').hidden).toBe(true);
    expect(document.getElementById('keeper-review').hidden).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reveals eligible surfaces after an exact PUT, without enabling work', async () => {
    const { ctx, fetch } = fixture();
    fetch.mockResolvedValueOnce(response({ enabled: false }));
    await initializeExperimentalFeatures(ctx);
    fetch.mockResolvedValueOnce(response({ enabled: true }));

    const input = document.getElementById('experimental-features-enabled');
    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(ctx.state.experimentalFeatures).toMatchObject({ status: 'on', enabled: true, request: null });
      expect(input.checked).toBe(true);
      expect(input.disabled).toBe(false);
      expect(input.getAttribute('aria-busy')).toBe('false');
      expect(document.getElementById('data-protection-section').hidden).toBe(false);
      expect(document.getElementById('keeper-ai-settings-section').hidden).toBe(false);
      expect(document.getElementById('keeper-review').hidden).toBe(false);
    });

    expect(fetch).toHaveBeenLastCalledWith('/api/experimental-features', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ enabled: true }), cache: 'no-store'
    }));
  });

  it('refuses a local off transition while related work is active', async () => {
    const { ctx, fetch } = fixture();
    ctx.deps.experimentalWorkStatus = () => ({ active: true, message: 'Finish the protected restore first.' });
    fetch.mockResolvedValueOnce(response({ enabled: true }));
    await initializeExperimentalFeatures(ctx);
    const input = document.getElementById('experimental-features-enabled');
    input.checked = false;
    input.dispatchEvent(new Event('change', { bubbles: true }));

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(input.checked).toBe(true);
    expect(ctx.state.experimentalFeatures.status).toBe('on');
    expect(document.getElementById('experimental-features-status').textContent).toContain('Finish the protected restore first.');
  });

  it('does not fetch the real endpoint for Demo sessions', async () => {
    const { ctx, fetch } = fixture('demo');
    ctx.state.demoModeActive = true;
    fetch.mockResolvedValue(response({ enabled: true }));

    await initializeExperimentalFeatures(ctx);

    expect(fetch).not.toHaveBeenCalled();
    expect(ctx.state.experimentalFeatures.status).toBe('off');
    expect(document.getElementById('keeper-review').hidden).toBe(true);
  });

  it('keeps malformed responses closed and presents a retryable error', async () => {
    const { ctx, fetch } = fixture();
    fetch.mockResolvedValue(response({ enabled: 'yes' }));

    await initializeExperimentalFeatures(ctx);

    expect(ctx.state.experimentalFeatures.status).toBe('error');
    expect(experimentalFeaturesEnabled(ctx)).toBe(false);
    expect(document.getElementById('experimental-features-retry').hidden).toBe(false);
    expect(document.getElementById('data-protection-section').hidden).toBe(true);
  });

  it('reuses one recovery notice across repeated renders', async () => {
    const { ctx, fetch } = fixture();
    fetch.mockResolvedValue(response({ enabled: true }));
    await initializeExperimentalFeatures(ctx);
    ctx.state.experimentalFeatures = { status: 'off', enabled: false };
    ctx.deps.experimentalWorkStatus = () => ({ active: true, selectiveRecoveryOnly: true });

    await syncExperimentalIdentity(ctx);
    await syncExperimentalIdentity(ctx);
    await syncExperimentalIdentity(ctx);

    expect(document.querySelectorAll('#data-protection-section [data-experimental-recovery-notice]')).toHaveLength(1);
  });
});
