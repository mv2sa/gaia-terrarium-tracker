/* v8 ignore start -- Canvas drawing plugin extracted from public/app.js; covered by smoke/visual and app integration tests. */
import {
  scheduleVisibleMinuteDomain,
  scheduleXForMinute,
  scheduleXForInstant
} from '../environmental-event-overlays.js';

const telemetryOverlayPlugin = {
  id: 'telemetryOverlays',
  beforeDatasetsDraw(chart, args, opts = {}) {
    const { ctx, chartArea, scales } = chart;
    if (!chartArea || !scales) return;
    const bands = Array.isArray(opts.targetBands) ? opts.targetBands : [];
    bands.forEach(band => {
      const yScale = scales[band.axisId || 'y'];
      if (!yScale) return;
      const drawOutOfRangeMarker = (above, xLeft = chartArea.left, xRight = chartArea.right) => {
        if (!band.label) return;
        const y = above ? chartArea.top + 8 : chartArea.bottom - 8;
        ctx.save();
        ctx.strokeStyle = band.borderColor || band.labelColor || band.fill || 'rgba(255,255,255,0.34)';
        ctx.fillStyle = band.labelColor || ctx.strokeStyle;
        ctx.lineWidth = 1;
        if (Array.isArray(band.borderDash)) ctx.setLineDash(band.borderDash);
        ctx.beginPath();
        ctx.moveTo(xLeft, y);
        ctx.lineTo(xRight, y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.font = '10px sans-serif';
        ctx.textBaseline = above ? 'top' : 'bottom';
        ctx.fillText(`${band.label} ${above ? 'above' : 'below'} chart scale`, xLeft + 6, above ? y + 3 : y - 3);
        ctx.restore();
      };
      const drawBand = (min, max, xLeft = chartArea.left, xRight = chartArea.right) => {
        const bandMin = Number(min);
        const bandMax = Number(max);
        if (!Number.isFinite(bandMin) || !Number.isFinite(bandMax)) return;
        const axisMin = Number(yScale.min);
        const axisMax = Number(yScale.max);
        if (Number.isFinite(axisMin) && Number.isFinite(axisMax)) {
          if (bandMin > axisMax) {
            drawOutOfRangeMarker(true, xLeft, xRight);
            return;
          }
          if (bandMax < axisMin) {
            drawOutOfRangeMarker(false, xLeft, xRight);
            return;
          }
        }
        const visibleMin = Number.isFinite(axisMin) ? Math.max(bandMin, axisMin) : bandMin;
        const visibleMax = Number.isFinite(axisMax) ? Math.min(bandMax, axisMax) : bandMax;
        const yTop = yScale.getPixelForValue(visibleMax);
        const yBottom = yScale.getPixelForValue(visibleMin);
        if (!Number.isFinite(yTop) || !Number.isFinite(yBottom)) return;
        ctx.save();
        ctx.fillStyle = band.fill || 'rgba(76, 175, 80, 0.12)';
        const top = Math.min(yTop, yBottom);
        const height = Math.abs(yBottom - yTop);
        if (!band.referenceLine) ctx.fillRect(xLeft, top, xRight - xLeft, height);
        if (band.borderColor) {
          ctx.strokeStyle = band.borderColor;
          ctx.lineWidth = band.referenceLine ? 2 : 1;
          if (Array.isArray(band.borderDash)) ctx.setLineDash(band.borderDash);
          (band.referenceLine ? [top] : [top, top + height]).forEach(y => {
            ctx.beginPath();
            ctx.moveTo(xLeft, y);
            ctx.lineTo(xRight, y);
            ctx.stroke();
          });
          ctx.setLineDash([]);
        }
        if (band.label) {
          ctx.fillStyle = band.labelColor || band.borderColor || 'rgba(255,255,255,0.72)';
          ctx.font = '10px sans-serif';
          ctx.textBaseline = 'top';
          ctx.fillText(band.label, xLeft + 6, Math.min(chartArea.bottom - 12, Math.max(chartArea.top + 3, top + 3)));
        }
        ctx.restore();
      };
      if (Array.isArray(band.segments) && band.segments.length) {
        const labels = chart.data.labels || [];
        band.segments.forEach(segment => {
          const index = Number.isInteger(segment.index) && segment.index >= 0
            ? segment.index
            : labels.indexOf(segment.label);
          if (index < 0 || index >= labels.length) return;
          const center = scales.x.getPixelForValue(index);
          const prev = index > 0 ? scales.x.getPixelForValue(index - 1) : null;
          const next = index < labels.length - 1 ? scales.x.getPixelForValue(index + 1) : null;
          const halfWidth = next !== null ? Math.abs(next - center) / 2 : (prev !== null ? Math.abs(center - prev) / 2 : chartArea.right - chartArea.left);
          drawBand(segment.min, segment.max, Math.max(chartArea.left, center - halfWidth), Math.min(chartArea.right, center + halfWidth));
        });
      } else {
        drawBand(band.min, band.max);
      }
    });
    const events = Array.isArray(opts.scheduleEvents) ? opts.scheduleEvents : [];
    if (events.length && scales.x) {
      const labels = chart.data.labels || [];
      const domain = scheduleVisibleMinuteDomain(labels);
      events.filter(event => event.kind === 'span').forEach(event => {
        let xStart = null;
        let xEnd = null;
        if (event.starts_ms !== null && event.ends_ms !== null && (event.window || opts.window)) {
          xStart = scheduleXForInstant(scales.x, chartArea, event.window || opts.window, event.starts_ms);
          xEnd = scheduleXForInstant(scales.x, chartArea, event.window || opts.window, event.ends_ms);
        } else if (domain) {
          const visibleStart = Math.max(event.startMin, domain.start);
          const visibleEnd = Math.min(event.endMin ?? event.startMin, domain.end);
          if (visibleEnd <= visibleStart) return;
          xStart = scheduleXForMinute(scales.x, chartArea, labels, visibleStart, domain);
          xEnd = scheduleXForMinute(scales.x, chartArea, labels, visibleEnd, domain);
        }
        if (!Number.isFinite(xStart) || !Number.isFinite(xEnd)) return;
        ctx.save();
        ctx.fillStyle = event.color || 'rgba(255,255,255,0.12)';
        ctx.globalAlpha = 0.16;
        ctx.fillRect(Math.max(chartArea.left, Math.min(xStart, xEnd)), chartArea.top, Math.min(chartArea.right, Math.max(xStart, xEnd)) - Math.max(chartArea.left, Math.min(xStart, xEnd)), chartArea.bottom - chartArea.top);
        ctx.restore();
      });
    }
  },
  afterDatasetsDraw(chart, args, opts = {}) {
    const events = Array.isArray(opts.scheduleEvents) ? opts.scheduleEvents : [];
    if (!events.length) return;
    const { ctx, chartArea, scales } = chart;
    const xScale = scales.x;
    const labels = chart.data.labels || [];
    if (!xScale || !chartArea) return;
    const domain = scheduleVisibleMinuteDomain(labels);
    const usedLanes = [...new Set(events.map(event => event.lane ?? 0))].sort((a, b) => a - b);
    const laneY = lane => chartArea.bottom + 5 + usedLanes.indexOf(lane) * 7;
    events.forEach(event => {
      let xStart = null;
      let xEnd = null;
      if (event.starts_ms !== null && (event.window || opts.window)) {
        xStart = scheduleXForInstant(xScale, chartArea, event.window || opts.window, event.starts_ms);
        xEnd = event.kind === 'span' && event.ends_ms !== null
          ? scheduleXForInstant(xScale, chartArea, event.window || opts.window, event.ends_ms)
          : xStart;
      } else if (domain) {
        const endMin = event.kind === 'span' ? (event.endMin ?? event.startMin) : event.startMin;
        const visibleStart = Math.max(event.startMin, domain.start);
        const visibleEnd = Math.min(endMin, domain.end);
        if (event.kind === 'span' && visibleEnd <= visibleStart) return;
        if (event.kind !== 'span' && (event.startMin < domain.start || event.startMin > domain.end)) return;
        xStart = scheduleXForMinute(xScale, chartArea, labels, visibleStart, domain);
        xEnd = event.kind === 'span'
          ? scheduleXForMinute(xScale, chartArea, labels, visibleEnd, domain)
          : xStart;
      }
      if (!Number.isFinite(xStart) || !Number.isFinite(xEnd)) return;
      ctx.save();
      ctx.strokeStyle = event.color || 'rgba(255,255,255,0.22)';
      ctx.globalAlpha = 0.42;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 6]);
      ctx.beginPath();
      ctx.moveTo(xStart, chartArea.top);
      ctx.lineTo(xStart, chartArea.bottom);
      ctx.stroke();
      ctx.setLineDash([]);
      const y = laneY(event.lane ?? 0);
      ctx.globalAlpha = 0.76;
      ctx.fillStyle = event.color || 'rgba(255,255,255,0.35)';
      if (event.kind === 'span') {
        const left = Math.max(chartArea.left, Math.min(xStart, xEnd));
        const right = Math.min(chartArea.right, Math.max(xStart, xEnd));
        ctx.fillRect(left, y, Math.max(2, right - left), 4);
      } else {
        ctx.fillRect(xStart - 1, y - 1, 2, 6);
      }
      ctx.restore();
    });
  }
};

export { telemetryOverlayPlugin };
