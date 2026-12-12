import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bindFleetReview,
  invalidateFleetReview,
  refreshFleetReview,
  syncFleetReviewOverviewCue
} from '../../public/app/features/fleet-review/index.js';
import { PROBE_SAFETY_DISCLOSURE } from '../../public/app/features/fleet-review/render.js';

const reportMarkup = readFileSync('public/html/06-tab-report.html', 'utf8');

function jsonReply(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function makeSnapshot(overrides = {}) {
  return {
    contract_version: 'fleet-review-v1',
    calibration_version: 'ka04-cal-1',
    scope: 'real',
    read_only: false,
    generated_at: '2026-12-12T15:00:00Z',
    timezone: 'America/Chicago',
    window: { label: 'Rolling 24h', hours: 24 },
    buzz: { enabled: true },
    restored_mode: false,
    empty_label: 'No active review items',
    counts: {
      total_active: 3,
      tier1_active: 2,
      tier2_active: 1,
      non_buzz_active: 2
    },
    items: [
      {
        issue_key: 'buzz:ep-1',
        evidence_fingerprint: 'fp-buzz-1',
        source: 'buzz',
        tier: 1,
        severity: 'source_fault',
        terrarium: 'fern',
        terrarium_name: 'Fern House',
        probe_label: 'Canopy',
        title: 'Probe readings overdue',
        evidence_summary: 'Last reading 42 minutes ago.',
        buzz_episode_id: 'ep-1',
        buzz_revision: 4
      },
      {
        issue_key: 'ka04:fern:basking_probe_unavailable:Old Rock',
        evidence_fingerprint: 'fp-bask-1',
        source: 'ka04',
        tier: 1,
        category: 'basking_probe_unavailable',
        severity: 'source_fault',
        terrarium: 'fern',
        terrarium_name: 'Fern House',
        probe_label: 'Old Rock',
        title: 'Saved basking probe unavailable',
        evidence_summary: 'No readings from Old Rock in rolling 24h.'
      },
      {
        issue_key: 'ka04:terra:thermal_above_max',
        evidence_fingerprint: 'fp-therm-1',
        source: 'ka04',
        tier: 2,
        issue_type: 'ambient_temperature',
        severity: 'material_acute',
        terrarium_id: 'terra',
        enclosure_name: 'Terra Ridge',
        title: 'Ambient temperature above day target',
        summary: 'Peak exceedance 3.2 °C; 260 minutes, 40.0% of supported time.',
        evidence: { peak_exceedance: 3.2, out_share_pct: 40 }
      }
    ],
    reviewed_items: [
      {
        issue_key: 'ka04:terra:humidity_low',
        terrarium: 'terra',
        terrarium_name: 'Terra Ridge',
        title: 'Humidity below target',
        reviewed_by: 'Keeper Ada',
        reviewed_at: '2026-12-12T12:00:00Z'
      }
    ],
    enclosures: [
      {
        terrarium_id: 'moss',
        enclosure_name: 'Moss Box',
        checks: {
          temperature_day: { status: 'insufficient_coverage' },
          photoperiod: { status: 'schedule_unavailable' },
          overview_probe: { status: 'selected_probe_is_basking' }
        }
      }
    ],
    disclosures: {
      probe_safety: PROBE_SAFETY_DISCLOSURE,
      retrospective_schedule: 'Lighting schedules provide retrospective context only.'
    },
    ...overrides
  };
}

let cleanups = [];
afterEach(() => {
  cleanups.forEach(fn => fn());
  cleanups = [];
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function setupFixture({ demo = false, role = 'owner', userId = 'keeper 1', ports = {} } = {}) {
  document.body.innerHTML = reportMarkup;
  const fetchMock = vi.fn();
  const openReports = vi.fn(async () => true);
  const openEnclosureReport = vi.fn(async () => true);
  const openEnclosureSettings = vi.fn(async () => true);
  const onBuzzReviewed = vi.fn();

  const ctx = {
    state: {
      demoModeActive: demo,
      auth: { enabled: true, authenticated: true, role, userId },
      terrariumsRegistry: [
        { id: 'fern', name: 'Fern House' },
        { id: 'terra', name: 'Terra Ridge' },
        { id: 'moss', name: 'Moss Box' }
      ]
    },
    deps: { document, window, fetch: fetchMock },
    actions: { openReports }
  };

  const lifecycle = new AbortController();
  cleanups.push(() => lifecycle.abort());

  bindFleetReview(ctx, {
    openReports,
    openEnclosureReport,
    openEnclosureSettings,
    onBuzzReviewed,
    ...ports
  }, { signal: lifecycle.signal });

  return { ctx, fetchMock, openReports, openEnclosureReport, openEnclosureSettings, onBuzzReviewed, lifecycle };
}

describe('Fleet Review Queue and Overview inline cue', () => {
  it('renders Tier 1 and Tier 2 groups, reviewed disclosure, coverage disclosures, and zero em dashes', async () => {
    const { ctx, fetchMock, openEnclosureSettings, openEnclosureReport } = setupFixture();
    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot()));

    await refreshFleetReview(ctx);

    const queue = document.getElementById('fleet-review-queue');
    expect(queue.textContent).toContain('Source & probe checks');
    expect(queue.textContent).toContain('Climate & basking deviations');
    expect(queue.textContent).toContain('Saved basking probe unavailable');
    expect(queue.textContent).toContain('Ambient temperature above day target');
    expect(queue.textContent).toContain('Peak exceedance 3.2 °C; 260 minutes, 40.0% of supported time.');
    expect(queue.textContent).toContain('Buzz');
    expect(queue.textContent).not.toContain('\u2014');

    expect(document.getElementById('fleet-review-reviewed-disclosure').hidden).toBe(false);
    expect(document.getElementById('fleet-review-reviewed-count').textContent).toBe('(1)');
    expect(document.getElementById('fleet-review-reviewed-list').textContent).toContain('Keeper Ada');

    const coverage = document.getElementById('fleet-review-coverage-body').textContent;
    expect(coverage).toContain(PROBE_SAFETY_DISCLOSURE);
    expect(coverage).toContain('Insufficient telemetry coverage in rolling 24h window');
    expect(coverage).toContain('Lighting schedule unavailable');

    queue.querySelector('[data-fleet-review-action="open-settings"]').click();
    expect(openEnclosureSettings).toHaveBeenCalledWith('fern');

    queue.querySelector('[data-fleet-review-action="open-report"][data-terrarium="terra"]').click();
    expect(openEnclosureReport).toHaveBeenCalledWith('terra');
  });

  it('routes basking_probe_ambiguous items to Open Settings', async () => {
    const { ctx, fetchMock, openEnclosureSettings } = setupFixture();
    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot({
      counts: { total_active: 1, tier1_active: 1, tier2_active: 0, non_buzz_active: 1 },
      items: [
        {
          issue_key: 'ka04:fern:basking_probe_ambiguous:Canopy',
          evidence_fingerprint: 'fp-ambig-1',
          source: 'ka04',
          tier: 1,
          issue_type: 'basking_probe_ambiguous',
          severity: 'source_fault',
          terrarium_id: 'fern',
          enclosure_name: 'Fern House',
          probe_label: 'Canopy',
          title: 'Basking probe ambiguous',
          summary: 'Configured basking probe Canopy matches multiple descriptors.'
        }
      ],
      reviewed_items: []
    })));

    await refreshFleetReview(ctx);

    const openSettingsBtn = document.querySelector('[data-fleet-review-action="open-settings"]');
    expect(openSettingsBtn).not.toBeNull();
    expect(openSettingsBtn.textContent).toBe('Open Settings');
    openSettingsBtn.click();
    expect(openEnclosureSettings).toHaveBeenCalledWith('fern');
  });

  it('renders exact "No active review items" empty state when queue is empty', async () => {
    const { ctx, fetchMock } = setupFixture();
    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot({
      counts: { total_active: 0, tier1_active: 0, tier2_active: 0, non_buzz_active: 0 },
      items: [],
      reviewed_items: []
    })));

    await refreshFleetReview(ctx);

    expect(document.getElementById('fleet-review-active').textContent).toContain('No active review items');
    expect(document.getElementById('fleet-review-reviewed-disclosure').hidden).toBe(true);
    expect(document.getElementById('fleet-review-overview-cue').hidden).toBe(true);
  });

  it('posts KA-04 review and handles 409 conflict by refreshing with inline notice', async () => {
    const { ctx, fetchMock } = setupFixture();
    const initial = makeSnapshot();
    const afterSuccess = makeSnapshot({
      counts: { total_active: 2, tier1_active: 2, tier2_active: 0, non_buzz_active: 1 },
      items: initial.items.slice(0, 2)
    });

    fetchMock
      .mockResolvedValueOnce(jsonReply(initial))
      .mockResolvedValueOnce(jsonReply({ ok: true, reviewed: true, snapshot: afterSuccess }))
      .mockResolvedValueOnce(jsonReply({ code: 'FLEET_REVIEW_CONFLICT' }, 409))
      .mockResolvedValueOnce(jsonReply(afterSuccess));

    await refreshFleetReview(ctx);

    // Mark Tier 2 KA-04 item reviewed
    const thermalBtn = document.querySelector('[data-issue-key="ka04:terra:thermal_above_max"]');
    thermalBtn.click();

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/fleet-review/review', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          issue_key: 'ka04:terra:thermal_above_max',
          evidence_fingerprint: 'fp-therm-1'
        })
      }));
    });
    await vi.waitFor(() => expect(document.querySelector('[data-issue-key="ka04:terra:thermal_above_max"]')).toBeNull());

    // Trigger 409 conflict on remaining KA-04 item
    const baskingBtn = document.querySelector('[data-issue-key="ka04:fern:basking_probe_unavailable:Old Rock"]');
    baskingBtn.click();

    await vi.waitFor(() => {
      expect(document.getElementById('fleet-review-feedback').textContent).toBe('Evidence changed since load. Queue refreshed.');
    });
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/fleet-review')).toHaveLength(2);
  });

  it('posts Buzz review with X-Gaia-Buzz-Account and opens #buzz-inbox on Mute repeats', async () => {
    const { ctx, fetchMock, onBuzzReviewed } = setupFixture({ userId: 'owner ada' });
    const initial = makeSnapshot();
    fetchMock
      .mockResolvedValueOnce(jsonReply(initial))
      .mockResolvedValueOnce(jsonReply({ ok: true }))
      .mockResolvedValueOnce(jsonReply(makeSnapshot({
        counts: { total_active: 2, tier1_active: 1, tier2_active: 1, non_buzz_active: 2 },
        items: initial.items.slice(1)
      })));

    await refreshFleetReview(ctx);

    // Wire Buzz open button so Mute repeats exercises real DOM jump
    const buzzOpenBtn = document.querySelector('#buzz-reports [data-buzz-action="open"]');
    const buzzOpenSpy = vi.fn(() => {
      document.getElementById('buzz-inbox').hidden = false;
    });
    buzzOpenBtn.addEventListener('click', buzzOpenSpy);

    document.querySelector('[data-fleet-review-action="mute-buzz"]').click();
    await vi.waitFor(() => expect(buzzOpenSpy).toHaveBeenCalledOnce());
    expect(document.getElementById('buzz-inbox').hidden).toBe(false);

    // Mark Buzz item reviewed
    document.querySelector('[data-fleet-review-action="review-buzz"]').click();
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/buzz/review', expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'X-Gaia-Buzz-Account': 'owner%20ada' }),
        body: JSON.stringify({ id: 'ep-1', revision: 4 })
      }));
    });
    await vi.waitFor(() => expect(onBuzzReviewed).toHaveBeenCalledOnce());
  });

  it('disables Mark reviewed and shows Demo badge in Demo read-only mode', async () => {
    const { ctx, fetchMock } = setupFixture({ demo: true });
    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot({ scope: 'demo', read_only: true })));

    await refreshFleetReview(ctx);

    expect(document.getElementById('fleet-review-badges').textContent).toContain('Demo · Read-only');
    const reviewButtons = [...document.querySelectorAll('[data-fleet-review-action^="review-"]')];
    expect(reviewButtons.length).toBeGreaterThan(0);
    expect(reviewButtons.every(btn => btn.disabled)).toBe(true);
  });

  it('deduplicates #fleet-review-overview-cue against #buzz-overview visibility and navigates on click', async () => {
    const { ctx, fetchMock, openReports } = setupFixture();
    const snap = makeSnapshot({
      counts: { total_active: 3, tier1_active: 2, tier2_active: 1, non_buzz_active: 1 },
      items: [
        makeSnapshot().items[0], // buzz
        makeSnapshot().items[2]  // tier 2 ka04
      ]
    });
    fetchMock.mockResolvedValueOnce(jsonReply(snap));

    const buzzOverview = document.getElementById('buzz-overview');
    const cue = document.getElementById('fleet-review-overview-cue');
    buzzOverview.hidden = true;

    await syncFleetReviewOverviewCue(ctx, { refresh: true });
    expect(cue.hidden).toBe(false);
    expect(cue.textContent).toContain('3 review items');

    // Showing #buzz-overview switches cue to non_buzz_active only via MutationObserver
    buzzOverview.hidden = false;
    await vi.waitFor(() => expect(cue.textContent).toContain('1 climate review item'));

    // Clicking cue opens Reports and focuses #fleet-review-queue-heading
    cue.click();
    await vi.waitFor(() => expect(openReports).toHaveBeenCalledOnce());
    expect(document.activeElement).toBe(document.getElementById('fleet-review-queue-heading'));

    // When non_buzz_active is 0 and #buzz-overview is visible, cue hides
    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot({
      counts: { total_active: 1, tier1_active: 1, tier2_active: 0, non_buzz_active: 0 },
      items: [makeSnapshot().items[0]]
    })));
    await refreshFleetReview(ctx);
    expect(cue.hidden).toBe(true);

    // Hiding #buzz-overview restores total_active cue
    buzzOverview.hidden = true;
    await vi.waitFor(() => {
      expect(cue.hidden).toBe(false);
      expect(cue.textContent).toContain('1 review item');
    });
  });

  it('clears all queue DOM on invalidateFleetReview and ignores stale in-flight GET across invalidation and workspace switch', async () => {
    const { ctx, fetchMock } = setupFixture();
    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot()));
    await refreshFleetReview(ctx);

    expect(document.getElementById('fleet-review-reviewed-list').textContent).toContain('Keeper Ada');
    expect(document.getElementById('fleet-review-coverage-body').textContent).toContain(PROBE_SAFETY_DISCLOSURE);

    let resolveStaleGet;
    let capturedSignal;
    fetchMock.mockImplementationOnce((_url, options) => {
      capturedSignal = options?.signal;
      return new Promise(resolve => { resolveStaleGet = resolve; });
    });

    const pendingGet = refreshFleetReview(ctx);
    invalidateFleetReview(ctx);

    expect(capturedSignal?.aborted).toBe(true);
    expect(document.getElementById('fleet-review-active').innerHTML).toBe('');
    expect(document.getElementById('fleet-review-reviewed-list').innerHTML).toBe('');
    expect(document.getElementById('fleet-review-coverage-body').innerHTML).toBe('');
    expect(document.getElementById('fleet-review-reviewed-disclosure').hidden).toBe(true);
    expect(document.getElementById('fleet-review-coverage-disclosure').hidden).toBe(true);
    expect(document.getElementById('fleet-review-overview-cue').hidden).toBe(true);

    resolveStaleGet(jsonReply(makeSnapshot()));
    await pendingGet;
    expect(document.getElementById('fleet-review-active').innerHTML).toBe('');
    expect(document.getElementById('fleet-review-reviewed-list').innerHTML).toBe('');
    expect(document.getElementById('fleet-review-coverage-body').innerHTML).toBe('');

    // Workspace switch without explicit invalidation also blocks stale GET resolution & error
    let rejectSwitchedGet;
    fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSwitchedGet = reject; }));
    const switchedGet = refreshFleetReview(ctx);
    ctx.state.demoModeActive = true;
    rejectSwitchedGet(new Error('network error from old workspace'));
    await switchedGet;

    expect(document.getElementById('fleet-review-error').hidden).toBe(true);
    expect(document.getElementById('fleet-review-error').textContent).toBe('');
  });

  it('ignores stale in-flight reviewKa04Item resolve and reject across invalidation and auth switch', async () => {
    const { ctx, fetchMock } = setupFixture();
    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot()));
    await refreshFleetReview(ctx);

    let resolvePost;
    let postSignal;
    fetchMock.mockImplementationOnce((_url, options) => {
      postSignal = options?.signal;
      return new Promise(resolve => { resolvePost = resolve; });
    });

    document.querySelector('[data-issue-key="ka04:terra:thermal_above_max"]').click();
    invalidateFleetReview(ctx);

    expect(postSignal?.aborted).toBe(true);
    resolvePost(jsonReply({ ok: true, snapshot: makeSnapshot() }));
    await Promise.resolve();
    await Promise.resolve();

    expect(document.getElementById('fleet-review-active').innerHTML).toBe('');
    expect(document.getElementById('fleet-review-feedback').hidden).toBe(true);

    // Reload and reject POST after auth user switch
    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot()));
    await refreshFleetReview(ctx);

    let rejectPost;
    fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPost = reject; }));
    document.querySelector('[data-issue-key="ka04:terra:thermal_above_max"]').click();
    ctx.state.auth.userId = 'keeper 2';
    rejectPost(new Error('old user failure'));
    await Promise.resolve();
    await Promise.resolve();

    expect(document.getElementById('fleet-review-feedback').hidden).toBe(true);
    expect(document.getElementById('fleet-review-feedback').textContent).toBe('');
  });

  it('ignores stale in-flight reviewBuzzItem resolve and reject across invalidation and demo switch', async () => {
    const { ctx, fetchMock, onBuzzReviewed } = setupFixture();
    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot()));
    await refreshFleetReview(ctx);

    let resolveBuzzPost;
    let buzzSignal;
    fetchMock.mockImplementationOnce((_url, options) => {
      buzzSignal = options?.signal;
      return new Promise(resolve => { resolveBuzzPost = resolve; });
    });

    document.querySelector('[data-fleet-review-action="review-buzz"]').click();
    invalidateFleetReview(ctx);

    expect(buzzSignal?.aborted).toBe(true);
    resolveBuzzPost(jsonReply({ ok: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(onBuzzReviewed).not.toHaveBeenCalled();
    expect(document.getElementById('fleet-review-feedback').hidden).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Reload and reject Buzz POST after switching to Demo workspace
    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot()));
    await refreshFleetReview(ctx);

    let rejectBuzzPost;
    fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectBuzzPost = reject; }));
    document.querySelector('[data-fleet-review-action="review-buzz"]').click();
    ctx.state.demoModeActive = true;
    rejectBuzzPost(new Error('old workspace buzz error'));
    await Promise.resolve();
    await Promise.resolve();

    expect(document.getElementById('fleet-review-feedback').hidden).toBe(true);
    expect(document.getElementById('fleet-review-feedback').textContent).toBe('');
  });

  it('shows "Mute repeats" on Buzz items for Owner and "View incident" for Keeper', async () => {
    const ownerFixture = setupFixture({ role: 'owner' });
    ownerFixture.fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot()));
    await refreshFleetReview(ownerFixture.ctx);

    const ownerBtn = document.querySelector('[data-fleet-review-action="mute-buzz"]');
    expect(ownerBtn.textContent).toBe('Mute repeats');
    expect(ownerBtn.getAttribute('aria-label')).toContain('Mute repeats:');

    ownerFixture.lifecycle.abort();
    document.body.innerHTML = '';

    const keeperFixture = setupFixture({ role: 'keeper' });
    keeperFixture.fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot()));
    await refreshFleetReview(keeperFixture.ctx);

    const keeperBtn = document.querySelector('[data-fleet-review-action="mute-buzz"]');
    expect(keeperBtn.textContent).toBe('View incident');
    expect(keeperBtn.getAttribute('aria-label')).toContain('View incident:');

    const buzzOpenBtn = document.querySelector('#buzz-reports [data-buzz-action="open"]');
    const buzzOpenSpy = vi.fn(() => {
      document.getElementById('buzz-inbox').hidden = false;
    });
    buzzOpenBtn.addEventListener('click', buzzOpenSpy);
    keeperBtn.click();
    await vi.waitFor(() => expect(buzzOpenSpy).toHaveBeenCalledOnce());
  });

  it('renders full coverage disclosures, basking_probes status, muted Buzz note, and degraded notices', async () => {
    const { ctx, fetchMock } = setupFixture();
    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot({
      degraded: true,
      degraded_reasons: ['deadline_exceeded', 'review_state_unavailable'],
      buzz: { enabled: true, muted_active_count: 2 },
      enclosures: [
        {
          terrarium_id: 'moss',
          enclosure_name: 'Moss Box',
          sensor_status: 'unavailable',
          checks: {
            ambient: { status: 'unavailable', reason: 'no_ambient_probes' },
            selected: { status: 'unavailable', reason: 'missing_probe' },
            metadata: { status: 'unavailable', reason: 'metadata_unavailable' },
            label: { status: 'unavailable', reason: 'ambiguous_probe' },
            future: { status: 'unavailable', reason: 'future_unmapped_reason' },
            basking_probes: [
              { label: 'Bask Good', status: 'available' },
              { label: 'Bask Missing', status: 'unavailable', reason: 'basking_probe_unavailable' },
              { label: 'Bask Dup', status: 'unavailable', reason: 'basking_probe_ambiguous' },
              { label: 'Bask Other', status: 'unavailable', reason: 'unknown_basking_reason' }
            ]
          }
        }
      ]
    })));

    await refreshFleetReview(ctx);

    expect(document.getElementById('fleet-review-badges').textContent).toContain('Partial');
    const coverage = document.getElementById('fleet-review-coverage-body').textContent;
    expect(coverage).toContain('Some enclosures timed out before the fleet deadline');
    expect(coverage).toContain('Review state storage unavailable; queue shown read-only');
    expect(coverage).toContain('Sensor data unavailable');
    expect(coverage).toContain('No non-basking ambient probes available');
    expect(coverage).toContain('Selected sensor probe not found');
    expect(coverage).toContain('Sensor metadata unavailable');
    expect(coverage).toContain('Multiple probes share this recorded label');
    expect(coverage).toContain('Unavailable');
    expect(coverage).toContain('Bask Missing: Saved basking probe not found');
    expect(coverage).toContain('Bask Dup: Multiple probes share this saved basking label');
    expect(coverage).toContain('Bask Other: Unavailable');
    expect(coverage).not.toContain('Bask Good');
    expect(coverage).toContain('2 active monitoring incidents muted in Buzz.');
    expect(coverage).not.toContain('\u2014');

    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot({
      buzz: { enabled: true, muted_active_count: 1 }
    })));
    await refreshFleetReview(ctx);
    expect(document.getElementById('fleet-review-coverage-body').textContent).toContain(
      '1 active monitoring incident muted in Buzz.'
    );
  });

  it('syncs Overview cue on #buzz-overview transitions, polls on bounded 60s cadence, and cleans up on abort', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, fetchMock, lifecycle } = setupFixture();
      fetchMock.mockImplementation(async () => jsonReply(makeSnapshot()));

      const buzzOverview = document.getElementById('buzz-overview');
      const overviewTab = document.getElementById('tab-overview');
      buzzOverview.hidden = true;

      await syncFleetReviewOverviewCue(ctx, { refresh: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Transition #buzz-overview -> throttled refresh fires after 5s gap
      buzzOverview.hidden = false;
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5000);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Bounded 60s Overview cadence refreshes while active and visible
      await vi.advanceTimersByTimeAsync(60000);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // Hidden document pauses Overview cadence
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(60000);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // Restoring visibility resumes cadence; switching away from Overview stops it
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      overviewTab.classList.remove('active');
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(60000);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // Re-activating Overview starts cadence; abort cleans up completely
      overviewTab.classList.add('active');
      await syncFleetReviewOverviewCue(ctx);
      lifecycle.abort();
      await vi.advanceTimersByTimeAsync(120000);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      vi.useRealTimers();
    }
  });

  it('aborts in-flight GET and advances serial on review POST and snapshot commit so a late GET never overwrites', async () => {
    const { ctx, fetchMock } = setupFixture();
    const initial = makeSnapshot();
    const afterKa04 = makeSnapshot({
      counts: { total_active: 2, tier1_active: 2, tier2_active: 0, non_buzz_active: 1 },
      items: initial.items.slice(0, 2)
    });
    const afterSecondKa04 = makeSnapshot({
      counts: { total_active: 1, tier1_active: 1, tier2_active: 0, non_buzz_active: 0 },
      items: [initial.items[0]]
    });
    const afterBuzz = makeSnapshot({
      counts: { total_active: 0, tier1_active: 0, tier2_active: 0, non_buzz_active: 0 },
      items: []
    });

    fetchMock.mockResolvedValueOnce(jsonReply(initial));
    await refreshFleetReview(ctx);

    // 1. In-flight GET aborted and superseded by KA-04 review POST
    let resolveStaleGet;
    let staleGetSignal;
    fetchMock.mockImplementationOnce((_url, options) => {
      staleGetSignal = options?.signal;
      return new Promise(resolve => { resolveStaleGet = resolve; });
    });
    const pendingGet = refreshFleetReview(ctx);

    fetchMock.mockResolvedValueOnce(jsonReply({ ok: true, reviewed: true, snapshot: afterKa04 }));
    document.querySelector('[data-issue-key="ka04:terra:thermal_above_max"]').click();
    expect(staleGetSignal?.aborted).toBe(true);

    await vi.waitFor(() => expect(document.querySelector('[data-issue-key="ka04:terra:thermal_above_max"]')).toBeNull());
    resolveStaleGet(jsonReply(initial));
    await pendingGet;
    expect(document.querySelector('[data-issue-key="ka04:terra:thermal_above_max"]')).toBeNull();

    // 2. GET started mid-POST is aborted and superseded when KA-04 commits data.snapshot
    let resolveMidPost;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveMidPost = resolve; }));
    document.querySelector('[data-issue-key="ka04:fern:basking_probe_unavailable:Old Rock"]').click();

    let resolveMidGet;
    let midGetSignal;
    fetchMock.mockImplementationOnce((_url, options) => {
      midGetSignal = options?.signal;
      return new Promise(resolve => { resolveMidGet = resolve; });
    });
    const midGet = refreshFleetReview(ctx);

    resolveMidPost(jsonReply({ ok: true, reviewed: true, snapshot: afterSecondKa04 }));
    await vi.waitFor(() => expect(document.querySelector('[data-issue-key="ka04:fern:basking_probe_unavailable:Old Rock"]')).toBeNull());
    expect(midGetSignal?.aborted).toBe(true);

    resolveMidGet(jsonReply(initial));
    await midGet;
    expect(document.querySelector('[data-issue-key="ka04:fern:basking_probe_unavailable:Old Rock"]')).toBeNull();

    // 3. In-flight GET aborted and superseded when Buzz review POST starts
    let resolveBuzzStaleGet;
    let buzzStaleSignal;
    fetchMock.mockImplementationOnce((_url, options) => {
      buzzStaleSignal = options?.signal;
      return new Promise(resolve => { resolveBuzzStaleGet = resolve; });
    });
    const buzzPendingGet = refreshFleetReview(ctx);

    fetchMock
      .mockResolvedValueOnce(jsonReply({ ok: true }))
      .mockResolvedValueOnce(jsonReply(afterBuzz));
    document.querySelector('[data-fleet-review-action="review-buzz"]').click();
    expect(buzzStaleSignal?.aborted).toBe(true);

    await vi.waitFor(() => expect(document.getElementById('fleet-review-active').textContent).toContain('No active review items'));
    resolveBuzzStaleGet(jsonReply(initial));
    await buzzPendingGet;
    expect(document.getElementById('fleet-review-active').textContent).toContain('No active review items');
  });

  it('resets loading and busy on workspace identity mismatch without invalidateFleetReview so controls never wedge', async () => {
    const { ctx, fetchMock } = setupFixture();
    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot()));
    await refreshFleetReview(ctx);

    const refreshBtn = document.getElementById('btn-fleet-review-refresh');

    // GET workspace mismatch resets loading
    let resolveGet;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveGet = resolve; }));
    const pendingGet = refreshFleetReview(ctx);
    expect(refreshBtn.disabled).toBe(true);
    ctx.state.auth.userId = 'keeper 2';
    resolveGet(jsonReply(makeSnapshot()));
    await pendingGet;
    expect(refreshBtn.disabled).toBe(false);
    expect(document.getElementById('fleet-review-error').hidden).toBe(true);

    // KA-04 POST workspace mismatch resets busy
    let resolveKa04Post;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveKa04Post = resolve; }));
    document.querySelector('[data-issue-key="ka04:terra:thermal_above_max"]').click();
    expect(refreshBtn.disabled).toBe(true);
    expect(document.querySelector('[data-issue-key="ka04:terra:thermal_above_max"]').disabled).toBe(true);

    ctx.state.auth.userId = 'keeper 3';
    resolveKa04Post(jsonReply({ ok: true, snapshot: makeSnapshot() }));
    await vi.waitFor(() => expect(refreshBtn.disabled).toBe(false));
    expect(document.querySelector('[data-issue-key="ka04:terra:thermal_above_max"]').disabled).toBe(false);
    expect(document.getElementById('fleet-review-feedback').hidden).toBe(true);

    // Buzz POST workspace mismatch into Demo resets busy while Demo keeps review buttons read-only
    let resolveBuzzPost;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveBuzzPost = resolve; }));
    document.querySelector('[data-fleet-review-action="review-buzz"]').click();
    expect(refreshBtn.disabled).toBe(true);
    expect(document.querySelector('[data-fleet-review-action="mute-buzz"]').disabled).toBe(true);

    ctx.state.demoModeActive = true;
    resolveBuzzPost(jsonReply({ ok: true }));
    await vi.waitFor(() => expect(refreshBtn.disabled).toBe(false));
    expect(document.querySelector('[data-fleet-review-action="mute-buzz"]').disabled).toBe(false);
    expect(document.getElementById('fleet-review-feedback').hidden).toBe(true);
  });

  it('renders history_unavailable, invalid_overview_sensor, basking_config_unavailable, scope_changed, and basking schedule_unavailable overheating note', async () => {
    const { ctx, fetchMock } = setupFixture();
    fetchMock.mockResolvedValueOnce(jsonReply(makeSnapshot({
      degraded: true,
      degraded_reasons: ['scope_changed'],
      enclosures: [
        {
          terrarium_id: 'moss',
          enclosure_name: 'Moss Box',
          checks: {
            history: { status: 'unavailable', reason: 'history_unavailable' },
            overview_probe: { status: 'unavailable', reason: 'invalid_overview_sensor' },
            basking_config: { status: 'unavailable', reason: 'basking_config_unavailable' },
            photoperiod: { status: 'unavailable', reason: 'schedule_unavailable' },
            basking: { status: 'unavailable', reason: 'schedule_unavailable' }
          }
        }
      ]
    })));

    await refreshFleetReview(ctx);

    const coverage = document.getElementById('fleet-review-coverage-body');
    const text = coverage.textContent;
    expect(text).toContain('Enclosure registry changed during scan');
    expect(text).toContain('Sensor history unavailable');
    expect(text).toContain('Overview sensor setting is invalid');
    expect(text).toContain('Basking probe configuration could not be verified');
    expect(text).toContain('Lighting schedule unavailable (basking above-max overheating checks still active)');
    expect(text).not.toContain('\u2014');

    const parts = coverage.querySelector('.fleet-review-coverage-row .evidence-meta').textContent.split(' · ');
    expect(parts).toContain('Lighting schedule unavailable');
    expect(parts).toContain('Lighting schedule unavailable (basking above-max overheating checks still active)');
  });
});
