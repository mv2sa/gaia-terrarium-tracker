import { beforeEach, describe, expect, it } from 'vitest';
import { renderEventTimelineForChart } from '../../public/app/features/trends/event-timeline.js';

function harness() {
  document.body.innerHTML = `
    <article class="trend-chart-card">
      <div class="chart-wrapper"><canvas id="chart"></canvas></div>
    </article>`;
  const canvas = document.getElementById('chart');
  const chart = {
    canvas,
    chartArea: { left: 40, right: 240 },
    data: { labels: ['08:00', '09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '17:00', '18:00'] }
  };
  return {
    state: {
      activeTrendRange: '1d',
      currentTrendWindow: {
        start_ms: Date.parse('2026-08-24T00:00:00Z'),
        end_ms: Date.parse('2026-08-25T00:00:00Z'),
        timezone: 'Etc/UTC'
      },
      trendCharts: { activity: chart }
    },
    deps: { document, escapeHtml: String, escapeAttr: String }
  };
}

describe('event timeline domain', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('aligns observation events to trimmed labels while retaining full-window sensor behavior', () => {
    const event = {
      type: 'lights', systemLabel: 'Lights', kind: 'instant', lane: 0,
      startMin: 8 * 60, starts_ms: Date.parse('2026-08-24T08:00:00Z'),
      starts_at: '2026-08-24T08:00:00Z', color: '#fff'
    };
    const ctx = harness();
    renderEventTimelineForChart(ctx, 'activity', [event], { useLabelDomain: true });
    expect(document.querySelector('.chart-event-track i').style.getPropertyValue('--event-left')).toBe('0%');

    document.querySelector('.chart-event-timeline').remove();
    renderEventTimelineForChart(ctx, 'activity', [event]);
    expect(parseFloat(document.querySelector('.chart-event-track i').style.getPropertyValue('--event-left')))
      .toBeCloseTo(33.333, 2);
  });

  it('omits events wholly outside the trimmed domain and clips overlapping spans', () => {
    const ctx = harness();
    const events = [
      { type: 'fog', systemLabel: 'Fog', kind: 'instant', lane: 0, startMin: 6 * 60, color: '#fff' },
      { type: 'mist', systemLabel: 'Mist', kind: 'span', lane: 1, startMin: 6 * 60, endMin: 7 * 60, color: '#fff' },
      { type: 'lights', systemLabel: 'Lights', kind: 'span', lane: 2, startMin: 7 * 60, endMin: 9 * 60, color: '#fff' }
    ];
    renderEventTimelineForChart(ctx, 'activity', events, { useLabelDomain: true });
    const markers = [...document.querySelectorAll('.chart-event-track i')];
    expect(markers).toHaveLength(1);
    expect(markers[0].style.getPropertyValue('--event-left')).toBe('0%');
    expect(parseFloat(markers[0].style.getPropertyValue('--event-width'))).toBeCloseTo(9.09, 1);
  });

  it('preserves repeated and skipped DST hours with an explicit evidence instant window', () => {
    const ctx = harness();
    const fallBackWindow = {
      start_ms: Date.parse('2024-11-03T08:00:00Z'),
      end_ms: Date.parse('2024-11-03T11:00:00Z'),
      timezone: 'America/Los_Angeles'
    };
    renderEventTimelineForChart(ctx, 'activity', [
      { type: 'fog', systemLabel: 'Fog', kind: 'instant', lane: 0, starts_ms: Date.parse('2024-11-03T08:30:00Z'), starts_at: '2024-11-03T08:30:00Z', color: '#fff' },
      { type: 'mist', systemLabel: 'Mist', kind: 'instant', lane: 1, starts_ms: Date.parse('2024-11-03T09:30:00Z'), starts_at: '2024-11-03T09:30:00Z', color: '#fff' }
    ], { window: fallBackWindow });
    const positions = [...document.querySelectorAll('.chart-event-track i')]
      .map(marker => parseFloat(marker.style.getPropertyValue('--event-left')));
    expect(positions[0]).toBeCloseTo(16.667, 2);
    expect(positions[1]).toBeCloseTo(50, 2);

    document.querySelector('.chart-event-timeline').remove();
    renderEventTimelineForChart(ctx, 'activity', [
      { type: 'fan', systemLabel: 'Fan', kind: 'instant', lane: 0, starts_ms: Date.parse('2024-03-10T10:30:00Z'), starts_at: '2024-03-10T10:30:00Z', color: '#fff' }
    ], { window: {
      start_ms: Date.parse('2024-03-10T09:00:00Z'),
      end_ms: Date.parse('2024-03-10T12:00:00Z'),
      timezone: 'America/Los_Angeles'
    } });
    expect(parseFloat(document.querySelector('.chart-event-track i').style.getPropertyValue('--event-left')))
      .toBeCloseTo(50, 2);
  });

  it('omits wholly out-of-window structured events and clips only real overlap', () => {
    const ctx = harness();
    const evidenceWindow = {
      start_ms: Date.parse('2026-08-24T08:00:00Z'),
      end_ms: Date.parse('2026-08-24T19:00:00Z'),
      timezone: 'Etc/UTC'
    };
    const events = [
      { type: 'fog', systemLabel: 'Fog', kind: 'instant', lane: 0, starts_ms: Date.parse('2026-08-24T06:30:00Z'), color: '#fff' },
      { type: 'mist', systemLabel: 'Mist', kind: 'span', lane: 1, starts_ms: Date.parse('2026-08-24T06:00:00Z'), ends_ms: Date.parse('2026-08-24T07:00:00Z'), color: '#fff' },
      { type: 'lights', systemLabel: 'Lights', kind: 'span', lane: 2, starts_ms: Date.parse('2026-08-24T07:00:00Z'), ends_ms: Date.parse('2026-08-24T09:00:00Z'), color: '#fff' },
      { type: 'fan', systemLabel: 'Fan', kind: 'instant', lane: 3, starts_ms: Date.parse('2026-08-24T19:00:00Z'), color: '#fff' }
    ];
    renderEventTimelineForChart(ctx, 'activity', events, { window: evidenceWindow });
    const markers = [...document.querySelectorAll('.chart-event-track i')];
    expect(markers).toHaveLength(1);
    expect(markers[0].style.getPropertyValue('--event-left')).toBe('0%');
    expect(parseFloat(markers[0].style.getPropertyValue('--event-width'))).toBeCloseTo(9.09, 1);
  });

  // Issue #787: the markers are decorative (aria-hidden track, 3px tall), so a native
  // `title` was a mouse-only affordance that no tooltip could make reachable. The
  // accessible event detail lives in the Data Report, not on the chart.
  it('renders no native title on decorative markers, in either positioning mode', () => {
    const instant = {
      type: 'lights', systemLabel: 'Lights', kind: 'instant', lane: 0, shortLabel: 'Lights on',
      startMin: 8 * 60, starts_ms: Date.parse('2026-08-24T08:00:00Z'), starts_at: '2026-08-24T08:00:00Z', color: '#fff'
    };
    const span = {
      type: 'fog', systemLabel: 'Fog', kind: 'span', lane: 1, shortLabel: 'Fog',
      startMin: 9 * 60, endMin: 10 * 60, starts_ms: Date.parse('2026-08-24T09:00:00Z'),
      ends_ms: Date.parse('2026-08-24T10:00:00Z'), starts_at: '2026-08-24T09:00:00Z',
      ends_at: '2026-08-24T10:00:00Z', color: '#fff'
    };

    const windowed = harness();
    renderEventTimelineForChart(windowed, 'activity', [instant, span], { useLabelDomain: true });
    const trimmed = [...document.querySelectorAll('.chart-event-track i')];
    expect(trimmed.length).toBeGreaterThan(0);
    expect(trimmed.every(marker => !marker.hasAttribute('title'))).toBe(true);
    expect(document.querySelector('.chart-event-track').getAttribute('aria-hidden')).toBe('true');

    document.querySelector('.chart-event-timeline').remove();
    const explicit = harness();
    renderEventTimelineForChart(explicit, 'activity', [instant, span]);
    const positioned = [...document.querySelectorAll('.chart-event-track i')];
    expect(positioned.length).toBeGreaterThan(0);
    expect(positioned.every(marker => !marker.hasAttribute('title'))).toBe(true);
  });
});
