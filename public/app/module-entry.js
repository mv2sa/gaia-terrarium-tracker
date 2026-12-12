// Secondary import-graph smoke for extracted frontend modules. The live browser
// app now loads public/app.js directly as a native ES module.
import { moduleSmoke } from './core/module-smoke.js';
import * as events from './core/events.js';
import { appState, createAppContext, createInitialAppState } from './app-state.js';
import { BRIDGED_INLINE_GLOBAL_NAMES, init as initBrowserCompatibility, installScopedFetch } from './core/browser-compatibility.js';
import * as temperature from './domain/temperature.js';
import * as environmentTargets from './domain/environment-targets.js';
import * as scheduleTime from './domain/schedule-time.js';
import * as sensorAssignment from './domain/sensor-assignment.js';
import * as chartOptions from './domain/chart-options.js';
import * as targetBands from './domain/target-bands.js';
import * as hardwareCardsDomain from './domain/hardware-cards.js';
import * as dirtyTracking from './domain/dirty-tracking.js';
import * as observationIdentity from './features/observation-identity.js';
import * as dataProtection from './features/data-protection.js';
import * as sensorTrendInsights from './features/sensor-trend-insights.js';
import * as environmentalEventOverlays from './features/environmental-event-overlays.js';
import * as trendComparison from './features/trend-comparison.js';
import * as uiPrimitives from './core/ui-primitives.js';
import * as tabUrlState from './features/core/tab-url-state.js';
import * as tabUrlController from './features/core/tab-url-controller.js';
import * as timelapse from './features/core/timelapse.js';
import * as timelapsePlayer from './features/core/timelapse-player.js';
import * as onboarding from './features/core/onboarding.js';
import * as lightbox from './features/core/lightbox.js';
import * as modalFocus from './features/core/modal-focus.js';
import * as uploadsFeature from './features/uploads/index.js';
import * as trendsFeature from './features/trends/index.js';
import * as trendsViewModel from './features/trends/view-model.js';

export {
  moduleSmoke,
  events,
  appState,
  createAppContext,
  createInitialAppState,
  BRIDGED_INLINE_GLOBAL_NAMES,
  initBrowserCompatibility,
  installScopedFetch,
  temperature,
  environmentTargets,
  scheduleTime,
  sensorAssignment,
  chartOptions,
  targetBands,
  hardwareCardsDomain,
  dirtyTracking,
  observationIdentity,
  dataProtection,
  sensorTrendInsights,
  environmentalEventOverlays,
  trendComparison,
  uiPrimitives,
  tabUrlState,
  tabUrlController,
  timelapse,
  timelapsePlayer,
  onboarding,
  lightbox,
  modalFocus,
  uploadsFeature,
  trendsFeature,
  trendsViewModel
};
