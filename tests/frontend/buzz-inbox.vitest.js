import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { bindBuzz, syncBuzz } from '../../public/app/features/buzz/index.js';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';

const report = readFileSync('public/html/06-tab-report.html', 'utf8');
const accountId = 'synthetic owner';
const at = Date.UTC(2026, 1, 2, 15, 0);
const byId = id => document.getElementById(id);
const action = (name, container = document) => container.querySelector('[data-buzz-action="' + name + '"]');
const reply = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });

function episode(extra = {}) {
  return { id: 'p1', rule: 'probe-rule', source: 'Fern / Canopy', kind: 'probe',
    affected: [{ terrarium: 'fern', label: 'Canopy' }], openedAt: at, recoveredAt: null, retiredAt: null, reviewedAt: null, reviewedBy: null,
    revision: 1, grouped: false, historyOnly: false, alertEligible: true,
    events: [{ at, text: 'First missed response.' }], ...extra };
}

function fixture({ role = 'owner', flag = true, verified = true, demo = false, config = {} } = {}) {
  document.body.innerHTML = report + '<div id="buzz-monitoring-controls"><p id="buzz-monitoring-status"></p><button id="buzz-monitoring-toggle"></button><button id="buzz-open-inbox"></button></div>';
  const snapshot = { accountId, timezone: 'America/Chicago', monitoring: true, everStarted: true, epoch: 'e',
    coverage: 'available', checkedAt: at, episodes: [episode()], waiting: [], mutes: [], ...config };
  const fetch = vi.fn(async () => reply(snapshot));
  const pushStatus = vi.fn(async () => reply({ accountId, writeProtocol: 1, publicKey: null, maxPerUser: 8, subscriptionCount: 0, endpointHashes: [] }));
  const showConfirmDialog = vi.fn(async () => true);
  const openReports = vi.fn(async () => { byId('tab-reports').classList.add('active'); return true; });
  const ctx = { deps: { window, document, fetch: (path, options) =>
    path === '/api/buzz/push' ? pushStatus(path, options) : fetch(path, options), showConfirmDialog },
    state: { auth: { enabled: true, authenticated: true, role, userId: accountId }, demoModeActive: demo,
      terrariumsRegistry: [{ id: 'fern', name: 'Fern House' }], experimentalFeatures: { features: { monitoring_incidents: flag }, authorityVerified: verified } } };
  ctx.state.experimentalFeatures.identity = experimentalIdentityKey(ctx);
  const lifecycle = new AbortController();
  cleanups.push(() => lifecycle.abort());
  return { ctx, fetch, pushStatus, showConfirmDialog, openReports, snapshot, lifecycle, bind: () => bindBuzz(ctx, { openReports }, { signal: lifecycle.signal }) };
}

let cleanups = [];
afterEach(() => { cleanups.forEach(clean => clean()); cleanups = []; localStorage.clear(); vi.useRealTimers(); });

describe('the production monitoring inbox', () => {
  it('keeps the inbox available after confirmation failure and prevents concurrent mute prompts', async () => {
    const f = fixture();
    await f.bind();
    byId('buzz-open-inbox').click();
    await vi.waitFor(() => expect(byId('buzz-inbox').hidden).toBe(false));
    f.showConfirmDialog.mockRejectedValueOnce(new Error('dialog unavailable')).mockResolvedValueOnce(false);
    action('mute').click();
    action('mute').click();
    expect(f.showConfirmDialog).toHaveBeenCalledOnce();
    await Promise.resolve();
    action('mute').click();
    expect(f.showConfirmDialog).toHaveBeenCalledTimes(2);
    expect(f.fetch).toHaveBeenCalledOnce();
  });

  it.each(['success', 'error'])('ignores a late monitoring %s after sign-out', async outcome => {
    const f = fixture();
    await f.bind();
    const pending = Promise.withResolvers();
    f.fetch.mockReturnValueOnce(pending.promise);
    byId('buzz-monitoring-toggle').click();
    expect(f.fetch.mock.calls.at(-1)[0]).toBe('/api/buzz/monitoring');
    const signal = f.fetch.mock.calls.at(-1)[1].signal;
    f.ctx.state.auth.authenticated = false;
    await syncBuzz(f.ctx);
    expect(signal.aborted).toBe(true);
    const cleanup = vi.spyOn(window, 'clearTimeout');
    try {
      if (outcome === 'error') pending.reject(new Error('offline'));
      else pending.resolve(reply({ ...f.snapshot, monitoring: false }));
      await vi.waitFor(() => expect(cleanup).toHaveBeenCalled());
    } finally { cleanup.mockRestore(); }
    expect(byId('buzz-monitoring-controls').hidden).toBe(true);
    expect(f.fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps recovered hub history in newest-first order even without verified assignments', async () => {
    const hub = { kind: 'hub', affected: [], source: 'Shared hub', recoveredAt: at + 100 };
    const f = fixture({ config: { episodes: [episode(hub), episode({ ...hub, id: 'later', openedAt: at + 50 })],
      mutes: [{ rule: 'probe-rule', source: hub.source, actor: 'Owner', at }] } });
    await f.bind();
    byId('buzz-open-inbox').click();
    await vi.waitFor(() => expect(byId('buzz-inbox').hidden).toBe(false));
    action('rule', byId('buzz-rules')).click();
    const first = action('episode', byId('buzz-detail'));
    expect(first.dataset.buzzValue).toBe('later');
    expect(byId('buzz-detail').textContent).toContain('Sensor hub responded');
    first.click();
    expect(byId('buzz-detail').textContent).toContain('No verified probe assignments');
  });

  it('shows retry on non-JSON monitoring failure and ignores navigation after access is lost', async () => {
    const f = fixture();
    f.fetch.mockResolvedValueOnce({ ok: false, status: 502, json: async () => { throw new SyntaxError(); } });
    await f.bind();
    expect(byId('buzz-monitoring-status').textContent).toContain('unavailable');
    f.ctx.state.auth.authenticated = false;
    byId('buzz-open-inbox').click();
    expect(f.openReports).not.toHaveBeenCalled();
  });

  it.each([{ flag: undefined, verified: false }, { flag: false }, { verified: false }, { role: 'viewer' }, { demo: true }])('closes all surfaces and skips requests for %o', async options => {
    const f = fixture(options);
    await f.bind();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.pushStatus).not.toHaveBeenCalled();
    for (const id of ['buzz-reports', 'buzz-overview', 'buzz-monitoring-controls', 'buzz-inbox']) expect(byId(id).hidden).toBe(true);
    byId('buzz-open-inbox').click();
    expect(f.openReports).not.toHaveBeenCalled();
  });

  it('keeps recoveries until review, the report draft intact and the selected episode keyboard-accessible', async () => {
    const f = fixture({ config: { episodes: [episode({ kind: 'hub', id: 'h1', source: '<Hub>', rule: 'hub-rule' }),
      episode({ recoveredAt: at + 1000, revision: 2, events: [{ at, text: '<script>bad()</script>' }] })] } });
    await f.bind();
    expect(byId('buzz-overview').hidden).toBe(false);
    expect(byId('buzz-overview').dataset.tone).toBe('active');
    expect(byId('buzz-overview-icon').className).toBe('icon ph ph-warning');
    expect(byId('buzz-overview-title').textContent).toBe('1 active incident needs review');
    expect(byId('buzz-overview-context').textContent).toBe('Fern House · 1 probe');
    const draft = byId('reports-timeframe');
    draft.value = '90';
    action('open', byId('buzz-overview')).click();
    await vi.waitFor(() => expect(byId('buzz-inbox').hidden).toBe(false));
    expect(f.openReports).toHaveBeenCalledTimes(1);
    expect(byId('buzz-heading')).toBe(document.activeElement);
    expect(byId('buzz-groups').textContent).toContain('Recovered before review');
    action('episode', byId('buzz-groups').lastElementChild).click();
    expect(byId('buzz-detail-heading')).toBe(document.activeElement);
    expect(byId('buzz-detail').querySelector('script')).toBeNull();
    expect(byId('buzz-detail').textContent).toContain('<script>bad()</script>');
    expect(byId('buzz-detail').textContent).toContain('America/Chicago');
    f.fetch.mockImplementationOnce(async (path, options) => {
      expect(path).toBe('/api/buzz/review');
      expect(options.headers['X-Gaia-Buzz-Account']).toBe('synthetic%20owner');
      expect(JSON.parse(options.body)).toEqual({ id: 'p1', revision: 2 });
      Object.assign(f.snapshot.episodes[1], { reviewedAt: at + 2000, reviewedBy: 'Keeper' });
      return reply(f.snapshot);
    });
    action('review').click();
    await vi.waitFor(() => expect(byId('buzz-groups').textContent).not.toContain('Recovered before review'));
    expect(byId('buzz-settled').textContent).toContain('Probe readings resumed');
    expect(byId('buzz-detail').textContent).toContain('Reviewed by Keeper');
    action('list').click();
    expect(byId('buzz-layout').classList.contains('buzz-show-detail')).toBe(false);
    action('close').click();
    expect(draft.value).toBe('90');
    expect(byId('buzz-reports').querySelector('button')).toBe(document.activeElement);
  });

  it('confirms the condition and audience, keeps mute evidence, and allows the Owner to restore the original active episode', async () => {
    const f = fixture();
    await f.bind();
    byId('buzz-open-inbox').click();
    await vi.waitFor(() => expect(byId('buzz-inbox').hidden).toBe(false));
    f.showConfirmDialog.mockResolvedValueOnce(false);
    action('mute').click(); await f.showConfirmDialog.mock.results[0].value;
    expect(f.fetch).toHaveBeenCalledTimes(1);
    f.fetch.mockImplementationOnce(async (path, options) => {
      expect(path).toBe('/api/buzz/mute');
      expect(JSON.parse(options.body)).toEqual({ id: 'p1' });
      f.snapshot.mutes.push({ rule: 'probe-rule', source: 'Fern / Canopy', actor: 'Owner', at });
      return reply(f.snapshot);
    });
    action('mute').click();
    await vi.waitFor(() => expect(byId('buzz-mute-count').textContent).toBe('· 1'));
    expect(f.showConfirmDialog.mock.calls.at(-1)[0].message).toMatch(/Probe readings overdue.*Fern \/ Canopy.*everyone.*until an Owner/s);
    expect(action('episode', byId('buzz-groups'))).toBeNull();
    expect(byId('buzz-overview').hidden).toBe(true);
    expect(byId('buzz-overview').dataset.tone).toBeUndefined();
    expect(byId('buzz-groups').textContent).toContain('No incidents need attention');
    expect(byId('buzz-rules').textContent).toContain('View history');
    expect(byId('buzz-detail').textContent).toContain('Muted for everyone by Owner');
    action('episode', byId('buzz-detail')).click();
    expect(byId('buzz-detail').textContent).toContain('First missed response.');
    action('rule', byId('buzz-detail')).click();
    f.fetch.mockImplementationOnce(async (path, options) => {
      expect(path).toBe('/api/buzz/unmute');
      expect(JSON.parse(options.body)).toEqual({ rule: 'probe-rule' });
      f.snapshot.mutes = []; return reply(f.snapshot);
    });
    action('unmute').click();
    await vi.waitFor(() => expect(byId('buzz-mute-count').textContent).toBe('· 0'));
    expect(byId('buzz-overview').hidden).toBe(false);
    expect(byId('buzz-overview').dataset.tone).toBe('active');
    expect(action('episode', byId('buzz-groups')).dataset.buzzValue).toBe('p1');
    expect(byId('buzz-mute-count').textContent).toBe('· 0');
  });

  it('lets Keepers review and keeps hidden, grouped or retired episodes in history', async () => {
    const f = fixture({ role: 'keeper', config: { episodes: [episode({ reviewedAt: at + 8, reviewedBy: 'Owner' }),
      episode({ id: 'grouped', grouped: true }), episode({ id: 'retired', retiredAt: at + 9 })],
      mutes: [{ rule: 'obsolete', source: 'Retired source', actor: 'Owner', at }] } });
    await f.bind();
    expect(byId('buzz-overview').hidden).toBe(false);
    expect(byId('buzz-overview').dataset.tone).toBe('active');
    expect(byId('buzz-overview-icon').className).toBe('icon ph ph-warning');
    expect(byId('buzz-overview-title').textContent).toBe('1 reviewed incident still active');
    expect(byId('buzz-overview-context').textContent).toBe('Fern House · Canopy');
    expect(byId('buzz-monitoring-controls').hidden).toBe(true);
    expect(byId('buzz-groups').textContent).toContain('Reviewed · still active · 1');
    expect(byId('buzz-settled').querySelectorAll('li')).toHaveLength(2);
    action('episode', byId('buzz-settled')).click();
    expect(action('review', byId('buzz-detail'))).toBeTruthy();
    expect(action('mute', byId('buzz-detail'))).toBeNull();
    action('rule', byId('buzz-rules')).click();
    expect(byId('buzz-detail').textContent).toContain('No retained episodes');
    expect(action('unmute', byId('buzz-detail'))).toBeNull();
    byId('buzz-monitoring-toggle').click();
    expect(f.fetch).toHaveBeenCalledTimes(1);
  });

  it('requires explicit start, supports pause/resume and distinguishes partial, unmeasured and unknown coverage', async () => {
    const f = fixture({ config: { monitoring: false, everStarted: false, coverage: 'unknown', episodes: [], checkedAt: null } });
    await f.bind();
    expect(byId('buzz-monitoring-toggle').textContent).toBe('Start monitoring');
    expect(byId('buzz-overview').hidden).toBe(true);
    expect(byId('buzz-reports').hidden).toBe(false);
    expect(byId('buzz-groups').textContent).toBe('Monitoring has not started');
    expect(f.fetch).toHaveBeenCalledTimes(1);
    f.fetch.mockImplementation(async (path, options) => {
      if (path.endsWith('monitoring')) {
        const { enabled } = JSON.parse(options.body);
        Object.assign(f.snapshot, { monitoring: enabled, everStarted: true, coverage: 'partial', checkedAt: at,
          waiting: [{ terrarium: 'fern', label: 'Canopy' }] });
      }
      return reply(f.snapshot);
    });
    byId('buzz-monitoring-toggle').click();
    await vi.waitFor(() => expect(byId('buzz-coverage').textContent).toContain('Monitoring coverage is partial'));
    expect(byId('buzz-overview').hidden).toBe(true);
    expect(byId('buzz-coverage').textContent).toContain('Waiting for a verified reading from Fern House / Canopy');
    byId('buzz-monitoring-toggle').click();
    await vi.waitFor(() => expect(byId('buzz-monitoring-toggle').textContent).toBe('Resume monitoring'));
    expect(byId('buzz-overview').hidden).toBe(true);
    expect(byId('buzz-groups').textContent).toBe('Monitoring paused');
  });

  it.each([
    ['available with 0 incidents', { coverage: 'available', episodes: [] }],
    ['partial coverage with waiting probes', { coverage: 'partial', waiting: [{ terrarium: 'fern', label: 'Canopy' }], episodes: [] }],
    ['unknown coverage with reason', { coverage: 'unknown', coverageReason: 'pi_upgrade_required', episodes: [] }],
    ['unconfigured sources', { coverage: 'unconfigured', episodes: [] }],
    ['paused monitoring', { monitoring: false, everStarted: true, coverage: 'unknown', episodes: [] }],
    ['not started monitoring', { monitoring: false, everStarted: false, coverage: 'unknown', checkedAt: null, episodes: [] }]
  ])('hides the Overview banner when there are 0 real incidents (%s) while keeping Reports and Settings visible', async (_label, config) => {
    const f = fixture({ config });
    await f.bind();
    expect(byId('buzz-overview').hidden).toBe(true);
    expect(byId('buzz-overview').dataset.tone).toBeUndefined();
    expect(byId('buzz-reports').hidden).toBe(false);
    expect(byId('buzz-monitoring-controls').hidden).toBe(false);
    expect(byId('buzz-coverage').textContent.length).toBeGreaterThan(0);
  });

  it('hides the Overview banner on fetch error while keeping Reports retry and Settings status visible', async () => {
    const f = fixture();
    f.fetch.mockResolvedValueOnce(reply({ code: 'BUZZ_UNAVAILABLE' }, 503));
    await f.bind();
    expect(byId('buzz-overview').hidden).toBe(true);
    expect(byId('buzz-reports').hidden).toBe(false);
    expect(byId('buzz-coverage').textContent).toContain('unavailable');
    expect(byId('buzz-retry').hidden).toBe(false);
    expect(byId('buzz-monitoring-status').textContent).toContain('unavailable');
  });

  it('keeps the Overview banner concise with an active red alert during partial coverage with waiting probes', async () => {
    const f = fixture({ config: {
      coverage: 'partial',
      coverageReason: 'pi_transition_pending',
      waiting: [{ terrarium: 'fern', label: 'Floor' }],
      episodes: [episode({ kind: 'hub', id: 'h1', source: 'Sensor hub', rule: 'hub-rule',
        affected: [{ terrarium: 'fern', label: 'Canopy' }, { terrarium: 'fern', label: 'Floor' }] })]
    } });
    await f.bind();
    expect(byId('buzz-overview').hidden).toBe(false);
    expect(byId('buzz-overview').dataset.tone).toBe('active');
    expect(byId('buzz-overview-icon').className).toBe('icon ph ph-warning');
    expect(byId('buzz-overview-title').textContent).toBe('1 active incident needs review');
    expect(byId('buzz-overview-context').textContent).toBe('Fern House · 2 probes');
    expect(byId('buzz-overview-context').textContent).not.toContain('Waiting for a verified reading');
    expect(byId('buzz-overview-context').textContent).not.toContain('partial');
    expect(byId('buzz-coverage').textContent).toContain('Waiting for a verified reading from Fern House / Floor');
    expect(byId('buzz-monitoring-status').textContent).toContain('Waiting for a sensor configuration change on the hub to finish');
  });

  it('shows the calm recovered state on Overview when only recovered-before-review incidents remain', async () => {
    const f = fixture({ config: {
      coverage: 'available',
      episodes: [episode({ recoveredAt: at + 1000, revision: 2 })]
    } });
    await f.bind();
    expect(byId('buzz-overview').hidden).toBe(false);
    expect(byId('buzz-overview').dataset.tone).toBe('recovered');
    expect(byId('buzz-overview-icon').className).toBe('icon ph ph-check-circle');
    expect(byId('buzz-overview-title').textContent).toBe('1 recovered incident needs review');
    expect(byId('buzz-overview-context').textContent).toBe('Fern House · Canopy');
  });

  it('matches tone, icon, title and lead enclosure when recovered and reviewed-active incidents coexist', async () => {
    const f = fixture({ config: {
      coverage: 'available',
      episodes: [
        episode({ id: 'p-fern', rule: 'fern-rule', source: 'Fern / Canopy', affected: [{ terrarium: 'fern', label: 'Canopy' }], recoveredAt: at + 1000, revision: 2 }),
        episode({ id: 'p-cloud', rule: 'cloud-rule', source: 'Cloud / Mid', affected: [{ terrarium: 'cloud', label: 'Mid' }], reviewedAt: at + 500, reviewedBy: 'Owner' })
      ]
    } });
    f.ctx.state.terrariumsRegistry.push({ id: 'cloud', name: 'Cloud Forest' });
    await f.bind();
    expect(byId('buzz-overview').hidden).toBe(false);
    expect(byId('buzz-overview').dataset.tone).toBe('recovered');
    expect(byId('buzz-overview-icon').className).toBe('icon ph ph-check-circle');
    expect(byId('buzz-overview-title').textContent).toBe('1 recovered incident needs review');
    expect(byId('buzz-overview-context').textContent).toBe('Fern House · Canopy · 1 reviewed still active');
  });

  it('moves focus to the Overview heading when a background poll hides a focused Overview banner without stealing unrelated focus', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.bind();
    const overviewBtn = action('open', byId('buzz-overview'));
    overviewBtn.focus();
    expect(document.activeElement).toBe(overviewBtn);
    f.snapshot.episodes = [];
    await vi.advanceTimersByTimeAsync(15000);
    expect(byId('buzz-overview').hidden).toBe(true);
    expect(document.activeElement).toBe(byId('tab-overview-heading'));

    f.snapshot.episodes = [episode()];
    await vi.advanceTimersByTimeAsync(15000);
    expect(byId('buzz-overview').hidden).toBe(false);
    const reportsBtn = action('open', byId('buzz-reports'));
    reportsBtn.focus();
    expect(document.activeElement).toBe(reportsBtn);
    f.fetch.mockResolvedValueOnce(reply({ code: 'BUZZ_UNAVAILABLE' }, 503));
    await vi.advanceTimersByTimeAsync(15000);
    expect(byId('buzz-overview').hidden).toBe(true);
    expect(document.activeElement).toBe(reportsBtn);
  });

  it('shows actionable verification reasons in Inbox and Settings without surfacing Overview when 0 incidents exist', async () => {
    const reason = 'Sensor hub answered without Buzz verification — update the Pi sensor services or check the connection';
    const f = fixture({ config: { coverage: 'unknown', coverageReason: 'pi_upgrade_required', episodes: [] } });
    await f.bind();
    expect(byId('buzz-overview').hidden).toBe(true);
    expect(byId('buzz-reports').hidden).toBe(false);
    for (const id of ['buzz-coverage', 'buzz-monitoring-status']) {
      expect(byId(id).textContent).toContain(reason);
    }
    expect(byId('buzz-monitoring-status').textContent).toBe(`Monitoring is enabled, but status is currently unavailable. ${reason}.`);
  });

  it('shows a pending transition for partial coverage in Settings', async () => {
    const f = fixture({ config: { coverage: 'partial', coverageReason: 'pi_transition_pending' } });
    await f.bind();
    expect(byId('buzz-coverage').textContent).toContain('Waiting for a sensor configuration change on the hub to finish');
    expect(byId('buzz-monitoring-status').textContent).toBe('Monitoring is enabled, but coverage is currently partial. Waiting for a sensor configuration change on the hub to finish.');
    expect(byId('buzz-monitoring-toggle').textContent).toBe('Pause monitoring');
    expect(byId('buzz-monitoring-toggle').disabled).toBe(false);
  });

  it('shows generic partial coverage in Settings without a known reason', async () => {
    const f = fixture({ config: { coverage: 'partial', coverageReason: 'future_reason' } });
    await f.bind();
    expect(byId('buzz-monitoring-status').textContent).toBe('Monitoring is enabled, but coverage is currently partial.');
  });

  it.each([undefined, null, 'future_reason', 'toString'])('falls back for absent or unknown coverage reason %s', async coverageReason => {
    const f = fixture({ config: { coverage: 'unknown', coverageReason } });
    await f.bind();
    expect(byId('buzz-coverage').textContent).toMatch(/^Monitoring status unavailable\. Last check · /);
    expect(byId('buzz-monitoring-status').textContent).toBe('Monitoring is enabled, but status is currently unavailable.');
    expect(byId('buzz-retry').hidden).toBe(true);
  });

  it.each([123, {}, false])('rejects a non-string coverage reason %o', async coverageReason => {
    const f = fixture({ config: { coverage: 'unknown', coverageReason } });
    await f.bind();
    expect(byId('buzz-overview').hidden).toBe(true);
    expect(byId('buzz-coverage').textContent).toContain('unavailable');
    expect(byId('buzz-layout').hidden).toBe(true);
    expect(byId('buzz-retry').hidden).toBe(false);
  });

  it.each([{ monitoring: false, coverage: 'unknown' }, { monitoring: true, coverage: 'available' }])(
    'ignores a known reason when monitoring or coverage does not warrant it: %o', async config => {
      const f = fixture({ config: { ...config, coverageReason: 'pi_upgrade_required' } });
      await f.bind();
      for (const id of ['buzz-overview-context', 'buzz-coverage', 'buzz-monitoring-status']) {
        expect(byId(id).textContent).not.toContain('without Buzz verification');
      }
    });

  it('keeps Pause available during history loss and distinguishes a saved decision from an unconfirmed request', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.bind();
    const toggle = byId('buzz-monitoring-toggle'), status = byId('buzz-monitoring-status');
    const unavailable = reply({ code: 'BUZZ_UNAVAILABLE' }, 503);
    f.fetch.mockResolvedValue(unavailable);
    await vi.advanceTimersByTimeAsync(15000);
    expect(status.textContent).toContain('unavailable');
    expect(toggle.textContent).toBe('Pause monitoring');
    expect(toggle.disabled).toBe(false);
    toggle.click();
    await vi.advanceTimersByTimeAsync(1);
    expect(status.textContent).toContain('could not confirm the pause');
    const receipt = { accountId, monitoring: false, historyUnavailable: true };
    let confirmPause;
    f.fetch.mockImplementationOnce(() => new Promise(resolve => { confirmPause = () => resolve(reply(receipt)); }));
    toggle.click();
    window.dispatchEvent(new StorageEvent('storage', { key: 'gaia.buzz.synthetic%20owner.grant' }));
    confirmPause();
    await vi.advanceTimersByTimeAsync(15000);
    expect(status.textContent).toBe('Pause saved. Incident history is unavailable.');
    expect(toggle.textContent).toBe('Pause monitoring');
    expect(toggle.disabled).toBe(false);
    expect(byId('buzz-layout').hidden).toBe(true);
    const posts = f.fetch.mock.calls.filter(([, options]) => options.method === 'POST');
    expect(posts.map(([url, options]) => [url, JSON.parse(options.body), options.headers['X-Gaia-Buzz-Account']])).toEqual(
      Array(2).fill(['/api/buzz/monitoring', { enabled: false }, encodeURIComponent(accountId)]));
    f.fetch.mockResolvedValue(reply({ ...f.snapshot, monitoring: false }));
    await vi.advanceTimersByTimeAsync(15000);
    expect(toggle.textContent).toBe('Resume monitoring');
    expect(status.textContent).toContain('Monitoring is paused');
  });

  it('rejects a partial Pause receipt as an inbox or Start response and clears controls on account change', async () => {
    const f = fixture({ config: { monitoring: false } });
    await f.bind();
    const toggle = byId('buzz-monitoring-toggle'), status = byId('buzz-monitoring-status');
    const receipt = { accountId, monitoring: false, historyUnavailable: true };
    f.fetch.mockResolvedValue(reply(receipt));
    toggle.click();
    await vi.waitFor(() => expect(status.textContent).toContain('unavailable'));
    expect(byId('buzz-layout').hidden).toBe(true);
    expect(status.textContent).not.toContain('Pause saved');
    f.fetch.mockResolvedValue(reply({ ...receipt, accountId: 'other-account' }));
    toggle.click();
    await vi.waitFor(() => expect(byId('buzz-monitoring-controls').hidden).toBe(true));
    expect(byId('buzz-overview').hidden).toBe(true);
  });

  it('suppresses obsolete writes and late reads after flag or account changes', async () => {
    const f = fixture();
    await f.bind();
    let confirm;
    f.showConfirmDialog.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    action('mute').click();
    f.ctx.state.experimentalFeatures.features.monitoring_incidents = false;
    await syncBuzz(f.ctx);
    confirm(true); await f.showConfirmDialog.mock.results[0].value;
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(byId('buzz-detail').textContent).toBe('');
    f.ctx.state.experimentalFeatures.features.monitoring_incidents = true;
    let read;
    f.fetch.mockImplementationOnce(() => new Promise(resolve => { read = resolve; }));
    const pending = syncBuzz(f.ctx);
    f.ctx.state.auth.userId = 'another-user';
    await syncBuzz(f.ctx);
    read(reply(f.snapshot)); await pending;
    expect(byId('buzz-reports').hidden).toBe(true);
  });

  it('fails closed on foreign, corrupt and stale responses, with explicit retry and conflict recovery', async () => {
    const f = fixture();
    f.fetch.mockResolvedValueOnce(reply({ ...f.snapshot, episodes: [{}] }));
    await f.bind();
    expect(byId('buzz-overview').hidden).toBe(true);
    expect(byId('buzz-coverage').textContent).toContain('unavailable');
    expect(byId('buzz-retry').hidden).toBe(false);
    byId('buzz-retry').click();
    await vi.waitFor(() => expect(byId('buzz-retry').hidden).toBe(true));
    expect(byId('buzz-overview').hidden).toBe(false);
    f.fetch.mockResolvedValueOnce(reply({ code: 'BUZZ_CONFLICT' }, 409));
    action('review').click();
    await vi.waitFor(() => expect(byId('buzz-feedback').textContent).toContain('changed'));
    expect(action('review')).toBeTruthy();
    f.fetch.mockResolvedValueOnce(reply({ ...f.snapshot, accountId: 'foreign' }));
    action('review').click();
    await vi.waitFor(() => expect(byId('buzz-overview').hidden).toBe(true));
    expect(byId('buzz-detail').textContent).toBe('');
  });
});

function browserFixture() {
  const serviceWorker = new EventTarget();
  const showNotification = vi.fn(async () => {});
  serviceWorker.register = vi.fn(async () => ({ active: {}, showNotification }));
  for (const [target, name, value] of [[window, 'isSecureContext', true],
    [window, 'Notification', { permission: 'granted', requestPermission: vi.fn(async () => 'granted') }],
    [navigator, 'locks', { request: (_key, options, fn = options) => fn() }], [navigator, 'serviceWorker', serviceWorker]]) {
    const original = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { value, configurable: true });
    cleanups.push(() => original ? Object.defineProperty(target, name, original) : delete target[name]);
  }
  return { showNotification, serviceWorker };
}

it('polls a running account, shows the eligible opening, and rechecks access on native notification clicks', async () => {
  vi.useFakeTimers();
  const { showNotification, serviceWorker } = browserFixture();
  const f = fixture({ config: { episodes: [] } });
  await f.bind();
  action('delivery').click();
  await vi.advanceTimersByTimeAsync(1);
  expect(byId('buzz-delivery-state').textContent).toBe('On');
  expect(f.fetch).toHaveBeenCalledTimes(4); // Initial read, consent checks around registration, and inbox refresh.
  expect(f.fetch.mock.calls.every(([, options]) => options.headers['X-Gaia-Buzz-Account'] === 'synthetic%20owner')).toBe(true);
  Object.assign(f.snapshot, { episodes: [episode({ openedAt: at + 1000 })], checkedAt: at + 1000 });
  await vi.advanceTimersByTimeAsync(15000);
  expect(showNotification).toHaveBeenCalledOnce();
  const click = origin => serviceWorker.dispatchEvent(new MessageEvent('message', {
    origin, data: { type: 'gaia-buzz-open', id: 'p1' } }));
  click('https://elsewhere.example');
  expect(f.openReports).not.toHaveBeenCalled();
  click(window.location.origin);
  await vi.advanceTimersByTimeAsync(1);
  expect(byId('buzz-detail-heading')).toBe(document.activeElement);
  expect(f.fetch.mock.calls.every(([path]) => path === '/api/buzz')).toBe(true);
  byId('tab-reports').classList.remove('active');
  await vi.advanceTimersByTimeAsync(1);
  expect(byId('buzz-inbox').hidden).toBe(true);
  document.dispatchEvent(new Event('freeze'));
  Object.assign(f.snapshot, { episodes: [episode({ id: 'opened-while-frozen', openedAt: at + 2000 })], checkedAt: at + 2000 });
  await vi.advanceTimersByTimeAsync(15000);
  expect(showNotification).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event('pagehide'));
  window.dispatchEvent(new StorageEvent('storage', { key: 'gaia.buzz.synthetic%20owner.grant' }));
  await vi.advanceTimersByTimeAsync(15000);
  expect(showNotification).toHaveBeenCalledOnce();
  await syncBuzz(f.ctx);
  await f.bind();
});

it.each([['freeze', 'resume'], ['pagehide', 'pageshow']])('discards a held inbox GET across %s and admits only openings after %s', async (suspend, resume) => {
  vi.useFakeTimers();
  const { showNotification } = browserFixture(), f = fixture({ config: { episodes: [] } });
  localStorage.setItem('gaia.buzz.synthetic%20owner.grant', JSON.stringify('opted-in'));
  await f.bind();
  const target = suspend === 'freeze' ? document : window;
  let releaseOld, releaseFresh;
  f.fetch.mockImplementationOnce(() => new Promise(resolve => { releaseOld = resolve; }));
  await vi.advanceTimersByTimeAsync(15000);
  const old = { ...f.snapshot };
  target.dispatchEvent(new Event(suspend));
  const during = episode({ id: 'opened-during-suspension', openedAt: at + 1000 });
  Object.assign(f.snapshot, { episodes: [during], checkedAt: at + 1000 });
  f.fetch.mockImplementationOnce(() => new Promise(resolve => { releaseFresh = resolve; }));
  target.dispatchEvent(new Event(resume));
  releaseOld(reply(old));
  await vi.advanceTimersByTimeAsync(1);
  releaseFresh(reply(f.snapshot));
  await vi.advanceTimersByTimeAsync(1);
  expect(showNotification).not.toHaveBeenCalled();
  expect(byId('buzz-overview-title').textContent).toBe('1 active incident needs review');
  const after = episode({ id: 'opened-after-resume', openedAt: at + 2000 });
  Object.assign(f.snapshot, { episodes: [after, during], checkedAt: at + 2000 });
  await vi.advanceTimersByTimeAsync(30000);
  expect(showNotification).toHaveBeenCalledTimes(1);
  expect(showNotification.mock.calls[0][1].data.id).toBe(after.id);
});

it('drops a pre-sleep response when the browser suspended its request timeout without a freeze event', async () => {
  vi.useFakeTimers();
  const { showNotification } = browserFixture(), f = fixture({ config: { episodes: [] } });
  localStorage.setItem('gaia.buzz.synthetic%20owner.grant', JSON.stringify('opted-in'));
  await f.bind();
  let release;
  f.fetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  await vi.advanceTimersByTimeAsync(15000);
  const old = { ...f.snapshot };
  vi.setSystemTime(Date.now() + 120000);
  Object.assign(f.snapshot, { episodes: [episode({ openedAt: at + 1000 })], checkedAt: at + 1000 });
  release(reply(old));
  await vi.advanceTimersByTimeAsync(15000);
  expect(showNotification).not.toHaveBeenCalled();
  expect(byId('buzz-overview-title').textContent).toBe('1 active incident needs review');
});

it.each([['local', true], ['local', false], ['another tab', true], ['another tab', false]])(
  'a poll predating opt-in stays quiet for a grant from %s with the old response first=%s', async (actor, oldFirst) => {
    vi.useFakeTimers();
    const { showNotification } = browserFixture(), f = fixture({ config: { episodes: [] } });
    await f.bind();
    const old = { ...f.snapshot };
    let oldReply, baseline;
    f.fetch.mockImplementationOnce(() => new Promise(resolve => { oldReply = () => resolve(reply(old)); }));
    await vi.advanceTimersByTimeAsync(15000);
    const backlog = episode({ id: 'before-opt-in', openedAt: at + 1000 });
    Object.assign(f.snapshot, { episodes: [backlog], checkedAt: backlog.openedAt });
    if (actor === 'local') f.fetch.mockResolvedValueOnce(reply(f.snapshot)).mockResolvedValueOnce(reply(f.snapshot));
    f.fetch.mockImplementationOnce(() => new Promise(resolve => { baseline = () => resolve(reply(f.snapshot)); }));
    if (actor === 'local') action('delivery').click();
    else {
      const key = 'gaia.buzz.synthetic%20owner.grant';
      localStorage.setItem(key, JSON.stringify('other-tab-grant'));
      window.dispatchEvent(new StorageEvent('storage', { key }));
    }
    await vi.advanceTimersByTimeAsync(1);
    for (const complete of oldFirst ? [oldReply, baseline] : [baseline, oldReply]) {
      complete();
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(15000);
    expect(showNotification).not.toHaveBeenCalled();
    expect(byId('buzz-overview-title').textContent).toBe('1 active incident needs review');
    const next = episode({ id: 'after-opt-in', openedAt: at + 2000 });
    Object.assign(f.snapshot, { episodes: [next, backlog], checkedAt: next.openedAt });
    await vi.advanceTimersByTimeAsync(30000);
    expect(showNotification.mock.calls.map(([, options]) => options.data.id)).toEqual([next.id]);
  });

it('a server account switch during the permission prompt cannot register the worker or persist a grant', async () => {
  const { serviceWorker } = browserFixture(), f = fixture();
  await f.bind();
  let permit;
  window.Notification.requestPermission.mockReturnValueOnce(new Promise(resolve => { permit = resolve; }));
  action('delivery').click();
  expect(window.Notification.requestPermission).toHaveBeenCalledOnce();
  f.snapshot.accountId = 'different-account';
  permit('granted');
  await vi.waitFor(() => expect(byId('buzz-overview').hidden).toBe(true));
  expect(serviceWorker.register).not.toHaveBeenCalled();
  expect(localStorage.getItem('gaia.buzz.synthetic%20owner.grant')).toBeNull();
});

it.each([{ source: 'push' }, { id: 'p1' }])('requires a post-click authorization read despite an earlier successful poll: %o', async target => {
  vi.useFakeTimers();
  const { serviceWorker } = browserFixture();
  const f = fixture();
  await f.bind();
  localStorage.setItem('gaia.buzz.synthetic%20owner.receipts', JSON.stringify([{ id: 'p1', at: Date.now() }]));
  const poll = Promise.withResolvers();
  const clicked = Promise.withResolvers();
  f.fetch.mockClear().mockReturnValueOnce(poll.promise).mockReturnValueOnce(clicked.promise);
  await vi.advanceTimersByTimeAsync(15000);
  expect(f.fetch).toHaveBeenCalledOnce();
  serviceWorker.dispatchEvent(new MessageEvent('message', { origin: window.location.origin,
    data: { type: 'gaia-buzz-open', ...target } }));
  poll.resolve(reply(f.snapshot));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.openReports).not.toHaveBeenCalled();
  expect(f.fetch).toHaveBeenCalledTimes(2);
  expect(f.fetch.mock.calls[1][1].headers['X-Gaia-Buzz-Account']).toBe(encodeURIComponent(accountId));
  clicked.resolve(reply({ code: 'BUZZ_FORBIDDEN' }, 403));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.openReports).not.toHaveBeenCalled();
  expect(byId('buzz-inbox').hidden).toBe(true);
  expect(byId('buzz-reports').hidden).toBe(true);
});

it('queues a click during a write and opens only after a separate successful account read', async () => {
  vi.useFakeTimers();
  const { serviceWorker } = browserFixture();
  const f = fixture();
  await f.bind();
  const write = Promise.withResolvers();
  const check = Promise.withResolvers();
  f.fetch.mockClear().mockReturnValueOnce(write.promise).mockReturnValueOnce(check.promise);
  byId('buzz-monitoring-toggle').click();
  serviceWorker.dispatchEvent(new MessageEvent('message', { origin: window.location.origin,
    data: { type: 'gaia-buzz-open', source: 'push' } }));
  expect(f.fetch).toHaveBeenCalledOnce();
  const paused = { ...f.snapshot, monitoring: false };
  write.resolve(reply(paused));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.fetch.mock.calls.map(([path]) => path)).toEqual(['/api/buzz/monitoring', '/api/buzz']);
  expect(f.openReports).not.toHaveBeenCalled();
  check.resolve(reply(paused));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.openReports).toHaveBeenCalledOnce();
  expect(byId('buzz-inbox').hidden).toBe(false);
});

it('discards a queued push click when the account changes during suspension', async () => {
  const { serviceWorker } = browserFixture();
  const f = fixture();
  await f.bind();
  document.dispatchEvent(new Event('freeze'));
  serviceWorker.dispatchEvent(new MessageEvent('message', { origin: window.location.origin,
    data: { type: 'gaia-buzz-open', source: 'push' } }));
  f.ctx.state.auth.userId = f.snapshot.accountId = 'new-account';
  f.ctx.state.experimentalFeatures.identity = experimentalIdentityKey(f.ctx);
  await syncBuzz(f.ctx);
  document.dispatchEvent(new Event('resume'));
  await vi.waitFor(() => expect(byId('buzz-overview').hidden).toBe(false));
  expect(f.openReports).not.toHaveBeenCalled();
});

it.each([true, false])('resolves a cold notification click after account verification and preserves URL parameters (pending: %s)', async pending => {
  const f = fixture();
  const decision = f.ctx.state.experimentalFeatures;
  if (pending) delete f.ctx.state.experimentalFeatures;
  window.history.replaceState(null, '', '/?tab=tab-reports#buzz=p1');
  localStorage.setItem('gaia.buzz.synthetic%20owner.receipts', JSON.stringify([{ id: 'p1', at: Date.now() }]));
  await f.bind();
  expect(f.fetch.mock.calls.length > 0).toBe(!pending);
  expect(f.openReports).toHaveBeenCalledTimes(Number(!pending));
  if (pending) {
    f.ctx.state.experimentalFeatures = decision;
    await syncBuzz(f.ctx);
  }
  await vi.waitFor(() => expect(byId('buzz-inbox').hidden).toBe(false));
  expect(window.location.hash).toBe('');
  expect(window.location.search).toBe('?tab=tab-reports');
  expect(byId('buzz-detail-heading').textContent).toContain('Probe readings overdue');
  window.history.replaceState(null, '', '/');
});

it('keeps navigation guards and aborts a delayed poll on a lifetime change', async () => {
  const f = fixture();
  await f.bind();
  f.openReports.mockResolvedValueOnce(false);
  action('open', byId('buzz-overview')).click();
  await f.openReports.mock.results[0].value;
  expect(byId('buzz-inbox').hidden).toBe(true);
  const finish = vi.fn();
  f.fetch.mockImplementationOnce((_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => { finish(); reject(new Error('Request aborted')); }, { once: true });
  }));
  vi.useFakeTimers();
  f.ctx.state.experimentalFeatures.features.monitoring_incidents = false; await syncBuzz(f.ctx);
  f.ctx.state.experimentalFeatures.features.monitoring_incidents = true;
  const reading = syncBuzz(f.ctx);
  await vi.advanceTimersByTimeAsync(10001);
  await reading;
  expect(finish).toHaveBeenCalledOnce();
  expect(byId('buzz-retry').hidden).toBe(false);
});

it('renders history_delivery and camera episodes, Affected camera heading, waitingCameras and multi-domain coverage reasons', async () => {
  const deliveryEp = episode({
    id: 'd1', rule: 'delivery-rule', kind: 'history_delivery', source: 'Sensor hub',
    affected: [{ terrarium: 'fern', label: 'Canopy' }],
    events: [{ at, text: 'Expected server sensor-history delivery remained stalled.' }]
  });
  const cameraEp = episode({
    id: 'c1', rule: 'camera-rule', kind: 'camera', source: 'fern / Camera (fern)',
    affected: [{ terrarium: 'fern', label: 'Camera (fern)' }],
    events: [{ at, text: 'Expected camera frames remained missing.' }]
  });
  const recoveredCam = episode({
    id: 'c2', rule: 'camera-rule-2', kind: 'camera', source: 'fern / Camera (fern)',
    affected: [{ terrarium: 'fern', label: 'Camera (fern)' }],
    recoveredAt: at + 5000, revision: 2
  });
  const recoveredDeliv = episode({
    id: 'd2', rule: 'delivery-rule-2', kind: 'history_delivery', source: 'Sensor hub',
    affected: [{ terrarium: 'fern', label: 'Canopy' }],
    recoveredAt: at + 4000, revision: 2
  });
  const f = fixture({
    config: {
      coverage: 'partial',
      coverageReason: 'camera_timestamp_skew',
      domainReasons: { historyDelivery: 'delivery_lineage_unverified', cameras: 'camera_timestamp_skew' },
      domains: { sensors: 'available', historyDelivery: 'partial', cameras: 'partial' },
      waitingCameras: [{ terrarium: 'fern', label: 'Camera (fern)' }],
      assessedCameras: [],
      episodes: [cameraEp, deliveryEp, recoveredCam, recoveredDeliv]
    }
  });
  await f.bind();
  expect(byId('buzz-overview').hidden).toBe(false);
  expect(byId('buzz-overview-title').textContent).toBe('2 active incidents need review');
  expect(byId('buzz-overview-context').textContent).toBe('Fern House · Camera (fern)');
  expect(byId('buzz-coverage').textContent).toContain('Camera filename timestamp disagrees with storage time');
  expect(byId('buzz-coverage').textContent).toContain('Active probe lineage could not be matched');
  expect(byId('buzz-coverage').textContent).toContain('Waiting for a verified camera frame from Fern House / Camera (fern)');

  action('open', byId('buzz-overview')).click();
  await vi.waitFor(() => expect(byId('buzz-inbox').hidden).toBe(false));
  expect(byId('buzz-groups').textContent).toContain('Expected camera frames missing');
  expect(byId('buzz-groups').textContent).toContain('Server sensor-history delivery stalled');
  expect(byId('buzz-groups').textContent).toContain('Camera frames resumed');
  expect(byId('buzz-groups').textContent).toContain('Server sensor-history delivery resumed');
  expect(byId('buzz-detail').textContent).toContain('Affected camera');

  const delivBtn = [...document.querySelectorAll('#buzz-groups [data-buzz-action="episode"]')]
    .find(btn => btn.dataset.buzzValue === 'd1');
  delivBtn.click();
  expect(byId('buzz-detail-heading').textContent).toBe('Server sensor-history delivery stalled');
  expect(byId('buzz-detail').textContent).toContain('Affected probes');

  f.snapshot.episodes = [{ ...deliveryEp, grouped: true }];
  f.ctx.state.auth.userId = 'temp';
  await syncBuzz(f.ctx);
  f.ctx.state.auth.userId = accountId;
  await syncBuzz(f.ctx);
  action('open', byId('buzz-reports')).click();
  await vi.waitFor(() => expect(byId('buzz-inbox').hidden).toBe(false));
  action('episode', byId('buzz-settled')).click();
  expect(byId('buzz-detail').textContent).toContain('This server history delivery incident remains in its history.');
});
