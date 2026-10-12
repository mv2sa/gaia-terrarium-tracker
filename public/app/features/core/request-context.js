import { appState as defaultAppState } from '../../app-state.js';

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

function captureRequestContext(fields = ['terrarium']) {
  const currentState = state();
  const ctx = { evidenceEpoch: currentState.evidenceEpoch || 0 };
  if (fields.includes('terrarium')) ctx.terrarium = currentState.activeTerrarium;
  if (fields.includes('date')) ctx.date = currentState.selectedDate;
  if (fields.includes('tab')) ctx.tab = call('getActiveTabId');
  return ctx;
}

function requestContextIsCurrent(ctx) {
  const currentState = state();
  if (!ctx) return true;
  if (ctx.evidenceEpoch !== undefined && ctx.evidenceEpoch !== (currentState.evidenceEpoch || 0)) return false;
  if (Object.prototype.hasOwnProperty.call(ctx, 'terrarium') && ctx.terrarium !== currentState.activeTerrarium) return false;
  if (Object.prototype.hasOwnProperty.call(ctx, 'date') && ctx.date !== currentState.selectedDate) return false;
  if (Object.prototype.hasOwnProperty.call(ctx, 'tab') && ctx.tab !== call('getActiveTabId')) return false;
  return true;
}

export {
  captureRequestContext,
  requestContextIsCurrent
};
