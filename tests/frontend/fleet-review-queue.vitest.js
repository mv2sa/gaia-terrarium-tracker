import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bindFleetReview,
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

  return { ctx, fetchMock, openReports, openEnclosureReport, openEnclosureSettings, onBuzzReviewed };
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
});
