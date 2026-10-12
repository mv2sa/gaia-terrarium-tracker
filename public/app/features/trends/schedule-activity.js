import { appState as defaultAppState } from '../../app-state.js';
import * as environmentalEventOverlays from '../environmental-event-overlays.js';

let activeCtx = null;

export function init(ctx) {
  activeCtx = ctx;
  return ctx;
}

function dep(name) {
  return activeCtx?.deps?.[name];
}

function action(name) {
  return activeCtx?.actions?.[name];
}

function call(name, ...args) {
  const fn = dep(name) || action(name);
  return typeof fn === 'function' ? fn(...args) : undefined;
}

function state() {
  return activeCtx?.state || defaultAppState;
}

function cssChartColor(...args) { return call('cssChartColor', ...args); }

function buildScheduleOverlayEventsFromPayload(payload = state().currentEnvironmentEvents) {
  return environmentalEventOverlays.buildScheduleOverlayEventsFromPayload(payload, {
      activeTrendRange: state().activeTrendRange,
      resolveColor: cssChartColor
    });
}

function buildScheduleOverlayEvents(baseline = {}, labels = []) {
  return environmentalEventOverlays.buildScheduleOverlayEvents(baseline, labels, {
      activeTrendRange: state().activeTrendRange,
      resolveColor: cssChartColor
    });
}

export {
  buildScheduleOverlayEventsFromPayload,
  buildScheduleOverlayEvents
};
