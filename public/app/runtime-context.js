import { appState, createAppContext } from './app-state.js';

const contextKey = Symbol.for('terrarium-tracker.appContext');
const sharedContext = globalThis[contextKey] || createAppContext({ state: appState });
sharedContext.state = appState;
sharedContext.deps ||= {};
sharedContext.actions ||= {};
globalThis[contextKey] = sharedContext;

export const appContext = sharedContext;
