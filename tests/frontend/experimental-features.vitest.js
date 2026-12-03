import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { initializeExperimentalFeatures, syncExperimentalIdentity } from '../../public/app/features/experimental-features.js';
import { experimentalFeatureEnabled } from '../../public/app/core/experimental-access.js';

const response = (payload, ok = true) => ({ ok, json: async () => payload });
const decision = (keeper_ai, blue_whale) => response({ features: { keeper_ai, blue_whale } });
const byId = id => document.getElementById(id);
const ui = row => Object.fromEntries(['enabled', 'status'].map(key => [key, byId(`experimental-${row}-${key}`)]));
let lifecycle;

function fixture(role = 'owner') {
  const section = readFileSync('public/html/09-tab-settings-shell-setup-dashboard.html', 'utf8')
    .match(/<section[^>]*id="experimental-features-section"[\s\S]*?<\/section>/)[0];
  document.body.innerHTML = `${section}
    <section id="data-protection-section" hidden><div id="experimental-backup-regular-controls"></div><div id="protected-restore-panel" hidden></div></section>
    <section id="keeper-ai-settings-section" hidden></section><section id="keeper-review" hidden></section>
    <div id="timelapse-playback-buffer" hidden></div>`;
  if (!byId('experimental-timelapse-buffer-enabled')) {
    byId('experimental-features-section').insertAdjacentHTML('beforeend',
      '<input type="checkbox" id="experimental-timelapse-buffer-enabled"><span id="experimental-timelapse-buffer-status"></span>');
  }
  lifecycle = new AbortController();
  const fetch = vi.fn();
  const auth = { enabled: role !== 'owner', authenticated: role !== 'owner', role, userId: role === 'owner' ? null : `${role}-fixture` };
  const ctx = { state: { auth, demoModeActive: false }, deps: { document, window },
    actions: { syncExperimentalBackupAvailability: vi.fn(), syncExperimentalKeeperAvailability: vi.fn(),
      syncExperimentalTimelapsePlayback: vi.fn() } };
  const probe = vi.fn(async path => path === '/api/auth/status'
    ? response({ enabled: auth.enabled, authenticated: auth.authenticated, user: auth.enabled ? { role, id: auth.userId } : null })
    : response({ provisioned: ctx.state.demoModeActive }));
  ctx.deps.fetch = (path, options) => path === '/api/experimental-features' ? fetch(path, options) : probe(path, options);
  return { ctx, fetch, probe, load: () => initializeExperimentalFeatures(ctx, { signal: lifecycle.signal }) };
}

describe('installation-wide experimental switches', () => {
  afterEach(() => { lifecycle?.abort(); window.localStorage.clear(); });

  it.each([[false, false], [true, false], [false, true], [true, true]])('reveals only the saved pair (%s, %s)', async (keeper, backup) => {
    const { ctx, fetch, load } = fixture();
    fetch.mockResolvedValue(decision(keeper, backup));
    await load();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('/api/experimental-features', expect.objectContaining({ cache: 'no-store' }));
    expect(ctx.state.experimentalFeatures.features).toEqual({ keeper_ai: keeper, blue_whale: backup, timelapse_buffer: false });
    expect(experimentalFeatureEnabled(ctx, 'keeper_ai')).toBe(keeper);
    expect(experimentalFeatureEnabled(ctx, 'blue_whale')).toBe(backup);
    expect(byId('data-protection-section').hidden).toBe(!backup);
    expect(byId('keeper-ai-settings-section').hidden).toBe(!keeper);
    expect(byId('keeper-review').hidden).toBe(!keeper);
    expect(ctx.actions.syncExperimentalBackupAvailability).toHaveBeenCalledWith(backup);
    expect(ctx.actions.syncExperimentalKeeperAvailability).toHaveBeenCalledWith(keeper);
  });

  it('uses the short subtitle and keeps each live region mounted without adding an Off helper box', async () => {
    const { fetch, load } = fixture();
    fetch.mockResolvedValue(decision(false, false));
    const card = byId('experimental-features-section');
    expect(card.querySelector('.section-desc').textContent).toBe('Show or hide each feature across this installation.');
    const rows = [ui('keeper-ai'), ui('blue-whale')];
    const loaded = load();
    for (const { enabled, status } of rows) {
      expect(status.textContent).toBe('Checking saved setting…');
      expect(status.classList.contains('visually-hidden')).toBe(false);
      expect(status.getAttribute('role')).toBe('status');
      expect(enabled.getAttribute('aria-describedby')).toBe(status.id);
    }
    await loaded;
    for (const { enabled, status } of rows) {
      expect(enabled.closest('.experimental-features-control').lastElementChild).toBe(status);
      expect(status.dataset.state).toBe('off');
      expect(status.textContent).toBe('');
      expect(status.classList.contains('visually-hidden')).toBe(true);
      expect(status.hidden).toBe(false);
      expect(status.getAttribute('role')).toBe('status');
    }
  });

  it('fails closed for missing state or unknown keys and does not inherit a sibling opt-in', () => {
    const { ctx, fetch } = fixture();
    expect(experimentalFeatureEnabled(ctx, 'keeper_ai')).toBe(false);
    ctx.state.experimentalFeatures = { features: { blue_whale: true, new_feature: true } };
    expect(experimentalFeatureEnabled(ctx, 'keeper_ai')).toBe(false);
    expect(experimentalFeatureEnabled(ctx, 'new_feature')).toBe(false);
    expect(byId('data-protection-section').hidden).toBe(true);
    expect(byId('keeper-review').hidden).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['owner', 'keeper'])('shows the shared monitoring experiment only to a verified, signed-in %s', async role => {
    const { ctx, fetch, load } = fixture(role);
    Object.assign(ctx.state.auth, { enabled: true, authenticated: true, userId: 'sample-account' });
    fetch.mockResolvedValue(response({ features: { keeper_ai: false, blue_whale: false, monitoring_incidents: true } }));
    expect(experimentalFeatureEnabled(ctx, 'monitoring_incidents')).toBe(false);
    await load();
    expect(experimentalFeatureEnabled(ctx, 'monitoring_incidents')).toBe(true);
    expect(byId('experimental-monitoring-incidents-row').hidden).toBe(role !== 'owner');
    ctx.state.auth.userId = 'other-account';
    expect(experimentalFeatureEnabled(ctx, 'monitoring_incidents')).toBe(false);
  });

  it('keeps monitoring off for a local session without an authenticated account', async () => {
    const { ctx, fetch, load } = fixture();
    fetch.mockResolvedValue(response({ features: { keeper_ai: true, blue_whale: false, monitoring_incidents: true } }));
    await load();
    expect(experimentalFeatureEnabled(ctx, 'monitoring_incidents')).toBe(false);
    expect(byId('experimental-monitoring-incidents-row').hidden).toBe(true);
  });

  it('saves only the buffer switch and closes the surface while its decision is pending or off', async () => {
    const { ctx, fetch, load } = fixture();
    fetch.mockResolvedValueOnce(decision(true, false));
    await load();
    expect(experimentalFeatureEnabled(ctx, 'timelapse_buffer')).toBe(false);
    expect(byId('timelapse-playback-buffer').hidden).toBe(true);
    fetch.mockResolvedValueOnce(response({ features: { keeper_ai: true, blue_whale: false, timelapse_buffer: true } }));
    ui('timelapse-buffer').enabled.click();
    expect(fetch).toHaveBeenLastCalledWith('/api/experimental-features', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ feature: 'timelapse_buffer', enabled: true })
    }));
    await vi.waitFor(() => expect(byId('timelapse-playback-buffer').hidden).toBe(false));
    expect(experimentalFeatureEnabled(ctx, 'keeper_ai')).toBe(true);
    const syncCount = ctx.actions.syncExperimentalTimelapsePlayback.mock.calls.length;
    let finish;
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    ui('timelapse-buffer').enabled.click();
    expect(byId('timelapse-playback-buffer').hidden).toBe(true);
    expect(ctx.actions.syncExperimentalTimelapsePlayback.mock.calls.length).toBeGreaterThan(syncCount);
    finish(response({ features: { keeper_ai: true, blue_whale: false } }));
    await vi.waitFor(() => expect(ctx.state.experimentalFeatures.features.timelapse_buffer).toBe(false));
  });

  it.each(['keeper', 'demo'])('only reveals buffering to an eligible %s', async role => {
    const { ctx, fetch, load } = fixture(role);
    if (role === 'demo') ctx.state.demoModeActive = true;
    fetch.mockResolvedValue(response({ features: { keeper_ai: false, blue_whale: false, timelapse_buffer: true } }));
    await load();
    expect(byId('timelapse-playback-buffer').hidden).toBe(role === 'demo');
  });

  it('hides buffering when a Keeper loses authentication', async () => {
    const { ctx, fetch, load } = fixture('keeper');
    fetch.mockResolvedValue(response({ features: { keeper_ai: false, blue_whale: false, timelapse_buffer: true } }));
    await load();
    expect(byId('timelapse-playback-buffer').hidden).toBe(false);
    ctx.state.auth.authenticated = false;
    await syncExperimentalIdentity(ctx);
    expect(byId('timelapse-playback-buffer').hidden).toBe(true);
  });

  it('keeps existing features available when only the buffer decision is unreadable', async () => {
    const { ctx, fetch, load } = fixture();
    fetch.mockResolvedValue(response({ features: { keeper_ai: true, blue_whale: true, timelapse_buffer: null } }));
    await load();
    expect(experimentalFeatureEnabled(ctx, 'keeper_ai')).toBe(true);
    expect(experimentalFeatureEnabled(ctx, 'blue_whale')).toBe(true);
    expect(experimentalFeatureEnabled(ctx, 'timelapse_buffer')).toBe(false);
    expect(byId('keeper-review').hidden).toBe(false);
    expect(byId('data-protection-section').hidden).toBe(false);
    expect(byId('timelapse-playback-buffer').hidden).toBe(true);
    expect(ui('timelapse-buffer').enabled.getAttribute('aria-disabled')).toBe('true');
    expect(ui('timelapse-buffer').status.dataset.state).toBe('error');
    expect(ui('timelapse-buffer').status.textContent).toBe('Couldn’t verify the saved setting. Reload to check.');
  });

  it('coalesces a foreground refresh behind a native save and never paints its stale result', async () => {
    const { ctx, fetch, load, probe } = fixture();
    fetch.mockResolvedValueOnce(decision(false, true));
    await load();
    let finish, finishRead;
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const keeper = ui('keeper-ai'), backup = ui('blue-whale');
    keeper.enabled.focus();
    keeper.enabled.click();
    expect(keeper.enabled.checked).toBe(false);
    expect(keeper.status.textContent).toBe('Saving…');
    expect(keeper.status.classList.contains('visually-hidden')).toBe(false);
    expect(keeper.enabled.getAttribute('aria-busy')).toBe('true');
    expect(backup.enabled.checked).toBe(true);
    expect(backup.enabled.getAttribute('aria-busy')).toBe('false');
    expect(backup.status.dataset.state).toBe('on');
    expect(byId('keeper-review').hidden).toBe(true);
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pageshow'));
    document.dispatchEvent(new Event('visibilitychange'));
    backup.enabled.click();
    expect(experimentalFeatureEnabled(ctx, 'blue_whale')).toBe(false);
    expect(byId('data-protection-section').hidden).toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenLastCalledWith('/api/experimental-features', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ feature: 'keeper_ai', enabled: true }), cache: 'no-store'
    }));
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(false);
    finish(decision(true, true));
    await vi.waitFor(() => expect(finishRead).toBeTypeOf('function'));
    expect(probe).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(experimentalFeatureEnabled(ctx, 'blue_whale')).toBe(false);
    expect(experimentalFeatureEnabled(ctx, 'keeper_ai')).toBe(false);
    expect(byId('keeper-review').hidden).toBe(true);
    expect(byId('data-protection-section').hidden).toBe(true);
    finishRead(decision(true, false));
    await vi.waitFor(() => {
      expect(ctx.state.experimentalFeatures).toMatchObject({ features: { keeper_ai: true, blue_whale: false, timelapse_buffer: false }, request: null });
      expect(keeper.enabled.checked).toBe(true);
      expect(keeper.enabled.getAttribute('aria-disabled')).toBe('false');
      expect(keeper.enabled.getAttribute('aria-busy')).toBe('false');
      expect(byId('keeper-review').hidden).toBe(false);
      expect(document.activeElement).toBe(keeper.enabled);
      expect(byId('data-protection-section').hidden).toBe(true);
    });
  });

  it.each([['blue-whale', 'blue_whale', 'keeper-ai', 'keeper_ai'], ['keeper-ai', 'keeper_ai', 'blue-whale', 'blue_whale']])(
    'blocks only the %s local Off transition when that feature has work', async (activeRow, active, idleRow, idle) => {
      const { ctx, fetch, load } = fixture();
      ctx.deps.experimentalWorkStatus = () => ({ [active]: { active: true, message: 'Finish the current work first.' } });
      fetch.mockResolvedValueOnce(decision(true, true));
      await load();
      ui(activeRow).enabled.click();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(ui(activeRow).enabled.checked).toBe(true);
      expect(ui(activeRow).status.dataset.state).toBe('blocked');
      expect(ui(activeRow).status.textContent).toContain('Finish the current work first.');

      fetch.mockResolvedValueOnce(decision(active === 'keeper_ai', active === 'blue_whale'));
      ui(idleRow).enabled.click();
      expect(fetch).toHaveBeenLastCalledWith('/api/experimental-features', expect.objectContaining({
        method: 'PUT', body: JSON.stringify({ feature: idle, enabled: false })
      }));
      await vi.waitFor(() => expect(ctx.state.experimentalFeatures.features[idle]).toBe(false));
      expect(byId('data-protection-section').hidden).toBe(active !== 'blue_whale');
      expect(byId('keeper-review').hidden).toBe(active !== 'keeper_ai');
    }
  );

  it('keeps only the active Keeper review reachable when Keeper is externally switched off', async () => {
    const { ctx, fetch, load } = fixture();
    let releaseFlags;
    fetch.mockResolvedValueOnce(decision(true, true)).mockImplementationOnce(() => new Promise(resolve => { releaseFlags = resolve; }));
    await load();
    const question = document.createElement('textarea');
    question.value = 'Synthetic unsent question';
    byId('keeper-review').append(question);
    ctx.deps.experimentalWorkStatus = () => ({ keeper_ai: { review: true, active: true }, blue_whale: { active: true } });
    window.dispatchEvent(new Event('focus'));
    expect(experimentalFeatureEnabled(ctx, 'keeper_ai')).toBe(false);
    expect(experimentalFeatureEnabled(ctx, 'blue_whale')).toBe(false);
    expect(byId('data-protection-section').dataset.experimentalState).toBe('recovery-only');
    expect(byId('keeper-review').hidden).toBe(false);
    expect(byId('keeper-review').textContent).toContain('Outstanding requests can finish');
    expect(byId('keeper-ai-settings-section').hidden).toBe(true);
    expect(question.value).toBe('Synthetic unsent question');
    await vi.waitFor(() => expect(releaseFlags).toBeTypeOf('function'));
    ctx.deps.experimentalWorkStatus = () => ({ keeper_ai: { review: true, active: true } });
    releaseFlags(decision(false, false));
    await vi.waitFor(() => expect(ctx.state.experimentalFeatures.features).toEqual({ keeper_ai: false, blue_whale: false, timelapse_buffer: false }));
    expect(byId('data-protection-section').hidden).toBe(true);
    expect(question.value).toBe('Synthetic unsent question');
  });

  it('isolates an unconfirmed save, offers no extra control and only rechecks on an ordinary foreground event', async () => {
    const { ctx, fetch, load } = fixture();
    fetch.mockResolvedValueOnce(decision(true, true)).mockResolvedValueOnce(response({ features: { keeper_ai: false } }));
    await load();
    const backupSyncCount = ctx.actions.syncExperimentalBackupAvailability.mock.calls.length;
    const keeper = ui('keeper-ai'), backup = ui('blue-whale');
    keeper.enabled.focus();
    keeper.enabled.click();
    await vi.waitFor(() => expect(keeper.status.textContent).toBe('Couldn’t confirm the change. Reload to check.'));
    expect(keeper.status.dataset.state).toBe('error');
    expect(keeper.status.classList.contains('visually-hidden')).toBe(false);
    expect(keeper.enabled.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(keeper.enabled);
    expect(byId('experimental-features-section').querySelectorAll('button')).toHaveLength(0);
    expect(backup.enabled.checked).toBe(true);
    expect(backup.enabled.getAttribute('aria-disabled')).toBe('false');
    expect(backup.status.dataset.state).toBe('on');
    expect(byId('keeper-review').hidden).toBe(true);
    expect(byId('data-protection-section').hidden).toBe(false);
    expect(ctx.actions.syncExperimentalBackupAvailability).toHaveBeenCalledTimes(backupSyncCount);
    keeper.enabled.click();
    expect(fetch.mock.calls.map(([, options]) => options.method || 'GET')).toEqual(['GET', 'PUT']);

    fetch.mockResolvedValueOnce(decision(false, true));
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(keeper.status.dataset.state).toBe('off'));
    expect(fetch.mock.calls.map(([, options]) => options.method || 'GET')).toEqual(['GET', 'PUT', 'GET']);
    expect(keeper.enabled.checked).toBe(false);
    expect(document.activeElement).toBe(keeper.enabled);
  });

  it('does not fetch the real endpoint for a Demo session', async () => {
    const { ctx, fetch, load } = fixture('demo');
    ctx.state.demoModeActive = true;
    await load();
    expect(fetch).not.toHaveBeenCalled();
    expect(byId('experimental-features-section').hidden).toBe(true);
    expect(byId('keeper-review').hidden).toBe(true);
  });

  it('allows Keeper to read the decision without exposing Owner controls or setup', async () => {
    const { fetch, load } = fixture('keeper');
    fetch.mockResolvedValue(decision(true, true));
    await load();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(byId('experimental-features-section').hidden).toBe(true);
    expect(byId('keeper-ai-settings-section').hidden).toBe(true);
    expect(byId('data-protection-section').hidden).toBe(true);
    expect(byId('keeper-review').hidden).toBe(false);
  });

  it.each([{ enabled: true }, { features: { keeper_ai: true } }, { features: { keeper_ai: 'yes', blue_whale: true } },
    { features: { keeper_ai: true, blue_whale: true, timelapse_buffer: 'yes' } },
    { features: { keeper_ai: true, blue_whale: true, unknown: false } }])('closes both features when the read is malformed: %j', async payload => {
    const { ctx, fetch, load } = fixture();
    fetch.mockResolvedValueOnce(decision(true, true)).mockResolvedValueOnce(response(payload));
    await load();
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(ui('keeper-ai').status.dataset.state).toBe('error'));
    expect(ctx.state.experimentalFeatures.features).toEqual({ keeper_ai: null, blue_whale: null, timelapse_buffer: null });
    for (const row of ['keeper-ai', 'blue-whale']) {
      expect(ui(row).status.textContent).toBe('Couldn’t verify the saved setting. Reload to check.');
      expect(ui(row).enabled.getAttribute('aria-disabled')).toBe('true');
    }
    expect(byId('experimental-features-section').querySelectorAll('button')).toHaveLength(0);
    expect(byId('keeper-review').hidden).toBe(true);
    expect(byId('data-protection-section').hidden).toBe(true);
  });

  it('reuses one backup-only recovery notice across repeated renders', async () => {
    const { ctx, fetch, load } = fixture();
    fetch.mockResolvedValue(decision(false, false));
    await load();
    ctx.deps.experimentalWorkStatus = () => ({ blue_whale: { active: true, selectiveRecoveryOnly: true } });
    syncExperimentalIdentity(ctx);
    syncExperimentalIdentity(ctx);
    syncExperimentalIdentity(ctx);
    expect(document.querySelectorAll('#data-protection-section [data-experimental-recovery-notice]')).toHaveLength(1);
    expect(byId('keeper-review').hidden).toBe(true);
  });
});
