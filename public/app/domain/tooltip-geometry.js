// Tooltip placement geometry (issue #589).
//
// Pure math only: no DOM, no globals, no feature imports. Rects are plain objects with the shape
// `{ top, left, right, bottom, width, height }` (a DOMRect satisfies this). `viewport` may be given
// as a full rect or just `{ width, height }`; missing edges default to `0`.
//
// `computeTooltipPlacement` chooses a side (top first, then bottom, then left/right for wide or
// edge triggers) and returns viewport-fixed coordinates plus the caret offset along the tooltip's
// facing edge. `resolvePlacement` honors an explicit preferred side when it fits and otherwise
// falls back to the automatic choice, so a pinned `data-tooltip-placement` can never push the
// tooltip off-screen.
//
// `arrowOffset` is measured from the tooltip's start edge: the left edge for top/bottom placements,
// the top edge for left/right placements. It is clamped so the caret stays on the tooltip with a
// radius + gap inset from the rounded corners.

const PLACEMENTS = Object.freeze(['top', 'bottom', 'left', 'right']);
const DEFAULT_GAP = 8;
const DEFAULT_PADDING = 8;
// Caret size in pixels, used as the inset that keeps the rotated-square arrow clear of the
// tooltip's rounded corners.
const ARROW_RADIUS = 8;

function num(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function clamp(value, min, max) {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

// Normalize a viewport that may only carry width/height into a full rect.
function viewportBounds(viewport = {}) {
  const left = num(viewport.left, 0);
  const top = num(viewport.top, 0);
  const width = num(viewport.width, num(viewport.right, 0) - left);
  const height = num(viewport.height, num(viewport.bottom, 0) - top);
  return { top, left, width, height, right: left + width, bottom: top + height };
}

function rectSize(rect, axis) {
  if (!rect) return 0;
  const size = axis === 'width' ? rect.width : rect.height;
  if (Number.isFinite(size)) return size;
  const start = axis === 'width' ? rect.left : rect.top;
  const end = axis === 'width' ? rect.right : rect.bottom;
  return num(end, 0) - num(start, 0);
}

// Clamp a start coordinate so a box of `size` stays inside `[min + padding, max - padding]`.
function clampAxis(start, size, min, max, padding) {
  const lower = min + padding;
  const upper = max - padding - size;
  return clamp(start, lower, Math.max(lower, upper));
}

function arrowOffsetFor(placement, { triggerCenter, start, size, gap }) {
  const inset = Math.min(ARROW_RADIUS + gap, size / 2);
  const upper = Math.max(inset, size - inset);
  return clamp(triggerCenter - start, inset, upper);
}

// Place at a specific side, then clamp into the padded viewport.
function placeAt(placement, { triggerRect = {}, tooltipRect, viewport, gap, padding }) {
  const bounds = viewportBounds(viewport);
  const width = rectSize(tooltipRect, 'width');
  const height = rectSize(tooltipRect, 'height');
  const triggerCenterX = num(triggerRect.left, 0) + rectSize(triggerRect, 'width') / 2;
  const triggerCenterY = num(triggerRect.top, 0) + rectSize(triggerRect, 'height') / 2;
  const triggerTop = num(triggerRect.top, 0);
  const triggerBottom = num(triggerRect.bottom, triggerTop + rectSize(triggerRect, 'height'));
  const triggerLeft = num(triggerRect.left, 0);
  const triggerRight = num(triggerRect.right, triggerLeft + rectSize(triggerRect, 'width'));

  let left;
  let top;
  if (placement === 'bottom') {
    left = triggerCenterX - width / 2;
    top = triggerBottom + gap;
  } else if (placement === 'left') {
    left = triggerLeft - gap - width;
    top = triggerCenterY - height / 2;
  } else if (placement === 'right') {
    left = triggerRight + gap;
    top = triggerCenterY - height / 2;
  } else {
    left = triggerCenterX - width / 2;
    top = triggerTop - gap - height;
  }

  const clampedLeft = clampAxis(left, width, bounds.left, bounds.right, padding);
  const clampedTop = clampAxis(top, height, bounds.top, bounds.bottom, padding);
  const horizontal = placement === 'top' || placement === 'bottom';
  const arrowOffset = arrowOffsetFor(placement, {
    triggerCenter: horizontal ? triggerCenterX : triggerCenterY,
    start: horizontal ? clampedLeft : clampedTop,
    size: horizontal ? width : height,
    gap
  });
  return { placement, top: clampedTop, left: clampedLeft, arrowOffset };
}

function spaceAround(triggerRect = {}, viewport) {
  const bounds = viewportBounds(viewport);
  const top = num(triggerRect.top, 0);
  const left = num(triggerRect.left, 0);
  const bottom = num(triggerRect.bottom, top + rectSize(triggerRect, 'height'));
  const right = num(triggerRect.right, left + rectSize(triggerRect, 'width'));
  return {
    above: top - bounds.top,
    below: bounds.bottom - bottom,
    left: left - bounds.left,
    right: bounds.right - right
  };
}

// Prefer top, flip to bottom, then fall back to the horizontal side with the most room.
function choosePlacement(space, needed) {
  if (space.above >= needed.vertical) return 'top';
  if (space.below >= needed.vertical) return 'bottom';
  if (space.right >= needed.horizontal && space.right >= space.left) return 'right';
  if (space.left >= needed.horizontal) return 'left';
  return space.below > space.above ? 'bottom' : 'top';
}

function computeTooltipPlacement({ triggerRect, tooltipRect, viewport, gap = DEFAULT_GAP, padding = DEFAULT_PADDING } = {}) {
  const space = spaceAround(triggerRect, viewport);
  const needed = {
    vertical: rectSize(tooltipRect, 'height') + gap,
    horizontal: rectSize(tooltipRect, 'width') + gap
  };
  const placement = choosePlacement(space, needed);
  return placeAt(placement, { triggerRect, tooltipRect, viewport, gap, padding });
}

function placementFits(placement, { triggerRect, tooltipRect, viewport, gap = DEFAULT_GAP }) {
  const space = spaceAround(triggerRect, viewport);
  if (placement === 'top') return space.above >= rectSize(tooltipRect, 'height') + gap;
  if (placement === 'bottom') return space.below >= rectSize(tooltipRect, 'height') + gap;
  if (placement === 'left') return space.left >= rectSize(tooltipRect, 'width') + gap;
  return space.right >= rectSize(tooltipRect, 'width') + gap;
}

function resolvePlacement(preferred, options = {}) {
  const placement = typeof preferred === 'string' ? preferred.toLowerCase() : 'auto';
  const explicit = PLACEMENTS.includes(placement) ? placement : null;
  if (!explicit || !placementFits(explicit, options)) return computeTooltipPlacement(options);
  return placeAt(explicit, {
    triggerRect: options.triggerRect,
    tooltipRect: options.tooltipRect,
    viewport: options.viewport,
    gap: num(options.gap, DEFAULT_GAP),
    padding: num(options.padding, DEFAULT_PADDING)
  });
}

export {
  computeTooltipPlacement,
  resolvePlacement,
  PLACEMENTS,
  DEFAULT_GAP,
  DEFAULT_PADDING,
  ARROW_RADIUS
};
