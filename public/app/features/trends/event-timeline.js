/* v8 ignore start -- Chart event timeline DOM extracted from public/app.js; covered by smoke/visual and app integration tests. */
import { scheduleVisibleMinuteDomain } from '../environmental-event-overlays.js';
import { syncTimelineGeometry } from './chart-lifecycle.js';

function dep(ctx, name, fallback = undefined) {
  return ctx?.deps?.[name] ?? fallback;
}

function doc(ctx) {
  return dep(ctx, 'document', typeof document !== 'undefined' ? document : null);
}

function renderEventTimelineForChart(ctx, chartKey, events = [], { useLabelDomain = false, window: explicitWindow = null, chart: explicitChart = null, slot: explicitSlot = null } = {}) {
  const chart = explicitChart || ctx.state?.trendCharts?.[chartKey];
  const card = chart?.canvas?.closest('.trend-chart-card') || doc(ctx)?.querySelector(`.trend-chart-card[data-chart-key="${chartKey}"]`);
  if (!card) return;
  const slot = explicitSlot || card.querySelector('[data-chart-slot="timeline"]') || card.querySelector('.chart-timeline-slot');
  if (slot) slot.innerHTML = '';
  else card.querySelector('.chart-event-timeline')?.remove();

  if (ctx.state?.activeTrendRange !== '1d' || !events || !events.length) return;
  if (!chart) return;
  const window = explicitWindow || (useLabelDomain ? null : (ctx.state.currentTrendWindow || events[0]?.window || null));
  const hasWindow = window && Number.isFinite(window.start_ms || Date.parse(window.start_at)) && Number.isFinite(window.end_ms || Date.parse(window.end_at));
  const windowStartMs = hasWindow ? (window.start_ms ?? Date.parse(window.start_at)) : 0;
  const windowEndMs = hasWindow ? (window.end_ms ?? Date.parse(window.end_at)) : 0;
  const windowDurationMs = hasWindow ? (windowEndMs - windowStartMs) : 0;

  const domain = !hasWindow ? scheduleVisibleMinuteDomain(chart.data.labels || []) : null;
  if (!hasWindow && (!domain || domain.end <= domain.start)) return;
  if (hasWindow && windowDurationMs <= 0) return;

  const chartArea = chart.chartArea || {};
  const plotLeft = Number.isFinite(chartArea.left) ? Math.round(chartArea.left) : 0;
  const plotWidth = Number.isFinite(chartArea.right) && Number.isFinite(chartArea.left) && chartArea.right > chartArea.left
    ? Math.round(chartArea.right - chartArea.left)
    : 360;
  const groups = new Map();
  [...events]
    .sort((a, b) => (a.lane ?? 0) - (b.lane ?? 0) || (a.starts_ms ?? a.startMin) - (b.starts_ms ?? b.startMin))
    .forEach(event => {
      const key = `${event.lane ?? 0}:${event.type || event.systemLabel || 'event'}`;
      if (!groups.has(key)) {
        groups.set(key, {
          label: event.systemLabel || event.type || 'Event',
          lane: event.lane ?? 0,
          color: event.color,
          events: []
        });
      }
      groups.get(key).events.push(event);
    });
  const escapeHtml = dep(ctx, 'escapeHtml', String);
  const escapeAttr = dep(ctx, 'escapeAttr', String);

  const rows = [...groups.values()].map(group => {
    const segments = group.events.map(event => {
      let left = 0;
      let rawWidth = 0;

      if (hasWindow && event.starts_ms !== null && event.starts_ms !== undefined) {
        const evStartMs = event.starts_ms;
        const evEndMs = event.kind === 'span' && event.ends_ms !== null ? event.ends_ms : evStartMs;
        if (event.kind === 'span' && (evEndMs <= windowStartMs || evStartMs >= windowEndMs)) return '';
        if (event.kind !== 'span' && (evStartMs < windowStartMs || evStartMs >= windowEndMs)) return '';
        const clipStart = Math.max(evStartMs, windowStartMs);
        const clipEnd = Math.min(Math.max(evEndMs, clipStart + 1), windowEndMs);
        left = ((clipStart - windowStartMs) / windowDurationMs) * 100;
        rawWidth = ((clipEnd - clipStart) / windowDurationMs) * 100;
      } else if (domain) {
        const rawEnd = event.kind === 'span' && event.endMin !== null ? event.endMin : event.startMin;
        if (event.kind === 'span' && (rawEnd <= domain.start || event.startMin >= domain.end)) return '';
        if (event.kind !== 'span' && (event.startMin < domain.start || event.startMin >= domain.end)) return '';
        const start = Math.max(event.startMin, domain.start);
        const end = Math.min(Math.max(rawEnd, start + 1), domain.end);
        left = ((start - domain.start) / (domain.end - domain.start)) * 100;
        rawWidth = ((end - start) / (domain.end - domain.start)) * 100;
      } else {
        return '';
      }

      const shortContextEvent = rawWidth < 1.6;
      const width = Math.max(shortContextEvent ? 1.6 : 0.35, rawWidth);
      return `<i class="${shortContextEvent ? 'short-context-event' : ''}" style="--event-left:${left}%;--event-width:${width}%;--event-color:${escapeAttr(event.color || group.color || 'rgba(255,255,255,0.35)')}"></i>`;
    }).filter(Boolean).join('');
    if (!segments) return '';
    return `
      <div class="chart-event-row">
        <div class="chart-event-track" aria-hidden="true">
          ${segments}
        </div>
        <div class="chart-event-label">
          <strong>${escapeHtml(group.label)}</strong>
          <span>${group.events.length} event${group.events.length === 1 ? '' : 's'}</span>
        </div>
      </div>
    `;
  }).filter(Boolean).join('');
  if (!rows) return;
  const wrapper = doc(ctx).createElement('div');
  wrapper.className = 'chart-event-timeline';
  wrapper.style.setProperty('--plot-left', `${plotLeft}px`);
  wrapper.style.setProperty('--plot-width', `${plotWidth}px`);
  wrapper.setAttribute('aria-label', 'Environmental timing events in this 24 hour chart');
  wrapper.innerHTML = `
    ${rows}
  `;
  if (slot) {
    slot.appendChild(wrapper);
  } else {
    const chartWrapper = card.querySelector('.chart-wrapper');
    if (chartWrapper) chartWrapper.insertAdjacentElement('afterend', wrapper);
    else card.appendChild(wrapper);
  }
  syncTimelineGeometry(chart);
}

export { renderEventTimelineForChart };
