// Unified accessible tooltip and contextual-help core (issue #589).
//
// Declarative contract:
// - `data-tooltip="short text"` on any element is a supplementary description rendered with
//   `textContent` only (never `innerHTML`).
// - `data-tooltip-placement="top|bottom|left|right|auto"` pins a side (default `auto`).
// - `data-tooltip-touch="toggle"` marks a display-only trigger that toggles on tap. Actionable
//   controls must NOT carry it.
// - A dedicated help affordance is `button.help-trigger` with `data-tooltip` plus an `aria-label`
//   naming what it explains, at least 44px, and no other action.
//
// One tooltip node lives on `document.body`. Painting above `--z-modal`/`--z-onboarding` keeps it
// visible in dialogs without inheriting a filter/transform containing block or an `overflow:
// hidden` clip from the modal card. Focus is never moved or trapped, and Escape or an outside
// press dismisses. Geometry comes from the pure `tooltip-geometry` domain module; this file owns
// the DOM, listeners, and visibility state.

import { resolvePlacement } from '../domain/tooltip-geometry.js';

const TRIGGER_SELECTOR = '[data-tooltip]';
const PLACEMENT_ATTR = 'data-tooltip-placement';
const TOUCH_ATTR = 'data-tooltip-touch';
const TOUCH_VALUE = 'toggle';
const DEFAULT_PLACEMENT = 'auto';
const GAP = 8;
const PADDING = 8;
const ID_PREFIX = 'tooltip-';

let activeCtx = null;
let initialized = false;
let tooltipEl = null;
let tooltipTextEl = null;
let activeTrigger = null;
let preferredPlacement = DEFAULT_PLACEMENT;
let pointerInside = false;
let focusInside = false;
let lastPointerType = '';
let positionScheduled = false;
let describedbySnapshot = null;
let idSequence = 0;

function getDocument() {
  return activeCtx?.deps?.document || (typeof document !== 'undefined' ? document : null);
}

function getWindow() {
  return activeCtx?.deps?.window || (typeof window !== 'undefined' ? window : null);
}

function isNode(value) {
  return Boolean(value) && typeof value === 'object' && typeof value.nodeType === 'number';
}

function closestTrigger(target) {
  if (!target || typeof target.closest !== 'function') return null;
  return target.closest(TRIGGER_SELECTOR);
}

function tooltipText(trigger) {
  const text = trigger.getAttribute('data-tooltip');
  return typeof text === 'string' ? text.trim() : '';
}

function createTooltipNode(doc) {
  const node = doc.createElement('div');
  node.className = 'tooltip';
  node.setAttribute('role', 'tooltip');
  node.hidden = true;
  idSequence += 1;
  node.id = `${ID_PREFIX}${idSequence}`;
  const arrow = doc.createElement('span');
  arrow.className = 'tooltip__arrow';
  arrow.setAttribute('aria-hidden', 'true');
  const text = doc.createElement('span');
  text.className = 'tooltip__text';
  node.append(arrow, text);
  return { node, text };
}

function ensureNode(trigger) {
  const doc = getDocument();
  if (!doc) return null;
  if (!tooltipEl) {
    const created = createTooltipNode(doc);
    tooltipEl = created.node;
    tooltipTextEl = created.text;
  }
  if (tooltipEl.parentNode !== doc.body) doc.body.appendChild(tooltipEl);
  return tooltipEl;
}

function restoreDescribedby() {
  if (!describedbySnapshot) return;
  const { element, value } = describedbySnapshot;
  describedbySnapshot = null;
  if (!element || typeof element.setAttribute !== 'function') return;
  if (value === null || value === undefined) element.removeAttribute('aria-describedby');
  else element.setAttribute('aria-describedby', value);
}

function attachDescribedby(trigger) {
  if (!tooltipEl) return;
  if (describedbySnapshot && describedbySnapshot.element !== trigger) restoreDescribedby();
  if (!describedbySnapshot) {
    describedbySnapshot = { element: trigger, value: trigger.getAttribute('aria-describedby') };
  }
  const current = trigger.getAttribute('aria-describedby');
  const tokens = current ? current.split(/\s+/).filter(Boolean) : [];
  if (!tokens.includes(tooltipEl.id)) {
    tokens.push(tooltipEl.id);
    trigger.setAttribute('aria-describedby', tokens.join(' '));
  }
}

function viewportRect(win) {
  const visual = win.visualViewport;
  if (visual) {
    return {
      top: visual.offsetTop,
      left: visual.offsetLeft,
      width: visual.width,
      height: visual.height,
      right: visual.offsetLeft + visual.width,
      bottom: visual.offsetTop + visual.height
    };
  }
  const width = win.innerWidth || 0;
  const height = win.innerHeight || 0;
  return { top: 0, left: 0, width, height, right: width, bottom: height };
}

function rectIntersectsViewport(rect, viewport) {
  return rect.bottom >= viewport.top && rect.top <= viewport.bottom
    && rect.right >= viewport.left && rect.left <= viewport.right;
}

function position() {
  if (!activeTrigger || !tooltipEl || tooltipEl.hidden) return;
  const doc = getDocument();
  const win = getWindow();
  if (!doc || !win) return;
  if (tooltipEl.parentNode !== doc.body) doc.body.appendChild(tooltipEl);
  if (!activeTrigger.isConnected) {
    hideTooltip();
    return;
  }
  const triggerRect = activeTrigger.getBoundingClientRect();
  const viewport = viewportRect(win);
  if (!rectIntersectsViewport(triggerRect, viewport)) {
    hideTooltip();
    return;
  }
  const result = resolvePlacement(preferredPlacement, {
    triggerRect,
    tooltipRect: tooltipEl.getBoundingClientRect(),
    viewport,
    gap: GAP,
    padding: PADDING
  });
  tooltipEl.setAttribute('data-placement', result.placement);
  tooltipEl.style.top = `${Math.round(result.top)}px`;
  tooltipEl.style.left = `${Math.round(result.left)}px`;
  tooltipEl.style.setProperty('--tooltip-arrow-offset', `${Math.round(result.arrowOffset)}px`);
}

function schedulePosition() {
  if (positionScheduled) return;
  const win = getWindow();
  if (!win) return;
  positionScheduled = true;
  const run = () => {
    positionScheduled = false;
    position();
  };
  if (typeof win.requestAnimationFrame === 'function') win.requestAnimationFrame(run);
  else win.setTimeout(run, 0);
}

export function showTooltipFor(trigger) {
  if (!trigger || typeof trigger.getAttribute !== 'function') return;
  const text = tooltipText(trigger);
  if (!text) return;
  if (!getDocument()) return;
  if (activeTrigger && activeTrigger !== trigger) hideTooltip();
  if (!ensureNode(trigger)) return;
  tooltipTextEl.textContent = text;
  // A migrated trigger must not also show the browser's native tooltip.
  if (trigger.getAttribute('title') !== null) trigger.removeAttribute('title');
  preferredPlacement = trigger.getAttribute(PLACEMENT_ATTR) || DEFAULT_PLACEMENT;
  tooltipEl.hidden = false;
  tooltipEl.setAttribute('data-visible', 'true');
  activeTrigger = trigger;
  attachDescribedby(trigger);
  position();
}

export function hideTooltip() {
  if (tooltipEl) {
    tooltipEl.hidden = true;
    tooltipEl.removeAttribute('data-visible');
  }
  restoreDescribedby();
  activeTrigger = null;
  pointerInside = false;
  focusInside = false;
}

export function isTooltipOpen() {
  return Boolean(tooltipEl && !tooltipEl.hidden && activeTrigger);
}

function onPointerOver(event) {
  if (event.pointerType === 'touch') return;
  const trigger = closestTrigger(event.target);
  if (!trigger) return;
  showTooltipFor(trigger);
  pointerInside = true;
}

function onPointerOut(event) {
  if (event.pointerType === 'touch') return;
  const trigger = closestTrigger(event.target);
  if (!trigger) return;
  pointerInside = false;
  const related = event.relatedTarget;
  if (isNode(related) && (trigger.contains(related) || closestTrigger(related))) return;
  if (focusInside && activeTrigger === trigger) return;
  if (activeTrigger === trigger) hideTooltip();
}

function onFocusIn(event) {
  const trigger = closestTrigger(event.target);
  if (!trigger) return;
  // A touch tap focuses the control just before its click toggle; let the click decide.
  if (trigger.getAttribute(TOUCH_ATTR) === TOUCH_VALUE && lastPointerType === 'touch') return;
  showTooltipFor(trigger);
  focusInside = true;
}

function onFocusOut(event) {
  const trigger = closestTrigger(event.target);
  if (!trigger) return;
  const related = event.relatedTarget;
  if (isNode(related) && (trigger.contains(related) || closestTrigger(related))) return;
  // Clear the focus hold even when an outside press already dismissed the tooltip; a stale hold
  // keeps the next hover tooltip open after the pointer leaves.
  focusInside = false;
  if (activeTrigger === trigger && !pointerInside) hideTooltip();
}

function onKeyDown(event) {
  lastPointerType = '';
  if (event.key !== 'Escape' && event.key !== 'Esc') return;
  if (!isTooltipOpen()) return;
  // Consume the press so an enclosing dialog does not also act on Escape.
  event.preventDefault();
  event.stopImmediatePropagation();
  hideTooltip();
}

function onPointerDown(event) {
  lastPointerType = event.pointerType || lastPointerType;
  if (!isTooltipOpen()) return;
  const target = event.target;
  // The tooltip is `pointer-events: none`, so it can never be an event target.
  if (activeTrigger && isNode(target) && activeTrigger.contains(target)) return;
  hideTooltip();
}

function onClick(event) {
  const trigger = closestTrigger(event.target);
  if (!trigger) return;
  if (trigger.getAttribute(TOUCH_ATTR) !== TOUCH_VALUE) return;
  if (activeTrigger === trigger && isTooltipOpen()) {
    if (lastPointerType === 'touch') hideTooltip();
    return;
  }
  showTooltipFor(trigger);
}

export function init(ctx) {
  // The first context owns listener wiring; later calls must not silently rebind the
  // document/window the delegated handlers resolve against.
  if (!activeCtx) activeCtx = ctx || {};
  if (initialized) return activeCtx;
  initialized = true;
  const doc = getDocument();
  if (!doc) return activeCtx;
  doc.addEventListener('pointerover', onPointerOver, true);
  doc.addEventListener('pointerout', onPointerOut, true);
  doc.addEventListener('focusin', onFocusIn, true);
  doc.addEventListener('focusout', onFocusOut, true);
  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('pointerdown', onPointerDown, true);
  doc.addEventListener('click', onClick, true);
  doc.addEventListener('scroll', schedulePosition, true);
  const win = getWindow();
  if (win) {
    win.addEventListener('resize', schedulePosition);
    const visual = win.visualViewport;
    if (visual) {
      visual.addEventListener('resize', schedulePosition);
      visual.addEventListener('scroll', schedulePosition);
    }
  }
  return activeCtx;
}
